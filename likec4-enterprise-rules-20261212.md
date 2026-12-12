# LikeC4 企业约束适配与 workflow 集成（2026-12-12 10:27）

## 任务要求

### 用户原始 QUERY

> 用户马上要用likec4工具画架构图了，企业内部的架构图有严格的模板要求，会给样例图、约束规则，
> 因此，likec4的编译检查器 非常重要，要能够适配企业内部的个性化
> 再一次代码检视，修复隐藏bug，包括功能、性能，
> likec4工具必须能够被workflow的tool节点集成，用户会要求Agent建立可复用的workflow画图
> 后序架构师 只需要自然语言描述或架构文本材料 就能画出 符合企业内部约束的架构图

### 明确调整

无。

### 需求清单

- r1（must）：likec4 编译检查器支持**企业自定义约束**（可配置规则：命名/id 规范、必填字段、允许的层级与关系、禁止项等），问题可定位（文件/行/元素）并给出修法。
- r2（must）：支持企业内部**模板/样例图**作为可复用资产，Agent 能读取并按其结构生成。
- r3（must）：likec4 工具可被 **workflow tool 节点**调用，能建成可复用的"画图 workflow"，并有测试/实测证据。
- r4（must）：对 likec4 相关代码做功能与性能检视，修复隐藏 bug（含并发、超时、路径安全、缓存、大文件）。
- r5（must）：形成"自然语言/架构文本 → 符合企业约束的架构图"的 Agent 流程（生成→校验→按规则修复），并以 skill/文档固化。
- r6（must）：server `tsc --noEmit` 0 错、相关测试通过（不回归）；不创建 Git 提交。

## 环境理解

- likec4 版本固定 `1.45.0`（更高版本需 Node ≥22.23.3，当前 Electron 36.9.5 内置 Node 22.14 不满足）。
- 已有 `LikeC4Tools`（AgentService 默认注册）、`likec4Worker.cjs`（预览预览 worker）、构建脚本 `build-likec4-worker.mjs`、测试 `LikeC4Tools.test.ts`。
- 既有约定：资产限顶层单文件 / 1 MiB / 防穿越 / 原子写；导出 SVG 用 Graphviz、PNG 用 Sharp `density:144`。
- 已梳理（explore 代理只读）：7 个工具全部默认注册；校验唯一入口 `loadLikeC4Snapshot`；导出 Graphviz+Sharp；预览 utilityProcess（120ms 防抖）；资产限 `.c4` 顶层单文件 1MiB；**无 likec4/架构图 skill**。
- 已确认缺陷：**P0** workflow 内 `context.emit` 缺失导致预览断链且谎报成功、解析/导出/ tool 步骤均无超时取消；**P1** 实例 dispose 竞态、同名模型并发覆盖、每次调用全量重解析、worker 无 ready 门控与错误上报、错误丢掉 `range`、导出写进被 watch 的 `.c4`、PNG 无像素上限；**P2** 中文名被拒、validate/list 同实现、只读建目录、导出无增量/孤儿清理、预览窗口加载失败残留 entry、`.c4/exports` 未进 .gitignore。
- 已重建 `LikeC4Assets.ts`：同工作区串行队列（`runLikeC4Exclusive`）、超时（`withLikeC4Timeout`）、签名缓存（mtime+size，TTL 30s，写入即失效）、只读不建目录（`missing` 快照）、错误保留 column/endLine、中文名支持、`writeLikeC4Model` 乐观锁（`expectedMtimeMs`）、模板列举/读取（`.c4/templates`）。
- 已重建 `LikeC4Export.ts`：产物改到工作区 `likec4-exports/{svg,png}`（离开 watch 范围）、全流程超时、PNG 单边 8000px / 40MP / 16MB 上限、内容未变跳过写入。

## 规划及进度

### 当前计划

- [x] T1 现状梳理（explore 代理只读）：7 个工具/校验/导出/预览/资产/测试/技能 + workflow tool 路径，±P0×2、P1×8、P2×8。
- [x] T2 企业规则引擎 `LikeC4Rules.ts`：9 类规则（allowedKinds/idPattern/requireDescription/requireMetadata/forbiddenRelations/maxChildren/requiredViews/requireViewTitle/requireTitle），可传对象或写 `.c4/likec4.rules.json`。
- [x] T3 模板：`.c4/templates/*.c4` + `list_likec4_templates`（带首行“用途”注释）。
- [x] T4 workflow 集成：`likec4ToolStep.test.ts` 6 例（禁用清单、真实执行、status=error 阻断、allowErrorResult、no-rules 不阻断、缺 with.tool）。
- [x] T5 skill：`config/skills/likec4-architecture/SKILL.md`（选型/流程/DSL 约定/workflow 骨架/错误修法/边界）。
- [x] T6 回归与构建：`tsc` 0 错；likec4 3 文件 **20/20**、workflow 2 文件 **24/24**、skill 断言 **5/5**；全量 **1723 通过/47 跳过/2 失败**（均为历史并发 flaky）；agentWorker 与 likec4Worker 已重建；`electron:pack` 重打包 + **探针 35/35**。

### 未解决项与下一步

- ~~待 T1~~ → 已确认：workflow tool 节点**可以**执行 likec4 工具（local/remote 两条路径均经 ToolManager），但 context 无 `emit`、返回纯文本无法形成 `status`，因此需工具层改造。
- 规则入口定为**独立工具** `check_likec4_rules`（workflow 里可单步、可与 validate 串成质量门）。
- ~~进行中~~ → 已完成：`layoutedModel().$data` 顶层字段实测为 `elements/relations/views/specification/globals`（无 nodes/edges），规则引擎按此取数。
- `WorkflowRunner.test.ts:619`（fork.compete 期望 `cancelled`）已定性：**既有并发 flaky，非本轮引入**。证据：`git diff` 仅 5 个 likec4/skill 文件、未触碰 `WorkflowRunner`；`-t` 单例连跑 3 次全过、整文件连跑 2 次 37/37 全过、最终全量中该用例通过。不为此改动 workflow 核心，也不放宽断言。

## 关键证据及证据分析

### 修复前后对照（均为代码事实）

| 问题 | 修法 |
|---|---|
| **P0** workflow 内预览断链且谎报“已打开” | `notifyPreview` 返回 boolean；无 `emit` 时工具返回 `previewOpened:false` + 明说“不支持弹窗、改用导出”；`open_likec4_preview` 返回 `status:"unavailable"`（未定态，不阻断 workflow） |
| **P0** 解析/导出/工具步骤无超时、取消无效 | `withLikeC4Timeout`（解析 60s、导出 120s，可用 `LIKEC4_TIMEOUT_MS` 覆盖），超时抛可读错误；`WorkflowStepExecutor` 原有的 abort 信号仍因库不可中断而只能回收进程（已如实记录） |
| **P1** 实例 dispose 竞态 | `runLikeC4Exclusive(root, task)`：同工作区解析与导出串行，避免共享 LanguageServices 被拆 |
| **P1** 同名模型并发静默覆盖 | 写入进同一队列 + `expectedMtimeMs` 乐观锁（读后写冲突则报错而非覆盖） |
| **P1** 每轮重复全量解析/布局 | 签名缓存（`.c4` 顶层文件 mtime+size，TTL 30s，写入即失效）→ create→validate→check_rules 复用同一次布局 |
| **P1** 错误定位丢失 | 保留 `column/endLine/sourceFsPath`；输出默认限 12 条并提示“错误过多先修最前” |
| **P1** 导出写进被 watch 的 `.c4` | 产物改到工作区 `likec4-exports/{svg,png}`，不再触发预览 worker 文件事件 |
| **P1** PNG 无尺寸上限 | 单边 8000px / 40MP / 16MB 上限，给出“拆视图或用 SVG”的修法 |
| **P2** 只读工具建目录 | `.c4` 不存在时返回 `missing` 快照，不再 mkdir |
| **P2** validate/list 同实现 | list 改为输出视图清单（含 sourcePath），与校验分开 |
| **P2** 中文模型名被拒 | 路径归一改用 Unicode 字母数字（保留防穿越检查） |
| **P2** 导出无增量 | 内容 sha256 相同则 `skipped:true`，不重写 |

### 验证数据

| 项 | 结果 |
|---|---|
| `tsc --noEmit` | 0 错 |
| likec4（LikeC4Tools + LikeC4Assets + likec4ToolStep） | **20/20** |
| workflow（WorkflowTools + workflowLint） | 24/24 |
| BuiltinSkillService（skill 清单断言已同步） | 5/5 |
| server 全量（最终） | **1723 通过 / 47 跳过 / 2 失败**：`DocumentWorker.real`、`GitService`（均为历史记录的并发 flaky，单独跑通过）；likec4/workflow/skill 相关 **0 失败** |
| `WorkflowRunner.test.ts` 稳定性 | 单例 `-t` **3/3**、整文件 **2/2（37/37）**、最终全量通过 |
| 构建 | `likec4Worker.cjs` 4.9MB、`agentWorker.cjs` 已重建 |
| 生产包 | `pnpm run electron:pack` 成功；探针 **35 项全绿**（含 `resources:workers` 含 likec4Worker、`resources:config` **15 skills** 含 likec4-architecture、`resources:.env-absent`） |

## 中间产物与文档

- 重写：`server/src/likec4/LikeC4Assets.ts`（串行队列/超时/签名缓存/只读不建目录/乐观锁/模板/摘要）、`LikeC4Export.ts`（导出目录/超时/PNG 上限/增量跳过）。
- 新增：`server/src/likec4/LikeC4Rules.ts`（规则归一/读写/检查/格式化/样本）、`server/src/config/skills/likec4-architecture/SKILL.md`。
- 改造：`server/src/tools/LikeC4Tools.ts`（结构化返回 + 10 个工具）、`server/src/tools/LikeC4Tools.test.ts`（12 例）、`server/src/workflow/likec4ToolStep.test.ts`（6 例）、`server/src/services/BuiltinSkillService.test.ts`（清单）。
- 生产包：`D:\web-ide-agent\electron\release\win-unpacked`（已按本轮代码重建，含 10 个 likec4 工具与 15 个内置 skill）。
- 用户可见路径变更：likec4 导出产物由 `.c4/exports` 改为工作区 `likec4-exports/{svg,png}`（避免被预览 watch 触发风暴）；企业规则文件 `.c4/likec4.rules.json`，模板目录 `.c4/templates/*.c4`。