# 3D 能力升级评估：从「3D 图 / 简单动画」到「3D 科幻大片」

## 任务要求

### 用户原始 QUERY

> 用户的要求变得更高，不只是画3d图，简单的3d动画gif，还想做3d科幻大片，全面检视现有3d工具，并联网探索，看看是否有优化空间，能够满足用户做3d科幻大片的需求

### 明确调整

- 2026-12-11：目标从「3D 图 / 简单 3D 动画 GIF」提升到「3D 科幻大片」，要求全面检视现有 3D 工具并联网探索优化空间。
- 前一任务（全仓代码检视）因目标切换而暂停：4 个只读子代理的发现清单已落盘在工具输出文件中，未执行修复，等用户回到该目标时再处理。

### 需求清单

- r1（must）：全面检视仓库现有 3D 工具链（scene3d 规范、Scene3dTools、scene-runtime、预览/导出/音效/自检），给出「能做什么 / 不能做什么」的准确边界。
- r2（must）：联网探索外部可用方案（Blender 无头渲染与 MCP、three.js 后期处理、AI 视频工作流、资产与配音来源），带可定位来源。
- r3（must）：给出面向「3D 科幻大片」的优化空间与优先级方案，说明依赖、成本、风险与落地顺序；区分事实、实测与建议。
- r4（must）：不夸大能力，如实标注缺口（例如本机无 Blender、ffmpeg 依赖外部环境）。
- r5（ideal）：指出可立即落地且低风险的高收益项。

## 环境理解

- 专家身份：已进入 `three-blender-kit`「3D资产工坊」；该插件只含 agent.md，**无独立技能**，3D 规范技能由仓库 `server/src/config/skills/3d-asset` 提供。
- 现有 3D 能力（docs/3d-integration.md v1.2）：scene3d/v1 声明式 JSON（基础几何体 + bars/graph/text/line + group/model 引用 + PBR 材质 + 灯光 + 相机）、确定性时间轴 `setTime(t)`、glb/gltf/obj/stl 导入与统计、交互视口 + Playwright 无头 PNG、PNG 序列/APNG/MP4/WebM（需本机 ffmpeg）、12 种预设音效 + bed 的确定性 WAV 合成、`.3d/` 资产治理与 manifest、几何/像素自检。
- 文档明确「不提供」：布尔建模、雕刻、绑定、IK、骨骼动画编辑、粒子系统、物理仿真、Draco/Meshopt/BasisU、字幕、多机位合成、采样器/音色库、语音合成、音乐生成、语义级画面理解。
- 本机实测：无 Blender（PATH 与 Program Files 均无）；ffmpeg 存在于 DuMate 运行时目录（`lightsandbox/native/bin/ffmpeg`），非用户机通用路径。
- 联网调研（要点）：Blender 支持 `-b` 无头渲染、Cycles 设备参数、FFMPEG H264/AAC 直出；EEVEE 无头需 GL 上下文；Blender MCP 生态成熟（blender-mcp-server 0.4.0 含 45 配方与 Poly Haven HDRI；@three-ws/blender-mcp 无 addon、每次调用独立 `blender -b`、含转换/优化/渲染/文本生 3D；mcp-for-blender 2.0.0 接 Poly Haven/Sketchfab/Rodin/Hunyuan3D；blender-mcp-ultra 239+ 工具含 VLM 反馈）；three.js 后期处理链（EffectComposer + UnrealBloomPass + LUT/Film/Vignette/DOF + ACES）成熟；AI 视频工作流趋势是「Blender/3D 产出空间控制信号（深度/线稿/相机轨迹）+ 视频模型出片」。
- 仓库内可复用能力：`baidu-image-gen`（概念图/贴图）、`baidu-video-gen`（文案/图片→短视频）、`baidu-text-to-speech`（旁白）、`baidu-text-video`（讲解视频）、视觉理解 `view_image`（画面质检）。

## 规划及进度

### 当前计划

- [x] T1 盘点现有 3D 能力与边界（代码 + 文档取证）。
- [x] T2 联网探索外部方案（Blender 无头/MCP、three.js 后期、AI 视频工作流）。
- [x] T3 输出差距分析与分级优化方案（报告），标注依赖/风险/优先级。
- [x] T4 给出可立即落地项与验收口径，等待用户确认实施范围。

### 未解决项与下一步

- 待用户决策：是否安装 Blender（P1）、是否允许联网拉取 CC0 资产与使用视频/语音生成服务（P2）、本轮实施范围（仅 P0 还是 P0+P1）。
- 待实测：无头 Chromium（软件 GL）下 UnrealBloomPass 等后期 pass 的画质与耗时。

## 关键证据及证据分析

- 现有链路「一份运行时两个消费者」：client Vite 交互预览与 electron esbuild 无头导出共用 `client/src/three/scene-runtime.ts`，这是后期处理/镜头语言改造的单点入口。
- 导出链已有 ffmpeg 拼接与混音能力（MP4/WebM + AAC/Opus），多镜头合成可在其上扩展，无需新依赖。
- three 0.187 自带 postprocessing/loaders addons（EffectComposer、UnrealBloomPass、RGBELoader 等），后期处理与 HDRI 不需要新增依赖。

- three 0.187 addons 已确认包含 EffectComposer、UnrealBloomPass、BokehPass、FilmPass、LUTPass、OutputPass、FXAAPass、SMAAPass、GTAOPass、SSRPass、RenderTransitionPass，以及 DRACOLoader/HDRLoader/EXRLoader/KTX2Loader；scene-runtime 仅引用 OrbitControls/GLTFLoader/OBJLoader/STLLoader/RoomEnvironment。
- 缺口取证（引用计数为 0）：scene.fog/Fog、EffectComposer、envMap、HDRLoader/RGBELoader、DRACOLoader、THREE.Points/PointsMaterial、InstancedMesh。
- 相机不可动画：规范中相机仅有静态 position/target/fov，动画轨道必须指向 objects[].name。
- 交付报告：`D:\web-ide-agent\3d-scifi-capability-review-report-20261211.md`。

## 工具使用与问题反馈

- `three-blender-kit` 插件无 skills 目录，技能加载不适用；3D 规范以仓库 `3d-asset` skill 为准。

## 中间产物及文档

- 现有文档：`docs/3d-integration.md`（v1.2 能力矩阵与架构）。
- 上一任务（已暂停）：`repo-review-20261211.md`；4 份只读审查发现清单位于会话工具输出文件，未修复。
