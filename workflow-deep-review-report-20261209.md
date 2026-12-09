# Workflow 引擎深度检视报告

日期：2026-12-09  
范围：`D:\web-ide-agent\server\src\workflow`（24 个测试文件、约 1.7 万行源码）  
结论：**已修复 8 类确认缺陷，workflow 全量测试 209 项通过；但仍存在跨进程取消、重试额度、快照写放大等残余风险，不能声明“零隐藏问题”。**

## 1. 本轮已修复

| 级别 | 问题 | 修复 | 回归验证 |
|---|---|---|---|
| P1 | `continueOnError` 容忍失败的步骤在嵌套审批恢复后被再次执行，可能重复 HTTP/shell/工具副作用 | `buildCheckpoint` 把 `failed + tolerated` 纳入 `completedPaths`；`WorkflowRunner.executeStep` 重放时直接复用容忍失败结果，不再执行 | 新增“容忍失败 + switch + 审批恢复”测试，断言副作用步骤仅执行 1 次且最终仍为 `failed/tolerated` |
| P1 | `catch.do` 中审批恢复会重新进入 `try`，重跑失败步骤，甚至跳过剩余 catch | `executeTry` 识别 catch 路径已进入，恢复时跳过 try，按已完成路径继续 catch，并从失败 try 步骤恢复错误变量 | 新增“try 失败 → catch 执行 → catch 内审批 → 恢复”测试，断言 try 仅执行 1 次且审批后的 catch 步骤执行 |
| P1 | 顶层审批/中断恢复可能静默使用脱敏或截断后的 context | `buildCheckpoint` 对所有 checkpoint 校验 context 是否保真，不保真即记录 `resumeError`；`resumeStoredRun` 对 `interrupted` 状态也拒绝不安全恢复 | 新增 `buildCheckpoint` 脱敏上下文测试；现有审批/恢复测试通过 |
| P1 | 重启 `reconcile` 重入队绕过父/子工作流定义 hash 校验 | `reconcileRoot` 在重入队前调用 `getResumeDefinitionError`，并在 `checkpoint.resumeError` 存在时标记 interrupted | 现有 reconcile 测试 + 新增逻辑通过 |
| P2 | 步骤 timeout、wait、retry sleep 超过 Node timer 上限（约 24.8 天）会立即触发 | `withTimeout` 与 `sleep` 使用已有 `clampTimerDelay` | 既有 timer/超时测试通过 |
| P2 | `readEvents` 每次读取完整 `events.jsonl` 再截取尾部，长 run 会占满内存/阻塞主进程 | 改为文件句柄从尾部按块倒读，只解析所需尾部事件 | 新增 5,000 条事件测试，断言不调用全量 `readFile`；50,000 条事件实测 28.73ms |
| P2 | HTTP 步骤的 IPv6 私网过滤缺少 6to4/NAT64 段，可绕过 `allowPrivate=false` | 增加 `2002::/16`、`64:ff9b::/96` 拦截 | 新增 `[2002:7f00:1::]`、`[2002:a9fe:a9fe::]`、`[64:ff9b::7f00:1]` 表驱动测试 |
| P2 | interrupted 状态恢复未检查 checkpoint 上下文安全性 | `resumeStoredRun` 对 `interrupted + resumeError` 直接拒绝恢复 | 类型检查与 InProcess/ProcessWorker 引擎测试通过 |

## 2. 测试与性能结果

- `pnpm typecheck`：通过。
- Workflow 全量：`23` 个测试文件通过，`1` 个文件按环境跳过；**209 项通过 / 3 项跳过 / 0 失败**（`--maxWorkers=1`）。
- 新增/强化测试：
  - `WorkflowRunner.test.ts`：容忍失败步骤审批恢复不重复执行；catch 内审批恢复不重跑 try。
  - `engineUtils.test.ts`：脱敏 context 的 checkpoint 安全标记；tolerated 步骤进入 completedPaths。
  - `WorkflowRunStore.test.ts`：大事件文件只读尾部。
  - `httpStep.test.ts`：IPv6 6to4/NAT64 私网拦截。
- 并行模式下曾出现审批并发测试超时；同一测试单独运行通过，串行全量通过。属于测试运行资源竞争，不是生产逻辑失败，但 CI 建议使用 `--maxWorkers=1` 或提高超时。

### 性能基线（合成负载）

| 项目 | 结果 |
|---|---|
| 180 个 `set` 步骤串行执行 | 2,990 ms，约 16.6 ms/步 |
| 完成后 `run.json` | 58,845 bytes |
| 50,000 条事件，文件 17,288,894 bytes | `readEvents(500)` 28.73 ms |
| 大事件尾部读取 | 不再调用全量 `readFile` |

该数据是合成空执行器，不包含真实模型、网络、磁盘抖动；不能替代生产环境 SLA。

## 3. 仍未修复的风险

1. **P0（静态审查，未完成双引擎实测）：跨进程取消可能“假成功”。**  
   主进程 `cancelRun` 若读到一个由 agent worker 进程持有的 `running` run，会把 `run.json` 直接改成 cancelled，但实际执行进程没有收到取消信号；随后 owner 的快照回写可能把状态改回 running，并产生重复 seq。  
   影响：UI 显示取消成功，但工作流继续执行、继续产生副作用。  
   建议：取消请求改为持久化标记 + owner 轮询/消息转发，非 owner 不得直接写终态。当前未实现，涉及主进程与 agent worker 的跨进程协议。

2. **P1：`try` 重试额度在审批恢复后重置。**  
   `executeTry` 的 `attempt` 是局部变量，checkpoint 未保存；审批恢复会重新从 0 开始，可能超过 `retry.limit`，重复副作用。建议把当前 attempt 写入 checkpoint 或步骤记录。

3. **P2：`disposeSession` 不取消已落库的 `waiting_approval` run。**  
   会话删除后仍可按旧 sessionId 批准并继续执行，输入 volatile 副本也可能保留。建议 dispose 时扫描该会话的 waiting run 并取消。

4. **P2：快照写放大与 worker 背压。**  
   `WorkflowRunSession.emit` 每个事件都触发整份 `run.json` 写；`step.log` 多时总写入量随步骤数近似平方增长。worker→主进程 `messageChain` 没有窗口/上限。当前只优化了 `readEvents`，未改快照写策略和消息背压。

5. **P2：持久化原子性。**  
   `run.json` 使用 write+rename 但未 fsync；JSON 损坏被当作“不存在”，`appendEvent` 还会重建 run 目录，可能留下孤儿记录。未在本轮修改。

6. **P2：`try` 的 catch 内审批恢复依赖 completedPaths 推导阶段。**  
   已覆盖“审批前至少有一个 catch 步骤或审批步骤完成”的正常路径；若未来出现审批暂停但没有任何完成路径的异常实现，仍需重新评估。

## 4. 修改文件

- `server/src/workflow/engineUtils.ts`
- `server/src/workflow/WorkflowRunner.ts`
- `server/src/workflow/AbstractWorkflowEngine.ts`
- `server/src/workflow/WorkflowRunStore.ts`
- `server/src/workflow/httpStep.ts`
- 对应测试：`WorkflowRunner.test.ts`、`engineUtils.test.ts`、`WorkflowRunStore.test.ts`、`httpStep.test.ts`

未创建 Git 提交；临时性能脚本已删除。

## 5. 交付建议

- 审批恢复、continueOnError、catch、定义变更重启、长事件读取、IPv6 私网拦截这几类路径可以按本轮结果交付。
- 若生产工作流依赖“在 UI 取消 agent 会话持有的 workflow”，建议先完成跨进程取消协议再上线；当前不能把该场景认定为已修复。
- 若 workflow 会大量产生 `step.log` 或长期运行，建议下一轮处理快照写放大与事件轮转，再进行规模化压测。
