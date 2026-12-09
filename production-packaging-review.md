# Electron 生产编译打包复审

## 任务要求

### 用户原始 QUERY
> 项目已经经历重大能力升级，重新审视编译打包过程，确保D:\web-ide-agent\electron\release\win-unpacked 
> 打包出来的产物，可以直接在生产环境运行，最后进行一次重新编译打包

### 明确调整
- 最终验收载体为 `D:\web-ide-agent\electron\release\win-unpacked` 的 Windows x64 解包桌面应用，用途是生产环境直接运行，不是仅通过源码开发模式或静态文件检查。

### 需求清单
- r1（must / delivery）：系统复审近期多会话、document/office worker、原生模块及主进程/渲染进程资源的编译与打包链路，修复生产运行阻断问题。
- r2（must / delivery）：最终执行一次完整重新编译和 electron-builder 目录打包，产物落到用户指定 win-unpacked 路径。
- r3（must / content_quality）：验证打包后的主进程、preload、renderer、配置、技能、全部 worker 和关键原生依赖可加载，不能只验证源码构建成功。
- r4（must / delivery）：直接启动生产可执行文件做冒烟测试，确认无开发机路径/源码目录依赖、无启动崩溃，并验证可安全退出。
- r5（must / delivery）：运行现有打包探针、必要回归与静态检查；保留真实结果和未覆盖边界，不宣称未测功能绝对无问题。

## 环境理解
- 工程：`D:\web-ide-agent`，Windows x64 / Git Bash，Electron 33.4.11。
- 既有 `electron/scripts/package-probe.cjs` 已覆盖 worker 清单、docling.rs、sharp、node-pty 及多个运行时握手；近期新增 Office worker 后打包探针 18/18 通过。
- 上次 `pnpm --dir electron run pack` 只执行 electron-builder --dir 与探针，不代表完整 clean/build 和生产 GUI 启动。
- 重大能力升级后的完整依赖清单、运行时资源解析和生产启动入口待复审。

## 规划及进度

### 当前计划
- [x] 扫描构建脚本、builder 配置、生产路径解析、worker/原生模块与现有生产测试。
- [x] 补齐会影响生产运行的打包缺口和必要探针。
- [x] 完整清理、编译、打包并运行静态/运行时验收。
- [x] 直接启动 win-unpacked 生产应用，核对日志与进程后安全退出并交付。

### 未解决项与下一步
全部生产验收完成。最终 exe 已从中立 cwd 和独立临时 user-data-dir 直接启动：首屏完整非白屏，未监听/连接 localhost:5174，preload/IPC 与全部主进程 handlers 正常，日志无 error/fail/exception/ENOENT/ECONNREFUSED；运行资源均来自 win-unpacked/resources，无源码目录依赖。正常关闭窗口后 4 个应用进程全部退出，无残留。最终 exe 已导出；完整运行需保留整个 win-unpacked 目录，不是单文件便携应用。

## 关键证据及证据分析
既有证据：上一轮 Office 改造后目录打包与 18/18 探针通过，但尚未完成本次完整 clean/build 和生产可执行文件启动验收。
新复现阻断：真实 resources/workers/imageWorker.cjs 与 documentWorker.cjs 分别缺 sharp/docling.rs；从中立 cwd 解析 image/document/office 入口均为 null；typescriptProgramCheck.worker.mjs 在 app.asar/resources 均不存在，typescript 又仅位于 devDependencies。根 package.json 的 electron:pack 才包含完整 build，electron 子包 pack 仅 builder+probe。
修复后证据：WorkerProductionPaths 单测 1/1、Server typecheck、脚本语法与 git diff --check 通过；完整构建成功；最终包 21/21，包括 image/document 中立 cwd NDJSON ready+ping、TypeScript 1 个预期类型错误诊断、office 会话握手、DuckDB、node-pty 和浏览器 WebGL。生产 GUI 冒烟通过，首屏截图保存在 runs/computer-use/ses_gffe5daf9d0788ffeKdRVUtS13U35nP/1796646664455-4b455e0e-6905-4cac-8dbb-6bb1c7c6198c.png；启动日志位于工具临时目录 smoke-cwd/smoke-stdout.log。外部能力边界不变：OfficeCLI 首次使用需缓存/下载，docling quality 模型单独安装，Git 与浏览器依赖目标机环境；这些不影响核心 IDE 生产启动结论。

## 工具使用与问题反馈
暂无。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\production-packaging-review.md`。
- 最终产物目录：`D:\web-ide-agent\electron\release\win-unpacked`，已完整重建并通过 21/21 探针与生产 GUI 冒烟。
- 已导出入口文件：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`；部署时须携带整个目录。
