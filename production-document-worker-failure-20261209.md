# 生产 PDF 转 Markdown 文档 Worker 启动失败修复

## 任务要求

### 用户原始 QUERY
> 阅读图像，生产环境 pdf 转md 失败，深度分析代码，找到根因，修复bug，并设计测试案例验证

截图显示 `document_to_markdown` 调用失败，错误为“文档Worker在就绪前退出”。

### 明确调整
无

### 需求清单
- r1（must/content）：复现并定位生产环境 Document Worker 在 ready 前退出的根因。
- r2（must/content）：修复 Document Worker 启动、原生依赖或打包布局问题，确保 PDF 转 Markdown 可用。
- r3（must/content）：设计并执行测试，至少覆盖 Worker ready、依赖解析和实际文档转换路径。
- r4（must/delivery）：重新编译打包，验证生产包不依赖开发机 node_modules、不联网即可启动文档 Worker。
- r5（must/delivery）：交付修复说明与完整生产目录。
- r6（must/delivery）：不创建 Git 提交，保留用户现有未提交改动。

## 环境理解
- 工程：`D:\web-ide-agent`；生产目录：`electron\release\win-unpacked`。
- 上轮已修复外置 Agent worker 的 sharp 模块搜索路径，通过 `agentWorkerModulePaths.cjs` 注入生产 NODE_PATH。
- 当前错误发生在 Document Worker 就绪握手前，不能归因于 PDF 文件内容。

## 规划及进度

### 当前计划
- [x] 复现 Document Worker 退出，采集 stderr 和退出码。
- [x] 定位并修复启动/原生依赖/打包根因。
- [x] 增加 Worker ready 与实际转换回归测试。
- [x] 重打生产包并验证。
- [x] 交付证据与修复说明。

### 未解决项与下一步
- 无。修复报告已导出；部署时必须整目录复制新的 `electron/release/win-unpacked`，不能只复制 exe。

## 关键证据及证据分析
- 截图：`document_to_markdown` 调用返回“文档Worker在就绪前退出”。
- 直接以生产 `DeepSeek IDE Agent.exe` + `ELECTRON_RUN_AS_NODE=1` 启动 `resources/workers/documentWorker.cjs`，在干净 HOME/项目根下输出 ready，证明 bundle 本身可在中性环境启动；heredoc 关闭 stdin 会中止转换，不作为失败证据。
- 生产打包探针已有 `runtime:document-worker` 与 `runtime:document-pdf-quality-offline`，本机 24/24 通过。
- 使用开发 Electron `utilityProcess` 执行生产 `agentWorker.cjs`，发送 init + `tool:execute(document_to_markdown)`，真实工具成功转换 sample.pdf：1304 bytes、8 headings、5 table rows、1245ms，输出文件存在。
- `documentWorker.cjs` 在第 76 行静态 `require("docling.rs")`，ready 之前已加载原生模块；`docling.rs` 的 `index.js` 顶层加载 `native.js`，进一步加载 `docling-rs.win32-x64-msvc.node`。
- `dumpbin /dependents` 显示该 `.node` 依赖 `MSVCP140.dll`、`MSVCP140_1.dll`、`VCRUNTIME140.dll`、`VCRUNTIME140_1.dll`、`DirectML.dll` 等；生产 `win-unpacked` 根目录未发现这些 DLL，当前本机系统目录均有。
- 只复制 exe 到临时目录的对照实验无效（0xC0000135 是 Electron 根 DLL 缺失）；完整生产根目录的对照实验 ready 成功，且放在应用根目录的无效 DirectML/VC DLL 未命中，说明需要把测试 DLL 放到 `.node` 同目录验证加载顺序。
- 修正后的隔离实验把无效 DirectML/VC DLL 放在 docling `.node` 同目录，导致 `docling.rs` 加载失败并报告 `is not a valid Win32 application`，证明该位置会优先影响原生依赖解析。
- 修复：`documentConversion.ts` 移除顶层 `import ... from 'docling.rs'`，改为转换时动态加载并包装为 `MODEL_DEPENDENCIES_MISSING` 结构化错误，ready 不再依赖原生 DLL。
- 修复：新增 `electron/scripts/after-pack-document-runtime.cjs`，把官方 Microsoft.AI.DirectML 1.15.4 x64 和 Visual C++ Redistributable DLL 复制到生产 `resources/app.asar.unpacked/node_modules/docling.rs-win32-x64-msvc`，逐项校验 PE machine=0x8664。
- 修复：`electron-builder.yml` 注册 `afterPack: scripts/after-pack-document-runtime.cjs`；`package-probe.cjs` 新增 `resources:docling-runtime` 检查。
- 已 vendoring x64 DLL：DirectML.dll 18,527,776 bytes、msvcp140.dll 575,568、msvcp140_1.dll 35,920、vcruntime140.dll 120,400、vcruntime140_1.dll 49,776；DirectML 许可证和第三方声明一并随包。
- 验证：`pnpm --dir electron run build:document-worker` 通过，新 bundle 无顶层 `require("docling.rs")`，动态 import 位于转换调用中；`pnpm --dir server run typecheck` 通过；文档专项 5 文件/21 测试通过（含真实 PDF/DOCX/PPTX 转换、会话隔离、超时恢复）。
- 打包：`pnpm --dir electron run pack` 成功；afterPack 正确复制 x64 运行库；生产探针 25/25 通过，包含新增 `resources:docling-runtime`、原生模块加载、离线 PDF quality 转换（8 headings、5 table rows、1265ms）、sharp、node-pty、DuckDB、Office、PG、ESB、TypeScript、浏览器等。
- 真实 Agent 链路：用 Electron utilityProcess 启动本次生产包 `resources/workers/agentWorker.cjs`，通过 `init` + `tool:execute(document_to_markdown)` 转换 sample.pdf 成功；1304 bytes、8 headings、5 table rows、1258ms，输出文件存在，Agent worker 正常退出。
- 生产包 `resources/.env` 不存在；未创建 Git 提交。

## 工具使用与问题反馈
- 无。

## 中间产物与文档
- 本工作文档：`D:\web-ide-agent\production-document-worker-failure-20261209.md`。
- 交付报告：`D:\web-ide-agent\production-document-worker-fix-report-20261209.md`（已导出）。
- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`。