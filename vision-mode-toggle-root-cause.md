# 视觉理解模式已开但工具上下文判为未开

## 任务要求

### 用户原始 QUERY
> 阅读图像，用户已经开启  视觉理解 模式了，但是后台却认为没有开启 视觉理解 模式，深入分析代码，找到根因，修复bug，设计测试案例，确保没有功能性能问题

### 明确调整
- 附件：`D:\web-ide-agent\.dumate\inbox\image(17).png`。截图显示工具条“视觉理解 开”，当前 Agent 执行 `view_image` 失败，提示 `view_image 仅在视觉理解模式可用`；同轮请求已接收 1,869 字符。
- 2026-12-08：再次深度代码检视，确保无历史债务遗留，准备交付生产环境。

### 需求清单
- r1（must / content_quality）：追踪视觉理解开关从 UI、会话偏好存储、preload/IPC、Agent Worker、AgentService/AgentTurnEngine 到 ToolManager 工具上下文的完整链路，定位判空根因。
- r2（must / content_quality）：修复在当前模式下开关已开启但 `view_image` 被拒绝的问题；不得退化为跨会话共享状态，也不能让模型参数覆盖运行时身份。
- r3（must / content_quality）：兼容队列、恢复重放、会话切换和并行会话场景；新请求按发送时快照或当前会话偏好正确取值。
- r4（must / delivery）：设计并执行目标回归、多会话隔离与必要 Electron/构建验证，完成类型检查、全量回归及生产构建打包。

## 环境理解
- 工程根：`D:\web-ide-agent`；多会话 Electron IDE。
- 已知相关记忆：会话级控件状态曾因全局存储/AgentContext 依赖导致隔离问题；视觉消息合法顺序为 `assistant → tool → tool → user(image)`。
- 现有视觉链路包括会话偏好、图片 staging、Agent Worker 参数与 view_image 工具注册。
- 截图画面已提供，无需重复读取；具体根因以代码和测试为准。

## 规划及进度

### 当前计划
- [x] 扫描视觉模式状态与工具可用性判定链路。
- [x] 定位根因并设计最小修复。
- [x] 实现修复与专项回归。
- [x] 完成多会话/恢复/生产包验证。
- [x] 深度复审视觉修复代码、上下游兼容性、测试盲区与生产风险并修复发现项。
  - [x] 修复图片内容变化后的旧 batch 去重。
  - [x] 修复不完整工具链恢复顺序与取消队列执行。
  - [x] 统一评估 Agent 系统提示和显式 sessionDir。

### 未解决项与下一步
无阻断交付项。2026-12-08 修复后独立只读复审未发现 P0/P1/P2 缺陷。

非阻断已知项：`electron-builder` 仍提示 `package.json` 缺少 author、未配置自定义应用图标；`OfficeTools.e2e.test.ts` 需外部 `OFFICECLI_PATH` 才启用，真实二进制用例不属于本轮验证范围，生产包 `office-worker` NDJSON 握手已通过。

## 关键证据及证据分析
- 主链路：UI/sessionPreferences → useAgentSSE 冻结 controls → IPC/Worker → AgentChatComponent → VisionTurnState → AgentTurnEngine → ToolManager；新请求和队列传递正常。
- 根因 A：`EvaluationAgentService` 直接使用全量工具 metadata 且 `runTurns()` 未传 `visionState`，因此评估 Agent 可调用 view_image 却必被门控拒绝；默认模式也错误暴露该工具。
- 根因 B：恢复时 `agentWorker` 使用当前 params.visionEnabled，未与原恢复 payload 对齐；原请求视觉开、恢复时 UI 关会再次丢失状态。
- 修复边界：本轮私有 VisionTurnState 传入评估 Agent 的两处调用；工具 metadata 按同一状态过滤。恢复根据原 payload 是否含 view_image 决定视觉状态，不引入全局开关或 journal 迁移。
- 已新增 `resolveVisionEnabledForChat()`；`EvaluationAgentService` 增加 `visionState` 并在 metadata 与 runTurns 两端使用。
- 目标回归：EvaluationAgentService + AgentVisionService 39/39，覆盖开启时同状态继承与 view_image 暴露、默认时过滤、恢复按原 payload、旧 journal 缺 tools 时回退。server typecheck 通过。
- 修复后服务端全量：159 个测试文件，154 通过、5 跳过；1505 个用例，1462 通过、43 跳过、0 失败（117.40s）。新增视觉/恢复/Worker 取消相关用例均包含在内。
- 关键专项：真实 ToolManager 门控 1/1、EvaluationAgentService 33/33、AgentWorkerNodeE2E 7/7、AgentTurnEngine 42/42、MessagePreparationService 29/29。
- 真实视觉链路中 view_image 成功、真实 worker 生成 3 片图片、后续请求仅在 user 消息携带 blocks；48MB 错误是熔断用例刻意触发，不是失败。
- 修复后 Electron 完整构建通过，`agentWorker.cjs` 为最新 16.1mb 产物；生产打包自检 23/23 通过，包含全部 Worker 资源与运行时检查。
- 生产包启动冒烟通过：`DeepSeek IDE Agent.exe` 实际启动，窗口标题 `DeepSeek-IDE-Agent`，退出后无残留进程。
- 修复后独立只读复审确认：视觉状态继承与门控同源、同路径图片更新可重新转换、旧 journal 不完整工具链可安全清理、入队未开始的 chat 可取消且不执行；未发现 P0/P1/P2 问题。
- 生产入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`；交付时必须整体使用 `win-unpacked` 目录。

## 工具使用与问题反馈
- 无。

## 中间产物与文档
- 本任务工作文档：`D:\web-ide-agent\vision-mode-toggle-root-cause.md`。
