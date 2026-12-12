# opencv4nodejs 集成与视频换脸工具（2026-12-11 23:37）

## 任务要求

### 用户原始 QUERY

> 把opencv4nodejs集成到工具集里，我想让Agent利用opencv4nodejs实现视频换脸功能，并设计测试案例验证，同样计算任务交给 opencv4 worker执行，agent负责调度工具

### 明确调整

无。

### 需求清单

- r1（must）：把 opencv4nodejs 接入工具集，作为**独立 worker 进程**承载计算，Agent 侧只做调度（沿用现有 `*-worker` + `ToolManager` 模式）。
- r2（must）：实现**视频换脸**工具（输入源视频 + 目标人脸图，输出换脸视频）。
- r3（must）：设计并跑通测试案例验证（worker 协议、单帧/短视频换脸、异常输入、断网离线可用）。
- r4（must）：沿既有基线（server 175 文件 / 1677 通过、client 38 文件 / 235 通过、探针 34/34），不回归；不创建 Git 提交。
- r5（must）：离线可用（生产无网络、无 GPU、Windows）；如实说明能力边界，不夸大换脸质量。
- r6（must）：换脸工具**默认不加载**，仅在用户指令命中的按需激活（减少 system prompt token）。
- r7（must）：换脸相关资产统一落在工作区 `swap_face/` 目录下。
- r8（must）：3D 工具（scene3d / blender）同样改为按需加载，不默认注册。

## 环境理解

- 工程根 `D:\web-ide-agent`：pnpm workspace（client / server / electron），Electron 36.9.5（内置 Node 22.14 / ABI 127），生产服务端独立 **Node v22.21.1**。
- 已有原生模块先例：`sharp@0.35.6`（N-API）、`@duckdb/node-api`、`docling.rs`、`node-pty`——均 N-API + 预编译二进制 + `afterPack` 复制运行库。
- 已有 worker 先例：19 个 `electron/src/workers/*.ts`，用 `utilityProcess` + NDJSON 协议（如 imageWorker / documentWorker）。
- **生产无 GPU**；离线环境不能依赖系统 OpenCV SDK、CMake、Visual Studio 编译链。
- 待核（关键）：`opencv4nodejs` 的维护状态、Node 22/ABI 127 兼容性、是否有 Windows 预编译包；若无，则必须换实现路径。

## 规划及进度

### 当前计划

- [x] T6 按需加载：新增 `LazyToolGroups.ts` + 入口工具 `activate_tool_group(group)`（schema 仅 group），AgentService 默认只注册入口；`systemPrompt` 仅留一行"存在性"提示；激活后返回 help（含能力边界），不常驻 prompt。
- [x] T7 资产目录：`swap_face/images`（图片/批量）、`swap_face/videos`（视频），新增纯函数 `swapFaceDir(root, kind)` 便于断言。
- [x] T8 验证与重建包：lazy 契约测试 7/7；server 全量 1699 通过（GitService 并发 flaky，单独 19/19）；`pnpm run pack` 成功，探针 **35/35**（含 `opencv:worker-runtime`）。
- [x] T9 3D 工具按需化：新增 `scene3d`（9）与 `blender`（4）两组；移除 AgentService 默认注册；`knownTools` 合并按需组名避免 workflow 误报；lazy 契约测试扩到 **12/12**；全量 **1706 通过 / 0 失败**；重打包探针 **35/35**。

- [x] T1 可行性取证：`opencv4nodejs` 两版均需 OpenCV SDK 编译，离线不可复刻 → 弃用；改 `opencv-wasm`。
- [x] T2 方案定稿：`opencv-wasm` + `sharp` + 既有 ffmpeg；计算全部在独立 worker，不做自动检测。
- [x] T3 实施：`opencvProtocol.ts`（NDJSON/错误码）、`swapEngine.ts`（OpenCV resize+椭圆羽化遮罩，raw 像素 alpha 融合）、`videoFaceSwap.ts`（ffmpeg 抽帧→逐帧→重编码保音轨）、`opencvWorkerMain.ts`、`OpenCvProcessClient.ts`（单 scope 池/串行队列/取消回收/进度回报）、`OpenCv4Tools.ts`（4 个工具：inspect_opencv / swap_face_image / swap_face_batch / swap_face_video）、`build-opencv-worker.mjs`、AgentService 注册、`package.json` 脚本。
- [x] T4 测试与验证：引擎 6/6；worker 真实进程 10/10（含视频链路）；server 全量 1691 通过（2 个并发 flaky 文件单独跑 27/27）。
- [x] T5 打包与探针：`resources/workers/opencv4Worker.cjs` 已入包；新增 `opencv:worker-runtime` 实测 wasm 加载；探针 35/35；生产包已重建。
- [ ] T10（待用户决策）：自动人脸检测（Haar XML / ONNX / tfjs-node 三选一）、ffmpeg 是否随包分发、长视频性能与画质调参。

#### 按需加载扩展（r8）

- 新增组：`scene3d`（9 个工具：create_3d_scene / render_3d_preview / render_3d_animation / render_3d_keyframes / render_3d_audio / inspect_3d_asset / check_3d_asset / list_3d_assets / register_3d_asset）、`blender`（4 个：get_blender_info / run_blender_python / render_blender_scene / export_blender_glb）。
- AgentService 不再默认注册这两块（原注册逻辑迁到 `registerScene3dTools()` / `registerBlenderTools()`，由 `activateLazyToolGroup` 分发；`registerFaceSwapTools()` 同构）。顺序改为「注册成功后再记激活」，避免假激活状态。
- workflow 校验的 `knownTools` 合并所有按需组工具名（`tool_unknown` 只是 warning，不合并会误报）。
- 系统提示仍只一行，列出三个组名与触发场景。

### 未解决项与下一步

- 生产包已重建（含按需加载改动）：`electron/release/win-unpacked`，探针 35/35。
- 按需加载代价：首次使用某组多一次 `activate_tool_group` 往返；换来的是每个会话不再常驻 **17 个工具 schema**（换脸 4 + scene3d 9 + blender 4），默认只留 1 个入口。
- 激活状态按会话存在 `AgentService.lazyGroupsActivated`（`ToolManager` 是实例字段），不污染其它会话；重复激活幂等。
- 目标机若无 ffmpeg，`swap_face_video` 返回 `FFMPEG_UNAVAILABLE`（图片/批量换脸不受影响）；ffmpeg 不随包分发，是否分发待运维决策。
- 已消除疑虑：asar 打包态 `opencv-wasm` 的 `opencv.wasm` 定位实测可用（探针 `opencv:worker-runtime` 真启动 worker：pid=61368、2864ms、wasm OK）。
- 未做 GUI 手工冒烟：本轮无 renderer/preload 改动；探针已覆盖 worker 启动、wasm 加载、browser/WebGL、agent-worker 模块解析。
- 视频换脸适用模型：**固定机位 + 单一人脸框**；移动镜头需分段调用，多人可用 `swap_face_batch`（同一框）或多次调用（不同框）。
- 全量回归存在并发 flaky：`GitService.test.ts` / `AgentWorkerNodeE2E.test.ts` 在 182 文件并发时偶发失败，单独串行 27/27 通过，属测试资源竞争（视频用例会 spawn ffmpeg 子进程）。

## 关键证据及证据分析

### T2 方案定稿（实测后）

**结论：不能直接装 opencv4nodejs，改用纯 wasm 的 `opencv-wasm` + 既有 sharp + 既有 ffmpeg，计算全部在独立 worker。**

实测对照（探针目录 `C:\Users\zhang\AppData\Local\Temp\ocv-probe-233858`）：

| 候选 | Node 22 实测 | 结论 |
|---|---|---|
| `opencv4nodejs@5.6.0` | 需 OpenCV SDK 或 auto-build；本机无 SDK；停更 2022-05 | 弃用（离线不可复刻） |
| `@u4/opencv4nodejs@7.1.2` | 同上，需 OPENCV_*_DIR + node-gyp | 弃用 |
| `@techstark/opencv-js@5.0.0` | 浏览器构建，Node 下 90s 未触发 `onRuntimeInitialized` | 弃用 |
| **`opencv-wasm`** | **require 119ms 同步就绪**，`Mat/cvtColor/warpAffine/getRotationMatrix2D/CascadeClassifier/resize/ellipse/GaussianBlur/addWeighted/matchTemplate` 均可用 | **采用** |

**检测链路取证（决定能否自动找脸）——最终结论：不做自动检测，改由调用方给 faceBox**：
- `CascadeClassifier` 需外部 Haar XML，8 个镜像全部失败（最好 326704/930127 字节，其余 502/SSL/截断）→ 包内无数据、离线不可靠。
- `@vladmandic/face-api@1.7.15` 包内确实自带权重（tiny_face_detector / face_landmark_68 / ssd_mobilenetv1），但两条入口在 Node 22 下均崩：node 入口 `Cannot find module '@tensorflow/tfjs-node'`（原生 libtensorflow 缺失），esm 入口 `this.util.TextEncoder is not a constructor`。装 `@tensorflow/tfjs` 纯 JS 后端后 `tf.tensor3d` 可用，但 face-api 尚未验证跑通。
- 因此**不把自动检测作为依赖**：`faceBox` 由 Agent/用户/上游检测结果给出。这是如实的能力边界，避免"看起来能自动找脸、实际跑不起来"。
- 检测若日后要做，三条可选路径（需用户决策）：① 随包分发 Haar XML（体积 ~930KB，需解决获取）；② 引入 onnxruntime + 人脸检测 ONNX 模型；③ 补齐 tfjs-node 原生构建。

**实现定稿（已落地）**：OpenCV 负责 `resize`（目标脸缩放）+ `ellipse`/`GaussianBlur`（羽化遮罩），`sharp` 负责编解码，融合在 raw 像素上做 alpha 混合（不依赖 `Mat.roi` 共享语义，实测虽共享但不必赌）。

**能力边界（必须写进文档与工具描述）**：
- `seamlessClone` = **undefined**（photo 模块未编入 wasm）→ 用“椭圆 mask + 高斯羽化 + `addWeighted`”手动融合，边缘会有可见接缝，属“换脸贴图”而非 deepfake。
- `imwrite` = **undefined** → 编解码全部交给 `sharp`（已有依赖，basecolor 已验证可用），OpenCV 只处理 raw 像素 `Mat`。
- `CascadeClassifier` 需外部 Haar XML（包内不带）→ 构建期获取一份随包分发（离线可用）。
- 无 GPU：全部 CPU/wasm，720p 单帧预计百毫秒级，视频需逐帧 + ffmpeg 合成。

### T1/T2 之外的实现证据
- `Mat` 实例方法 `copyTo/roi/convertTo/clone` 均为 function；`roi` 与父 Mat **共享内存**（写入父 Mat 同步可见，实测 200/200/200）；`resize` 输出 4 通道正常；`ellipse + GaussianBlur` 生成软边遮罩（2000 像素中 1169 非零、1058 处于软边区间）。
- 引擎单测 6/6 通过（含羽化过渡像素统计、scale 放大覆盖、越界框 clamp、过小图报错）。
- worker bundle `electron/dist/workers/opencv4Worker.cjs` 31.2KB（`opencv-wasm`/`sharp` external），`node --check` 通过。

### T1 可行性取证（一部分）
- `opencv4nodejs@5.6.0` 最后发布 `2022-05-12`（`npm view`），已停更 4 年；社区 fork 为 `@u4/opencv4nodejs@7.1.2`。
- 本机：CMake 存在（`C:\Program Files\CMake\bin\cmake`）、VS 2022 存在，但 **无 OpenCV SDK**（无 `C:\opencv*`）。`opencv4nodejs` 安装需 `OPENCV_INCLUDE_DIR/OPENCV_LIB_DIR/OPENCV_BIN_DIR` 或 auto-build（编译整份 OpenCV）→ **离线生产环境不可复刻**。
- ffmpeg 构建（gyan.dev 7.1.1）**不含 `facedetect` 滤镜**（`ffmpeg -filters | grep facedetect` 无结果）。
- 候选替代：`@techstark/opencv-js@5.0.0-release.1`（14.7MB，纯 wasm、无原生编译）；`@vladmandic/face-api@1.7.15`（23.7MB，可能自带模型）。
- 待核：OpenCV.js 在 Node 22 下能否加载 wasm；Haar cascade XML 数据源；face-api 是否自带权重（决定检测链路）。

## 工具使用与问题反馈

- **已修的真实 bug（视频链路）**：抽帧产物是 `.jpg`，而 `swapFaceOnImage` 固定输出 PNG；直接按原文件名写回导致 ffmpeg 按扩展名用 mjpeg 解码器读 PNG 数据，报 `bits ... is invalid` / `Decode error rate 1 exceeds maximum` → 重编码阶段失败。修法：写回前用 `sharp(...).jpeg({quality:92})` 转回 JPEG。教训：跨模块传递编码格式必须看扩展名与内容是否一致。
- 首轮 worker 真实进程测试 9/10 通过，唯一失败即上述视频用例。
- `opencv4nodejs` 无法离线落地：需 OpenCV SDK / node-gyp 编译，生产无网络无 SDK。
- face-api 两条 Node 入口均崩（`@tensorflow/tfjs-node` 缺失 / `TextEncoder` 构造失败），不作为依赖。
- Git Bash heredoc 在 CRLF 下不会正确终止（`warning: here-document ... wanted 'TSEOF'`），会写出一半文件；长 TS 文件改用 write/edit 工具。

## 中间产物与文档

新增源码（server/src/opencv/）：`opencvProtocol.ts`、`swapEngine.ts`、`swapEngine.test.ts`、`videoFaceSwap.ts`、`opencvWorkerMain.ts`、`OpenCvProcessClient.ts`、`OpenCvWorker.real.test.ts`；工具 `server/src/tools/OpenCv4Tools.ts`；构建 `electron/scripts/build-opencv-worker.mjs`；产物 `electron/dist/workers/opencv4Worker.cjs`（31.3KB，`opencv-wasm`/`sharp` external）。

验证数据：
| 项 | 结果 |
|---|---|
| 引擎单测 | 6/6 |
| worker 真实进程 | 10/10（含 10 帧视频换脸、临时帧清理、jpeg 输出、批量容错、异 scope PID 隔离） |
| server 全量 | 1691 通过 / 47 跳过 / 2 并发 flaky（单独 27/27） |
| client `tsc -b` | 0 错 |
| 打包探针 | **35/35**（新增 `opencv:worker-runtime`） |
| worker 裸依赖解析 | `opencv4Worker.cjs(2)` 全部可解析 |
| 按需加载契约 | **12/12**（3 组：face_swap 4 / scene3d 9 / blender 4；默认仅 1 个入口；分组激活互不牵连；未知组报错；schema 仅 group） |
| 全量回归（3D 按需化后） | **1706 通过 / 47 跳过 / 0 失败**（178 文件通过，5 skipped） |
| 生产包重建 + 探针 | **35/35** |

资产目录：`swap_face/images`（`swap_face_image` / `swap_face_batch`）、`swap_face/videos`（`swap_face_video`）；路径由纯函数 `swapFaceDir(root, kind)` 解析，已断言不逃出 `swap_face`。

工具能力：`inspect_opencv`（自检）、`swap_face_image`、`swap_face_batch`（≤50 张，单张失败不中断）、`swap_face_video`（crf/maxFrames、保音轨、帧目录自清理）。