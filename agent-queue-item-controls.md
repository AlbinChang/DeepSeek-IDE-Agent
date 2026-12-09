# Agent 排队指令单项编辑与删除

## 任务要求

### 用户原始 QUERY
> 阅读图像，用户已经可以在一个会话里，发送多个指令排队，但是用户有时候很想修改某一个指令或删除某一个指令，但指令排队顺序不会发生改变，
>
> 深度理解用户需求，再结合代码，深度分析，再做代码设计，再拆分任务，再拆解步骤，再落地实施，再测试验证，直到满足交付要求，确保没有功能性能问题

### 明确调整
- 附件：`D:\web-ide-agent\.dumate\inbox\image(16).png`。截图显示同一会话“后续指令按顺序自动执行 · 2/20”，队列项 #1/#2，各含文本与图片数量，目前只有“清空排队”。

### 需求清单
- r1（must / content_quality）：扫描前端队列展示、后端排队/执行、持久化及多会话隔离，确认单项修改/删除的权威数据源和竞态边界。
- r2（must / content_quality）：用户可编辑任一待执行指令并保存，或删除任一待执行指令；未涉及的指令相对顺序不变，不提供排序或拖拽改变顺序。
- r3（must / content_quality）：编辑保留原队列位置、附件及必要上下文；删除仅影响目标待执行项，不终止当前正在执行的指令。
- r4（must / content_quality）：执行与编辑/删除并发时不得重复执行、执行错误版本或跨会话操作；使用稳定队列项 ID 和会话身份校验，过期/已出队操作安全失败或明确反馈。
- r5（must / delivery）：完成队列控制、组件、并发/隔离及必要 Electron 测试，执行类型检查、受影响全量回归和生产构建打包。

## 环境理解
- 工程根：`D:\web-ide-agent`；现有 Electron 多会话、一 sessionId 一 Agent Worker、图片 staging 独立队列。
- 截图画面已提供，无需重复读取；队列实现与持久化方式以代码扫描为准。
- 上一项 Git Diff Worker 任务已完成，本任务只处理 Agent 待执行队列。

## 规划及进度

### 当前计划
- [x] 扫描队列前后端架构、执行时序和测试。
- [x] 设计稳定 ID、单项编辑/删除协议和并发语义。
- [x] 实现会话内单项操作与界面。
- [x] 完成功能、竞态、隔离、回归和生产包验证。

### 未解决项与下一步
功能、竞态、隔离、性能和打包验证已完成；重启生产应用后生效。

## 关键证据及证据分析
- 队列权威数据源是每个 session runtime 的 `useAgentSSE.pendingInstructionsRef`；Agent Worker/Main 仅看到已出队的 chat，无需新增 IPC 或后端队列实体。
- 现有项已有稳定 `id=msg.id`，并保存完整图片 attachment refs、冻结 controls 和 editorContext；编辑只改 `msg.content` 即可保留其余语义。
- `AgentChat` 当前只展示前三项，必须去掉截断或提供展开；本实现展示全部最多 20 项并使用滚动区域。
- 出队原实现先调度 microtask、再取 `[0]`，删除队首可能误启动下一项；改为调度时捕获目标 ID，执行前确认当前队首 ID，若目标已删除则重新调度当前队首。
- 更新/删除按 ID 查找；已出队、清空、dispose 或 clearing 时返回 false 并给明确提示，不重新插入旧项。
- 队列仍是 renderer 运行期内状态，应用重启不恢复未开始队列；保持既有边界，不在本任务扩大为持久化改造。
- 已实现 `updateQueuedInstruction(id, content)` / `removeQueuedInstruction(id)`，统一提交权威 ref 与派生视图；保留附件、controls、editorContext、queuedAt 和稳定 ID。
- AgentChat 展示全部最多 20 项，支持局部文本编辑、Ctrl+Enter 保存、Esc 取消和单项删除；不改变其余项相对顺序。
- 新增真实 Electron 用例：修改第二项、删除第三项，验证 first → second-edited → fourth，并采集 renderer long tasks。
- 首轮证据：既有 AgentSessionWorkspace/vision 34/34 通过；新增 vision 测试与控制器竞态测试已加入，待最终复跑统计。
- 最终前端全量：31 个测试文件、179/179 通过；client typecheck 通过。新增覆盖稳定 ID、编辑/删除顺序、图片附件、第 4 项操作、跨会话隔离、队首删除竞态和已开始后安全失败。
- 真实 Electron：新增用例 1/1 通过（10.1s），实际执行 `queue-first → queue-second-edited → queue-fourth`，被删除项未执行，其余 ID 和相对顺序不变；renderer long task <500ms。
- 完整 Electron 构建、生产打包与自检 23/23 通过。
- 生产入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`。

## 工具使用与问题反馈
- 新测试初版曾用错队列下标，并试图读取未挂载的非活动会话控制器；均已改为真实 ID/会话切换取证，生产实现未因此改变。
- 单文件一次测试进程出现 4GB OOM；三个新增控制器用例分别运行均通过，随后前端全量 179/179 通过且未复现，记录为一次性测试资源异常。

## 中间产物与文档
- 本任务工作文档：`D:\web-ide-agent\agent-queue-item-controls.md`。
