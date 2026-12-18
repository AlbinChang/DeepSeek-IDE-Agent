# 3D 场景与资产集成

> 状态：v1.5（2026-12，新增 Blender 动画序列渲染、真人资产导入、骨骼/形态键 GLB 导出、降噪/自适应/运动模糊/色彩管理、人台配方与性能回归）· 作用域：Electron 桌面端 + Agent 工具链
> 代码入口：[scene-runtime.ts](../client/src/three/scene-runtime.ts) · [Scene3dTools.ts](../server/src/tools/Scene3dTools.ts) · [glsl.ts](../server/src/scene3d/glsl.ts) · [Model3DPreview.tsx](../client/src/components/Model3DPreview.tsx)

## 1. 目标与边界

给 IDE 增加一条"可自检"的 3D 生产线：AI 写声明式场景 → 无头渲染出图/出帧 → 读像素/几何统计 → 迭代，直到交付。

| 能力 | v1.1 提供 | 不提供 |
| --- | --- | --- |
| 场景建模 | `scene3d/v1` JSON：基础几何体、`water` 水面、`instances` 实例化、`mesh` 原始三角网格、数据基元（`bars`/`graph`/`text`/`line`）、分组、模型引用、PBR/物理材质、灯光、相机、程序化天空/云层 | 布尔建模、雕刻、绑定、IK |
| 运行时着色 | 标准/物理 PBR + 多通道贴图与 UV 变换；`material.shader` 自定义 GLSL（文件/内联，three `ShaderMaterial`）：`uTime`/`uResolution`/`uAspect`/`uEnvMap`/`uEnvIntensity`/`uSunDirection`/`uSunColor`/`uFogColor`/`uFogDensity`、uniform 类型推断、`sampler2D`、轨道驱动、编译错误回报 | `#version`/GLSL3、`out vec4`、几何/计算着色器 |
| 后期渲染 | Render/SSR → GTAO → Bloom → DOF → 线性自定义 pass → OutputPass → 调色/颗粒/暗角 → 显示空间自定义 pass → SMAA/FXAA；`render.post.passes` 支持任意 GLSL 全屏后期（可做体积光/镜头/风格化） | 路径追踪/光追硬件加速 |
| 动画 | 时间轴关键帧（位置/旋转/缩放/颜色/透明度/自发光/文字）+ 对象级程序化动效（spin/bob/pulse）+ 粒子/光束，`setTime(t)` 确定性求值；单次导出 600s/14400 帧 | 骨骼动画编辑、刚体/流体物理仿真 |
| 资产导入 | `.glb/.gltf/.obj/.stl`、程序化 `.glb`/`mesh`/`instances`、PNG/JPG/WebP/KTX2/HDR/EXR 贴图、`.hdr/.exr` 环境、三角面/包围盒/动画统计与归档 | Draco/Meshopt/BasisU 解码 |
| 预览 | IDE 内可交互 3D 视口（含时间轴播放/拖动）+ Playwright 无头 PNG（GPU 硬件加速，双显卡优先独显） | 实时协作、AR/VR |
| 导出 | PNG 单帧、逐帧 PNG 序列、APNG、MP4/WebM（WebCodecs H.264 10× 快速通道/ffmpeg，含 AAC/Opus 音轨）、WAV/MP3 音轨、多镜头 shots 与字幕火烧录 | 多机位实时切换导播 |
| 音效 | 声明式 `audio`：12 种预设音效 + 自定义 `tone`、程序化氛围配乐/铺底/环境 bed、按时间轴自动推导音效（`auto`）、确定性 WAV 合成、MP4/WebM 混流 | 外部采样器/音色库、语音合成、商业音乐生成 |
| 资产治理 | `.3d/` 目录约定、`manifest.json`、哈希去重、缺失检测 | 资产版本控制系统（依赖 Git） |
| AI 自检 | 三角面、draw call、包围盒、像素覆盖率、平均亮度、动画覆盖率区间 | 语义理解画面内容（需多模态模型） |

**分工原则（非限制）**：重资产（雕刻/绑定/高模）可交给 Blender 等 DCC 产出 `.glb`，但 scene3d 也原生支持 `mesh`/`instances`/`water`、PBR 物理材质、真实 IBL/HDRI、阴影、GTAO/SSR 与自定义 GLSL 后期；大模型可以直接在工具内完成从几何到镜头后期的照片级搭建，不要以“管线限制”为由放弃真实感目标。

## 2. 设计原则

1. **文本优先**：AI 的主产物是 `.scene3d.json` + `.glb`，不是截图。JSON 可 git diff、可局部改、可校验。
2. **一份运行时，两个消费者**：客户端交互预览与服务端无头截图/逐帧导出共用 `client/src/three/scene-runtime.ts`，避免"预览和截图不一样"。
3. **确定性时间轴**：动画不是"边播边录"，而是 `setTime(t)` 求值——同一 `t` 必然同一帧，预览、单帧、逐帧导出三者一致。
4. **零构建迭代**：场景规范不引入运行时依赖；`create_3d_scene` 校验后直接落盘，客户端打开即看。
5. **最小依赖**：3D 只引入 `three`；APNG 由内置编码器封装（复用 PNG 的 IDAT，不重新压缩），音效由内置合成器直接产出 WAV（不引 AudioContext / 原生音频库），MP4/WebM 仅在检测到 ffmpeg 时启用。
6. **可观测**：每次渲染返回几何与像素统计，动画还返回覆盖率区间，音轨返回 cue 数/峰值/RMS/削波，让纯文本模型也能判断"画面是不是空的、声音有没有真的出来"。

## 3. 架构

```text
┌──────────────────────────── Client (Electron Renderer) ────────────────────────────┐
│ FileEditor ── viewMode: 3d ──> Model3DPreview (lazy)                                │
│                                   │  scene3d JSON / readFileBinary(IPC)             │
│                                   ▼                                                 │
│                        client/src/three/scene-runtime.ts  ◄── 唯一渲染实现          │
│                        three.js + OrbitControls + GLTF/OBJ/STL Loader               │
│                        Data primitives (bars/graph/text/line) + Timeline (setTime)  │
└───────────────────────────────────▲─────────────────────────────────────────────────┘
                                    │ 同一份 TS 源码，两种打包
        ┌───────────────────────────┴────────────────────────────┐
        │ Vite (ESM, 交互)                                        │ esbuild (IIFE, 无头)
        │                                                         ▼
        │                                    electron/dist/three/scene-runtime.js
        │                                    extraResources → resources/three/
        │                                                         │
┌───────┴──────────────── Server (Electron Main / Worker) ─────────┴──────────────────┐
│ Scene3dTools (10 个原子工具)                                                        │
│   ├─ spec.ts            校验/归一化/引用收集/三角面估算/时间轴校验/GLSL 材质校验      │
│   ├─ glsl.ts            GLSL 静态分析（入口/输出/varying/uniform）与 scene 着色器检查 │
│   ├─ assetInspector.ts  GLB 容器解析、glTF 节点 TRS 世界包围盒、OBJ/STL/GLSL 统计     │
│   ├─ assetChecker.ts    静态编译检查（缓冲/索引/节点环/动画/蒙皮/贴图/GLSL/manifest） │
│   ├─ manifest.ts        .3d 骨架、manifest 读写、哈希、缺失检测                      │
│   ├─ apng.ts            PNG 序列 → APNG（复用 IDAT，零依赖）                        │
│   ├─ audio.ts           声明式音效 → 确定性 PCM → WAV（零依赖）                     │
│   └─ previewRenderer.ts Playwright Chromium + 临时 HTTP 服务（随机端口 + token）     │
└─────────────────────────────────────────────────────────────────────────────────────┘
                                    │
                              .3d/ 资产目录（工作区）
```

### 3.1 场景规范（scene3d/v1）

```json
{
  "schema": "scene3d/v1",
  "name": "product-console",
  "background": "#0d1117",
  "camera": { "position": [3, 2, 5], "target": [0, 0.8, 0], "fov": 40, "autoFrame": true },
  "render": { "shadows": true, "grid": true, "axes": false, "environment": "studio", "exposure": 1 },
  "lights": [
    { "type": "directional", "position": [5, 8, 4], "intensity": 2.4, "castShadow": true },
    { "type": "ambient", "intensity": 0.25 }
  ],
  "objects": [
    { "type": "box", "size": [1.2, 0.6, 0.8], "position": [0, 0.3, 0], "material": { "color": "#4f9cff" } },
    { "type": "model", "src": "../models/robot-arm.glb", "position": [1.6, 0, 0] }
  ]
}
```

- 单位米、Y 轴向上、`rotation` 为**角度制**。
- 对象类型：`box` `sphere` `cylinder` `cone` `torus` `torusKnot` `plane` `ring` `capsule` `text` `line` `bars` `graph` `model` `group` `particles` `beam` `water` `instances` `mesh`。
  - `water`：平面镜像反射水面（`width/height` + `water{deepColor,shallowColor,reflection,waveScale,waveHeight,waveSpeed,distortion,glint,glintColor,opacity,fresnelPower,roughness,reflectionResolution}`），始终水平朝上（`rotation.x` 被忽略，兼容按 plane 习惯写 `-90`；`rotation.y/z` 仍作偏航/滚转），真实渲染倒影/波浪/菲涅尔/日辉。
  - `instances`：同几何海量实例（`geometry: box|sphere|cylinder|cone|capsule|plane|ring|torus` + 原语尺寸 + `positions/rotations/scales` + `material`），适合城市楼群/植被/路灯。
  - `mesh`：原始三角网格（`vertices` 展平坐标 + 可选 `indices/normals/uvs/colors` + `material`），可直接生成任意程序化建筑/桥梁/地形，不依赖 Blender。
- 数据基元（算法可视化主力，详见 3.1.1）：`bars`（数组柱状）、`graph`（节点-连线）、`text`（billboard 文字）、`line`（折线/管道）。
- 材质按 PBR：`color metalness roughness emissive emissiveIntensity opacity transparent wireframe flatShading side`；多通道贴图 `map normalMap roughnessMap metalnessMap aoMap emissiveMap alphaMap bumpMap clearcoatNormalMap transmissionMap thicknessMap`（UV 变换 `mapRepeat/mapOffset/mapRotation`、`normalScale/clearcoatNormalScale/aoMapIntensity/envMapIntensity/textureAnisotropy`）；物理材质扩展 `clearcoat clearcoatRoughness transmission thickness ior specularIntensity specularColor anisotropy anisotropyRotation dispersion iridescence iridescenceIOR iridescenceThicknessRange sheen sheenRoughness sheenColor attenuation*`；或用 `material.shader` 挂 GLSL 自定义着色器（详见 3.1.4）。灯光支持 `ambient directional point spot hemisphere` 与逐灯阴影参数。
- 未给 `camera.position` 时按包围盒自动取景；`autoFrame: true` 强制。
- 顶层字段：`schema` `name` `description` `background` `camera` `render` `lights` `objects` `animation` `audio`。
- 相对引用以**场景文件所在目录**为基准（`../models/x.glb`、`../shaders/x.frag.glsl`、`../textures/env.hdr`）。
- 上限（已为大场景/照片级资产放宽）：4000 个对象、64 盏灯、32 层嵌套、2MB JSON、单材质 ≤256 个 uniform、单个 GLSL ≤256KB、5 万实例、20 万原始网格顶点、16 个自定义后期 pass；超出在写入前报错。

校验器给出 `objects[2].radius` 这类精确路径与修复建议，模型可一次改对。

### 3.1.1 数据基元

| 类型 | 关键字段 | 生成的对象名（动画 target 用） |
| --- | --- | --- |
| `bars` | `values`（≤256）`barWidth` `gap` `maxHeight` `axis: x\|z` `highlight` `highlightColor` `labels` `labelSize` `labelColor` | `<name>[i]` |
| `graph` | `nodes:[{id,label,position,radius,color}]` `edges:[[from,to]]` `edgeColor` `edgeWidth` `nodeColor` `labels` `labelSize` | `node-<id>` / `node-<index>`、`edge-<index>` |
| `text` | `text`（支持 `\n`）`size`（世界高度）`color` `background` `align` `billboard` `padding` | `<name>` |
| `line` | `points`（≥2）`width`（>0 渲染为管道）`closed` | `<name>` |

`bars` 柱高按 `maxHeight / max(|values|)` 归一化，负值向下；`labels:true` 在柱顶生成数值标签。`graph` 节点默认带标签，`edgeWidth:0` 用细线。`text` 默认 billboard 面向相机，每个标签一张 canvas 贴图（>64 个标签会告警）。

### 3.1.2 时间轴（animation）

```json
"animation": {
  "duration": 6, "fps": 30, "loop": true,
  "tracks": [
    { "target": "arr[0]", "property": "position.x", "keys": [[0, -1.5], [1, 1.5]], "ease": "inOut" },
    { "target": "arr[0]", "property": "color", "keys": [[0, "#3b82f6"], [1, "#f59e0b"], [1.6, "#3b82f6"]], "ease": "step" },
    { "target": "caption", "property": "text", "keys": [[0, "Step 1"], [2, "Step 2"]], "ease": "step" }
  ]
}
```

- `property` ∈ `position rotation scale color opacity emissive emissiveIntensity text`；前三个支持 `.x/.y/.z`。
- `keys` 为 `[秒, 值]`，时间递增；值的类型由 property 决定（Vec3 / number / 颜色字符串 / 字符串）。
- `ease` ∈ `linear in out inOut step`：**步骤切换用 `step`**（保持上一状态到下一个关键帧），过渡用 `inOut`。
- `mode` ∈ `absolute`（覆盖基准值，默认）/ `offset`（在基准值上叠加）。
- 对象级动效（无需关键帧）：`animate: { spin: 90 | {axis,speed}, bob: {amplitude,period}, pulse: {amplitude,period} }`，在所有轨道之后叠加。
- 上限：`duration` ≤600s、单场景 ≤512 条轨道、单轨道 ≤2000 关键帧。

时间轴由运行时 `evaluate(t)` 求值：先恢复基准变换/材质，再按顺序应用轨道，最后叠加程序化动效。因此 `setTime(t)` 是纯函数式的——预览、单帧、逐帧导出完全一致。

### 3.1.3 音效（audio）

音效是场景的一部分，与关键帧同样可 diff、可校验、可复现。cue 的 `at` 是**场景时间轴绝对秒**，导出 `from`/`to` 片段时自动裁切并平移。

```json
"audio": {
  "master": 0.8,
  "sampleRate": 44100,
  "bed": { "sound": "music", "gain": 0.06 },
  "cues": [
    { "at": 0.4, "sound": "pop", "gain": 0.8, "pan": -0.3 },
    { "at": 1.2, "sound": "whoosh", "gain": 0.6, "duration": 0.6 },
    { "at": 2.4, "sound": "success", "pitch": 1.1 },
    { "at": 3.0, "sound": "tone", "wave": "saw", "freq": 220, "toFreq": 880, "duration": 0.4, "noise": 0.1,
      "filter": { "type": "lowpass", "freq": 1200, "toFreq": 400 } }
  ]
}
```

- 预设音效：`click`（点击）`tick`（刻度/文字切换）`pop`（气泡/颜色变化）`beep` `boop` `whoosh`（扫过/位移）`swoosh` `chime`（提示铃）`success`（上行三音）`error`（下行两音）`impact`（重击）`riser`（渐强）；`tone` 为自定义音色。
- cue 字段：`at`（必填）`sound`（必填）`gain`（0–2）`pan`（-1…1）`pitch`（0.1–8）`duration`（0.01–10）；`tone` 额外支持 `wave`（sine/square/triangle/saw）`freq` `toFreq` `attack` `decay` `release` `noise` `filter{type,freq,toFreq,q}`。
- `bed`：`music`（默认，D 大调氛围配乐：和声进行 + 立体声铺底 + 低音 + 钟琴动机 + 延迟空间）、`pad`（纯和弦铺底，适合旁白下垫乐）、`hum`（低频嗡鸣）、`noise`（立体声环境噪声）；也可写 `{ "sound": "music", "gain": 0.06 }`。`bed` 按场景绝对时间推进，分段导出 `from/to` 不会每次重播开场。
- `auto: true`：cues 为空时按时间轴推导音效提示——文字轨 `tick`、颜色/自发光 `pop`、透明度 `tick`、位移/旋转/缩放落点 `whoosh`，最多 64 个、最小间隔 80ms；它是音效节拍，不是背景音乐，需要配乐请加 `"bed": "music"`。
- `master` 总音量、`sampleRate` 采样率（8000–96000，默认 44100）、`normalize` 峰值归一化到 -1dBFS。
- 上限：单场景 ≤256 个 cue；音轨长度与导出片段一致（单次 ≤600s）。
- **确定性**：噪声用固定种子 PRNG，同一配置两次导出字节一致；WAV 为 16-bit PCM 立体声。
- APNG 容器不支持音轨：需要有声交付时用 MP4/WebM（或单独交付 WAV + APNG/帧序列）。

### 3.1.4 自定义着色器（GLSL）

Blender 产出复杂几何/UV/烘焙 `.glb` 后，运行时特效（全息、扫描线、能量护盾、水面、溶解、卡通描边等）交给 GLSL 自定义材质。Agent 先用 `create_3d_shader` 写 `.3d/shaders/<slug>.vert.glsl` + `.frag.glsl`（写前静态校验并登记 manifest），再在场景对象上挂 `material.shader`。

```json
{
  "type": "model",
  "src": "../models/robot.glb",
  "material": {
    "shader": {
      "vertex": "../shaders/holo.vert.glsl",
      "fragment": "../shaders/holo.frag.glsl",
      "uniforms": {
        "uColor": "#4f9cff",
        "uSpeed": 1.2,
        "uMap": "../textures/scan.png",
        "uMapLinear": { "type": "sampler2D", "value": "../textures/noise.png", "colorSpace": "linear" }
      },
      "blending": "additive",
      "depthWrite": false,
      "transparent": true
    },
    "side": "double"
  }
}
```

- 源码二选一：`vertex`/`fragment` 为相对场景文件的 `.glsl` 路径（推荐）；或 `vertexSource`/`fragmentSource` 内联源码（单个 ≤256KB）。文件名推荐 `<slug>.vert.glsl` / `<slug>.frag.glsl`，`check_3d_asset` 与 `inspect_3d_asset` 按扩展名识别阶段。
- **GLSL 约定**：运行时按 three `ShaderMaterial`（GLSL ES 1.00 风格，three 自动转 WebGL2）编译：不写 `#version`；顶点写 `gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);`；片元写 `gl_FragColor = vec4(...)`；阶段间用 `varying`；片元不要 `out vec4`/`in`；不要重复声明 three 注入的 `position/normal/uv` 与 `modelMatrix/modelViewMatrix/projectionMatrix/viewMatrix/normalMatrix/cameraPosition`。
- **内置 uniform**（运行时自动更新，不需要在 `uniforms` 中传值）：
  - `uTime` (`float`)：场景时间轴秒；逐帧导出由 `setTime(t)` 求值，同一 `t` 同一帧。
  - `uResolution` (`vec2`)：当前 drawing buffer 像素尺寸；`uAspect` (`float`)：宽高比。
  - `uEnvMap` (`sampler2D`) + `uEnvIntensity` (`float`)：当前 HDR 或程序化等距柱状环境贴图与强度；用 `equirectUv(reflect(-V, N))` 采样即可获得真实环境反射。
  - `uSunDirection` (`vec3`)、`uSunColor` (`vec3`)、`uFogColor` (`vec3`)、`uFogDensity` (`float`)：场景主光方向/颜色与雾参数。
  - 若声明 `uOpacity`，初始值取材质/着色器 opacity，并跟随 `opacity` 轨道更新。
- **自定义 uniform**：按 GLSL 声明类型从 JSON 转换：`float/int/uint/bool`、`vec2/3/4`（支持数组；`vec3/vec4` 支持颜色字符串，sRGB→线性）、`ivec*/bvec*`、`mat2/3/4`（4/9/16 数值数组）、数组（`uniform float uArr[4]`）、`sampler2D`（贴图路径或 `data:` URL；默认 sRGB，可用 `{ type:"sampler2D", value, colorSpace:"linear" }`）。也可写 `{ "type": "vec3", "value": [...] }` 显式指定，与声明不一致会被 `check_3d_asset` 拦截。
- **材质选项**：`blending` (`normal|additive|subtractive|multiply`)、`depthWrite`、`depthTest`、`transparent`、`wireframe`、`opacity`；`side` 写在外层 `material.side`。存在 `shader` 时忽略 PBR 字段。
- **轨道联动**：时间轴 `color`/`emissive`/`opacity`/`emissiveIntensity` 轨道会同步写入同名 uniform `uColor`/`uEmissive`/`uOpacity`/`uEmissiveIntensity`（需在 GLSL 中声明），使着色器材质也能参与确定性动画。
- **色彩空间**：片元在 `gl_FragColor = ...` 之后包含 `#include <tonemapping_fragment>` 与 `#include <colorspace_fragment>` 才会匹配场景的色调映射（`aces`/`agx` 等）+ sRGB 输出；否则输出会偏暗。
- **静态与运行时校验**：`create_3d_shader` / `create_3d_scene` / `render_*` 写前与渲染前做 GLSL 静态检查（入口/输出/varying 一致性/uniform 类型/禁止 `#version`/文件与贴图引用）；真实 WebGL 编译/链接错误由 `renderer.debug.onShaderError` 捕获，经 `stats.shaderErrors` 回到 `render_3d_preview` / `render_3d_animation` 返回值（`⚠ 着色器编译/链接失败…`）。
- 限制：单个 shader ≤256KB、单材质 ≤256 个 uniform、采样器仅 `sampler2D`；不支持 `#version`/`out vec4`/几何或计算着色器。自定义后处理已支持 `render.post.passes`（见 3.2），不再局限于预设后期。

### 3.2 渲染运行时

`createPreview(canvas, spec, options)` 返回句柄：
`resize / renderOnce / resetView / setWireframe / setGrid / setAutoRotate / snapshot / stats / pixelStats / setTime / play / pause / isPlaying / time / duration / setLoop / animation / dispose`。

- 渲染设置：sRGB 输出、可配置色调映射（`render.toneMapping`: `aces | agx | reinhard | cineon | linear | none`，默认 ACES）、可配置阴影过滤（`render.shadowType`）、`preserveDrawingBuffer`。
- 环境：默认 `studio`（`RoomEnvironment`）或 `none`；支持 `hdr`（`.hdr/.exr`）、`sky`（需配 `render.sky`，由物理天空实时 PMREM 生成 IBL，金属/玻璃可反射真实天空）与零外部资源的程序化 IBL 预设 `city | day | dawn | golden | night | overcast`（可配 `environmentIntensity` / `environmentBackground`）。`uEnvMap` 等距柱状贴图由 `hdr` / 程序化预设提供，`environment:"sky"` 时 PBR 材质经 `scene.environment` 获得天空 IBL。
- 写实能力：`MeshPhysicalMaterial`（清漆/透射/厚度/IOR/虹彩/织物/各向异性/色散/衰减）、多通道 PBR 贴图与 UV 变换、`render.sky` 物理天空（three.js Sky）、`render.clouds` 程序化体积云天穹、`water` 平面镜像反射水面、`mesh` 原始三角网格、`instances` 实例化几何、`hemisphere` 光源、阴影相机按网格尺寸中位数剔除天空球/超大地面离群值，避免 4K 场景阴影分辨率被拉爆。
- 高级后期：`render.post.ao`（GTAO 屏幕空间环境光遮蔽）、`render.post.ssr`（SSR 屏幕空间反射，可替代 RenderPass 渲染全场景）、`render.post.bloom`（在 OutputPass 之后的显示空间计算，阈值 0.8–0.95；避免线性 HDR 物理天空/HDRI 整片过阈值泛白）、`render.post.passes`（自定义 GLSL 全屏后期，支持文件/内联、uniform、`linear` 开关；内置 `tDiffuse/uTime/uResolution/uAspect`）。顺序：Render/SSR → GTAO → DOF → 线性自定义 pass → OutputPass → Bloom → 调色 → 显示空间自定义 pass → AA。
- 默认三点光（主光 + 补光 + 半球光）；显式 `lights[]` 时按配置构建，阴影参数可逐灯覆盖（mapSize/bias/normalBias/radius/cameraSize）。
- `material.shader` 编译为 `THREE.ShaderMaterial`：按需 `fetch` `.glsl`、加载 `sampler2D` 贴图、按声明类型初始化 uniform；`frameUpdaters` 每帧写入 `uTime`/`uResolution`/`uAspect`，并自动绑定 `uEnvMap`（HDR/程序化等距柱状环境贴图）、`uEnvIntensity`、`uSunDirection`、`uSunColor`、`uFogColor`、`uFogDensity`；`stats` 增加 `shaders` 与 `shaderErrors`。自定义 shader 只需声明这些 uniform 即可获得真实环境反射与场景大气，不再局限于手算假反射。
- 无头模式 `renderPreview()`：加载完成后按 `options.time` 求值并渲染一帧，读回帧缓冲计算覆盖率与亮度。
- 通过 `options.resolveUrl` 解耦资源加载：客户端走 IPC → blob URL；无头端走临时 HTTP（`.glsl` 以 `text/plain` 提供）。

### 3.3 客户端查看器

- `FileEditor` 新增 `viewMode: '3d'`：`.glb/.gltf/.obj/.stl` 与 `.scene3d.json` 默认进 3D 视口；文本型（gltf/obj/scene3d）可切回编辑器。
- `Model3DPreview` 懒加载（three 只在打开 3D 文件时进入包）。
- `.gltf` 外链 `.bin`/贴图在客户端先内联为 blob URL，避免 blob 基址解析失败。
- 工具栏：网格、线框、自动旋转、重置视角、导出 PNG；左下角显示三角面/网格数/draw call/包围盒。
- 场景带 `animation` 时右下角出现时间轴：播放/暂停、拖动定位任意时刻、循环开关；导出 PNG 取当前时刻。
- 监听 `ui:file:changed`：Agent 覆写二进制模型后自动重载。
- 视口只负责画面（`setTime` 确定性求值）；音效在导出阶段合成，试听请打开 `render_3d_audio` 生成的 WAV，或播放导出的 MP4/WebM。

### 3.4 无头预渲染

1. 启动 `127.0.0.1:0` 进程内 HTTP 服务：
   - `/` 或 `/preview.html` 预览 HTML；`/runtime.js` 预构建 IIFE
   - `/s/<token>/<path>` 工作区文件（每次渲染随机 token，禁止目录穿越）
   - `POST /__scene3d/video?token=<token>&segment=N` 接收浏览器 WebCodecs 编码的 H.264 分段（校验 token/段号，单请求上限 512MB）
2. Playwright 优先完整 Chromium（GPU 硬件加速，带 `--force_high_performance_gpu` 优先独显、禁用后台节流），缺失时回退系统 Chrome/Edge；页面只加载一次并跨渲染复用。
3. `render_3d_preview`：`page.screenshot()` → PNG；读取页面回报的 `stats` / `pixelStats`。
4. `render_3d_animation` 默认旧路径：页面暴露 `setTime(t)` / `capture()` / `pixelStatsAt(t)`，逐帧 `setTime+toDataURL` 取 PNG，Node 本地封 APNG，再由 ffmpeg 编码 MP4/WebM。
5. **WebCodecs 快速视频通道**（`frames:false, apng:false, video:true`）：页面把帧区间切成 1–4 个连续段，各段独立 `VideoEncoder`（H.264 Annex B，4K 自动选 Level 5.1），按段并行渲染+编码并 POST 分片；Node 拼接裸流后用 ffmpeg `-c:v copy` 无损封装 MP4（可选 AAC 混音），跳过 PNG/base64/磁盘中转与二次 H.264 编码。
6. 关闭浏览器与服务；渲染任务串行化，避免并发拉起多个 Chromium。
6. 工作区文件只在该次渲染的生命周期内可读（随机端口 + token + 进程内服务）；页面通过 Playwright 路由拦截，只允许访问本次服务与 `data:`/`blob:` 资源，防止模型内嵌 URL 发起外部请求。

### 3.5 Agent 工具

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `create_3d_scene` | 校验并写入 `.3d/scenes/<slug>.scene3d.json`，建档，默认渲染；会先检查 `material.shader` 引用与 GLSL | `name` `spec` `render` `width` `height` `tags` |
| `create_3d_shader` | 校验并写入 `.3d/shaders/<slug>.vert.glsl` + `.frag.glsl`，登记 manifest，返回可粘贴的 `material` 片段 | `name` `vertexSource` `fragmentSource` `vertex` `fragment` `uniforms` `description` `tags` |
| `check_3d_asset` | 静态编译检查（不渲染）：规范/引用/缓冲/索引/节点环/动画/蒙皮/贴图/GLSL 源码与 uniform/manifest；支持目录体检与写入前 content 预检（scene3d/gltf/obj/glsl） | `path` `content` `format` `stage` `deep` `strict` `maxIssues` |
| `render_3d_preview` | 场景/模型 → PNG，返回几何与像素统计；`time` 可定格动画任意时刻 | `path` `width` `height` `output` `background` `time` |
| `render_3d_animation` | 场景时间轴 → 逐帧 PNG + APNG + 音轨；`frames:false` 走 WebCodecs 快速视频通道直出 MP4 + AAC；WebM/旧路径走 ffmpeg，返回覆盖率区间、编码耗时与音轨统计 | `path` `width` `height` `fps` `from` `to` `frames` `apng` `video` `audio` `sampleRate` `bitrate` `encoders` `format` `output` |
| `render_3d_keyframes` | 抽取关键帧缩略图供 `view_image` 质检；有 `shots[]` 时每个镜头取中点并套用镜头相机 | `path` `count` `width` `height` `output` |
| `render_3d_audio` | 场景 `audio` 配置 → WAV（`format=mp3` 需 ffmpeg），返回 cue 数/峰值/RMS/削波 | `path` `output` `format` `from` `to` `auto` `sampleRate` |
| `inspect_3d_asset` | glb/gltf 节点、三角面、材质、动画、世界包围盒；obj/stl 统计；scene3d 校验；glsl 阶段/uniform/varying/静态问题 | `path` |
| `list_3d_assets` | manifest 查询（含 `kind=shader`），标记 missing | `kind` `tag` `query` `limit` |
| `register_3d_asset` | 复制进 `.3d` 规范目录（models/textures/scenes/shaders）、哈希、去重（`-vNN`）、登记 | `path` `name` `copy` `tags` |

Workflow 中用独立的 `call: tool` 节点执行 `inspect_3d_asset` / `check_3d_asset` / `list_3d_assets` 及创建、渲染工具；`call: agent` 不挂载工具，只根据这些节点的输出推理。

### 3.5.1 编译检查覆盖范围

`check_3d_asset` 是渲染前的静态闸门，秒级返回 `code + 位置 + 修复建议`：

- **scene3d**：字段规范、引用存在性/越界、贴图头信息、零灯光、相机重合/在包围盒内、模型三角面与尺度、总三角面预算。
- **GLSL（独立 `.glsl` 文件、`material.shader` 与 `render.post.passes`）**：`#version` 禁止、缺 `main`/`gl_Position`/`gl_FragColor`、括号不闭合、重复声明全局变量或 three 内置变量、fragment 中 `attribute`/`out vec4`、varying 跨阶段缺失/类型不一致（`GLSL_VARYING_*`）、uniform 声明与默认值类型不匹配（`SCENE3D_SHADER_UNIFORM_TYPE`）、未知 uniform 告警、`sampler2D` 未配贴图告警、着色器/贴图文件缺失、超过 256KB。真实 WebGL 编译/链接结果由渲染返回的 `shaderErrors` 兜底。
- **数据基元**：`bars` 值类型/数量/高亮下标越界、`graph` 节点 id 重复/边端点不存在、`text` 文本与尺寸、`line` 点数与点格式。
- **文字可见性（静态推演，按 960×540 导出口径与相机投影采样整个时间轴）**：文字字形盒出屏 `SCENE3D_TEXT_OFFSCREEN`、画布超 2048px 裁字 `SCENE3D_TEXT_CANVAS_CLAMP`、两条同时可见文字明显相交 `SCENE3D_TEXT_OVERLAP`、被前景不透明几何（含 `scale`/`rotation` 轨道）遮住 `SCENE3D_TEXT_OCCLUDED`、字形投影过小 `SCENE3D_TEXT_TOO_SMALL`；同时统计 `textObjects` / `textSamples`。遮挡按告警处理，其余按错误拦截。
- **时间轴**：`duration/fps` 范围、轨道属性白名单、关键帧时间递增、取值类型（Vec3/数值/颜色/字符串）、`target` 命中检查（未命中给告警）、关键帧超出 `duration`、空动画、导出帧预算（`duration×fps>14400`）、文字标签预算（>64）。
- **音效**：`audio` 字段白名单、音效名枚举、`gain/pan/pitch/duration` 范围、`tone` 必填 `freq`、`wave/filter` 枚举、`bed` 枚举、cue 上限（256）、cue 超出 `animation.duration`、空 cues 未开 `auto` 的静音告警。
- **glTF / GLB**：容器长度与 chunk 对齐、buffer 声明/实际长度、bufferView/accessor 越界、索引越界、退化三角形、POSITION min/max 与实际顶点一致、法线单位化、节点环/多父节点、材质/纹理/采样器引用、动画 output 数量与时间递增、蒙皮 IBM 数量、压缩扩展告警。
- **OBJ**：面索引越界/0 索引、NaN 顶点、退化面、法线单位化、`mtllib` 存在性。
- **STL**：二进制长度、NaN/零面积面、法线绕序。
- **贴图**：PNG/JPEG/WebP/KTX2 头识别、扩展名一致、>2048、非 2 的幂、>5MB。
- **manifest**：重复 id/path、文件缺失、大小/哈希漂移、kind 与目录不一致、预览缺失、`.3d/.temp` 未清理。

`deep:false` 跳过数据级校验（索引范围/包围盒/法线/时间轴/哈希），仅做结构与引用检查。`strict:true` 时只要存在 error 级问题就直接抛错（消息含完整报告），用于 workflow 的 `call: tool` 步骤把检查变成真正的门禁。

### 3.6 动画导出格式

| 产物 | 是否默认 | 依赖 | 用途 |
| --- | --- | --- | --- |
| PNG 序列 `<slug>/frame-0000.png` | 是 | 无 | 二次剪辑、逐帧审查 |
| `animation.apng` | 是（≤120 帧，超出按步长抽帧） | 无（内置编码器） | 浏览器/Electron 直接播放，可循环（不含音轨） |
| `animation.wav` | 场景有音效时 | 无（内置合成器） | 试听、配字幕、外部剪辑；与视频同长同起点 |
| `animation.mp4` / `animation.webm` | 尝试 | 本机 `ffmpeg`（libx264+AAC / libvpx-vp9+Opus） | 课件、PPT、社交平台；默认带音轨 |

APNG 不重新编码：直接把每帧 PNG 的 IDAT 搬到 fdAT，因此体积≈帧大小之和，但对算法演示完全够用。ffmpeg 缺失时工具只给提示，不报错；音轨已单独落成 `animation.wav`，APNG/帧序列仍可直接使用。音频合成不依赖 ffmpeg，`render_3d_audio` 永远可用（MP3 转码才需要 ffmpeg）。部署环境需要开箱即用的视频输出时，在安装包/镜像层放置 ffmpeg 即可（工具按 `PATH` 查找，不绑定具体分发）。

### 3.7 技能与提示词

- `server/src/config/skills/3d-asset/SKILL.md`：路线选择、场景速查、数据基元、时间轴、音效、GLSL 自定义着色器、Blender 真人动画（3.7，含可执行人台模板）、工具顺序、视觉质量、性能预算、Blender 导出清单、高频错误。
- `main-agent.json`：在 `skill_usage_contract` 中补充"3D 产物只进 `.3d/`、先读 `3d-asset`"的约束（不新增常驻条目，保持提示词预算）；能力清单同步。

### 3.8 Blender / bpy 离线渲染与超写实真人动画

`activate_tool_group("blender")` 后可用 6 个工具（bpy 5.2.2 常驻 Python，NDJSON IPC，Cycles CPU 路径追踪，支持 glTF 导入/导出）：

| 工具 | 作用 |
| --- | --- |
| `get_blender_info` | 默认只读 venv 元数据静态探测（毫秒级，不启动 Python）；`runtime:true` 启动 bpy 查真实能力，`probeGpu:true` 额外探测无头 GPU/EEVEE |
| `run_blender_python` | 在沙箱受限的 bpy 进程执行 Python，场景状态跨调用保留（禁止网络/子进程/工作区外写入）；返回 stdout/stderr/returnValue/objectNames/durationMs |
| `render_blender_scene` | 单帧 PNG；支持 `scene` 图元描述或已有 bpy 场景；`frame` 定格动画任意帧；`engine=cycles`（默认）/`raster`（Node 侧 scene3d 光栅，不启动 Python）；`denoise`（默认 true，OIDN）/`adaptive`/`adaptiveThreshold`/`motionBlur`/`motionBlurShutter`/`exposure`/`viewTransform`/`look`/`persistentData`/`filmTransparent` |
| `render_blender_animation` | 按帧区间渲染 `frame-XXXX.png` 序列：`frameStart/frameEnd/frameStep/fps` + 质量参数；返回 `frames/framePattern/durationSec/avgFrameMs/totalBytes/首尾帧`；工具层用本机 ffmpeg concat 封装 MP4（libx264）/WebM（libvpx-vp9），缺失 ffmpeg 仅 warning 并保留 PNG；单次 ≤14400 帧、默认超时 30 分钟 |
| `import_blender_asset` | 导入工作区内 `.glb/.gltf/.fbx/.obj/.stl/.usd`（真人扫描/绑定角色）；可按 `location/rotation/scale` 创建父级 Empty；返回 `meshes/armatures/actions/triangles/hasSkin/hasMorph/bbox` |
| `export_blender_glb` | 导出 GLB；支持 `animations/skins/morph/cameras/lights/yup/frameRange/frameStart/frameEnd/frameStep/forceSampling`（`applyModifiers` 默认 true，bpy 5.2 下形态键仍保留）；返回动画/蒙皮/形态键统计与包围盒；传 `scene` 走纯 JS 静态图元通路（不启动 Python） |

**超写实真人动画链路**：`import_blender_asset`（扫描/绑定角色）或 3.7 程序化人台模板 → `run_blender_python` 配置 PBR 皮肤（SSS/毛孔 bump）、分层眼睛、粒子头发、织物 sheen、骨架/形态键/动作、四点柔光与 55–85mm 景深相机 → `render_blender_scene frame=…` 抽帧质检 → `render_blender_animation` 出 PNG+MP4/WebM → `export_blender_glb` 导出带蒙皮/形态键/动画的 GLB → `inspect_3d_asset` / `check_3d_asset` 验证。写实上限取决于扫描资产与贴图精度；程序化模板只用于打通管线与灯光镜头基线，不应宣称为超写实成片。

**本轮代码检视与优化**：

- Cycles 默认启用 OIDN 降噪 + 自适应采样，动画默认运动模糊 + `persistentData`（跨帧复用 BVH），降低 CPU 渲染耗时与噪点；返回实际 `denoised/adaptive/motionBlur/viewTransform/look/exposure` 便于闭环。
- `_clear_scene` 递归清理孤儿数据块（mesh/armature/action/image/node_group/hair…），反复构建带贴图/骨架/毛发场景不再持续涨内存；场景包围盒改用求值后网格，骨骼变形后自动取景仍准确。
- `BlenderProcessClient` 排队阶段也响应 `AbortSignal`：立即返回 `BLENDER_CANCELLED` 并释放队列名额，不必等前一个长渲染结束；超时/取消仍终止 Python 并按需重启。
- `glbBuilder` 对 NaN/Infinity 材质数值回退到合法值，避免 `JSON.stringify` 写出 `null` 导致 GLB 被拒收；NDJSON 4 字节 UTF-8 边界补充回归。
- 导出 GLB 后直接读取 JSON chunk 返回 `animations/skins/morphTargets` 统计，不需要额外解包即可确认骨骼/表情动画确实写入。

**已知限制**：bpy 模块无头环境只保证 Cycles CPU（本机 RTX 3080 的 OptiX kernel 在 bpy 模块下加载失败）；EEVEE 需 `probeGpu:true` 且依赖 GPU 后端；超写实人脸必须接入真实扫描/绑定资产与照片贴图。

## 4. 资产治理（.3d）

```text
.3d/
  manifest.json          # { schema, updatedAt, assets[] }
  README.md              # 由 ensureScene3dScaffold 首次创建
  .gitignore             # .temp/
  scenes/ models/ textures/ shaders/ renders/
  .temp/<run-id>/        # 临时产物
```

manifest 记录：`id name kind path description tags preview bytes hash meta createdAt updatedAt`。`kind` ∈ `scene | model | texture | shader`；shader 资产 id 带阶段后缀（`<slug>-vert` / `<slug>-frag`），`meta` 记录 `stage/lines/uniforms/varyings/samplers/usesTime/pair`。

- `id` 由文件名派生（小写 kebab）；中文名回退 `asset-<hash6>` 并告警。
- `preview` 保留最近一次渲染；`renders/` 同名覆盖。
- 删除文件后不自动清 manifest，`list_3d_assets` 会标 `missing`，`check_3d_asset path=.3d/manifest.json` 会列出缺失/哈希漂移/重复 id。
- `register_3d_asset` 同名不同内容自动 `-v02…-v99`，不覆盖既有资产。

## 5. 构建与发布

| 环节 | 命令 / 配置 |
| --- | --- |
| 构建无头运行时 | `pnpm --filter deepseek-ide-agent-electron run build:scene-runtime` → `electron/dist/three/scene-runtime.js` |
| 开发模式 | `electron/scripts/dev.ts` 第 2.8 步自动构建 |
| 生产打包 | `electron-builder.yml`：`dist/three` → `resources/three` |
| 运行时定位 | Electron 主进程注入 `SCENE3D_RUNTIME`；服务端回退 `electron/dist/three/scene-runtime.js` |
| Playwright | 主进程构建把 `playwright` / `playwright-core` 标为 external；依赖声明在 `electron/package.json` |
| Worker 解析 | 主进程注入 `SCENE3D_REQUIRE_BASE`（应用根 `package.json`），utilityProcess 内的 `createRequire` 据此定位 `node_modules/playwright` |
| 客户端 | `three` + `@types/three`（`0.187.0`），Vite 按需打包 |

> 离线环境未执行 `playwright install` 时，`render_3d_preview` 会自动回退系统 Chrome/Edge（Windows 10/11 默认带 Edge）；两者都缺失时才会报错。静态校验/解析/清单始终可用，不依赖浏览器。

## 6. 验证

```powershell
# 单元：规范校验 / 资产解析 / 编译检查 / manifest / 工具 / 写后门禁（无头渲染默认跳过）
pnpm --filter deepseek-ide-agent-server exec vitest run src/scene3d src/tools/Scene3dTools.test.ts src/services/SyntaxCheckService.scene3d.test.ts

# 类型检查
pnpm --filter deepseek-ide-agent-server typecheck
pnpm --filter client exec tsc -b

# Blender / bpy（真实 bpy 端到端：渲染、动画序列、真人配方、骨骼/形态键 GLB 导出导入、性能）
pnpm --dir electron run build:blender-worker
pnpm --filter deepseek-ide-agent-server exec vitest run src/blender src/tools/BlenderTools.test.ts src/tools/LazyToolGroups.test.ts

# 真实无头渲染（需要已构建运行时 + Chromium）
pnpm --filter deepseek-ide-agent-electron run build:scene-runtime
$env:RUN_3D_RENDER_TEST='1'
pnpm --filter deepseek-ide-agent-server exec vitest run src/scene3d/previewRenderer.test.ts src/tools/Scene3dTools.test.ts
```

集成用例断言：PNG 魔数、文件体积、`tris`、`coverage > 1%`、GLB 经 GLTFLoader 渲染、贴图映射、全黑场景 `coverage < 0.5%`、manifest `preview` 回填；动画用例断言"t=0 与 t=1.8 像素不同"、8 帧序列、`coverage.min/mean/max`、APNG 体积与 `acTL` 结构、manifest `lastAnimation` 回填；音效用例断言 WAV 头（RIFF/WAVE/16-bit/立体声）、相同配置字节一致、cue 时间对齐、pan 声道能量、自动推导 cue、削波/归一化、WebM 含 `OpusHead` 音轨、manifest `lastAudio` 回填。
编译检查用例覆盖：accessor/bufferView 越界、索引越界、POSITION 包围盒漂移、节点环/多父节点、动画 output 数量、蒙皮 IBM 数量、OBJ 面索引、STL 长度/退化面、贴图头、manifest 缺失/哈希漂移/重复 id、目录批量体检、时间轴空动画/帧预算、文字标签预算、文字屏幕重叠/前景遮挡/动画中途出屏/尺度轨道遮挡、audio 音效名/范围/tone 必填项/cue 上限、GLSL `#version`/缺入口输出/括号/varying 一致性/uniform 默认值类型/缺失文件/sampler 未配置/目录体检。
客户端回归用例覆盖：动态文字标签画布变宽/变窄/换行时重建 `CanvasTexture` 并释放旧纹理、尺寸不变时只标脏不重建、文本轨道在首帧前与来回跳转时回到基准文字且结果可逆。
真实渲染用例（`RUN_3D_RENDER_TEST=1`）覆盖：GLSL `ShaderMaterial` 编译渲染（`shaders=1`）、`uTime` 驱动不同 `time` 画面不同、运行时编译错误经 `shaderErrors` 回报；写实管线覆盖程序化 IBL + 物理天空 + PBR/物理材质 + 半球光阴影，以及 v2 水面镜像反射 + 体积云 + GTAO + SSR + 线性/显示空间自定义后期 + 原始网格/实例化；WebCodecs 快速视频与 `render_3d_animation` 纯视频混音端到端。

## 7. 性能与限制

- 场景对象 ≤4000、灯 ≤64、嵌套 ≤32；超过 50 万预估三角面给出警告（不再一刀切拦截真实城市级资产）；`instances` ≤50000、原始网格 ≤20 万顶点、实例化/自定义网格自动计入三角面估算。
- GLSL：单个 shader ≤256KB、单材质 uniform ≤256 项、自定义后期 pass ≤16 个/每个 ≤64 uniform；采样器仅 `sampler2D`；内联源码计入 2MB 场景 JSON 上限；静态检查是轻量词法/结构分析（非完整 GLSL 编译器），最终编译结果以渲染返回的 `shaderErrors` 为准。
- 数据基元：`bars` ≤256 根、`graph` ≤128 节点、`line` ≤512 点；文字标签 >64 个告警（每个一张 canvas 贴图）；`particles` ≤200000。
- 动画：`duration` ≤600s；导出单次 ≤600s、≤14400 帧；APNG 每个文件最多 120 帧（超出按步长抽帧，节奏不变，体积可控）。长片/4K 优先 `frames:false, apng:false` WebCodecs 快速通道。
- 音效：单场景 ≤256 个 cue；`sampleRate` 8000–96000（默认 44100）；音轨长度与导出片段一致（≤600s）；WAV 约 176KB/秒（44.1kHz 立体声 16-bit），MP4/WebM 混流后由 AAC/Opus 压缩。自动配乐最多 64 个 cue、最小间隔 80ms。
- 背景 bed 会持续占满整段：`music`/`pad` 为有调性配乐，长视频可保持默认 `gain 0.06` 或按旁白电平升到 `0.08–0.12`；`hum`/`noise` 仅作环境底噪，不建议当配乐并建议 `gain ≤ 0.05`。
- 模型导入建议：单文件 ≤20MB、三角面 ≤30 万（超出告警）；Web 首屏预算 10 万三角面。
- GLB 容器解析只读 JSON chunk，不加载 BIN；大文件仍会整体读入内存（≤50MB 由 IPC/工具侧约束）。
- 无头渲染串行执行；GPU 可用时启用完整 Chromium 硬件加速（实测 RTX 3080 Laptop 下 4K WebGL 渲染约 1.4–3.9ms/帧），无 GPU 回退 SwiftShader。
- 4K 视频导出实测（3840×2160 / 24fps / 725 帧）：旧 PNG 逐帧路径约 165–223s；WebCodecs 4 段并行快速通道约 16s（含冷启动、覆盖率采样、WAV 合成与 MP4 混流，约 10–14 倍提速，编码约 10.5s）。
- `bitrate` 默认按 `width×height×fps×0.065` 估算并 clamp 2–40Mbps；`encoders` 默认长片（≥96 帧）4 段、短片 2 段，单场景有效帧率上限 60fps、时长上限 600s。
- HDRI/EXR：`assetChecker` 解析 Radiance HDR / OpenEXR 头与尺寸，支持 `.hdr/.exr` 作为 `render.hdr.src` 与贴图资源（最大建议 8192，体积告警阈值 64MB）；真实感场景推荐实拍 HDRI + 多通道 PBR 贴图 + `water`/GTAO/SSR/自定义后期，兼容性修复说明见 3.2。
- 不支持 Draco / Meshopt / BasisU；`inspect_3d_asset` 会明确提示。

## 8. 技术债与取舍

| 取舍 | 原因 |
| --- | --- |
| 手写 GLB/glTF 解析（无 `@gltf-transform`） | 只需元数据/包围盒；免去重依赖与版本漂移，逻辑可单测 |
| 手写静态检查器（无 glTF-Validator） | 需要与 IDE 的 `scene3d` 规范、`.3d` manifest 和渲染器能力对齐，统一输出格式；校验逻辑可单测 |
| 不引入 React Three Fiber | 单个查看器 + 一份框架无关运行时，避免 React 绑定渗透到无头端 |
| 无头渲染用 Playwright 而非服务端 GL | 复用现有 Chromium 依赖，离线可用，截图即真机效果 |
| 场景 JSON 自定义 DSL | 比直接生成 three.js 代码更可控、可校验、可回归；渲染器负责解释 |
| `.3d/.temp` 输出 HTML 内存化 | 不在工作区落临时文件，失败也不留垃圾 |
| 动画用 `setTime` 逐帧求值 + WebCodecs 离线编码而非实时录制 | 实时 `MediaRecorder` 受帧率/码率/后台节流影响且不可复现；逐帧求值确定可复现，WebCodecs 分段并行导出 4K 约 10–14× 提速 |
| 视频交给 ffmpeg（可选） | 避免引入编码器依赖；缺 ffmpeg 时仍有 APNG + PNG 序列 + WAV 可用 |
| 音效自研合成器（不引 `tone` / `node-web-audio-api` / `mediabunny`） | 2026-12 调研：`tone` 需要 AudioContext，Node 侧要 `node-web-audio-api`（原生 Rust、解包 46MB、Node ≥22）；`webm-muxer` 已废弃且 Node 缺 WebCodecs 编码器。自研 300 行纯 TS 合成器零依赖、确定性、可单测，音轨再交给 ffmpeg 混流 |
| GLSL 静态检查轻量实现（不引 glslang/ANGLE 编译） | 目标是在无浏览器环境秒级拦截大模型高频错误（`#version`、缺入口/输出、varying 不一致、uniform 类型错），并把位置/修复建议直接回给 Agent；完整编译仍由 three/WebGL 在渲染时完成并通过 `shaderErrors` 回报 |

## 9. 路线图（v2）

- `.scene3d.json` → `.glb` 导出（场景烘焙）。
- 模型动画时间轴与多 clip 选择（与场景时间轴合并调度）。
- 贴图/材质预览缓存与 Draco 解码器（按需）。
- 多机位批渲染与转场。
- 场景差异对比（manifest 记录 hash + 缩略图）。

## 10. 相关文件

| 文件 | 职责 |
| --- | --- |
| `client/src/three/scene-runtime.ts` | 场景解释器 + three.js 渲染 + 数据基元 + 时间轴求值 + GLSL ShaderMaterial（uniform 转换/贴图/编译错误） |
| `client/src/components/Model3DPreview.tsx` | IDE 交互查看器（含时间轴播放/拖动） |
| `client/src/components/FileEditor.tsx` | `3d` 视图模式与切换 |
| `server/src/scene3d/spec.ts` | 规范校验（含时间轴/数据基元/GLSL 材质） |
| `server/src/scene3d/glsl.ts` | GLSL 静态分析（入口/输出/varying/uniform）、uniform 默认值校验、scene 着色器引用检查 |
| `server/src/scene3d/assetInspector.ts` | GLB/glTF/OBJ/STL/GLSL 解析 |
| `server/src/scene3d/assetChecker.ts` | 静态编译检查（glTF 数据级/OBJ/STL/贴图/动画预算/GLSL/manifest） |
| `server/src/scene3d/manifest.ts` | `.3d` 骨架与资产索引（scenes/models/textures/shaders） |
| `server/src/scene3d/apng.ts` | PNG 序列 → APNG 封装 |
| `server/src/scene3d/audio.ts` | 声明式音效 → 确定性 PCM → WAV（预设/自定义 tone/背景 bed/自动配乐） |
| `server/src/scene3d/previewRenderer.ts` | Playwright 无头渲染（单帧 + 逐帧） |
| `server/src/tools/Scene3dTools.ts` | 10 个 Agent 工具（含 `create_3d_shader`） |
| `server/src/services/SyntaxCheckService.ts` | 写后门禁（`.scene3d.json` / `.glsl` 静态检查） |
| `server/src/config/skills/3d-asset/SKILL.md` | 技能规范（含 3.7 真人动画配方与可执行人台模板） |
| `server/src/tools/BlenderTools.ts` | 6 个 Blender Agent 工具（信息/脚本/单帧/动画/导入/导出） |
| `server/src/blender/bpy_worker.py` | bpy 5.2 常驻 Worker：沙箱、场景构建、渲染、动画序列、GLB 导入导出、能力探测 |
| `server/src/blender/BlenderProcessClient.ts` | Blender Worker 队列/IPC/超时/取消/空闲回收 |
| `server/src/blender/blenderProtocol.ts` | Worker 协议、操作与请求/结果类型 |
| `server/src/blender/blenderWorker.e2e.test.ts` | 真实 bpy 端到端测试（含 SKILL.md 人台配方执行、动画渲染、骨骼/形态键 GLB 往返） |
| `electron/scripts/build-scene-runtime.ts` | 无头运行时构建 |
