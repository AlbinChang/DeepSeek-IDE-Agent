# Git Diff 高级代码检视与 Worker 化改造

## 任务要求

### 用户原始 QUERY
> 阅读图像， 现在用户在实际使用git进行代码检视，实际上是无法进行编辑操作的，也没有快捷按钮支持用户在多个提交变更之间跳转，支持用户快速浏览代码变更，git diff 代码检视和编辑合并，这个任务，实际上是有大量计算任务的，可以专门给 git diff 代码检视 建立 worker进程，负责 git diff 代码检视、编辑合并 等复杂计算，前端编辑区只负责渲染、UI交互，代码变更导航跳转，
>
> 先进行代码检视功能的全面分析，深入代码架构，然后再结合用户的需求，进行需求分解，任务拆分，步骤规划，
> 确保满足用户高级代码检视需求，设计测试案例，确保交付给用户，没有功能、性能问题

### 明确调整
- 附件：`D:\web-ide-agent\.dumate\inbox\image(15).png`。截图显示源代码管理的“工作区修改”打开 `.workflow/README.md`，编辑器为只读，输入弹出 `Cannot edit in read-only editor`；当前 Diff 工具栏未提供上一处/下一处变更导航。

### 需求清单
- r1（must / content_quality）：全面扫描 Git Diff 打开、历史/工作区/提交对比、编辑、合并、导航及计算链路，定位只读根因与性能热点。
- r2（must / content_quality）：支持快速浏览变更，提供变更文件及变更块导航和快捷键；导航状态准确，不干扰正常编辑器操作。
- r3（must / content_quality）：支持适用的工作区 Diff 编辑与合并操作；历史提交等不可写对象保持只读并给出合理行为，不把历史版本伪装成可编辑。
- r4（must / content_quality）：建立专用 Git Diff Worker 进程，将 Diff 解析、变更块索引、编辑/合并计算等重计算迁出渲染线程；前端只负责渲染、UI 交互和导航。
- r5（must / content_quality）：兼容现有多会话、多工作区与生命周期管理；请求以工作区/会话边界隔离，过期结果不得覆盖新状态。
- r6（must / delivery）：设计并执行核心、组件、Worker 生命周期、真实 Electron、隔离与性能测试，完成类型检查、受影响全量回归及生产构建打包。

## 环境理解
- 工程根：`D:\web-ide-agent`；Windows / Git Bash；已验证命令为 pnpm、python。
- 项目已有 Electron utilityProcess Worker、主进程监督器、preload IPC 与文件树 Worker 架构可复用。
- 附件画面已直接提供，无需重复读取；具体实现、只读模式和现有合并能力以代码扫描为准。
- 上一项文件树 Worker 任务已完成，本任务只处理 Git Diff 相关范围。

## 规划及进度

### 当前计划
- [x] 扫描 Git Diff 前后端架构、只读根因、导航与合并现状。
- [x] 设计 Worker 协议、编辑/合并边界、导航模型与兼容策略。
- [x] 实现 Worker、IPC、前端编辑和变更导航。
- [x] 完成功能、隔离、性能与生产包验证。

### 未解决项与下一步
Git Diff 改造与生产交付已完成，重启生产应用后生效。服务端全量另有 OfficeCli 运行环境缺陷，见工具反馈，不属于本次改动范围。

## 关键证据及证据分析
- 文件级入口：`SourceControl.tsx` 发送 `ui:file:select`，`App.tsx` 写入 tab 的 `diffScope/commitHash`，`FileEditor.tsx` 调用 `gitDiff` 并绑定 Monaco original/modified。
- 截图只读根因：工作区 Diff 同时受 `isLocked/isJarEntry/diffBinary/diffTruncated` 保护；截图明确显示“内容截断 · 禁止保存”。普通工作区编辑必须使用真实完整 file model，历史/暂存快照仍只读。
- 当前工作区/未跟踪/冲突在代码上绑定真实 file model，已有 Ctrl+S 保存；staged/commit 使用独立只读 model。不能将全部 Diff 无条件下放编辑。
- `GitDiffViewer.tsx` 的整提交路径只渲染 `<pre>`，前端 `changeStats` 逐行统计；文件级和整提交均无变更导航。
- Git 读取、对象读取和 patch 生成当前在 Electron Main 的 `GitService.getDiff`；没有逐 hunk 应用或冲突块合并。现有写入/冲突解决通过 GitService 按仓库串行与 expectedRevision 保护。
- 改造边界：新增 `gitDiffWorker` 执行只读 Git 加载、patch/变更块/冲突索引、统计、纯编辑合并计算；实际保存仍走 FileIO，stage/merge/resolveConflict 仍由 GitService 执行。
- 导航：文件内上一/下一变更块，变更列表上一/下一文件，整提交按文件/变更块导航；快捷键避免占用 Monaco 的 Alt+Up/Down。
- Worker 采用 pending Map 并发调度，避免单 active 队列让大仓库阻塞其他工作区；无跨工作区业务缓存，结果由 requestId、root 和前端 sequence 校验。
- 已实现 `load/analyze/apply-hunk/resolve-conflict`；前端 `DiffReviewControls` 提供变更块/文件按钮，FileEditor 提供 Ctrl+Alt 方向键、逐块还原和冲突 ours/theirs/both。
- 工作区截断快照不再禁止完整 file model 编辑；历史/staged 仍只读。合并应用前后同时校验 Worker 内容和 Monaco model version，避免覆盖计算期间的新输入。
- `git:diff` 已切换至 Worker；`git:diffCompute` 接入 analyze/apply/resolve。dev、build:workers、退出清理和 package-probe 均已接入。
- 首轮证据：核心+client 13/13；相关组件 24/24；client/server typecheck 和 Worker build 通过；真实 Electron 双工作区 E2E 通过，20,000 行 21ms。
- 新增专项证据：FileEditor/GitDiffViewer/SourceControl 合计 31/31；GitDiff 核心、生命周期与 IPC 合计 15/15；覆盖截断工作区可编辑、按钮/快捷键、跨文件导航、逐块还原、冲突合并、模型版本防覆盖、Worker 并发/超时/崩溃及真实临时 Git 仓库。
- 前端全量：31 个测试文件、175/175 通过；前后端 typecheck 通过。
- 服务端全量：1451 通过、43 跳过、2 失败；所有 filetree/git diff 用例通过。AgentSessionManager 超时用例单独复跑通过；Office 失败见工具反馈。
- 真实生产 Worker：`release/win-unpacked/resources/workers/gitDiffWorker.cjs` 直接运行通过，Worker/Main PID 不同，双工作区 apply 结果正确，20,000 行分析 7ms。
- 生产构建、renderer 重建和两次打包自检均通过；最终 23/23，包含 gitDiffWorker 资源及全部运行时检查。
- 整提交响应新增 workspaceRoot 防护；root/revision/requestId 任一失效均不派发旧结果。
- 生产入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`。

## 工具使用与问题反馈
- 前端专项测试曾发现后台分析与手动合并的竞态；已通过作废旧分析、结构校验、Monaco model version 校验修复并回归。
- 两处后续失败为测试 mock 时序/对象不稳定，已修正取证方式；受影响组件最终 31/31。
- 服务端全量的 OfficeWorker real 用例在全量中超时，单独复跑仍失败，明确错误为 OfficeCli 缺少 `System.Private.Xml, Version=10.0.0.0`；本次未修改 Office 代码，生产包 Office NDJSON 握手检查通过，但真实 Office 编辑仍有此独立环境风险。
- AgentSessionManager 异常退出用例全量超时，目标用例单独复跑 1/1 通过。

## 中间产物与文档
- 本任务工作文档：`D:\web-ide-agent\git-diff-review-worker.md`。
