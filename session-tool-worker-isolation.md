# 会话级工具 Worker 进程隔离

## 任务要求

### 用户原始 QUERY
> 同理  workflow、playwright等工具 也应该是 一个会话sessionid对应一个worker进程，不同会话之间工具的worker进程要相互隔离，避免相互干扰

### 明确调整
暂无。

### 需求清单
- r1（must / content_quality）：梳理 workflow、playwright 及其他外部工具 worker 的进程与状态管理，找出跨会话共享点。
- r2（must / content_quality）：每个 sessionId 对应独立的工具 worker 进程；不同会话的进程、连接、运行状态及专属数据相互隔离，保留既有共享工作区语义。
- r3（must / content_quality）：sessionId 必须贯穿工具调用到 worker 创建、查找、复用和销毁；禁止退化为全局共享 worker。
- r4（must / delivery）：实施代码修改和必要测试，至少覆盖多会话并发、worker 复用、跨会话隔离及会话清理；运行受影响测试与静态检查后交付。

## 环境理解
- 工程：`D:\web-ide-agent`，Windows / Git Bash。
- 既有架构已实现一会话一 Agent worker；PowerShell 等部分工具已按 sessionId 隔离。
- 待核实：workflow、playwright 的 worker 实现、进程归属、sessionId 传递和清理方式。

## 规划及进度
### 当前计划
- [x] 扫描工具 worker 与进程管理代码，形成共享点和改造边界。
- [x] 设计并实现 sessionId 级 worker 隔离及生命周期管理。
- [x] 补充多会话隔离和并发回归测试。
- [x] 运行受影响测试、类型检查及差异检查并交付。

### 未解决项与下一步
全部改造与复验已完成。Workflow/清理 67/67、Playwright 33/33、真实 Node Workflow IPC 1/1、真实 Playwright 进程 IPC 1/1、去重契约 6/6 通过；Server 全量回归 1335 通过、43 跳过，唯一旧签名契约失败已修复并单测通过。最新 worker 构建、Server typecheck、git diff --check 通过。

## 关键证据及证据分析
- Agent worker 已按 sessionId 创建；Playwright/Desktop 等进程在正常 Electron Agent 路径中随 Agent 父进程物理隔离。
- 改造前 `BrowserMcpAdapter` 以 `userId + workspaceRoot` 缓存连接，输出目录共享且 profile 未按 session 隔离；本次已修复。
- 改造前 Workflow 主进程为全局单例、worker-per-run 且无 sessionId；本次已改为会话串行、会话 worker 复用和精确清理。
- 改造前 Agent 内 WorkflowTools 没有可用本地 engine；本次已在 Agent worker 启动路径注入会话专属 ProcessWorkerWorkflowEngine。
- 改造前 ToolExecutionContext 未显式传递 sessionId；本次已加入 sessionId/sessionDir 并贯穿 AgentChatComponent、AgentTurnEngine、WorkflowTools 和 Playwright bridge。
- 改造前 Agent worker shutdown 未统一销毁工具子进程；本次已通过 SessionToolRuntime 收口。
- PowerShell 已按 `AGENT_SESSION_ID` 隔离，可作为现有范式。
- Workflow 协议已要求 worker.init/run.start/worker.ready 携带 sessionId；WorkerHost 拒绝跨会话 run，主进程校验 ready 会话。
- Workflow 同 session 连续成功 run 复用同一 worker；不同 session 使用不同 worker；disposeSession(A) 不影响 B；跨会话 get/list/cancel 拒绝。
- Agent worker 初始化专属 `ProcessWorkerWorkflowEngine + ChildProcessWorkflowSpawner`，`ownerSessionId` 限制恢复范围；主进程和其他会话不会把对方的 running run 标记为 interrupted。
- Playwright 连接缓存包含 sessionId+userId+workspaceRoot；同会话复用、不同会话不同 handle/PID；output/profile 按 sessionDir 或编码 sessionId 隔离；disconnect(A) 不影响 B。
- 新增 `SessionToolRuntime`，shutdown 统一清理 Workflow、Playwright、Desktop、MCP、Image、DuckDB、PG、ESB TCP、PowerShell。
- 验证：Workflow/清理 67/67、Playwright 33/33；真实 Node Workflow IPC 验证 PID 复用和隔离；真实 Playwright 进程验证不同 PID 且 A 退出后 B ping/pong 正常；Server typecheck、三个 worker build、git diff --check 通过。
- 全量回归：1335 通过、43 跳过、1 个旧签名源码契约失败；已将定位改为兼容签名并单跑 6/6 通过。未重复执行整套全量回归。
- 限制：真实 Playwright 测试只验证 worker 进程和 IPC，不启动 Chrome 或访问外部网页；未做 24 小时压测。未创建 Git 提交。

## 工具使用与问题反馈
暂无。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\session-tool-worker-isolation.md`。
- 真实 Workflow 进程集成测试：`server/src/workflow/ChildProcessWorkflowSpawner.integration.test.ts`。
- 真实 Playwright 进程集成测试：`server/src/services/ChildProcessPlaywrightSpawner.integration.test.ts`。
- 统一清理及单测：`server/src/services/SessionToolRuntime.ts`、`SessionToolRuntime.test.ts`。
