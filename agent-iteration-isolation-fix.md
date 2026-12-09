# 评估迭代与会话隔离修复

## 任务要求

### 用户原始 QUERY
> 阅读图像，出现了bug，评估Agent要求主Agent继续迭代，但是主Agent没有继续迭代，深度分析代码，找到根因，
> 同时确认 主Agent跟评估Agent 对于同一个会话sessionid应该在同一个进程里执行任务
> powershell工具 也应该是 一个sessionid 对应 一个 worker进程
> .command目录应该按sessionid相互隔离
> .evaluate目录应该按sessionid相互隔离
>
> C:\Users\zhang\AppData\Roaming\deepseek-ide-agent-electron\agent-sessions\users\zhang\sessions
> 这是用户真实使用Agent后的session会话目录，可以进行日志采集验证问题
>
> D:\web-ide-agent 这是工作区
>
> <!-- 最近一次评估Agent评估报告 · 生成时间 [09:19:44.310] · 系统内部上下文补充文件 -->
> <!-- 报告状态：不完整/评估失败 -->
> <!-- 该文件仅保留最近一次评估结果，只有用户显式「清空历史会话」时才会被清除；Agent 工具禁止改写或删除。 -->
>
> ## 评估执行异常
>
> 评估Agent在运行过程中出现异常：400 The `reasoning_content` in the thinking mode must be passed back to the API. (request_id: 5e0a8e25-fd86-4157-9efe-053ee4fb25c9)
>
> 系统已停止本轮修复循环；请重试评估，不要依据本报告臆造「可直接修复清单」。
>
> 问题个数：1
> P0+P1问题个数：1
> 执行结论：评估失败
>
> 这是一次异常，
>
> 全面分析代码、日志，找到相关bug的根因，进行修复，确保多会话管理的可靠性，必须进行端到端测试验证，不会出现功能性能问题，达到可交付的状态

### 明确调整
- 2026-12-07 13:38 用户要求：空推理不再写空串，续写及崩溃恢复路径中的 `reasoning_content` 显式回填 `"continue"`。

### 需求清单
- f1（must / content_quality）：采集真实会话日志与代码证据，定位“评估 Agent 要求继续迭代但主 Agent 未继续”根因。
- f2（must / content_quality）：定位并修复评估 Agent thinking 模式 `reasoning_content` 未回传导致 API 400、评估失败的问题。
- f3（must / content_quality）：确认并确保同一 sessionId 的主 Agent 与评估 Agent 在同一 worker 进程内执行。
- f4（must / content_quality）：确认并确保 PowerShell 工具按 sessionId 一对一 worker 进程。
- f5（must / content_quality）：确保 `.command` 目录按 sessionId 隔离。
- f6（must / content_quality）：确保 `.evaluate` 目录按 sessionId 隔离。
- f7（must / delivery）：补充相关单元/集成/E2E 测试，验证多会话可靠性、默认模式无回归和功能性能，达到可交付状态。
- f8（must / content_quality）：续写与崩溃恢复路径中，缺字段或空串的 assistant `reasoning_content` 统一回填非空字符串 `"continue"`。

## 环境理解
- 工程与修复目标：`D:\web-ide-agent`。
- 真实会话数据：`C:\Users\zhang\AppData\Roaming\deepseek-ide-agent-electron\agent-sessions\users\zhang\sessions`。
- 用户截图显示评估报告 `问题个数 10 / P0+P1 2 / 执行结论 需要主Agent继续迭代`，但主 Agent 停止。
- 评估异常报告：400 `The reasoning_content in the thinking mode must be passed back to the API.`，系统停止修复循环。

## 规划及进度

### 当前计划
- [x] 采集真实会话日志与事件，重建 09:19:44 前的主/评估 Agent 请求链路。
- [x] 扫描评估调度、主 Agent 迭代决策、thinking/assistant 历史回传、PowerShell 会话与 .command/.evaluate 路径实现。
- [x] 形成根因清单并修复。
- [x] 补充测试并运行全量/E2E 回归。
- [x] 更新证据并交付。
- [x] 将空推理回填从 `""` 调整为 `"continue"`，覆盖字段缺失、空串及新追加 assistant，并复验受影响测试。

### 未解决项与下一步
本轮验收已收口。真实日志根因（Markdown 标题字段误判 + 空 reasoning_content 续写 400）、同进程契约、PowerShell 按 sessionId、.command/.evaluate 隔离均已修复并实测。剩余边界见工具使用与问题反馈：E2E 使用受控模型端，未调用真实 DeepSeek 外网 API；未重做 24 小时长程压测；未创建 Git 提交。

## 关键证据及证据分析

### 真实日志根因链
- 会话 `ea8cd195-7f07-4402-bd31-9065b1783cb5` 的 `journal/request-582.json → response-583.json`：评估正常产出完整报告，包含 `## 问题个数：10`、`## P0+P1问题个数：2`、`执行结论：需要主Agent继续迭代`。
- `EvaluationAgentService.inspectReport` 未剥离 Markdown `#` 标题，误判缺少“问题个数”字段并触发不必要续写。
- `journal/request-583.json`：续写请求的倒数第二条 assistant 只有 role/content；`response-584.json` 返回 400 `reasoning_content ... must be passed back`。
- `buildContinuationHistory` 在空推理时省略字段，导致 thinking 请求失败；随后 decision=evaluation_failed，主循环按设计停止，未进入继续修复。

### 进程与目录现状
- 主 Agent 与评估 Agent：同一 sessionId 共享同一 agent worker 进程内的同一个 `AgentService` 单例；评估是进程内方法调用，不 fork/spawn 新进程；新增源码契约测试锁定该行为。
- PowerShell：`PowerShellSessionManager.keyOf` 改为 `AGENT_SESSION_ID` 优先、userId 兜底；A/B/A 会话实测确认不同 session 使用不同 PowerShell host（PID 不同），同 session 复用同一 host。
- `.evaluate`：评估报告落在 `<sessionDir>/evaluation/.evaluate/evl_result.md`；双会话落盘测试确认互不污染，工作区根目录不产生 `.evaluate`。
- `.command`：命令输出持久化与读取别名均重定向到 `<sessionDir>/command/.command/`；`FileTools` 的 `.command/...` 读取按会话映射；会话清理列表纳入 `command`（连同 `images`）。

### 已完成修复
- `EvaluationAgentService`：标题/列表/引用等前缀归一化，标题式完整报告可正确解析；不完整报告仍保留续写与失败语义。
- 续写 assistant 始终携带非空 `reasoning_content`，空推理或旧恢复历史缺字段/空串统一补 `"continue"`；旧历史对象不被原地修改。
- `AgentChatComponent` 恢复路径 assistant 同样补 `reasoning_content: "continue"`。
- `PowerShellSessionManager.keyOf`：`AGENT_SESSION_ID` 优先、userId 兜底、default 兜底；不同 sessionId 得到不同 PowerShell host，同 sessionId 复用。
- `SystemTools.persistCommandOutput`：写入 `resolveAgentStateRoot(workspaceRoot, 'command')/.command/output.txt`，即会话专属目录。
- `FileTools`：新增 `resolveAgentReadPath`，把 `.command/...` 读取映射到 `<sessionDir>/command/` 根（非会话环境回落工作区，保持既有行为）。
- `SessionStore.clearSessionData`：清理列表增加 `command` 与 `images`，淘汰/清空时同步删除会话专属命令输出。
- 测试：EvaluationAgentService 31 项、AgentChatComponent.loop 最终 4 项（含同进程/继续迭代契约）、MessagePreparationService 26 项、PowerShellSessionManager（A/B/A PID 隔离）、AgentSessionState（.command 双会话读写隔离 + .evaluate 双会话落盘隔离）均通过；server typecheck 通过。

## 工具使用与问题反馈

### 最终验收证据
- 服务端全量回归：131 个测试文件，1319 项通过、43 项跳过、0 失败（新增契约前）。
- 最终新增同进程/继续迭代契约测试：`AgentChatComponent.loop.test.ts` 4/4 通过；空推理 `"continue"` 回填覆盖 35 个受影响测试，server typecheck 通过；完整生产构建已重新执行。
- 真实 Electron E2E：`agent-sessions-app.spec.ts` 8 项 + `agent-vision-app.spec.ts` 2 项，共 10 expected / 0 unexpected / 0 flaky，总耗时 180.45s；覆盖两会话隔离、10 并发、跨工作区、重载重放、100 上限淘汰、回收续接、长流、活跃淘汰及视觉默认关闭。
- 完整生产构建：`pnpm run electron:build` 通过，修复已编译进 `electron/dist/workers/agentWorker.cjs`。
- 默认模式无回归：评估解析与续写修复只影响不完整报告路径；`.command` 读取别名在非会话环境回落工作区，既有行为由全量回归覆盖。

### 交付边界
- E2E 使用受控 fake worker/模型端验证链路，未调用真实 DeepSeek 外网 API；`reasoning_content` 400 修复由捕获真实续写 payload 的单测验证。
- 本轮未重做 24 小时长程压测；未调用真实评估 LLM 复跑用户原会话；未创建 Git 提交。

## 中间产物与文档
- 本文件是唯一交付报告：`D:\web-ide-agent\agent-iteration-isolation-fix.md`。
