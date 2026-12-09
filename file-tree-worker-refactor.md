# 左侧文件树计算 Worker 化改造

## 任务要求

### 用户原始 QUERY
> 其实UI左侧文件树的更新，有大量计算任务，可以用一个worker进程进行计算，前端UI只负责渲染和交互，把计算任务都交给worker进程

### 明确调整
- 无。

### 需求清单
- r1（must / content_quality）：深度扫描左侧文件树更新链路，定位过滤、排序、状态聚合、Git/诊断合并等重计算热点。
- r2（must / content_quality）：将可迁移的重计算交给独立 Worker 进程，前端 UI 保持渲染和交互职责，避免主进程或渲染线程阻塞。
- r3（must / content_quality）：兼容现有多会话/多工作区隔离；Worker 资源有生命周期管理、超时/取消或过期结果丢弃机制，不引入明显性能退化。
- r4（must / delivery）：设计并运行受影响测试、前端回归、类型检查和生产构建打包。

## 环境理解
- 工程根：`D:\web-ide-agent`。
- 项目已有 Electron Agent/Document/Office/Playwright/Diagnostics/TypeScript 等 Worker 架构，可复用。
- 左侧文件树具体组件与更新热点待扫描；可能涉及 `FileExplorer`、文件监听、Git 状态、诊断标记和目录树排序。

## 规划及进度

### 当前计划
- [x] 定位文件树组件、更新触发链路和重计算热点。
- [x] 设计 Worker 协议、缓存/取消、工作区绑定与生命周期。
- [x] 实现 Worker 计算迁移并保持前端交互语义。
- [x] 添加测试、回归和性能验证，重建生产包。

### 未解决项与下一步
实现、回归、生产构建与打包验证均已完成。重启生产应用后生效。

## 关键证据及证据分析
- 热点：`FileTree.tsx` 的 `refreshPath` 递归查找/排序/合并、轮询批量索引与合并、`toggleFolder` 递归更新、`visibleRows` 全树扁平化、文件变更定位与开放目录收集。
- 架构：新增无状态 `fileTreeWorker`（Electron utilityProcess），主进程 `FileTreeWorkerClient` 懒启动、串行队列、超时/崩溃回收、有界队列、退出清理；IPC 仅校验和转发。
- 前端：保留 `nodes`、展开、新建、拖拽和菜单等交互状态；所有重计算通过 `electronBridge.computeFileTree` 提交；工作区代次与串行队列避免旧结果覆盖新状态。
- 新增文件：`server/src/filetree/FileTreeCore.ts`、`server/src/filetree/fileTreeWorkerProtocol.ts`、`electron/src/workers/fileTreeWorker.ts`、`electron/src/main/filetree/FileTreeWorkerClient.ts`、`electron/src/main/filetree/filetree-runtime.ts`、`electron/src/main/ipc/filetree-handlers.ts`、`electron/scripts/build-filetree-worker.mjs`。
- 修改：`client/src/components/FileTree.tsx`、`client/src/services/electron-bridge.ts`、`electron/src/main/preload.ts`、`electron/src/main/index.ts`、`electron/package.json`。
- `client/server typecheck` 通过；`build:filetree-worker` 成功。
- 新增测试：`server/src/filetree/FileTreeCore.test.ts`（7 项）、`server/src/filetree/FileTreeWorkerClient.test.ts`（2 项）、`client/src/components/FileTree.worker.test.tsx`（1 项）。
- 目标回归：核心+生命周期 9/9、组件 1/1；真实 Electron `utilityProcess` 冒烟通过，workerPid 与 mainPid 不同。
- 性能覆盖：2 万节点宽树扁平化用例，验证迭代计算、无栈溢出、2 秒预算内完成；真实大目录仍受文件系统 IPC/磁盘性能影响。
- 生产自检已把 `fileTreeWorker.cjs` 加入 workers 必需清单。
- 全量前端：31 个测试文件、168/168 通过。
- 全量服务端：1438 通过、43 跳过、1 失败；唯一失败为既有 `ProcessWorkerWorkflowEngine` 用例，日志伴随临时目录 rename EPERM，与 filetree 无直接关联。该文件随后单独复跑 23/23 通过；filetree 用例在全量中通过。
- 生产构建、`electron-builder --dir` 与打包自检 23/23 通过，`fileTreeWorker.cjs` 已进入 `release/win-unpacked/resources/workers`。
- 真实 Electron 性能/E2E：开发 Worker 20,000 行 98ms；生产包 Worker 20,000 行 90ms；两者均返回 20,000 行、主进程响应探针通过、Worker PID 与主进程不同。
- 生产入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`。

## 工具使用与问题反馈
- 初次组件测试 mock 在 beforeEach 重赋值后未转发，导致 undefined；已改为动态转发到最新实现。
- 生命周期测试的 Electron 模块 mock 不稳定；改为 fork/kill 注入点，生产默认仍使用 Electron utilityProcess 与进程树终止。
- 真实 Electron 用例初版误把 flatten 当排序入口；已改为 refresh 排序验证。核心语义未因此改变。
- 新增测试脚本：`electron/scripts/test-filetree-worker.mjs`，命令 `pnpm --dir electron run test:filetree-e2e`。
- 测试脚本初版把 flatten 的数组返回值误读为 `.rows`，已按协议修正；这是测试断言问题，Worker 计算当时已正常完成。
- 生产 exe 不会把额外脚本参数当作替代主入口；生产 Worker 验证采用同版本 Electron 加载 `release/win-unpacked/resources/workers/fileTreeWorker.cjs`，已实测通过。

## 中间产物与文档
- 本文记录根因、改造和验证证据。
