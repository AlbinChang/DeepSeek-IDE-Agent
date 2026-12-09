# LikeC4 架构图能力集成

## 任务要求

### 用户原始 QUERY
> likec4 是一个非常高级的node库，用于画架构图非常强，集成工具给Agent使用，
> 相关架构图资产 都放在 工作区.c4目录，
> 单独worker进程负责c4的实时预览，打开一个实时预览窗口，让用户看到c4资产的实时画面，当Agent使用likec4画图时就弹出来，画完之后，可以不用关闭，交给用户手动关闭实时预览窗口，
>
> 先全面挖掘分析用户的需求进行需求拆分，再探索node库，再结合代码规划架构，再拆分任务，再拆解步骤，再落地执行，再设计测试案例，再执行验证迭代优化，确保没有功能性能问题，满足交付给用户的质量

### 明确调整
无

### 需求清单
- r1（must）：集成 LikeC4，提供 Agent 可调用的创建、修改、校验、查询和预览工具。
- r2（must）：LikeC4 资产统一存放于当前工作区根目录 `.c4`，不得散落到其他目录。
- r3（must）：独立 worker 负责解析、布局、预览数据准备与文件监听，不阻塞主进程和 Agent 会话。
- r4（must）：Agent 使用 LikeC4 工具时自动弹出或聚焦独立实时预览窗口。
- r5（must）：绘图结束后窗口保持打开，由用户手动关闭；关闭后下次工具调用可重建。
- r6（must）：保留需求拆分、库调研、架构规划、任务与步骤拆解过程。
- r7（must）：覆盖工具、协议、窗口生命周期、实时刷新、错误与并发测试。
- r8（must）：验证性能、打包和生产运行，避免主进程阻塞、进程泄漏与路径安全问题。
- r9（should）：预览具备空态、错误态、刷新状态和手动刷新。
- r10（must/delivery）：不创建 Git 提交，保留用户现有未提交改动。
- r11（must/delivery）：确认 LikeC4 工具具备 c4 转 SVG、PNG 的导出函数，导出物写入工作区 `.c4` 内并完成安全校验、测试与生产打包验证。

### 关键假设
- `.c4` 目录及模型文件由 Agent 工具创建或维护，create 不覆盖既有文件，update 幂等保存。
- 每个工作区最多一个预览窗口和一个 LikeC4 worker，重复调用复用并聚焦。
- 运行时不依赖公网或本地 Vite 服务，依赖随应用打包。

## 环境理解
- 工程：`D:\web-ide-agent`，Electron 33.4.11 + React 19 + TypeScript + pnpm workspace。
- 生产 Electron 内置 Node 20.18.3；最新 likec4 1.61.1 要求 Node >=22.23.3，不满足生产约束。
- 选定 `likec4@1.45.0`、`@likec4/diagram@1.45.0`、`@likec4/core@1.45.0`，已在系统 Node 22.22.3 和 Electron Node 20.18.3 实测解析成功。
- 现有 AgentTurnEngine 支持工具上下文 emit，主进程可复用 annotation 事件；utilityProcess 是项目既有 worker 模式。

## 规划及进度
### 当前计划
- [x] 需求拆分与验收边界固化。
- [x] 调研 LikeC4 Node/浏览器 API、版本和离线打包方式。
- [x] 完成工具、worker、IPC、窗口生命周期设计与任务拆解。
- [x] 实现 `.c4` 资产、5 个 Agent 工具、独立 worker 和实时预览窗口。
- [x] 执行单测、集成、真实 worker、真实窗口、全量基线、性能与生产打包验证。
- [x] 输出最终交付报告并登记产物。

### 未解决项与下一步
- LikeC4 功能与生产验证已完成，无已知 LikeC4 阻断项。
- 最终报告已导出并交付；保留“已验证核心路径，但不宣称零隐藏 bug”的边界。

## 关键证据及证据分析
- 工具链：`server/src/tools/LikeC4Tools.ts` 注册 `create_likec4_model`、`update_likec4_model`、`validate_likec4_model`、`list_likec4_views`、`open_likec4_preview`、`export_likec4_svg`、`export_likec4_png` 共 7 个工具；保存后发送 `annotation/method=likec4/preview`。
- 资产安全：`server/src/likec4/LikeC4Assets.ts` 限定 `.c4` 顶层单文件、拒绝目录穿越、1 MiB 上限、临时文件 rename 原子写入。
- 进程架构：Agent 工具 → annotation → agentWorker → 主进程 LikeC4Runtime → utilityProcess likec4Worker → IPC snapshot → 独立 BrowserWindow。worker 使用 `LikeC4.fromWorkspace(..., {watch:true})`，120ms 防抖、串行刷新与刷新合并。
- 窗口生命周期：每工作区单实例，重复调用聚焦；绘图后不自动关闭；用户关闭时释放 worker，下次调用重建；应用退出统一 shutdown。
- 最终专项：Server LikeC4 Assets/Tools/Runtime 共 9/9 通过，Client Preview 3/3 通过；Server/Client 类型检查通过。
- 全量基线：Client 32 文件 182/182 通过；Server 1477 通过、43 跳过，唯一失败为既有 Workflow fork 并行竞态且单独重跑通过，与 LikeC4 无关。最终 LikeC4 修复后已复跑受影响专项，不重复无关全量。
- 实时 worker：开发 worker 与生产 `likec4Worker.cjs` 均验证初始 1 视图、文件更新后标题 Updated、`responsive=true`、无解析错误。
- 真实预览窗口：首次冒烟发现只传 DiagramView、缺少 `LikeC4ModelProvider`，页面报模型上下文缺失。已改为 worker 传 `modelData`，renderer 用 `LikeC4Model.create` + Provider 重建模型，并补协议和单测断言。最终真实窗口 `flowCount=1`、`nodeCount=2`、`edgeCount=1`、`hasPreview=true`，API/Database/SQL 内容可见。
- 生产交付：最终 `pnpm electron:pack` 成功，23/23 产物探针通过，`resources/.env` 不存在；生产应用独立 user-data-dir 启动正常、全部 IPC 注册、stderr 为空。

### SVG/PNG 导出补充验证

- 导出实现：`server/src/likec4/LikeC4Export.ts` 提供 `exportLikeC4Views(root, format, viewId?)`，仅接受 `svg|png`；默认导出全部视图，指定 `viewId` 只导一个。
- 产物路径固定为 `.c4/exports/svg/<view>.svg` 和 `.c4/exports/png/<view>.png`，使用 `PathUtils.resolveWritePath`、文件名 Unicode 安全化、重名冲突检测和临时文件原子 rename。
- SVG 来源为 LikeC4 `viewsService.viewsAsGraphvizOut()` 的 Graphviz SVG；PNG 由 Sharp 以 `density:144` 从 SVG 转换，不依赖 Chromium。LikeC4 1.45.0 CLI 只有 `png`、`json`，没有 `export svg` 子命令，因此不能走 CLI 导出 SVG。
- 专项测试：LikeC4 Assets/Tools/Runtime 共 11/11 通过，覆盖双视图全量 SVG、单视图 PNG、PNG 魔数、重复导出覆盖、未知视图报错和无效模型拒绝导出。
- 生产验证：`pnpm --dir server typecheck` 通过；`pnpm --dir electron run build:agent-worker` 生成 `dist/workers/agentWorker.cjs` 21.1mb；`pnpm electron:pack` 成功，23/23 产物探针通过，包含 `agentWorker.cjs`、`likec4Worker.cjs` 和 Sharp 原生模块。

## 工具使用与问题反馈
- 最新 LikeC4 不可用于当前生产 Node，已固定 1.45.0；未来升级须同时复核 Electron Node 和 React API。
- 预览 chunk 1,633.26 kB（gzip 431.84 kB），只在独立预览路由动态加载，不进入主聊天首屏；解析与布局在 worker，主进程响应性已实测。
- LikeC4 CSS 常规 import 会被 Tailwind/PostCSS 的 `@layer` 规则拒绝，已改为 `?raw` 在独立预览窗口注入。
- React Flow 使用 SVG 而非 `<canvas>`；真实窗口验收检查 `.react-flow`、节点和连线，避免测试误判。
- 生产 exe 不能通过传入测试脚本路径作为应用入口；生产 worker 验证改用开发 Electron 加载生产 worker 产物。

## 中间产物与文档
- 本文件：`D:\web-ide-agent\likec4-integration-20261209.md`，需求、架构、证据和状态文档。
- 核心源码：`server/src/likec4/`、`server/src/tools/LikeC4Tools.ts`、`electron/src/workers/likeC4Worker.ts`、`electron/src/main/likec4/`、`client/src/likec4-preview/`。
- 测试脚本：`electron/scripts/test-likec4-worker.mjs`、`electron/scripts/test-likec4-preview-window.mjs`；构建脚本 `electron/scripts/build-likec4-worker.mjs`。
- 生产包：`D:\web-ide-agent\electron\release\win-unpacked\`，必须整体部署，不能只复制 exe。
- 最终交付报告：`D:\web-ide-agent\likec4-integration-report-20261209.md`（已导出并交付）。
- 未创建 Git 提交。
