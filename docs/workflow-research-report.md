# Workflow 声明式编排架构与实施报告

> **状态**：已实施并在 Electron 桌面端运行
>
> **适用项目**：DeepSeek IDE Agent（Electron + React + TypeScript）
>
> **最后整理**：2026-12-16
>
> **说明**：本报告仅保留最新架构决策与当前实现事实，不保留已废弃的阶段计划、旧接口方案与历史流水。使用方式见 [workflow-usage.md](./workflow-usage.md)，DSL/schema 与工具用法以内置技能 `workflow` 为准。

---

## 1. 结论与选型

采用 **Open Workflow DSL 1.0.0 可执行子集 + 自研轻量解析/校验/执行器**，流程定义放在工作区 `.workflow/`，通过 Electron IPC 提供运行、取消、审批、恢复与事件流能力。

核心结论：

- **本地优先**：不引入数据库、消息队列或外部 Workflow Server；运行状态落盘在工作区文件中。
- **薄执行器**：复用现有 Agent、工具、评估、命令安全与工作区隔离能力，不复制第二套 Agent 运行时。
- **进程隔离**：生产执行模型为「主进程调度 + Electron `utilityProcess`，worker-per-run 冷启动」；不同 run 可并行，崩溃/心跳超时标记 `interrupted` 并可从 checkpoint 恢复。
- **Agent 步骤只推理**：`call: agent` 是无工具、单步、强制思考的纯 LLM 节点，只返回严格 JSON 对象；文件、命令、HTTP、数据库等操作由独立节点执行。
- **单一传输通道**：桌面端只使用 `workflow:*` IPC 与 `workflow:event`；旧 standalone Fastify REST/SSE 已随旧 HTTP 运行时移除。

### 1.1 候选方案结论

| 方案 | 结论 | 原因 |
|---|---|---|
| 自研薄执行器 + Open Workflow DSL 子集 | **采用** | 本地优先、无外部服务、依赖少，适配 Electron `node20` 构建目标 |
| `@serverlessworkflow/sdk` | 未引入 | 当前由内置轻量解析/校验实现同一 DSL 子集，保留后续替换为 SDK 的空间 |
| Mastra / LangGraph.js | 不采用 | 代码优先或依赖更高 Node 版本，且会重复现有 Agent/Tool 抽象 |
| Inngest / Temporal / Restate / DBOS 等 | 不采用 | 需要外部 Server/数据库/队列，不符合桌面本地优先 |
| BPMN / XState / DAG 平台 | 不采用 | 模型过重或偏状态机，不适合以 Agent/工具步骤为主的流程 |
| `worker_threads` | 仅用于 CPU 子任务 | Workflow/Agent 以 I/O 为主，原生模块在线程中不安全；Workflow 使用 `utilityProcess` 隔离 |

项目硬约束：主进程构建目标 `node20`；无数据库/消息队列；Windows 优先；工作区路径隔离；依赖数量与打包体积可控；兼容 ESM/CJS 打包。

---

## 2. 当前架构

```mermaid
flowchart TD
  UI[WorkflowPanel / Chat] --> IPC[Electron IPC workflow:*]
  IPC --> SVC[WorkflowService]
  SVC --> REG[WorkflowRegistry]
  SVC --> ENG[ProcessWorkerWorkflowEngine]
  ENG --> SPAWN[UtilityProcessWorkflowSpawner]
  SPAWN --> W[workflowWorker utilityProcess]
  W --> HOST[WorkerHost]
  HOST --> RUNNER[WorkflowRunner]
  RUNNER --> EXEC[WorkflowStepExecutor]
  EXEC --> CAP[AgentTurnEngine / 工具执行路由 / ProcessSafetyGuard / EvaluationAgentService]
  ENG --> STORE[WorkflowRunStore: 主进程唯一写者]
  W -->|worker 协议 v3| ENG
  ENG -->|workflow:event| UI
```

### 2.1 模块职责

| 模块 | 路径 | 职责 |
|---|---|---|
| 定义注册表 | `server/src/workflow/WorkflowRegistry.ts` | 扫描 `.workflow/`（最多 3 层、单文件 ≤256KB）、YAML 解析、结构校验、按路径或 `document.name` 查找、路径穿越防护 |
| 表达式与 Schema | `server/src/workflow/expressions.ts`、`schema.ts`、`workflowLint.ts` | 安全表达式求值（禁止 `eval`/`new Function`）、`output.schema` 校验、编译检查与诊断码 |
| 运行器 | `server/src/workflow/WorkflowRunner.ts` | `do` 顺序执行、控制流、子工作流、重试/超时/预算/取消、步骤状态记录 |
| 步骤执行器 | `server/src/workflow/WorkflowStepExecutor.ts` | `agent`、`tool`、`shell`、`http`、`evaluator`、`approval` 六类步骤 |
| HTTP 步骤 | `server/src/workflow/httpStep.ts` | http/https、私网/保留地址拦截、DNS 固定、逐跳重定向校验、响应大小/超时限制 |
| 执行引擎 | `server/src/workflow/AbstractWorkflowEngine.ts`、`InProcessWorkflowEngine.ts`、`ProcessWorkerWorkflowEngine.ts` | 队列/准入、并发限制、心跳与崩溃恢复、审批暂停/恢复、取消、主进程单写者 |
| Worker 协议/运行时 | `workerProtocol.ts`、`WorkerHost.ts`、`RemoteWorkflowRunSession.ts` | 协议 v3；`worker.init`/`run.start`/事件/步骤/checkpoint/结果/取消/心跳/permit/rate/tool 请求 |
| 运行存储 | `WorkflowRunStore.ts`、`WorkflowRunSession.ts` | `.workflow/.runs/<runId>/run.json`、`events.jsonl`、`artifacts/`；原子写、脱敏、保留上限 |
| 触发器 | `WorkflowTriggerManager.ts`、`WorkflowTriggers.ts` | 可选 `interval` / `file` 触发器，默认关闭 |
| 服务门面 | `WorkflowService.ts`、`types.ts` | 面向 IPC/工具的统一入口，仅依赖 `WorkflowEngine` 与 `WorkflowEventBus` 端口 |
| Agent 工具面 | `server/src/tools/WorkflowTools.ts` | `list_workflows`、`get_workflow`、`validate_workflow`、`run_workflow`、`get_workflow_run`、`list_workflow_runs`、`cancel_workflow`、`resume_workflow` |
| Electron 接入 | `electron/src/main/ipc/workflow-handlers.ts`、`electron/src/main/workflow/workflow-runtime.ts`、`utility-process-spawner.ts`、`electron/src/workers/workflowWorker.ts` | IPC 注册、运行时装配、Worker 启动/回收、事件转发 |
| 客户端 | `client/src/components/WorkflowPanel.tsx`、`client/src/services/electron-bridge.ts` | 定义列表、输入表单、运行、时间线、取消、审批/恢复、Mermaid 图预览、Worker 诊断 |
| 规范与提示 | `server/src/config/skills/workflow/SKILL.md`、`server/src/config/main-agent.json` | DSL/schema 速查与 Agent 常驻约束 |

---

## 3. 执行模型与运行存储

### 3.1 执行模型

- Electron 下默认每个 run 独占一个 `utilityProcess` Worker（worker-per-run 冷启动）；Worker bundle 缺失或无 `utilityProcess` 时回退 `InProcessWorkflowEngine`，队列/审批/取消/checkpoint 语义一致。
- 主进程负责调度、队列、准入、审批/取消串行化与状态落盘；Worker 只运行 `WorkflowRunner`，不启动 Fastify/UI。
- 默认并发：`maxWorkers = min(4, CPU-1)`；排队上限 20；同一 workflow/并发组默认串行（上限 1）；单 run 最长 2 小时。
- Worker 默认 5s 心跳、30s 超时；异常退出/关闭/超时统一标记 `interrupted`；取消宽限期默认 8s，超时强杀。
- 每个顶层步骤完成后写 checkpoint；嵌套审批可重放已持久化的成功叶子步骤；恢复前校验定义哈希与脱敏/截断数据，不安全时拒绝恢复。
- Agent/evaluator 步骤按 `provider:model` 做跨 Worker 并发限制（默认 2）；可选请求令牌桶覆盖重试与 evaluator 请求，默认关闭。
- 取消通过 `AbortSignal` 传播；Windows 清理进程树，POSIX 使用进程组。

### 3.2 运行存储

```text
<workspace>/.workflow/.runs/<runId>/
  run.json        # 运行快照、步骤、审批、usage、checkpoint
  events.jsonl    # 主进程追加写的事件日志
  artifacts/      # 大产物目录
```

- 主进程是 `run.json` 与 `events.jsonl` 的唯一写者，避免多进程写冲突；事件做脱敏与截断。
- `.workflow/.runs/` 对 Agent 只读，由系统管理；活动/排队/待审批 run 不淘汰。
- 默认保留最近 100 条运行记录；可按 `WORKFLOW_MAX_STORED_RUNS` 配置。
- 本地文件队列支持单机重启后的状态查询与有限恢复，不保证跨机器或事务性 exactly-once。

### 3.3 主要限额（默认值，可用环境变量调整）

| 配置 | 默认 | 说明 |
|---|---|---|
| `WORKFLOW_MAX_WORKERS` | `min(4, CPU-1)` | utilityProcess 并发上限 |
| `WORKFLOW_MAX_QUEUE_SIZE` | `20` | 排队上限 |
| `WORKFLOW_MAX_CONCURRENT_RUNS_PER_WORKFLOW` | `1` | 同一 workflow/并发组上限 |
| `WORKFLOW_MAX_RUN_DURATION_MS` | `7200000` | 单 run 最大时长（2 小时） |
| `WORKFLOW_WORKER_HEAP_MB` | `512` | Worker V8 堆上限 |
| `WORKFLOW_HEARTBEAT_INTERVAL_MS` / `TIMEOUT_MS` | `5000` / `30000` | 心跳与失联判定 |
| `WORKFLOW_CANCEL_GRACE_MS` | `8000` | 取消后强杀宽限期 |
| `WORKFLOW_MAX_STORED_RUNS` | `100` | 运行记录保留上限 |
| `WORKFLOW_MAX_STEPS` | `200` | 单 run 最大步骤数（fork/子工作流共享） |
| `WORKFLOW_MAX_FORK_PARALLEL` | `4` | 单 `fork` 并行分支上限 |
| `WORKFLOW_MAX_SUBWORKFLOW_DEPTH` | `3` | 子工作流嵌套深度 |
| `WORKFLOW_MAX_STEP_OUTPUT_CHARS` | `65536` | 单步骤输出持久化上限 |
| `WORKFLOW_DEFAULT_STEP_TIMEOUT_MS` | `600000` | 默认步骤超时 |
| `WORKFLOW_MAX_TOKENS` | `0`（关闭） | 已报告 token 总预算；仅限制供应商提供 usage 的用量，不是严格计费上限 |
| `WORKFLOW_AGENT_CONCURRENCY_PER_PROVIDER` | `2` | 同 `provider:model` 的 agent/evaluator 并发上限 |
| `WORKFLOW_AGENT_REQUESTS_PER_MINUTE` / `BURST` | `0` / `2` | 可选请求令牌桶，默认关闭 |
| `WORKFLOW_HTTP_ALLOW_PRIVATE` | `false` | 是否允许 HTTP 步骤访问私网/localhost |
| `WORKFLOW_HTTP_MAX_RESPONSE_BYTES` / `TIMEOUT_MS` | `1048576` / `60000` | HTTP 响应体上限与超时 |
| `WORKFLOW_TRIGGERS_ENABLED` | `false` | 可选自动触发开关 |

---

## 4. DSL 与步骤能力

- 使用 Open Workflow DSL 1.0.0 的可执行子集；推荐文件命名 `.workflow/<资产主题>/<场景>/<name>.workflow.yaml`，兼容普通 `*.yaml` / `*.yml`。
- `.workflow/tools/` 与 `.workflow/assets/` 是保留资产目录；shell 步骤 cwd 为工作区根目录，可通过 `WORKFLOW_DIR`、`WORKFLOW_NAME`、`WORKFLOW_RUN_ID` 环境变量定位资产。
- 步骤级 `when` 为假记录 `skipped`；`continueOnError: true` 只容忍普通步骤错误/超时；业务允许的非零退出码用 `run.shell.acceptedExitCodes`，禁止用 `exit 0` 吞错。
- 控制流：`set`、`switch`、`for`、`fork`（分支并行、`fork.compete` 取先成功分支）、`try/catch/retry`、`wait`、`raise`、`then: exit`、子工作流（`call: workflow` / `run.workflow`）。
- 不支持的操作：`run.script`、`run.container`、`emit`、`listen` 会明确报错，不会静默降级。

### 4.1 步骤类型

| 步骤 | 行为 |
|---|---|
| `call: agent` | 无工具单步推理，开启 thinking，固定 `response_format: json_object`；必须有根对象 `output.schema`，只接受严格 JSON；默认 `max_tokens=8192`（`with.maxTokens` 可调） |
| `call: tool` | 经会话 Agent Worker 执行已注册工具，受工具白名单与工作区隔离约束 |
| `run.shell` / `call: shell` | 经 `ProcessSafetyGuard` 执行命令；支持 `acceptedExitCodes` 与环境变量 |
| `call: http` / `run.http` | 默认阻止私网/localhost；固定已校验 DNS 地址，逐跳校验重定向，跨源移除敏感头，限制响应体大小与超时 |
| `call: evaluator` | 复用 `EvaluationAgentService`，`persistReport: false`，只读工具白名单，不覆盖主 Agent 评估报告 |
| `call: approval` | 暂停 run 等待用户决策；`workflow:resume` 恢复，拒绝默认批准 |

`call: agent` 的失败处理分三层：Schema/JSON 纠错（初次 + 最多 3 次，携带原始输出与具体错误）、每次语义请求的网络/429/临时服务重试（初次 + 最多 10 次并共享指数退避）、`try.catch.retry` 整步重试。

---

## 5. Agent 工具、IPC 与客户端

### 5.1 Agent 工具面

- 写/改/排障 workflow 前先 `read_skill("workflow")` 载入 DSL/schema 与诊断码。
- 工具：`list_workflows`、`get_workflow`、`validate_workflow`、`run_workflow`、`get_workflow_run`、`list_workflow_runs`、`cancel_workflow`、`resume_workflow`。
- `validate_workflow` 是编译检查：结构、表达式、引用、工具权限、`output.schema`、资产与子流程引用；`strict: true` 将 warning 视为失败，`deep: true` 检查资产/子流程存在性。
- `run_workflow` / `get_workflow_run` 默认裁剪结果（步骤预览、不含 output 全文）；需要步骤全文时显式传 `includeStepOutput: true`。

### 5.2 传输与桌面 UI

- IPC 通道：`workflow:list/get/validate/run/listRuns/getRun/cancel/resume/workers`。
- 事件通道：`workflow:event`，只推送 run/step 级事件，不逐 token 推送。
- 客户端通过 `workflowBridge` 调用；侧边栏「工作流」面板提供定义列表、输入表单、运行、记录、步骤时间线、取消/审批/中断恢复、Mermaid 图预览与 Worker 诊断。
- `workflow:workers` 返回活跃/排队与 Worker PID、内存、CPU（来自 `app.getAppMetrics()`）。

### 5.3 可选自动触发

- `x-workflow-triggers` 支持 `interval` 与显式文件路径 `file`，默认关闭；仅在用户显式启用并信任工作区时监听。
- 文件触发约 1s 轮询、5s 冷却合并、约 15s 刷新定义；同一触发器已有排队/运行/待审批 run 时不重复入队。
- 启动时建立文件基线，不补发应用停机期间变更；没有 cron、事件消息投递、后台常驻服务或 exactly-once 保证。
- 不要监听 workflow 自身会修改的文件，避免反馈循环。

---

## 6. 安全边界与限制

- **工作区隔离**：所有路径走工作区解析与校验，拒绝路径穿越、逃逸符号链接；`.workflow/.runs/` 只读。
- **工具权限**：`agent` 步骤无工具；工具/SHELL/HTTP 必须拆成独立节点，沿用工具白名单、命令守卫与审批门。
- **进程隔离不是安全沙箱**：Worker 与主进程同 OS 用户/文件权限；安全依赖路径校验、工具白名单、命令守卫、HTTP 网络限制与审批。
- **密钥处理**：Provider 凭据只经主进程内存/IPC 使用，不写运行存储与日志；事件日志脱敏。
- **仍属可选/未实现**：Worker 热池、cron 表达式、`emit`/`listen` 事件语义、模板市场、图形编辑、分布式持久化后端。
- **运行注意**：心跳依赖事件循环，长时间同步 CPU 步骤可能触发心跳超时，应拆分或改用 shell；`wait: true` 的超时与 run 时长受 Node 定时器上限钳制；恢复/重放不保证外部操作 exactly-once。

---

## 7. 维护与验证

- 修改 workflow 行为后至少运行 `server` 的 workflow 相关单测与类型检查；`server/src/workflow/` 现有测试覆盖注册表、表达式、Schema/lint、Runner、StepExecutor、HTTP、Worker 协议、进程/进程内引擎、运行存储与触发器。
- Electron/客户端改动同步执行对应类型检查与构建；涉及 Worker 打包时校验 `workflowWorker` 产物可被开发/打包路径解析。
- 使用说明与示例维护在 [workflow-usage.md](./workflow-usage.md)；DSL/schema 与诊断码以 `server/src/config/skills/workflow/SKILL.md` 为准。
- 文档治理：本报告及关联文档超过 100K（约 10 万字符/100KB）须及时原地压缩，删除过期历史与重复更新记录，只保留最新实现事实与有效决策。
