# 会话级视觉理解、思考强度与模型选择隔离

## 任务要求

### 用户原始 QUERY
> 前端的 视觉理解 开关 没有随着 会话进行切换，我一个会话开启了 视觉理解，另外一个会话没有开启视觉理解，结果实际上 2个会话都开启了视觉理解，相互干扰，同理 思考强度的选择、模型列表的选择 都应该按 会话sessionid进行隔离的
> 这样 前端会话切换 也不会乱套，后端也不会乱套
>
> 全面深度分析架构和代码，进行深度优化，并设计测试案例进行验证，确保交付质量

### 明确调整
暂无。

### 需求清单
- r1（must / content_quality）：视觉理解开关、思考强度、模型列表均按 sessionId 隔离。
- r2（must / content_quality）：前端切换会话时，三个控件恢复目标会话自己的状态；同会话切换回来状态不丢；不同会话互不污染。
- r3（must / content_quality）：后端请求读取会话对应的 visual understanding / reasoning effort / provider / model 配置，不能使用其他会话或全局残留值。
- r4（must / delivery）：完成代码扫描、架构定位、实现、测试设计和执行；覆盖 A/B 会话切换、并发运行、默认新会话、刷新/重启恢复、旧全局数据兼容迁移与清理。
- r5（must / delivery）：确保交互和请求链路一致，保持既有会话隔离、输入和工具条功能不回归；类型检查、测试与构建通过。

## 环境理解
- 工程根目录：`D:\web-ide-agent`；React 前端在 `client`；Agent worker 与后端在 `server`。
- 已确认初始问题：`AgentChat.tsx` 中 `vision_enabled`、`reasoning_effort` 目前使用全局 localStorage 键；模型选择初步来自全局 `AgentContext`。
- 既有架构：每个 sessionId 有独立 `AgentChat` 实例和独立 Agent worker；控件状态目前没有绑定 sessionId。
- 待核实：AgentContext provider/model 的全局状态是否影响所有会话，以及前端发送 payload 的完整字段链路。

## 规划及进度
### 当前计划
- [x] 扫描三个控件的前端状态、持久化、切换恢复和后端请求链路，形成根因清单。
- [x] 设计 sessionId 维度的偏好存储与会话运行时接口，兼顾旧全局数据迁移和默认值。
- [x] 实现三个控件按会话隔离，并打通后端 payload。
- [x] 增加会话 A/B 切换、并发隔离、新会话默认值、刷新恢复、旧数据迁移等测试。
- [x] 运行 client/server 受影响回归、类型检查和构建；迭代修复后交付。

### 未解决项与下一步
本轮验收已收口。剩余交付边界：真实 Electron E2E 使用受控 fake worker，不调用真实模型外网 API；未创建 Git 提交。

## 关键证据及证据分析
- 根因：AgentChat 的 `vision_enabled`、`reasoning_effort` 使用全局 localStorage；useAgentSSE 发送时再次读取全局键；provider/model 来自全局 AgentContext，选择后写回全局设置，因此所有会话共享同一状态。
- 修复：新增 `client/src/services/sessionPreferences.ts`，以 `agent-session-controls:<sessionId>` 保存 provider/model/reasoningEffort/visionEnabled；内存 Map 作为 localStorage 不可用时的 renderer 内兜底。
- 迁移：会话首次初始化时继承旧全局值并固化；已有会话记录不再跟随全局变化；损坏 JSON 自动回退默认值并修复。
- UI：AgentChat 三个控件统一从会话偏好读取/更新；provider 选择同时写入该会话 provider/model，不再调用全局 setProvider。
- 请求：useAgentSSE 发送时按 sessionId 读取偏好，payload 的 provider/model/reasoningEffort/visionEnabled 全部来自该会话。
- 清理：AgentSessionWorkspace 淘汰会话时调用 removeSessionPreferences，避免残留。

## 工具使用与问题反馈
- client 全量回归：30 个测试文件、156 项通过、0 失败；typecheck 通过；生产构建通过（5188 modules，35.43s）。
- 后端受影响回归：ProviderConfigResolver 4 项 + AgentSessionManager 20 项，共 24 项通过，0 失败。
- 真实 Electron E2E：`agent-vision-app.spec.ts` 共 4 项通过（首轮其他 3 项通过；修正测试对 provider 默认档位的硬编码后，A/B 会话隔离用例单独复验通过，4.2s）。
- E2E 覆盖：20 图视觉链路、模型左对齐/思考折叠、A/B 会话视觉与思考隔离恢复、默认关闭零视觉副作用。
- `git diff --check` 通过，仅有既有 LF/CRLF 提示。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\session-scoped-controls.md`。
