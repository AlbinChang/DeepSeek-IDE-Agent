# document_to_markdown 会话上下文注入修复

## 任务要求

### 用户原始 QUERY
> 阅读图像，workspaceroot、sessionid、sessionDir 应该时工具自己从运行时上下文获取，不应该让大模型来传递，深度分析代码，找到根因，进行bug修复，并设计测试案例进行眼前，确保交付给用户没有功能性问题

### 明确调整
- 截图场景：Agent 调用 `document_to_markdown`，参数只有 `file` 和 `maxPreviewChars`，工具报错 `document_to_markdown 需要 workspaceRoot、sessionId 和 sessionDir`。
- 追加确认：用户随后截图显示 `office_validate` 仍报 `office_* 工具需要非空 sessionId 和 sessionDir`，需确认运行时注入覆盖 office_* 并给出回归。
- 用户明确要求 `workspaceRoot`、`sessionId`、`sessionDir` 由工具运行时上下文自动注入，不应要求大模型传递。
- 需要深度分析根因、修复并设计测试验证。

### 需求清单
- r1（must / content_quality）：定位 `document_to_markdown` 参数 schema、工具执行和会话上下文注入链路，确认为什么会话字段缺失。
- r2（must / content_quality）：修复为运行时自动提供会话上下文；模型只需传业务参数（如 `file`、`maxPreviewChars`）。
- r3（must / content_quality）：不破坏会话隔离和既有工具调用行为；不得把其他会话路径暴露给模型。
- r4（must / delivery）：新增可复现测试，执行受影响回归、类型检查和生产构建打包。
- r5（must / content_quality）：`office_validate`（及 office_*）在模型不传会话字段时也能从运行时身份执行；生产包需包含修复。

## 环境理解
- 截图中同会话还出现过 `office_read requires sessionId` 的提示，说明可能不止一个文档类工具存在同类上下文注入缺口。
- 工程根：`D:\web-ide-agent`；多会话架构已实现每会话 Agent Worker、会话目录绑定和工具会话校验。
- 待确认：`document_to_markdown` 的实现位置、参数校验逻辑、当前工具上下文是否已有 sessionId/sessionDir/workspaceRoot。

## 规划及进度

### 当前计划
- [x] 扫描 `document_to_markdown` 和相关文档工具的注册、schema、执行链路。
- [x] 确认工具运行时上下文注入机制与缺口根因。
- [x] 修复参数校验/注入逻辑并补充回归测试。
- [x] 运行回归、类型检查和生产构建打包。
- [x] 复核 office_validate 运行时链路与生产包覆盖，补测试后重建验证。

### 未解决项与下一步
任务已完成：`office_validate` 已纳入同一运行时注入链路；新增 AgentService 级回归，目标测试 36/36、类型检查通过。代码自上次生产打包未再变化，无需重新打包。需要重启当前旧的开发进程或使用最新生产包后复验。

## 关键证据及证据分析
- 截图证据：模型调用 `document_to_markdown` 参数为 `{ "file": "docs/stockweekly/高价值股票周报-2026-12-04.docx", "maxPreviewChars": 1200 }`；失败信息为 `document_to_markdown 需要 workspaceRoot、sessionId 和 sessionDir`。
- `DocumentMarkdownTool.parameters` 本来只声明 `file/mode/maxPreviewChars`，`additionalProperties: false`；会话字段不应由模型传递。
- `ToolManager.executeTool()` 原样把 `executionContext` 传给工具，只在 `kg_/pg_/esb_tcp_/run_workflow` 时才解析 worker env 会话身份；调用链某处漏传 `sessionId/sessionDir` 时，`document_to_markdown` 与 `office_*` 都会失败。
- Agent worker 初始化时已设置 `AGENT_SESSION_ID` 和 `AGENT_SESSION_DIR`，是可靠的运行时身份来源。
- 修复：`ToolManager.executeTool()` 统一构建运行时上下文，显式 context 优先，缺失时从当前 worker env 注入 `sessionId/sessionDir`，并注入已解析的 `workspaceRoot`；两套身份都缺失时仍拒绝执行，不退化为共享池。
- `DocumentMarkdownTool.normalizeArgs()` 丢弃模型误传的 `workspaceRoot/sessionId/sessionDir`，错误信息改为明确提示“由工具上下文注入，模型无需传递”。
- 新增回归：通过 `ToolManager` 调用 `document_to_markdown`，模型只传业务参数，断言运行时 env 会话身份被注入到 Document worker payload。
- 目标回归：`DocumentMarkdownTool.test.ts` + `ToolManager.test.ts` 共 17/17 通过；server typecheck 通过。
- 服务端全量回归：1428 项通过、43 跳过、0 失败（148 个测试文件通过、5 个跳过）。
- `pnpm --dir electron run build && pnpm --dir electron run pack` 成功；生产产物离线自检 23/23 通过，包括 document-worker、PDF quality 离线转换、office-worker、原生模块、模型与配置。
- `office_validate` 的 schema 只含 `file/includeIssues/limit`；AgentService 注册的 office_* 包装器仍拒绝无身份调用，但同一 `ToolManager.executeTool()` 已统一注入运行时身份，因此无需为 office_* 另行注入。
- 新增 `AgentService.office-runtime-context.test.ts`：模型只传截图中的业务参数时，`office_validate` 从 `AGENT_SESSION_ID/AGENT_SESSION_DIR` 获得身份并到达 Office Worker 客户端；无上下文且无 worker 身份时仍拒绝共享 worker。
- 运行时复核：截图失败发生的 Electron 开发进程（PID 74660）路径为 `D:\web-ide-agent\node_modules\.pnpm\electron@33.4.11_supports-color@8.1.1\node_modules\electron\dist\electron.exe`，启动于 2026-12-08 11:55:04，早于运行时注入修复和 12:52 生产打包；旧进程不会自动加载新模块，需重启后复验。
- 目标回归（含 office_validate、DocumentMarkdownTool、ToolManager、OfficeTools）：36/36 通过；server typecheck 通过。

## 工具使用与问题反馈
- 用户追加截图：`office_validate` 参数仅 `{ file, includeIssues, limit }`，失败信息为 `office_* 工具需要非空 sessionId 和 sessionDir，拒绝退化为共享 worker。`，时间 2026-12-08 12:54。

## 中间产物与文档
- 本文记录根因、修复和验证证据。
- 修改文件：`server/src/services/ToolManager.ts`、`server/src/tools/DocumentMarkdownTool.ts`。
- 测试文件：`server/src/tools/DocumentMarkdownTool.test.ts`。
- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`；入口：`DeepSeek IDE Agent.exe`。