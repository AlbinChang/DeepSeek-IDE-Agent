# SVG 配色审美检查（2026-12-12）

## 任务要求

### 用户原始 QUERY

> svg的配色其实非常重要，有些颜色搭配 视觉效果会非常差，因此 svg的编译检查器里，需要增加一项能力，拦截为什么审美的配色，这样大模型即使生成配色很不协调的图，也能被拦截，并明确提示哪些配色是互斥的，违反审美的

### 明确调整

无。

### 需求清单

- r1（must）：`check_svg` 新增**配色审美检查**，能拦截明显不协调的配色（不是只报语法）。
- r2（must）：命中时**明确指出是哪几组颜色互斥/冲突**（给出色值、规则、原因），并给出可操作的修法建议。
- r3（must）：**不误报**——单色图标、企业品牌色等合法场景不能被拦；沿用现有「宁漏不误报」的保守阈值原则。
- r4（must）：检查结果进入既有诊断管线（severity/摘要），error 才标红/不通过。
- r5（must）：补测试（命中 + 不误报），tsc 0 错，相关测试与全量不回归。
- r6（must）：不创建 Git 提交；不夸大——区分「可判定的规则」与「主观审美」。

## 环境理解

- 既有检查器：`server/src/services/SvgCheckService.ts`，已有 `duplicate-content`（IoU≥0.85，error）与 `text-overlap`（交集/较小框≥35%，warning）。
- 工具入口 `check_svg`，经 `DiagnosticsWorkerCore` 映射 severity。
- 历史纪律：改检查规则必须同时覆盖流式渲染与新标签页两条入口；error 才阻断。

## 规划及进度

### 当前计划

- [x] T1 结构定位（完成）：`SvgChecker.recordBox` 能拿到继承后的 `PaintStyle`，`run()` 里已有 `analyze*` 序列；框已带精确/近似 bbox，可直接用 `boxArea` 加面积。
- [x] T2 规则集设计（完成）：筛掉“无法判定”的主观项，只保留 5 类有客观依据的规则（见下表），全部带面积/饱和度门槛。
- [x] T3 实现 + 接入（完成）：
  - `MeasuredBox` 增加继承后的 fill/fillOpacity/stroke/strokeWidth/opacity（在 `recordBox` 处记录，颜色跟继承链走）；
  - 新增纯函数 `parseCssColor` / `rgbToHsl` / `contrastRatio`（WCAG）/ `hueDistance` / `toHex` / `analyzeSvgPalette`；
  - `SvgChecker.analyzePalette()` 收集「颜色+面积+是否文字」后交给纯函数，在 `run()` 里与 duplicate/text-overlap 并列；
  - 结果走既有 `pushIssue` → severity/摘要，**只有 error 才标红**（低对比文字是 error，其余是 warning）；
  - `check_svg` 描述补上 palette-* 能力（并控制在契约预算 200 字符内）。
- [x] T4 测试与回归（完成）：`SvgCheckService.palette.test.ts` 新增；与既有 `SvgCheckService.test.ts` / `SvgCheckTool.test.ts` / `ToolDescriptionDedupContracts.test.ts` 合计 **63/63**；tsc **0 错**。
- [x] T5 重建与回归（完成）：`agentWorker.cjs`（含 `check_svg`）与 `diagnosticsWorker.cjs`（含 `SvgCheckService.checkSource`）均已重建；全量 **1779 通过 / 55 跳过 / 3 失败**（仅 `AgentWorkerNodeE2E`、`GitService` 历史 flaky，单独复跑 **27/27** 通过）；`electron:pack` 重建生产包。

### 未解决项与下一步

- 待 T1：现有结构是否已有颜色解析能力。

## 关键证据及证据分析

### 规则集（全部可判定，不做主观打分）

| code | severity | 判据 | 保守条件 |
|---|---|---|---|
| `palette-low-contrast-text` | **error** | 文本色与背景色 WCAG 对比 < 3:1 | 必须存在面积 ≥60% 的“铺满画布”背景色，否则不判 |
| `palette-hue-clash` | warning | 双高饱和（S≥70%、L 25~75）、色相距离 ≥150° | 两边面积均 ≥画布 1.5%；最多报 3 对，message 点名两个色值与色相距离 |
| `palette-too-many-hues` | warning | 高饱和色相按 30° 分桶 ≥6 种 | 只统计高饱和面积色 |
| `palette-muddy-neutrals` | warning | ≥3 个**不同**灰色，明度极差 <12% | 同色重复绘制已聚合，不重复计数 |
| `palette-similar-blocks` | warning | 两个 ≥5% 面积色块对比 <1.25 | 同色不同元素已聚合 |

### 命中证据（测试固化）

- `#ff00ff` × 30% 与 `#00ff00` × 30% → `palette-hue-clash`，message 含两个 hex、距离 180°、修法含“降饱和”。
- `#eeeeee` 文字压在 `#ffffff` 全屏底 → `palette-low-contrast-text`（error），整份报告 `status=error`。
- 六个高饱和色相各 6% → `palette-too-many-hues`。
- `#f5f5f5/#ededed/#e0e0e0` 各 20% → `palette-muddy-neutrals`。
- `#808080` 与 `#7a7a7a` 各 20% → `palette-similar-blocks`，message 点名两色。

### 不误报证据

- 单色图标（`#333333` 一个填充）→ 无任何 palette issue，`status=ok`。
- 同色系深浅蓝（`#1e40af`/`#3b82f6`）→ 不判撞色。
- 各 1% 的小面积点缀撞色 → 低于 1.5% 门槛，不报。
- 无铺满画布的背景色时 → 不判文字对比（避免透明画布误报）。
- `none`/`transparent`/`currentColor`/`url(#grad)` 一律不参与判定。

### 本轮修掉的两个真实问题（非放宽断言）

1. **同色重复被误判“多个灰色层次”**：5 个黑色 `rect`（各 1% 面积）触发 `palette-muddy-neutrals`，使既有 `maxIssues` 用例告警数从 0 变 1。修法：按颜色（文本/图形分组）聚合后再判定，同色面积累加。
2. **工具描述超预算**：`check_svg` 描述超出 `ToolDescriptionDedupContracts` 的 200 字符契约。修法：精简到 ~150 字符，保留 palette-* 要点与“点名互斥色值”。

## 工具使用与问题反馈

- 误报排查路径：既有 `maxIssues` 用例从「另有 3 条」变「另有 4 条」→ 打印完整报告发现 `warnings=1` → 定位到 5 个黑色 `rect` 被当成“多个灰色层次” → 修成“按颜色聚合后再判”，而不是去改旧用例。
- 改动被两个 worker 打包：`agentWorker.cjs`（工具）与 `diagnosticsWorker.cjs`（编辑器实时诊断），两边均已重建，否则 UI 侧仍是旧规则。
- 工具描述有长度契约（200 字符），第一版描述超限导致契约测试失败；已精简到约 150 字符，保留 palette-* 要点。

## 中间产物与文档

- 改造：`server/src/services/SvgCheckService.ts`（MeasuredBox 增色字段 + 颜色工具 + `analyzeSvgPalette` 纯函数 + `analyzePalette()` 接入）、`server/src/tools/custom/SvgCheckTool.ts`（描述）。
- 新增：`server/src/services/SvgCheckService.palette.test.ts`（颜色解析/命中/不误报/端到端，共 20 例）。
- 构建产物：`electron/dist/workers/agentWorker.cjs`、`electron/dist/workers/diagnosticsWorker.cjs`（已重建）。
- 生产包：`D:\web-ide-agent\electron\release\win-unpacked`（本轮重建）。
- 本文件：`svg-palette-check-20261212.md`。