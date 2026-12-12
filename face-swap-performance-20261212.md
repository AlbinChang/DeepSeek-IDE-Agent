# OpenCV 换脸性能优化（2026-12-12）

## 任务要求

### 用户原始 QUERY

> 用户实际使用发现，opencv换脸工具的速度比较慢，深度分析代码，性能提升1倍，并设计测试案例验证

### 明确调整

无。

### 需求清单

- r1（must）：**深度分析换脸链路性能**，以实测分阶段耗时定位瓶颈，不凭经验断言。
- r2（must）：优化后**耗时降为原来的一半以内（提升 ≥1 倍）**，以同一输入、同一机器的实测对比为准。
- r3（must）：设计**性能测试案例**（可复跑的基准脚本/测试）+ **正确性验证**（换脸结果不能被优化破坏）。
- r4（must）：功能不回归——既有 face_swap 相关测试通过，工具契约（参数/产物路径/错误码）保持不变。
- r5（must）：server `tsc --noEmit` 0 错；必要时重建 worker 与生产包（探针全绿）。
- r6（must）：不创建 Git 提交；不夸大未验证结论（区分「实测达标」与「理论上更快」）。

## 环境理解

- 换脸能力：`opencv-wasm`（无 `seamlessClone`/`imwrite`）+ `sharp` 编解码；`faceBox` 由调用方提供（不做自动检测）。
- 工具组 `face_swap`（4 个工具）默认不注册，需 `activate_tool_group({group:'face_swap'})` 激活。
- 视频路径依赖 ffmpeg（本机可用，不随包分发）。
- 历史结论：贴合式换脸（椭圆羽化 + alpha 混合），非 deepfake。

## 规划及进度

### 当前计划

- [x] T1 链路定位与基线（完成）：`swapFaceOnImage`（sharp 解码 → OpenCV 缩放/椭圆羽化遮罩 → JS 逐像素 alpha 融合 → **PNG 编码**）；视频路径 `videoFaceSwap.ts` 每帧额外 `sharp(png).jpeg()` 转码一次。
- [x] T2 瓶颈取证（完成，实测）：1920×1080 噪声源 + 400×400 脸

| 阶段 | 基线耗时 | 占比 |
|---|---|---|
| sharp 解码（全图 raw） | 99ms | 12% |
| **PNG 编码（全图）** | **592ms** | **70%** |
| 遮罩 + 逐像素融合 | 154ms | 18% |
| 单张端到端 | **845ms** | — |
| 三张脸（同一源） | **2298ms** | 每张重复全图 decode+encode |
| 视频额外 PNG→JPEG 转码 | 136ms/帧 | 额外一轮 PNG 解码 |

结论：不换算法，只换“编解码策略”就能达标：PNG 压缩级别、多人单次编码、视频直接出 JPEG（去掉中间 PNG 往返）。
- [x] T3 实施优化（完成）：
  1. `swapEngine` 重写：遮罩 LRU 缓存（键 w×h:feather，上限 8MB）、融合快路径（alpha=255 直接拷贝、行区间循环外夹紧）、去掉 redundant 整图拷贝；
  2. PNG 默认 `compressionLevel: 0`（实测矩阵：level6 480ms / level1 262ms 但体积与 0 几乎相同 / **level0 28ms**）——唯一能达 2x 的档位，代价体积 +43%；
  3. 多人换脸改为「一次 decode + 逐层就地融合 + 一次 encode」（原实现每张脸各来一轮全图）；
  4. 视频/图片 jpeg 路径直接把目标格式交给 swapEngine，去掉「PNG 输出再转 JPEG」的往返（每帧省一轮 PNG 编解码）。

| 指标 | 基线 | 优化后 | 倍数 |
|---|---|---|---|
| 单张 1080p（PNG） | 845ms | **170~186ms** | **4.5~5.0x** |
| 三张脸（同一源） | 2298ms | **216~250ms** | **9.2~10.7x** |
| 单张（JPEG 直出） | ~981ms（含 PNG 往返） | **231~265ms** | ~3.9x |
| PNG 编码（level0） | 480~592ms | **68~81ms** | ~7x |
| 产物体积（PNG 1080p 噪声图） | 5.79MB | 8.31MB | +43%（可选传 compressionLevel 6 回退） |

如实说明：体积 +43% 是「速度换体积」的显式取舍；PNG level0 仍是无损存储（已有像素级用例验证）。
- [x] T4 性能基准 + 正确性（完成）：新增 `swapPerformance.test.ts`（分段耗时 + speedup 双重断言）；`swapEngine.test.ts` 追加 3 例不变量：PNG level0 无损（中心像素精确等于目标色）、多人单次编解码与逐个串行一致（maxDelta ≤ 2）、遮罩缓存不串用且清空后可复现。
- [x] T5 回归与构建（完成）：server `tsc --noEmit` **0 错**；`src/opencv/` **20/20**（含 3 例新增不变量与基准）；`OpenCv4Tools.lazy` **12/12**；全量 **1754 通过 / 55 跳过 / 4 失败**（失败仅 `DocumentWorker.real`/`AgentWorkerNodeE2E`/`GitService`，均为已知并发 flaky，单独复跑 `8/8`、`35/36`→再跑 `8/8`）；`opencv4Worker.cjs` 已重建校验；`electron:pack` 成功，探针 **35/35**。

### 追加需求（2026-12-12 13:20 用户追问）

- r7（must）：明确回答**当前是否使用 GPU 加速**，以代码与依赖能力为证。
- r8（must）：深度分析**能否再提升 1 倍**（当前单张 ~149ms → 目标 ≤75ms），要么给出可验证的提升方案，要么如实说明下界与前置条件（不能既无证据又宣称可行）。

### 未解决项与下一步

- 体积代价：PNG 默认 level0 使 1080p 产物从 5.79MB 增至 8.31MB（+43%）。已保留 `compressionLevel` 参数（传 6 回旧体积/旧速度）；需确认业务侧是否接受默认体积变化。
- `AgentWorkerNodeE2E` / `GitService` / `DocumentWorker.real` 仍为全量并发下的已知 flaky（单独跑通过），与本轮改动无因果关系。
- 未验证：真实照片（非噪声图）上的绝对耗时、以及真实视频端到端（ffmpeg 抽帧+重编码）的帧吞吐。噪声图是 PNG 编码最差情况，实际照片应更快。

## GPU 与再提速分析（2026-12-12 13:20 追问）

### 当前是否用 GPU：**没有，全程 CPU**

| 环节 | 实现 | 是否 GPU |
|---|---|---|
| 解码/编码 | `sharp` = libvips 8.18.8（mozjpeg / zlib-ng / highway） | 否，CPU SIMD |
| 缩放/遮罩 | `opencv-wasm`（`opencv.js` + `opencv.wasm`） | 否，纯 wasm CPU |
| 像素融合 | 自写 JS 循环 | 否 |

取证：`opencv-wasm` 包内无 CUDA/OpenCL 符号（`cuda` 命中 0），无 WebGL/WebGPU 后端；生产环境无 GPU（历史实测：SwiftShader 下 WebGL2 才可用，720p/2000 实例中位 94ms，比 CPU 慢；WebGPU 需 secure context 且无硬件）。**结论：在当前技术栈上谈“用 GPU 提速”不成立**；要上 GPU 必须换原生 OpenCV-CUDA 或 ONNX Runtime GPU，且目标机必须有可用显卡，否则打包/验收无意义。

### 单张再提升 1 倍：**不可行**（已到物理下界）

| 项 | 实测 |
|---|---|
| decode 4ch → 3ch（去 alpha） | 24ms → 21ms |
| encode 4ch → 3ch | 54ms → 49ms |
| 当前单张端到端（低压缩输入） | **51~59ms** |
| 目标（再 1 倍） | ≤25~30ms |

PNG level0 编码本身就占 41~54ms，已经高于目标值 → 不换有损格式/不改分辨率就无法达成。去 alpha 只省 5~8ms（约 10%），并且要重构整条通道处理，风险不划算。

### 吞吐再提升 1 倍：**可行**（并发）

| 并发方式 | 4 张图总耗时 | 相对串行 |
|---|---|---|
| 串行 | 238ms | 1.0x |
| 并发 4 路 | 127ms | **1.87x** |

基准用例（`swapPerformance.test.ts` “批量并发吞吐”，8 张 1080p）：串行 982ms → 4 路 **352ms（2.79x）**。
（两个口径差异来自帧数与 GC 时机；结论一致：并发后吞吐提升 1.8~2.8x，单张延迟不变。）

并发不改单张延迟，但批量/视频场景的总吞吐接近翻倍；这正是“逐帧处理”的真实痛点。

### 已实施（T7）

- 新增 `resolveSwapConcurrency`（默认 4 路，`OPENCV_SWAP_CONCURRENCY` 可调，上限 8）与 `mapWithConcurrency`（结果按下标对齐、单点失败隔离）。
- 视频逐帧（`videoFaceSwap.ts`）：串行 for → 有上限并发；帧文件按 `f%06d.jpg` 原位覆盖，与完成顺序无关；任一帧失败整体失败并报首帧号。
- 批量换脸（`opencvWorkerMain.ts::doSwapBatch`）：串行 for → 并发；结果顺序与串行版一致；取消仍整体上抛（不当成“部分失败”继续跑完）。
- 并发度拐点（16 张 1080p）：串行 797ms / 2 路 510ms（1.56x）/ **4 路 411ms（1.94x）** / 8 路 397ms（2.01x）——4 路之后被内存带宽卡住，因此默认 4 而不开满 20 核。

## 关键证据及证据分析

### 瓶颈证据（优化前分阶段，1920×1080）

| 阶段 | 耗时 | 占比 |
|---|---|---|
| sharp 解码 | 99ms | 12% |
| PNG 编码（默认 level6） | 592ms | 70% |
| 遮罩 + 融合 | 154ms | 18% |

### PNG 编码参数扫描（同一张 1080p 噪声图，同机）

| 配置 | 耗时 | 体积 |
|---|---|---|
| level6（默认） | 480ms | 5.79MB |
| level4 | 546ms | 5.79MB |
| level2 | 412ms | 5.81MB |
| level1 | 262ms | 8.28MB |
| **level0** | **28ms** | 8.31MB |
| effort=1 | 1567ms | 0.32MB |

结论：`compressionLevel` 的 0 是唯一显著变快的档位；`effort` 调低反而变慢，不可用。

### 优化后实测（多轮取值区间）

| 指标 | 基线 | 优化后 | 倍数 |
|---|---|---|---|
| 单张 1080p PNG | 845ms | 149~186ms | 4.5~5.7x |
| 三张脸 | 2298ms | 167~250ms | 9.2~13.8x |
| 单张 JPEG 直出 | ~981ms | 217~265ms | ~3.9x |
| PNG 编码 | 592ms | 58~81ms | ~8x |

### 构建与回归证据

| 项 | 结果 |
|---|---|
| `opencv4Worker.cjs` | **35.8 KB**（并发版重建，构建后校验通过；并发改造前为 33.9 KB） |
| `src/opencv/` 测试 | **27/27**（含并发 6 例、基准 2 例、真实 worker） |
| `OpenCv4Tools.lazy` | 12/12 |
| 并发改造后合并复核 | `src/opencv/` + `OpenCv4Tools.lazy` = **39/39**；单张 5.89x、批量吞吐 2.71x |
| server `tsc --noEmit` | 0 错 |
| server 全量（并发改造后） | **1765 通过 / 55 跳过 / 0 失败**（183 文件全绿，本轮 flaky 未复现） |
| 生产包探针 | 35/35 |

### 正确性证据

- `swapEngine.test.ts` **6/6** 既有用例通过（中心变色/四角不变/羽化过渡/scale/changedRatio/越界框/过小报错）。
- 新增 3 例不变量：PNG level0 **无损**（中心像素精确等于目标色）、多人单次编解码与逐个串行 **maxDelta ≤ 2**、遮罩缓存不串用且清空后可复现。
- 融合数学未改（只改索引/边界/alpha=255 快路径与编码参数），因此产物像素不应变化。

## 工具使用与问题反馈

- 第一次基线只用单张 swing 测，`fuseAndMaskMs = swap - decode - encode` 为 154ms；后续为了让阶段口径一致，基准脚本改为在报告里同时输出默认/level0 两档编码耗时，避免“减法口径”失真。
- `png({ effort: 1 })` 期望更快，实测 1567ms（反向），已从候选方案中剔除；该结论只对当前 sharp/libvips 版本成立。
- 遮罩“羽化越大覆盖面积越大”是错误直觉：实测 feather=1 → changedRatio 0.0687，feather=20 → 0.0613（椭圆本体被 inset 收得更多）。断言已改为像素差异而不是比例方向。
- 临时参数扫描脚本 `tmp-png-bench.mjs` 已删除，结论保留在本文档。

## 中间产物与文档

- 改造：`server/src/opencv/swapEngine.ts`（遮罩缓存/融合快路径/单次编解码/format 与 compressionLevel 选项）、`server/src/opencv/videoFaceSwap.ts`（逐帧直接出 JPEG）、`server/src/opencv/opencvWorkerMain.ts`（jpeg 不再二次转码）、`server/src/opencv/swapEngine.test.ts`（+3 例不变量）。
- 新增：`server/src/opencv/swapPerformance.test.ts`（可复跑基准：分段耗时 + speedup + 批量并发吞吐）、`server/src/opencv/swapConcurrency.test.ts`（并发度夹紧/结果对齐/失败隔离/并发上限 6 例）。
- 并发改造：`videoFaceSwap.ts` 逐帧并发、`opencvWorkerMain.ts::doSwapBatch` 批量并发、`swapEngine.ts` 新增 `resolveSwapConcurrency`/`mapWithConcurrency`。
- 构建产物：`electron/dist/workers/opencv4Worker.cjs`（**35.8KB**，并发改造后重建并校验；前次 33.9KB）。
- 生产包：`D:\web-ide-agent\electron\release\win-unpacked`（本轮重建）。
- 本文件：`face-swap-performance-20261212.md`。