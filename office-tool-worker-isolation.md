# Office 工具会话级 Worker 隔离

## 任务要求

### 用户原始 QUERY
> 同理 office工具 也应该是 一个会话sessionid对应一个worker进程，不同会话之间不要相互干扰

### 明确调整
- 承接现有文档转换 Worker 的会话隔离语义，将 Office 工具纳入同一模型。

### 需求清单
- r1（must / content_quality）：每个非空 sessionId 对应独立 Office worker 进程；同会话可复用，不同会话不得共享转换进程、任务状态或运行数据。
- r2（must / content_quality）：所有 Office 工具计算在独立 worker 中执行，Agent worker/主进程仅负责校验、调度、IPC 和生命周期管理。
- r3（must / content_quality）：沿用 sessionId/sessionDir 与工作区权限模型；不同会话输出隔离，唯一共享的是已授权工作区。
- r4（must / delivery）：支持会话退出精确清理；清理会话 A 不得影响会话 B。
- r5（must / delivery）：具备并发、超时/取消或现有等价异常治理、崩溃恢复与资源上限，避免失控进程。
- r6（must / delivery）：完成真实 worker、多会话并发隔离、异常清理、构建与受影响回归；不能仅做 mock 测试。

## 环境理解
- 工程：`D:\web-ide-agent`，Windows / Git Bash。
- 已存在 `DocumentProcessClient`、`documentWorkerMain`、NDJSON 协议和 `SessionToolRuntime` 清理范式，可复用设计但不能假定 Office 工具接口相同。
- 已确认五个 Office 工具由 `OfficeTools → OfficeCliService → officecli` 执行；当前在 Agent/Workflow 进程直接启动 CLI，注册链丢弃 sessionId/sessionDir。共享风险包括系统临时目录、固定默认 render 路径、进程内文件锁和并发安装。

## 规划及进度

### 当前计划
- [x] 扫描 Office 工具、执行链、共享状态、现有测试和打包路径。
- [x] 规划会话级 Office worker 协议、调度、输出和清理架构。
- [x] 实施隔离改造并接入构建与会话生命周期。
- [x] 执行真实 worker、多会话并发、异常清理与回归验证。

### 未解决项与下一步
全部实现与验收已完成，无未解决阻断项。正常 Agent 与 Workflow 的 office_* 调用均使用会话级 Office worker；后续真实业务文档回归可直接复用现有测试链。

## 关键证据及证据分析
扫描证据：`AgentService.ts` 仅向 OfficeTools 传 abortSignal；`WorkflowStepExecutor.ts` 缺 sessionDir；`OfficeCliService.ts` 在 Agent 进程 spawn CLI 且文件锁仅进程内；`OfficeTools.ts` 临时文件位于 os.tmpdir，默认 render 为共享工作区固定文件名。架构采用会话专属 OfficeProcessClient + officeWorker，所有 OfficeTools/CLI 计算只在 worker 内执行。定向验证：OfficeWorker.real 5/5、OfficeTools.e2e 8/8、OfficeTools 单测 17/17、SessionToolRuntime 2/2、officeProtocol 2/2 通过；真实双会话同时编辑同一 DOCX 后双方文本均保留，默认 HTML 输出位于各自 sessionDir，显式 out 和越界拒绝保持有效。120,000 字节中文结果通过 NDJSON；超时、取消、崩溃恢复、队列上限、同会话 PID 复用和 A 清理不影响 B 均通过。Server 全量回归 144 文件中 140 通过、0 失败、4 跳过；1399 用例中 1364 通过、0 失败、35 跳过，无 Office 相关失败。完整 worker/main 构建、Server typecheck、package-probe 语法和 git diff --check 通过。electron-builder 目录打包与 18/18 探针通过，包含真实 runtime:office-worker NDJSON session 握手。

## 工具使用与问题反馈
生命周期测试初版两次失败均为测试环境对象问题：helper 展开 env 导致后续 crash/delay 修改未传入客户端，且启动期取消后需显式 shutdown。修正为保留 env 引用并显式关闭后 5/5 通过；未为此放宽产品验收或修改产品行为。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\office-tool-worker-isolation.md`。
