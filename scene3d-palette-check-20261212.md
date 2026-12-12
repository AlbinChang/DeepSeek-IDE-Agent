# 3D 场景配色检查（2026-12-12）

## 任务要求

### 用户原始 QUERY

> 3d绘图也是一样的道理，编译检查器，增加配色检查能力，拦截违法审美的配色冲突，明确提示大模型，哪些配色是违反审美的

### 明确调整

无。

### 需求清单

- r1（must）：3D 场景的校验器新增**配色审美检查**，能拦下有客观依据的配色冲突。
- r2（must）：命中时**明确点名是哪几组颜色冲突**（色值 + 对象/光源标识 + 原因 + 修法），让模型能直接改。
- r3（must）：**不误报**——单色/单材质、同色系、企业品牌色等合法场景不被拦；沿用 SVG 侧「宁漏不误报」的保守取向。
- r4（must）：结果进入既有 `Scene3dValidation` 结构（errors/warnings），不破坏既有字段契约（勿臆造 issues 字段）。
- r5（must）：补测试（命中 + 不误报），tsc 0 错，相关测试与全量不回归。
- r6（must）：不创建 Git 提交；不夸大——区分「可判定规则」与「主观审美」。

## 环境理解

- 3D 校验在 `server/src/scene3d/`，返回 `Scene3dValidation`（字段 `ok/spec/errors/warnings/summary/estimatedTriangles`，**没有 issues**）。
- scene3d 颜色必须 `#rrggbb`；光源白名单 `type/color/intensity/position/target/castShadow/distance/angle/penumbra`。
- SVG 侧已有可复用的颜色算法（`parseCssColor`/`rgbToHsl`/`contrastRatio`/`hueDistance`/`toHex`），本轮复用而不是另写一套。
- 历史纪律：改 worker 源码需重建 `agentWorker.cjs`；生产包需重建并过探针。

## 规划及进度

### 当前计划

- [x] T1 定位（完成）：颜色字段为 `objects[].material.color/emissive`、`objects[].color`（text/particles/beam 直写）、`lights[].color`、顶层 `background`、graph 的 `nodeColor/edgeColor`；接入点在 `validateScene3dSpec` 三角面预算之后，产出 `Scene3dIssue[]`（`{severity,path,message,fix}`）。
- [x] T2 规则设计（完成）：3D 无“面积”，改用**语义关系**做判据：背景↔主体、物体↔物体、光源↔物体、全场景色相数；点缀类（particles/beam/graph/text/line/group）与 scale<0.15 的小装饰不参与；**只统计显式写的颜色**（默认白不算用户配色）。
- [x] T3 实现（完成）：新增 `server/src/scene3d/paletteCheck.ts::analyzeScene3dPalette(spec)` 纯函数，复用 SVG 侧的 `parseCssColor/rgbToHsl/contrastRatio/hueDistance/toHex`；`spec.ts` 在三角面警告后 push 到 `warnings`（配色不阻断渲染）。

| 规则 | 判据 | 保守条件 |
|---|---|---|
| 主体糊背景 | 背景与“出现次数最多的主体材质色”对比 <1.25 | 需显式 background 且至少一个实体显式写色 |
| 高饱和撞色 | 双高饱和（S≥70%, L 25~75）且色相距离 ≥150° | 两边都不是小装饰；最多 3 对，点名 hex + object 路径 |
| 色相过多 | 高饱和色相按 30° 分桶 ≥6 | — |
| 灯光吃层次 | 光色与物体色色相距 <8° 且对比 <1.2 | 光色 S≥25（近白主光不判），每盏灯最多报 1 条 |
- [x] T4 测试（完成）：新增 `server/src/scene3d/paletteCheck.test.ts`（背景/撞色/色相/灯光 4 类命中 + 未写色/同色系/小装饰/点缀类 4 类不误报 + 端到端断言 `ok` 不被 warning 阻断）。
- [x] T5 重建与打包（完成）：`agentWorker.cjs`、`workflowWorker.cjs` 已重建；scene3d 目录 **91 通过 / 6 跳过**、`Scene3dTools` **15 通过 / 10 跳过**、tsc **0 错**；全量 **1794 通过 / 55 跳过 / 1 失败**（仅 `DocumentWorker.real` 历史 flaky，单独复跑 **9/9**）；`electron:pack` 重建生产包。

### 未解决项与下一步

- ~~待 T5~~ → 已完成：全量 **1794 通过 / 55 跳过 / 1 失败**（`DocumentWorker.real` 历史 flaky，单独复跑 **9/9**）；生产包 `electron:pack` 成功，探针 **35/35**。
- 局限（如实）：3D 无“面积”，主体权重用“出现次数最多的材质色”近似，单主体大块 vs 多小物体时判断可能有偏差；渐变贴图（`material.map`）不参与判定。

## 关键证据及证据分析

### 命中证据（测试固化）

- 背景 `#000000` + 主体 `#0a0a0a` → `background` 警告，message 同时点名两个色值与对比度数值。
- 两个主体 `#ff00ff` / `#00ff00` → “配色互斥”警告，含两个 hex、`objects[i].material.color` 路径、色相距离 180°。
- 6 个高饱和色相 → “高饱和色相多达 N 种”警告。
- 彩色点光 `#ff0000` + 物体 `#fe0101` → `lights[0].color` 警告，说明“同色光吃掉明暗层次”。

### 不误报证据

- 未写颜色（默认白）的物体、只写 metalness 的材质 → **零警告**。
- 同色系 `#1e40af`/`#3b82f6` → 不判撞色。
- `scale:[0.05,0.05,0.05]` 的小装饰撞色 → 不判（不当主体）。
- `particles`/`graph`/`text`/`line`/`group` 的颜色（含 `nodeColor`）→ 完全不参与。
- 白色主光（S<25）→ 不判“同色”。

### 接入行为

- 配色只进 `warnings`，`ok` 仍由 `errors` 决定 → **不阻断渲染**（端到端用例断言 `ok===true` 同时 warnings 含“配色互斥”）。
- 集成点：`validateScene3dSpec` 三角面预算之后，无需新字段，不破坏 `Scene3dValidation` 契约。

## 工具使用与问题反馈

- 端到端用例首次失败（`ok` 为 false）：根因是我写的测试数据把 schema 写成 `scene3d/1`（真实常量 `scene3d/v1`），引入一条 schema error。已改用 `SCENE3D_SCHEMA` 常量，**不是产品缺陷**。
- 改动被两个 worker 打包：`agentWorker.cjs`（scene3d 工具）与 `workflowWorker.cjs`（workflow 里调 scene3d 工具），两边均已重建。
- 客户端预览渲染（`client/dist/three/scene-runtime.js`）不涉及本轮改动，无需 `build:scene-runtime`。

## 中间产物与文档

- 新增：`server/src/scene3d/paletteCheck.ts`（`analyzeScene3dPalette` 纯函数）、`server/src/scene3d/paletteCheck.test.ts`（12 例）。
- 改造：`server/src/scene3d/spec.ts`（import + 在三角面警告后 push 配色 issue）。
- 复用：`server/src/services/SvgCheckService.ts` 的颜色算法（`parseCssColor`/`rgbToHsl`/`contrastRatio`/`hueDistance`/`toHex`）。
- 构建产物：`electron/dist/workers/agentWorker.cjs`、`electron/dist/workers/workflowWorker.cjs`（已重建）。
- 生产包：`D:\web-ide-agent\electron\release\win-unpacked`（本轮重建）。
- 本文件：`scene3d-palette-check-20261212.md`。