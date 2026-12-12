# GPU 硬件加速自适应（2026-12-12）

## 任务要求

### 用户原始 QUERY

> 虽然生成环境没有GPU，但是当前电脑是有GPU的，检测到GPU用GPU加速，检测不到GPU用CPU，深度分析代码，进行优化，并设计测试案例验证

（上文语境：此前实测结论为生产环境无 GPU，仅 SwiftShader 软件渲染下 WebGL2 可用，720p/2000 实例中位 94ms，比 CPU 还慢；WebGPU 需 secure context 与真实硬件。）

### 明确调整

无。

### 需求清单

- r1（must）：**运行时探测 GPU 能力**，有 GPU 走硬件加速，无 GPU 回落 CPU/软渲染，不因缺 GPU 报错或白屏。
- r2（must）：深度分析现有代码，找到"为什么有 GPU 却走了 SwiftShader"的真实原因并修复（含硬编码的禁用开关、错误的启动参数、渲染器选择策略）。
- r3（must）：优化渲染路径，使有 GPU 时性能相对当前 SwiftShader 路径有可测量提升。
- r4（must）：设计测试案例（探测策略纯函数单测 + 端到端渲染对比），并给出实测数值。
- r5（must）：不创建 Git 提交；结论区分"实测"与"推断"，不夸大。

## 环境理解

- 本机有两个可用适配器：**NVIDIA GeForce RTX 3080 Laptop GPU**（4GB，驱动 31.0.15.5176）与 **Intel Iris Xe**；`nvapi64.dll`、`nvcuda.dll` 均在位。另有 OrayIddDriver / Todesk 两个虚拟显示适配器。
- 代码内 GPU 相关开关盘点（全部）：
  - `server/src/scene3d/previewRenderer.ts:437` 硬编码 `--use-angle=swiftshader` + `--enable-unsafe-swiftshader`（**服务端无头预渲染被强制软渲染**）。
  - `electron/scripts/package-probe.cjs:1181` 探针也用 swiftshader（探针不识别真实 GPU 路径，不影响功能）。
  - `client/src/three/scene-runtime.ts:1277` `new THREE.WebGLRenderer({powerPreference:'high-performance'})`，无后端探测、无降级。
  - 主进程**未**调用 `app.disableHardwareAcceleration()`，也未传 `--disable-gpu`（已 grep 确认）。
- 关键环境事实：Playwright `headless: true` 默认启动 `chromium_headless_shell`（精简外壳，**不含 GPU 栈**），与完整 Chromium 的 new headless 是两个可执行文件。

## 规划及进度

### 当前计划

- [x] T1 探测本机 GPU 硬件与 Electron 实际 GPU 状态（完成）：四组配置实测确认根因是 **headless shell 无 GPU 栈 + 硬编码强制 swiftshader** 双重锁定。
- [x] T2 盘点代码中与 GPU 相关的开关/参数/渲染器选择逻辑（完成）：3 处开关已全部定位（见「环境理解」）。
- [x] T3 设计并实现自适应策略（完成）：新增 `server/src/scene3d/gpuProfile.ts`（`classifyScene3dRenderer` / `readScene3dGpuPreference` / `planScene3dLaunch` / `describeScene3dGpu`），`previewRenderer` 改为计划驱动启动 + 回退链（chromium → 系统浏览器 → headless shell），渲染结果与工具输出带 `backend=gpu|cpu`。
- [x] T4 测试案例与实测性能对比（完成）：`gpuProfile.test.ts` **17/17**；`previewRenderer.gpu.test.ts` **3/3**（`SCENE3D_GPU_E2E=1` 开启，默认 skip）。
- [x] T3 客户端侧（完成）：`scene-runtime.ts` 新增 `isSoftwareRenderer()`，软渲染时把像素比上限从 2 降到 1（仅当调用方未显式传 `maxPixelRatio`），并暴露 `gpuInfo()`。
- [x] T5 回归、重建 worker/生产包、探针（完成）：`build:scene-runtime`（845.7kb）、`agentWorker.cjs`、`workflowWorker.cjs` 均重建；全量 **1808 通过 / 58 跳过 / 4 失败**（4 项均为历史 flaky，逐个复跑通过）；`electron:pack` 成功；探针 **35/35**，其中 `runtime:browser` 已增强为回报真实后端：`chrome + WebGL OK; gpu=hardware(ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x000046A6))`。

### 未解决项与下一步

无待办。交付时需如实说明的局限：

- 本机实际选中用于渲染的是 **Intel Iris Xe 核显**（Windows 混合显卡下 D3D11 默认适配器），未强制切到 RTX 3080；指定独显需驱动侧首选 GPU 设置，代码层面做会绑死到某块卡，不值得。
- 无 GPU 的机器仍会落到 software 后端，慢是硬件事实；代码只能保证不崩、不误报、并如实标注 `backend=cpu`。
- 客户端 Electron 窗口自身的 GPU 状态（`app.getGPUFeatureStatus()`）未接入 UI，只做了软渲染下的像素比降级与 `gpuInfo()` 暴露。

## 关键证据及证据分析

### 实测：四组浏览器配置（2000 实例 @1280×720，60 帧中位）

| 配置 | UNMASKED_RENDERER | 中位耗时 | p95 |
|---|---|---|---|
| A 现状（headless-shell + `--use-angle=swiftshader`） | SwiftShader Device (Subzero) | 37.40ms | 70.70ms |
| B headless-shell + 去掉 gl 参数 | SwiftShader（**不变**） | 37.80ms | 76.00ms |
| C 完整 Chromium `channel:'chromium'` + 不强制 gl | **Intel Iris Xe · Direct3D11** | **2.00ms** | 3.00ms |
| D C + `--use-angle=d3d11 --ignore-gpu-blocklist` | Intel Iris Xe · D3D11 | 1.90ms | 2.90ms |

结论：A→B 几乎无差异证明**参数不是主因**，`headless_shell` 本身没有 GPU 栈才是；换 C 后同一负载 **18.7×**。D 与 C 同为硬件，启动更快 1.83s vs 3.89s，但 `--ignore-gpu-blocklist` 在老旧驱动上有崩溃风险，故 `auto` 不启用，仅显式 `hardware` 偏好时才可能考虑。

### 端到端实测（同一 200-box + 阴影地面场景 @1280×720，含浏览器启动）

| 偏好 | 实际后端 | 单次总耗时 | coverage |
|---|---|---|---|
| `auto`（默认） | Intel Iris Xe · D3D11（硬件） | 5198ms / 3488ms | 0.4670 |
| `software` | SwiftShader（软件） | 6178ms / 5847ms | 0.4482 |

- 单次总耗时只差 1.67×，因为里面含 2~4s 浏览器启动固定成本；纯渲染部分差 18.7×（见上表微基准）。
- coverage 相差 1.88%（<2% 断言通过）：说明换后端只影响速度，不改变构图。

## 工具使用与问题反馈

- **陷阱**：Playwright `headless: true` 默认不是普通 Chrome，而是 `chromium_headless_shell`；它**不含 GPU 栈**，所以即使删干净所有 `--use-angle` 参数也拿不到硬件（实测 A/B 两组 renderer 完全一致）。必须用 `channel: 'chromium'`（完整 Chromium 的 new headless）或系统 Chrome/Edge。
- 离线生产环境的回退链：`chromium` → 系统浏览器 channel（`detectSystemBrowserChannel`）→ 默认 headless shell。前两者不可用时仍能出图（软渲染），不白屏。
- `--ignore-gpu-blocklist` 实测能硬件渲染且启动更快（1.83s vs 3.89s），但老驱动可能崩，`auto` 不启用。
- 全量回归 **1808 通过 / 58 跳过 / 4 失败（3 文件）**：其中 `DocumentWorker.real`、`GitService`（超时）、`WorkflowRunner` 单独复跑均通过；`AgentWorkerNodeE2E` 单独复跑 **8/8** 通过。该测试第 91 行断言「第二个 worker 的 init 事件早于第一个 text 事件」，依赖两个真实子进程的 OS 调度顺序，无任何保证，属已知 flaky，与本次改动无关。
- 包内证据：探针增强后 `runtime:browser` 报 `gpu=hardware(...)`；日志里与首选 `channel=chromium` 相关的回退未打印，说明包内环境用了系统 chrome channel（同样含 GPU 栈）——即完整 Chromium 不可用时回退链生效且仍拿到硬件。

## 中间产物与文档

- 新增：`server/src/scene3d/gpuProfile.ts`（后端分类 + 启动计划 + 文案）、`gpuProfile.test.ts`（17 例）、`previewRenderer.gpu.test.ts`（3 例，默认跳过）。
- 改造：`server/src/scene3d/previewRenderer.ts`（计划驱动启动 + 回退链 + 页面探测 + 结果带 `gpu`）、`server/src/tools/Scene3dTools.ts`（输出 `backend=gpu|cpu`，软渲染时给出“慢属预期”提示）、`client/src/three/scene-runtime.ts`（软件后端降像素比 + `gpuInfo()`）。
- 环境开关：`SCENE3D_GPU=auto|hardware|software`（默认 auto）、`SCENE3D_BROWSER_CHANNEL`（指定 chrome/msedge）、`SCENE3D_GPU_E2E=1`（开启端到端用例）。
- 探测脚本（不入户）：`C:/Users/zhang/AppData/Local/Temp/gpu-probe/gpu-baseline.mjs`。
- 探针：`electron/scripts/package-probe.cjs` 的 `runtime:browser` 增加 GPU 自适应探测（不硬性要求 hardware，无 GPU 机器报 software 也算通过）。
- 本文件：`gpu-acceleration-20261212.md`。