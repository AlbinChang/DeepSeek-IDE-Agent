# 多会话 Agent 架构升级

## 任务要求

### 用户原始 QUERY
> 实际上，当前Agent是一个单会话的一个技术架构设计，这是用户在初期故意做的一个技术决策，
> 想做成一个纯粹的长程会话Agent，实际上技术上已经实现了，性能上也支持24小时长程会话任务
> 但是不利于用户进行多个任务的复盘和相关信息的复制，
> 因此用户现在想升级架构，支持多会话管理，每一个会话都会生成唯一会话id，前端和后端都会以会话id进行数据隔离
> 后端进行架构重构，一个会话Id开启一个agent worker进程，支持多会话多agent worker进程调度
>
> 前端UI，增加新进会话按钮，支持用户新建会话，
> 前端和后端，最多支持 100个会话，避免过多会话 占用过多磁盘空间，当超过100个会话时，按时间删除最旧的会话（旧会话前后端数据），前端要支持不同会话的切换，但要注意，前端和后端都是可以支持多个会话同时进行工作，
> 因为前端到后端所有数据和计算运行都必须以会话ID进行安全隔离，所以不会有多会话相互干扰的问题，会话之间是相互独立的，唯一共享的是工作区，其他一切都是相互隔离的
>
> 全面深度挖掘分析用户的需求，先进行需求拆分，再进行当前代码扫描分析，再进行架构规划，再进行任务拆分，再进行步骤分解，最后落地实施
>
> 必须进行多会话能力的端到端测试，确保会话之间相互隔离，交付给用户，没有功能性能问题

### 明确调整
- 2026-12-06 用户重申：上限为 100 个会话；超过后按时间删除最旧会话及其前后端数据，不只是删除列表记录。
- 2026-12-06 18:24 用户将本轮定位为大型架构级重构后的硬化：全面扫描代码、治理历史债务；传给大模型的用户标识必须从 userId 改为 sessionId，避免会话间 KV 缓存相互干扰；最终执行 10 个并发会话的真实端到端模拟，前端切换不中断后台 worker，并尽可能扩充功能与性能测试。
- 2026-12-06 21:40 用户要求继续深入测试未覆盖边界、深入优化，确保复杂场景鲁棒性，不要有功能性能问题，可以扩展测试案例。

### 需求清单
- r1（must / content_quality）：先完成需求拆分、代码扫描、架构规划、任务拆分和步骤分解，再落地实施；保留既有长程会话能力。
- r2（must / content_quality）：每个会话具有唯一会话 ID；除共享工作区外，前后端消息、TODO、事件、恢复记录、运行状态、计算及会话专属持久化均按会话 ID 隔离。
- r3（must / content_quality）：一个会话 ID 对应一个独立 Agent worker 进程，支持多会话、多 worker 并发调度；前端切换不停止后台会话。
- r4（must / content_quality + delivery）：前端提供新建会话按钮、会话列表和切换，并展示各会话独立运行状态。
- r5（must / content_quality）：前后端最多保留 100 个会话；超过后淘汰最旧会话并删除其前后端专属数据，不删除共享工作区。
- r6（must / content_quality）：创建、切换、并行、清空、恢复和淘汰不得发生跨会话控制、串话、状态污染或旧快照复活。
- r7（must / content_quality + delivery）：在现有工程中直接交付可运行实现，完成真实多进程、多会话端到端测试，覆盖新建、切换、并行、隔离、100 上限和淘汰。
- r8（must / content_quality）：执行相关功能回归与性能验证；结论以实测为准，不宣称未经验证的绝对无问题。
- r9（must / delivery）：保留工作区已有未提交改动，不创建 Git 提交，除非用户后续明确要求。
- r10（must / content_quality）：对多会话重构后的前后端、worker、持久化、并发、恢复、淘汰和兼容路径做系统性隐藏缺陷审计，修复影响正确性、隔离、性能或可维护性的高影响问题，并治理本次暴露的直接历史债务；不把审计扩展成无关大范围重写。
- r11（must / content_quality）：所有进入大模型请求、评估请求和恢复重放链路中用于用户/缓存身份隔离的标识必须使用 sessionId；同 session 内可保持缓存连续性，不同 session 不得共用 userId 造成 KV 缓存语义串扰。设置、账户或本地用户身份本身不要求改名。
- r12（must / content_quality + delivery）：执行真实 Electron + 真实 agent worker + 真实前端生产构建的 10 并发会话端到端模拟；覆盖前台/后台切换、worker 不中断、消息/TODO/事件隔离、持久化和进程归属，并记录并行耗时、渲染长任务等性能信号。
- r13（must / content_quality）：尽可能补充确定性测试案例，覆盖并发创建、淘汰竞态、取消、清空、崩溃/重启、后台事件、旧数据复活防护、重复 stream/session 路由、100 上限、跨工作区会话和类型/构建回归；无法实测的边界如实说明。
- r14（must / content_quality）：推进第二轮声明的边界：单流事件日志增长治理、空闲 worker 资源治理（不得丢失对话上下文续接能力，worker 重启后 Agent 聊天历史须从持久化恢复）、淘汰与活跃流并发竞态、崩溃恢复语义强化、超长 stream 重放性能（不得全量读入内存后切片）。
- r15（must / content_quality + delivery）：扩展压力与复杂场景端到端测试：更高并发会话、长流重放、活跃会话淘汰、并发创建/淘汰竞态、跨工作区并行、重载恢复大流、内存与渲染性能观测；结论以实测为准，不宣称未经验证的绝对无问题。
- r16（must / content_quality）：识别并修复复杂场景下的功能与性能问题；不做无关大范围重写，但允许修复验收必需的根本性缺陷。

## 环境理解
- 工程为 Electron 33 + React 19 + TypeScript 的桌面 IDE；`server` 是领域引擎源码库，由 Electron 打包引用，并无独立 HTTP/SSE 服务。
- 当前 Agent 在 Electron 主进程内直接运行；`agent:chat` / `agent:event` 是实际 IPC 数据链路。
- 工作区存在大量用户未提交修改，所有改造必须在当前文件版本上增量完成，不得回滚或覆盖无关修改。
- 唯一共享业务资源是工作区文件及明确的工作区级设置/诊断；会话消息、TODO、评估、恢复记录、对话记忆和事件均属于会话专属数据。

## 规划及进度

### 当前计划
- [x] 拆分需求并扫描前端、主进程、Agent 引擎、持久化和测试入口。
- [x] 完成会话模型、worker 生命周期、事件路由、100 会话淘汰及迁移方案。
- [x] 实现后端会话元数据存储、每会话独立 worker、隔离状态路径、并发调度和容量淘汰。
- [x] 实现前端会话管理、按会话持久化、新建/列表/切换和后台并行状态保持。
- [x] 完成单元、集成、真实 worker 与 Electron 端到端测试，检查构建和性能并修复验收阻断问题。
- [x] 汇总交付改动、验证证据、使用方式和剩余边界。

### 未解决项与下一步
本轮复杂场景验收已收口。空闲 worker 回收后的聊天上下文续接已修复：worker 在 init 和每次 chat 前均以会话持久化历史幂等恢复，真实 Electron 验证重启后正文包含 `[restored:2]`。长流重放固定持久事件边界并由 live 订阅接续，2003 事件重载实测 555ms。活跃淘汰 E2E 改为直接真实 IPC 调用，不再改写冻结 contextBridge。完整真实 E2E 10/10 通过，服务端 1287 项、前端 134 项通过，类型检查与完整生产构建通过。无当前验收阻断。

### 第三轮后端证据
- 空闲回收：worker 默认 10 分钟空闲自动优雅回收（`AGENT_SESSION_IDLE_TIMEOUT_MS` 可配，0 禁用）；聊天历史持久化 `sessionDir/chat-history/history.json`（原子写、容量裁剪默认 200K 字符），worker 重启恢复上下文；真实 Node E2E 验证两轮对话、30ms 短空闲回收、重启恢复 `[restored:2]`。活跃 stream/未决请求阻止回收；正常回收不误标 error。
- 事件日志：每 stream sidecar 索引（256 事件/checkpoint），尾部重放从最近 checkpoint 扫描，内存恒定；索引损坏/落后自动重建，事件文件为权威。50,000 事件实测：首次索引 194ms、尾页读取 4.78ms、list 0.93ms、堆增量 0.29MiB。
- 淘汰竞态（2 个真实缺陷已修复）：退役标记过早解除导致已淘汰会话 worker 被重启→退役保护延长至元数据+目录清理完成并引用计数；被淘汰 chat 的 idle 回写阻塞退役→退役期间跳过 idle 回写。退役窗口新 chat 直接终态不再启动 worker。
- 崩溃恢复：双会话崩溃隔离、journal 按 sessionDir 隔离、正常 shutdown/cancel 不产生 pending、恢复重放身份迁移回归通过。
- 第三轮服务端全量回归：1287 项通过、43 跳过、0 失败；前端 27 个测试文件、134 项全部通过；server/client typecheck 与完整 `pnpm run electron:build` 通过。
- 最终真实 Electron E2E：10 expected / 0 unexpected / 0 flaky，总耗时 173.23s。覆盖 2 会话隔离、10 并发切换、跨工作区 A-B-A、renderer 重载、100 上限、20 并发回收续接、2000 事件长流、活跃最旧会话淘汰。
- 20 并发回收证据：20 个不同 Utility worker，活跃私有内存合计 3,847,784KB；默认测试配置 60s 空闲后全部回收，剩余 worker 私有内存 0；场景墙钟 79,738ms。重启后的新 worker 正文为 `after-idle-recycle [restored:2]`，持久流 seq 1-5 且唯一 done。
- 长流证据：2003 事件从 reload 到完整恢复 555ms；最大 renderer longtask 62ms；分页读取、seq、正文和 done 均正确，无丢失无重复。事件写入按 stream 微批合并，读取使用 sidecar checkpoint，避免全量读入内存。
- 活跃淘汰证据：直接真实 IPC 创建第 101 个会话，最旧活跃会话被 evicted，其他会话及新会话可继续工作；Node E2E 的同类场景使用长延迟 fake worker，避免全量负载下提前自然结束造成时序误判。

## 关键证据及证据分析

### 单会话差距
- `electron/src/main/ipc/agent-handlers.ts`：Agent 在主进程运行，模块级缓存单个 AgentService/AgentChatComponent；事件只有 streamId，没有 sessionId。
- `server/src/services/AgentService.ts`：聊天历史在内存 Map 中按 `userId[:workspaceRoot]` 键控，同工作区多会话会互相覆盖。
- `server/src/services/TodoService.ts`、`MemoryService.ts`、`EvaluationAgentService.ts`、`LLMRequestJournal.ts`：TODO、记忆、评估和恢复记录均按工作区/用户落盘，没有会话维度。
- `client/src/hooks/useAgentSSE.ts`：单份 messages/isLoading/AbortController/持久化队列，组件卸载会破坏后台运行连续性。
- `client/src/services/db.ts`：IndexedDB 消息和 UI 状态按 workspaceKey 归属，清空操作会删除整个工作区聊天数据。
- `client/src/components/AgentChat.tsx`：无新建会话和会话切换 UI；恢复与清空均按工作区执行。

### 架构决策
- 会话元数据存储在应用用户数据目录的 `agent-sessions/<userId>/sessions/<sessionId>/`，以 sessionId 为唯一隔离边界；不再把会话状态放在共享工作区。
- 会话 ID 使用 UUID；每个用户全局最多 100 个会话，按 `createdAt` 升序淘汰最旧项，ID 作为同时间戳的确定性次序。
- 历史会话按需启动 worker；一旦开始执行，sessionId 与 worker 一一对应，worker 在会话存活期间保留，切换 UI 不终止。清空/淘汰先停止 worker，再清理会话目录。
- 主进程只负责元数据、worker 生命周期和事件路由；模型调用及 Agent 循环在 worker 内执行。事件同时携带 sessionId 和 streamId，取消仍以 streamId 精确寻址。
- 前端只渲染当前会话的聊天视图；已激活会话的轻量 runtime hook 保持挂载，因此后台流式计算和持久化继续，不创建 100 个重型虚拟列表。
- IndexedDB 升级增加 sessions 表、sessionId 消息索引和会话级 UI 状态；旧工作区消息迁移到该工作区首个会话，避免升级后历史消失。
- 淘汰顺序：后端停止目标 worker → 删除后端会话目录 → 返回 evicted IDs；前端停止并 quiesce 对应 runtime → 删除消息/UI/token/元数据。禁止按 workspaceRoot 删除。

### 任务拆分与实施步骤
1. 后端：建立 SessionStore、协议和 AgentSessionManager；实现 utilityProcess spawner、worker 入口、状态路径重定向、IPC/构建/退出链。
2. 前端：升级 IPC 类型和桥接、IndexedDB、useAgentSSE(sessionId)；实现轻量 runtime 宿主和会话切换 UI。
3. 测试：SessionStore/管理器/协议/前端存储与状态单元测试；真实 worker 并发与崩溃/取消测试；Electron 端到端覆盖 UI 与淘汰。
4. 集成：typecheck、相关回归、生产构建和性能观测；只修复影响验收的问题。

### 首轮实现与测试证据
- 后端新增 `server/src/session/`、`electron/src/main/agent/`、`electron/src/workers/agentWorker.ts`，并将会话 TODO/记忆/评估/journal/response 重定向到 sessionDir。
- 后端自报：server typecheck 通过；10 个测试文件、85 项通过，包含两个真实 Node 子进程 E2E；agent worker/main/preload 构建通过。
- 前端新增 `AgentSessionWorkspace.tsx`、`AgentSessionManager.ts`，IndexedDB v8 和会话级 runtime；自报 typecheck、23 个测试文件 112 项、2 个 Playwright 测试及生产构建通过。
- 主任务已补真实 Electron + 真实 agent worker + 真实前端生产构建的端到端测试 `client/e2e/agent-sessions-app.spec.ts`；不是仅使用可编程 electronAPI。
- 为可断言 TODO 归属，fake worker 在 `AGENT_E2E_FAKE_TODO=1` 时发送 `TODO[<sessionId>]`；该改动只影响测试模式。

### 最终验收证据（2026-12-06）
- 类型检查：`server pnpm run typecheck` 通过；`client pnpm run typecheck` 通过。
- 服务端全量回归：`server pnpm test` 为 **125 个测试文件通过、5 个跳过；1248 项测试通过、43 项跳过；0 失败**。
- 前端回归：子任务执行 `client npm test` 为 **23 个测试文件、112 项全部通过**；typecheck 与生产构建通过。
- 多会话 E2E：`client pnpm exec playwright test e2e/agent-sessions.spec.ts e2e/agent-sessions-app.spec.ts --reporter=json` 为 **4 expected / 0 unexpected / 0 flaky**，总耗时约 12.8 秒。
- 真实 Electron 并行证据：两个会话对应两个不同 Utility worker，PID 81928 与 64320，均非主进程；并行端到端墙钟 **2275ms**；renderer 最大 longtask **92ms**；两会话消息/TODO 在 UI 不串，后端 `events.jsonl` 均只包含本会话指令。
- 100 上限证据：真实 Electron 下预置 100 会话，前端点击新建第 101 个后仍保持 100 个；最旧会话从 select 消失且其 `agent-sessions` 专属目录被删除；共享工作区标记文件内容保持 `do-not-delete`。批量创建 99 个会话耗时 **1238ms**。
- 完整生产构建：`pnpm run electron:build` 通过，生成 `electron/dist/workers/agentWorker.cjs`、主进程与 renderer 产物；agent worker bundle 约 15.8MB。
- `git diff --check` 对本轮新增 E2E/worker 修改通过；未创建 Git 提交。

### 第二轮硬化进展与证据
- 后端修复：全局唯一/Windows 安全 sessionId、权威 userId/root 校验、worker 请求超时与可靠强杀、淘汰失败后不丢旧数据、异常退出 error 状态、取消 journal 不恢复、Todo/Memory 原子写、per-stream 事件日志、模型身份含 sessionId、恢复首轮定向迁移模型身份、package probe 纳入 agentWorker。
- 后端验证：server typecheck 通过；server 全量 **125 个测试文件通过、5 个跳过；1260 项通过、43 项跳过**；agent worker/main/preload 构建通过。事件重放专项 **3 个测试文件、21 项通过**。
- 前端修复：workspace epoch、attempt 代际、清空并发保护、淘汰 tombstone、远端删除失败保留事实源、可重入迁移、稳定持久化哈希和失败重试、完整会话分页复制、后台降频、空闲 LRU、跨工作区 runtime 保留、事件重放重附着。
- 前端验证：typecheck 与 build 通过；**27 个测试文件、125 项全部通过**。重附着采用先订阅缓冲、再按 seq 读取持久事件、校验连续性、再消费 live 的顺序。
- 主任务已复核跨端契约并完成真实 Electron 验收；集成中修复了运行中快照 `isFinal` 缺省导致跳过 reattach，以及复用 streamId 时旧 finally 误删新流实例两个确定性缺陷。

### 第二轮最终验收证据（2026-12-06）
- 模型身份：`AIProviderFactory.buildUserId` 在主/评估 Agent 中生成 `main-agent-<sessionId>__<workspace>` 与 `evaluator-agent-<sessionId>__<workspace>`；同会话稳定、跨会话不同。恢复首轮 `migrateReplayModelIdentity` 仅迁移 `extra_body.user_id`，其他消息、工具、模型字段不变；Qwen 不发送该身份字段。账户 userId 仍用于本地设置与归属，没有全局误替换。
- 服务端最终全量回归：**1309 项通过、0 失败**。曾在三组重负载并行时出现 Git 临时目录 EBUSY、workflow 时序和 CSV 超时；分别隔离复验均通过，最终独立全量运行也通过。
- 前端全量回归：**27 个测试文件、125 项全部通过**；负载下超时的 CSV 用例已单独复验通过。类型检查通过。
- 真实 Electron 套件 `client/e2e/agent-sessions-app.spec.ts`：**5 expected / 0 unexpected / 0 flaky**，覆盖 2 会话隔离、10 并发、跨工作区 A-B-A、renderer 重载 reattach、第 101 会话淘汰。
- 10 并发证据：10 个会话对应 **10 个不同 Utility worker PID**，均非主进程；前后台三轮切换期间 8 阶段事件持续产出；逐会话 UI/TODO/日志内容严格归属，每流 seq 连续且仅一个 done。完整场景墙钟 **20133ms**，renderer 最大 longtask **199ms**，低于本次 500ms 预算；测试 fake worker 单进程私有内存约 **122-124MiB**（不代表真实 LLM/MCP 负载）。
- 跨工作区证据：A 工作区启动 10 阶段任务，真实 UI 切到 B 再回 A，前端持续接收后台事件至 `[step:10/10]`，同一 agent worker 不中断，正文无重复。
- 重载证据：renderer reload 后 active stream 从持久日志按 seq 重放并接续 live 缓冲，最终到 `[step:10/10]`，TODO 正确、正文无丢失/重复、终态唯一。
- 淘汰证据：第 101 会话后仍为 100，最旧会话前后端数据删除，共享工作区文件保留。
- 类型检查与完整 `pnpm run electron:build` 通过；`git diff --check` 涉及范围通过；未创建 Git 提交。

### 第二轮验收边界
- 真实 Electron E2E 使用真实进程/IPC/前端/事件持久化与可控 fake 模型输出，不访问真实外部 LLM；模型身份由独立 wire/恢复契约测试验证。
- 本轮未连续运行 24 小时，也未对真实 LLM+MCP+浏览器组合做长时高并发压测，不能用短时测试替代这些结论。
- 单个超长 stream 的事件 JSONL 仍会增长；已按 stream 分文件、序号化和缓存目录，未实现大小轮转/压缩索引。
- 工具执行中崩溃的恢复仍是 at-least-once 语义，非幂等副作用工具的完整执行级幂等恢复未在本轮重写；取消记录不再参与恢复。
- packaged probe 已包含 agentWorker 文件检查，但当前未产出完整安装包做安装后探针；完整开发构建通过。

### 首轮验收边界（已被新一轮硬化要求部分超越）
- 首轮全栈 E2E 使用 `AGENT_E2E_FAKE_WORKER=1`，验证真实 Electron 进程、IPC、worker 生命周期、事件路由、UI 隔离与淘汰；没有调用真实 LLM。模型循环、恢复、工具调用和 SSE 语义由 server 全量回归中的本地 mock/契约测试覆盖。
- 首轮未实际连续运行 24 小时；长程能力通过保留会话常驻 worker、恢复路径和既有 AgentTurnEngine 回归继承，不能表述为已重新实测 24 小时。
- 首轮 MCP/浏览器/桌面工具共享连接在真实多会话并发下的深度压力未逐项压测；worker 独立进程降低状态串扰，但共享工作区文件冲突仍属于用户层并发语义。
- 新一轮将补充 10 并发、切换不中断和模型身份隔离证据；24 小时长任务仍不以短时测试冒充实测。

## 工具使用与问题反馈
- 当前无可直接覆盖本改造的编码 Skill，使用仓库现有 worker/测试范式与本地开发工具实施。
- `multi-session-refactor.md` 是本轮早期重复工作文档，已由本文件取代，不作为需求或验收依据。

## 中间产物与文档
- 本文件为唯一任务状态与证据文档，不是额外设计稿交付物。
