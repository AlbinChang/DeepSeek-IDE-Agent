# UI 自动化工具链强化（JSP/DWR 复杂企业页面）

## 任务要求

### 用户原始 QUERY
> 用户将会再生产环境用Agent做UI自动化测试，被测的前端框架是  jsp、dwr等非常老的框架，页面结构非常复杂，包括多层级嵌套，多tab页，各种弹窗，全面分析现有的工具体系，是否足以支持 企业级复杂UI自动化测试，尽可能的深入分析，进行优化，确保用户使用Agent做UI自动化测试的成功率，包括但不限于workflow、playwright、agentdesktop等工具的深入分析优化

### 明确调整
无

### 需求清单
- r1（must/content）：全面分析现有 UI 自动化工具体系，覆盖 Playwright、Workflow、Agent Desktop 及相关浏览器运行时/协议/工具注册链路。
- r2（must/content）：针对 JSP、DWR 等旧框架，覆盖多层嵌套、多 Tab 页、弹窗、旧式异步刷新、会话与状态等复杂场景。
- r3（must/content）：依据分析结论实施优化，不停留在报告；优化须可测试、可回归。
- r4（must/content）：提升 Agent 执行企业级复杂 UI 自动化测试的成功率，包括稳定性、可观测性和错误恢复。
- r5（must/content）：构建复杂页面夹具并补充测试，验证关键场景。
- r6（must/delivery）：完成类型检查、相关测试和生产打包验证。
- r7（must/delivery）：不创建 Git 提交，保留用户现有未提交改动。

## 环境理解
- 工程：`D:\web-ide-agent`，Electron 33 + React 19 + TypeScript + pnpm workspace。
- 相关依赖：Playwright 1.58.2、`@playwright/mcp` 0.0.75。
- 已定位关键文件：Electron 主进程 `playwright-runtime.ts`、`utility-process-playwright-spawner.ts`、`playwrightMcpWorker.ts`、`desktop-runtime.ts`、`utility-process-desktop-spawner.ts`；Server 协议 `playwrightWorkerProtocol.ts`、`desktopWorkerProtocol.ts`；Workflow 位于 `server/src/workflow` 与 Electron `workflow-runtime.ts`、`workflowWorker.ts`。
- 生产包要求沿用 `pnpm electron:pack`；不创建 Git 提交。

## 规划及进度

### 当前计划
- [x] 盘点浏览器/Playwright、Workflow、Agent Desktop 工具链与调用边界。
- [x] 识别 JSP/DWR 复杂 UI 的具体失败模式，形成优化清单。
- [x] 实施浏览器、Workflow、Agent Desktop 修复。
- [x] 构建复杂页面夹具并执行单元/集成/端到端测试。
- [x] 完成全量相关测试、生产打包与交付文档。

### 未解决项与下一步
- 核心交付已完成：Server 全量 158 文件/1489 测试通过、43 跳过；生产打包 23/23 探针通过。
- 残余边界：未用真实 JSP/DWR 业务系统做端到端回归；跨域 frame 数据抽取、弹窗后手动切 tab、原生桌面文件选择器仍需 Agent 按提示词处理；Workflow 循环检查点/截图 trace 关联、工具白名单、fork 浏览器并发隔离未在本轮补齐；Agent Desktop 的 utilityProcess 装配仍只在主进程调用，Agent worker 实际走 child_process 兜底。

## 关键证据及证据分析

- Playwright/Workflow/Desktop 相关 8 个测试文件：117/117 通过（2026-12-09 13:09）。
- 新增真实浏览器夹具：`server/src/services/legacy-ui-fixtures/`，覆盖 frameset + 嵌套 iframe + 650ms DWR XHR + window.open popup + confirm；`LegacyUiFixture.integration.test.ts` 1/1 通过（2.2s）。
- Server `tsc --noEmit` 通过；Playwright 与 Desktop worker bundle 均构建成功（577.3kb / 576.3kb）。
- 关键行为修复：Workflow 将工具 `{status:"error"}` 判为步骤失败；工具输出表达式使用原始内存值，持久化仍脱敏；子工作流保留根 traceId；Playwright/Desktop 的 AbortSignal 会下发 `mcp.cancel`；Worker 的 SDK callTool 传入 timeout/signal；并发 connect 复用 Promise；协议拒绝缺失/0/NaN timeout；适配器加入连接失败冷却；桌面 sessionDir 统一 path.resolve。

## 工具使用与问题反馈
- 首次 `task_context update` 缺少 content 参数被工具拒绝，未影响代码。
- Playwright 真实 Chromium 本机可用（145.0.7632.6），夹具测试不是跳过状态。
- 全量验证：Server 158 个测试文件、1489 项通过、43 跳过；`pnpm electron:pack` 成功，23/23 探针通过；生产 worker bundle 包含 timeout/signal 与 mcp.cancel 逻辑。
- 仍不能宣称零隐藏 bug：上述残余边界尚未被真实企业系统覆盖。

## 中间产物与文档
- 本工作文档：`D:\web-ide-agent\ui-automation-hardening-20261209.md`。
- 最终评估报告：`D:\web-ide-agent\ui-automation-hardening-report-20261209.md`，含能力矩阵、已修复项、复杂夹具、全量验证、残余边界和生产用法。
- 复杂页面夹具：`D:\web-ide-agent\server\src\services\legacy-ui-fixtures\`。
- 夹具测试：`D:\web-ide-agent\server\src\services\LegacyUiFixture.integration.test.ts`。