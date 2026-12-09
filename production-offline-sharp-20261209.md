# 生产离线包 sharp 模块解析失败修复

## 任务要求

### 用户原始 QUERY
> 阅读图像，生产环境又报错了，全面核查编译打包过程，确保编译打包后，生产离线环境能够正常运行

附件截图显示：`Cannot find module 'sharp'`，Require stack 指向 `D:\deepseek-agent\win-unpacked\resources\workers\agentWorker.cjs`。

### 明确调整
无

### 需求清单
- r1（must/content）：全面核查编译、worker 构建、electron-builder 资源收集和外置 worker 的 Node 模块解析路径。
- r2（must/content）：修复生产离线包 `Cannot find module 'sharp'`，不能依赖目标机器安装依赖或联网。
- r3（must/content）：重新编译打包，并验证生产目录内的外置 Agent worker 可启动、可加载 sharp 及原生模块。
- r4（must/content）：补充/加强打包探针，避免仅检查“原生文件存在”却漏掉“worker 可解析依赖”。
- r5（must/delivery）：交付修复后的完整 `win-unpacked` 与验证说明。
- r6（must/delivery）：不创建 Git 提交，保留现有未提交改动。

## 环境理解
- 工程：`D:\web-ide-agent`；生产目录：`electron\release\win-unpacked`。
- `agentWorker.cjs` 是 `resources/workers` 下的外置 CJS bundle；其 `require("sharp")` 不会自动从 `resources/app.asar/node_modules` 搜索。
- 目标路径 `D:\deepseek-agent\win-unpacked` 为离线部署目录，不能依赖开发仓库 node_modules。

## 规划及进度

### 当前计划
- [x] 复现外置 Agent worker 的 sharp 解析失败，确认生产包内 sharp/原生文件实际位置。
- [x] 修复 worker 外部依赖解析或资源布局。
- [x] 增加生产 worker 真实解析/启动探针。
- [x] 重打生产包并做离线启动、LikeC4/图像路径验证。
- [x] 更新证据并交付。

### 未解决项与下一步
- 修复后的完整生产目录已生成并通过离线自检；无已知 sharp/启动阻断项。
- 部署时整目录替换 `win-unpacked`，不能只复制 exe；生产包不依赖目标机器安装 sharp 或联网。

## 关键证据及证据分析
- 截图：`Cannot find module 'sharp'`，Require stack 仅指向外置 `resources/workers/agentWorker.cjs`。
- 已实测根因：生产 Electron 从 `resources/workers` 执行时 `require.resolve('sharp')` 报 Cannot find module；加入 `app.asar/node_modules` 后可正常解析并生成 PNG，证明缺的是 worker 搜索路径而非 sharp 包。
- 修复文件：`electron/scripts/build-agent-worker.mjs` 生成 `agentWorkerModulePaths.cjs`，Agent worker banner 启动时调用，注入 `app.asar/node_modules`、`app.asar.unpacked/node_modules` 和 `resources/node_modules`。
- 新探针：`runtime:agent-worker-sharp-resolution` 使用 `createRequire(resources/workers/agentWorker.cjs)`，强制 sharp 解析路径位于 resources 内，并实际生成 PNG。

## 工具使用与问题反馈
- 普通 Node 不支持 asar 路径，早期 helper 本地测试只拿到 unpacked 根；已改用生产 Electron 以 Node 模式和外置 worker require 上下文验证，避免开发机 node_modules 误通过。
- 实测生产 Electron 外置 worker require：`resources/app.asar/node_modules/sharp/dist/index.cjs` 成功，sharp 0.35.6 原生渲染生成 PNG。
- 最终生产打包成功，24/24 探针通过，包含 `runtime:agent-worker-sharp-resolution`；其余原生模块、离线 PDF、全部 worker、Playwright MCP、Chrome + WebGL 也通过。
- 最终生产 GUI 冒烟（隔离 user-data-dir）：进程持续运行，无 Dynamic require、sharp missing 或初始化失败；preload/renderer 就绪、全部 IPC 和 Workflow/Playwright/Desktop runtime 注册成功。
- 当前生产包时间：`DeepSeek IDE Agent.exe` 与 `resources/app.asar` 均为 2026-12-09 16:53；`resources/.env` 不存在。
- 既有 `native:sharp` 只检查 asar 内模块，不能代表 `resources/workers/agentWorker.cjs` 可解析；本轮补充 `runtime:agent-worker-sharp-resolution`。

## 中间产物与文档
- 本工作文档：`D:\web-ide-agent\production-offline-sharp-20261209.md`。