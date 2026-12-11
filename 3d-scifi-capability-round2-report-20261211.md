# 3D 工具链能力复核（第二轮）：用 Agent 做科幻片到底能做到什么

- 仓库：`D:\web-ide-agent`（server 端 3D 工具链 + Electron 渲染进程 three.js 运行时）
- 时间：2026-12-11 19:48
- 结论一句话：**能做出 60 秒以内、960×540–1280×720 的程序化硬表面科幻概念片（带运镜、转场、字幕、程序化音效），做不到角色表演和写实长片。** 本机 ffmpeg 7.1.1 可用，但**不随安装包分发**——这是能否交付 mp4 的唯一硬门槛。

## 1. 工具全貌（13 个，以代码为准）

`Scene3dTools` 9 个：`create_3d_scene` / `render_3d_preview` / `render_3d_animation` / `render_3d_keyframes` / `render_3d_audio` / `inspect_3d_asset` / `check_3d_asset` / `list_3d_assets` / `register_3d_asset`。
`BlenderTools` 4 个：`get_blender_info` / `run_blender_python` / `render_blender_scene` / `export_blender_glb`。

渲染后端两条，互不重叠：

| 通路 | 引擎 | 用途 | 单帧成本（实测/已知量级） |
|---|---|---|---|
| scene3d | Playwright Chromium + three.js，SwiftShader 软件 WebGL | 预览、关键帧、动画成片 | 720p ≈ **94ms** |
| Blender | Cycles CPU（samples 1–4096，默认 32，**关闭降噪**） | 高质感静帧、自定义 Python 建模 | 720p/32spp ≈ **3.1s** |

## 2. 能力矩阵（对照「科幻片」六个维度）

| 维度 | 评级 | 支持的内容 | 缺的东西 |
|---|---|---|---|
| 渲染质量 | ★★★☆ | ACES 色调映射 + MSAA；Bloom / DOF（可自动对焦）/ SMAA / FXAA / 调色 / 颗粒 / 暗角（需写 `render.post`）；HDR 环境贴图或 RoomEnvironment；雾（Fog/FogExp2）；发光材质、加法混合粒子（≤2 万）、光锥 `beam` | PBR 只有 baseColor 贴图（**无 normal/roughness/metalness/AO**）；无体积光/体积雾散射；无真实 GI；Cycles 关降噪 |
| 镜头与时长 | ★★★★ | 多镜头 `shots[]`（≤24 个，单镜头 ≤120s）；`cut`/`fade`/`dissolve` 转场（ffmpeg `xfade`）；逐镜头相机覆盖；`orbit`/`dolly`/`crane`/`handheld` 运镜预设；相机 `position/target/fov` 轨道；字幕 `subtitles[]`（≤64 条，可烧录 + 另存 SRT） | **全片硬上限 60s**（`Scene3dTools.ts:1042` 直接抛错）；单段渲染 ≤900 帧；**只有一台相机**，无多机位同时渲染 |
| 动画 | ★★★ | 轨道 ≤512：`position`/`rotation`/`scale`/`color`/`opacity`/`emissive`/`emissiveIntensity`/`text`，可带缓动与时间窗 | **无骨骼/蒙皮、无变形动画、无物理/破碎/流体**；无关键帧曲线编辑器（只能写 spec） |
| 后期与编码 | ★★★★ | PNG 序列 → ffmpeg：MP4（libx264 / yuv420p / faststart）+ AAC 192k；WebM（libvpx-vp9 CRF32）+ Opus；APNG（≤120 帧）；MP3；字幕烧录缺 libass 自动回退 | **ffmpeg 不随包分发**（只按名字查 PATH，`Scene3dTools.ts:225/348/390`）；无 ffprobe 校验；无色彩空间/码率高级控制；APNG 无音轨 |
| 音频 | ★★☆ | 纯 TS 合成（零依赖、可复现）：13 种音效（`riser`/`impact`/`whoosh`/`chime`/`beep`…）+ 3 种背景床（`hum`/`pad`/`noise`），立体声 44.1k，可按动画轨道**自动打点** | **不能导入外部音乐/对白**；无 limiter/压缩/ducking；不是配乐，是音效层 |
| 资产与一致性 | ★★★ | `.3d/` 资产库 + manifest（scene/model/texture）、版本号 `-vNN`、`inspect`/`check`（含 GLB 深度检查）、`register` 导入外部 glb/obj/stl | 无材质库/预设共享；无镜头间状态 diff；spec 上限 256KB / 400 对象 / 16 灯，复杂城市夜景必须拆镜头 |

## 3. 硬数字（决定排期的那些）

| 项 | 数值 | 影响 |
|---|---|---|
| 全片时长 | **≤60s** | 科幻「大片」要按 30–60s 概念片定位 |
| 单段帧数 | **≤900** | 30fps 下 30s；要 60s@30fps 必须靠 `shots[]` 分段（每段独立渲染） |
| fps | 1–60 | 24fps 电影感可用 |
| 分辨率 | 64–4096，动画默认 960×540 | 720p 是稳妥档；1080p 帧成本约 ×2.2 |
| 对象 / 灯 / 粒子 / 轨道 | 400 / 16 / 20000 / 512 | 城市级场景需要拆镜头 |
| spec 体积 | 256KB | 大场景要外置 `model` 引用而不是写死几何 |
| 渲染墙钟 | 15min/次；evaluate 120s | 超时中途断，且**无 abortSignal**，取消不掉 |
| 并发 | 全局串行（`runExclusive`） | 不能并行加速，只能排期 |

**成片耗时估算（60s @ 30fps = 1800 帧）**

| 路径 | 计算 | 量级 |
|---|---|---|
| raster 720p | 1800 × 94ms + 编码 | **≈ 3–4 分钟** |
| raster 1080p | 1800 × ~210ms + 编码 | ≈ 7–8 分钟 |
| Cycles 720p/32spp | 1800 × 3.1s | **≈ 93 分钟**（不现实，只用于静帧或极短镜头） |

结论：**主片必须走 raster，Cycles 只用来出「高质感定格」或插几个 2–5 秒的短镜头。**

## 4. 能立刻做的片子长什么样

适合的题材（都在能力圈内）：太空舱内景、飞船编队穿行星环、数据流/全息 UI 走廊、机械装配分解、城市夜景霓虹+雨雾、粒子星云演化、能量核心脉冲。

不建议的题材（能力圈外）：有人物表演的叙事片、写实材质特写（无 PBR 贴图）、真实体积光/爆炸破碎、超过 60 秒的连续叙事、需要外部配乐与对白的成片。

## 5. 制作路线（最小闭环 → 提升）

**闭环 A：30 秒可用成片（今天就能跑完）**

1. `create_3d_scene`（`render:true`）→ 落 `.3d/scenes/<slug>.scene3d.json` + 首帧 PNG。
2. `check_3d_asset` → `render_3d_keyframes`（count 6–12）→ **逐张 `view_image` 审画面**：主体是否在框内、曝光、构图。
3. 按审片结果改 spec：`camera.autoFrame`、`render.post`（Bloom strength/threshold、DOF focus/aperture）、雾密度、`environmentIntensity`、曝光。
4. 加 `shots[]`（4–6 个镜头，总时长 ≤30s）+ `subtitles[]` + `audio`（`bed:hum` + `riser`/`impact` 打点）。
5. `render_3d_animation`（`width:1280,height:720,fps:30,format:mp4`）→ 出 `animation.mp4` + `animation.wav` + `subtitles.srt`。
6. 验收：`ffprobe` 查时长/分辨率/帧率；再从 mp4 抽 3 帧 `view_image`；试听 wav（看 peakDB 是否削波）。

**提升 B：加质感（+30–60 分钟）**

- 用 `render_blender_scene`（Cycles，samples 128–256，720p）出 2–3 张关键静帧，作为片头定格或转场插入帧。
- 用 `export_blender_glb` + `register_3d_asset` 把 Blender 里搭的硬表面模型导进资产库，spec 里用 `model` 对象引用（省 spec 体积）。

**提升 C：加叙事（受限）**

- 字幕 + 音效节奏可以做「预告片式」叙事；角色表演不行——没有骨骼动画。

## 6. 阻断与风险（按严重度）

1. **ffmpeg 不在安装包里**（P0，交付级）：本机有 7.1.1，但生产机若没有，`video:true` 会静默降级成 PNG/APNG/WAV——用户以为出了片，实际只有帧序列。开工前必须先 `ffmpeg -version` 确认目标机。
2. **无 abortSignal**（P1）：`render_3d_animation` 一旦开跑（最多 15 分钟）无法取消，只能等；且全局串行，期间所有 3D 请求排队。
3. **60s / 900 帧 / 24 镜头三重上限**（P1，设计级）：任何"再长一点"的需求都只能靠分集或多镜头拆分，不能单片突破。
4. **无 PBR 贴图 + Cycles 关降噪**（P2，质感级）：金属/塑料以外的材质表现有限，写实感靠灯光与 Bloom 撑。
5. **bpy venv 不随包**（P2，环境级）：目标机没装 `tools/blender-venv` 时，Blender 四个工具报 `BLENDER_UNAVAILABLE`，raster 与纯 JS glb 不受影响。
6. **scene-runtime 改动需重建**（流程坑）：改 `client/src/three/**` 后必须 `npm run build:scene-runtime`，否则渲染用的是旧运行时。

## 7. 开工前检查清单（三条命令）

1. `ffmpeg -version` —— 目标机能否出 mp4。
2. `.3d/` 目录是否存在（当前**为空**，资产库要自己建）。
3. 是否要 Blender 质感镜头：`get_blender_info`（静态）→ 若要真跑，确认 `tools/blender-venv` 已安装。

## 8. 一句话建议

按 **45–60 秒、720p、30fps、raster 主片 + Cycles 定格** 来立项；剧本先按「无人物、靠环境与运镜叙事」写。这条路线今天就能跑通全流程，全片渲染 3–4 分钟，迭代成本低到可以反复试镜头。