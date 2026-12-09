# Workflow 引擎不可用与 `run_workflow` 空结果分析

## 任务要求

### 用户原始 QUERY
> run_workflow result:null对应 WORKFLOW_ENGINE_UNAVAILABLE 禁用协议非异常
> 没看懂，深入分析一下，是不是workflow的代码有bug

### 明确调整
- 解释为什么日志中表现为 `result:null`，以及 `WORKFLOW_ENGINE_UNAVAILABLE` 代表什么。
- 结合当前代码与真实调用链判断是否存在 Workflow 代码 bug，不要停留在日志措辞层面。
- 如确认是代码缺陷，给出根因、影响范围、修复与验证；如只是预期协议，给出证据和边界。

### 需求清单
- r1（must / content_quality）：还原 `run_workflow` 从工具调用到结果/异常返回的完整链路，解释 `result:null` 的生成位置。
- r2（must / content_quality）：确认 `WORKFLOW_ENGINE_UNAVAILABLE` 的触发条件、是否属于禁用协议、是否意味着代码缺陷。
- r3（must / content_quality）：检查生产/开发环境 Workflow Worker 入口解析、引擎注入、异常吞掉与 UI/日志可观测性，判断是否存在真实 bug。
- r4（must / delivery）：若存在缺陷，实施最小修复并补测试；交付结论、证据、影响与验证结果。

## 环境理解
- 工程：`D:\web-ide-agent`；生产包目录 `electron\release\win-unpacked`。
- `WorkflowService.run()` 在 `config.workflow.enabled === false` 时返回 `WORKFLOW_DISABLED`；在总开关开启但 `engine === null` 时返回 `WORKFLOW_ENGINE_UNAVAILABLE`。
- Agent Worker 启动后按会话初始化 `ProcessWorkerWorkflowEngine`；初始化失败会被 catch 并只打印 warning，之后 `run_workflow` 会得到 engine unavailable。
- 待确认：真实日志中的 `result:null` 是 ToolLogger 字段、Agent 工具消息，还是 UI 对异常的脱敏序列化。

## 规划及进度

### 当前计划
- [x] 定位真实日志与工具结果序列化路径，解释 `result:null`。
- [x] 对照 `WorkflowService`、`AgentWorker`、`WorkflowTools`、打包布局确认触发条件。
- [x] 判断是否为代码 bug，实施修复并补测试。
- [x] 运行受影响测试与构建验证，交付结论。

### 未解决项与下一步
根因已确认并修复。剩余仅需重新打包并在真实界面触发一次 `run_workflow` 做最终确认；不阻塞代码层交付。

## 关键证据及证据分析
- `WorkflowService.ts:103-110`：先判断总开关，再判断 engine；engine 为空时返回 `{ ok:false, error:'WORKFLOW_ENGINE_UNAVAILABLE' }`，不是 `WORKFLOW_DISABLED`。
- `WorkflowTools.ts:230-233`：`run_workflow` 收到 `!result.ok` 后抛错，因此正常工具失败会进入 ToolLogger 的 `error` 字段，而不是成功 `result`。
- `agentWorker.ts:74-98`：按会话创建 `ProcessWorkerWorkflowEngine`；入口找不到或构造失败会 catch 并 warn，不阻断对话，但 engine 保持 null。
- 真实日志反证：`tools.2026-12-07T15-12-49-382.log:351`、`:352`、`tools.2026-12-07T15-23-52-166.log:132`、`:146`、`tools.log:90` 的 `run_workflow` 记录均为 `error:"WORKFLOW_ENGINE_UNAVAILABLE"`，不存在成功 `result`；因此“result:null”不是引擎返回的对象，而是工具错误在 UI/事件层没有 result 字段。
- 根因是多会话改造的进程边界：旧版每个会话的 Agent utilityProcess 内没有注入 `WorkflowService` 引擎；主进程 `WorkflowRuntime` 的引擎属于另一个进程，不能被执行 Agent 工具的 Worker 使用。因此 `config.workflow.enabled` 为 true（不是 WORKFLOW_DISABLED），但会话 Worker 中 `engine === null`。
- 当前源码 `agentWorker.ensureAgentLoaded()` 已为每个会话创建 `ProcessWorkerWorkflowEngine`，并绑定 `ownerSessionId/sessionId`，从根上修复了跨进程引擎缺失。
- 仍存在的可观测性缺陷：catch 只打印 warning，`run_workflow` 只拿到通用错误码，无法看出是 bundle 缺失、构造失败还是路径错误。已补充失败原因透传；同时给 `ChildProcessWorkflowSpawner` 的 fork 环境补 `ELECTRON_RUN_AS_NODE=1`，避免 Electron utilityProcess 内 fork 被当成 Electron 应用启动。

## 工具使用与问题反馈
- 三份指定日志共包含 464 条 `run_workflow` 记录，其中 61 条失败；失败并非 Workflow DSL 执行失败，而是引擎在会话 Worker 内未注册。`tools.2026-12-07T15-12-49-382.log` 的 2 条和 `tools.2026-12-07T15-23-52-166.log` 的 2 条以及 `tools.log` 的 1 条是直接证据。
- 验证：`WorkflowService.test.ts` 8/8、`WorkflowTools.test.ts` 10/10、`ChildProcessWorkflowSpawner.integration.test.ts` 2/2，共 20/20 通过；`tsc --noEmit` 通过；`build:agent-worker` 与 `build:main` 通过。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\workflow-engine-unavailable-analysis.md`。
- 修改：`server/src/workflow/WorkflowService.ts`（失败原因透传）、`electron/src/workers/agentWorker.ts`（保存初始化失败原因）、`server/src/workflow/ChildProcessWorkflowSpawner.ts`（Electron Node 模式）、`server/src/workflow/WorkflowService.test.ts`（2 项回归）。
- 最终构建：`build:agent-worker`、`build:main`、`pnpm --dir electron run pack` 均通过；打包自检 21/21，生产入口 `electron/release/win-unpacked/DeepSeek IDE Agent.exe`。
- 剩余验证边界：未在真实 UI 中用模型重新触发一条业务工作流；已完成 WorkflowService/WorkflowTools/真实 ChildProcessWorkflowSpawner 共 20 项测试与打包自检。
