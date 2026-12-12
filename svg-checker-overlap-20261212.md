# SVG 检查器增强：内容重复与文字重叠（2026-12-12 09:36）

## 任务要求

### 用户原始 QUERY

> svg画图 有时候会出现 内容重复，文字重叠的现象，看看 svg 编译检查器工具 能优化一下，避免这种现象

### 明确调整

无。

### 需求清单

- r1（must）：增强现有 SVG 检查工具，能**检出内容重复**（同一图形/文字被重复绘制）。
- r2（must）：能**检出文字重叠**（两个 `<text>` 的可见包围盒相交），并在结果里给出可定位信息（元素/坐标/文本片段）。
- r3（must）：检查结果要能指导 Agent 修正（明确 issue 类型 + 位置 + 修法提示），不能只报"有问题"。
- r4（must）：保持既有检查项（边界/溢出等）不回归；补测试用例覆盖重复与重叠（含不误报的正常排版）。
- r5（must）：server `tsc --noEmit` 0 错、相关测试通过；不创建 Git 提交。

## 环境理解

- 已注册 `SvgCheckTool`（AgentService 中"SVG bounds/overflow checker"），注入 workspaceRoot 支持 path 形式解析。
- 待确认：工具文件位置、现有 issue 结构与严重级别、是否已有单测、SVG 生成本身由哪个工具/流程负责（是否可在生成后自动复查）。

## 规划及进度

### 当前计划

- [x] T1 读实现：`SvgCheckTool`（工具壳，格式化报告）+ `SvgCheckService`（1536 行，`SvgChecker` 类已收集 `MeasuredBox[]`、已有 `collectTextRuns`/`measureTextNode` 可复用）。
- [x] T2 实现两类新检查（在 `analyzeBounds` 后、`buildReport` 前调用）：
  - `duplicate-content`（error）：元素签名（tag + 几何/样式属性 + 文本，**排除 id/class/data-***）+ 组内两两 IoU ≥ 0.85 → 判定重复录印。
  - `text-overlap`（warning）：仅比 `<text>`，排除父子包含关系，交集/较小框 ≥ 35% → 告警并给出下移量。
- [x] T3 测试：新增 7 例（叠印文字/叠印图形命中、同内容不同位置不报、挤行命中+给出下移量、正常行距不报、单 text 内 tspan 不报���includeText=false 跳过）；`SvgCheckService`+`SvgCheckTool`+`SyntaxCheckService.svg` **44/44**；`DiagnosticsWorkerCore.test.ts` 无回归；`tsc --noEmit` 0 错。

### 未解决项与下一步

- 阈值取舍（已写进代码注释）：IoU 0.85 / 重叠 35% 是刻意保守值，宁漏不误报；同内容不同位置不报（图例、重复标签合法）。
- 文本宽度仍为启发式估算（既有 `estimateTextWidth`），所以 `text-overlap` 定级 warning 并标记 `approximate: true`。

## 关键证据及证据分析

### 新检查的判定口径

| code | 级别 | 判定条件 | 为何不误报 |
|---|---|---|---|
| `duplicate-content` | error | 同签名（tag + 几何/样式 + 文本，**排除 id/class/data-***）且 IoU ≥ 0.85 | 同内容不同位置不报（图例/重复标签合法）；阈值刻意高 |
| `text-overlap` | warning | 两个 `<text>` 框交集 / 较小框 ≥ 35% | 只比 `<text>`，排除父子包含；文本宽度是估算值故降为 warning 并标记 `approximate` |

### 对下游消费方的影响（已核对）

- `check_svg` 工具：直接输出新 issue（带 line/element/bounds/fix），描述已更新。
- `SyntaxCheckService`（编辑期检查）：复用同一服务，自动获得新检查。
- `DiagnosticsWorkerCore.checkSvg`：`severity` 逐条映射（error→error / 其他→warning），`passed = report.status !== 'error'` → **text-overlap 不会把文件标红**；duplicate-content 会，符合"重复叠印是真错"。

### 验证

| 项 | 结果 |
|---|---|
| svg 相关测试（3 文件） | **44/44 通过** |
| 新增用例 | 7/7（命中与不误报各半） |
| DiagnosticsWorkerCore.test.ts | 通过（无回归） |
| `tsc --noEmit` | 0 错 |

## 中间产物与文档

- 修改：`server/src/services/SvgCheckService.ts`（新增 `SIGNATURE_ATTRS`、`boxArea/intersectionArea/boxIoU/containsBox/clipText`；`analyzeDuplicateRendering()`、`analyzeTextOverlap()`，在 `run()` 中 `analyzeBounds` 后调用）。
- 修改：`server/src/tools/custom/SvgCheckTool.ts`（描述补充两类检查）。
- 测试：`server/src/services/SvgCheckService.test.ts`（新增 `重复绘制与文字重叠` 7 例）。