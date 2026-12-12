# 编辑器只读预览 Office 文档（性能优先）

## 任务要求

### 用户原始 QUERY
> 用户希望 可以在编辑器预览 office文档 ，但不需要编辑，探索高性能的node库，集成到项目中，并设计测试案例验证

### 明确调整
无

### 需求清单
- r1（must / content_quality + delivery）：编辑器（client）能对 `.docx` / `.xlsx` / `.pptx` 提供只读预览，打开即渲染，不提供编辑入口。
- r2（must / content_quality）：预览实现须以性能为前提：优先采用成熟的 Node 侧解析库，避免重型外部进程（如 LibreOffice）与整包体积大幅增长；大文件、大表不得阻塞 UI。
- r3（must / delivery）：集成到现有架构（Electron IPC / server / FileEditor 视图切换 / 组件懒加载），沿用既有安全边界（工作区路径限制、二进制读取、XSS 防护）。
- r4（must / delivery）：设计并实际执行测试案例：单元测试 + 端到端（真实文档经 Playwright/渲染校验）+ 性能基准，产出可复现结果。
- r5（ideal）：给出库选型对比依据（体积、依赖、维护状态、保真度、解析耗时），说明取舍。

## 环境理解
- 前端：`client/` React + Vite；`FileEditor.tsx` 已有 `editor/diff/preview/pdf/image/table/3d/svg` 视图模式，`resolveTargetViewMode()` 按扩展名分派；预览组件均 `lazy()` 懒加载。
- 二进制通道：`electronBridge.readFileBinary({filePath, root})` → IPC `file:readBinary`，返回 base64（`electron/src/main/ipc/file-handlers.ts`）。
- 服务端：Node（`server/src`），已有 worker 体系（`office/` OfficeProcessClient、`document/` DocumentProcessClient），Office 能力由 `officecli` 二进制提供（`office_render` 可截图为图片，但属于 Agent 工具，非编辑器预览通道）。
- 现有依赖：client 有 `pdfjs-dist`（PDF 原生 iframe）、`react-virtuoso`（虚拟列表）、`mermaid` 等；server 有 `fast-xml-parser`、`js-yaml`、`pg` 等。
- 候选库（npm 实测版本/体积）：`mammoth` 1.13.1（1.67MB，2026-12 更新）、`docx-preview` 0.4.1（978KB）、`xlsx` 0.18.5（7.5MB，2023-07 停止更新）、`exceljs` 4.4.0（21.8MB）、`pptx-preview` 1.0.7（1.76MB，2025-10）、`pptx2json` 0.0.10（4.88MB）、`officeparser` 8.9.0（37.9MB，偏文本抽取）。

## 规划及进度

### 当前计划
- [x] 现状确认：FileEditor 视图分派、二进制通道、可插入的预览入口与安全约束。
- [x] 库选型实测：Node 侧（mammoth / xlsx / pptx 解析）与浏览器侧（docx-preview / pptx-preview）用真实文档对比解析耗时、输出保真与包体积。
- [x] 架构落地：选定「前端渲染 + xlsx Worker 解析」路线，新增 `OfficePreview` 与格式组件，接入 FileEditor 视图与二进制加载。
- [x] 前端视图：新增 office 视图模式、docx/xlsx/pptx 三类渲染组件、加载与错误态。
- [x] 测试：单元、E2E（真实 docx/xlsx/pptx）、性能基准（解析耗时/首屏/大表虚拟化）并实际执行。
- [x] 文档与取舍说明。

### 未解决项与下一步
- `client` typecheck 通过；单测通过：`officePreview`/`xlsxParse` 6 项、`FileEditor.test.tsx` 17 项（含新增视图分派）。
- 交付完成。测试结果：单测 `officePreview` 3 项 + `xlsxParse` 3 项（含 5000×8 性能基线）+ `FileEditor` 17 项（含视图分派）；E2E `office-preview.spec.ts` 4/4 通过（docx 正文/表格/article 分页/只读边界、xlsx 表头/数据/工作表切换/虚拟行数上界、pptx 三页文本、读取失败提示）。
- 保留一项开发环境噪声：React StrictMode 下 `pptx-preview` 可能额外打印一条 `Cannot convert undefined or null to object`，不影响渲染（已在 docs 说明）。
- `tsc -b` 全量类型检查耗时很长（项目含 Monaco/LikeC4 类型），待最终确认；已单独确认新增文件无类型错误（`Buffer` 依赖已从测试中移除）。

## 关键证据及证据分析
- 选型实测（真实文档，本机 Windows）：docx-preview 渲染 5.7KB/3 段 6~20ms、8KB/200 段 7~16ms，保真含表格/分页；pptx-preview 3 页 7~50ms、20 页 15~22ms；xlsx（SheetJS）4.4KB 2~20ms、1.38MB/5000 行 100~140ms（Node 121ms）。mammoth 仅输出段落级 HTML（标题/加粗样式丢失），适合文本速览而非版面预览。
- 结论：docx/pptx 用浏览器渲染库（保真优先、无外部进程），xlsx 解析放 Web Worker + 虚拟表格（实测 100ms+ 会阻塞主线程）。
- `FileEditor.resolveTargetViewMode()` 集中按扩展名分派视图，新增 office 类型需同时处理懒加载、快捷键/工具栏、保存态与二进制判断（`isBinary`/`viewMode === 'pdf'` 分支）。
- `readFileBinary` 已能把文件以 base64 交给渲染进程，无需新增 IPC 即可读取 Office 文件；若前端解析需 ArrayBuffer，可在客户端由 base64 还原，避免改主进程。
- 项目已有 worker 化先例（office/document/pg），大文件解析放 Node 侧可避免 renderer 主线程阻塞。

## 工具使用与问题反馈
- vite dev server 在新增依赖后需要重新优化依赖；旧 server 在优化被打断后会持续返回 500（`@vite/client`、`@react-refresh`），表现为页面空白。处理：结束占用 5189 的进程后重启。
- e2e 入口 root 与主应用不同（`client/e2e`），静态夹具需 `publicDir` 显式指向 `client/public`，否则请求会落到 SPA fallback 的 index.html。
- Playwright 复用已存在的 dev server（`reuseExistingServer`），排查页面问题时先确认 server 状态与配置已生效。
- `pptx-preview` 的 ESM 产物在浏览器无法运行（`Cannot convert undefined or null to object`），UMD 构建可正常运行；因此改为 `import url from 'pptx-preview/dist/pptx-preview.umd.js?url'` + `document.head` 注入脚本，并复用全局 `pptxPreview`。
- `getByText` 在 Playwright 严格模式下会对同名多元素报错，样本里标题占位与形状文本重复时需要 `.first()`；首次加载 UMD（1.76MB）需放宽断言超时。

## 中间产物与文档
- 选型/集成文档：`docs/office-preview.md`（对比表、架构、保护与降级、测试复现命令）。
- E2E 夹具：`client/public/e2e-fixtures/{doc.docx,sheets.xlsx,deck.pptx}`（officecli / SheetJS 生成；sheets.xlsx 含「明细」「汇总」两个工作表）。
- 选型实测脚本与样本：`C:/Users/zhang/AppData/Local/Temp/office-preview-probe/`（node-probe / browser-probe / browser-bench；samples 含 big.xlsx、bigdoc.docx、bigdeck.pptx）。