# Agent 图片/文件工具调用后 400 错误修复

## 任务要求

### 用户原始 QUERY
> 阅读图像报错了，可以结合日志分析根因，并修复
> D:\A股高价值股票\.tools
> C:\Users\zhang\AppData\Roaming\deepseek-ide-agent-electron\agent-sessions\users\zhang\sessions

### 明确调整
- 无。

### 需求清单
- r1（must / content_quality）：结合截图、工具日志和会话日志定位 400 的真实触发链，区分模型协议错误、工具执行错误和历史恢复错误。
- r2（must / content_quality）：修复带 `tool_calls` 的 assistant 消息与对应 tool 结果不成对的问题，覆盖图片读取与普通文件读取。
- r3（must / content_quality）：保证多会话、FIFO、历史恢复/压缩后仍满足每条 `tool_call_id` 有且仅有一个对应 tool 消息。
- r4（must / delivery）：增加能复现原始失败的回归测试，运行受影响测试、类型检查和生产构建。

## 环境理解
- 截图错误：`400 An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'`。
- 截图时序：`view_image` 成功 → `read_file` 成功 → 下一次模型请求 400；工具本身已成功，错误更可能发生在请求消息构造或历史恢复。
- 用户日志目录：`D:\A股高价值股票\.tools`；会话目录：`C:\Users\zhang\AppData\Roaming\deepseek-ide-agent-electron\agent-sessions\users\zhang\sessions`。
- request_id：`9a89f2c4-479a-4647-9d17-8338fd6fb91e`。
- 当前生产代码包含多会话 worker、FIFO、历史恢复与上下文预算裁剪。

## 规划及进度

### 当前计划
- [x] 定位 request_id、原始请求消息和工具结果落盘状态。
- [x] 复现缺失 tool 消息的路径并确认根因。
- [x] 修复请求/持久化/恢复链路并增加回归测试。
- [x] 运行全量回归、类型检查和生产构建打包。

### 未解决项与下一步
根因修复、受影响回归、服务端全量回归、完整构建和生产打包均已完成，无剩余阻塞项。

## 关键证据及证据分析
- 原始失败请求：`journal/request-362.json`，第 18–21 条消息依次为 assistant(call_view + call_read) → tool(call_view) → user(image) → tool(call_read)。
- `AgentTurnEngine.ts` 原先在每个 view_image 工具结果后立即追加 user 图片消息；若同一 assistant 还有后续工具，图片消息便插入工具结果之间。
- DeepSeek 400 是消息协议顺序错误，不是图片转换失败；view_image 与 read_file 的工具结果均成功。
- 修复分三层：AgentTurnEngine 延迟图片 user 消息到本组工具结果之后；MessagePreparationService 修复旧历史；migrateReplayModelIdentity 仅对含该缺陷的恢复 payload 修复 messages。
- `AgentTurnEngine.test.ts` 41/41、`AgentTurnEngine.vision.test.ts` 4/4、`MessagePreparationService.test.ts` 27/27，共 72/72 通过。
- `pnpm --dir server run typecheck` 通过。
- 最终服务端全量回归：148 个测试文件通过、5 个跳过；1425 项测试通过、43 项跳过、0 失败，耗时 151.77s。
- Electron 完整构建成功；生产打包与 `verify:package` 23/23 通过。
- 首次与构建并行执行全量回归时 DocumentWorker 超时；单独复跑 8/8 通过，随后无并行构建的全量回归全部通过。

## 工具使用与问题反馈
- 修改文件：`AgentTurnEngine.ts`、`MessagePreparationService.ts`、`AgentService.ts`，以及对应测试。
- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`，入口 `DeepSeek IDE Agent.exe`；必须整体复制该目录运行。
- 未创建 Git 提交。

## 中间产物与文档
- 本文件记录根因、修复和验收证据。
