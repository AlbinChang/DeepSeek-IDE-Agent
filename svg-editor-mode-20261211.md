# SVG 双模式（渲染 / 文本编辑）设计与实施（2026-12-11 16:45）

## 任务要求

### 用户原始 QUERY

> 对于svg图片，编辑器应该支持模式切换，一种模式渲染图片，一种模式文本编辑
> 全面分析代码，再做优化设计，再拆分任务，再拆解步骤，最后落地实施，设计测试案例验证

### 明确调整

无。

### 需求清单

- r1（must）：在编辑器中打开 `.svg` 时支持两种模式切换：**渲染图片**（可视化预览）与**文本编辑**（XML 源码编辑）。
- r2（must）：按「全面分析代码 → 优化设计 → 拆分任务 → 拆解步骤 → 落地实施」的顺序推进，每步有代码依据。
- r3（must）：覆盖面包括但不限于：打开 `.svg` 的既有路径、已有的「编辑/预览」机制复用、模式状态的存储与持久化、切换入口与快捷键、脏状态与保存、大文件/无效 SVG 的降级。
- r4（must）：设计并跑通测试案例（单测为主，能覆盖切换、保存、无效 SVG、持久化），不得为通过而放宽断言。
- r5（must）：沿用既有基线（server 174 文件 / 1661 通过；client 37 文件 / 223 通过；探针 34/34），不得回归；不创建 Git 提交。

## 环境理解

- 工程根 `D:\web-ide-agent`（pnpm workspace：client / server / electron），React + Vite 渲染进程，Electron 36.9.5。
- 上一轮（16:05–16:40）修 15 项缺陷，基线：server 1661 通过、client 223 通过、探针 34/34、生产包已重建。
- 待确认（下一步取证）：`.svg` 当前走哪条打开路径；是否已有通用的 viewMode（Markdown 预览/编辑）可复用；Tab 状态与持久化位置。

## 规划及进度

### 当前计划

- [x] T1 全面分析：定位 `.svg` 打开链路、既有预览机制、Tab 状态与持久化。
- [x] T2 优化设计：确定模式切换的落点、状态模型、交互与降级策略。
- [x] T3 拆分任务与步骤：按可独立验收的成果拆分，写入文档与 Todo。
- [x] T4 落地实施：改代码 + 补测试。
- [x] T5 验证：类型检查 + 受影响测试 + 全量回归 + renderer 构建。

### 未解决项与下一步

- 生产包尚未重建：`electron\release\win-unpacked` 仍是 16:00 的版本，下次 `pnpm run pack` 才会包含本次改动；另需人工在 GUI 里打开一个 `.svg` 确认视觉与切换手感（自动化测试已覆盖交互逻辑）。

## 关键证据及证据分析

### T1 全面分析（只读取证，行号为当前工作区快照）

**现状：`.svg` 被当成栅格图片，源码根本不加载**
- 点击链路：`FileTree.tsx:780-783` 无扩展名判断 → `App.tsx:228-234 handleFileSelect`（写 `{mode:'editor'}`）→ `App.tsx:105-117 openFile`（`openFiles: string[]`，`App.tsx:71`）→ `App.tsx:648-655` 挂 `FileEditor`。
- 唯一判定点：`FileEditor.tsx:149-181 resolveTargetViewMode`，`:160` 将 `svg` 归入 `image`。
- 副作用：`FileEditor.tsx:992-999` 对图片直接 `setFileContent('')` 跳过 `readFile`；`FileEditor.tsx:506` 保存被 `isImage` 硬拦；渲染走 `:2160-2181` 的 `<img data:...base64>`。
- 二进制读取：`FileEditor.tsx:889-934` → `readFileBinary`（主进程 `file-handlers.ts:957-992`，50MB 上限）；文本 `readFile` 上限 **2.5MB**（`file-handlers.ts:488-497` `MAX_UI_READ_SIZE`）。

**可复用的双形态套路（三处同构先例）**
- 状态：`FileEditor.tsx:311` `viewMode`；`FileEditor.tsx:83` 模块级 `fileViewModeCache`（跨 tab 记住用户选择）；`:95` 工作区切换清空；`:1182` 关 tab 删除。
- 切换：`handleToggleMarkdownView` `:819-827`、`handleToggleCsvView` `:828-834`、`handleToggle3dView` `:836-842`（翻转 + 写缓存）。
- 入口：action bar 按钮 `:2031-2079`，样式为 `bg-white/20 text-white border border-white/20` / `text-white/40 hover:*`。
- 渲染层：`:2094-2215` 按 `viewMode === 'x'` 挂载，统一 `absolute inset-0 z-20`。
- 内容同步：`:849-857 useLayoutEffect` 在「全文消费者可见」时从 Monaco model 回填 `fileContent`（原清单缺 `svg`）。

**其他事实**
- 无通用 Toolbar/SegmentedControl；无 SVG 预览组件；`dangerouslySetInnerHTML` 全仓仅 `Mermaid.tsx:295`。
- `Mermaid.tsx:118 sanitizeMermaidSvg` 白名单为 mermaid 定制（含 `foreignObject`/`table`），不建议直接复用到通用 SVG。
- Monaco 语言映射 `:586-604` 中 `svg` 落到 `plaintext`（`xml` 分支已存在）。
- CSP（`client/index.html:12`）：`img-src 'self' data: blob: http: https:` 允许 `data:image/svg+xml`；`object-src 'none'` 禁止 `<object>`。
- tabs / viewMode **均不持久化**（只存在进程内 Map），既有机制如此，本功能不新增持久化。

### T2 优化设计（定稿）

**核心决策**
1. 新增视图模式 `'svg'`（渲染态），文本态复用 `'editor'`：与 md/csv/3d 三套先例完全同构，零新概念。
2. `resolveTargetViewMode` 对 `.svg` 返回 `'svg'`（缓存为 `'editor'` 时返回 `'editor'`），并从栅格图名单移除 `svg`。
3. 判定拆两个：`isSvg`（双形态）与 `isRasterImage = isImage && !isSvg`（禁止编辑）。`isImage` 仍含 svg，专用于「文本读不出时的二进制降级预览」。
4. 渲染走 `<img src="data:image/svg+xml;base64,...">`，**不注入 DOM**：img 上下文不执行 svg 内脚本与事件属性，无需维护通用 SVG 白名单（故不复用 mermaid 白名单）。
5. 预览数据源优先 `fileContent`（文本）→ 编辑后切回渲染即最新；文本不可读（>2.5MB 或非 UTF-8）时降级用 `imageBase64`。
6. 无效 SVG：`buildSvgPreview` 用 DOMParser 校验，失败返回可读错误 + UI 提供「切换到文本编辑」一键入口。
7. 语言高亮：`.svg` → `xml`。
8. 持久化：沿用 `fileViewModeCache`（进程内跨 tab 记忆），不新增 localStorage——与现有 md/csv/3d 行为一致。

**关键取舍与理由**
- 不复用 `dangerouslySetInnerHTML` 渲染：虽然交互性略好，但需一套通用白名单且 CSP 放行 `'unsafe-inline'`，风险高于收益；本功能目标是「看它长什么样 + 改源码」。
- 不新增全局 viewMode state：`FileEditor` 已有单实例 + 模块缓存，改造成本最低且不引入跨组件耦合。
- 已知代价：打开 `.svg` 会同时读文本与二进制（二进制用于降级）。按 CSP/50MB 机制这是保底可用的代价；常见 svg 为 KB 级，多一次 IPC <5ms。

### T3 任务与步骤拆分
| 任务 | 内容 | 完成条件 |
|---|---|---|
| A 类型与判定 | `resolveTargetViewMode` 加 `'svg'`；`fileViewModeCache`/`viewMode`/`lastModeRef` 类型；`isSvg`/`isRasterImage` | tsc 0，`.svg` 默认进渲染态 |
| B 预览层 | 纯函数 `buildSvgPreview`/`svgToDataUri`（抽到 `services/svgPreview.ts`）+ 渲染层（dataUri → 二进制降级 → 错误/空态） | 合法 svg 出图；非法出错误 + 切换入口 |
| C 切换入口 | `handleToggleSvgView` + action bar 按钮（EDIT/IMAGE）+ 无文本时禁用 | 点击双向切换并写缓存 |
| D 编辑与保存 | 解除 svg 的文本加载跳过与保存拦截；`.svg → xml`；全文消费者清单补 `svg` | 文本可编辑、可保存，切回渲染内容即时更新 |
| E 测试 | 纯函数 10 例 + 组件级 2 例 | 全绿且不放宽断言 |
| F 验证 | tsc + client 全量 + （client-only 改动）打包验证 | 无回归 |

### T4 落地实施（已完成）
- 新增 `client/src/services/svgPreview.ts`（`svgToDataUri` 分块 UTF-8 编码、`buildSvgPreview` DOMParser 校验）。
- `FileEditor.tsx`：判定函数（`:191`）、缓存/state/`lastModeRef` 类型、`isSvg`/`isRasterImage`、`svgPreview` useMemo、保存拦截改 `isRasterImage`、文本加载跳过条件改 `isRasterImage`、`isRasterImage` 进依赖、栅格层条件、`.svg → xml`、`handleToggleSvgView`、action bar 按钮、SVG 渲染层（含二进制降级与 imageError 回显）、全文消费者清单加 `svg`。
- `FileEditor.test.tsx`：mock 补 `readFileBinary`；新增 2 例（默认渲染/双向切换、无效 SVG 回退）。
- `client/src/services/svgPreview.test.ts`：10 例（data URI 往返、UTF-8/emoji、跨块编码、空内容、非 svg 根、未闭合 XML、纯文本、脚本内容不篡改、大小写/前导空白）。

## 工具使用与问题反馈

（暂无。）

### T5 验证结果
- client `tsc -b`：0 错误。
- `client/src/services/svgPreview.test.ts`：10 例全过。
- `client/src/components/FileEditor.test.tsx`：16 例全过（含新增 2 例）。
- client 全量：**38 文件 / 235 通过**（基线 37 文件 / 223，+12 = 10 纯函数 + 2 组件）。
- `pnpm --filter client run build`：通过（38.50s，`FileEditor-*.js` 284 kB）。
- server / electron 未改动，无需重跑服务端回归与打包探针。

## 中间产物与文档

- 新增源码：`client/src/services/svgPreview.ts`（纯函数：`svgToDataUri` / `buildSvgPreview`）。
- 新增测试：`client/src/services/svgPreview.test.ts`（10 例）；`client/src/components/FileEditor.test.tsx` 新增 2 例。
- 修改：`client/src/components/FileEditor.tsx`（视图模式、判定、渲染层、切换入口、保存与语言映射）。
- 未创建 Git 提交。