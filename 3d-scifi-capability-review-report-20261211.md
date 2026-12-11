# 3D 能力评估：从「3D 图 / 简单动画」到「3D 科幻大片」

日期：2026-12-11 · 身份：3D资产工坊

## 结论

**现有工具链能可靠产出「声明式 3D 场景 + 确定性动画 + 带音效的 MP4/APNG」，但做不了科幻大片**：缺镜头语言（相机不可动画、无多机位/剪辑）、缺电影感渲染（无后期处理、无雾/体积光、无粒子、无 HDRI）、缺高质量资产生产（无 Blender、无外部资产库）、缺声音叙事（无配音/音乐）。好消息是**优化空间明确且第一档不需要任何新依赖**——three 0.187 自带的后期处理组件已经装在仓库里，只是没接进渲染运行时。

推荐路线：**P0 先补「电影感渲染 + 镜头语言 + 多镜头剪辑」（纯仓库内改造，零新依赖）→ P1 引入 Blender 无头桥（需装 Blender）→ P2 接 AI 视频/配音增强（需外部服务）**。

---

## 一、现有 3D 能力实测边界

代码入口：`client/src/three/scene-runtime.ts`（唯一渲染实现，交互预览与无头导出共用）、`server/src/tools/Scene3dTools.ts`（8 个工具）、`server/src/scene3d/*`（规范/校验/渲染/音频/资产）、`server/src/config/skills/3d-asset`（规范技能）。

### 能做（已验证存在）

| 能力 | 证据 |
| --- | --- |
| 声明式场景 `scene3d/v1` | 15 种对象类型（box/sphere/cylinder/cone/torus/torusKnot/plane/ring/capsule/text/line/bars/graph/model/group）、4 类灯光（≤16 盏）、PBR 材质、分组、模型引用 |
| 确定性时间轴 | `setTime(t)` 求值；轨道属性 position/rotation/scale/color/opacity/emissive/emissiveIntensity/text；5 种缓动；时长上限 600s |
| 资产导入 | GLTFLoader / OBJLoader / STLLoader，统计三角面与包围盒 |
| 渲染基线 | sRGB 输出、ACESFilmic 色调映射、可配曝光、PCFSoft 阴影、RoomEnvironment 棚拍环境 |
| 无头出图/出片 | Playwright Chromium 载入打包后的 scene-runtime 截图；PNG 单帧、逐帧 PNG、APNG（零依赖） |
| 视频与音频 | 本机 ffmpeg 时合成 MP4(AAC)/WebM(Opus)；12 种预设音效 + bed 的纯 TS 确定性 WAV 合成 |
| 资产治理与自检 | `.3d/` 目录、manifest、哈希去重；三角面/draw call/包围盒/像素覆盖率/平均亮度/动画覆盖率 |

### 不能做（已验证缺失，非推测）

| 缺口 | 证据 |
| --- | --- |
| **后期处理** | `scene-runtime.ts` 中 `EffectComposer` 引用数 **0**；three addons 里 `UnrealBloomPass/BokehPass/FilmPass/LUTPass/OutputPass/FXAAPass/SMAAPass/GTAOPass/SSRPass/RenderTransitionPass` **全部已存在但未使用** |
| **雾 / 体积光** | `scene.fog`、`Fog(` 引用数 **0** |
| **粒子** | `THREE.Points`、`PointsMaterial`、`InstancedMesh` 引用数 **0** |
| **HDRI 环境光** | `HDRLoader`/`RGBELoader`/`envMap` 引用数 **0**（`render.environment` 仅支持 `studio | none`） |
| **相机运动** | 规范中相机只有静态 `position/target/fov`；动画轨道必须指向 `objects[].name`，相机不是对象 → **无法做推拉摇移/环绕** |
| **多机位与剪辑** | 无 `shots[]`、无转场、无字幕；文档明确「不提供多机位合成」 |
| **压缩纹理/网格** | `DRACOLoader` 引用数 **0**（addons 已带 DRACO/KTX2/Meshopt 能力） |
| **建模/绑定/物理** | 文档明确不提供布尔建模、雕刻、绑定、IK、骨骼动画编辑、粒子系统、物理仿真 |
| **配音/音乐/音色库** | 文档明确不提供语音合成、音乐生成、采样器 |
| **语义级画面质检** | 自检只有几何与像素统计，不理解画面内容 |

### 环境事实

- 本机**无 Blender**（PATH 与 `C:\Program Files\Blender Foundation` 均无）。
- `ffmpeg` 仅存在于 DuMate 运行时目录（`lightsandbox/native/bin/ffmpeg`），**不在通用 PATH**；MP4/WebM 与多镜头拼接依赖目标机自行安装 ffmpeg。
- 无头渲染依赖 Playwright Chromium，生产离线环境已有 channel 回退逻辑，但仍是风险点。

---

## 二、「科幻大片」需求 vs 现状差距

| 大片要素 | 现状 | 差距等级 |
| --- | --- | --- |
| 镜头语言（运镜、景别、多机位、剪辑节奏） | 相机静态、无剪辑 | **阻断** |
| 电影感画面（辉光、景深、调色、颗粒、暗角、体积光、雾） | 仅 ACES + 阴影 | **阻断** |
| 高质量资产（飞船/机械/角色硬表面建模、PBR 贴图） | 仅基础几何体 + 外部 glb | **阻断** |
| 特效（粒子、能量、爆炸、屏幕空间反射） | 无 | 高 |
| 环境（HDRI、星空、行星、大气） | 棚拍环境或纯色背景 | 高 |
| 声音叙事（旁白、配乐、音效设计） | 12 种合成音效 + bed | 中 |
| 画质（路径追踪、运动模糊、超采样） | WebGL 实时 + 截图 | 中（Blender 可解） |
| 画面质检（像不像、是否穿帮） | 仅统计 | 中（可接 `view_image`） |

---

## 三、联网探索结论

1. **Blender 无头渲染成熟**：`blender -b file.blend -o //render -F PNG -a` 可无显示渲染；Cycles 支持 `--cycles-device CPU/GPU/OPTIX`；可直接 FFMPEG 输出 H264/AAC。EEVEE 无头需要 GL 上下文（服务器上常需虚拟显示），Cycles 不需要。来源：[Blender Manual · Command Line Rendering](https://docs.blender.org/manual/en/latest/advanced/command_line/render.html)、[Command Line Arguments](https://docs.blender.org/manual/en/dev/advanced/command_line/arguments.html)、[Khronos glTF-Tutorials · blender-gltf-converter](https://github.khronos.org/glTF-Tutorials/BlenderGltfConverter/)
2. **Blender MCP 生态可用但均需本机 Blender**：[@three-ws/blender-mcp](https://www.npmjs.com/package/@three-ws/blender-mcp)（无 addon、每次调用独立 `blender -b`、含 convert/optimize/render/run_python/文本生 3D，最适合离线与 CI）、[blender-mcp-server 0.4.0](https://pypi.org/project/blender-mcp-server/)（stdio + 认证 addon、45 配方、Poly Haven HDRI）、[mcp-for-blender 2.0.0](https://ai-tldr.dev/tools/blender-mcp/)（接 Poly Haven/Sketchfab/Rodin/Hunyuan3D）、[blender-mcp-ultra](https://pypi.org/project/blender-mcp-ultra/)（239+ 工具、VLM 反馈闭环）。
3. **three.js 后期处理链成熟**：`EffectComposer` + `RenderPass` + `UnrealBloomPass` + `OutputPass`，可叠加 LUT 调色、胶片颗粒、暗角、景深、SMAA/FXAA。来源：[Three.js 后期处理合成详解](https://juejin.cn/post/7599963665040130098)、[Three.js 电影级调色](https://juejin.cn/post/7612495518645026867)、[UnrealBloomPass 教程](https://www.shanebrumback.com/tutorials/how-to-add-threejs-bloom-glow.html)
4. **AI 视频工作流趋势是「3D 产出空间控制信号 + 视频模型出片」**：用 Blender/3D 产出深度图、线稿、相机轨迹作为控制信号，再交给视频模型生成风格化镜头，解决纯文生视频的镜头漂移与空间不一致。来源：[Blender + Higgsfield 可控 AI 电影工作流](https://blog.csdn.net/weixin_34357887/article/details/91935827)、[3D 画布 + 关键帧可控短片](https://blog.csdn.net/weixin_29053067/article/details/167461395)、[AI 视频创作工作流实战（百度开发者）](https://developer.baidu.com/article/detail.html?id=11481191)、[AI 视频创作智能体 LuxReal（3D 片场）](https://baike.baidu.com/item/AI视频创作智能体/69288729)
5. **仓库内已有可复用能力**：`baidu-image-gen`（概念图/贴图）、`baidu-video-gen`（文案/图片→短视频）、`baidu-text-to-speech`（旁白）、`baidu-text-video`、视觉理解 `view_image`（画面质检）。

---

## 四、优化方案（按优先级）

### P0 · 零新依赖，立刻可做（收益最大）

| # | 事项 | 做什么 | 验收口径 | 估算工作量 |
| --- | --- | --- | --- | --- |
| 1 | **后期处理链** | 在 `scene-runtime.ts` 接入 `EffectComposer`（RenderPass → UnrealBloomPass → BokehPass 景深 → LUTPass/FilmPass → OutputPass + SMAA/FXAA），规范新增 `render.post` 声明；预览与无头导出同源生效 | 同场景开/关后期各出一帧，差异可观测；逐帧导出仍确定 | 3–5 天 |
| 2 | **相机可动画** | 把 camera 纳入轨道目标（`camera.position/target/fov`），提供 orbit/dolly/crane/手持抖动预设 | `setTime(t)` 不同 t 相机位姿变化；导出帧运镜连续 | 2–3 天 |
| 3 | **多镜头与剪辑** | 规范新增 `shots[]`（相机、时长、转场）；导出逐镜头帧并用现有 ffmpeg 拼接（xfade/drawtext 字幕） | 一次调用产出多镜头成片与分镜帧 | 3–5 天 |
| 4 | **氛围：雾/光束/粒子** | `scene.fog`（指数雾）、加法混合光束面片、声明式粒子（`THREE.Points`，按 t 确定性求值） | 自检新增雾浓度/粒子数统计；帧可复现 | 3–5 天 |
| 5 | **HDRI 环境** | `render.environment: 'hdr'` + `HDRLoader`，资产放 `.3d/env/` | 带 HDRI 与棚拍环境各出一帧对比 | 1–2 天 |
| 6 | **画面质检闭环** | 导出关键帧缩略图 → Agent `view_image` 多模态复核，把「像不像科幻大片」变成可迭代循环 | 每轮渲染自动附关键帧与质检结论 | 2 天 |

> 风险提示：后期处理会显著增加每帧耗时（导出变慢）；`FilmPass` 等噪点类 pass 必须按时间 `t` 播种，否则破坏「同一 t 同一帧」的确定性铁律。

### P1 · 需安装 Blender（资产与画质上限）

| # | 事项 | 依赖 | 说明 |
| --- | --- | --- | --- |
| 7 | **Blender 无头桥** | 本机装 Blender | 三个薄工具即可起步：`blender_info`（探测版本/引擎）、`blender_run_python`（bpy 建模/烘焙/渲染）、`blender_convert`（格式转换/压缩）。优先参考无 addon、每次调用独立进程的 `@three-ws/blender-mcp` 形态，避免常驻 GUI 依赖 |
| 8 | **资产管线** | 同上 + 可选联网 | 启用 DRACO/KTX2/Meshopt 解码（addons 已带），接 Poly Haven CC0（HDRI/贴图/模型）入库，复用现有 `register_3d_asset` 与 manifest |
| 9 | **路径追踪出片** | Cycles（CPU 可跑） | 关键镜头用 Cycles 渲染换取真实光影；日常预览仍走 three.js |

> 风险提示：Blender 体积数百 MB；Cycles 单帧分钟级；EEVEE 无头需 GL 上下文；第三方 MCP 版本新、质量参差，建议自建薄封装而非整体引入。

### P2 · AI 增强（需外部服务与配额）

| # | 事项 | 依赖 | 说明 |
| --- | --- | --- | --- |
| 10 | **控制信号 + 视频模型** | 视频生成服务 | 导出深度/法线/线稿/相机轨迹作控制信号，交 `baidu-video-gen` 或同类模型生成风格化镜头，解决镜头漂移 |
| 11 | **声音叙事** | TTS 服务 | `baidu-text-to-speech` 旁白 + 现有 cue 音效；音乐生成仍缺，需外部服务或素材库 |
| 12 | **概念图驱动** | 图像生成 | `baidu-image-gen` 出概念图/贴图，再进 3D 布局 |

---

## 五、需要你决策的 3 件事

1. **是否安装 Blender**？决定 P1（建模/烘焙/路径追踪）能否落地；不装则资产只能靠外部 glb 与基础几何体。
2. **是否允许联网拉取 CC0 资产、使用视频/语音生成服务**？决定 P2 与资产丰富度；涉及版权与配额。
3. **本轮实施范围**：只做 P0（零依赖、1–2 周量级、可立即验证），还是 P0+P1 一起排期？

## 六、事实与推测的分界

- **已验证事实**：第一节全部能力/缺口（代码引用计数与文件清单）、本机无 Blender、ffmpeg 位置、three addons 组件清单、Blender CLI 与 MCP 生态（官方文档与包registry页面）。
- **估算/建议**：第四节工作量、优先级排序、组件组合方式——属工程判断，未在本轮实测。
- **待核**：UnrealBloomPass 等在无头 Chromium（SwiftShader/软件 GL）下的性能与画质表现，需实测；Playwright Chromium 在生产离线机的可用性已有回退逻辑但未在本轮验证。

## 七、附：与本任务无关的待办

上一轮「全仓代码检视」因目标切换暂停：4 个只读审查代理的发现清单已落盘（未修复、未提交），需要时可直接接续。
