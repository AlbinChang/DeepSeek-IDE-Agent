# Agent 幻觉与欠拟合治理

## 任务要求

### 用户原始 QUERY
> 阅读图像，这是用户在生产环境使用Agent的真实幻觉案例，应该是核验拦截机制导致的模型欠拟合问题，全面分析代码，进行根因分析，进行深度治理优化，确保模型出现欠拟合问题能够部分回退重试，或者 优化提示词机制，避免模糊幻觉
> 先深度理解用户的问题，结合Agent内部循环和提示词机制，剖析原因，再做优化治理，保障Agent的健壮性

### 明确调整
无

### 需求清单
- r1（must/content_quality）：读取并理解生产环境幻觉案例截图，结合 Agent 内部循环与提示词机制分析根因，不预设“核验拦截导致欠拟合”为已证实事实。
- r2（must/content_quality）：全面检查相关代码，区分直接根因、放大因素与防护缺口。
- r3（must/content_quality）：实施深度治理，使局部欠拟合或模糊幻觉可部分回退重试，并通过提示词约束降低无依据补全。
- r4（must/content_quality）：保持现有正常流程兼容，补充针对性验证，保障 Agent 健壮性。
- r5（must/delivery）：在当前工程中原地修改相关代码，最终说明根因、改动和验证结果。

## 环境理解
- 输入截图对应已有案例记录：思考区域大量重复“执行凭证核实搜索”等短语，后续出现工作流运行步骤；这是重复退化症状，不足以证明训练层面的欠拟合。
- 工程：Electron + React + TypeScript pnpm monorepo；核心为 `AgentChatComponent` 外层循环、`AgentTurnEngine` 内层模型/工具循环、输出质量与完成声明护栏。
- 工作区已有大量未提交修改及一版截图治理实现，必须在其上最小增量修复，保留现有成果。

## 规划及进度

### 当前计划
- [x] 解析案例并定位 Agent 循环、核验拦截与提示词代码。
- [x] 建立失败链路并确认根因与影响范围。
- [x] 修复问题草稿回放、模型替换状态残留和外层循环无预算缺口。
- [x] 补充并运行针对性测试，检查回归。

### 未解决项与下一步
实现与定向验证已完成；生产侧可结合 `.llm_response/response-*.json` 的逐 attempt 记录继续区分模型单次退化与 UI 累积。

## 关键证据及证据分析
- 已有实现：尾部自然语言重复检测、一次直接重试+一次中性纠正、attempt_reset、无工具模式提示词隔离。
- 直接缺口 1：完成声明纠正将未通过的完整 assistantMsg 回放进 activeHistory，且旧正文未撤回，容易诱导机械复述。
- 直接缺口 2：模型替换判定使用跨 attempt 累积的 servedModels，瞬时错误会污染后续正常响应。
- 放大缺口：AgentChatComponent 外层 while(true) 对非终态 TODO 和评估修复没有总迭代预算。
- 根因边界：没有该次原始 payload、采样参数和逐 attempt 日志，不能把异常唯一归因为训练欠拟合或核验提示词。
- 本轮新增：完成声明失败时发出 attempt_reset，仅把结构化问题注入纠正轮，不回放完整 assistant 草稿；模型替换按 attemptServedModels 判定；外层循环默认最多 16 次并明确未核验完成；TODO 空答复兜底不再声称所有任务已执行。
- 验证：5 个定向测试文件共 66 项通过，覆盖截图式重复、零工具执行、历史无污染、UI 撤销、重试耗尽、模型替换恢复、完成声明纠正和外层预算契约；服务端 tsc --noEmit 通过，相关 git diff --check 通过。

## 工具使用与问题反馈
无。

## 中间产物与文档
- 工作文档：`D:\web-ide-agent\.dumate\agent-hallucination-governance.md`。
- 修改：`server/src/services/AgentTurnEngine.ts`、`AgentChatComponent.ts`、`server/src/config/index.ts` 及对应测试。
- 新增测试：`server/src/services/AgentChatComponent.loop.test.ts`。
- 未创建 Git 提交；工作区其他既有修改均保留。
