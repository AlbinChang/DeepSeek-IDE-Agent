# Workflow 引擎深度检视与缺陷修复

## 任务要求

### 用户原始 QUERY
> 重点代码检视workflow，深入分析，修复隐藏bug，设计测试案例验证，确保没有功能性能问题

### 明确调整
无

### 需求清单
- r1（must/content_quality）：对 workflow 全链路做深入代码检视，覆盖执行状态机、步骤调度、重试/容错、审批暂停与恢复、重放、取消/超时、并发、持久化与 worker 边界。
- r2（must/content_quality）：定位并复现隐藏缺陷，修复确认问题，避免引入回归。
- r3（must/content_quality）：为确认缺陷和关键边界设计可重复测试，覆盖功能与失败路径。
- r4（must/content_quality）：执行 workflow 相关性能/压力与现有全量回归，确认无功能与明显性能退化。
- r5（must/delivery）：输出检视与修复报告，列明缺陷、修复、测试证据、性能结果与残余风险。
- r6（must/delivery）：不创建 Git 提交，保留用户现有未提交改动。

## 环境理解
- 工程 `D:\web-ide-agent`，workflow 代码位于 `server/src/workflow`，Electron utilityProcess 中运行 workflow worker。
- 上一轮全仓库检视已留下高优先级候选：`continueOnError` 容忍的失败步骤在嵌套审批恢复后可能重复执行，存在重复副作用风险。
- 现有 workflow 测试较完整，包含 `WorkflowRunner.test.ts`、`ProcessWorkerWorkflowEngine.test.ts`、`InProcessWorkflowEngine.test.ts`、`WorkflowRunStore.test.ts`、`WorkerHost.test.ts`。
- 未确认项：workflow 模块当前精确代码规模、测试基线耗时、性能压测入口。

## 规划及进度
### 当前计划
- [x] 盘点 workflow 模块文件、调用链、状态机与现有测试基线
- [x] 深入检视执行/恢复/重放/取消/持久化，形成缺陷清单
- [x] 设计并执行复现用例，修复确认缺陷
- [x] 运行 workflow 回归与性能/压力校验
- [x] 产出交付报告

### 未解决项与下一步
- 已修复：① continueOnError 容忍失败重放；② catch 内审批恢复重跑 try；③ 顶层与 interrupted 恢复使用脱敏上下文；④ reconcile 绕过定义 hash；⑦ timer 未限幅；⑧ readEvents 全量读取；⑨ IPv6 6to4/NAT64 私网绕过。
- 残余未修：⑤ try 重试额度在审批后重置；⑥ disposeSession 不取消 waiting_approval；⑩ 跨进程 cancel 仍可能先改盘（静态审查，未完成双引擎实测）；step.log 触发全量快照写与 worker 消息链无背压两项性能风险。
- 基线：修复后 workflow 23 文件通过 + 1 文件按环境跳过，209 通过 / 3 跳过 / 0 失败（`--maxWorkers=1`）。

## 关键证据及证据分析
- 修复后 workflow 全量：23 文件通过 + 1 文件按环境跳过，209 项通过 / 3 跳过 / 0 失败（`--maxWorkers=1`）。
- 新增回归：容忍失败步骤审批恢复不重跑；catch 内审批恢复不重跑 try；脱敏上下文 checkpoint 标记 resumeError；readEvents 只读尾部；IPv6 6to4/NAT64 拦截。
- 性能测量：180 个 set 步骤执行 2990ms（约 16.6ms/步），run.json 58,845 bytes；50,000 条事件文件 17,288,894 bytes 下 `readEvents(500)` 28.73ms，且不再调用全量 `readFile`。
- `engineUtils.ts:141` 仅将 succeeded 放入 completedPaths，`WorkflowRunner.ts:317-318` 只跳过 succeeded，容忍失败步骤恢复后会重跑。
- `WorkflowRunner.ts:804-844` catch 审批恢复时没有阶段标记，会从 try 重新开始。
- `engineUtils.ts:133-137` 的上下文安全检查只在 replayFromStep=true 时执行，顶层恢复不校验。
- `AbstractWorkflowEngine.ts:687-716` reconcile 重入队未调用 getResumeDefinitionError。
- `WorkflowRunner.ts:1328-1333,1370-1374` 的 timer 未限幅。
- `WorkflowRunStore.ts:136-154` readEvents 全量读取再 slice。
- `httpStep.ts:38-44` 私网 IPv6 表缺少 2002::/16 与 64:ff9b::/96。

## 工具使用与问题反馈
待补充。

## 中间产物与文档
- 本文件：workflow 深度检视状态文档。
- 最终报告：`D:\web-ide-agent\workflow-deep-review-report-20261209.md`。
- 参考：`D:\web-ide-agent\production-readiness-report-20261208.md` 残余风险第 1 项。
- 性能临时基准脚本已删除，未留在仓库。
