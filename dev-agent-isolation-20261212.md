# Agent 稳定运行与开发实例隔离（2026-12-12 09:14）

## 任务要求

### 用户原始 QUERY

> 用户经常系统 一边 执行 pnpm run electron:dev  使用Agent，一边改代码优化Agent，
> 能不能换个命令，启动agent，互相不干扰

### 明确调整

无。

### 需求清单

- r1（must）：提供一条新命令，用于"稳定跑 Agent"，改动代码时的构建/重启不得影响它。
- r2（must）：新命令与 `pnpm run electron:dev` 可**同时运行**（不因单实例锁、端口、userData 争用而互斥）。
- r3（must）：不改变现有 `electron:dev` 的默认行为（仍可照常开发调试）。
- r4（must）：离线可用、不引入新依赖；不创建 Git 提交。

## 环境理解

- 根 `package.json`：`dev` → `electron:dev` → `node electron/scripts/dev.mjs`。
- `electron/scripts/dev.mjs`（769 行）流程：`ensureDist()` → 构建 18 个 worker + preload + main + scene runtime → 启动 Vite(5174) → `spawn(electron, ['.'])`（`NODE_ENV=development`、`VITE_DEV_PORT=5174`）。**无文件监听**，改代码需手动重启，重启即全量重建。
- `src/main/index.ts:256`：`const gotSingleInstanceLock = Boolean(process.env.ELECTRON_E2E_URL) || app.requestSingleInstanceLock();` → 已有"绕过单实例锁"的先例（E2E）。
- `src/main/index.ts:23`：`PROJECT_ROOT = isPackaged ? app.getPath('userData') : path.resolve(ELECTRON_ROOT, '..')` → dev 未打包时 PROJECT_ROOT 是源码根。
- `agent-runtime.ts`：Agent 会话存储 `app.getPath('userData')/agent-sessions` → 两个实例若共用 userData 会争用会话数据。
- 已核实：`isDev = !app.isPackaged && (--dev || NODE_ENV==='development')`；非 dev 分支走 `win.loadFile(CLIENT_DIST)`，而 `CLIENT_DIST` 非打包时 = `<repo>/client/dist` → **有已构建的 `client/dist/index.html` 即可不靠 Vite 运行**。
- 已核实：`.env` 只从 `PROJECT_ROOT/.env` 读（非打包 = 仓库根），**不受 userData 覆盖影响**。
- 已核实：Agent 会话存 `app.getPath('userData')/agent-sessions` → 共用 userData 会争会话/数据库。
- 三个真正的互斥点：① `app.requestSingleInstanceLock()`；② 每次 dev 启动全量重建 dist；③ dev 重启即杀窗口（会话/进行中请求全断）。

## 规划及进度

### 当前计划

- [x] T1 摸清 dev 启动链路与互斥点（单实例锁 / userData / 端口 / 构建覆盖 dist）。
- [x] T2 实现：新增 `electron/scripts/agent-live.mjs`（不构建、不起 Vite、独立 userData、放开单实例锁）+ 根脚本 `agent:live`；主进程加两个 env 开关（`ELECTRON_USER_DATA_DIR` 走 `app.setPath`、`ELECTRON_ALLOW_MULTI_INSTANCE` 绕过单实例锁）；`dev.mjs` 新增 `--no-build` 并把构建序列抽为 `buildAll()`。
- [x] T3 实测：两实例同时存在（stable PID 76172 加载 client/dist，dev PID 59804 加载 5174）；关掉 dev 后 stable 仍存活、5174 释放；测试进程已全部清理。

### 未解决项与下一步

- 边界（已实测确认）：stable 实例的主进程/preload/渲染页启动时已入内存，改代码 + 重启 dev **不会打断**它；但它后续**新启动**的 worker 会从磁盘读最新 dist，若新旧不兼容，重启 stable 即可。
- stable 首次启动使用全新 userData → 无最近工作区历史，需手动打开工作区（这是隔离的代价）。
- 未做自动化 GUI 断言：两实例需人工看窗口，已用进程/日志取证代替（见下）。
- `--no-build` 下若改过 server/worker/main 代码，跑的仍是旧产物（已打印黄色警告）。

## 关键证据及证据分析

### 实测（2026-12-12 09:18–09:23）

| 项 | 证据 |
|---|---|
| stable 加载方式 | 日志 `[Electron] Production mode: loading D:\web-ide-agent\client\dist\index.html`；无 `Dev mode: loading` |
| userData 隔离 | `userData: D:\web-ide-agent\.agent-live\userdata`；`.env loaded from D:\web-ide-agent\.env`（仍读仓库根） |
| 两实例共存 | 窗口列表同时有 PID 76172（stable，09:18:59）与 PID 59804（dev，09:20:42）；dev 日志 `Dev server ready at http://localhost:5174` + `Dev mode: loading http://localhost:5174` |
| 互不干扰 | `kill` dev 后仅剩 76172（stable，带窗口）；5174 监听数 = 0 |
| 清理 | 测试后残留 electron 进程 = 0 |

## 中间产物与文档

- 新增：`electron/scripts/agent-live.mjs`（稳定实例启动器）。
- 修改：`electron/src/main/index.ts`（userData 覆盖 + 多实例开关）、`electron/scripts/dev.mjs`（`--no-build` + `buildAll()`）、根 `package.json`（`agent:live`）。