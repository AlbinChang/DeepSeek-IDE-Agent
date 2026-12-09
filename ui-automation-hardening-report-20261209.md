# 企业级复杂 UI 自动化能力评估与加固报告

日期：2026-12-09
对象：JSP / DWR / frameset / 多 Tab / 多弹窗类企业页面
范围：Playwright MCP、Workflow、Agent Desktop 及其浏览器运行时、协议、Worker 与提示词

## 1. 结论

**当前工具体系已具备执行 JSP/DWR 复杂页面自动化的基础能力，但属于“有条件可用”，不是完整的测试管理平台。**

- 执行层：导航、快照、点击、填表、嵌套 frame 操作、弹窗处理、慢 AJAX 等待、截图已具备。
- 编排层：Workflow 的 `call: tool` 可以串联浏览器/桌面步骤，但循环恢复、证据归档、工具白名单仍有缺口。
- 补充层：Agent Desktop 适合旧 Windows 控件、系统文件选择器和原生对话框，但不能替代 Playwright 的 DOM/frame 能力。
- 测试治理层：缺少内置的用例管理、断言库、批量报告和失败重跑策略；企业级回归应通过 Workflow + 外部 CI/报告体系补齐，而不是只依赖 Agent 对话。

## 2. 能力矩阵

| 场景 | Playwright | Workflow | Agent Desktop | 结论 |
|---|---|---|---|---|
| JSP 服务端渲染、慢资源 | 可用；导航等待有独立预算 | 可编排 | 不需要 | 可用 |
| frameset、多层 iframe | 可用；快照能覆盖 frame 内 ref | 可透传工具 | 不适合 DOM 内部 | 有条件可用 |
| 跨域 iframe 数据抽取 | 需遍历 `page.frames()`，主 frame evaluate 不够 | 需 Agent/脚本显式处理 | 不适合 | 有边界 |
| 多 Tab / window.open | 可用，但不会自动切到新 tab | 可拆分步骤 | 可辅助原生窗口 | 需提示词约束 |
| alert/confirm/prompt | 必须显式 `browser_handle_dialog` | 可编排 | JS 对话框通常看不到 | 已补指引 |
| DWR/慢 XHR | 可按业务标志等待，不能依赖固定 sleep | 可加超时/重试 | 不适合 | 可用 |
| 下载/文件选择器 | 下载可落盘；系统文件框需桌面 | 可编排 | 强项 | 组合使用 |
| 旧 Win32/WinForms/WPF 控件 | 不适合 | 可透传 | 强项 | 用 Desktop |
| 会话型登录态 | profile 持久化；超时重启会丢内存态 cookie | 需恢复步骤 | 不涉及 | 有风险 |

## 3. 本轮已修复并验证

| 问题 | 修复 | 影响 |
|---|---|---|
| 工具返回 `{status:"error"}` 被 Workflow 当成功 | `executeTool` 统一用 `toolOkFromStatus` 判失败；提供 `allowErrorResult` 逃生门 | 点击未命中、元素找不到不再“假成功” |
| 后续步骤拿到脱敏/截断后的输出 | 表达式上下文使用原始内存输出，持久化仍脱敏 | JSESSIONID、快照等跨步骤数据不再被 `******` 破坏 |
| 子工作流改写 traceId 导致 `call:tool` 鉴权失败 | 子工作流保持根 `wf-<runId>`，子流程身份由 stepPath 表达 | 含浏览器步骤的子工作流可正常执行 |
| 取消/超时后浏览器动作仍在执行 | Adapter → WorkerClient → `mcp.cancel` → MCP SDK AbortSignal 全链路 | 用户停止后不再产生“僵尸点击/提交” |
| 慢 evaluate/上传/PDF/新 Tab 被 30s 误杀 | 这些工具使用导航级预算；带 URL 的 `browser_tabs new` 同样放宽 | 慢 JSP 与大文件操作不再触发整浏览器重置 |
| 并发 connect 产生两个 Chrome/CLI | Worker 内复用 in-flight connect Promise；连接失败回收 transport 进程 | 避免孤儿进程与 profile 锁竞争 |
| 协议缺失/0/NaN timeout 导致 0ms 超时 | 协议守卫要求有限正数；connect config 校验 command/args/cwd/env | 坏消息不再误杀浏览器 |
| 连接失败熔断永远不生效 | 失败计数放在独立 Map，连续 3 次后 60s 冷却；成功清零 | 坏安装不再每回合白等 60s |
| Desktop 协议版本不匹配不杀 worker | 版本/会话不匹配立即 kill | 避免永久卡死和进程泄漏 |
| Desktop 同一 session 不同路径写法产生多连接 | sessionDir 统一 `path.resolve` | 降低重复 worker 与清理遗漏 |
| MCP 错误返回纯字符串，Workflow 无法识别 | Playwright/Desktop 返回结构化 `{status:"error"}` | 失败可被 Workflow/重试策略识别 |
| 旧页面操作缺少明确策略 | 提示词补充 frameset、多 tab、dialog、下载、重启后重登、桌面文件选择器、多窗口消歧 | 降低 Agent 误操作 |

## 4. 复杂页面验证

新增真实浏览器夹具：

- `server/src/services/legacy-ui-fixtures/frameset.html`
- `top.html` / `main.html` / `detail.html` / `popup.html`
- `server/src/services/LegacyUiFixture.integration.test.ts`

覆盖并通过：

1. frameset 顶层 frame 定位。
2. main frame 内嵌 detail iframe 的嵌套操作。
3. 650ms DWR 风格 XHR：等待业务结果 `DWR:42`，不是固定 sleep。
4. `window.open` 新窗口：捕获 popup 并读取内容。
5. `confirm` 对话框：注册 dialog 处理器并接受，验证业务状态变为 `confirmed`。

本机 Chromium 145.0.7632.6 真实启动，测试为 1/1 通过，不是 skip。

## 5. 回归与生产验证

- Server 类型检查：`tsc --noEmit` 通过。
- Playwright/Workflow/Desktop 相关 8 个测试文件：117/117 通过。
- Server 全量：158 个测试文件、1489 项通过、43 项跳过，0 失败。
- Playwright Worker 构建：577.3 KB；Desktop Worker 构建：576.3 KB。
- `pnpm electron:pack` 成功。
- 生产包探针：23/23 通过，包含 Playwright MCP 模块、浏览器 Chrome + WebGL、全部 Worker、原生模块。
- 生产 Worker bundle 中已确认包含 `resetTimeoutOnProgress` 与 `mcp.cancel` 逻辑。
- 未创建 Git 提交，保留现有未提交改动。

## 6. 仍未解决的企业级边界

| 边界 | 影响 | 建议 |
|---|---|---|
| 未接入真实 JSP/DWR 业务系统 | 夹具不能覆盖真实登录、权限、业务校验、老浏览器兼容 | 上线前选 2–3 条核心链路做真实环境冒烟 |
| 跨域 frame 抽取仍需 `page.frames()` | 主 frame 的 `browser_evaluate` 看不到跨域 frame | 为 Agent 封装 legacy frame 辅助函数/技能 |
| popup 后不自动切 tab | Agent 可能继续操作旧 tab | 已在提示词要求 `browser_tabs list/select`，可进一步封装 |
| dialog 必须显式处理 | 未处理时其他工具会阻塞 | 已在提示词强调；可加自动检测与一次性提示 |
| 浏览器超时重启会丢内存态会话 | JSESSIONID 等非持久 cookie 可能丢失 | 关键流程加重新登录/会话恢复步骤；避免对慢操作使用过短预算 |
| Workflow 循环检查点只在顶层 | for 循环崩溃恢复可能重复提交已成功行 | 对批量提交使用幂等键/外部去重；后续补 iter checkpoint |
| 无截图/trace 与 run 的 artifact 关联 | 失败后回放与审计不足 | 后续新增 artifact 消息，按 stepPath 归档 |
| `with.tools` 白名单未接线 | 工作流工具步骤权限面仍偏大 | 后续接 `allowedToolNames` 并补 lint |
| Desktop utilityProcess 只在主进程装配 | Agent worker 实际走 child_process 兜底，进程模型与文档不完全一致 | 统一注入或改为 IPC 代理；上线前确认实际路径 |
| 原生文件选择器/系统对话框无自动化验收 | 桌面强项仍依赖人工确认 | 增加记事本另存为、双窗口消歧等桌面用例 |
| MCP 依赖版本漂移 | `@playwright/mcp` 与 Playwright core 可能不匹配 | 锁定精确版本；保留 `verify-package` 的 MCP 探针 |

## 7. 建议的生产用法

1. 每条业务流程使用固定 Workflow，不要只靠一次性对话。
2. 步骤顺序固定为：导航 → 快照/定位 → 操作 → 快照/业务断言 → 证据留存。
3. frameset 先定位 frame，再操作；不要在主文档等 frame 内文字。
4. 新窗口点击后先 `browser_tabs list`，再 `select`；不要沿用旧 tab 的 ref。
5. 对话框统一交给 `browser_handle_dialog`；桌面原生文件框再切 Agent Desktop。
6. 慢 DWR/AJAX 用业务标志等待，不写死 3s/5s sleep。
7. 浏览器超时重启后把“重新登录/重新导航”作为显式恢复步骤。
8. 批量提交必须可幂等；不要在失败后盲目整段重跑。
9. 生产回归至少保留截图/下载文件/Workflow step output 三类证据。
10. 发布前在真实测试环境跑核心链路，不以夹具通过代替业务验收。

## 8. 文件变更（本次 UI 自动化加固）

- 修改 `server/src/workflow/WorkflowStepExecutor.ts`
- 修改 `server/src/workflow/WorkflowRunner.ts`
- 修改 `server/src/services/BrowserMcpAdapter.ts`
- 修改 `server/src/services/PlaywrightWorkerClient.ts`
- 修改 `server/src/services/DesktopMcpAdapter.ts`
- 修改 `server/src/services/DesktopWorkerClient.ts`
- 修改 `server/src/services/playwrightWorkerProtocol.ts`
- 修改 `server/src/services/desktopWorkerProtocol.ts`
- 修改 `electron/src/workers/playwrightMcpWorker.ts`
- 修改 `electron/src/workers/agentDesktopMcpWorker.ts`
- 新增 `server/src/services/LegacyUiFixture.integration.test.ts`
- 新增 `server/src/services/legacy-ui-fixtures/`（5 个 HTML 夹具）

## 9. 最终判断

**可以进入生产试运行，但应限定为核心链路、可观测、可回退的灰度范围。**

不建议直接宣称“企业级复杂 UI 自动化已完全就绪”。当前版本解决了会导致假成功、僵尸操作、误杀浏览器和跨步骤数据损坏的关键问题；真实业务系统、跨域 frame、弹窗自动化、Workflow 证据链和桌面原生控件仍需在目标环境做验收。
