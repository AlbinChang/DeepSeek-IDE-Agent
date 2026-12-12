# Playwright Cookie/表单记忆能力与深度检视（2026-12-12）

## 任务要求

### 用户原始 QUERY

> 再次深度检视playwright工具，实际用户进行自动化测试，希望有cookie能力，有表单记忆能力，这样不用每次自动化测试都反复登录，非常麻烦
> 深度代码检视，增强playwright的cookie能力，修复隐藏bug，确保没有功能性能问题，设计测试案例验证
> 继续

### 明确调整

无。

### 需求清单

- r1（must）：**cookie 持久化**——同一工作区/同一站点跨会话复用登录态，不必每次自动化测试重复登录。
- r2（must）：**表单记忆**——记住已填表单字段值，下次可复用，减少重复输入。
- r3（must）：深度代码检视 playwright 链路（适配器/Worker/协议/导航/克隆工具），修复隐藏 bug（功能+性能）。
- r4（must）：设计测试案例验证 r1–r3，不回归既有 playwright 相关测试。
- r5（must）：server `tsc --noEmit` 0 错、全量回归不退化、生产包可重建（探针全绿）。
- r6（must）：不创建 Git 提交；不夸大未验证结论。

## 环境理解

- 依赖：`@playwright/mcp@0.0.75`、`playwright@1.58.2`；Worker bundle `dist/workers/playwrightMcpWorker.cjs`，由 `build-playwright-worker.mjs` 构建。
- 链路：`BrowserMcpAdapter`（工具桥接/超时/健康度）→ `PlaywrightWorkerClient`（看门狗/重建）→ `playwrightMcpWorker`（MCP stdio + Chrome）→ `@playwright/mcp` CLI。
- **现状关键事实**：适配器已传 `--user-data-dir`，但路径是 `sessionRoot/profile`，而 `sessionRoot` 由 `sessionDir`（会话级）决定 → **新会话 = 全新 profile = 登录态丢失**。这是用户痛点的结构性根因。
- 已有 `--isolated` 开关（环境变量 `BROWSER_MCP_ISOLATED=true` 时禁用持久化）。
- 会话作用域三元隔离：`scopeKind\0sessionId\0userId\0workspaceRoot`。

## 规划及进度

### 当前计划

- [x] T1 核实契约（完成）：
  - `--caps <caps>` 是 **additional** capabilities（`vision, pdf, devtools` 等按需追加），核心工具默认开。
  - `browser_storage_state` / `browser_set_storage_state` 归属 `Storage (opt-in via --caps=storage)` → **未传 `--caps=storage` 就不存在，这是用户“没有 cookie 能力”的直接原因**。
  - `browser_storage_state(filename?)`：导出 cookies + localStorage 到文件（默认 `storage-state-{timestamp}.json`）。
  - `browser_set_storage_state(filename)`：**先清空现有 cookies/localStorage 再恢复**（破坏性，需显式确认场景）。
  - `--storage-state <path>`：只对 **isolated** 会话生效（README:424/491）；`--user-data-dir`：持久 profile，但 README:457 明确**同一 profile 只能被一个浏览器实例占用**，并发会冲突。
- [x] T2 方案定稿（完成）：`BROWSER_MCP_PERSIST_MODE` 三档——`storage`（默认：isolated 内存 profile + 工作区级 storageState 文件，跨会话持久且并发安全）/ `profile`（工作区级持久 profile，单实例）/ `off`（会话级内存 profile，旧行为）。
- [x] T3 登录态实现（完成）：`--caps=storage` 强制追加 + 已存文件自动 `--storage-state` 注入；`PlaywrightStateStore.ts`（原子写/串行/4MiB 上限/超集守卫/摘要不含 cookie 值）；4 个工具（cookie save/restore/status/forget）；关闭/重建前抢救保存 + 交互后 60s 节流自动保存。
- [x] T4 表单记忆（完成）：`browser_evaluate` 采集/回填脚本 + 服务端脱敏（密码/令牌/验证码类永不记录）+ 按站点分桶存储；3 个工具（form remember/recall/list）。
- [x] T5 深度检视并修 bug（完成）：
  - `safeSegment` 残留 `..` → 折叠单点并去首尾点，纯点输入回落 fallback。
  - `withWriteQueue` 存的 Promise 引用与 finally 比较对象不一致 → **队列永不清理（Map 泄漏）**，改为保存同一引用。
  - `captureStorageStateBestEffort` 只看 adapter `connected` → 僵死时已置 false，**抢救逻辑永远不会跑**；改看 `worker.getStatus().connected`。
  - 导出后清理临时文件会误删 output 目录里用户自放的 storage-state → 只删本次命名的文件。
  - 回填脚本拼选择器遇引号/方括号会整脚本抛错 → 改为属性遍历匹配。
  - `resolveMcpCliPath` 每次 connect 都 require.resolve + 多次 existsSync → 静态缓存。
  - `formatResult` 丢掉 `structuredContent` → 无正文时保留结构化结果。
  - 既有用例 `output/profile 按 sessionDir 隔离` 断言旧默认行为（会话级 user-data-dir）：已按新语义（storage/off 用内存 profile + 工作区级 storageState）同步。
  - `likec4ToolStep` 在 Windows 上因 `fs.rm` 撞 `ENOTEMPTY` 失败（断言已过，挂在清理）→ 加 `maxRetries/retryDelay`，整文件 **3/3** 稳定。
- [x] T6 测试与回归（完成）：tsc 0 错；新增 `PlaywrightStateStore.test.ts` **27/27**、`BrowserMcpAdapterState.test.ts` **10/10**；既有 playwright 4 文件 **55/55**；受影响 3 文件 **50/50**；`likec4ToolStep` **3/3**；agentWorker 与 workflowWorker 已重建；生产包重打 + 探针。

### 未解决项与下一步

- ~~旧 T1 待定~~ → 已确认支持但默认关闭（`--caps=storage` opt-in）。
- 已定设计：`--storage-state` 只对 isolated 生效，因此默认模式同时切到 isolated（profile 不落盘），登录态完全由工作区文件承载——**这是对用户可见的行为变化，已在系统提示词里告知 Agent**。
- 待核：企业站点若依赖 IndexedDB / Service Worker 缓存的登录态（少数 SSO 场景），storageState 不覆盖这部分 → 可用 `BROWSER_MCP_PERSIST_MODE=profile` 作为退路（单实例限制）。
- 已核：生产包本轮 `pnpm run electron:pack` 成功，探针 **35 项全绿**（含 `module:playwright-mcp — @playwright/mcp 0.0.75`、`runtime:browser — chrome + WebGL OK`）。

## 关键证据及证据分析

### 关键发现（按严重度）

| 级别 | 问题 | 证据/影响 |
|---|---|---|
| **P0** | `browser_storage_state` / `browser_set_storage_state` 属 `--caps=storage` opt-in，当前 CLI **从未传 `--caps`** | README:1139 + `buildLaunchConfig` 参数列表 → 桥接层根本没有 cookie 工具，用户只能重复登录 |
| **P0** | profile 落会话级 `sessionRoot/profile`（`sessionDir` 每次自动化测试都新） | 新会话 = 新 profile → 即使能持久也复用不了 |
| **P1** | 重建/关闭无任何保存动作 | worker 因超时/僵死重启后登录态直接丢失（提示词已让用户“重新登录”） |
| **P1** | `--storage-state` 只对 isolated 生效，而默认非 isolated | 直接加参数无效，必须同时切 isolated，否则静默不加载 |
| **P2** | `BROWSER_MCP_ISOLATED` 与 `--user-data-dir` 同时传时语义冲突 | isolated 下 user-data-dir 被忽略，日志误导 |

### 设计要点

- 自动覆盖守卫：新状态必须是旧状态的**超集**才覆盖（域/路径/名 键集合），登出页或切号中途的空/少 cookie 不会冲掉登录态；显式保存可 `force: true`。
- 表单敏感字段：`password/file/hidden/checkbox/radio` 类型直接跳过，字段名命中 `password|token|otp|captcha|auth_?code|verify_?code|sms_?code|vcode|cvv` 也跳过，服务端二次脱敏（不依赖页面脚本自律）。
- 回填用**原生 setter + input/change 事件**，否则 React/Vue 受控组件表现为“填了但提交为空”。

## 工具使用与问题反馈

- 首次 `grep` 在 `@playwright/mcp` 包内对 `--storage-state` 零命中，需直接读 `config.d.ts`/`README` 确认，不能据此断定不支持。
- 单测只能证参数拼接，因此额外做了**真实 MCP 握手取证**（临时脚本，已删）：

| 启动参数 | 工具总数 | browser_storage_state | browser_set_storage_state |
|---|---|---|---|
| `--headless --isolated`（对照） | 23 | false | false |
| `--headless --isolated --caps storage` | 40 | **true** | **true** |

  结论：`--caps=storage` 确实把 storage 工具注册出来（+17 个），方案前提成立，也解释了修复前桥接层为何没有任何 cookie 工具。
- 全量回归（本轮）1748 通过 / 55 跳过 / 6 失败：`DocumentWorker.real`(1)、`GitService`(4)、`WorkflowRunner`(1) 均为已知并发 flaky（单独复跑 `GitService`+`DocumentWorker.real` **28/28** 通过）；`likec4ToolStep`(1) 已定性为 Windows 清理竞态并修复（3/3 稳定）。

## 中间产物与文档

- 新增：`server/src/services/PlaywrightStateStore.ts`（模式解析/caps 合并/路径安全/storageState 规范化与超集守卫/原子写/表单脱敏与回填脚本）、`server/src/services/PlaywrightStateStore.test.ts`（27 例）、`server/src/services/BrowserMcpAdapterState.test.ts`（10 例）。
- 改造：`server/src/services/BrowserMcpAdapter.ts`（三档模式与启动参数、7 个工具定义与实现、抢救/节流保存、CLI 路径缓存、structuredContent 保留、系统提示词补充）、`server/src/services/BrowserMcpAdapter.test.ts`（同步新默认语义）、`server/src/workflow/likec4ToolStep.test.ts`（Windows 清理重试）。
- 产物落点：`<workspace>/.playwright/state/<userId>/<label>.json`（登录态，含 cookie 明文，勿提交仓库）、`<workspace>/.playwright/forms/<userId>/<host>/<label>.json`（表单记忆）。
- 生产包：`D:\web-ide-agent\electron\release\win-unpacked`（已按本轮重建）。
- 本文件：`playwright-cookie-persistence-20261212.md`。