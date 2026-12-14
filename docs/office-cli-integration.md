# OfficeCLI 集成（docx / xlsx / pptx）

Agent 通过 [OfficeCLI](https://github.com/iOfficeAI/OfficeCLI) 直接读写真实的 Word / Excel / PowerPoint 文件，
不依赖本机 Office、不引入 Python 运行时，也不需要模型理解 OOXML。

本文记录：选型依据、分层架构、运行时与安装策略、工具契约、提示词改造、落地步骤、验证记录与排障。

---

## 1. 选型与结论

| 方案 | 能力边界 | 结论 |
| --- | --- | --- |
| **OfficeCLI**（选中） | 单二进制；`get/set/add/remove/query/batch/dump/merge/validate`；路径寻址 + `--json` 信封；内置 XLSX 公式引擎与 HTML 渲染 | ✅ 结构化、可自检、无 Office 依赖、跨平台 |
| python-docx / openpyxl / python-pptx | 仅覆盖各自格式的部分对象模型；需 Python 环境与依赖；排版细节易丢 | ❌ 三套 API、三份心智负担，且 Windows 环境配置脆弱 |
| 解压 OOXML 手改 XML | 全能力但极易破坏 `[Content_Types].xml`、关系表与命名空间 | ❌ 不可控，一次失败即文件损坏 |
| LibreOffice `--headless` | 转换强、编辑弱；体积大、启动慢、Windows 安装重 | ❌ 不适合「读—改—验」高频循环 |

关键实测数据（v1.0.163，Windows x64）：

- 二进制 `officecli-win-x64.exe` = 33,583,016 字节，SHA256 `8c351bff88728b538f2754bbfd3a09ea2cf6199c78a9e4feeca717d0135a9f56`；
- 单条命令冷启动约 0.9–1.1s；运行时优先复用 `officecli mcp` 持久 stdio 进程（同进程后续命令约 120–200ms），仍**同类修改合并为一次 `batch`**；
- `batch` 默认原子：任一 item 失败整体回滚，返回 `results[]` + `summary`；
- `view issues` 能给出可执行的修复建议（如「Body paragraph missing first-line indent」）；
- `view pdf` 需 exporter 插件，默认不可用（Markdown→PDF 仍走 `md-to-pdf`）。

---

## 2. 分层架构

```
Agent 工具层
  office_read / office_edit / office_render / office_validate / office_help      ← server/src/tools/OfficeTools.ts
        │  参数归一化、路径隔离、输出截断、错误转译
        ▼
运行时层
  OfficeCliService                                                              ← server/src/services/OfficeCliService.ts
        │  二进制解析 / 安装 / 同文档串行 / 超时 / 中止 / JSON 信封归一化
        │  MCP 启动失败自动回退逐条 spawn（带短期熔断）
        ▼
持久进程层
  officecli mcp (stdio JSON-RPC)                                                ← server/src/services/OfficeMcpClient.ts
        │  按 binary+cwd 复用同一子进程；串行请求；超时/中止/crash 自动重建
        │  仍注入 OFFICECLI_NO_AUTO_RESIDENT=1 + OFFICECLI_RESIDENT_FLUSH=each
        ▼
文档层
  .docx / .xlsx / .pptx  （officecli 内部：Document DOM → OOXML）
```

与既有子系统的关系：

| 子系统 | 关系 |
| --- | --- |
| `FileTools` | 对 `.docx/.xlsx/.pptx` 主动拦截并重定向到 `office_*`（读→乱码、写→损坏） |
| `BuiltinSkillService` | 新增 `office-docs` 技能；`ppt-design` / `doc-writing` / `md-to-pdf` 增加「载体选择」路由 |
| `AgentService.buildSystemPrompt` | 动态注入 `### Office 文档` 能力块（含二进制就绪状态），放在 DYNAMIC SUFFIX |
| `AgentChatComponent.handleChat` | 指令命中 Office 关键词时后台预热下载，避免首次调用被 33MB 下载拖死 |
| `ToolManager` | 统一注册；沿用 `coerceParams` / `validateParams` / `.tools/tools.log` 审计 |
| `workflow` | 通过 `call: tool` 显式执行 `office_*`，再把输出交给无工具的 `call: agent` 做纯 JSON 推理 |

---

## 3. 运行时与安装策略

### 3.1 二进制解析顺序

1. `OFFICECLI_PATH`（内网自定义部署，最高优先级）
2. **随包内置** `<resources>/officecli/<version>/officecli[.exe]`（生产包默认来源，离线可用，由 `electron/scripts/copy-officecli.mjs` 在构建期打入）
3. 本地缓存 `<OFFICECLI_HOME>/<version>/officecli[.exe]`（默认 `<PROJECT_ROOT>/.officecli`；源码运行即仓库根，打包后即 `userData`）
4. npm 全局：`%APPDATA%\npm\node_modules\@officecli\officecli\vendor\...`、`~/.npm-global/...`、`npm root -g`
5. `PATH` 扫描（Scoop / Homebrew / 手动安装）

`peekStatus()` 是同步轻量探测（只查文件存在），用于系统提示词展示状态；`resolveBinary()` 才做完整扫描并缓存。

### 3.2 下载与镜像

> 生产包已内置二进制，**不触发下载**。以下流程仅用于源码工程缺失缓存、或内置副本被移除的场景。

按顺序尝试，任一成功即停：

```
https://d.officecli.ai/releases/download/v<ver>/<asset>                     ← 官方 CDN，国内实测 200
https://ghproxy.net/https://github.com/iOfficeAI/OfficeCLI/...              ← GitHub 加速
https://gh-proxy.com/https://github.com/iOfficeAI/OfficeCLI/...             ← GitHub 加速
https://github.com/iOfficeAI/OfficeCLI/...                                  ← 直连（国内常超时）
```

- 同一 base 下并行取 `SHA256SUMS` 校验；不匹配立即删除重下（缺 `SHA256SUMS` 时跳过校验但记录）。
- 全部镜像失败 → `npm install --prefix <home>/npm @officecli/officecli@<version> --registry=<npmRegistry>`（默认 `registry.npmmirror.com`），装到独立前缀目录，不污染用户全局 `node_modules`。
- 资产名按平台/架构映射（win-x64 / win-arm64 / mac-x64 / mac-arm64 / linux-x64 / linux-arm64）。

### 3.3 为什么禁用文档驻留、但复用 MCP 进程

officecli 默认会把文档留在后台 resident 进程里（后续命令近零延迟），代价是**长期持有文件句柄**：
用户随后用 Word/Excel 打开会提示占用，`git` 打包或上传也可能读到旧内容。因此 MCP 子进程仍注入：

```
OFFICECLI_NO_AUTO_RESIDENT=1
OFFICECLI_RESIDENT_FLUSH=each
```

每次命令结束都会刷新并释放文档句柄。性能来自复用同一个 `officecli mcp` 子进程（省掉每条命令约 0.8–1s 的进程冷启动），而不是保留文档 resident：

- 首次调用直接 `tools/call`（实测服务端接受，省掉一次 `initialize` 往返）；严格实现返回 JSON-RPC 错误时会补 `initialize` 后重试一次；
- 按 `binaryPath + cwd` 复用子进程，cwd 变化时重建；
- 请求在客户端内串行；超时/取消会终止子进程并在下一次调用重建；
- MCP 不可用或握手失败时回退逐条 `spawnOnce`，并短暂熔断避免每条命令都重复尝试；
- Office Worker 关闭时 `OfficeCliService.dispose()` 终止 MCP 子进程，防止遗留孤儿进程。

### 3.4 并发与超时

- 同一文档路径的调用进入内存队列串行执行（`withFileLock`），避免 `file_locked`；
- `file_locked` 仍出现时自动重试 2 次（300/600ms）；
- 普通命令 60s、渲染 180s、安装 300s，均可配；
- 支持 `AbortSignal`：用户停止本轮时立即 kill MCP 子进程 / 回退进程；
- MCP 响应或 stdout 累计上限 1MB，超出标记 `truncated`；工具层再按 `OFFICECLI_MAX_OUTPUT_CHARS` 截断并提示缩小查询范围。

---

## 4. 工具契约

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `office_read` | 读结构与内容 | `file`、`mode`(outline/text/annotated/stats/issues/forms/element/query/dump/raw)、`path`、`selector`、`depth`、`start/end/maxLines`、`range`、`columns`、`issueType`、`limit` |
| `office_edit` | 新建 / 批量改 / 模板填充 | `file`、`create`、`force`、`operations[]{command,parent,path,type,props,...}`、`bestEffort`、`merge{output,data,force}` |
| `office_render` | 渲染产物 | `file`、`mode`(screenshot/html/svg/pdf)、`out`、`page`、`grid`、`range`、`width/height` |
| `office_validate` | 交付门禁 | `file`、`includeIssues`、`limit` |
| `office_help` | 属性与内置技能 | `format`、`verb`、`element`、`skill` |

设计约束：

1. **少而正交**：5 个工具覆盖「读→改→验→渲染→查帮助」，避免十几个细分工具造成选择困难。
2. **参数即 CLI**：`operations` 直接对应 officecli `batch` 的 item schema（`command/parent/path/type/props/to/after/before/path2`），LLM 只需学一套。
3. **兼容写法**：`operations[].op` 自动改写为 `command`；布尔 props 转 `"true"/"false"`；数字保持 number。
4. **错误不抛裸栈**：`{success:false,error:{code,message,suggestion}}` → `[code] message｜建议：suggestion`，直接从工具错误回灌给模型自纠。
5. **返回字符串**：文本模式直接返回正文，JSON 模式返回紧凑 JSON 字符串，避免二次转义浪费 token。

路径规范（1 基索引，与 XPath 不同）：

| 格式 | 示例 |
| --- | --- |
| pptx | `/slide[1]/shape[2]`、`/slide[1]/shape[@id=100000]` |
| docx | `/body/p[1]`、`/body/table[1]` |
| xlsx | `/Sheet1/A1`、`/Sheet1/B2:C3` |

---

## 5. 提示词与技能改造

### 5.1 旧规范为何失效

| 旧做法 | 问题 |
| --- | --- |
| `read_file` 读 docx/xlsx/pptx | 二进制守卫直接拒绝（或读出乱码），模型反复重试 |
| `write_file` 生成 Office 文件 | 写入的是纯文本，产出文件无法打开 |
| 解压 + 改 XML + 重新打包 | 破坏关系表；无法自检；一次失败即数据损坏 |
| PPT 技能只教 HTML+SVG | 用户要 `.pptx` 时产出「网页幻灯片」，无法用 PowerPoint 二次编辑 |
| 文档技能只教 Markdown | 用户要 Word 文件时缺样式、页码、目录、表格规范 |
| 自建 Excel 处理脚本 | 需 Python + openpyxl；公式无法在写入后立即验证 |

### 5.2 改造内容

1. **新增技能 `office-docs`**（`server/src/config/skills/office-docs/SKILL.md`）
   - 载体路由表（pptx/docx/xlsx → office 工具；HTML 幻灯片 → `ppt-design`；Markdown → `doc-writing`；PDF → `md-to-pdf`）；
   - 统一闭环：`read → TODO → 单次 batch → validate → render`；
   - 三格式路径/单位/属性要点、失败码处理、交付自检清单。
2. **既有技能让位**
   - `ppt-design`：改为「HTML+SVG 网页幻灯片」，去掉 `pptx` 触发器，首段声明 `.pptx` 请走 `office-docs`；
   - `doc-writing`、`md-to-pdf`：首段增加载体选择说明。
3. **常驻配置**（`main-agent.json`）
   - `capabilities` 增加 Office 能力；
   - 新增 `office_document_contract`（禁令 + 入口，189 字符）；
   - `skill_usage_contract` 场景列表加入「Office 文档」。
   - 常驻预算：`operation_guidelines` 上限 14→15 项、字符 2400→2650（细则已下沉，见 `PromptAssemblyContracts.test.ts`）。
4. **动态提示块**（`OfficeTools.buildOfficeSystemPrompt`）
   - 工具清单、铁律、路径规范、闭环顺序、`office_help` 优先、运行状态（就绪版本 / 待下载）；
   - 放在 DYNAMIC SUFFIX，避免污染静态前缀缓存，同时能反映「首次使用后已就绪」。
5. **工具描述去重**：属性明细放 schema 与 `office_help`，描述只保留场景与禁令（新增 5 条纳入 `ToolDescriptionDedupContracts` 预算）。

---

## 6. 安全与边界

- **工作区隔离**：`office_read`/`office_render`/`office_validate` 走 `PathUtils.resolveReadPath`；`office_edit`/`office_render -o` 走 `resolveWritePath`，越界直接 `SECURITY_VIOLATION`。
- **命令面收敛**：不拼接 shell，`spawn` 直接传 argv；batch 操作命令白名单 `add/set/remove/move/swap`；`raw`/`raw-set` 不暴露为编辑入口（仅 `office_read(mode:"raw")` 只读）。
- **临时文件**：batch/merge 的 JSON 写在系统临时目录并即时删除，不污染工作区。
- **文本工具护栏**：`read_file` 返回 `OFFICE_DOCUMENT`，`write_file` 返回 `OFFICE_DOCUMENT_WRITE_REJECTED`，`insert/replace` 的二进制守卫附带 office 指引。
- **进程卫生**：无驻留进程；超时/中止即 kill；不按进程名批量杀进程。

---

## 7. 落地步骤（已实施）

| # | 步骤 | 产物 |
| --- | --- | --- |
| 1 | 运行时：解析、镜像下载、SHA256、npm 兜底、串行与超时 | `services/OfficeCliService.ts` |
| 2 | 工具族：read/edit/render/validate/help | `tools/OfficeTools.ts` |
| 3 | 配置：`officeCli` 段 + 环境变量 | `config/index.ts`、`.env.example` |
| 4 | 注册与提示词：工具注册 + 动态能力块 + 预热 | `services/AgentService.ts`、`services/AgentChatComponent.ts` |
| 5 | 文本工具护栏 | `tools/FileTools.ts` |
| 6 | 技能重构：新增 `office-docs`，三处路由 | `config/skills/*`、`config/main-agent.json` |
| 7 | 测试与文档 | `*.test.ts`、本文、`README.md` |

已完成 MCP stdio 持久进程复用（见 3.3）。后续可选演进：

1. **预览集成**：`office_render(html)` 产物可交给 IDE 内置浏览器/Playwright 打开，做可视化回归。
2. **插件生态**：`.doc/.hwpx/.pdf` 导出走 `officecli plugins`，需要时在应用启动阶段预装 exporter。
3. **版本灰度**：`OFFICECLI_VERSION` 已参数化，可对特定用户群灰度新版本并保留旧版本缓存目录。

---

## 8. 验证记录

在本机（Windows x64，无 Office 安装）实测：

```powershell
officecli --version                     # 1.0.163
officecli create deck.pptx --json       # {"success":true,"data":"Created: ..."}
officecli add deck.pptx / --type slide --json
officecli add deck.pptx "/slide[1]" --type shape --prop text="Q4 Report" --json
officecli view deck.pptx outline --json # 结构化大纲
officecli view deck.pptx screenshot --json   # 返回 PNG 临时路径（HTML 渲染，无需 Office）
officecli validate deck.pptx --json     # Validation passed
officecli create doc.docx --json
officecli batch doc.docx --input batch.json --json   # 2/2 成功，含 style 自动补全 advisory
officecli view doc.docx issues --json   # 给出「首行缩进」修复建议
officecli create book.xlsx --json
officecli batch book.xlsx --input xbatch.json --json
officecli get book.xlsx "/Sheet1/B4" --json   # computedValue = 210（公式引擎）
officecli view deck.pptx pdf -o deck.pdf --json  # exporter_not_found（需插件）
officecli get deck.pptx /slide[9]/shape[1] --json # not_found + 有效范围建议，退出码 1
```

自动化测试：

```powershell
pnpm --filter deepseek-ide-agent-server run typecheck
cd server; npx vitest run src/services/OfficeCliService.test.ts src/tools/OfficeTools.test.ts `
  src/services/PromptAssemblyContracts.test.ts src/tools/ToolDescriptionDedupContracts.test.ts
```

---

## 9. 配置与排障

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `[spawn_failed]` / 立即失败 | 二进制不存在或不可执行 | 检查 `OFFICECLI_PATH`、`.officecli/<ver>/`；Linux 需 755 |
| 下载卡住/超时 | 镜像不可达 | 设 `OFFICECLI_MIRRORS`（如 `https://ghproxy.net/https://github.com/iOfficeAI/OfficeCLI`） |
| `file_locked` | 用户开着 Word/Excel，或残留进程 | 关闭对应程序后重试（工具已自动重试 2 次） |
| 退出码 2 但 `success:true` | 部分属性被丢弃 | 读 `warnings[]`，按提示补属性 |
| `exporter_not_found` | `view pdf` 缺插件 | 用 `md-to-pdf`，或安装 OfficeCLI exporter 插件 |
| 结果被截断 | 输出超过 `OFFICECLI_MAX_OUTPUT_CHARS` | 用 `start/end/maxLines`、`element`、`limit`、`range` 缩小范围 |
| 中文乱码 | 读取走了文本工具 | 改用 `office_read`；OfficeCLI 输出为 UTF-8，无需编码参数 |

关闭能力：`OFFICECLI_ENABLED=false`（工具不注册、提示词不注入），适合完全离线的受限环境。
