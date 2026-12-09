# LikeC4 架构图能力集成交付报告

日期：2026-12-09  
工程：`D:\web-ide-agent`

## 交付结论

LikeC4 已完成 Agent 工具、工作区 `.c4` 资产、独立 worker、实时预览窗口、SVG/PNG 导出和生产打包集成。最终专项测试、真实 worker、真实 BrowserWindow 渲染、生产产物探针及启动冒烟均通过，当前无已知 LikeC4 阻断交付问题。

本结论表示核心路径已经实现并验证，不代表对所有输入、超大型模型或未覆盖场景宣称“零隐藏 bug”。未创建 Git 提交。

## 需求实现对照

| 要求 | 实现 | 验证结果 |
| --- | --- | --- |
| Agent 使用 LikeC4 | 注册 create/update/validate/list/open/export 七类工具 | Server 工具测试通过 |
| 资产放在工作区 `.c4` | 顶层单文件、路径约束、1 MiB 上限、原子写入 | 资产读写与错误测试通过 |
| C4 导出 SVG/PNG | 默认导出全部视图，支持 viewId，固定写入 `.c4/exports/` | 双视图 SVG、指定视图 PNG、重复导出和错误路径通过 |
| 独立 worker 实时预览 | utilityProcess 解析、Graphviz 布局、watch、120ms 防抖 | 开发及生产 worker 实时更新通过 |
| Agent 绘图时弹出窗口 | 工具发送 `likec4/preview` annotation，主进程打开或聚焦窗口 | Runtime 生命周期测试通过 |
| 绘图后由用户关闭 | 不自动关闭；用户关闭释放 worker，下次调用重建 | Runtime 测试通过 |
| 可读预览界面 | 视图切换、手动刷新、空态、模型错误、加载状态 | Client 3/3 与真实窗口通过 |
| 功能、性能与生产质量 | 类型检查、回归、真实窗口、响应性、打包和启动验证 | 证据见下文 |

## 实现架构

预览调用链：

`Agent 工具 → likec4/preview annotation → agentWorker → 主进程 LikeC4Runtime → utilityProcess likec4Worker → IPC snapshot → 独立 BrowserWindow`

- **Agent 工具**：`create_likec4_model`、`update_likec4_model`、`validate_likec4_model`、`list_likec4_views`、`open_likec4_preview`、`export_likec4_svg`、`export_likec4_png`。
- **资产层**：所有模型写入当前工作区 `.c4`；create 拒绝覆盖，update 支持幂等保存，读取和写入均经过路径校验。
- **导出层**：LikeC4 `viewsService.viewsAsGraphvizOut()` 生成 SVG；PNG 由 Sharp 从同一份 SVG 以 144 DPI 转换，无需 Chromium、Vite 或 HTTP 服务。
- **导出路径**：SVG 写入 `.c4/exports/svg/`，PNG 写入 `.c4/exports/png/`；文件名经过安全规范化并检测冲突，写入使用临时文件 rename。
- **worker**：`LikeC4.fromWorkspace(..., { watch: true })` 监听模型；解析与布局不占用 Electron 主进程；连续变更合并刷新。
- **窗口**：每工作区单实例，重复调用复用并聚焦；关闭窗口即释放对应 worker；应用退出统一清理。
- **renderer**：按工作区订阅 snapshot，使用 `@likec4/diagram` 渲染，支持视图切换、缩放、搜索、详情和手动刷新。
- **离线打包**：不依赖运行时公网或本地 Vite 服务，worker、renderer、Agent worker 和 Sharp 均进入生产产物。

## 关键缺陷与修复

真实窗口冒烟发现：初版只向 renderer 传 `DiagramView`，但未提供 `LikeC4ModelProvider`，页面报 `LikeC4Model not found`，这是仅靠 worker 测试无法发现的实际渲染缺陷。

修复内容：

1. worker 从 `layoutedModel()` 提取可序列化 `modelData`，与 views/errors 一起发送。
2. renderer 使用 `LikeC4Model.create(modelData)` 重建模型，并以 `LikeC4ModelProvider` 包裹 `LikeC4Diagram`。
3. worker 协议要求“有视图时必须携带模型数据”，防止回退到不可渲染消息。
4. Client 单测增加 Provider 和模型数据断言；新增真实 BrowserWindow 回归脚本。
5. React Flow 使用 SVG，真实窗口验收改为检查流程图、节点和连线，而非错误地检查 `<canvas>`。

最终真实窗口结果：`flowCount=1`、`nodeCount=2`、`edgeCount=1`、`hasPreview=true`，页面可见 API、Database、SQL 和 System Context。

## 验证结果

| 验证项 | 结果 |
| --- | --- |
| LikeC4 版本兼容 | 1.45.0 在系统 Node 22.22.3、Electron Node 20.18.3 均解析成功 |
| Server LikeC4 专项 | Assets 3 + Tools 5 + Runtime 3，共 **11/11 通过** |
| SVG/PNG 导出 | 双视图默认全量 SVG、viewId 单视图、PNG 魔数、重复覆盖、未知视图和模型错误均通过 |
| Client Preview 专项 | **3/3 通过**，含 Provider 回归断言 |
| 类型检查 | Server、Client 均通过 |
| Agent worker 构建 | 通过，导出模块进入 `agentWorker.cjs`，Sharp 保持外部原生依赖 |
| Client 全量基线 | 32 文件，**182/182 通过** |
| Server 全量基线 | 1477 通过、43 跳过；1 个既有 Workflow fork 并行竞态失败，单独重跑通过，与 LikeC4 无关 |
| 开发 worker 集成 | 初始 1 视图，文件更新后标题 Updated，主进程保持响应 |
| 生产 worker 集成 | `ok=true`、`responsive=true`、`errors=[]` |
| 真实 BrowserWindow | 流程图、2 节点、1 连线实际渲染，通过 |
| Client 生产构建 | 通过；预览 chunk 独立懒加载 |
| 生产打包 | 新增导出后 `pnpm electron:pack` 成功，**23/23 探针通过** |
| 生产启动 | 独立 user-data-dir 启动正常，全部 IPC 注册，stderr 为空 |
| 原生依赖与密钥 | Sharp 模块检查通过；生产包 `resources/.env` 不存在 |

## 性能与资源结论

- 模型解析、Graphviz 布局和文件监听全部位于独立 worker；真实 worker 测试确认解析期间主进程保持响应。
- 文件监听采用 120ms 防抖，刷新串行执行并合并排队刷新，避免连续保存造成并行布局堆积。
- 导出工具在会话 Agent worker 中运行，不阻塞 Electron 主进程；PNG 直接由 SVG 转换，避免启动 Chromium 的额外进程和页面服务。
- 预览 chunk 为 **1,633.26 kB，gzip 431.84 kB**，仅独立预览路由动态加载，不进入主聊天首屏。
- 每工作区只保留一个预览窗口和 worker；窗口关闭与应用退出均释放资源。
- 当前证据覆盖常规模型与连续更新，不等同于对超大型 LikeC4 模型建立性能 SLA。

## 使用与部署

Agent 可直接接收类似请求：“在当前工作区用 LikeC4 创建系统上下文图，包含 API 和 Database，并打开实时预览”。模型将保存到 `<工作区>/.c4/`，预览窗口自动出现并持续监听变更。

导出示例：“把 index 视图导出为 SVG 和 PNG”。Agent 分别调用 `export_likec4_svg`、`export_likec4_png`，返回 `.c4/exports/svg/index.svg` 与 `.c4/exports/png/index.png`。省略 `viewId` 时导出全部视图。

生产包位置：`D:\web-ide-agent\electron\release\win-unpacked\`

部署时必须复制整个 `win-unpacked` 目录，不能只复制 `DeepSeek IDE Agent.exe`。模型密钥继续配置在 Electron `app.getPath('userData')` 下的 `.env`，不随安装包分发。

## 残余边界

- LikeC4 固定为 1.45.0；其 CLI 原生提供 PNG/JSON，但没有直接 SVG 命令。本实现使用同一版本公开的 Graphviz SVG 输出，不依赖更高版本。
- 最新 1.61.1 要求 Node >=22.23.3，而当前 Electron 为 Node 20.18.3。未来升级须重新验证 Electron Node 和 React API。
- Agent 工具当前接受 `.c4` 顶层模型文件名，不提供子目录资产管理；手工放入子目录的文件不属于本次工具验收范围。
- 导出 SVG 使用 LikeC4 Graphviz 输出，PNG 是该 SVG 的 2 倍清晰度栅格化结果，不与交互预览的 React Flow 页面截图混为同一口径。
- 超大型模型、多工作区同时长时间打开的资源上限未建立专项 SLA；如需严格容量指标，应另做目标规模压测。
- Server 全量基线中的 Workflow fork 并行竞态是既有独立问题，本次未扩大范围修改。

## 关键文件

- `server/src/likec4/LikeC4Assets.ts`
- `server/src/likec4/LikeC4Export.ts`
- `server/src/likec4/likeC4WorkerProtocol.ts`
- `server/src/tools/LikeC4Tools.ts`
- `electron/src/workers/likeC4Worker.ts`
- `electron/src/main/likec4/LikeC4Runtime.ts`
- `electron/src/main/likec4/likec4-runtime.ts`
- `client/src/likec4-preview/LikeC4PreviewApp.tsx`
- `electron/scripts/test-likec4-worker.mjs`
- `electron/scripts/test-likec4-preview-window.mjs`
- 过程文档：`likec4-integration-20261209.md`
