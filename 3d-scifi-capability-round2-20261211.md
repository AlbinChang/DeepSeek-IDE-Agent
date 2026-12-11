# 3D 工具链能力复核（科幻短片制作可行性）（2026-12-11 19:48）

## 任务要求

### 用户原始 QUERY

> 再次复核3d工具的能力 ，我要用Agent制作3d科幻大片了

> 该请求的用途：用户计划用 Agent 端到端制作 3D 科幻短片，需要一份「现在能做什么 / 差什么 / 怎么走」的复核结论。

### 明确调整

无。

### 需求清单

- r1（must）：复核当前仓库 3D 工具链的**实际**能力（工具名、入参、产出格式、限制），以代码为准而非文档描述。
- r2（must）：特别覆盖上一轮遗留缺口与之后新增的能力（Blender 阶段 0/1、`Scene3dTools` 的 multi-shot 渲染与关键帧提取）。
- r3（must）：对照「科幻短片」的真实需求给出能力矩阵与差距清单（渲染质量、镜头/时长、动画、后期/编码、音频、资产与一致性）。
- r4（must）：给出可执行制作路线（能立刻开始的最小闭环 + 提升路径），并标明每一环的耗时量级与风险。
- r5（must）：结论要有取舍判断（能做什么级别、不能做什么），不夸大；不创建 Git 提交。

## 环境理解

- 工程根 `D:\web-ide-agent`（server / electron / client），Electron 36.9.5。
- 已知硬约束：**生产环境无 GPU**；WebGPU 路径追踪已判定作废（SwiftShader 拿不到 adapter）；渲染只能走 Cycles CPU 或软件光栅。
- 已知量级（上一轮实测）：光栅 720p ≈ 94ms/帧、256² ≈ 47ms/帧；Cycles 720p/32spp ≈ 3.1s/帧；bpy 冷启动 0.9–1.9s。
- 上一轮 3D 科幻能力评审（`3d-scifi-capability-review-report-20261211.md`）：1×P0、5×P1、2×P2。
- 代码基线：client 38 文件/235 通过、server 174 文件/1661 通过、探针 34/34。

## 规划及进度

### 当前计划

- [x] T1 取证：清点 Scene3dTools / BlenderTools / scene3d 管线的实际能力与限制。
- [x] T2 对照需求：六维能力矩阵（渲染质量/镜头与时长/动画/后期编码/音频/一致性）。
- [x] T3 结论与路线：最小闭环（30s 成片）+ 提升路径（Cycles 定格、glb 导入）+ 阻断清单。
- [x] T4 交付复核报告。

### 未解决项与下一步

- **P0 交付门槛**：ffmpeg 未随包分发（本机有 7.1.1，目标机需自行确认）。- **P1**：scene3d 渲染无 abortSignal，长渲染取消不掉；单片 60s / 单段 900 帧 / 24 镜头三重上限。
- **P2**：无 PBR 贴图（仅 baseColor）、Cycles 关降噪；bpy venv 不随包。
- 资产库 `.3d/` 当前为空，首个场景需从零建。

## 关键证据及证据分析

### T1 取证结果（行号以当前工作区为准）

**工具面**：`Scene3dTools` 9 个 + `BlenderTools` 4 个（`tools/Scene3dTools.ts:1246-1391`、`tools/BlenderTools.ts:194-495`）。

**渲染后端**
- scene3d：Playwright Chromium + SwiftShader 软件 WebGL，从 `electron/dist/three/scene-runtime.js` 载入运行时（`scene3d/previewRenderer.ts:1-7,180-211,436-443`）；一帧 = 本地静态服务 + 内联 HTML + `setTime/capture` + PNG（`:578-586`）。
- Blender：Cycles CPU，`samples` 1-4096 默认 32，**关降噪**（`bpy_worker.py:726-730`）；EEVEE 需 GPU；`engine=raster` 转 scene3d（`BlenderTools.ts:326-388`）。

**动画与镜头**
- 轨道 8 类：`position/rotation/scale/color/opacity/emissive/emissiveIntensity/text`（`scene3d/spec.ts:40-41`）；相机轨道仅 `position/target/fov`（`:101`）。
- 多镜头：`shots[]` ≤24，单镜头 ≤120s，转场 `cut|fade|dissolve`（`cinematics.ts:9-18,38-40`）；全片 ≤60s 硬抛错（`Scene3dTools.ts:1042`）；相机只有一台。
- 单段帧数 ≤900、时长 ≤60s（`previewRenderer.ts:507-508`）；APNG ≤120 帧（`Scene3dTools.ts:77`）。

**画质**：仅 `render.post` 存在时建 composer（Bloom/DOF/AA/调色/颗粒/暗角），默认 ACES + MSAA + PCFSoft（`client/src/three/scene-runtime.ts:1277-1289,1717-1772`）；材质仅 baseColor `map`，无 normal/roughness/metalness（`:354-387`）；无体积光。

**音频**：纯 TS 合成 WAV，13 音效 + 3 bed（`scene3d/audio.ts:16-28,22`），stereo 44.1k，无 limiter/外部素材。

**编码**：ffmpeg 7.1.1 **本机可用**（`ffmpeg -version`），但**不随包分发**（`electron-builder.yml` extraResources 无 ffmpeg；`release/win-unpacked/resources` 实测无），仅 3 处 `execFile('ffmpeg')`（`Scene3dTools.ts:225,348,390`），缺失时降级保留 PNG/APNG/WAV。

**其他限制**：对象 400 / 灯 16 / 嵌套 8 / spec 256KB / 粒子 20000 / 轨道 512（`spec.ts:20-35`）；布局串行 `runExclusive`（`previewRenderer.ts:116-117,153-157`）；**无 abortSignal**；`.3d/` 目录当前为空。

### T2/T3 结论
- 能力矩阵与差距、耗时量级、制作路线、阻断清单 → 见交付报告 `3d-scifi-capability-round2-report-20261211.md`。

## 工具使用与问题反馈

（暂无。）

## 中间产物与文档

- 本轮交付报告：`3d-scifi-capability-round2-report-20261211.md`（能力矩阵 + 硬数字 + 制作路线 + 阻断清单）。
- 上一轮评审：`3d-scifi-capability-review-report-20261211.md`（本轮起点）。