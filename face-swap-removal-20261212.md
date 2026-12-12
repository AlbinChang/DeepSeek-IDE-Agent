# 全面移除换脸能力与相关打包资源（2026-12-12）

## 任务要求

### 用户原始 QUERY

> 算了，换脸效果不好，把换脸相关的工具全面删除，包括opencv，重新审视编译打包过程，剔除换脸相关的资源，减少打包后的空间

（上文语境：调研结论为 opencv 几何换脸效果不足；inswapper_128 在 CPU 上约 880ms/张且权重禁商用；选择放弃换脸功能。）

### 明确调整

无。

### 需求清单

- r1（must）：**删除换脸相关工具**（人脸检测、图片换脸、视频换脸、批量换脸）与其工具组注册入口（`activate_tool_group` 的 swap_face 组）。
- r2（must）：**删除 opencv 依赖与代码**（`opencv-wasm` / OpenCV.js / cascade 人脸数据 / wasm 制品 / worker）。
- r3（must）：**重新审视编译打包流程**，从打包产物中剔除换脸与 opencv 相关资源，确保不残留。
- r4（must）：**减少打包后体积**，给出删除前后的实测数字。
- r5（must）：删除后全仓库无悬挂引用（tsc 0 错、全量测试通过、探针通过），不能有"引用了已删模块"的残留。
- r6（must）：高影响删除操作需用户明确确认范围后再执行；不创建 Git 提交。

## 环境理解

### 删除前基线（实测）

- 生产包总大小 **1.1GB**；`app.asar` **128,966,075 字节（123MB）**。
- `app.asar` 内 `node_modules/opencv-wasm/` 共 6 个条目：`opencv-bin.js` **9,273,837**、`opencv.wasm` **6,955,332**、`opencv.js` 404,411、`opencv-deno.js` 404,551、`types/opencv.ts` 56,294（合计约 **17.1MB**）。
- 包内 `resources/workers/opencv4Worker.cjs` **36KB**（wasm 为 external，未内联）。
- 可回收合计 **约 17.2MB**，占 1.1GB 包的 **1.5%**。
- 体积真正大头（供后续决策）：`docling-models` 367MB、`app.asar.unpacked` 170MB、`app.asar` 123MB、`workers` 62MB、`officecli` 33MB。
- 工作区 `~/.deepseek-ide-agent` 与仓库内**均无 `swap_face` 产物目录**（find 无命中），本轮无需清理用户数据。

## 规划及进度

### 当前计划

- [x] T1 盘点全部引用面（完成）：共 **14 个文件** + 3 处打包配置 + 1 个探针检查项；体积账见上。
- [x] T2 确认范围（完成）：用户明确选择**全部删除、不备份、历史产物一并删**。
- [x] T3 删除与修引用（完成）：删 `server/src/opencv/`（8 文件）、`OpenCv4Tools.ts`、`OpenCv4Tools.lazy.test.ts`、`build-opencv-worker.mjs`、`dist/workers/opencv4Worker.cjs`；改 `AgentService.ts`（import/注册器/方法/4 处文案）、`LazyToolGroups.ts`（常量/组/头注释）、`electron/package.json`（脚本 2 处/依赖）、`server/package.json`（依赖）、`package-probe.cjs`（清单 + `opencv:worker-runtime` 整项）。全仓 grep **零残留**。
- [x] T4 重审打包流程（完成）：opencv 进包只有两条路径——① 依赖被 electron-builder 収进 `app.asar`；② `build:workers` 串联的 `build:opencv-worker` 产出 `resources/workers/opencv4Worker.cjs`。两者均已切断；另查 `check-package-inputs.mjs` / `verify-package.mjs` / afterPack 均无 opencv 引用。`pnpm install` 已从 lockfile/node_modules 移除 `opencv-wasm`。
- [x] T5 回归与体积实测（完成）：server tsc / client `tsc -b` 均无错误；`agentWorker.cjs`、`workflowWorker.cjs` 已重建；全量 **1772 通过 / 58 跳过 / 1 flaky**（复跑 24/24）；`electron:pack` 成功，探针 **34/34**。

### 未解决项与下一步

- 无待交付项。一处证据局限：打包前的**整包字节数**未记录（只有 `du -sh` 的 1.1GB 粗略值），故整包无法做精确字节对比；但 `app.asar` 有前后精确字节，且包内无其它 opencv 副本，整包减少量与之一致。

## 关键证据及证据分析

### 体积对比（实测，非估算）

| 项 | 删除前 | 删除后 | 变化 |
|---|---|---|---|
| `app.asar` 字节数 | 128,966,075 | **111,825,397** | **−17,140,678 B（−16.35 MiB，−13.3%）** |
| asar 内 opencv 条目 | 6 | **0** | 全部移除 |
| `resources/workers/opencv4Worker.cjs` | 36 KB | 不存在 | 移除 |
| 包总大小 `du -sh` | 1.1 GB | 1.1 GB | 17MB 在 1.1GB 量级不显形 |

### 回归结果

- server tsc 无错误；client `tsc -b` 无错误。
- 全量：**1772 通过 / 58 跳过 / 1 失败**；唯一失败 `InProcessWorkflowEngine`（`waitFor timed out`）单独复跑 **24/24 通过**。
- 探针：**34/34**（删掉 `opencv:worker-runtime` 后由 35 项变 34 项）。
- 全仓 grep `opencv|swap_face|face_swap` 在源码/配置中 **零命中**。

## 工具使用与问题反馈

- 本轮 `edit` 的 `oldString` 连续 3 次失败，原因都是我漏写行首 4 个空格缩进（拿 read 输出的`行号: 内容`格式直接拼串）。后续改为**连行首缩进一起复制**，仍不匹配时直接用脚本按特征行删除并校验 JSON 合法性。
- `npx tsc --noEmit | head;  echo $?` 取到的是 `head` 的退出码（恒 0），不能当 tsc 结果用；判定依据改为“输出是否为空”。
- 探针检查项从 **35 项变 34 项**（删了 `opencv:worker-runtime`），这是预期变化，不是能力回退。
- 全量测试 **1772 通过 / 58 跳过 / 1 失败**（总项 1831）。失败项 `InProcessWorkflowEngine.test.ts:621` 的 `waitFor timed out` 单独复跑 **24/24 通过**，属时序 flaky。总数从 1870 降到 1831（−39），正是删掉的 4 个 opencv 测试文件（OpenCvWorker.real / swapConcurrency / swapPerformance / OpenCv4Tools.lazy）的用例数，不是用例丢失。

## 中间产物与文档

删除：`server/src/opencv/`（8 文件）、`server/src/tools/OpenCv4Tools.ts`、`server/src/tools/OpenCv4Tools.lazy.test.ts`、`electron/scripts/build-opencv-worker.mjs`、`electron/dist/workers/opencv4Worker.cjs`。

修改：`server/src/services/AgentService.ts`、`server/src/tools/LazyToolGroups.ts`、`electron/package.json`、`server/package.json`、`electron/scripts/package-probe.cjs`、`pnpm-lock.yaml`（`pnpm install` 自动）。

产物：`electron/release/win-unpacked`（已重打包，探针 34/34）。本文件：`face-swap-removal-20261212.md`。