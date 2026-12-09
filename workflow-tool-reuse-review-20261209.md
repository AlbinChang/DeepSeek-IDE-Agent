# Workflow tool 节点复用 Agent 工具能力复核

## 任务要求

### 用户原始 QUERY
> 再次代码检视，确保workflow的tool节点能够复用Agent的tool工具，并设计测试案例验证

### 明确调整
无

### 需求清单
- r1（must/content）：复核 Workflow `call: tool` 节点到 Agent ToolManager 的真实调用链，确认不是另起一套工具实现。
- r2（must/content）：确保同会话 Agent 工具可被 Workflow 复用，覆盖会话身份、workspace/sessionDir、动态工具与状态上下文。
- r3（must/content）：检查错误、取消、子工作流 traceId 和结果传播，不允许工具失败被记为成功。
- r4（must/content）：设计并执行测试，至少包含真实 Agent worker 路径的复用验证，而非只有 Mock。
- r5（must/delivery）：完成类型检查和相关回归测试；若修改生产代码，执行生产构建验证。
- r6（must/delivery）：不创建 Git 提交，保留用户现有未提交改动。

## 环境理解
- 工程：`D:\web-ide-agent`。
- 上一轮已修复子工作流 traceId 被改写、工具 `{status:"error"}` 被当成功、AbortSignal 传递和原始输出传递。
- 关键链路已定位：`WorkflowStepExecutor` → `WorkerHost` → `ProcessWorkerWorkflowEngine` → `AgentSessionManager.executeSessionTool` → `agentWorker` → `ToolManager.executeTool`。

## 规划及进度

### 当前计划
- [x] 复核 Workflow tool 节点与 Agent 工具注册/执行上下文的真实复用链路。
- [x] 修复影响复用的确定性缺陷。
- [x] 增加真实 Agent worker 和 Workflow 语义测试。
- [x] 执行全量回归与生产打包验证。
- [x] 更新证据并交付结论。

### 未解决项与下一步
- 已完成验证与生产打包，无阻断交付项。
- 低/中风险边界：`ensureWorker()` 初始化等待本身未接收调用方 AbortSignal，取消最多要等 init 完成或请求超时；真实 E2E 用测试探针验证复用与状态隔离，未在自动化测试中拉起真实 Chrome/Desktop CLI 证明外部适配器首调；工具族首次注册失败会在下次同族调用重试，但不会主动刷新已缓存成功的其他族。

## 关键证据及证据分析

- Workflow 相关 7 个测试文件、122/122 通过（2026-12-09 14:09），包含 WorkflowStepExecutor、WorkflowRunner、WorkerHost、ProcessWorkerWorkflowEngine、workflowToolPolicy、AgentSessionManager、AgentWorkerNodeE2E。
- 真实 Node Worker 探针测试：同一会话连续两次 `workflow_reuse_probe` 返回同一 PID，`call` 从 1 递增到 2；不同会话返回不同 PID，`call` 独立从 1 开始；sessionDir 按会话隔离。
- 首次调用动态工具时会在 Agent worker 内单 flight 注册 MCP/Playwright/Desktop 工具，随后由同一 ToolManager 执行。
- 工具名先 trim + resolveToolName 再检查 FORBIDDEN_WORKFLOW_TOOLS 与 FORBIDDEN_TODO_WRITE_TOOLS；WorkflowStepExecutor、ProcessWorker、AgentSessionManager、agentWorker 四层一致。
- Server 全量回归：158 个测试文件、1491 项通过、43 项跳过、0 失败（2026-12-09 14:12）。
- 最后一次按工具族惰性注册修改后，受影响 2 个测试文件 27/27 通过，Server 类型检查通过。
- Agent worker bundle 构建通过（21.1mb）；`pnpm electron:pack` 成功，23/23 生产产物探针通过，含全部 Worker、Playwright MCP、Chrome + WebGL。

## 工具使用与问题反馈
- 上一轮已修复的根 traceId、错误状态和取消链路沿用有效；本轮未重复改动。

## 中间产物与文档
- 本工作文档：`D:\web-ide-agent\workflow-tool-reuse-review-20261209.md`。