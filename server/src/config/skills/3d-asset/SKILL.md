---
name: 3d-asset
description: 3D 场景、算法可视化动画与资产全流程：scene3d 场景 JSON、bars/graph/text 数据基元、keyframe 时间轴、相机运镜与后期处理（辉光/景深/调色/颗粒/雾/HDRI/程序化 IBL/物理天空/粒子/光束）、写实 PBR 多通道贴图与物理材质（清漆/玻璃/织物）、多镜头 shots 与字幕、音效 cue 与音频导出（WAV/MP3，MP4/WebM 带 AAC/Opus 音轨）、GLSL 自定义着色器材质（material.shader / create_3d_shader，uTime/uResolution，云/水/能量/全息/卡通等运行时着色）、glb/gltf 模型、Three.js 预览与无头渲染、PNG/APNG/WebCodecs 快速视频导出、关键帧质检、.3d 资产治理、Blender 导出规范。
triggers:
  - 3d
  - three.js
  - threejs
  - blender
  - glsl
  - shader
  - 着色器
  - 自定义材质
  - shadermaterial
  - glb
  - gltf
  - scene3d
  - 三维
  - 3d场景
  - 三维场景
  - 3d模型
  - 三维模型
  - 建模
  - 3d渲染
  - 产品展示
  - 数字孪生
  - 3d资产
  - 3d动画
  - 动画
  - 时间轴
  - 算法可视化
  - 可视化动画
  - 排序动画
  - 数据结构可视化
  - apng
  - 音效
  - 音频
  - 配乐
  - 音轨
  - sfx
  - webm
  - 视频导出
---

# 3D 场景与资产规范

## 1. 先选路线，再动手

| 需求 | 方案 | 理由 |
| --- | --- | --- |
| 网页 3D 展示、产品旋转、交互 H5、营销页 | `scene3d/v1` 场景 + 本 IDE 预览 / Three.js | 声明式 JSON 可 diff、秒级迭代、零构建 |
| **算法/数据结构可视化动画**（排序、图遍历、树、DP 表） | `bars`/`graph`/`text` 基元 + `animation` 时间轴 + `audio` 音效 + `render_3d_animation` | 数据驱动、帧可复现、一次导出带音轨的 MP4/WebM |
| **镜头感动画**（科幻/大片：辉光、运镜、多镜头、字幕） | `render.post` + `camera.motion` + `shots[]` + `subtitles[]` + `render_3d_keyframes` 质检 | 声明式镜头语言，确定性逐帧，ffmpeg 转场与字幕 |
| **高写实/实景还原 3D 动画**（城市、建筑、产品、自然景观，目标照片级） | 真实坐标/比例几何（`.glb` 或 `mesh`/`instances`）+ PBR 物理材质与照片贴图 + HDRI/程序化 IBL + 阴影/GTAO/SSR + `render.sky`/`render.clouds` + `water` 真实水面反射 + `post.passes` 镜头后期 | scene3d 支持 GPU 硬件加速的 PBR 渲染管线，可组合真实 HDRI、多通道贴图、物理材质、屏幕空间 GI 与自定义 GLSL 后期；90% 相似度取决于素材精度与闭环校验，不要预设不可达 |
| 需要真实建模、雕刻、绑定、动画、物理仿真、影视级离线渲染 | Blender 等 DCC 产出 `.glb` → `.3d/models/`（当前机器未必安装 Blender，可直接用场景原语/脚本生成 `.glb` 或 `mesh`） | 重型资产生产可外置；scene3d 负责实时 PBR 渲染与动画编排 |
| **复杂资产 + 运行时特效着色**（能量护盾、扫描线、全息、水面、云、溶解、卡通描边） | `.glb`/`mesh`/`instances` + `create_3d_shader` 写 GLSL `material.shader`（或直接使用内置 `water`/`clouds`/PBR） | 几何可由外部或 `mesh` 生成，着色可走 PBR 或 GLSL，编排归 scene3d |
| 扁平图表、流程图、图标 | SVG（`read_skill("svg-diagram")`） | 2D 需求不要上 3D |
| 只差一张静态主图 | `render_3d_preview` 出 PNG | 不必引入完整 3D 前端 |
| 只差配乐/音效 | 场景 `audio` + `render_3d_audio` 出 WAV/MP3 | 不用渲染画面，秒级出音轨 |

3D 只在"空间感/材质/视角"能带来信息增量时使用；纯数据展示优先 2D。**但"过程演示"（排序、搜索、遍历）用 3D 时间轴比 2D 录屏更省事**：场景是 JSON，帧是确定的。

## 2. `.3d` 目录是唯一资产家

```text
.3d/
  manifest.json          # 资产索引（工具自动维护，唯一真值）
  scenes/                # <slug>.scene3d.json
  models/                # <slug>.glb / gltf / obj / stl
  textures/              # 贴图
  shaders/               # <slug>.vert.glsl / <slug>.frag.glsl（GLSL 自定义着色器）
  renders/               # <slug>.png 预览（同名覆盖，保留最新）
  .temp/<run-id>/        # 临时产物，已 gitignore，结束删除
```

铁律：

1. 3D 产物只进 `.3d/`，不在仓库根建 `models/`、`assets3d/`。
2. 小写 kebab：`product-console.scene3d.json`、`robot-arm.glb`；中文只放 `name`，slug 用英文/pinyin。
3. 同一资产固定同一 slug：场景、模型、预览三者同名。
4. 版本用 `-v02` 后缀；禁止 `final/ final2/ new/ copy/` 平行文件。
5. 渲染中间稿、试验脚本放 `.3d/.temp/<run>/`；交付前删除。非 3D 的通用临时文件仍按 `temp-hygiene` 放工作区 `.temp/`。
6. 不手工编辑 `manifest.json` 的 `path/hash`；用 `register_3d_asset` / `list_3d_assets` 维护。

## 3. scene3d/v1 速查

单位米、Y 轴向上、**rotation 用角度制**（不是弧度）。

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
    { "type": "box", "size": [1.2, 0.6, 0.8], "position": [0, 0.3, 0],
      "material": { "color": "#4f9cff", "metalness": 0.3, "roughness": 0.35 } },
    { "type": "model", "src": "../models/robot-arm.glb", "position": [1.6, 0, 0], "scale": 1 }
  ]
}
```

- 对象类型：`box`(size) `sphere`(radius,widthSegments,heightSegments) `cylinder`(radiusTop,radiusBottom,height,radialSegments,openEnded) `cone`(radius,height,radialSegments) `torus`(radius,tube,radialSegments,tubularSegments,arc) `torusKnot`(radius,tube,tubularSegments,radialSegments,p,q) `plane`(width,height,widthSegments,heightSegments) `ring`(innerRadius,outerRadius,thetaSegments) `capsule`(radius,length,capSegments,radialSegments) `text` `line` `bars` `graph` `model`(src) `group`(children) `particles` `beam` `water`（平面镜像反射水面：`width height water{deepColor shallowColor reflection waveScale waveHeight waveSpeed distortion glint glintColor opacity fresnelPower roughness reflectionResolution}`）`instances`（同几何海量实例：`geometry positions rotations scales` + 原语尺寸字段 + `material`）`mesh`（原始三角网格：`vertices` 展平坐标、可选 `indices normals uvs colors` + `material`）。
- 通用字段：`name position rotation scale material castShadow receiveShadow animate`。
- 材质：`color metalness roughness emissive emissiveIntensity opacity transparent wireframe flatShading side(front|back|double)`；PBR 贴图通道 `map normalMap roughnessMap metalnessMap aoMap emissiveMap alphaMap bumpMap clearcoatNormalMap transmissionMap thicknessMap`（`bumpScale normalScale clearcoatNormalScale aoMapIntensity envMapIntensity textureAnisotropy`）；UV 变换 `mapRepeat [u,v] mapOffset [u,v] mapRotation`；物理材质扩展 `clearcoat clearcoatRoughness transmission thickness ior specularIntensity specularColor anisotropy anisotropyRotation dispersion iridescence iridescenceIOR iridescenceThicknessRange sheen sheenRoughness sheenColor attenuationColor attenuationDistance`（出现任一物理字段时自动切换 `MeshPhysicalMaterial`）；`mesh` 带 `colors` 时自动启用 `vertexColors`。GLSL 自定义着色器见 3.5：`material.shader = { vertex, fragment, uniforms, blending, depthWrite, transparent }`。
- 灯光：`ambient directional point spot hemisphere`，`color skyColor groundColor intensity position target castShadow distance decay angle penumbra`，阴影质量可逐灯覆盖 `shadowMapSize shadowBias shadowNormalBias shadowRadius shadowCameraSize`；全场景最多 64 盏。
- 相机：不给 `position` 时自动取景；`autoFrame: true` 强制自动取景；`motion` 运镜预设见 3.4。
- 引用模型/贴图用**相对场景文件**的路径：`../models/x.glb`、`../textures/floor.png`。

### 3.1 数据型基元（算法可视化主力）

用数据基元而不是手工摆几十个方块，JSON 更短、命名更稳定、动画更容易写。

| 类型 | 关键字段 | 生成的对象名（动画 target 用） |
| --- | --- | --- |
| `bars` | `values`(必填, ≤256) `barWidth` `gap` `maxHeight` `axis:x\|z` `highlight:[下标]` `highlightColor` `labels` `labelSize` `labelColor` | `<name>[i]`（name 缺省 `bars`） |
| `graph` | `nodes:[{id,label,position,radius,color}]` `edges:[[from,to]]`(下标或 id) `edgeColor` `edgeWidth` `nodeColor` `labels` `labelSize` | `node-<id>`（无 id 用 `node-<下标>`）、`edge-<下标>` |
| `text` | `text`(支持 `\n`) `size`(世界高度) `color` `background` `align` `billboard`(默认 true) `padding` `opacity` | `<name>` |
| `line` | `points:[[x,y,z],…]`(≥2) `width`(>0 变管道) `closed` | `<name>` |

```json
{ "type": "bars", "name": "arr", "values": [5, 2, 9, 1, 6],
  "barWidth": 0.7, "gap": 0.25, "maxHeight": 3, "labels": true,
  "material": { "color": "#3b82f6", "roughness": 0.4, "metalness": 0.1 } }

{ "type": "graph", "name": "tree", "nodes": [
    { "id": "root", "label": "8", "position": [0, 2.4, 0] },
    { "id": "l", "label": "3", "position": [-1.2, 1, 0] },
    { "id": "r", "label": "10", "position": [1.2, 1, 0] }],
  "edges": [["root", "l"], ["root", "r"]] }

{ "type": "text", "name": "caption", "text": "Step 3/8 · 交换 arr[1] ↔ arr[4]",
  "size": 0.34, "position": [0, 4.2, 0], "color": "#e5e7eb" }
```

- `bars` 的柱高按 `maxHeight / max(|values|)` 归一化，负值向下生长；`labels:true` 会在柱顶生成数值标签（标签是独立文字对象，参与计数但不参与动画寻址）。
- `graph` 的节点默认带标签；`edgeWidth: 0` 用细线，`>0` 用管道。
- `text` 默认 billboard（始终面向相机），适合标题、步数、数值注解；文字越长越宽，不要把 `size` 写得比主体还大。动态 `text` 轨道逐句变宽/变窄时运行时会重建文字贴图；布局上仍应避免两条文字投影重叠、文字被前景几何遮住或动画中途出屏（`check_3d_asset` 会做全时间轴静态推演）。更不要把标签直接压在球体/柱体/锥体/盒体等实体几何表面——文字会和物体轮廓糊成一片，属于不可接受的版式（`SCENE3D_TEXT_OVERLAPS_GEOMETRY` 会按 ERROR 拦截）；正确做法是把标签放到物体上方并与顶面留出 ≥0.2 的间隙，或移到侧面/画面边缘用引线指向物体。

### 3.2 时间轴动画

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

- `property`：`position` `rotation` `scale` `color` `opacity` `emissive` `emissiveIntensity` `text`；前三个可写分量 `position.x` / `rotation.y` / `scale.z`。
- `keys`：`[秒, 值]`，时间必须递增；值的类型由 property 决定（Vec3 / 数值 / 颜色字符串 / 字符串）。
- `ease`：`linear`(默认) `in` `out` `inOut` `step`。**算法步骤切换用 `step`**（保持上一状态直到下一个关键帧），过渡用 `inOut`。
- `mode`：`absolute`(默认，覆盖基准值) 或 `offset`(在基准值上叠加，适合"整体位移/缩放"而不想算绝对坐标)。
- **轨道在第一个关键帧之前保持基准值**：`keys[0][0]` 就是这条轨道的开始时间，晚开始的位移不会把对象提前"拽"过去。
- 时长/帧率上限：`duration` ≤600s；导出时单次最长 600s、最多 14400 帧。

**交换两根柱子（排序动画的核心动作，推荐 offset）**

```json
{ "target": "arr[0]", "property": "position.x", "keys": [[1.2, 0], [1.8, 0.84]], "mode": "offset", "ease": "inOut" },
{ "target": "arr[1]", "property": "position.x", "keys": [[1.2, 0], [1.8, -0.84]], "mode": "offset", "ease": "inOut" },
{ "target": "arr[0]", "property": "position.y", "keys": [[1.2, 0], [1.6, 1.2], [2.0, 0]], "ease": "inOut" }
```

偏移量 = `barWidth + gap`；让其中一根沿 Y 抬起，两根柱子就不会在视觉上穿模。若用 `absolute`，必须写柱子最终的绝对 x（`start + i*(barWidth+gap)`）。

对象级简化动效（不需要关键帧）：`"animate": { "spin": 90, "bob": { "amplitude": 0.15, "period": 2 }, "pulse": { "amplitude": 0.05, "period": 1.5 } }`，`spin` 为度/秒（可写 `{ "axis": "x", "speed": 90 }`）。只有 animate 预设时交互预览会自动播放，`render_3d_animation` 会合成默认 6s 时间轴（用 `to` 覆盖）。

**确定性**：同一 `t` 永远渲染出同一帧（运行时按 `setTime(t)` 计算所有轨道），所以 IDE 里看到的和导出的逐帧 PNG 完全一致。

### 3.3 音效（audio）

3D 动画默认**带音轨**：`render_3d_animation` 有 `audio` 配置就用配置，没有就按时间轴自动推导；`audio:false` 或 `"audio": { "enabled": false }` 才导出无声。音效是场景 JSON 的一部分，可 diff、可校验、可复现。

```json
"audio": {
  "master": 0.8,
  "auto": false,
  "bed": { "sound": "music", "gain": 0.06 },
  "cues": [
    { "at": 0.4, "sound": "pop", "gain": 0.8, "pan": -0.3 },
    { "at": 1.2, "sound": "whoosh", "gain": 0.6, "duration": 0.6 },
    { "at": 2.4, "sound": "success", "pitch": 1.1 }
  ]
}
```

| 音效 | 听感 | 典型用法 |
| --- | --- | --- |
| `click` / `tick` | 短促点击/刻度 | 文字切换、指针落点 |
| `pop` | 气泡上浮 | 颜色变化、元素出现 |
| `beep` / `boop` | 提示音 | 状态提示、按钮 |
| `whoosh` / `swoosh` | 扫风 | 位移、转场、镜头切换 |
| `chime` | 铃音余韵 | 关键节点、结果呈现 |
| `success` | 上行三音 | 排序完成、测试通过 |
| `error` | 下行两音 | 失败、非法输入 |
| `impact` | 低频重击 | 强调、碰撞 |
| `riser` | 渐强上扬 | 开场、揭晓前 |
| `bed: music/pad/hum/noise` | `music`=氛围配乐（默认，和声进行+低音+钟琴+立体声空间）；`pad`=纯和弦铺底；`hum`/`noise`=环境底噪 | 做背景音乐优先 `music`（旁白下可用 `pad`），`gain 0.06–0.12`；不要用 `hum` 当配乐 |

- cue 字段：`at`（场景时间轴绝对秒，必填）`sound`（必填）`gain`(0–2) `pan`(-1…1) `pitch`(0.1–8) `duration`(0.01–10，覆盖预设时长)。
- 自定义音色：`{ "at": 1, "sound": "tone", "wave": "saw", "freq": 220, "toFreq": 880, "duration": 0.4, "noise": 0.1, "filter": { "type": "lowpass", "freq": 1200, "toFreq": 400 } }`。
- `auto: true`（cues 为空时生效）：按时间轴推导**音效提示**（文字轨 `tick`、颜色/自发光 `pop`、透明度 `tick`、位移/旋转/缩放落点 `whoosh`；最多 64 个、最小间隔 80ms），不是背景音乐；要配乐同时写 `"bed": "music"`。`bed` 按场景绝对时间连续推进，`render_3d_audio` 分段 `from/to` 不会重播开场。
- `master` 总音量、`sampleRate` 默认 44100、`normalize` 峰值归一到 -1dBFS。
- **节奏原则**：一步一声，不要每个关键帧都响；同屏同时发声 ≤2 个；需要背景音乐写 `"bed": "music"`，旁白为主时用 `"bed": "pad"` 并压低 `gain`；整段峰值控制在 -6…-1dBFS（工具返回 `peak/rms/clip`，`clip>0` 必须调低）。
- APNG 不带音轨；要有声交付就用 MP4/WebM。`render_3d_audio` 可单独出 WAV/MP3 先试听。

### 3.4 镜头语言、后期与多镜头（科幻/大片向）

全部字段可选，旧场景不受影响；所有随时间变化的量都由 `t` 推导，**同一 t 同一帧**。

**运镜预设** `camera.motion`（与时间轴一起求值；`motionFrom`/`motionTo` 缺省为 0 → `animation.duration`）

| type | 效果 | 关键字段 |
| --- | --- | --- |
| `orbit` | 环绕 | `radius` `height` `angle`(总角度，默认 90) `center` |
| `dolly` | 推轨 | `distance`（正值推近，默认当前距离的 30%） |
| `crane` | 摇臂 | `height`（抬升量） |
| `handheld` | 手持 | `amplitude` `frequency` `seed`（确定性噪声抖动） |

`ease`：`linear | in | out | inOut`。

**相机关键帧**：`animation.tracks` 里 `target: "camera"`，`property` 可用 `position` / `target` / `fov`（前两个支持 `.x/.y/.z`）；`mode: "offset"` 在基准位姿上叠加。场景里已有名为 `camera` 的对象时，轨道仍作用于该对象（兼容旧资产）。

**后期处理链** `render.post`：配置后走 EffectComposer，交互预览与无头导出同源生效。

```json
"render": {
  "fog": { "color": "#05070c", "density": 0.03 },
  "post": {
    "bloom": { "strength": 0.8, "radius": 0.5, "threshold": 0.7 },
    "dof": { "aperture": 0.02, "maxBlur": 0.01 },
    "vignette": 0.3, "grain": 0.12, "aa": "smaa",
    "colorGrade": { "exposure": 0.2, "contrast": 1.1, "saturation": 1.15, "temperature": 0.2, "tint": 0 }
  }
}
```

- `dof.focus` 缺省自动对焦到相机 target；`aa`：`none | fxaa | smaa`（默认 smaa）。
- 颗粒按 `round(t*fps)` 播种，逐帧可复现；`fog` 给了 `near/far` 用线性雾，否则用指数雾（`density`）。
- **HDRI**：`"environment": "hdr"` + `"hdr": { "src": "../textures/studio.hdr", "intensity": 1, "background": false }`（`.hdr`/`.exr`，路径相对场景文件；复用渲染页的本地静态服务，不产生外网请求）。
- **程序化 IBL 预设**（写实首选，零外部资源）：`"environment": "city | day | dawn | golden | night | overcast | studio | none"`，配 `environmentIntensity` 控制环境光强度；`environmentBackground: true` 让预设天空直接作为背景。金属/镜面/玻璃务必用非 `none` 环境。
- **物理天空与色调映射**：`"sky": { "sunPosition": [-0.4, 0.28, -1], "turbidity": 4, "rayleigh": 1.4, "mieCoefficient": 0.01, "mieDirectionalG": 0.8 }` 生成大气散射日照；`"toneMapping": "agx | aces | reinhard | cineon | linear | none"`，`"shadowType": "pcfsoft | pcf | basic | vsm"`。写实推荐 `toneMapping: "agx"` + `shadowType: "pcfsoft"`。
- **写实画风配方**：PBR 材质按真实物理取值（金属 `metalness: 0.9–1` + `roughness: 0.08–0.25`，混凝土/石材 `metalness: 0` + `roughness: 0.6–0.9`）；玻璃用 `transmission: 0.7–0.95` + `ior: 1.5` + `thickness` + `roughness: 0.02–0.08`；车漆/抛光金属加 `clearcoat: 1` + `clearcoatRoughness: 0.03–0.1`；贴图用 `normalMap/roughnessMap/aoMap` 加细节并配 `mapRepeat`。灯光用 `hemisphere` 补天空/地面反射 + 暖色主光 + 冷色轮廓光，开启 `shadows` 并配 `shadowNormalBias: 0.02` 防条纹。相机 `fov: 35–50` 更接近电影镜头，避免广角畸变。

**氛围对象**

- `particles`：`count`(≤200000) `seed` `spread`(分布半径) `size` `drift` `twinkle`(0–1) `color` `opacity`；位置与粒径由 `(seed, t)` 推导。
- `beam`：体积光束，光源在原点沿 **-Y** 射出（用 `rotation` 调方向）；`length` `width` `angle`(锥角) `color` `opacity`。

**多镜头** `shots[]` + 字幕 `subtitles[]`

```json
"shots": [
  { "name": "wide", "duration": 3, "transition": "fade", "transitionDuration": 0.5,
    "camera": { "motion": { "type": "orbit", "angle": 60 } } },
  { "name": "push", "duration": 2, "camera": { "motion": { "type": "dolly", "distance": 3 } } }
],
"subtitles": [{ "text": "第一幕", "start": 0, "end": 2.5 }]
```

- `shots[i].transition` 描述**镜头 i 与下一镜头之间**的转场（`cut | fade | dissolve`），最后一个镜头的转场被忽略；全 `cut` 时走 concat 硬切。
- 镜头时间在场景时间轴上顺延；每个镜头可用 `camera` 覆盖相机与运镜（运镜自动限定在本镜头时间窗内）。
- `render_3d_animation` 逐镜头出帧 → xfade 转场 → 烧录字幕，并始终产出 `subtitles.srt` 旁挂文件（ffmpeg 缺 libass 时不烧录，返回值会说明）。
- 上限：最多 24 个镜头、单镜头 ≤120s、总时长 ≤600s。

**画面质检闭环**：`render_3d_keyframes path=… count=4` 抽关键帧（有 `shots` 时每个镜头取中点并套用镜头相机）→ 对返回的每张 PNG 调用 `view_image` 逐张检查主体是否在画面内、曝光与构图是否达标 → 不达标改场景后重抽。

### 3.5 自定义 GLSL 着色器（运行时材质）

Blender 负责复杂几何/UV/烘焙并导出 `.glb`；需要程序化表面、动态流光、扫描线、能量护盾、全息、水面、溶解、卡通着色时，用 GLSL 自定义材质（three `ShaderMaterial`）做运行时着色，不靠静态贴图硬凑。

**最快路径**：`create_3d_shader` 写 `.3d/shaders/<slug>.vert.glsl` + `<slug>.frag.glsl`（写前静态校验）→ 把返回的 `material` 片段放进 `create_3d_scene` 的 `objects[].material` → `render_3d_preview` 验证编译与画面（返回 `shaderErrors` 时按日志修）→ `check_3d_asset` 复检。

```json
{
  "type": "model",
  "src": "../models/robot.glb",
  "material": {
    "shader": {
      "vertex": "../shaders/holo.vert.glsl",
      "fragment": "../shaders/holo.frag.glsl",
      "uniforms": { "uColor": "#4f9cff", "uSpeed": 1.2, "uMap": "../textures/scan.png" },
      "blending": "additive",
      "depthWrite": false,
      "transparent": true
    },
    "side": "double"
  }
}
```

- `material.shader` 与 PBR 字段互斥：存在 `shader` 时忽略 `color/metalness/roughness/...`；`side/transparent/wireframe/opacity` 仍可写在外层 material。
- 源码二选一：`vertex`/`fragment` 是相对场景文件的 `.glsl` 路径（推荐，可 diff、可复用）；`vertexSource`/`fragmentSource` 可内联（≤256KB）。
- **GLSL 约定（ES 1.00 风格，three 自动转 WebGL2）**：不要写 `#version`；顶点写 `gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);`；片元写 `gl_FragColor = vec4(...)`；阶段间用 `varying`；不要重复声明 three 已提供的 `position/normal/uv`、`modelMatrix/modelViewMatrix/projectionMatrix/viewMatrix/normalMatrix/cameraPosition`。
- **内置 uniform（不用在 uniforms 里传）**：`uTime`(float，场景时间轴秒，确定性)、`uResolution`(vec2，像素尺寸)、`uAspect`(float)、`uEnvMap`(sampler2D，当前 HDR/程序化 IBL 的等距柱状环境贴图，真实反射关键)、`uEnvIntensity`(float)、`uSunDirection`(vec3)、`uSunColor`(vec3)、`uFogColor`(vec3)、`uFogDensity`(float)。声明 `uOpacity` 时会跟随 material/轨道透明度。
- **自定义 uniform**：GLSL 里 `uniform <type> <name>;`，JSON 给默认值，按声明类型转换：
  - `float/int/bool` ← 数值/布尔；`vec2/3/4` ← 数值数组，`vec3/vec4` 也接受颜色字符串（sRGB→线性）；`mat3/mat4` ← 9/16 数值；`uniform float uArr[4]` ← 长度 4 数组。
  - `sampler2D` ← 相对场景文件的贴图路径（如 `../textures/noise.png`）或 `data:` URL；默认 sRGB，数据贴图写 `{ "type": "sampler2D", "value": "../textures/n.png", "colorSpace": "linear" }`。
  - 也可显式写类型 `{ "type": "float", "value": 1 }`；与声明不一致会被检查拦截。
- 材质选项：`blending: normal|additive|subtractive|multiply`、`depthWrite`、`depthTest`、`transparent`、`wireframe`、`opacity`；`side` 写在外层 material。
- 片元末尾保留 `#include <tonemapping_fragment>` 与 `#include <colorspace_fragment>`（在 `gl_FragColor = ...` 之后），才会与场景配置的色调映射（`aces`/`agx` 等）与 sRGB 输出一致，否则颜色偏暗。
- 动画：只用 `uTime` 即可随时间轴逐帧确定性求值（场景需要 `animation.duration` 才能导出动画）；也可用轨道驱动 `uColor`/`uEmissive`/`uOpacity`/`uEmissiveIntensity`（需在 shader 同名声明的 uniform）。
- 限制：单 shader ≤256KB、单材质 uniform ≤256 项、采样器仅 `sampler2D`；不支持 `#version`/`out vec4`/几何或计算着色器。自定义**后期**已支持 `render.post.passes`（见 3.6）。

### 3.6 照片级写实渲染（真实世界还原）

scene3d 具备完整 PBR 实时渲染管线，**不要预设“这条管线做不到照片级”**；写实上限主要取决于几何精度、真实贴图/HDRI 与迭代闭环。按以下配方组合：

1. **真实几何与尺度**（1 单位 = 1 米）
   - 建筑/地形/复杂资产优先用真实坐标与轮廓生成 `.glb`（外部脚本或 Blender），或直接用 `mesh`（`vertices`/`indices`/`uvs`/`colors`）与 `instances`（`geometry`+`positions` 可一次画数万栋楼/树）。
   - 每栋建筑需要真实退台/扭转/幕墙厚度/屋顶设备；不要用随机方块代替地标。城市密集区用 `instances` 或合并 GLB，**不要**逐对象写数千个 JSON 对象。
   - 用 `camera.fov` 35–50（航拍可 30–40）接近电影镜头，避免过广角畸变。
2. **物理材质与照片贴图**
   - 金属 `metalness 0.85–1` + `roughness 0.08–0.3` + `envMapIntensity ≥ 1`；玻璃 `transmission 0.7–0.95` + `ior 1.5` + `thickness` + 低粗糙度；车漆/抛光铝加 `clearcoat`；混凝土/石材 `metalness 0` + `roughness 0.6–0.9`；织物加 `sheen`。
   - 幕墙/地面/屋顶使用照片或程序生成的 albedo + `normalMap` + `roughnessMap` + `metalnessMap` + `aoMap`（必要时 `bumpMap`/`emissiveMap`）；用 `mapRepeat`/`mapOffset`/`mapRotation` 把 1 tile 对齐真实楼层/开间尺度；贴图路径写相对场景文件。
   - 大面积玻璃幕墙用标准/物理材质可直接吃 IBL 反射；若写自定义 GLSL，用 `uEnvMap` 做真实环境反射：
     ```glsl
     uniform sampler2D uEnvMap; uniform float uEnvIntensity;
     vec2 equirectUv(vec3 d) { return vec2(atan(d.z, d.x) / 6.2831853 + 0.5, asin(clamp(d.y, -1.0, 1.0)) / 3.1415926 + 0.5); }
     vec3 env = texture2D(uEnvMap, equirectUv(reflect(-V, N))).rgb * uEnvIntensity;
     ```
3. **真实光照与环境**
   - 有实拍 HDRI 时首选 `"environment": "hdr"` + `"hdr": { "src": "../textures/xxx.hdr", "intensity": 1, "background": true }`（支持 `.hdr/.exr`，文件放 `.3d/textures/` 并登记）；没有 HDR 文件时可用 `"environment": "sky"`（必须同时配 `render.sky`，运行时把物理天空实时烘成 IBL，PBR 金属/玻璃/水面能反射真实天空），或用程序化 IBL `city|day|dawn|golden|night|overcast`。注意 `environment:"sky"` 下 `uEnvMap` 等距柱状贴图为空，自定义 GLSL 需要环境采样时改用 `hdr`/预设或直接解析天空模型。
   - 天空：`render.sky`（物理大气散射，`sunPosition` 控制太阳方位/高度）+ `render.clouds`（体积云 `coverage/density/scale/speed/color/shadowColor/sunColor`）可与 HDRI 背景叠加；`environmentBackground` 可直接把 IBL 当背景。
   - 灯光：一盏 `directional` 太阳/主光（`castShadow: true`，`shadowMapSize` 2048/4096，`shadowNormalBias: 0.02`）+ `hemisphere` 天空/地面补光 + 少量暖/冷 `point/spot` 轮廓光；`render.shadows: true`，`render.shadowType: "pcfsoft"`。`render.toneMapping` 写实优先 `aces`（高对比电影感）或 `agx`（更柔和高光）。
4. **反射、GI 与大气**
   - 江面/湖面/积水用 `water` 对象（真实平面镜像反射：`reflection` 0.75–0.95、`waveScale` 0.01–0.3、`distortion` 0.02–0.05、`glint` 1–3），不要用纯色 plane 假水。`water` 始终水平朝上，不要为它写 `rotation: [-90,0,0]`（写了也会被忽略），需要朝向时用 `rotation[1]`（偏航）。
   - `render.post` 开启 `ao`（GTAO 接触阴影：城市半径按场景尺度设 1–50m，`samples 8–16`）、`ssr`（湿润地面/玻璃屏幕空间反射，`resolutionScale 0.5` 兼顾速度）、`bloom`（阈值 0.8–0.95 轻微辉光；运行时在色调映射后的显示空间执行，HDR/物理天空不会整片泛白）、`dof`（景深）、`vignette/grain/colorGrade/aa`。后期链顺序：Render/SSR → GTAO → DOF → 线性自定义 pass → OutputPass → Bloom → 调色 → 显示空间自定义 pass → AA。
   - `render.fog` 用真实大气色（指数雾 `density` 或 `near/far`）；体积光/镜头光晕/自定义调色用 `render.post.passes`：
     - 每个 pass：`{ name?, fragment?: "../shaders/x.frag.glsl", fragmentSource?, uniforms?, linear?, enabled? }`；内置 `tDiffuse`（上一阶段结果）、`uTime`、`uResolution`、`uAspect`；`linear: true` 在色调映射前执行，默认在显示空间执行；片元写 `gl_FragColor`，无需声明 `main` 之外的组合逻辑。
     - 神光/丁达尔光可在显示空间 pass 中按太阳投影位置做径向亮部采样；镜头畸变/色散/暗角/颗粒/风格化 LUT 同理。
5. **闭环校验（必须做）**
   - 用 `check_3d_asset` 确认 errors=0；用 `render_3d_preview`/`render_3d_keyframes` 抽时间点画面 + `view_image` 目视对照参考照片；按区域统计颜色/亮度（可写脚本从渲染帧取天空/江面/幕墙中位色）迭代 uniform/灯光/曝光。
   - 真实感是“几何轮廓 + 材质贴图 + 光照阴影 + 反射大气 + 镜头后期”共同结果；发现问题先定位是哪一层（参考 `coverage`、`shaderErrors`、`stats`），不要用“换渲染栈”代替调优。若确需离线路径追踪（Cycles），可把 `.3d` 场景/GLB 作为几何与相机输入；实时出口仍用 scene3d 保证确定性与 10× 导出速度。

## 4. 工具调用顺序

**从零做场景**

1. `create_3d_scene`（`render` 默认 true，会立即出预览图并返回三角面/包围盒/覆盖率）
2. `check_3d_asset`：静态编译检查引用/光照/相机/数据合法性/文字屏幕可见性（不渲染，秒级）；workflow 门禁用 `strict: true` 让 error 直接抛错
3. 看返回值：`coverage` 低于 0.5% 说明主体过小/在相机后/材质全黑；高于 70% 说明视角过近
4. 改 `camera` / `position` / `scale` / `lights` → `create_3d_scene` 覆盖同一文件（不要建 v2）
5. 交付前 `check_3d_asset path=.3d` 全目录体检 + `list_3d_assets` 确认 manifest 一致

**做算法动画（排序/遍历/搜索/DP）**

1. 想清楚"一屏能看到什么"：`bars` 展示数组，`graph` 展示树/图，`text` 展示步骤说明；对象一律给 `name`
2. `create_3d_scene` 先写**静态基线 + 少量关键帧**，看 `coverage` 和构图
3. `render_3d_preview path=… time=0` / `time=<中间时刻>`：分别定格首帧和中段，确认两帧画面确实不同（动画生效）
4. 逐步补 `tracks`：状态切换用 `ease:"step"`，位移用 `inOut`；步骤文案走 `text` 轨道的字符串关键帧
5. 配 `audio`：关键的步骤切换/交换/完成各放一个 cue（`tick`/`pop`/`whoosh`/`success`），时间点与关键帧对齐；要背景音乐加 `"bed": "music"`（旁白下用 `"bed": "pad"`）；需要省事就写 `"audio": { "auto": true }` 推导音效提示（不是音乐）
6. `render_3d_audio path=…`：先单独出 WAV 检查 `cues / peak / rms / clip`（不渲染画面，秒级）；`clip>0` 调低 `gain/master`
7. `render_3d_animation path=… width=960 height=540`：导出 PNG 序列 + APNG + 带音轨的 MP4/WebM（返回 `audio:` 行与 `含音轨`）。**只要 MP4 时**传 `frames:false, apng:false` 走 WebCodecs 快速视频通道（浏览器内 H.264 分段并行编码 + ffmpeg 无损封装，跳过 PNG 落盘；4K 长片约 10 倍提速，返回 `WebCodecs H.264` / `encoders=` / `encode=…ms`）
8. 读返回的 `coverage min/mean/max`：`max < 0.5%` 说明整段都空；`min` 突然变 0 说明中途主体跑出视野
9. 改完覆盖同一场景文件，重新导出到同一目录（同名覆盖）

**做镜头感动画（多镜头 + 后期 + 质检）**

1. `create_3d_scene` 先写单镜头静态基线（相机/灯光/主体），看 `coverage`
2. 加 `render.post` / `fog` / `particles` / `beam` → `render_3d_preview` 看单帧效果（辉光过曝就调高 `bloom.threshold` 或调低 `strength`）
3. 加 `camera.motion` 或 `target: "camera"` 轨道 → `render_3d_preview time=<中段时刻>` 确认运镜生效
4. 写 `shots[]`（每个镜头一个机位/运镜）与 `subtitles[]` → `render_3d_keyframes` 抽帧 → `view_image` 逐张质检
5. `render_3d_animation` 导出多镜头 MP4/WebM（返回 `shots=`、`subtitles:`、`已烧录进视频` 等行）
6. 改完覆盖同一场景文件，重新导出到同一目录

**导入 Blender 模型**

1. 把 `.glb` 放进工作区任意位置（或让用户提供）；复杂几何在 Blender 里建模/雕刻/UV/烘焙后导出 `.glb`
2. `inspect_3d_asset`：看 `tris / bounds / materials / anims`，确认不是空壳、单位合理（典型 0.1–10 米）
3. `check_3d_asset`：缓冲/索引越界、节点环、动画/蒙皮、POSITION 包围盒一致性
4. `register_3d_asset`：复制进 `.3d/models/` 并登记（同名不同内容自动 `-v02`）
5. `render_3d_preview` 单独出图检查，再 `create_3d_scene` 放进场景
6. 需要运行时特效着色时：`create_3d_shader` 写 GLSL → 在场景 `material.shader` 引用（模型材质会被整体覆盖）→ `render_3d_preview` 看 `shaders=` 与 `shaderErrors`

**GLSL 自定义着色器（云/水/全息/能量/溶解/卡通）**

1. `create_3d_shader name=<slug> vertexSource="..." fragmentSource="..." uniforms={...}`：写前自动拦截缺 `main` / 缺 `gl_Position` / 缺 `gl_FragColor` / `#version` / varying 不一致 / uniform 类型不符；返回可直接粘贴的 `material` JSON
2. `create_3d_scene` 把 `material.shader` 挂到 box/sphere/model 等对象；`uniforms` 默认值按 GLSL 声明类型自动转换
3. `check_3d_asset path=.3d/scenes/x.scene3d.json`：静态复检源码、uniform 类型、贴图引用
4. `render_3d_preview path=... time=0/1`：验证真实 WebGL 编译与画面（返回 `shaderErrors` 表示编译/链接失败；`shaders=N` 表示已启用）
5. 调 `uTime` 驱动的参数看不同 `time` 画面是否变化；上动画时给场景加 `animation.duration`
6. 精简/覆盖同一 slug 重写，不要建 `v2` 平行 shader

**只出图**：`render_3d_preview path=.3d/models/x.glb width=1280 height=720`

**写文件前预检**：`check_3d_asset content="<场景 JSON>" format=scene3d`；GLSL 用 `check_3d_asset content="<GLSL>" format=glsl stage=vertex|fragment`（scene3d/gltf/obj/glsl 支持）

## 5. 视觉质量标准

1. 主体占比（coverage）目标 5%–60%；居中、不贴边、不被裁切。航拍/实景可放宽到全画面但有明确主体。
2. 数据可视化/UI 类主色 ≤3；写实场景按真实材质设色（可多材质、多贴图），金属/镜面/玻璃必须有 IBL/环境光（`hdr` 或 `city|day|dawn|golden|night|overcast`，`environment: "none"` 会发黑）。
3. 深色背景配亮色主体，对比度 ≥4.5:1；纯黑背景加网格或轻微渐变。
4. 相机用 3/4 视角（如 `[3, 2, 5]` 看向 `[0, 0.8, 0]`），不要正对/俯视导致形体难辨。
5. 地台用 `render.grid: true`；**不要放 14×14 的大平面当地面**——自动取景会按最大包围盒缩放，主体被压成一小块。
6. 有阴影才有空间感：主光 `castShadow: true` + 承影面 `receiveShadow: true`（默认开启）。

### 5.1 算法可视化的画面要求

1. 数据基元优先：一屏 8–24 根柱子 / 6–20 个节点，超过就拆步骤或缩数据，不要硬塞。
2. 状态用颜色区分且只在需要时上色：默认 `#3b82f6`，比较/交换用 `#f59e0b`，完成用 `#22c55e`；每帧同时高亮 ≤3 个元素。
3. 步骤说明放顶部 `text`（`position.y` 高于主体包围盒），字号 `size 0.3–0.45`，一屏不超过 2 行。
4. 相机固定，不要随时间移动——算法动画里观众需要稳定参照；需要转场时用 `animate.spin` 只转一个装饰物。
5. 动画节奏：单步 0.3–0.8s，整体 4–15s；`loop: true` 便于循环展示。
6. 每加一条轨道就问自己"观众能看出状态变了吗"：颜色/位置/文字至少有一个在变。

## 6. 性能预算（Web / 导出）

以下为**建议预算，不是工具硬上限**（场景对象上限已提高到 4000、灯 64、粒子 20 万、单场景 JSON 2MB、Shader 256KB、实例 5 万、原始网格 20 万顶点；动画单次导出上限 600s/14400 帧）。高写实场景可按需超出，但应配 LOD/合并/实例化保持流畅：

| 指标 | 建议预算 |
| --- | --- |
| 三角面 | 交互首屏 ≤30 万；离线导出可到百万级（用 GLB/instances 合并 draw call） |
| draw call | ≤300（同材质/同几何用 `instances` 或合并 GLB） |
| 贴图 | PBR 贴图 ≤2048，HDRI 可到 4K/8K，2 的幂，PNG/JPG/WebP/HDR/EXR |
| 灯光 | 实时阴影主光 1–2 盏，其余不投影；64 盏以内 |
| 文件 | 单个 `.glb` 可到 50MB+；离线导出优先用 WebCodecs `frames:false` 快速通道 |

超预算时：减面、合并网格、烘焙贴图、LOD、用 `instances`；不要靠"加分段"提升圆滑度。无头渲染默认走 GPU 硬件加速（双显卡优先独显）；4K 视频导出用 `frames:false, apng:false`。

## 7. Blender → GLB 导出清单

1. 单位：米；`Apply Transform`（Ctrl+A → All Transforms），避免缩放继承。
2. 导出：glTF 2.0 Binary (`.glb`)，勾选 `+Y Up`（Three.js 的 Y 轴向上；漏勾会"躺平"）。
3. 压缩：**不要**开 Draco / Meshopt / BasisU —— IDE 预览与大部分 Web 端需要额外解码器。
4. 贴图：打包进 GLB（`Images: Automatic`），颜色贴图 sRGB，法线/粗糙度 Non-Color。
5. 动画：命名可读（`Idle`/`Walk`），预览只自动播放第一条。
6. 导出后必须 `inspect_3d_asset` 验证三角面、包围盒、材质、动画数量。
7. 运行时特效（全息、扫描线、能量护盾、水面、溶解、卡通描边）不要靠烘死贴图：GLB 负责复杂几何，场景 `material.shader` 用 GLSL 负责运行时着色（见 3.5，`create_3d_shader`）。

## 8. 色彩与渲染

1. Three.js 端按 sRGB 输出，色调映射可配 `render.toneMapping`（默认 `aces`，写实可用 `agx`/`reinhard`）；高亮/天空/幕墙颜色应做“渲染帧 → 参考照片”闭环校验，而不是只把色值写进 uniform。
2. 金属度 0.8+ 时粗糙度给 0.1–0.3，且 `envMapIntensity ≥ 1` 配 IBL，否则像塑料/发黑；非金属 `metalness: 0`。
3. 自发光用于屏幕/灯带/夜间亮窗，`emissiveIntensity` 1–3（夜景可更高并配 bloom），不要整块模型发光。
4. 半透明玻璃优先 `MeshPhysicalMaterial.transmission`（`ior/roughness/thickness`），少用 `transparent` 排序；大面积水面用 `water` 对象而不是透明平面。
5. 相机建议 `fov 35–50`；航拍/建筑避免广角畸变；`hdr/exr` 环境贴图要登记 manifest 并注意授权。

## 9. 迭代与交付

1. 每轮只改一个维度（相机 / 光 / 材质 / 布局），改完立即重渲染对比。
2. 覆盖率骤降/画面全黑 → 先查：模型引用是否缺失、相机是否在物体内部、灯光是否全黑、材质 `color` 是否为 `#000`。
3. 交付时给出：场景文件路径、预览图路径、模型/HDRI/贴图来源与许可、三角面/尺寸数据；使用 GLSL 时补充 `.3d/shaders/<slug>.vert.glsl` / `.frag.glsl` 与 uniform 说明。高写实场景说明参考图、口径与仍存差距（不要虚报相似度，也不要在工具能力内轻言不可达）。
4. 清理：删除 `.3d/.temp/` 中间稿；`renders/` 只保留最终版；`list_3d_assets` 不应有 `missing`。
5. 需要网页直接嵌入时，产物是 `.glb` + 场景 JSON；Three.js 侧只负责加载与交互，不再"用代码复原"材质。
6. 交互动画交付：`.3d/renders/<slug>/animation.apng`（浏览器直接播放、可循环）+ PNG 序列；有声交付用同目录 `animation.mp4`/`animation.webm`（含 AAC/Opus 音轨），并可单独给 `animation.wav`。
7. 交付时应说明：时长、帧率、帧数、`coverage` 区间、音轨 cue 数与峰值，以及"哪些帧在演示哪一步、哪一声对应哪一步"。
8. 视频没有音轨时：先看返回值是否有 `⚠ 场景未配置 audio`；补 `audio.cues` 或 `"audio": { "auto": true }` 后重导出，不要用无声 WebM 交付动画。

## 10. 高频错误

| 错误 | 后果 | 正确做法 |
| --- | --- | --- |
| rotation 写弧度（`1.57`） | 转 1.57° 而不是 90° | 写 `90`（角度制） |
| 放大平面当地面 | 自动取景把主体缩成点 | 用 `render.grid` |
| `environment: "none"` + 金属/玻璃材质 | 全黑/塑料感 | 用 `hdr` 或 `city|day|dawn|golden|night|overcast` + `envMapIntensity` |
| 纯色 plane 冒充江面/湖面 | 塑料假水、无倒影 | 用 `water` 对象（镜像反射+波浪+菲涅尔+日辉） |
| 每栋楼一个 JSON 对象 | 场景巨大、draw call 爆炸 | 合并 `.glb` 或用 `instances`（数万实例） |
| 自定义 shader 手画天空反射 | 反射随镜头不真实 | 用内置 `uEnvMap/uEnvIntensity` 采样真实 IBL 反射 |
| 城市/航拍场景不开 GTAO/SSR/阴影 | 无接触阴影、无反射，画面扁平 | `render.shadows: true` + `post.ao` + `post.ssr` + `water` |
| 引用 `models/x.glb`（相对工作区） | 找不到文件 | 相对场景文件：`../models/x.glb` |
| 中文 slug | 回退成 `asset-1a2b3c` | name 用英文/pinyin |
| 导出开 Draco | 预览报解码器缺失 | 关闭压缩扩展 |
| 建 `v2/final` 场景 | manifest 出现重复资产 | 覆盖同一文件 |
| 交付前不跑 `check_3d_asset` | 索引越界/空引用/重复 id 带病交付 | 交付前 `check_3d_asset path=.3d` 全量体检 |
| 动画 `target` 没写对象 `name` | 轨道静默失效，导出是静态图 | 对象加 `name`；bars 用 `arr[i]`、graph 用 `node-<id>` |
| 用 `linear` 做步骤切换 | 颜色/文字渐变糊在一起 | 步骤切换统一 `ease: "step"` |
| 关键帧时间超过 `duration` | 尾部被裁掉 | `duration ≥ 最后关键帧时间`，检查返回值告警 |
| 一个 `bars` 塞 200 个值 | 柱宽过细、标签重叠、跑不动 | 拆步骤/分页，≤24 根一屏 |
| 主体在动画中途跑出画面 | `coverage min` 掉到 0 | 用 `mode: "offset"` 小位移，或把相机拉远 |
| 用 `animate.spin` 转整个数据主体 | 数值看不清 | 只给装饰物加动效 |
| 导出的 WebM 没有音轨 | 播放器静音、演示缺反馈 | 场景加 `audio.cues`（或 `"audio": { "auto": true }`）；重导出后确认返回值有 `audio:` 与 `含音轨` |
| `clip>0`（返回值削波） | 爆音、破音 | 调低 `audio.master`/`cue.gain`，或 `"normalize": true` |
| cue 时间超过 `animation.duration` | 导出时听不到 | `at ≤ duration`；`check_3d_asset` 会告警 |
| 每个关键帧都放音效 | 嘈杂、盖过讲解 | 一步一声；同屏同时 ≤2 个；位移只给落点 |
| 期望 APNG 有声音 | APNG 容器不支持音轨 | 用 MP4/WebM，或单独交付 WAV |
| `bed` 音量过大/像底噪 | 整段发闷或嗡嗡声 | 用 `"bed": "music"`（默认）或 `"pad"` 而不是 `"hum"`；`bed.gain` 控制在 0.06–0.12 |
| 镜头转场写在下一镜头上 | 转场不生效 | `shots[i].transition` 描述镜头 i 与**下一镜头**之间的转场 |
| 配了 `render.post` 却看不到辉光 | 主体亮度低于阈值 | 自发光 `emissiveIntensity` 1–3，或调低 `bloom.threshold` |
| HDRI 路径写成工作区相对 | 加载失败 | 相对场景文件：`../textures/studio.hdr` |
| GLSL 里写 `#version` / `out vec4` | three 已注入版本，编译失败 | 用 GLSL ES 1.00 风格：`varying` + `gl_FragColor` |
| 顶点忘了写 `gl_Position =` | 编译失败/不可见 | 写 `gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);` |
| 重复声明 `attribute vec3 position` | 与 three 注入属性重定义 | 直接用 `position/normal/uv`，不要声明 |
| fragment 的 varying 与 vertex 不一致 | 链接失败 | 两边同名同类型；`check_3d_asset` 会报 `GLSL_VARYING_*` |
| uniform 默认值类型写错（vec3 传数字） | `SCENE3D_SHADER_UNIFORM_TYPE` 或黑屏 | 按声明给数组/颜色；sampler2D 给相对场景文件的贴图路径 |
| shader 没引入 tonemapping/colorspace | 输出颜色偏暗/过饱和 | `gl_FragColor = ...` 后加 `#include <tonemapping_fragment>` 与 `#include <colorspace_fragment>` |
| 用了 `uTime` 但场景无 `animation.duration` | 动画导出时只有静态帧 | 加 `animation: { duration, fps }`，逐帧导出按 `setTime(t)` 求值 |
| 导出后不抽关键帧质检 | 构图/曝光问题带病交付 | `render_3d_keyframes` 后逐张 `view_image` |

## 11. 编译检查覆盖范围

`check_3d_asset` 不渲染，纯静态检查，秒级返回：

- **scene3d**：规范字段、引用存在性/越界、贴图头信息、零灯光、相机重合/在物体内部、模型三角面与尺寸、总三角面预算、audio 音效名/范围/tone 必填项/cue 上限/超时长告警。
- **GLSL 着色器**（独立 `.glsl` 文件与 scene3d `material.shader`）：`#version` 禁止、入口/输出缺失（`GLSL_MAIN_MISSING` / `GLSL_VERTEX_POSITION_MISSING` / `GLSL_FRAGMENT_OUTPUT_MISSING`）、括号不闭合、内置变量重复声明、fragment 中 attribute/out、varying 跨阶段缺失或类型不一致、uniform 声明与默认值类型不匹配、未知 uniform 告警、sampler2D 未配贴图告警、着色器/贴图文件缺失、超过 256KB。
- **scene3d 文字可见性（按 960×540 投影采样整条时间轴）**：`SCENE3D_TEXT_OVERLAP`（文字屏幕重叠）、`SCENE3D_TEXT_OCCLUDED`（前景几何遮挡告警）、`SCENE3D_TEXT_OVERLAPS_GEOMETRY`（文字压在球体/柱体等实体几何上，ERROR 拦截）、`SCENE3D_TEXT_OFFSCREEN`（出屏）、`SCENE3D_TEXT_CANVAS_CLAMP`（超 2048 裁字）、`SCENE3D_TEXT_TOO_SMALL`（投影过小告警）；支持 `scale`/`rotation`/`opacity` 轨道。
- **glTF / GLB**：容器长度/chunk 对齐、buffer 声明与实际、bufferView/accessor 越界、索引越界与退化三角形、POSITION min/max 与实际顶点一致、法线单位化、节点环与多父节点、材质/纹理/采样器引用、动画关键帧数量与时间递增、蒙皮 IBM 数量、压缩扩展告警。
- **OBJ**：面索引越界/0 索引、NaN 顶点、重复索引退化面、法线单位化、`mtllib` 存在性。
- **STL**：二进制长度、NaN/零面积面、法线绕序一致性。
- **贴图**：PNG/JPEG/WebP/KTX2 头识别、扩展名与格式一致、>2048、非 2 的幂、>5MB。
- **manifest**：重复 id/path、文件缺失、大小/哈希漂移、kind 与目录不一致、预览缺失、`.3d/.temp` 未清理。

输出带 `code + 位置 + 修复建议`，例如 `✗ GLTF_INDEX_OUT_OF_RANGE accessors[1]: 3 个索引超出顶点数 3`。`deep:false` 可跳过数据级校验（哈希/索引/包围盒）；`strict:true` 时存在 error 级问题会直接抛错（供 workflow 步骤阻断后续渲染）。
