# 524 / 网关超时导致会话中断：根因定位与修复（2026-12-11 23:19）

## 任务要求

### 用户原始 QUERY

> 阅读图像，出现了502bug，结合日志C:\Users\zhang\AppData\Roaming\deepseek-ide-agent-electron\agent-sessions\users\zhang\sessions 找到根因，修复bug，并设计测试案例验证

附件 `image(19).png`：会话流末尾出现红色错误条 `524 status code (no body)`；当时 Agent 刚做完一份「A股高潜力股票」工作流报告的判定，模型 `DeepSeek/deepseek-flash`，思考强度 High，视觉理解开。

### 明确调整

无。

### 需求清单

- r1（must）：以日志为准定位 `524 status code (no body)` 的产生环节（哪一层发起、耗时多少、是否为流式中断/重试）。
- r2（must）：找到根因并修复；若属上游网关超时，则修复「本地侧不可控但可缓解/可诊断」的部分（如长请求、心跳、重试、错误展示与恢复）。
- r3（must）：设计并跑通测试案例验证修复；不放宽断言。
- r4（must）：沿既有基线（server 175 文件 / 1672 通过；client 38 文件 / 235 通过），不回归；不创建 Git 提交。
- r5（must）：如实说明「根因在上游」与「本地已做缓解」的边界，不宣称已彻底消除上游超时。

## 环境理解

- 应用数据目录：`C:\Users\zhang\AppData\Roaming\deepseek-ide-agent-electron\agent-sessions\users\zhang\sessions`。
- 截图里 524 出现在 assistant 消息流末尾，说明是**流式请求**中途断开（已渲染部分内容后失败）。
- `524` 是 Cloudflare 语义「A timeout occurred」（源站未在 100s 内返回响应头），但也可能由其他网关按同样状态码返回。
- 待取证：日志里的请求耗时、是否有重试、是否有心跳/keepalive、是否长上下文。

## 规划及进度

### 当前计划

- [x] T1 取证：从 session 日志定位 524 的请求上下文（耗时、模型、重试、流状态）。
- [x] T2 定位根因：上游网关 120s 超时 + 本地把 524 归为不可重试。
- [x] T3 修复：524 纳入 service_busy 重试链 + stage/错误文案可读化。
- [x] T4 测试：新增 524 专项用例并跑通；全量回归（1 个既有 flaky 与本轮无交集）。

### 未解决项与下一步

- **上游不可控**：524 本身是网关对「120s 内未回响应头」的判定，本地无法根除；已做「自动重试 + 过载后压缩上下文 + 可读文案」，若同一输入反复 524，仍需缩小单轮输入。
- **既有 flaky**（非本轮引入）：`workflow/InProcessWorkflowEngine.test.ts:577` 的 approval-resume 用例在同文件重复跑/全量并发下会 `waitFor` 超时；单跑时 1 次全过、1 次失败，workflow 引擎不引用 `ApiRetryUtils`，与本轮改动无交集。未调断言（避免掩盖）。
- **P2 未改**：恢复模式的输入体量上限（本次请求 `request-2490.json` 163K 字符、`pinnedUserMessage` 10.7K），进一步降载可作为后续优化。

## 关键证据及证据分析

### T1 取证结果（日志为准）
会话 `ea8cd195-7f07-4402-bd31-9065b1783cb5` / stream `c84c43a3-…`：
- 事件流末尾：`stage`（ts `1797001995022`，“评估完成：需要继续迭代…”）→ `error`（ts `1797002115120`，`524 status code (no body)`）→ `done`。
- **间隔 = 120,098 ms，正好 120 秒**。
- `journal/request-2490.json`：`status="pending"`、model `deepseek-flash`、`recoveryContext.pinnedUserMessage` 10,717 字符（内嵌整份评估报告）；同目录 `request-2489.json` 共 608,403 字符，均停在 `pending`。
- 本地 LLM 超时是 `AIProviderFactory.ts:104` `timeout: 600_000`（10 分钟），**本地不存在 120s 超时** → 120 秒来自上游网关。

### T2 根因（两层）
1. **上游**：请求发出后网关 120s 内未返回任何响应头，按 524（Cloudflare 语义 A timeout occurred）返回。触发面是“大上下文 + 需长思考的迭代修复轮”。
2. **本地放大因素（可修）**：`utils/ApiRetryUtils.ts:16` 的 `SERVICE_BUSY_HTTP_STATUS = [408,409,425,429,500,502,503,504]` **不含 524**，所以 `:90` 判为 `non_retryable` → 一次不重试，直接把 `524 status code (no body)` 推到前端；前端原样渲染，无重试入口、无可读解释。

### T3 实施（已落地）
1. `utils/ApiRetryUtils.ts`：`SERVICE_BUSY_HTTP_STATUS` 加 `524`，使网关超时走既有 service_busy 重试链（退避 2s 起、默认 100 次、有墙钟预算）；累计过载超阈值时**自动压缩上下文**后再试。
2. 同文件新增导出 `describeHttpStatusHint(status)`：为 524/504/502/503/429 给可操作的中文解释。
3. `services/AgentTurnEngine.ts:1619`：524 的 stage 文案用「网关超时」而非「服务过载」。
4. `services/AgentChatComponent.ts:881`：error 事件不再直抛裸状态码，命中状态码时追加解释（仍保留原文，便于排查）。

### T4 验证
- `utils/ApiRetryUtils.test.ts`：**22 例全过**（新增 524 分类×2、524 重试后成功、耗尽后原样抛出、hint 两例；`SERVICE_BUSY_HTTP_STATUS` 断言同步为含 524）。
- `server tsc --noEmit`：0 错。
- server 全量：**174 文件/1677 通过/47 跳过 + 1 failed**，失败项为 `InProcessWorkflowEngine` 既有 flaky（与本轮无交集，见未解决项）。

## 工具使用与问题反馈

（暂无。）

## 中间产物与文档

- 修改：`server/src/utils/ApiRetryUtils.ts`（524 入 service_busy、新增 `describeHttpStatusHint`）。
- 修改：`server/src/services/AgentTurnEngine.ts`（524 的 stage 文案用「网关超时」）。
- 修改：`server/src/services/AgentChatComponent.ts`（error 事件追加上下文解释）。
- 测试：`server/src/utils/ApiRetryUtils.test.ts`（+5 用例，22 例全过）。
- 取证日志：`...\sessions\ea8cd195-…\{events,journal}\`（未修改）。
- 未创建 Git 提交；生产包需重新打包才生效。