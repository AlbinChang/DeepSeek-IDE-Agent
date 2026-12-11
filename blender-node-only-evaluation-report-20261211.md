# 能否用纯 Node 栈替换 Python + bpy：联网探索与实测评估（2026-12-11）

## 结论

**不能 1:1 替换，但可以大幅收窄。** 四个工具里，`info` 与 `export_glb` 可零损失换成纯 JS；`render` 可以换，但**不是换库、是换运行载体**（现有无头载体拿不到 WebGPU adapter）；`run_blender_python` 没有任何等价物。

一句话取舍：**如果你想剔除的是"Python 带来的运维负担"，可以做到；如果你想剔除的是"Python 脚本自由度"，做不到，除非放弃 Agent 写 bpy 脚本这项能力。**

### 生产环境无 GPU 已确认（2026-12-11 10:49，本报告定稿依据）

用户告知生产环境没有 GPU。这直接取消了一整条路线，并让结论收敛为"可收窄、不可剔除"：

- **WebGPU 路径追踪彻底不可行**。实测连 `--enable-unsafe-swiftshader` 软件回退都拿不到 adapter（`requestAdapter()` 返回 null），而 `three-gpu-pathtracer` 0.0.31 只剩 WebGPU 路线。原报告的"阶段 2"作废。
- **纯 Node 仍能做光栅预览**。用 `--disable-gpu` + SwiftShader 模拟无 GPU，`readPixels(1px)` 强制同步测速（2000 实例 + PBR 材质）：

| 分辨率 | 渲染器 | 中位单帧 | 范围 | PNG 体积 |
| --- | --- | --- | --- | --- |
| 1280×720 | SwiftShader（软件） | **94ms** | 83–208ms | 177,582 bytes |
| 256×256 | SwiftShader（软件） | **47ms** | 46–149ms | 32,490 bytes |

即 720p 约 10fps，比 Cycles CPU（720p/32spp ≈3.1s）快约 33 倍——但只有光栅效果，没有全局光照/路径追踪。

- **结论定稿**：无 GPU 环境下，"剔除 Python"只能做到"**默认不依赖 Python**"——`info` / `export_glb` / 预览渲染走纯 JS，成品级 PBR 出图与任意脚本仍必须由 Cycles CPU + bpy 承担。venv 改为可选安装（省 ≈734MiB），仅在需要成品图或脚本时启动。
- 推荐执行：**阶段 0 + 阶段 1**；阶段 2 取消；阶段 3 仅在明确放弃脚本能力时考虑。

## 一、先纠正一个容易搞错的前提（实测）

首轮我用 `about:blank` 探测，所有 Playwright 载体都显示 `navigator.gpu === undefined`，看起来"全都不支持 WebGPU"。但这个取证方式是错的：**WebGPU 只在 secure context 暴露，`about:blank` 不满足**。改用 `http://127.0.0.1`（localhost 属 potentially trustworthy origin）重测后，结论完全反转：

| 载体 | secure | `navigator.gpu` | `requestAdapter()` | adapter |
| --- | --- | --- | --- | --- |
| Playwright bundled Chromium **headless** | true | 有 | **null（失败）** | — |
| Playwright bundled Chromium **headed** | true | 有 | 成功 | intel gen-12lp |
| 系统 Chrome headless / headed | true | 有 | 成功 | intel gen-12lp |
| 系统 Edge headless / headed | true | 有 | 成功 | intel gen-12lp |
| bundled headless + `--enable-unsafe-swiftshader` | true | 有 | **null（失败）** | — |
| **生产包 Electron 33.4.11 渲染进程** | true（file://） | 有 | **成功** | **nvidia ampere** |

三条硬结论：

1. **现有 scene3d 的无头载体（Playwright bundled Chromium headless）跑不了 WebGPU**——它甚至连 SwiftShader 软件 adapter 都拿不到。而 `three-gpu-pathtracer` 最新版已经把 WebGL 路径追踪器整个移除了，只剩 WebGPU 路线。所以"换库"这条路被载体卡住了。
2. **生产包 Electron 自己是能跑 WebGPU 的**（nvidia ampere，Chromium 130.0.6723.191）。要上 GPU 路径追踪，载体得是 Electron 渲染进程（隐藏窗口 + offscreen），而不是现在这套无头 Chromium。
3. **无 GPU 的纯软件环境（典型是虚拟机）大概率拿不到 adapter**——SwiftShader 回退实测也是 null。而现在的 Cycles 是 `device='CPU'`，无 GPU 机器照样能渲染。**这是剔除 Python 最大的部署风险反转**。

## 二、bpy 到底被用到了多少

`server/src/blender/bpy_worker.py`（936 行）对 Blender 的实际调用只有四类：

- 渲染：`engine='CYCLES'|'EEVEE'`、`cycles.device='CPU'`、`samples` 1–4096（默认 32）、`use_adaptive_sampling=False`、**`use_denoising=False`**（`:707-752`）
- 图元：cube / sphere / cylinder / cone / plane / torus / monkey（`:430-436`）
- 导出：`bpy.ops.export_scene.gltf`（`:783-789`）
- 任意 Python：`run_blender_python`

**没有用到**修改器栈、物理、粒子、几何节点、材质节点树。也就是说：你以为在替换"Blender"，实际要替换的能力面窄得多。

## 三、另一个反直觉点：当前出图质量并不高

现在 Cycles 是 **CPU + 32 采样 + 关闭降噪 + 关闭自适应采样**，出来的就是典型低采样 Monte Carlo 噪点图。而 `three-gpu-pathtracer` 0.0.31 自带 **OIDN 降噪 + 上采样**，官方示例在 25–35 spp 就能出干净图。

所以"GPU 路径追踪画质不如 Cycles"这个直觉，在**当前这套配置**下并不成立：大概率噪点更少、观感更好。真正的损失不在画质，而在 Blender 生态本身（材质节点、修改器、物理模拟）——这些恰好现在没用。

## 四、四工具能力矩阵

| 工具 | 需要的能力 | 纯 Node 替代 | 判定 |
| --- | --- | --- | --- |
| `blender_info` | 版本 / 引擎可用性 / 对象数 | 静态信息 + three 场景统计 | **完全可替代** |
| `export_blender_glb` | 场景 → glb | three `GLTFExporter` 或 `@gltf-transform/core` 4.5.1 | **完全可替代**（场景由 JS 构建时） |
| `render_blender_scene` | PBR 光追出 PNG | 光栅预览：three WebGL2（实测 720p 94ms）；光追成图：无 | **无 GPU 下不可替代**（只能降级为光栅预览，成图仍靠 Cycles CPU） |
| `run_blender_python` | 任意 Python/bpy 脚本、场景状态跨调用 | 无 | **不可替代** |

候选库（npm 实查 2026-12-11）：`three-gpu-pathtracer` **0.0.31**（官方标注 WebGPU 版尚不稳定，需锁 `three-mesh-bvh` 0.10.1；只支持 MeshStandard/PhysicalMaterial）、`manifold-3d` 4.0.0（保证流形 CSG，WASM，Node 可用）、`@gltf-transform/core` 4.5.1。`three` 0.187.0 的 `WebGPURenderer` 在无 WebGPU 时自动回落 WebGL2。

## 五、收益与代价

| 维度 | 现状 | 收窄后 | 说明 |
| --- | --- | --- | --- |
| 包体 | venv 769,269,789 字节（≈734MiB，6837 文件） | 默认不随包 | 这是"纯粹性"最实在的收益 |
| 冷启动 | Python 冷启 0.9–1.1s，且必须容忍 60s 上限（正是你刚修的误判源头） | 复用现有浏览器池或按需启动 | 误判、孤儿进程、venv 运维三类问题一起消失 |
| 渲染耗时 | Cycles CPU 720p/32spp ≈3.1s | 光栅预览 720p **94ms**（SwiftShader 实测） | 预览快约 33 倍；成图仍 3.1s |
| 画质 | 低采样无降噪 | 可能更好（OIDN） | 但不可与历史出图逐像素比对，回归基线要重建 |
| 能力面 | 可跑任意 bpy 脚本 | 失去该能力 | 除非保留 Python |
| 部署门槛 | 无 GPU 也能渲染（CPU） | 光栅预览无 GPU 可用；**光追成图不可用** | 生产已确认无 GPU，故光追路线作废 |

## 六、建议的分阶段路径（按风险递增，每阶段可独立停下）

**阶段 0：切走"零损失"的两项（1–2 天，建议先做）**
- `blender_info` 改为 Node 静态信息；`export_blender_glb` 的"无 Blender 场景"分支改走 three `GLTFExporter`。
- venv 从"随包"改为"可选安装"，未安装时四个工具统一返回 `BLENDER_UNAVAILABLE`（优雅降级已有）。
- 验收：包体降 ≈734MiB；`export_glb` 与 bpy 导出做一次三角形数/包围盒一致性比对。

**阶段 1：渲染降级路径（3–5 天）**
- `render_blender_scene` 的"scene 描述"入口改走现有 scene3d 链路（WebGL2 光栅 + 现有 EffectComposer 后期）。这不是路径追踪，但能出图且零新增依赖。
- 验收：同一 scene 描述两种通路出图目视对比 + 耗时对比。

**阶段 2：已取消（生产环境无 GPU）**
- 生产无 GPU，`requestAdapter()` 不可用（SwiftShader 回退实测也是 null），WebGPU 路径追踪无法落地。
- `three-gpu-pathtracer` 0.0.31 已无 WebGL 路径，无需再评估；若将来换到有 GPU 的机器可重启此阶段。

**阶段 3：脚本能力替换（可选，工作量最大）**
- `run_blender_python` → 受限 JS 场景 DSL。这是唯一能让"技术栈纯 Node"真正成立的一步，也是唯一会**减少产品能力**的一步。

## 七、无 GPU 后的定稿方案

1. **阶段 0（立即做）**：`blender_info` 静态化、`export_blender_glb` 走 three `GLTFExporter`、venv 改可选安装。包体 -≈734MiB，默认路径不碰 Python，零能力损失。
2. **阶段 1（推荐做）**：`render_blender_scene` 增加"光栅预览"通路（复用现有 scene3d 链路，实测 720p 94ms），只有需要成品级 PBR 时才启动 Cycles CPU。
3. **阶段 3（待确认）**：是否保留 `run_blender_python`。保留 → bpy 改为按需启动；不保留 → 才可能彻底无 Python，但会削减产品能力。

这样生产环境的默认路径是纯 Node，Python 变成"可选加速器 / 成品渲染器"，不再是技术栈的必选项。

## 八、未核实项（不当作结论）

- `three-gpu-pathtracer` 的 Electron 实测**不再需要**：生产无 GPU，该路线已作废。
- Electron offscreen + WebGPU 路径同样作废。
- 软件光栅 94ms/720p 基于 `--disable-gpu` + SwiftShader 近似，非目标机实测；目标机若连核显也被禁用，数值可能更差。
- 阶段 0 的 glb 一致性比对未执行（实施时补）。

## 九、来源

- npm 版本与限制：`npm view` 实查 2026-12-11（`three-gpu-pathtracer@0.0.31`、`manifold-3d@4.0.0`、`@gltf-transform/core@4.5.1`、`three-mesh-bvh@0.10.1`）。
- `three-gpu-pathtracer` 文档站（WebGPUPathTracer 能力、WebGLPathTracer 已移除、OIDN 降噪）：https://gkjohnson.github.io/tools/docs/three-gpu-pathtracer/
- three.js `WebGPURenderer` 官方文档（无 WebGPU 时回落 WebGL2）：https://threejs.org/docs/pages/WebGPURenderer.html.md
- 本机实测：Electron 33.4.11 / Chromium 130.0.6723.191（UA 取自生产包渲染进程）；Playwright 1.58.2；three 0.187.0；Node v22.22.3。
- 代码依据：`server/src/blender/bpy_worker.py:430-436,707-752,783-789`；`server/src/tools/BlenderTools.ts:187-320`。