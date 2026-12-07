# 终端 PowerShell Worker 化优化

## 任务要求

### 用户原始 QUERY
> 给用户使用的终端，后台powershell 可用单独用worker进程进行管理，前端UI只负责交互和回显，
> 任务执行在worker进程里，这样可以避免同步阻塞问题，
>
> 深度分析代码，制定优化策略，再拆分任务，落地步骤
> 最后进行端到端测试验证，确保用户可以正常使用，无功能性能问题

### 明确调整
无

### 需求清单
- r1（must / content_quality）：深入分析现有终端实现，定位 PowerShell 执行、进程管理、消息传递及 UI 回显中的同步阻塞与性能风险。
- r2（must / content_quality）：制定优化策略、任务拆分和可执行落地步骤；后台 PowerShell 由独立 Worker 进程管理，任务在 Worker 中执行。
- r3（must / content_quality / delivery）：在当前项目中原地实现改造，前端 UI 只负责用户交互和输出回显，不直接承担终端任务执行；保留现有未涉及功能与用户改动。
- r4（must / content_quality）：完成端到端测试，覆盖正常命令、输出回显、错误、连续/并发交互及必要的生命周期场景，并核验无明显功能和性能问题；不能实测的项目须明确说明。

## 环境理解
- 项目目录：`D:\web-ide-agent`，是 Git 仓库。
- 运行环境：Windows x64，Git Bash，Python 3.13.13 可用。
- 截图显示现有界面包含资源管理器、底部 PowerShell 5.1 终端及右侧 Agent 面板；当前终端可显示提示符并等待输入。
- 已确认技术栈为 React + xterm.js + Electron Main/Preload + node-pty；现有 Workflow/Playwright 使用 utilityProcess，可作为终端 Worker 的构建与生命周期范式。

## 规划及进度

### 当前计划
- [x] 梳理终端全链路并确认阻塞点与现有测试入口。
- [x] 设计 Worker 边界、协议、生命周期和兼容策略。
- [x] 分阶段实现 Worker、后端接入与前端精简。
- [x] 运行单元/集成及端到端测试，修复发现的问题。
- [x] 汇总架构变化、验证证据和剩余限制。

### 未解决项与下一步
本次终端 Worker 化与约定测试均完成，无阻断交付项。真实 E2E 使用独立 userData 和生产模式构建页面；未额外执行 electron-builder 安装包/便携包的全量打包冒烟，不影响本次源码与真实 Electron 运行验收结论。

## 关键证据及证据分析
- `client/src/components/Terminal.tsx` 已只负责 xterm 输入、输出和 resize，通过 `electronBridge` 调用 IPC；保留该边界，仅补齐创建失败的可见错误。
- 原 `electron/src/main/ipc/terminal-handlers.ts` 在主进程直接动态加载 `node-pty`、spawn PowerShell，并承担输出缓冲、8 小时会话清理、输入/resize/destroy/snapshot，是需要迁出的完整执行链路。
- 采用 Electron `utilityProcess` 独立 Worker。主进程仅做 IPC 路由、请求关联、进程监督与崩溃通知；Worker 负责全部 PTY 生命周期。现有 renderer/preload API 不变。
- 协议包含 create/input/resize/destroy/snapshot/shutdown 与 ready/output/exit/result；请求带 requestId，输出按 sessionId 路由。Worker 入口串行处理控制消息，避免 create 尚未完成时输入丢失。
- 输出在 Worker 做微批处理以降低 IPC 频率；回放同时限制条目数与总字符数。退出前刷新待发输出；主动销毁不触发前端重连；旧会话退出不能删除同 ID 的新会话。
- Worker 崩溃时主进程拒绝悬挂请求并通知活动终端，前端沿用现有自动重连；下一次请求惰性拉起新 Worker。应用退出时先销毁 PTY，再清理 Worker 进程树。
- 开发与打包入口沿用现有 Worker 构建布局；`node-pty` 保持 external，并通过应用根 `createRequire` 加载，兼容打包后的 asar/asar.unpacked。
- 工作区存在大量与终端无关的用户改动，本次不触碰；当前目标文件在修改前均无已跟踪 diff。
- 实现文件：`server/src/terminal/` 提供协议与 PTY 核心；`electron/src/workers/terminalWorker.ts` 为独立入口；`electron/src/main/terminal/` 为监督器；`terminal-handlers.ts` 仅做 IPC 路由。
- 新增 12 项协议/核心测试全部通过；Client 既有回归 15 个文件、92 项全部通过；Server 和 Electron 类型检查通过，Electron 全量生产构建通过，`git diff --check` 通过。
- 真实 Electron + node-pty + PowerShell 5.1 E2E 共 9 项通过：UI 键入回显、独立 PID、Unicode/resize、错误流、30 条连续命令、大输出、退出码、Worker 崩溃重建、应用退出进程树清理。
- E2E 进程证据：main=36404、worker=47772、shell=64552，三者不同；崩溃后新 worker=64468，恢复命令成功，关闭应用后 Worker 与 shell 均不存在。
- 3000 行大输出阶段：完成回传约 76ms，主进程 0ms 定时器心跳约 8ms，Renderer requestAnimationFrame 约 7.4ms，长任务列表为空。结论仅适用于本次 Windows 环境和覆盖场景，不外推为所有机器上的绝对性能保证。
- Electron TS 检查使用 `--ignoreDeprecations 5.0` 绕过现有配置中 TS 不接受的 `6.0` 值，未改动该无关配置。

## 工具使用与问题反馈
暂无。

## 中间产物与文档
- 工作文档：`D:\web-ide-agent\.dumate\terminal-worker-optimization.md`。
- 可复用端到端测试：`electron/scripts/test-terminal-worker.mjs`，命令为 `pnpm --filter deepseek-ide-agent-electron run test:terminal-e2e`（先执行 Electron build）。
- 所有源码均在当前项目原地修改，未创建 Git 提交；未导出额外压缩包。
