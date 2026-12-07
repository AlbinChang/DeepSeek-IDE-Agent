# Workflow、PG 导出与 CSV 渲染优化

## 任务要求

### 用户原始 QUERY
> 用户给出了 bms-test / case-173000118-tc12 的简单查询 workflow 示例，指出真实生产端到端测试涉及多接口编排、数据流转、动态逻辑（先 SQL 查询再生成测试案例）、完整业务流程自动化及数据库核验。要求全面分析当前项目 workflow 编排能力、工具集成能力（含 PG 查询、LLM 节点等），深度挖掘高级需求并优化编排和工具节点能力；新建 PG 数据库批量流式导出 CSV 工具并集成 workflow；优化 CSV 渲染，避免长单元格后缀被截断且无法查看。要求先深度分析、整体规划和架构设计，再拆步可靠落地，所有功能做好单元测试、端到端测试、性能测试，交付高质量优化版本。

### 明确调整
用户补充：当前电脑有 WSL2，内部 PostgreSQL 可用于数据库测试；要求全面执行数据库工具测试，确保可靠、可用、可信。
用户最新补充：Workflow 的 LLM 节点 `user_id` 使用 workflowId + 节点 id，使不同节点的 KV 缓存互不干扰；要求全面分析代码、优化并进行端到端测试。
用户随后要求：Workflow LLM 节点禁止工具，保持纯单步推理，复杂逻辑交给工作流编排；输出必须是 JSON，参数参考 `docs/deepseek_json_output.md`，必须使用思考模式；节点设计必须有输出 JSON Schema 并校验，非法输出可重试 3 次且每次带上次校验错误；通信失败或限流采用指数退避重试 10 次，与非法输出重试完全隔离；全面分析前序任意节点输入/输出引用能力，先架构规划再实施并做端到端测试。

### 需求清单
- r1（must / content_quality）：基于当前项目实际实现，全面分析 workflow 编排、工具集成、PG 查询、LLM 节点及高级端到端测试场景，形成整体规划和架构设计。
- r2（must / content_quality）：增强 workflow 编排与工具节点能力，支持多接口数据流转、条件/循环等动态逻辑、SQL 驱动测试、数据库核验及可组合业务流程；具体范围以现状缺口和直接必要能力为准。
- r3（must / content_quality + delivery）：新增 PG 数据库批量、流式导出 CSV 工具，面向真实大批量数据分析场景，控制内存并正确处理 CSV 编码、转义、空值、类型和错误。
- r4（must / content_quality）：将 PG 流式导出能力集成到 workflow，可配置、可获取结构化结果并参与后续节点数据流转。
- r5（must / content_quality）：优化 CSV 文件渲染体验，长单元格后缀不再不可达，用户能方便查看完整内容，同时兼顾性能与现有交互。
- r6（must / delivery）：为本次所有功能补充并实际执行单元测试、端到端测试和性能测试；修复发现的问题，记录真实结果、覆盖范围和限制。
- r7（must / delivery）：在当前项目中原地实现并交付可运行的高质量优化版本，保留用户已有修改，不擅自提交 Git。
- r8（must / delivery）：使用本机 WSL2 内真实 PostgreSQL 全面测试 PG 工具，包括真实连接、参数化/结构化查询、结构探查、只读拒绝、超时与恢复、流式多批 CSV 导出、内容核验及故障清理；保留真实结果与未覆盖项。
- r9（must / content_quality + delivery）：全面追踪 Workflow LLM 节点的 user_id 与 KV 缓存链路；将 LLM 节点身份优化为稳定 workflowId + 节点 id，确保不同节点缓存隔离，并验证同节点跨运行复用语义、并行/循环/嵌套场景、回归和端到端行为。
- r10（must / content_quality + delivery）：将 `call: agent` 优化为无工具、单步、思考模式、强制 JSON Schema 的纯推理节点；设计期缺少合法 Schema 必须报错，运行期输出严格为合法 JSON 且通过 Schema。
- r11（must / content_quality + delivery）：Schema/JSON 非法输出采用初次调用 + 最多 3 次纠错重试，每次将上次具体校验错误加入提示；与通信/限流的初次调用 + 最多 10 次指数退避重试相互独立，不共享计数或混淆错误。
- r12（must / content_quality）：模型参数遵循 `docs/deepseek_json_output.md`，强制思考模式，保持已完成的 workflowId+节点 KV 隔离。
- r13（must / content_quality + delivery）：全面核查并验证 Workflow 可引用前序任意节点的输入/输出；若有缺口则补齐，覆盖嵌套、循环和典型数据流。
- r14（must / delivery）：完成静态设计/lint、单元、集成、真实 HTTP wire-level 端到端、分层重试与全量回归测试；如实说明外部模型实测边界。

## 环境理解
- 工作目录：`D:\web-ide-agent`，是 Git 仓库；Windows，Git Bash，Python 3.13.13 可用。
- 用户示例是 DSL 1.0.0 workflow，包含 `send` 与 `record` 两步，通过 `esb_tcp_send`、`write_file` 工具完成单接口查询和结果记录。
- 已确认技术栈：Electron + React 19 + TypeScript；server 使用 Vitest，client 新增 Vitest/jsdom/Testing Library 与 Playwright Chromium E2E。

## 规划及进度

### 当前计划
- [x] 分析现有架构、能力缺口与测试基线，确定统一设计。
- [x] 实现 workflow 编排和工具节点增强。
- [x] 实现 PG 批量流式 CSV 导出并接入 workflow。
- [x] 优化 CSV 长单元格及大文件渲染体验。
- [x] 完成单元、端到端、性能验证并整理交付。
- [x] 分析纯 LLM 节点、分层重试与前序输入/输出引用现状。
- [x] 实现纯单步 JSON 推理节点和输入快照引用。
- [x] 执行 lint、单元、wire E2E 和全量回归。

### 未解决项与下一步
r10-r14 已完成，无功能阻塞项。call:agent 纯 JSON 单步节点、分层重试、前序输入/输出引用、文档和示例迁移均已落地。wire E2E 使用本地真实 HTTP/SSE，不声称已调用外部付费模型。

## 关键证据及证据分析
- Workflow 已具备 `when/switch/for/try/fork/workflow`、tool/http/shell/agent/evaluator/approval、表达式、重试、超时、checkpoint 与恢复，见 `server/src/workflow/WorkflowRunner.ts`、`WorkflowStepExecutor.ts`。高级业务闭环无需重建执行器。
- PG 已有参数绑定、只读 SQL guard、只读事务、独立 Worker、取消与超时；缺口是 `pg_query` 默认文本输出不能直接供 `for`/表达式使用，见 `server/src/pg/PgSessionService.ts:221-272`。
- 输入运行时尚未执行完整 JSON Schema 校验；`with.path` 被子流程 lint 接受但 Runner 不识别；多键/多操作步骤存在静默选择风险。
- CSV 长后缀不可达的根因是 `FileEditor.tsx` 的 `max-w + truncate`，没有详情/复制入口；解析器还存在引号内换行和空白保真问题，显示全部会产生全量 DOM。
- 基线：6 个 server 测试文件、92 项测试全部通过。客户端基线构建在 120 秒工具时限内未完成，后续用更长构建时限复验。
- 实现后专项证据：workflow 19 个文件 165 项通过；PG/Workflow 集成经真实 Runner + ToolManager 跑通 SQL 行 → 循环业务调用 → DB 核验 → 导出元数据；PG 游标批次、转义、限行、默认不覆盖、失败清理均通过。
- CSV 单元/组件 10 项通过，真实 Chromium E2E 2 项通过；5 万行可滚到末行且 DOM 行数 <100，长后缀、多行、复制、Escape 与焦点恢复均验证。
- 性能：10 万行、1,877,792 字节 CSV 文件流测试多次通过，最近实测约 439.7ms；客户端 5 万行解析预算 3000ms，构建与 E2E 均通过。
- 最终 server 全量：100 个测试文件通过、4 个跳过；1070 项通过、32 项跳过、0 失败，无未处理错误，耗时 51.39s。
- 最终 client：10 项单元/组件测试与 2 项 Chromium E2E 全部通过。
- `pnpm run electron:build` 成功：preload、workflow/duckdb/pg/esbtcp/playwright Workers、scene runtime、Electron main 和 5173 个 renderer 模块均构建完成；server typecheck 通过。
- 真实 PostgreSQL 18.6 E2E 最终 16/16 通过：SCRAM 正误认证、参数化/结构化查询、只读拒绝、超时恢复、截断、结构探查、会话关闭/重连/空闲回收、Worker 崩溃恢复、复杂 CSV、限行、覆盖保护、取消清理均通过。
- 真实 10 万行导出：3,566,701 字节、51 批、最近实测 467.8ms；流式读取核验 100001 行及首末行。
- 真实测试发现并修复 Windows 覆盖已有 CSV 时 `rename EPERM`：改为备份→发布→失败回滚，并对 EPERM/EBUSY 有限重试；PG 单元 21 项通过、Worker bundle 重建和 typecheck 通过，随后真实 16 项复验全通过。
- LLM 缓存分析：Workflow Agent/evaluator 原先未向 `buildThinkingOptions` 传节点身份，DeepSeek 请求缺少显式 `extra_body.user_id`；业务 ctx.userId 与模型 KV 标识是两条独立链路，Workflow 不持久化节点聊天历史。
- LLM 节点实现：`buildWorkflowAgentName` 对 `[kind, workflowName, stepPath]` 做 SHA-256，Agent/evaluator 均传入该摘要和 root；不含 runId/traceId/attempt，完整路径区分循环、并行和子流程，长路径不会截断碰撞。
- LLM 验证：Workflow 21 文件 171 项通过；新增本地 OpenAI-compatible SSE wire E2E，经真实 StepExecutor→AgentTurnEngine→SDK 捕获 4 个原始请求，证明节点隔离、跨 run 稳定、消息不串及业务 userId 不变。Qwen 参数级兼容测试通过。
- r9 最终全量：101 文件通过、4 跳过；1075 项通过、38 默认跳过、0 失败，无未处理错误，58.30s；Workflow Worker 15.2mb bundle 构建成功，server typecheck 与 `git diff --check` 通过。
- 纯 LLM 节点：AgentTurnEngine 新增默认隔离的 singleResponse 路径；无 tools、严格 json_object、max_tokens、强制 thinking、共享 10 次通信预算与 Abortable 指数退避；Executor 外层初次+3次严格 JSON/Schema 纠错，反馈原始输出和具体错误；普通聊天与 evaluator 不变。
- 数据引用：Runner 只求值一次 with/run/set，将同一结果用于执行和脱敏限长 input 快照；支持 `.steps.name.input` 与 `.output`，覆盖循环、重试和 checkpoint 恢复，敏感/函数/AbortSignal 原值不会进入快照。
- r10-r14 最终验证：专项 5 文件 73 项、Runner 31 项及迁移后目标 50 项通过；全量 102 文件通过、4 跳过，1086 项通过、38 按环境跳过、0 失败、0 未处理错误，40.17s；Workflow Worker 15.3mb 构建、typecheck、diff check 通过。文档/Skill/示例同步迁移。

## 工具使用与问题反馈
WSL 默认发行版为无 Bash 的 docker-desktop，已显式使用 Ubuntu-24.04；系统 PG 集群停止且无免密 sudo，因此使用当前用户临时实例。临时实例的 Unix socket 需位于可写目录。测试完成后 PG 已正常停止；删除保护不接受两种跨 WSL/UNC NUL 清单捕获，停止继续尝试，保留临时目录并如实记录。

## 中间产物与文档
- 工作文档：`D:\web-ide-agent\workflow-pg-csv-optimization.md`，记录任务要求、设计、进度与验证证据。
- 使用文档：`docs/workflow-usage.md`、`docs/pg-session-worker.md`、`README.md`。
- 高级端到端模板：`.workflow/examples/pg-esb-e2e.workflow.yaml`。
- PG 导出实现：`server/src/pg/csvExport.ts`、`PgWorkerCore.ts`、`PgSessionService.ts`、`PgTools.ts`。
- CSV 渲染实现：`client/src/utils/csvParser.ts`、`client/src/components/CsvTableView.tsx` 及单元/E2E 测试。
- 所有变更均在工作区原地完成，未创建 Git 提交。
