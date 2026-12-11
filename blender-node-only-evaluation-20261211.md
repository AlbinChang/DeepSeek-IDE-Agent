# Blender(bpy/Python) 是否可换成纯 Node 栈（2026-12-11）

## 任务要求

### 用户原始 QUERY

> 修复了一个真实缺陷：Python 冷启动慢时，工具层会把正常启动误判为超时。Python 侧允许 60s 启动（import bpy），但客户端兜底只给「操作超时 + 5s」。
> 能不能换成纯node库，剔除python，保持技术栈的纯粹性，联网探索评估一下

### 明确调整

- 2026-12-11 10:55 用户决策（实施授权）：

> 实施阶段0 阶段1 run_blender_python 这项能力要

据此：落地阶段 0（info 静态化 + export_glb 纯 JS 分支 + venv 可选安装）与阶段 1（render 光栅预览通路）；`run_blender_python` **保留**；阶段 2 作废；阶段 3 不做。评估阶段 r6 的“本轮不落地实现”已被本轮新指令取代。

### 需求清单

- r1（must）：基于联网检索的当前生态事实，评估能否用纯 Node/JS 库替代 Python + bpy 的 Blender 集成。
- r2（must）：评估必须对照本仓库四个已注册工具（info / run_python / render / export_glb）的实际能力需求，不能只做泛泛的库对比。
- r3（must）：给出可执行结论（能/不能/部分能），并说明替代后的能力损失、体积与冷启动收益。
- r4（must）：说明若部分可替代，给出分阶段迁移路径与保留 Python 的边界条件。
- r5（must）：不虚构库能力与版本号；未核实项标为待确认。
- r6（must）：本轮不落地替换实现、不改打包配置、不创建 Git 提交（评估结论需用户决策后另行实施）。【已被 10:55 决策取代：现已授权实施】
- r7（must）：实施阶段 0：`blender_info` 不启动 Python 即可回答；`export_blender_glb` 支持纯 JS 通路；venv 改为可选安装，未装时四工具统一返回 `BLENDER_UNAVAILABLE` 且不影响其它功能。
- r8（must）：实施阶段 1：`render_blender_scene` 增加光栅预览通路（复用现有 scene3d 链路），成品图仍可走 Cycles；默认行为向后兼容。
- r9（must）：保留 `run_blender_python` 及其全部现有行为。
- r10（must）：每条改动补受影响范围测试，不改断言、不放宽用例；打包后重建生产包并跑探针与启动冒烟。
- r11（must）：不创建 Git 提交，保留用户既有未提交改动。

## 环境理解

- 现有集成：独立 Node worker（`electron/src/workers/blenderWorker.ts`）+ 常驻 bpy Python 子进程；venv `tools/blender-venv`（Python 3.13.3 + bpy 5.2.2），约 750MB，已 gitignore，可用 `tools/setup-blender-venv.ps1` 重建。
- 四个工具注册于 `server/src/tools/BlenderTools.ts`：`blender_info` / `blender_run_python` / `blender_render` / `blender_export_glb`。
- 已知时延：冷启动 info 0.9–1.1s；热态 1–2ms；256²/16 采样 0.5–0.6s；720p/32 采样约 3.1s；glb 75–84ms。
- 仓库已存在纯 JS 3D 链路：`client/src/three/scene-runtime.ts`（three 0.187.0 + EffectComposer 后期 + Playwright 无头 WebGL 出帧 + ffmpeg 编码 MP4）。
- 未验证/待确认：真实 Electron Agent worker 进程内运行、打包后 venv 加载、macOS/Linux 分支。

## 规划及进度

### 当前计划

评估阶段（已完成）：
- [x] T1 读四工具实现，抽取对 Blender 的真实能力依赖。
- [x] T2 联网检索纯 Node/JS 候选现状与成熟度。
- [x] T3 建能力覆盖矩阵。
- [x] T4 量化收益与代价。
- [x] T5 出结论与分阶段迁移路径，交付评估报告。

实施阶段（2026-12-11 10:55 授权后）：
- [x] I1 阶段 0：新增 `blenderEnvironment.ts`（静态探测）、`get_blender_info` 默认不启动 Python。
- [x] I2 阶段 0：新增 `glbBuilder.ts`（手写 GLB，零新依赖），`export_blender_glb` 传 scene 时走纯 JS。
- [x] I3 阶段 1：新增 `sceneToScene3d.ts`（Z-up→Y-up + 欧拉约定转换），`render_blender_scene` 支持 `engine=raster`。
- [x] I4 新增单测（静态探测/GLB 结构/转换器/工具层）并跑通：31 项通过。
- [x] I5 跑 blender 目录全量（含真实 bpy 的 e2e），确认未破坏原通路：**10 文件、87 项通过 / 1 跳过**；性能用例 `coldInfo=1919ms warmInfo=2ms render256x16=1056ms exportGlb=125ms`。
- [x] I6 重建生产包 + 探针 + 启动冒烟：`pnpm run build` / `electron-builder --dir` 退出码 0，探针 **34/34**（含 `resources:blender-venv — absent (optional)`），GUI 冒烟 PASS；server 全量 **174 文件 / 1659 通过**。
- [x] I7 整理实施报告并交付：`blender-stage01-implementation-report-20261211.md`。

### 未解决项与下一步

- 已结清：生产无 GPU → 阶段 2 取消（已验证 SwiftShader 也拿不到 adapter）。
- 已结清：无 GPU 近似下 WebGL2 可用，720p 中位 94ms/帧、256² 47ms（`readPixels` 同步测量）→ 光栅预览可行，已作为阶段 1 交付。
- 已结清：阶段 0/1 已实施并通过 34/34 探针 + 冒烟 + 1659 项回归。
- 仍待运维决策（不阻断交付）：生产环境是否安装 venv。不装 → 四个 bpy 工具降级、raster/纯 JS glb 不受影响；装 → 按 `tools/setup-blender-venv.ps1` 或设 `BLENDER_PYTHON`。
- 待核：若剔除 bpy，用户「写 Python 脚本建模」这一能力是否仍是产品诉求（决定 run_python 去留）。

## 关键证据及证据分析

### T1 bpy 侧真实能力面（已取证）

`server/src/blender/bpy_worker.py` 936 行，对 Blender 的实际调用只有：
- `scene.render.engine='CYCLES'` / `'EEVEE'`，`scene.cycles.device='CPU'`，`samples` 1–4096（默认 32），`use_adaptive_sampling=False`，`use_denoising=False`（`bpy_worker.py:707-752`）。
- 图元：cube / sphere / cylinder / cone / plane / torus / monkey（`:430-436`）。
- 导出：`bpy.ops.export_scene.gltf`（`:783-789`）；能力探测：`cyclesAvailable` / `gltfExporterAvailable`（`:306-364`）。
- `bpy.ops.render.render(write_still=True)`（`:752`）。

**关键推断**：当前工具完全未使用修改器栈、物理、粒子、几何节点、材质节点树——即“用到 Blender 的部分”远小于“Blender 本身”。真正的不可替代项只剩 `run_blender_python` 的**任意 Python 执行自由度**。

### T2 候选库（npm 实查，2026-12-11）

| 包 | 最新版 | 用途 | 关键限制 |
| --- | --- | --- | --- |
| `three-gpu-pathtracer` | **0.0.31** | 路径追踪（PBR、区域光/聚光、DOF、雾、次表面、OIDN 降噪） | 最新版**仅 WebGPU**（WebGLPathTracer 已移除）；官方标注 WebGPU 版“尚不稳定”，需锁 `three-mesh-bvh`；只支持 MeshStandard/PhysicalMaterial |
| `manifold-3d` | 4.0.0 | 保证流形的 CSG 布尔（WASM，Node 可用） | 需流形输入；非流形网格需先修复 |
| `@gltf-transform/core` | 4.5.1 | Node 端 glTF/GLB 读写与优化 | 不做渲染 |
| `three-mesh-bvh` | 0.10.1 | 路径追踪的 BVH 依赖 | 版本需与 pathtracer 对齐 |

另：`three` 0.187.0 的 `WebGPURenderer` 在无 WebGPU 时自动回落 WebGL2（threejs 官方文档）。

### 载体 WebGPU 实测（关键，含一次取证方式纠正）

首轮探测用 `about:blank`，结果：Playwright 自带 Chromium（default / `--enable-unsafe-webgpu` / swiftshader 三种）均 `navigator.gpu === undefined`；headed 与系统 Chrome/Edge 同样为 false。
但生产包 Electron 33.4.11（Chromium 130.0.6723.191）的 `file://` 页面：`navigator.gpu === true`，`requestAdapter()` 成功，adapter vendor=`nvidia`、architecture=`ampere`，WebGL2 也 true。

矛盾指向取证缺陷：**WebGPU 只在 secure context 暴露，`about:blank` 不满足**（`file://` 与 `localhost` 属 potentially trustworthy）。因此首轮 false **不能**作为“载体不支持”的结论，已改用 `http://127.0.0.1` 重新探测（`webgpu-probe3.cjs`）。

### 载体 WebGPU 定稿（localhost 复测，2026-12-11）

| 载体 | navigator.gpu | requestAdapter() | adapter |
| --- | --- | --- | --- |
| bundled Chromium headless | 有 | **null** | — |
| bundled Chromium headed | 有 | 成功 | intel gen-12lp |
| 系统 Chrome / Edge（headless、headed） | 有 | 成功 | intel gen-12lp |
| bundled headless + swiftshader | 有 | **null** | — |
| 生产包 Electron 33.4.11（file://） | 有 | 成功 | **nvidia ampere** |

结论：现有 scene3d 无头载体（bundled headless）**拿不到 adapter**，而 `three-gpu-pathtracer` 0.0.31 只剩 WebGPU 路线 → 替换渲染等于**换载体**（Electron 隐藏窗口或系统 Chrome），不是换库。无 GPU/纯软件环境可能直接无渲染能力（而 Cycles CPU 可跑）。

### 软件光栅实测（无 GPU 近似，修正测量方式后）

首次测量用 `gl.finish()`，得到 avgMs=0（Chrome/SwiftShader 下 finish 不同步），测量无效，已改用 `readPixels(1px)` 强制同步重测（`gl-software-probe2.cjs`，2000 实例盒子 + PBR 材质）：

| 分辨率 | 渲染器 | 中位单帧 | 范围 | PNG 体积 |
| --- | --- | --- | --- | --- |
| 1280×720 | SwiftShader（软件） | **94ms** | 83–208ms | 177,582 bytes |
| 256×256 | SwiftShader（软件） | **47ms** | 46–149ms | 32,490 bytes |

结论：**无 GPU 环境下 WebGL2 软件光栅可用**，720p 约 10fps，比 Cycles CPU（720p/32spp ≈3.1s）快约 33 倍，但只有光栅效果而非路径追踪。

### 最终结论（无 GPU 定稿，2026-12-11 10:49 后）

- WebGPU 路径追踪**彻底不可行**（SwiftShader 也拿不到 adapter），阶段 2 取消。
- 纯 Node 能做：`info`、`export_glb`、**光栅预览**（实测可用）；做不到：任意 Python 脚本、Cycles 级 PBR 出图。
- 因此“剔除 Python”只可能做到“**默认不依赖 Python**”：venv 改可选安装（-≈734MiB），预览走纯 JS 光栅，仅成品出图/脚本才启动 bpy。
- 推荐只做阶段 0 + 阶段 1；阶段 3 仅在用户明确不要脚本能力时考虑。

待用户决策：是否保留任意 Python 脚本能力（决定 bpy 是否仍需常驻；不影响阶段 0/1）。

### 阶段 0/1 实施证据（2026-12-11）

新增模块：
- `server/src/blender/blenderEnvironment.ts`：从 venv 的 `Lib/site-packages/bpy-*.dist-info/METADATA` 读 bpy 版本，不 import bpy；返回 `available / pythonPath / venvRoot / bpyVersion / source(env|project|packaged|none) / hint`。未装时 hint 指向 `tools/setup-blender-venv.ps1` 与 `BLENDER_PYTHON`。
- `server/src/blender/glbBuilder.ts`：手写 GLB（header + JSON chunk + BIN chunk，4 字节对齐），零新依赖。图元参数与 `bpy_worker.py` 的 `primitive_*_add` 对齐（cube size=1 / sphere r=0.5 32×16 / cylinder r=0.5 h=1 v=32 / cone r=0.5 h=1 v=32 / plane size=1 / torus 0.5·0.2）。
- `server/src/blender/sceneToScene3d.ts`：轴系 `(x,y,z)→(x,z,-y)` + 旋转基变换 `R'=C·R·Cᵀ` 后再转 three 欧拉（Blender `Rz·Ry·Rx` → three `Rx·Ry·Rz`），非只换分量；lens→fov（36mm）；world→ambient；area→point（带 warning）；monkey 明确报 `RASTER_UNSUPPORTED_OBJECT` 并提示用 cycles。

工具层变更（`server/src/tools/BlenderTools.ts`）：
- `get_blender_info`：新增 `runtime` 参数（默认 false）。默认只读 venv 元数据，返回 `source='static'`、`runtimeStarted=false`，省 0.9–1.1s 冷启动；`runtime=true` 或 `probeGpu=true` 才启动 Python。未装 bpy 时抛 `BLENDER_UNAVAILABLE`（带安装提示）。
- `render_blender_scene`：新增 `engine: 'cycles'|'raster'`（默认 cycles，向后兼容）+ `rasterAa`。raster 分支在 Node 侧转换 → `validateScene3dSpec` → `renderScene3dPreview` → 写 PNG，全程不启动 Python。
- `export_blender_glb`：新增 `scene` 参数。传 scene 时纯 JS 生成 glb（`source='js'`），未传仍走 bpy；纯 JS 通路下 `selectedOnly/applyModifiers` 忽略并 warning。

单测结果（`npx vitest run` 四个文件）：**31 项通过**（glbBuilder 8 / blenderEnvironment 4 / sceneToScene3d 10 / BlenderTools.stage01 9），`npx tsc --noEmit` 退出码 0。
- 修了一处 -0 问题：`toYUp` 的取负会产生 `-0`，会让 spec 里出现 `-0` 值，已归零（改代码而非改断言）。
- `electron/scripts/package-probe.cjs` 新增 `resources:blender-venv` 断言：不存在 = 通过（阶段 0 可选安装）；存在但缺 python 可执行文件 = 半打包，必须失败。

## 工具使用与问题反馈

- e2e 用例 `blenderWorker.e2e.test.ts` 的“bpy 缺失”断言原依赖 `get_blender_info` 默认走运行态；阶段 0 后默认静态探测看不见 `PYTHONPATH` 造成的 import 失败，故已改为显式传 `runtime: true`，**断言本身未放宽**。

## 中间产物与文档

- 实施报告（交付）：`blender-stage01-implementation-report-20261211.md`。
- 评估报告（交付）：`blender-node-only-evaluation-report-20261211.md`。
- 探测脚本（临时，不入库）：`webgpu-probe.cjs`（首轮，about:blank 取证有误）、`webgpu-probe2.cjs`（headed/系统浏览器）、`webgpu-probe3.cjs`（localhost 修正版，WebGPU 结论以此为准）、`gl-software-probe.cjs`（首轮 gl.finish 测量无效）、`gl-software-probe2.cjs`（readPixels 同步修正版，光栅耗时以此为准）。