# 生产启动 “Dynamic require of fs” 修复

## 任务要求

### 用户原始 QUERY
> 阅读图像，生产环境 启动报错了，深度分析，修复bug，重新编译打包

用户附件截图显示 `DeepSeek IDE Agent.exe` 启动弹出：
> 应用初始化失败  
> Dynamic require of "fs" is not supported

### 明确调整
无

### 需求清单
- r1（must/content）：定位生产环境中动态 `require("fs")` 的来源、打包格式和触发链路。
- r2（must/content）：修复启动阻断问题，不改变功能语义。
- r3（must/content）：重新编译打包，并验证生产包可启动、无同类错误、无 `.env` 泄露。
- r4（must/delivery）：交付修复后的生产目录和新生产包说明。
- r5（must/delivery）：不创建 Git 提交，保留现有未提交改动。

## 环境理解
- 工程：`D:\web-ide-agent`；生产目录：`electron\release\win-unpacked`。
- 截图显示生产包时间约 2026/12/9 13:15，应用启动初始化失败。
- 上轮已修复 Workflow tool 复用并重打包，需检查最近改动是否引入新打包问题。

## 规划及进度

### 当前计划
- [x] 复现生产启动错误并采集 stderr/stdout。
- [x] 定位主进程/worker bundle 中动态 require 与打包格式问题。
- [x] 修复并重建。
- [x] 重打生产包并执行启动冒烟、产物探针、`.env` 检查。
- [x] 更新证据并交付。

### 未解决项与下一步
- 修复后的生产包已重建并通过真实 GUI 启动冒烟；无阻断项。
- 用户再次发送的截图内容版本与首张相同，仍显示旧 exe 时间 13:15；当前生产目录已在修复后重建。需整目录替换 `win-unpacked`，不要只替换部分文件。

## 关键证据及证据分析
- 截图证据：`应用初始化失败`；`Dynamic require of "fs" is not supported`。
- 隔离 user-data-dir 启动生产包复现：`registerIpcHandlers` 中 init LikeC4 依赖链触发 `bundle-require/esbuild`，在 ESM 主进程抛 `Dynamic require of "fs" is not supported`；进程持续运行且无可用 IPC。
- 根因链：`AgentService` 注册 `LikeC4Tools` → `LikeC4Tools.ts` 静态导入 `LikeC4Export.ts` → 静态导入完整 `likec4` 库 → LikeC4 初始化加载 `bundle-require/esbuild` → 主进程 ESM bundle 不支持动态 require。
- 修复：`LikeC4Tools.ts` 移除静态导入，新增 `exportLikeC4Artifact()` 在导出执行时动态导入 `LikeC4Export.js`；Agent 调用正常落在 CJS `agentWorker.cjs`，主进程只注册工具定义。
- 验证缺口：既有 `verify-package` 23/23 是 Node 模式探针，未启动 GUI，不能覆盖本缺陷；本次新增隔离 user-data-dir 真实启动冒烟。
- LikeC4 回归 11/11 通过；Server 类型检查通过。
- 生产打包成功，23/23 探针通过，包内 `resources/.env` 不存在。
- 修复后真实 GUI 冒烟（隔离 user-data-dir）：12 秒时进程仍存活，`startupError=false`；日志显示 preload/renderer 就绪、全部 IPC 注册、Workflow/Playwright/Desktop runtime 就绪、renderer bridge IPC ready。
- 当前生产目录 `electron/release/win-unpacked` 已为修复后版本；部署时必须整目录替换。

## 工具使用与问题反馈
- 无。

## 中间产物与文档
- 本工作文档：`D:\web-ide-agent\production-dynamic-require-fs-20261209.md`。