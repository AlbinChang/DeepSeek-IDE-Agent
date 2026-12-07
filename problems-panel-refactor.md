# 编辑器“问题”面板重构

## 任务要求

### 用户原始 QUERY
> 编辑器下发还有一个问题tab面版，是用来展示代码语法问题的，进行重构，由后台worker进行任务执行，前端面部只负责显示，用户可以进行相关问题的复制操作
>
> 深度分析代码，然后进行架构规则，再拆分任务，再落地实施
> 最终必须进行端到端测试，确保用户可以看到真实语法问题，进行复制操作，没有功能性能问题

### 明确调整
- 用户再次明确“后台 Worker 进程”：诊断必须在独立后台进程中执行，不能停留在 Electron 主进程或仅使用浏览器 Web Worker。

### 需求清单
- r1（must / content_quality）：重构编辑器下方“问题”Tab，使其展示真实代码语法问题；诊断计算与任务执行放在独立后台 Worker 进程，前端面板只负责展示，用户能复制相关问题。
- r2（must / content_quality）：先深入分析现有代码，再形成架构规则并拆分任务，然后在现有工程中落地实施。
- r3（must / delivery）：最终执行端到端测试，实际验证用户能看到真实语法问题并执行复制；检查相关功能与性能，不引入功能或性能回归。
- r4（must / delivery）：在本地现有工程 `D:\web-ide-agent` 中直接修改并验证，保留用户已有修改和未涉及行为。

## 环境理解
- Windows / Git Bash，工作目录 `D:\web-ide-agent`，Git 仓库。
- 用户截图显示编辑器底部已有“终端 / 问题”Tab，当前“问题”页为空；截图仅证明现有入口与空状态，不能证明诊断链路不存在。
- 附件：`D:\web-ide-agent\.dumate\inbox\image(3).png`，所需画面已在对话中提供。
- 当前实现、Worker 能力、测试框架和未提交修改尚待代码检查确认。

## 规划及进度

### 当前计划
- [x] 分析“问题”面板、编辑器、诊断服务、Worker 进程与测试链路，确认现状和性能约束。
- [x] 基于现状确定后台任务协议、线程边界、更新与取消规则、前端复制交互及任务拆分。
- [x] 实施独立 Worker 进程、IPC 监督器、编辑器快照调度及面板复制。
- [x] 运行针对性测试与真实 Electron 端到端测试，验证可见、复制、功能与相关性能。

### 架构规则
1. 诊断解析、编译器调用和文件读取只能发生在独立 Electron `utilityProcess`；主进程仅做参数校验、路径解析、请求监督与结果转发，Renderer 不做语法解析。
2. 主进程与 Worker 使用带版本、requestId 的可序列化协议；Worker 懒启动、请求超时、异常退出拒绝悬挂请求，应用退出时回收。
3. 编辑器输入停顿后才读取 Monaco 快照；普通按键同步路径不得读取全文。每文件只保留最新调度，响应按文件序号丢弃过期结果，空结果也替换该文件旧的实时问题。
4. 实时内存快照只做对应缓冲区语法检查；原 Agent 磁盘检查语义保留。请求限制文件数量与快照大小，单文件诊断条数继续封顶，Worker 队列有界并合并同文件排队任务。
5. Agent 问题与编辑器实时问题分源存储；同文件实时结果原子替换，不误删 Agent 问题。面板只负责展示、跳转、清空和复制，复制内容包含文件、行列、级别、代码和消息。
6. 开发启动、生产构建和打包探针必须同时覆盖新 Worker；端到端验收必须启动真实 Electron/Worker，不用浏览器 Mock 替代后台诊断。

### 实施拆分
- A：共享诊断协议与纯诊断核心，保留已有语言检查并支持内存快照。
- B：Worker 入口、主进程客户端/运行时、IPC 与退出清理，接入 dev/build/package。
- C：编辑器实时调度、ProblemContext 分源替换与 ProblemList 复制交互。
- D：核心/协议/前端回归测试，真实 Electron 可见与复制 E2E，以及防抖、过期响应、队列与性能检查。

### 未解决项与下一步
无已知阻断项。真实组件 Electron E2E 与生产 Renderer 完整 IDE E2E 均通过，截图已复核；未创建 Git 提交。

## 关键证据及证据分析
- `client/src/providers/AgentContext.tsx:288` 的 Problems 数据只由 Agent 事件 `addProblems` 生产；`electronBridge.getDiagnostics` 在 Renderer 没有调用方，因此普通编辑不会填充面板。
- 原 `electron/src/main/ipc/diagnostics-handlers.ts` 同时承担解析、编译器/进程执行和 IPC，诊断实际运行于 Electron 主进程；需抽离而非只改 UI。
- `client/src/components/FileEditor.tsx:1313-1337` 已有普通输入不读取全文的性能优化，新增诊断不能退化为每个按键 `model.getValue()`；应在防抖计时器触发后取快照。
- `client/src/components/FileEditor.tsx:1232-1256` 外部变更会同步 Monaco model，接入 model 内容回调可同时覆盖用户编辑与 Agent 修改。
- `client/src/components/ProblemList.tsx` 当前仅展示/跳转/清空，没有复制入口；路径展示约定为工作区相对路径。
- 项目已有 `TerminalWorkerClient`、`terminalWorker.ts` 与独立 Worker 构建脚本，可复用 `utilityProcess` 生命周期、日志、超时及 Windows 进程树清理模式。
- `client/src/components/FileEditor.test.tsx:189-212` 已把“普通输入不读取全文”列为性能回归测试，必须保留并扩展诊断调度断言。

### 最终验收证据
- Client 完整 Vitest：17 个文件、97/97 通过；其中新增 Hook 覆盖 100 次快速调度只读取/提交一次、旧响应乱序丢弃、关闭文件取消，ProblemList 覆盖单条/全部复制。
- Server 新增诊断核心与协议测试 6/6，通过真实 TypeScript 语法错误、未保存快照、tsconfig 类型检查、Python 标准输入检查；SVG 既有回归 26/26。
- Client/Server TypeScript 检查通过；Client 生产构建、Electron diagnostics Worker/preload/main 构建通过；相关文件 `git diff --check` 无错误。
- 真实 Electron 组件 E2E 1/1：真实 Worker 返回错误，单条/全部复制写入系统剪贴板，Worker PID 与主进程 PID 不同。
- 生产 Renderer + 真实 IDE E2E 1/1：打开临时工作区 `broken.ts`，切换“问题”Tab，Monaco 修复后问题清空，再快速编辑 30 次后错误恢复，复制成功，Worker PID 独立。
- 既有浏览器 E2E 4/4：CSV 长单元格复制、50,000 行分页/虚拟滚动、Git 完整提交闭环与分页 revision 均通过。
- 截图 `C:\Users\zhang\AppData\Local\Temp\problems-ide-e2e.png` 已实际读取复核：可见 `broken.ts`、L1:31 `Expression expected.`、代码 1109、问题计数与“已复制”。

## 工具使用与问题反馈
- 首次前端测试因新测试误用 `toHaveText`、缺少 DOM cleanup 和局部诊断类型失败；已修正并复验通过，不是产品功能失败。
- Worker CJS 构建仍报告 SVG 文件级 `PathUtils` 的 `import.meta` 警告；已把 PathUtils/FileIO 延迟到 `SvgCheckService.checkFile`，实时 `checkSource` 启动路径不加载它。真实 Worker E2E 将验证该路径。

## 中间产物与文档
- 本状态文档：`D:\web-ide-agent\problems-panel-refactor.md`。
- 用户附件：`D:\web-ide-agent\.dumate\inbox\image(3).png`。
- 最终实测截图：`C:\Users\zhang\AppData\Local\Temp\problems-ide-e2e.png`。
- 主要新增实现：`server/src/diagnostics/`、`electron/src/main/diagnostics/`、`electron/src/workers/diagnosticsWorker.ts`、`client/src/hooks/useEditorDiagnostics.ts`。
- 主要测试：`server/src/diagnostics/DiagnosticsWorkerCore.test.ts`、`client/src/hooks/useEditorDiagnostics.test.ts`、`client/src/components/ProblemList.test.tsx`、`client/e2e/problems.spec.ts`、`client/e2e/problems-app.spec.ts`。
