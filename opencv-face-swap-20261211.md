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

## 环境理解

- 工程根 `D:\web-ide-agent`：pnpm workspace（client / server / electron），Electron 36.9.5（内置 Node 22.14 / ABI 127），生产服务端独立 **Node v22.21.1**。
- 已有原生模块先例：`sharp@0.35.6`（N-API）、`@duckdb/node-api`、`docling.rs`、`node-pty`——均 N-API + 预编译二进制 + `afterPack` 复制运行库。
- 已有 worker 先例：19 个 `electron/src/workers/*.ts`，用 `utilityProcess` + NDJSON 协议（如 imageWorker / documentWorker）。
- **生产无 GPU**；离线环境不能依赖系统 OpenCV SDK、CMake、Visual Studio 编译链。
- 待核（关键）：`opencv4nodejs` 的维护状态、Node 22/ABI 127 兼容性、是否有 Windows 预编译包；若无，则必须换实现路径。

## 规划及进度

### 当前计划

- [ ] T1 可行性取证：opencv4nodejs 安装可行性（npm 现状 / 预编译 / Node 22）+ 现有 worker/ffmpeg/sharp 能力边界。
- [ ] T2 方案定稿：可行则集成 opencv4nodejs；不可行则给等价替代并说明取舍。
- [ ] T3 实施：worker + 工具 + 协议 + 打包。
- [ ] T4 测试与验证：单测 + worker 实测 + 短视频端到端 + 全量回归。

### 未解决项与下一步

- 待 T1：opencv4nodejs 能否在 Node 22 + 离线 Windows 落地（决定整个方案走向）。

## 关键证据及证据分析

### T1 可行性取证（一部分）
- `opencv4nodejs@5.6.0` 最后发布 `2022-05-12`（`npm view`），已停更 4 年；社区 fork 为 `@u4/opencv4nodejs@7.1.2`。
- 本机：CMake 存在（`C:\Program Files\CMake\bin\cmake`）、VS 2022 存在，但 **无 OpenCV SDK**（无 `C:\opencv*`）。`opencv4nodejs` 安装需 `OPENCV_INCLUDE_DIR/OPENCV_LIB_DIR/OPENCV_BIN_DIR` 或 auto-build（编译整份 OpenCV）→ **离线生产环境不可复刻**。
- ffmpeg 构建（gyan.dev 7.1.1）**不含 `facedetect` 滤镜**（`ffmpeg -filters | grep facedetect` 无结果）。
- 候选替代：`@techstark/opencv-js@5.0.0-release.1`（14.7MB，纯 wasm、无原生编译）；`@vladmandic/face-api@1.7.15`（23.7MB，可能自带模型）。
- 待核：OpenCV.js 在 Node 22 下能否加载 wasm；Haar cascade XML 数据源；face-api 是否自带权重（决定检测链路）。

## 工具使用与问题反馈

（暂无。）

## 中间产物与文档

（待补充。）