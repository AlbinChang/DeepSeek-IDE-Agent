# 会话内连续指令 FIFO 排队

## 任务要求

### 用户原始 QUERY
> 有时候用户在一个会话窗口，经常有这样的需求，会发送连续发送几个有时序依赖关系的指令，但是每个指令的执行过程都非常耗时，用户没有耐心，输完一个指令，等完一个指令，前端应该支持用户在一个会话连续输入多个指令，指令按输入次序进行排队，上一个指令完成后，自动触发下一个指令，连续接替，直到所有指令都完成任务，
>
> 先深度理解用户的需求，再进行架构规划，再任务拆分，再步骤拆解，再测试案例设计，再执行验证，迭代优化，直到满足用户的需求，保证没有功能性能问题

### 明确调整
- 交付载体为 `D:\web-ide-agent` 现有 Electron/React/Agent worker 工程，直接原地实现，不新建独立演示应用。

### 需求清单
- r1（must / content_quality）：同一会话正在执行长指令时，输入框和发送入口仍可用，用户可连续提交多条后续指令。
- r2（must / content_quality）：同会话指令严格按用户提交顺序 FIFO 执行；前一指令进入明确终态后自动启动下一指令，无需用户再次点击。
- r3（must / content_quality）：队列覆盖成功、模型/工具异常、取消等终态，单条失败不得永久堵死后续指令；不同会话的队列与执行任务互不阻塞。
- r4（must / content_quality）：每会话 renderer runtime 管理待执行 FIFO，main/Agent worker 既有双层 FIFO 作为最终串行保险；同会话只保留一个活动 bridge/stream，前端切换会话不取消后台执行，标识不得串会话或错配响应。
- r5（must / delivery）：前端清晰展示待发送/排队中/执行中/成功或失败状态，避免重复用户消息、重复发送和输入内容丢失；已排队指令可按现有取消语义处理。
- r6（must / delivery）：提供可维护的队列上限、背压与清理策略，避免无限输入导致内存/事件膨胀；长任务串行不额外轮询制造高 CPU。
- r7（must / delivery）：设计并执行单元、后端真实 worker、前端交互和真实 Electron 多指令端到端测试，覆盖顺序、自动接续、失败/取消、切换会话、重附着和并发性能；执行受影响回归、类型检查和完整构建。

## 环境理解
- 当前架构是一会话一 Agent utilityProcess；`electron/src/workers/agentWorker.ts` 已存在进程内 `chatQueue` 变量，需确认它是否已形成完整 FIFO 以及终态接续语义。
- 既有会话事件按 sessionId+streamId+seq 持久化和重附着；多会话切换不停止后台 worker。
- 前端当前发送控件可能在 busy/streaming 时禁用，需要定位真实入口而不是仅解除按钮禁用。
- 用户未要求应用重启后的未开始指令持久化；本轮保证运行期间、会话切换和活动流重附着后的连续接续。Renderer/应用完全重启后不盲目重放未开始指令，避免副作用任务重复执行。

## 规划及进度

### 当前计划
- [x] 扫描发送链、worker 队列、事件/持久化、取消与现有测试，明确状态机和验收矩阵。
- [x] 规划后端 FIFO、前端排队展示、背压/清理和测试步骤。
- [x] 实施后端与前端改造，保持不同会话并行。
- [x] 执行分层测试与真实 Electron 端到端验证，修复顺序、丢消息、重复执行和性能问题。
- [x] 完整构建与交付说明。

### 未解决项与下一步
全部实现、验证与交付已完成。前端 161/161、Server 1359 通过/0 失败/43 跳过、SessionManager 21/21、真实 Node Worker 5/5；真实 Electron 新 FIFO 场景通过，整个会话场景文件其余 8/8 通过。队列始终单活动 listener，事件驱动微任务接续，无轮询；三条输出严格 first→second→third，历史 restored:2/4 顺序正确。根 pnpm electron:pack 完整生产构建和 21/21 打包探针通过，最终 win-unpacked 已更新，入口 exe 已导出。边界：完全重启后的未开始指令不自动重放，活动流沿用现有重附着恢复。

## 关键证据及证据分析
扫描证据：main `sessionQueues` 与 worker `chatQueue` 已保证同会话 FIFO、成功/失败接续和不同会话并行；前端 `handleSubmit`、发送按钮和 `currentAttemptRef` 三层阻止第二条，直接解禁会覆盖 attempt 并丢失旧流事件。queued user 若直接插入消息数组还会破坏 assistant 末尾归并与 streaming 渲染。采用独立排队面板、冻结输入/附件/模型配置、单活动 bridge，避免 N 个 listener 过滤所有事件造成 O(N×事件) 开销。现有 fake worker 延迟、SessionManager 和 Electron E2E 可直接复用。
实现证据：useAgentSSE 新增每会话最多 20 条 FrozenAgentInstruction、独立队列视图和 queueNotice；成功/失败 finally 与 stop 经 startNextQueuedRef 单一调度器接续，微任务二次检查 attempt 防双派发；clear/dispose 清空。AgentChat 执行中可发送，显示顺序/数量/清空排队。19 个 Workspace 用例覆盖 FIFO、错误、停止、切换、重附着和背压，全部通过。主进程在 requireSession/readEventStream/ensureWorker/store.update 后均检查 cancelled，初始化窗口取消不会执行 chat。Electron 公共发送选择器与新会话断言时序已修正；相关受影响场景复验通过。

## 工具使用与问题反馈
暂无。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\session-instruction-queue.md`。
- 最终生产目录：`D:\web-ide-agent\electron\release\win-unpacked`，完整构建与 21/21 探针通过。
- 已导出入口文件：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`；部署需保留整个目录。
