# 3D P0 落地实施 + Blender 可嵌入性集成

## 任务要求

### 用户原始 QUERY

> P0 · 零新依赖、立刻可做（收益最大）
> 接入后期处理链（辉光/景深/调色/颗粒/抗锯齿），预览与无头导出同源生效
> 相机可动画 + 运镜预设（环绕/推轨/摇臂/手持）
> 多镜头 shots[] + ffmpeg 拼接、转场、字幕
> 雾、光束、确定性粒子
> HDRI 环境光
> 关键帧缩略图 → view_image 画面质检闭环
>
> 先进行架构规划，再分解任务，再拆解步骤，再落地实施，再设计测试案例。
> Blender 可以内嵌集成？建立单独的blender worker进程，如果可以内嵌集成成为Agent的工具，那么就集成blender，如果集成不了，就不安装blender

### 明确调整

- 2026-12-11：用户确认实施上一轮评估中的 P0 六项，并要求按「架构规划 → 任务分解 → 步骤拆解 → 落地实施 → 测试案例」顺序推进。
- 2026-12-11：Blender 集成条件——能以独立 worker 进程内嵌为 Agent 工具就集成，否则不安装。
- 2026-12-11：用户要求继续优化并设计测试案例，确保无功能与性能问题；并要求评估 Blender worker 是否可从 Node 子进程换成 Electron utilityProcess。

### 需求清单

- r1（must）：后期处理链（辉光/景深/调色/颗粒/抗锯齿）接入渲染运行时，交互预览与无头导出同源生效。
- r2（must）：相机可动画，并提供环绕/推轨/摇臂/手持运镜预设。
- r3（must）：多镜头 `shots[]`，ffmpeg 拼接、转场、字幕。
- r4（must）：雾、光束、确定性粒子。
- r5（must）：HDRI 环境光。
- r6（must）：关键帧缩略图产出，并形成 `view_image` 画面质检闭环。
- r7（must）：先给架构规划与任务/步骤分解，再实施，再设计测试案例；测试不得为掩盖问题而放宽断言。
- r8（must）：判定 Blender 是否可作为独立 worker 进程内嵌为 Agent 工具；可则集成（含安装），不可则不安装并如实说明。
- r9（must）：保持向后兼容——既有 scene3d/v1 场景不传新字段时行为不变；时间轴确定性（同 t 同帧）不破坏。
- r10（must）：不创建 Git 提交。
- r11（must）：继续优化 Blender 集成与 3D P0 能力，并设计功能与性能测试案例，确保无功能与性能问题。
- r12（must）：评估 Blender worker 是否可改为 Electron utilityProcess，给出有代码依据的结论；可行且风险可控则实施，否则保留现状并说明原因。

## 环境理解

- `client/src/three/scene-runtime.ts`（1615 行）单入口 `createPreview(spec, options)`：renderer（antialias / sRGB / ACES / exposure / PCFSoft 阴影）、`applyCamera()`（静态 position/target/fov）、RoomEnvironment（`environment !== 'none'`）、handle 提供 `stats()` / `setTime(seconds)`；末尾 `renderPreview`。交互预览与无头导出共用这一份 runtime。
- `server/src/scene3d/spec.ts`：15 种对象类型、4 类灯光、8 类轨道属性、5 种缓动；`validateScene3dSpec` + `formatScene3dIssues` 为校验入口。
- `server/src/tools/Scene3dTools.ts`：8 个工具；`encodeVideoFrames` / `encodeAudioFile` 走 ffmpeg。
- `server/src/scene3d/previewRenderer.ts`：127.0.0.1 随机端口 + 随机 token 的 `/s/<token>/` 静态服务（直接读工作区文件）→ Playwright Chromium 打开内联 HTML → `window.__scene3d` → 截图。**HDRI 资产可直接复用该服务加载，不需新增网络面**。
- Blender 可嵌入性（已判定）：PyPI `bpy 5.2.2` 要求 `Python ==3.13.*`，本机 Python 3.13.13 匹配（4.5.x 需 3.11，不匹配）；D 盘剩余 855G；download.blender.org 与清华镜像均可达（HTTP 200）。结论：**可内嵌**，采用「独立 worker 进程 + Python 模块 bpy」形态，不依赖 blender.exe。
- venv 基座解释器为系统 Python 3.13.3（`C:\Users\zhang\AppData\Local\Programs\Python\Python313\python.exe`），不是沙箱的 3.13.13；子代理选系统 Python 的理由是沙箱那份随应用更新可能被替换、会导致 venv 失效。待用户确认。

## 规划及进度

### 当前计划

### 架构方案

四层结构，新增字段全部**可选**，schema 保持 `scene3d/v1`，旧场景零改动：

1. **规范层**（`server/src/scene3d/spec.ts`）：新增 `render.post`、`render.fog`、`render.hdr`、`camera.motion`、`objects[].type ∈ {particles, beam}`、`shots[]`、`subtitles[]`，并允许动画轨道 target 为 `camera`。
2. **校验层**：沿用 `validateScene3dSpec`，对新字段做上限与类型校验，错误信息走 `formatScene3dIssues`。
3. **运行时层**（`client/src/three/scene-runtime.ts`）：后期链、雾、粒子、光束、HDRI、相机运动均在此实现**一次**；预览与无头导出同源生效。
4. **工具/导出层**（`Scene3dTools` + `previewRenderer` + ffmpeg）：多镜头逐镜头出帧后拼接（xfade 转场、字幕），关键帧缩略图产出供 `view_image` 质检。

**确定性铁律**：所有随时间变化的量必须是 `t` 的纯函数——粒子位置由 `seed + t` 推导，胶片颗粒种子由 `round(t * fps)` 推导；禁止 `Math.random` / `Date.now` / 累积状态，保证「同一 t 同一帧」。

**纯函数可测性**：相机运动/粒子数学放 `client/src/three/cinematics.ts`（无 three 依赖，client vitest 覆盖）；镜头时间线与 ffmpeg 参数构造放 `server/src/scene3d/cinematics.ts`（server vitest 覆盖），避免跨包重复实现。

### 任务分解与步骤

- [x] T1 取证现状结构与 Blender 可嵌入性，形成架构方案。
- [x] T2 任务分解与步骤拆解。
- [x] T3 后期处理链（P0-1）：`render.post`（bloom/dof/vignette/grain/colorGrade/aa）规范 + 校验；runtime 懒建 `EffectComposer`（RenderPass → UnrealBloomPass → BokehPass → OutputPass → 调色/颗粒/暗角 ShaderPass → SMAA/FXAA），未配置 `render.post` 时保持直出；颗粒按 `round(t*fps)` 播种。
- [x] T4 相机动画与运镜（P0-2）：规范允许轨道 `target: "camera"`（position/target/fov，含 `.x/.y/.z`；场景内存在名为 `camera` 的对象时保持 v1 对象语义）；`client/src/three/cinematics.ts` 实现 orbit/dolly/crane/handheld 纯函数；runtime `applyCameraAt(t)` = 静态基准 → camera 轨道 → 运镜预设（`motionFrom`/`motionTo` 可限定时间窗）。
- [x] T5 雾/光束/粒子/HDRI（P0-4/5）：`render.fog`（near/far 线性，否则指数雾）；对象类型 `beam`（加法混合光锥，沿 -Y）与 `particles`（`particleField(seed, t)` 确定性点云 + 逐粒子粒径/闪烁）；`render.hdr`（`.hdr`/`.exr`）经既有 `/s/<token>/` 静态服务用 HDRLoader/EXRLoader 加载，`environment: "hdr"`。
- [x] T6 多镜头与质检闭环（P0-3/6）：规范 `shots[]`（name/duration/transition/transitionDuration/camera）与 `subtitles[]`；`render_3d_animation` 命中 `shots` 时逐镜头出帧 → `encodeShotsVideo`（xfade 转场 + subtitles 烧录，缺 libass 自动回退并保留 `subtitles.srt`）；新增 `render_3d_keyframes` 工具并注册到 AgentService；`3d-asset` 技能新增 3.4 节与「多镜头 + 后期 + 质检」调用流程。
- [x] T7 测试：规范校验（合法/非法/上限/旧资产兼容）、纯函数（运镜/粒子/颗粒种子/镜头时间线/xfade 参数/SRT/关键帧抽样）、真实渲染（多镜头全链路 + 同 t 同帧字节一致）、变体矩阵定位时间轴驱动。
- [x] T8 Blender worker（判定：可内嵌，已集成）：独立 Node worker（`electron/src/workers/blenderWorker.ts` → `dist/workers/blenderWorker.cjs`）守护常驻 bpy Python 子进程，走 NDJSON 协议；`tools/blender-venv`（Python 3.13 + bpy 5.2.2，748M）；工具 `get_blender_info` / `run_blender_python` / `render_blender_scene` / `export_blender_glb` 已注册到 AgentService，失败一律返回结构化错误（`BLENDER_UNAVAILABLE` / `BLENDER_TIMEOUT` / `BLENDER_ERROR` 等），不阻断 Agent；新增幂等建环境脚本 `tools/setup-blender-venv.ps1`。
- [x] T9 回归验证与交付报告：双端类型检查、server/client 全量测试、worker 与主进程打包均通过；生产打包（会覆盖 `electron/release/win-unpacked`）未执行，留作用户决策项。
- [x] T10 utilityProcess 评估（结论：不能直接替换，保留 Node 子进程）：官方文档确认 `utilityProcess` 仅主进程可用、且不支持 stdin（设为非 `ignore` 会报错），通信走 `postMessage`；而 `BlenderProcessClient` 运行在 Agent utilityProcess 内部，协议是 stdin/stdout 上的 NDJSON。改为 utilityProcess 需要「主进程中继 + 传输层改写」，属架构改动，本轮不实施。
- [x] T11 继续优化与测试：修复「Python 冷启动慢时工具层兜底误判超时」——新增 `progress(python-start)` 协议消息，worker 拉起 Python 前上报，客户端仅对该请求放宽一次兜底，热态与挂死检测保持原口径；新增 `blenderRobustness.test.ts` 3 项（慢启动不误判 / 父进程退出不留孤儿进程 / 真实 bpy 时延上限）与 3D 后期链性能回归用例。

### 未解决项与下一步

- P0 六项（T3–T7）与 Blender 集成（T8）均已实施并验证；T9 回归通过。
- 待用户决策：生产环境如何提供 Blender 环境——① 随包携带 `tools/blender-venv`（+约 750MB，离线即用）；② 目标机预置 venv 并设 `BLENDER_PYTHON`（包体积不变，需运维步骤）；③ 不提供，工具返回 `BLENDER_UNAVAILABLE`（不阻断 Agent）。当前打包配置未改动。
- 未实测：后期链在大分辨率下的耗时；多镜头 ffmpeg 在长时长/多镜头下的耗时（仅验证了 2 镜头 10 帧）；`BLENDER_PYTHON` 指向外部环境的生产路径（仅验证了仓库内 venv）。
- 后台子代理的最终报告已回传，与主任务独立复核一致（见证据）。
- 待用户确认：venv 基座用系统 Python 3.13.3 还是沙箱 3.13.13（后者需重建 venv）。
- 子代理报告的已知限制：worker 是 Node 子进程（`process.execPath` + `ELECTRON_RUN_AS_NODE=1`），不是 utilityProcess；Python 沙箱（audit hook）不是安全边界；取消/超时只能杀 Python 进程，进程内场景随之丢失；空闲 10 分钟、崩溃、超时都会重启 Python；`render` 固定 Cycles CPU，EEVEE 仅在显式 `probeGpu` 时探测；Windows 强杀约 0.5s 延迟；`run_python` 只捕获 Python 层输出。
- 子代理未验证：在真实 Electron Agent worker 进程内运行、打包后 venv 加载、macOS/Linux。
- utilityProcess 改造方案（若需要）：主进程新增 Blender worker 管理器 + 会话级 IPC 中继，传输改为 `postMessage`；涉及 `BlenderProcessClient` 的发送/取消/就绪路径、`blenderWorker.ts` 入口、新增主进程模块与 IPC 注册。当前未实施。

## 关键证据及证据分析

- 类型检查：server `npm run typecheck`、client `npx tsc --noEmit` 均无错误（T3–T6 全部改动后）。
- 单元测试：server `src/scene3d/cinematics.test.ts` 5 项、`src/scene3d/spec.test.ts` 24 项、`src/tools/Scene3dTools.test.ts` 24 项（9 项渲染用例默认跳过）全通过；client `src/three/cinematics.test.ts` 8 项全通过。
- 真实渲染（`RUN_3D_RENDER_TEST=1`，PATH 挂本机 ffmpeg）：
  - 多镜头用例返回 `shots=2 total=2s @5fps = 10 frames`、`- wide: 1s frames=5 transition=fade(0.3s)`、`subtitles: …（已烧录进视频）`、`video: …/animation.mp4 (3.1KB)`、`coverage min=4.2% max=4.9%`；`render_3d_keyframes` 返回 `keyframes=2`。
  - 确定性用例：t=0.5 两次渲染 PNG 字节一致，t=1.5 字节不同。
- 变体矩阵（临时脚本，已删除）：重建运行时产物前，`post-only`/`particles-only`/`handheld-only`/`all` 两帧字节相同（时间轴未驱动画面）；重建后四者两帧均不同，`all` 覆盖率 24.2%；`beam-only`/`fog-only` 静态不变，符合预期；`plain-track` 始终不同。
- 目检：真实渲染图中光束锥体、辉光球体与粒子均在画面内（临时目录已删除）。
- 发现并修复的缺陷：① `buildXfadePlan` 转场归属与 `normalizeShots` 文档不一致（原用下一镜头的转场），改为当前镜头归属，混合链中的 cut 以 1 帧交叉近似硬切（xfade 不接受 duration=0）；② 无头导出加载预构建 `electron/dist/three/scene-runtime.js`，改源码后未重建会导致无头端仍跑旧运行时（已 `npm run build:scene-runtime` 重建，产物 845.2kb）。
- 回归（server 全量）：167 文件通过 / 1 失败 / 5 跳过，1618 项通过 / 46 跳过。唯一失败为 `src/workflow/WorkflowRunner.test.ts > returns the first successful branch when fork.compete is enabled`（期望 `fast` 得到 `slow`），属竞速用例在全量并发负载下的抖动：单文件复跑 37/37 通过；本轮未改动 workflow 任何代码。
- 回归（client 全量）：36 文件 215 项全通过。
- HDRI + 景深真实渲染（临时用例，已删除）：4×2 最小 Radiance `.hdr` + `environment: "hdr"` + `render.post.dof`，渲染成功且无报错，`coverage=82.2% meanLuma=0.762`；目检可见辉光球体与模糊的环境背景。
- 未执行：生产打包（`electron` 下 `pnpm run build` / `pack`）。前者会 `clean` 并重建 `electron/dist`，后者会覆盖生产目录 `electron/release/win-unpacked`；需用户确认后再做。
- Blender 集成（主任务一手复核）：`src/blender` 5 文件 53 项通过 / 1 项跳过（含真实 bpy 端到端）；新增 `src/tools/BlenderTools.test.ts` 6 项全通过（含真实 bpy 的 info → run_python（返回 `5.2.2 LTS`）→ Cycles 渲染 → glb 导出全链路）；`npm run build:blender-worker` 产出 `dist/workers/blenderWorker.cjs` 66.7kb；`npm run build:agent-worker` 通过；`tools/setup-blender-venv.ps1` 幂等复跑通过（`bpy 5.2.2 LTS`）。
- 回归（注册 Blender 工具后 server 全量）：169 文件通过 / 5 跳过，1625 项通过 / 46 跳过，无失败；上一轮全量中 `WorkflowRunner` 竞速用例的抖动本次未复现。
- 子代理回传证据：wheel 338,211,575 字节；venv 769,269,789 字节（6837 文件）；安装 125s（清华镜像）；Cycles CPU 64×64 / 1 采样 512ms，PNG 6189 字节；glb 1944 字节、12 三角面；GPU 探测 `headlessGpu=true, eeveeRenderable=true, backend=OPENGL, NVIDIA GeForce RTX 3080 Laptop GPU`，2.86s（另一次冷启动 35s）；沙箱拦截（网络 / 子进程 / 目录外写入）返回 `BLENDER_SANDBOX_VIOLATION`；venv 改名时依赖 bpy 的 24 项全部 skip、其余 30 项通过；`vitest run src/blender` 连跑两轮均为 53 通过 / 1 跳过。
- utilityProcess 评估证据：Electron 官方文档 `utilityProcess`（Process: Main；`stdio` 仅支持 stdout/stderr，stdin 非 `ignore` 报错）；仓库内 `utilityProcess.fork` 全部位于 `electron/src/main/**`，server 侧 6 个工具进程客户端（DuckDb / Document / Office / Pg / EsbTcp / Image）均为 `spawn` + `ELECTRON_RUN_AS_NODE=1`；Agent worker 自身是 utilityProcess（`electron/src/workers/agentWorker.ts`）。来源：https://www.electronjs.org/docs/latest/api/utility-process
- Blender 实测时延（本机）：冷启动 info 891–1095ms、热态 info 1–2ms、256² / 16 采样渲染 516–590ms、glb 导出 75–84ms；1280×720 / 32 采样渲染约 3.1s。
- 3D 无头渲染（SwiftShader）720p、19 次渲染合计：直出约 1.2s、后期链约 5.7s、后期+景深约 9.9s；后期链与景深各增加约 4s 量级，无病态退化。
- 新增用例：`src/blender` 6 文件 56 项通过 / 1 项跳过（含慢启动不误判、无孤儿进程、时延上限）；`Scene3dTools` 后期链性能用例通过（`RUN_3D_RENDER_TEST=1`）；server 类型检查通过。
- 过程中的一次错误修正：先把 Python 启动上限无差别加进每个请求的兜底，导致 `BlenderProcessClient` 挂死检测用例超时（1s 操作需等 66s）；改为 worker 上报 `python-start` 后仅对该请求放宽一次，挂死检测恢复原口径并通过。

## 工具使用与问题反馈

- 上一轮评估报告：`3d-scifi-capability-review-report-20261211.md`（P0/P1/P2 方案与缺口取证）。
- 无头渲染运行时是预构建产物：任何 `client/src/three/scene-runtime.ts` 改动后必须执行 `electron` 下 `npm run build:scene-runtime`，否则 `previewRenderer` 仍加载旧的 `electron/dist/three/scene-runtime.js`；`build:workers` 已包含该步骤，打包链路不受影响。
- 本机 ffmpeg 仅在 `lightsandbox/native/bin/ffmpeg`，不在通用 PATH；带视频编码的渲染验证需临时把它加入 PATH（工具本身按 ENOENT 回退为「未找到 ffmpeg」，不阻断）。
- 测试中三处失败已处理：两处为测试期望写错（fps=0 回退 30fps、orbit 起始角在 +Z 方向），一处为实现与文档契约不一致（转场归属），按契约修实现而非放宽断言。
- Blender 环境变量：`BLENDER_PYTHON`、`BLENDER_WORKER_ENTRY`、`BLENDER_WORKER_SCRIPT`、`BLENDER_WORKER_IDLE_TIMEOUT_MS`（默认 600000）、`BLENDER_WORKER_MAX_QUEUE`、`BLENDER_WORKER_READY_TIMEOUT_MS`（Node worker 就绪，默认 15s）、`BLENDER_PYTHON_READY_TIMEOUT_MS`（Python 侧启动含 import bpy，默认 60s）。上一轮记的「报告名待核」已核实：两者是不同层的变量，都真实存在，不是笔误。
- 改 `electron/src/workers/blenderWorker.ts` 后必须重建 `electron/dist/workers/blenderWorker.cjs`（`npm run build:blender-worker`），否则端到端与健壮性用例测的是旧 worker。
- utilityProcess 评估来源：Electron 官方文档 https://www.electronjs.org/docs/latest/api/utility-process （本次已 webfetch 核对）。
- venv 自带 `.gitignore`（内容 `*`），本就不会被跟踪；`.gitignore` 里新增的 `tools/blender-venv/` 只是显式声明。

## 中间产物及文档

- `3d-scifi-capability-review-20261211.md`、`3d-scifi-capability-review-report-20261211.md`（已交付）。
- 新增：`client/src/three/cinematics.ts`（+ `.test.ts`）、`server/src/scene3d/cinematics.ts`（+ `.test.ts`）、`server/src/blender/*`（含本轮新增 `blenderRobustness.test.ts`）、`server/src/tools/BlenderTools.ts`（+ `.test.ts`）、`electron/src/workers/blenderWorker.ts`、`electron/scripts/build-blender-worker.mjs`、`tools/setup-blender-venv.ps1`。
- 修改：`client/src/three/scene-runtime.ts`、`server/src/scene3d/spec.ts`、`server/src/tools/Scene3dTools.ts`、`server/src/services/AgentService.ts`、`server/src/config/skills/3d-asset/SKILL.md`、`electron/package.json`、`.gitignore`、`spec.test.ts` / `Scene3dTools.test.ts`，以及本轮修改的 `blenderProtocol.ts` / `BlenderProcessClient.ts` / `BlenderPythonProcess.ts` / `blenderWorker.ts`。
- `tools/blender-venv/`（748M，已 gitignore，不入库）。
