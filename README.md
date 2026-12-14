# DeepSeek IDE Agent

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek-Reasoner-14b8a6?style=for-the-badge&logo=deepseek&logoColor=white" alt="DeepSeek"/>
  <img src="https://img.shields.io/badge/Electron-33-47848f?style=for-the-badge&logo=electron&logoColor=white" alt="Electron"/>
  <img src="https://img.shields.io/badge/React-19-0d9488?style=for-the-badge&logo=react" alt="React 19"/>
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178c6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript"/>
  <img src="https://img.shields.io/badge/license-MIT-22c55e?style=for-the-badge" alt="License"/>
</p>

<p align="center">
  <b>🧠 双核 AI Agent 驱动的 Electron 桌面 IDE</b> — 让 AI 直接在您的代码工作区中思考、编码与迭代
</p>

---

## 目录

- [1. 环境要求](#1-环境要求)
- [2. 快速开始](#2-快速开始)
- [3. 使用指南](#3-使用指南)
- [4. 功能特性](#4-功能特性)
- [5. 架构概览](#5-架构概览)
- [6. 构建 & 打包](#6-构建--打包)
- [7. 常见问题](#7-常见问题)

---

## 1. 环境要求

| 依赖 | 版本 | 说明 |
|------|------|------|
| **Node.js** | ≥ 20.x（推荐 20.19+ LTS） | [下载地址](https://nodejs.org/) |
| **pnpm** | ≥ 9.x / 10.x / 11.x | 包管理器（`npm i -g pnpm`） |
| **Windows** | 10 / 11 x64 | 当前主要支持平台 |
| **Git** | ≥ 2.30（可选） | 版本控制功能需要 |

> ⚠️ **Windows 用户注意**：`node-pty` 包含 C++ 原生模块，需安装 [Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio-2022)（勾选「使用 C++ 的桌面开发」工作负荷）。

---

## 2. 快速开始

### 2.1 克隆仓库

```powershell
git clone https://github.com/AlbinChang/DeepSeek-IDE-Agent.git
cd web-ide-agent
```

### 2.2 配置 API Key

在项目根目录创建 `.env` 文件：

```bash
DEEPSEEK_API_KEY=sk-your-api-key-here
DEEPSEEK_MODEL=deepseek-chat
```

> 从 [platform.deepseek.com](https://platform.deepseek.com/api_keys) 获取 API Key。兼容所有 OpenAI 兼容接口的服务商。

### 2.3 安装依赖

```powershell
# 一键安装全量依赖（基于 pnpm workspace，包含 client、server、electron）
pnpm install
```

> 下载缓慢？设置国内镜像加速：
> ```powershell
> $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
> pnpm install
> ```

### 2.4 启动

```powershell
# 一键启动开发模式（编译 + Vite + Electron）
pnpm run electron:dev
```

启动流程：
1. esbuild 编译 `preload.ts` + `main/index.ts`（毫秒级）
2. Vite Dev Server 启动（端口 `5174`，支持 HMR 热更新）
3. Electron 窗口自动打开

> 💡 仅调试前端 UI 时，可直接访问 `http://localhost:5174`。
>
> 📖 详细启动指南：[docs/STARTUP.md](docs/STARTUP.md)

---

## 3. 使用指南

### 3.1 首次启动

1. 启动后 Electron 窗口自动弹出，显示 DeepSeek IDE Agent 主界面。
2. 首次使用需在 **设置（⚙️）** 中配置 AI 模型：
   - 点击左下角齿轮图标打开设置面板
   - 填入 API Key、选择模型（如 `deepseek-chat` 或 `deepseek-reasoner`）
   - 保存配置
3. 点击左侧 **文件树** 面板选择一个文件夹作为工作区（或通过菜单 `文件 → 打开工作区`）。

### 3.2 界面概览

```
┌──────────────────────────────────────────────────┐
│  Header（标题栏 + 工作区路径）                      │
├──────────┬───────────────────────┬───────────────┤
│ FileTree │                       │  Agent Chat   │
│ (文件树) │   FileEditor          │  (AI 对话)    │
│          │   (Monaco 编辑器)      │               │
│          │                       │               │
│          │   - 代码编辑           │  输入指令      │
│          │   - Markdown 预览      │  AI 自动执行   │
│          │   - PDF/图片预览       │  工具调用      │
│          │   - Diff 对比         │  实时反馈      │
├──────────┴───────────────────────┴───────────────┤
│  StatusBar（Git 分支 | 模型信息 | Token 用量）     │
├──────────────────────────────────────────────────┤
│  Bottom Panel（终端 Terminal | 问题列表 Problems）  │
└──────────────────────────────────────────────────┘
```

### 3.3 与 AI Agent 对话

在右侧 **Agent Chat** 面板输入自然语言指令，AI 将自动执行：

| 能力 | 示例指令 |
|------|----------|
| 创建项目 | "帮我创建一个 React + TypeScript 项目" |
| 编写代码 | "在 `src/utils/helper.ts` 中编写一个日期格式化函数" |
| 修改代码 | "把 `UserList.tsx` 中的 class 组件改成函数组件" |
| 修复 Bug | "修复第 42 行的 `undefined` 错误" |
| 终端操作 | "安装 axios 并写一个请求示例" |
| Git 操作 | "查看最近的提交记录" |
| 代码审查 | "检查 `api.ts` 中的潜在安全问题" |

### 3.4 文件编辑

- **语法高亮**：TS、JS、Python、Java、JSON、YAML、HTML、CSS、XML、Markdown 等 15+ 种语言
- **Markdown 预览**：打开 `.md` 文件后点击 `PREVIEW` 按钮实时渲染
- **PDF/图片预览**：直接打开 `.pdf`、`.png`、`.jpg` 等文件即可预览
- **3D 预览**：打开 `.glb`、`.gltf`、`.obj`、`.stl` 或 `.scene3d.json` 自动进入 3D 视口，支持轨道旋转、线框、网格、自动旋转、视角重置与 PNG 导出；场景带 `animation` 时提供时间轴播放/拖动/循环
- **CSV/TSV 表格预览**：虚拟滚动访问大表，完整支持引号内换行；点击或键盘激活单元格可查看/复制完整长文本，不再受省略显示限制
- **Diff 对比**：在 Git 面板中点击文件查看差异
- **语法检查**：保存文件后自动检查语法（支持 TS/JS/Python/Java/JSON/YAML/HTML/CSS/XML/SVG/MD），`.svg` 额外做画布越界校验，`.scene3d.json` 额外做场景规范校验

### 3.5 终端使用

底部面板的 **Terminal** 提供完整的 PowerShell/CMD 环境：
- 支持 `node`、`npm`、`git`、`python` 等所有命令行工具
- 多终端会话管理
- 快捷键：`Ctrl+S` 保存文件
- **PowerShell 长驻会话**：首次命令后台预热宿主进程，后续命令复用同一 `powershell.exe`（每条命令独立 Runspace，变量/函数不跨命令泄漏），常规命令开销从 ~0.8–1.2s 降到 ~0.1s；含 `exit` 或 `.ps1` 脚本的命令自动回退一次性进程以保证退出码语义；超时/取消会终止整个会话进程树。`AGENT_POWERSHELL_SESSION=0` 可关闭，`AGENT_POWERSHELL_SESSION_IDLE_MS` 控制空闲回收（默认 10 分钟）

### 3.6 MCP 工具扩展

在工作区根目录创建 `.mcp/` 文件夹，放入 MCP 配置 JSON 文件，Agent 启动时自动扫描并注入自定义工具：

```json
{
  "name": "github",
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-github"],
  "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" }
}
```

---

## 4. 功能特性

### 4.1 双核 Agent 循环

1. **主 Agent**：接收用户指令，调用工具（文件、终端、Git 等），产出代码结果。
2. **评估 Agent**：独立核验主 Agent 产出，生成评估报告，决定是否继续迭代。

### 4.2 内置工具

| 工具类别 | 说明 |
|----------|------|
| 📄 文件操作 | 读取、写入（`write_file`）、精准替换（`replace_in_file`）、行号插入（`insert_in_file`）、删除工作区文件 |
| 🖥️ 终端命令 | PowerShell / CMD 命令执行（阻塞式，返回完整输出）；PowerShell 复用长驻宿主进程（每命令独立 Runspace，`exit`/`.ps1` 自动回退一次性进程） |
| 🧮 数值计算 | `calculate`：mathjs 精确求值（算术、百分比、统计、单位/进制换算）或 vm 沙箱 JS 脚本；结论与交付物中的数值必须先由它算出，禁止心算与估算 |
| 🔍 代码搜索 | `search_in_files`：按内容搜索工作区文本（字面/正则、glob 过滤、上下文行），自动跳过 `node_modules` 等依赖目录与二进制文件、识别 GBK/UTF-8，直接返回 `路径:行号: 文本` |
| 📋 文件列表 | 受控递归目录结构获取 |
| 🔀 Git 版本控制 | 查看状态、历史、差异、分支 |
| 🖼️ SVG 边界校验 | `check_svg`：解析 `transform`/`path`/图元/文本，静态检测元素是否越出 `viewBox`（含描边外扩、`<use>` 引用、嵌套视口），给出越界像素、行号与修正建议；不渲染、无原生依赖 |
| 🧊 3D 场景与资产 | `create_3d_scene` / `check_3d_asset` / `render_3d_preview` / `render_3d_animation` / `render_3d_audio` / `inspect_3d_asset` / `list_3d_assets` / `register_3d_asset`：声明式 `scene3d/v1` 场景（含 `bars`/`graph`/`text`/`line` 数据基元、`animation` 时间轴与 `audio` 音效 cue）、GLB/glTF/OBJ/STL 结构解析与静态编译检查（缓冲/索引/节点环/动画/蒙皮/时间轴预算/音效参数）、Playwright 无头渲染出图并回报三角面/包围盒/像素覆盖率、逐帧导出 PNG 序列 + APNG + 确定性音轨（WAV；有 ffmpeg 时输出带 AAC/Opus 音轨的 MP4/WebM）；资产统一归档到 `.3d/` |
| 📊 Office 文档 | `office_read` / `office_edit` / `office_render` / `office_validate` / `office_help`：docx / xlsx / pptx 的结构读取、原子批量编辑（失败回滚）、`{{key}}` 模板填充、内置 XLSX 公式引擎、PNG/HTML 渲染与 OpenXML 校验；文本工具（`read_file`/`write_file`）对 Office 容器格式主动拦截 |
| 🔌 MCP 工具 | 用户自定义 MCP 服务器工具动态注入 |
| 🧩 专项技能 | `read_skill` 按需加载内置技能（PPT 设计、Office 文档、SVG 图表、代码检视、JAR 包分析、文档写作、Markdown→PDF、联网检索、知识图谱、PostgreSQL 查询、ESB TCP 测试、3D 资产） |
| 🕸️ 知识图谱 | `kg_*`：DuckDB 独立进程（NDJSON IPC），百万级实体/关系/属性建模、RDF 风格词表（domain/range）、语义唯一性（unique/identity）、`kg_lint` 编译式校验、`kg_merge` 实体归一、多跳属性推理、PageRank/社区分析；`kg_model` → `kg_compile` → `kg_reason` 提供稳定 IR、OWL 子集联合物化、按 `buildId` 隔离的缓存及 `graph_revision` 过期保护；原始图与推理事实分离，数据仅存于工作区 `.duckdb/` |
| 🐘 PostgreSQL 只读查询与导出 | `pg_*`：连接配置文档（`.pg/pg-connections.json`，支持 `${ENV}`/`passwordEnv`/`passwordFile`）→ 每连接一个 Worker 进程（NDJSON IPC）→ 会话级默认只读 + 每条查询 `BEGIN TRANSACTION READ ONLY` + `statement_timeout`；`pg_query` 仅接受单条只读 SQL，`resultFormat:"json"` 可直接供 Workflow 表达式/循环使用；`pg_export_csv` 用服务端游标分批 FETCH + 带背压文件流导出 CSV，原子落盘且默认不覆盖；密码不进入工具输出、日志或模型上下文 |
| 🔌 企业 ESB TCP 测试 | `esb_tcp_*`：目标配置文档（`.esb-tcp/tcp-targets.json`：host/port/mode/protocol）→ **单 Worker 进程托管多个 TCP 会话**（NDJSON IPC），短连接一请求一连接、收包即关，长连接复用 socket 并自动重连重试；`esb_tcp_send` 按 `msglength`/`strhead`/`ishead`/`encoding` 自动组包解包（支持 UTF-8/GBK、`requestHex` 原始字节、`dryRun` 只组包、`includeHex` 原始字节），`esb_tcp_batch` 批量用例 + 断言 + 跳过统计，执行历史自动落 `.esb-tcp/history.jsonl`（北京时间、脱敏、可裁剪）；可被 workflow `call: tool` 编排（`outputFormat:"json"` 取数、断言失败即步骤失败、`continueOnError` 容忍预期失败） |

> 工具命名统一为「动 + 宾」（verb-object）：`write_file`、`replace_in_file`、`insert_in_file`、`replace_all_in_file`、`kg_define_attr`、`kg_list_attrs`、`kg_delete_attr`。历史「宾 + 动」名字（`file_write`、`file_replace`、`file_insert`、`file_replace_all`、`kg_attr_define`、`kg_attr_list`、`kg_attr_delete`）作为别名仍可调用，`validate_workflow` 会对它们报 `tool_deprecated` 提示迁移。

### 4.2.1 系统提示词与专项技能

系统提示词按「静态前缀 → 低频区 → 动态区」组装，并遵循「长规范下沉、按需加载」原则：

- **常驻部分**只保留角色、核心契约、工作区元信息、工具策略与技能索引；
- **数值计算契约**常驻：结论/交付物中的算术、百分比、统计、金额、单位/日期换算等数值必须由 `calculate` 或实际执行的代码算出并原样引用，凭心算、估算或记忆写出的数字视为幻觉；评估 Agent 会独立复算，不一致判为问题；
- **专业任务规范**（PPT/幻灯片、Office 文档、SVG/图表、代码检视、JAR 包分析、文档写作、Markdown→PDF、联网检索、知识图谱、ESB TCP 接口测试、3D 资产与算法可视化动画）以 `SKILL.md` 形式内置在 `server/src/config/skills/`，命中用户指令关键词时由服务端自动装配，未命中时由模型调用 `read_skill("<name>")` 按需拉取；
- 同一内容不再在 `main-agent.json`、`evaluator-agent.json` 与各服务内重复注入，避免提示词膨胀。

新增内置技能：在 `server/src/config/skills/<name>/SKILL.md` 写入 YAML frontmatter（`name` / `description` / `triggers`）与正文即可，无需改代码。

### 4.2.2 Agent 长期记忆

工作区 `.memory/` 下维护四份长期记忆，均采用「不注入快照、按需检索」策略：

| 文件 | 内容 | 保留策略 |
|---|---|---|
| `user_instructs.json` | 用户指令历史（每条带 `dialogIndex`） | 最近 `AGENT_MAX_STORED_INSTRUCTIONS` 条 |
| `user_instructs_reply.json` | 主 Agent 每轮最终回复，编号 `对话编号.回复序号`（如 `11.2`） | 与 `user_instructs.json` 的对话编号**严格一一对应** |
| `never_mistake_again.json` | 防重复犯错规则 | 最近 20 条 |
| `user_preferences.json` | 用户偏好（30 天半衰期置信度衰减） | 最近 200 条 |

另有一个后台对话计数器 `dialog_counter.json`（从 1 起单调递增，永不回退），用于给每次对话分配绝对编号。

主 Agent 与评估 Agent 均可通过 `list_main_agent_replies` / `read_main_agent_reply` 按需检索历史最终回复，从而在超长多轮会话中避免长程记忆缺失。完整规则见 [docs/MEMORY.md](docs/MEMORY.md)。

### 4.3 编辑器特性

- 🎨 Monaco Editor（VS Code 内核）提供专业代码编辑体验
- 🔤 15+ 种编程语言语法高亮与自动补全
- 📝 Markdown 实时预览切换
- 📄 PDF / 图片文件原生预览
- 🔄 Git Diff 并排对比
- ✅ 保存时自动语法检查（TS/JS/Python/Java/JSON/YAML/HTML/CSS/XML/SVG）

### 4.4 非代码文件支持

| 文件类型 | 预览方式 | 语法检查 |
|----------|----------|----------|
| `.pdf` | 原生 PDF 阅读器（文字选择/缩放/搜索） | 自动跳过 |
| `.png` `.jpg` `.gif` `.webp` | 原生图片预览 | 自动跳过 |
| `.docx` `.xlsx` `.pptx` | IDE 暂不支持可视化预览；Agent 通过 `office_*` 工具读写与渲染预览 | 自动跳过 |
| `.svg` | 源码编辑 / 图片预览 | XML 良构 + 画布越界校验 |
| `.glb` `.gltf` `.obj` `.stl` | 3D 视口（轨道/线框/网格/自动旋转/PNG 导出） | 自动跳过 |
| `.scene3d.json` | 3D 场景预览（含时间轴播放/拖动），可切回源码编辑 | JSON 解析 + scene3d 规范校验 |

### 4.5 3D 场景与资产

内置一条"AI 可自检"的 3D 生产线，资产统一沉淀到工作区 `.3d/`：

```text
.3d/
  manifest.json      # 资产索引（工具维护）
  scenes/            # <slug>.scene3d.json（声明式场景 + animation 时间轴，可 git diff）
  models/            # <slug>.glb / gltf / obj / stl
  textures/          # 贴图
  renders/           # <slug>.png 预览；动画在 renders/<slug>/（帧序列 + animation.apng/mp4）
  .temp/             # 临时产物（gitignore）
```

典型闭环：

1. `create_3d_scene` 写入 `scene3d/v1` 场景（角度制、Y 轴向上、单位米），默认立即渲染；
2. `check_3d_asset` 做静态编译检查（引用、缓冲/索引越界、贴图、时间轴与标签预算、manifest），不渲染、秒级返回；
3. 从返回值读取三角面、包围盒、**像素覆盖率**，判断主体是否过小/全黑/被裁切；
4. 覆盖同一文件迭代，直到构图达标；导入的 Blender 模型先用 `inspect_3d_asset` 看结构、`check_3d_asset` 查数据合法性、再 `register_3d_asset` 归档；
5. IDE 中直接打开场景或模型即可交互查看；需要静态图时用 `render_3d_preview`（`time` 可定格动画某一帧），交付前 `check_3d_asset path=.3d` 全量体检。
6. **算法可视化动画**：用 `bars`/`graph`/`text` 描述数据，用 `animation.tracks` 写关键帧（步骤切换 `ease:"step"`，交换用 `mode:"offset"`），`audio.cues` 按同一时间轴放音效（也可 `"audio": { "auto": true }` 自动推导），`render_3d_animation` 一次导出 PNG 序列 + APNG + 带音轨的 MP4/WebM，并回报逐帧覆盖率区间与音轨峰值用于自检；只要音轨时用 `render_3d_audio` 出 WAV/MP3。

分工原则：**资产的物理属性归 Blender（导出 GLB 勾 `+Y Up`、关闭 Draco），显示与交互归 Three.js**。完整架构、工具参考、性能预算与 Blender 导出清单见 [docs/3d-integration.md](docs/3d-integration.md)。

### 4.6 Office 文档（docx / xlsx / pptx）

以 [OfficeCLI](https://github.com/iOfficeAI/OfficeCLI) 为内核，让 Agent 直接读写真实 Office 文件，无需安装 Office：

```text
office_read(outline/element/query/issues)   →  规划 TODO
office_edit(create + operations 原子 batch) →  office_validate → office_render(screenshot/html)
```

- **单二进制、随包内置**：生产包把约 32MB 的二进制打进 `resources/officecli/<版本>/`，离线环境直接可用、不触发任何下载；源码工程首次调用才按需下载到 `<应用数据>/.officecli/<版本>/`，镜像顺序 `d.officecli.ai → ghproxy → gh-proxy → GitHub`，全部失败再走 `npm i @officecli/officecli`（默认 `registry.npmmirror.com`）；内网也可用 `OFFICECLI_PATH` 覆盖。
- **确定性 JSON**：所有命令走 `--json`，失败返回 `code` + `suggestion`，模型可自我纠正；批量操作原子提交，任一失败整体回滚。
- **自带公式引擎**：写入公式后直接读回 `computedValue`，无需打开 Excel 重算。
- **无驻留进程**：调用统一注入 `OFFICECLI_NO_AUTO_RESIDENT=1`，不长期占用文件句柄；同文档调用自动串行。
- **文本工具护栏**：`read_file` / `write_file` / 文本替换对 `.docx/.xlsx/.pptx` 直接拒绝并指向 `office_*`，避免把容器格式读成乱码或写坏。

配置项（`.env`）：`OFFICECLI_ENABLED`、`OFFICECLI_PATH`、`OFFICECLI_HOME`、`OFFICECLI_VERSION`、`OFFICECLI_MIRRORS`、`OFFICECLI_NPM_REGISTRY`、`OFFICECLI_TIMEOUT_MS`。
完整架构、工具契约、提示词改造与排障见 [docs/office-cli-integration.md](docs/office-cli-integration.md)。

---

## 5. 架构概览

系统采用 **Electron 单应用** 架构：渲染进程通过 IPC 调用主进程，主进程内置 Agent 引擎直接操作文件系统和 AI API，零网络延迟。

### 功能架构

<p align="center">
  <img src="docs/functional-architecture.svg" alt="功能架构图" width="100%"/>
</p>

### 技术架构

<p align="center">
  <img src="docs/technical-architecture.svg" alt="技术架构图" width="100%"/>
</p>

> 📄 架构图源文件：[docs/functional-architecture.svg](docs/functional-architecture.svg) · [docs/technical-architecture.svg](docs/technical-architecture.svg)

### 项目结构

```
web-ide-agent/
├── .env                          # API Key（不提交 Git）
├── package.json                  # 根 scripts（构建、启动、测试）
├── README.md                     # 项目介绍与使用指南
├── DEPLOYMENT.md                 # 生产打包与分发部署说明
├── docs/                         # 技术架构与规范文档
│   ├── STARTUP.md                # 启动与调试指南
│   ├── build-and-package.md      # 编译打包使用说明（流水线、分层部署、回滚、排错）
│   ├── layered-packaging.md       # 产物分层设计与体积实测
│   ├── deepseek-rate-limit.md    # API 限流与重试策略
│   ├── deepseek-tool-calls.md    # 工具调用与思维链协议
│   ├── deepseek_official_stream_response.md # SSE 流响应格式
│   ├── deepseek_official_thinking_mode.md   # 思考模式技术说明
│   ├── evaluation-feedback-loop-analysis.md # 评估闭环分析
│   ├── functional-architecture.svg          # 功能架构图
│   └── technical-architecture.svg           # 技术架构图
│
├── client/                       # 前端 React 19 应用（渲染进程）
│   ├── src/
│   │   ├── components/           # UI 组件（AgentChat、FileEditor、Terminal、SourceControl 等）
│   │   ├── hooks/                # React Hooks（useAgentSSE、useInlineCompletions）
│   │   ├── services/             # 服务层（electronBridge IPC 桥接、db 本地存储）
│   │   ├── providers/            # 全局状态（AgentContext、TodoContext、ProblemContext）
│   │   └── utils/                # 辅助工具（id、markdownLinks、path 等）
│   ├── package.json
│   └── vite.config.ts
│
├── server/                       # Agent 核心领域引擎（被主进程打包引用）
│   └── src/
│       ├── services/             # AgentService、AgentTurnEngine、SyntaxCheckService 等
│       ├── config/               # Agent 提示词 & 模型配置
│       │   └── skills/           # 内置专项技能（PPT/SVG/代码检视/JAR分析/文档/PDF/联网检索），按需加载
│       ├── tools/                # 内置工具集（FileTools、SystemTools、TodoTools 等）
│       └── utils/                # 辅助工具（ApiRetryUtils、PathUtils、ReasoningUtils 等）
│
└── electron/                     # Electron 桌面端宿主
    ├── src/main/
    │   ├── index.ts              # 主进程入口（窗口管理、生命周期）
    │   ├── preload.ts            # 预加载脚本（contextBridge 安全注入）
    │   └── ipc/                  # IPC 处理器（agent, file, terminal, git, settings, context 等）
    ├── scripts/
    │   └── dev.mjs               # 开发模式一键编排脚本
    ├── package.json
    └── electron-builder.yml      # 跨平台桌面打包配置
```

---

## 6. 构建 & 打包

### 单元测试

```powershell
pnpm test                 # 运行全量后端及工具链 Vitest 单元测试
```

### 本地构建

```powershell
pnpm run electron:build   # 输入预检 → 清理 → 并行编译 19 个入口 → 主进程 → 渲染层
```

构建产物：
```
electron/dist/preload.cjs        # 编译后的 preload 脚本
electron/dist/main/index.js      # 编译后的主进程
electron/dist/workers/*.cjs      # 18 个 worker
electron/dist/three/             # 3D 运行时
electron/dist/renderer/          # Vite 构建的前端静态资源（由 client/dist 同步）
client/dist/                     # Vite 原始输出
```

### 生成安装包 / 绿色版

```powershell
pnpm run electron:dist    # 编译 → NSIS 安装包 → 产物自检（34 项）→ 产物分层
pnpm run electron:pack    # 编译 → 绿色版目录 → 产物自检 → 产物分层
```

产物输出至 `electron/release/`：安装包、`win-unpacked/`、`layers/{static,app}`。
后续代码更新只需部署 `layers/app`（约 172MB，压缩后约 14MB）：

```powershell
pnpm run electron:deploy -- --target "D:\apps\DeepSeek IDE Agent" --layer app --verify
```

> 📦 编译打包全流程、分层部署、回滚与故障排查见 [docs/build-and-package.md](docs/build-and-package.md)，
> 生产安装与分发见 [DEPLOYMENT.md](DEPLOYMENT.md)，打包配置见 [electron/electron-builder.yml](electron/electron-builder.yml)

---

## 7. 常见问题

### Q: 启动报错 `node-pty` 找不到？
**A**: `node-pty` 是 C++ 原生模块，需要先安装 Visual Studio Build Tools（见[环境要求](#1-环境要求)），然后重建：
```powershell
pnpm --filter deepseek-ide-agent-electron rebuild node-pty
```

### Q: Electron 窗口白屏？
**A**: 确认 `.env` 文件存在且 API Key 有效。打开 DevTools（`Ctrl+Shift+I`）查看控制台错误。

### Q: PDF 文件无法预览？
**A**: 确保 Electron 版本 ≥ 28，且 `webSecurity: true`（默认）。如遇 `ERR_BLOCKED_BY_CLIENT`，检查是否有浏览器扩展拦截。

### Q: 终端无法输入中文？
**A**: 当前 `node-pty` + `xterm.js` 组合在 Windows 上对 CJK 字符支持有限，建议在终端中避免直接输入中文。

### Q: 如何切换 AI 模型？
**A**: 点击左下角齿轮图标 → 设置面板 → 选择或添加模型 → 保存。支持所有 OpenAI 兼容 API。

### Q: 如何添加自定义 MCP 工具？
**A**: 在工作区根目录创建 `.mcp/` 文件夹，放入 JSON 配置文件（格式见[第 3.6 节](#36-mcp-工具扩展)），重启应用即可。

---

<p align="center">
  <sub>Built with ❤️ using DeepSeek · Electron · React · TypeScript</sub>
</p>
├── package.json            ← 根级脚本
├── client/                 ← 前端（React 19 + Vite + Monaco Editor）
│   └── src/
│       ├── components/     ← UI 组件
│       ├── services/       ← electron-bridge IPC 桥接
│       └── providers/      ← React Context
├── server/                 ← Agent 核心逻辑（被 Electron 主进程引用）
│   └── src/
│       ├── config/         ← Agent 提示词配置
│       ├── services/       ← AgentEngine、McpService、GitService 等
│       └── tools/          ← Agent 工具实现
├── electron/               ← Electron 桌面应用
│   └── src/
│       └── main/
│           ├── index.ts    ← 主进程入口
│           ├── preload.ts  ← 安全桥接
│           └── ipc/        ← IPC 处理器（agent/file/terminal/git/...）
└── docs/
    ├── STARTUP.md                  ← 启动指南
    ├── duckdb-knowledge-graph.md   ← DuckDB 知识图谱架构与使用规范
    ├── pg-config-guide.md          ← PostgreSQL 工具新用户配置指南
    ├── pg-session-worker.md        ← PostgreSQL 只读会话 Worker 架构与使用规范
    ├── esb-tcp-config-guide.md     ← ESB TCP 工具新用户配置指南
    └── esb-tcp-worker.md           ← ESB TCP 接口测试 Worker 架构与使用规范
```

---

## 11. 安全提醒

- ❌ **不要提交**：`.env`、API Key、Token、密码、私钥证书
- ❌ **不要提交**：`node_modules/`、`dist/`、`.temp/`、临时缓存文件
- ✅ **提交前检查**：
  ```bash
  git status
  ```
- `.env.example` 仅包含示例值，可安全提交；`.env` 已在 `.gitignore` 中排除
