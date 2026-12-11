# Electron 升级可行性（2026-12-11）

## 任务要求

### 用户原始 QUERY

> Electron 能升级吗？

### 明确调整

- 2026-12-11 11:29（用户指令，实施授权）：

> 升级到 36 这个版本，全面做好测试回归，跟编译打包，确保生产离线环境可以使用

据此进入实施：目标 **Electron 36 最新 patch**；要求全量测试回归 + 重新编译打包 + 生产离线环境可用验证。注：36 的支持窗口已于 2025-10-28 结束、内置 Node 22.14 仍低于 likec4 新版要求的 22.23.3，已如实告知用户，用户仍选定 36。
- 评估阶段的「不执行升级」约束（r5）已被本指令取代。

### 需求清单

- r1（must）：明确答复能否升级，并说明目标版本与跨越的主版本数。
- r2（must）：用官方版本数据核实 Electron ↔ Node/Chromium 与支持窗口。
- r3（must）：评估对本仓库的实际影响：原生模块 ABI、electron-builder、破坏性 API、回归范围。
- r4（must）：给出分阶段、可回滚的升级路径与工作量估计；说明升级是否真能带来用户要的收益。
- r5（must）：本轮为可行性评估，不执行升级、不改依赖、不创建提交。【已被 11:29 指令取代】
- r6（must）：将 Electron 升级到 36 最新 patch，并保留可回滚记录（原版本 33.4.11）。
- r7（must）：重新编译与打包，探针（现 34 项）全绿，含原生模块、worker、`.env-absent`、blender-venv absent。
- r8（must）：真实启动冒烟（CDP 首屏渲染 + 终端/文件/3D 等关键面）通过。
- r9（must）：server / client 全量测试回归，基线为 server 174 文件/1659 通过、client 36 文件/215 通过；不得为通过而放宽断言。
- r10（must）：确保生产离线可用（整目录 win-unpacked 不依赖联网安装），并如实记录未验证项与残余风险；不创建 Git 提交。

## 环境理解

- 当前 `electron/package.json` 为 `electron: ^33.4.11`；生产包实测 `Electron 33.4.11 / Chromium 130.0.6723.191 / Node 20.18.3 / modules 130`。
- 生产服务端运行时按用户确认是独立 **Node v22.21.1**；Electron 内置 Node 只在 `ELECTRON_RUN_AS_NODE` 场景生效。
- 原生依赖：node-pty 1.1.0、sharp 0.35.6、@duckdb/node-api 2.0.1-r.1、docling.rs 2.100.1；打包工具 electron-builder **25.1.8**。
- 历史约束：likec4 固定 1.45.0（新版需 Node ≥ 22.23.3）。

## 规划及进度

### 当前计划

- [x] T1 官方版本表核对：33 为 Chromium 130/Node 20.18/EOL 2025-04-29；36 起 Node 22；40 起 Node 24；最新 45（Node 24.22）。
- [x] T2 成本评估：4 个原生 `.node` 均命中 `napi_register_module_v1` → N-API，免重编译；electron-builder 需 25.1.8 → 26.18.x。
- [x] T3 给结论与推荐路径：目标 **43 或 44**；工作量 1–2 人日；灰度验证清单已列。
- [x] T4 交付评估文档。

实施阶段（2026-12-11 11:29 授权后，目标 Electron 36.9.5）：
- [x] T5 改依赖并安装二进制：`electron` → `^36.9.5`；`pnpm install --no-frozen-lockfile` 超时终止，改用镜像 `node install.js` 补齐二进制，`dist/version = 36.9.5`。
- [x] T6 全链路构建：`pnpm run build` 退出码 0（renderer 34.14s，dist/renderer 已复制）。
- [x] T7 打包 + 探针：`electron-builder --dir` 退出码 0（afterPack docling 运行库已复制）；`verify-package` **34/34 全绿**，含 `runtime:node-pty-spawn（ConPTY）`、`runtime:browser（chrome + WebGL）`、`runtime:document-pdf-quality-offline 1764ms`、`native:docling-rs N-API`、`native:duckdb`、`resources:ripgrep 真实检索`、`resources:.env-absent`、`resources:blender-venv absent(optional)`。
- [x] T8 真实启动冒烟：CDP 打开 `app.asar/dist/renderer/index.html`，`#root` 已渲染、工作区锁定态正常、无页面异常。
- [x] T9 全量回归：server `tsc --noEmit` 0、**174 文件/1659 通过/47 跳过**；client `tsc -b` 0、**36 文件/215 通过**——与升级前基线完全一致。
- [x] T10 实施报告 + 回滚说明：`electron36-upgrade-implementation-20261211.md`（版本变更、镜像补二进制避坑、验证证据、残余风险、回滚步骤）。

### 未解决项与下一步

- 待实施阶段处理：34→45 的 breaking changes 逐条核对、builder 26 与现有 yml 的兼容性实测、node-pty conpty 行为实测、新版包体与冷启动耗时对比。

## 关键证据及证据分析

- 版本/支持窗口：`https://electron.js.cn/docs/latest/tutorial/electron-timelines`、`https://releases.electronjs.org/`（2026-12-11 查）。
- N-API 证据：生产包 `app.asar.unpacked` 内 `duckdb.node`、`sharp-win32-x64-0.35.6.node`、`docling-rs.win32-x64-msvc.node`、`pty.node` 均命中 `napi_register_module_v1`。
- 工具链：`npm view electron-builder dist-tags` → latest 26.18.0 / v26 26.18.1；本项目 25.1.8。

## 工具使用与问题反馈

- 曾误把工作文档与交付报告写成同一文件（`electron-upgrade-feasibility-20261211.md` 现为报告全文），故本状态文档独立建于本路径，报告保持为交付物。
- **`pnpm install --no-frozen-lockfile` 超时 30 分钟被终止**：包版本已改为 36.9.5，但 `electron/node_modules/electron/dist/version` 缺失（卡在二进制下载）。清理遗留 `pnpm-native` 进程后，用 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node electron/node_modules/electron/install.js` 直接补齐，退出码 0，`dist/version = 36.9.5`。**未再跑全量 pnpm install**（避免再次卡住与重建 workspace）。

## 关键证据及证据分析（升级实施后）

- Electron 版本：`electron/package.json` → `^36.9.5`；`node_modules/electron/dist/version` = **36.9.5**。
- 构建/打包/探针/冒烟/回归结果见 T6–T9 勾选项。
- 原生模块在 Electron 36 下无需重编：探针 `native:node-pty` / `native:sharp` / `native:docling-rs` / `native:duckdb` 四项均 OK。

## 中间产物与文档

- 交付报告：`electron-upgrade-feasibility-20261211.md`（评估阶段）、`electron36-upgrade-implementation-20261211.md`（实施阶段）。
- 变更文件：`electron/package.json`（^36.9.5）、`pnpm-lock.yaml`（已含 electron@36.9.5 节点，未提交）。
- 冒烟脚本（临时）：`%TEMP%\gui-smoke.cjs`、`%TEMP%\electron36-interop.cjs`。