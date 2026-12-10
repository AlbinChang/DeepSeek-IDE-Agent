# 文件内容检索底层切换 ripgrep

## 任务要求

### 用户原始 QUERY

> 把文件搜索、工具search_file等等上层文件内容检索的功能，底层用性能更强大的ripgrep库，但不要改上层代码，保持对上层代码的兼容，只换底层
> 全面扫描代码进行优化，并设计测试案例验证

### 明确调整

无。

### 需求清单

- r1（must）：上层检索功能（编辑器文件搜索、Agent `search_in_files` 工具等）底层改用 ripgrep 执行实际扫描。
- r2（must）：不修改上层调用代码，保持既有 API 契约与返回结构兼容（IPC `file:search` 的 `{success,results:[{path,line,content}]}`、`FileTools.searchInFiles` 的 `{status,query,matchedFiles,scannedFiles,truncated,matches:[{path,line,text,isMatch}]}` 及全部错误码）。
- r3（must）：保留现有检索语义——忽略目录/Agent 内部目录、点目录白名单、二进制跳过、编码识别（GBK/UTF-8/UTF-16/BOM）、大小写、glob、regex、contextLines、maxResults 上限、超时与取消。
- r4（must）：全面扫描仓库检索链路，覆盖所有上层入口，不遗漏。
- r5（must）：性能确有提升，设计测试案例（等价性、语义兼容、边界、并发取消、性能对比）验证，功能无回归。
- r6（must）：生产离线包内可用（rg 二进制随包分发 + 打包探针验证），不依赖目标机联网或已装工具。
- r7（must）：不创建 Git 提交。

## 环境理解

- 两条检索链路：`electron/src/main/ipc/file-handlers.ts` 的 `file:search`（SearchPanel 防抖 250ms、绝对路径、文件名优先 + 内容首行匹配、2.5s 预算、5000 文件/300 候选上限）；`server/src/tools/FileTools.ts:1386 searchInFiles`（Agent 工具，相对路径、contextLines、glob、regex、编码探测）。
- 调用面：`server/src/services/AgentService.ts:561` 注册 `search_in_files`；`client/src/components/SearchPanel.tsx:51` → `electron-bridge.searchFiles` → preload `file:search`；`server/src/workflow/workflowToolPolicy.ts` 白名单；`toolNames.ts` 旧名 `search_files` 别名。无 REST 检索路由；`scene3d/manifest.ts` 的 includes 是资产元数据过滤，不属文件内容检索；fileTreeWorker 无搜索。
- 目录过滤单一真值源：`server/src/utils/IgnorePaths.ts`（SEARCH_SKIP_DIRS / WORKSPACE_VISIBLE_DOT_DIRS / AGENT_INTERNAL_DIRS / shouldSkipSearchDir）；FileTools 另有 BINARY_EXTENSIONS + SEARCH_MAX_FILE_BYTES(2MB) + SEARCH_MAX_SCAN_FILES(5000)；file-handlers 另有更宽的 BINARY_EXTENSIONS 与 LOCK_FILES、256KB 内容扫描上限。
- 仓库当前无 ripgrep 依赖、无 rg 二进制；`lightsandbox/node/rg` 只是 shell 包装脚本（不可分发），真实 `rg.exe` 15.0.0（+pcre2、AVX2）来自 `@vscode/ripgrep@1.18.0` 的 `@vscode/ripgrep-win32-x64` 平台包，npmmirror 安装 5s 成功、二进制 5.4MB。
- rg 实测能力：`--json`、`--hidden`、`--no-ignore`、`-g/--glob`、`--glob-case-insensitive`、`--max-filesize`、`--max-depth`、`-m`、`-F`、`-i/-s`、`--path-separator`、`--stats`、`--sort`、`--auto-hybrid-regex`（lookahead 等 PCRE2 语法实测可用）、UTF-16 BOM 文件透明解码、`--encoding=gb18030` 可命中 GBK 中文；退出码 0/1/2 = 命中/无命中/错误。
- 实测吞吐：本仓库 `--files` 列出（含 hidden、排除 node_modules/.git/dist/release）11063 文件 0.19s；内容检索约 1.0–1.5s。
- 打包约束：`files` 只收 `dist/**`、`package.json`；跨包资源走 `extraResources`（officecli/docling 模式）；原生/外置二进制需随包目录存在，`verify-package.mjs` + `package-probe.cjs` 做离线自检（现 32 项）。
- 已确认：rg 的 glob 组合能否精确复刻"未知点目录跳过 + 白名单点目录可检索"（已实测：不可行），最终采用 `--hidden` + 枚举负向 glob + 结果侧按 `shouldSkipSearchDir` 复核。

## 规划及进度

### 架构决策

1. 新增单一底层检索引擎 `server/src/utils/RipgrepSearch.ts`：rg 二进制发现（生产 resources → app/node_modules 平台包 → 系统 PATH 真实二进制 → 不可用）、进程启动与 `--json` 解析、超时/取消（kill）、结果后处理与回退。
2. 上层零改动：仅在 `FileTools.searchInFiles` 与 `file:search` handler 内部改为"调用引擎 + 保持原返回结构"，原 JS 扫描逻辑保留为等价回退实现（rg 不可用时使用），行为与契约不变。
3. 语义对齐策略：rg 负责文件发现与逐行命中，命中后对少量命中文件用既有 `FileIO.decodeBuffer` 解码取精确原文行，保证 `text`/contextLines 与旧实现一致；目录/文件过滤同时下发 rg glob 并在结果侧按 `IgnorePaths`/`BINARY_EXTENSIONS` 复核，避免 glob 语义漂移。
4. 离线分发：rg.exe 置于 `electron/resources/ripgrep/<platform>-<arch>/`，经 `extraResources` 进包；`build:ripgrep` 脚本从 `@vscode/ripgrep-*` 平台包复制（本机已验证），打包探针新增 rg 存在性 + 真实执行断言。
5. 编码策略：默认 UTF-8/UTF-16（rg 内建）；非 ASCII 查询在默认通道无命中时以 `--encoding=gb18030` 补一趟，复刻旧实现的 GBK 识别能力。
6. regex 策略：`--auto-hybrid-regex`，兼容 JS 侧常用的 lookahead 等 PCRE2 写法；rg 报正则错误时回退旧 JS 正则通道，保持 `INVALID_REGEX` 语义。

### 任务拆解与步骤

- [x] T1 实测并确定 rg 过滤/编码/正则语义与回退矩阵。
- [x] T2 实现 RipgrepSearch 引擎 + rg 二进制发现与打包分发。
- [x] T3 改造 `FileTools.searchInFiles` 与 `file:search` 内部实现，保持上层零改动。
- [x] T4 设计并执行测试：等价性、语义兼容、边界、并发取消、性能对比；server 全量与类型检查。
- [x] T5 Electron 构建 + 生产打包离线探针，整理并导出交付报告。

### 未解决项与下一步

- 已完成交付；残余风险见交付报告：`scannedFiles` 口径微调、非 GBK 旧编码可能漏检、极端 Unicode 大小写折叠、小规模检索进程开销、包体积 +5.4MB。
- rg 二进制与 officecli 一致：不纳入 Git（`*.exe` 仍被忽略），由 `build:ripgrep` 构建期准备。

## 关键证据及证据分析

### ripgrep 语义实测矩阵（rg 15.0.0，@vscode/ripgrep 1.18.0 平台包）

| 事项 | 实测结论 | 对实现的影响 |
| --- | --- | --- |
| 点目录再包含 | `--hidden -g '!.*/'` 之后再给 `**/.workflow/` 等正向 glob，结果为空；不带 `--hidden` 时正向 glob 也无法命中点目录 | 必须用 `--hidden` + 仅枚举负向 glob（SEARCH_SKIP_DIRS ∪ AGENT_INTERNAL_DIRS），未知点目录靠结果侧 `shouldSkipSearchDir` 复核 |
| 无排除的全仓扫描 | `--no-ignore --hidden` 不加任何 glob 扫 D:/web-ide-agent 无命中耗时 99.3s（进入 node_modules/release/logs） | 负向 glob 必须始终下发，否则性能反而劣化 |
| 带排除的仓库扫描 | 同仓带 `-g '!node_modules/' -g '!.git/' -g '!dist/' -g '!release/' -g '!*.map'` 命中 50 处、开档 9 文件，1.34s（含进程启动） | 满足 r5 性能提升；旧实现 2.5s 预算内只读 300 个候选文件，覆盖面更小 |
| `--max-filesize` | 显式文件参数不受其约束（440KB 文件配 256K 仍全量命中）；目录遍历时生效（配 256K 时该文件被跳过） | 单文件目标必须在调用侧自行做尺寸上限判定 |
| NUL 二进制 | 含 NUL 文件在 `--json` 下仍返回首个 match，并在 end 事件给 `binary_offset` | 需结果侧 NUL 哨兵复核，才能等价旧实现「含 NUL 整文件跳过」 |
| UTF-16 | 带 BOM 的 UTF-16LE/BE 文件 rg 直接命中 ASCII 词 | 行号与解码文本仍需结果侧 `FileIO.decodeBuffer` 对齐 |
| GBK/中文 | 默认通道命中行输出为乱码（仅字节匹配）；`--encoding=gb18030` 通道可正确命中中文 | 非 ASCII 查询需补一趟 gb18030；文本仍以重读解码为准 |
| 正则兼容 | 默认引擎拒绝 `(?=\s)`（rc=2）；`--auto-hybrid-regex` 实测命中且正常退出 | regex 通道用 auto-hybrid，rg 报正则错时回退 JS 引擎并保留 INVALID_REGEX 语义 |
| PCRE2 | 该构建 `features:+pcre2`，lookahead 可用（AVX2 运行时 SIMD） | 无需为 PCRE2 单独分发 |
| `-m 1` | 每文件仅首行命中，10 文件得 10 行 | 用于 file:search 内容通道（旧实现每文件只记首个命中） |
| `--files` + glob | `--files -g '*WORK*'`（`--glob-case-insensitive`）返回 111 项，可作文件名快速通道 | 对齐旧实现「文件名优先匹配、line:0」 |
| 取消 | 中途 SIGKILL 后已收到 4290 字节、19 行 NDJSON 全部可解析、末行完整 | 流式解析可安全早停/取消 |
| 路径分隔符 | `--path-separator /` 在 Windows 生效（shell 内需写 `//`，spawn 数组参数不受影响） | 用 spawn 数组参数并固定分隔符，便于绝对路径换算 |
| 退出码 | 0 命中 / 1 无命中 / 2 错误（含路径不存在，`--no-messages` 仍为 2 但静默） | 只有 rc=2 且无事件时才判定为需回退的错误 |
| 二进制形态 | `lightsandbox/node/rg` 是 405 字节 sh 包装脚本（不可分发）；真实 PE 为平台包 `bin/rg.exe` 5,429,760 字节 | 发现逻辑必须校验 PE/MZ 头，PATH 探测不得选中包装脚本 |
| 安装可用性 | `@vscode/ripgrep@1.18.0` 经 npmmirror 安装 5s、无 postinstall、平台包直出 rg.exe | 作为 devDependency + 构建期复制到 resources 可行 |

### 实施与测试结果

- 新增 `server/src/utils/RipgrepSearch.ts`：rg 发现（env → 打包副本 → node_modules 平台包 → PATH，均校验 PE/ELF）、NDJSON 流式解析、超时/取消/早停、UTF-8 与 gb18030 并行通道、目录先于文件的稳定排序、`--crlf` 修正正则尾锚点。
- 新增 `electron/scripts/copy-ripgrep.mjs` 与 `build:ripgrep`，rg 15.0.0 落位 `electron/resources/ripgrep/win32-x64/rg.exe`（5,429,760B，附 NOTICE/SHA256），`extraResources` 进包。
- `FileTools.searchInFiles` 改为 rg 优先：rg 做文件级预筛，命中文件再用 `FileIO.decodeBuffer` 逐行复核（保留 NUL 哨兵、二进制扩展名、glob、contextLines、400 字截断、maxResults 截断与错误码）；纯 JS 通道保留为回退。
- `file:search` 改为 rg 优先：`--files` 文件名通道 + `-m 1` 内容首行通道，保留 `SEARCH_ABORTED`、2.5s 预算、256KB 上限、`[文件名匹配]` 契约、未知点目录结果侧复核；原 BFS 实现作为回退。
- 测试证据：引擎 8/8、FileTools rg↔JS 对拍 6/6（含 GBK、CRLF 正则、contextLines、截断、错误码、3000 文件性能）、`file:search` 7/7（含两通道结果一致）、既有 FileTools 35 + AgentSessionState 6 全通过；server `tsc --noEmit` 通过。
- 性能：3000 文件稀疏命中场景 rg 通道快于 JS 通道（断言通过）；仓库级扫描带排除 1.34s（无排除对照 99.3s）。

## 工具使用与问题反馈

- 探针脚本把 4 万行命中直接 print 导致输出被截断，改为只输出计数与样本；后续探针一律先聚合再打印。
- 一次 Bash 探针因命令含 `rm -rf` 触发 `[DELETION_PLAN_REQUIRED]`，改为使用全新唯一目录，不做删除；探针未产生副作用。
- 首次种子脚本 Python 笔误（`write('findme top\n'*3)` 以 str 写入二进制模式）导致 dot 目录未生成，glob 结论当轮不可用，已重跑。

## 中间产物及文档

- 探针目录：`C:\Users\zhang\AppData\Local\Temp\rgprobe-b-20261211`、`rgprobe-c-20261211`、`rgprobe-d-20261211`；参考 rg 二进制：`C:\Users\zhang\AppData\Local\Temp\rgnpm-20261211\node_modules\@vscode\ripgrep-win32-x64\bin\rg.exe`（15.0.0）。
- 交付报告：`D:\web-ide-agent\search-ripgrep-engine-report-20261211.md`。
- 生产产物：`D:\web-ide-agent\electron\release\win-unpacked`（打包自检 33/33）。
- 上一任务文档（已完成交付）：`workflow-asset-hierarchy-20261210.md`、`workflow-asset-hierarchy-report-20261210.md`。
