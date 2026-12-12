# Workflow 运行记录保留策略（最近 100 轮）

## 任务要求

### 用户原始 QUERY
> .workflow 目录下 runs 运行记录只保留最近100轮

### 明确调整
无

### 需求清单
- r1（must / content_quality）：`.workflow/.runs`（代码中 `WorkflowRunStore` 的 `RUNS_DIRECTORY`）中已结束的运行记录只保留最近 100 轮，更早的自动清理。
- r2（must / delivery）：清理必须是持续生效的（每次产生新运行记录时执行轮转），而不是一次性脚本；不得删除排队/运行中/等待审批的记录。
- r3（must / delivery）：默认保留数改为 100，保留现有环境变量覆盖能力；现有超限记录应被清理。
- r4（must / delivery）：补充/调整单元测试并实际执行，覆盖「保留最新 N 条」「活跃记录不被删除」「清理数量正确」。

## 环境理解
- 存储实现：`server/src/workflow/WorkflowRunStore.ts`，目录常量 `RUNS_DIRECTORY = path.join('.workflow', '.runs')`，每条运行一个目录（`run.json` + `events.jsonl` + `artifacts/`）。
- 已有轮转能力：`WorkflowRunStore.prune(maxRuns)` 已实现——活跃状态（queued/running/waiting_approval）永不删除，其余按 `createdAt` 倒序保留最新的 `maxRuns - 活跃数` 条。
- 调用点：`AbstractWorkflowEngine.ts:337` 与 `ProcessWorkerWorkflowEngine.ts:1040` 在运行开始时 `void new WorkflowRunStore(root).prune(this.maxStoredRuns)`（fire-and-forget，失败仅告警）。
- 数量来源：`config/index.ts` 的 `maxRunsPerWorker: parsePositiveInt(process.env.WORKFLOW_MAX_RUNS_PER_WORKER, 20, 1)`，即当前默认 20，可通过环境变量覆盖。
- 本机仓库根 `.workflow/.runs` 当前不存在（无历史记录可清理）；用户实际工作区可能存在历史记录，代码改动后下次运行自动轮转。

## 规划及进度

### 当前计划
- [x] 现状确认：prune 实现、调用点、默认值来源。
- [x] 调整默认保留数为 100（环境变量仍可覆盖），核对两个 engine 的传值链路。
- [x] 为「默认 100 轮」与「prune 保留语义」补测试并实际执行。
- [x] 验证现有超限记录的处理路径与说明。

### 未解决项与下一步
- 交付完成。默认值只改在 `config/index.ts` 一处，两个 engine 都从 `globalConfig.workflow.maxStoredRuns` 取值（`AbstractWorkflowEngine.ts:129`），无旁路默认。
- 现有记录未超限：`/d/A股高价值股票/.workflow/.runs` 50 条、`/d/算法可视化/.workflow/.runs` 14 条、`/d/风险暴露面/.workflow/.runs` 11 条（均 ≤100），因此本次无需删除；后续每次启动运行会在 `pruneSnapshots()` 中自动轮转。

## 关键证据及证据分析
- `prune()` 的语义：`keep` 先放入全部活跃记录，再按 `createdAt` 从新到旧补满 `maxRuns`，其余删除；返回删除数量。因此 `maxRuns=100` 表示「活跃 + 最近完成」合计 100 条。
- 调用是 fire-and-forget（`void ... .catch(...)`），不阻塞运行启动，失败不影响主流程。

## 工具使用与问题反馈
- 保留上限实际链路：`WORKFLOW_MAX_STORED_RUNS`（默认 100）→ `config.workflow.maxStoredRuns` → `AbstractWorkflowEngine.maxStoredRuns`（options 可覆盖，仅测试使用）→ `pruneSnapshots()` / `ProcessWorkerWorkflowEngine:1040` → `WorkflowRunStore.prune()`。
- `prune()` 是 fire-and-forget（`void ... .catch(console.warn)`），不阻塞运行启动。
- 改动影响面：仅默认常量与文档；已有 engine 测试用 `maxStoredRuns: 10`（显式传参），不受默认值变化影响。

## 中间产物与文档
- 文档同步：`docs/workflow-usage.md` 环境变量表（`WORKFLOW_MAX_STORED_RUNS` 默认 100，说明改为「活跃 + 最新已结束合计」）。