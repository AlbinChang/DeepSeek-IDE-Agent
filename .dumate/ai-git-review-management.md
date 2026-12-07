# AI 代码检视与 Git 版本管理

## 任务要求

### 用户原始 QUERY
> Agent写完代码，用户经常需要使用git进行代码检视，但是用户反馈git的diff视图体验不好，版本管理不友好，不知道哪些在工作区，哪些在暂存区，哪些未跟踪，合并操作不友好，
>
> 先深度分析用户需求，再做架构规划，再拆分任务，再落地执行，确保前端的git管理能力非常适合用户做AI生成代码检视，代码合并或撤销操作，同时具备git提交注释自动生成，方便用户提交代码，
> 最终进行端到端核验，确保git管理功能可靠可用可信

### 明确调整
无

### 需求清单
- r1（must/content_quality）：先分析真实用户目标、Git 心智模型和 AI 生成代码检视场景，再形成架构与任务拆分；不直接堆叠按钮。
- r2（must/content_quality）：清楚区分工作区未暂存、暂存区、未跟踪文件，提供适合 AI 生成代码审阅的 Diff 体验。
- r3（must/content_quality）：支持安全的暂存、取消暂存、撤销、代码合并或冲突处理；破坏性操作必须显式确认，不能静默丢代码。
- r4（must/content_quality）：支持根据实际暂存 Diff 自动生成提交说明，用户可审阅修改后提交。
- r5（must/content_quality）：端到端核验真实 Git 仓库中的状态流转、Diff、暂存/撤销/提交等关键路径，并运行相关测试与类型检查。
- r6（must/delivery）：在现有 Electron + React + TypeScript 工程原地实现，不另建无关应用，不擅自 Git 提交；保留已有修改。

## 环境理解
- 当前工程：`D:\web-ide-agent`，Electron + React + TypeScript pnpm monorepo。
- 工作区已有大量未提交修改，实现与测试必须使用隔离临时仓库，不得操作用户当前仓库的暂存区或历史。
- 现有 SourceControl 已粗分暂存/未暂存/未跟踪，但 Diff 使用 `{diff}` 与 `result.content` 契约错配，历史 commit hash 未传后端；staged/untracked 无正确内容 Diff。
- Electron `git-handlers.ts` 与 Server `GitService.ts` 双轨，写操作缺失；无强类型 IPC、Git 专项测试和 AI 提交说明。
- 架构确定：Server GitService 为唯一领域服务，Electron IPC 为薄适配层，前端统一快照与 Monaco Diff；不新增 Git/Diff 技术栈。

## 规划及进度

### 当前计划
- [x] 盘点现有 Git 能力并确认需求到架构映射。
- [x] 实现可信的 Git 状态、Diff 与变更操作后端。
- [x] 实现面向 AI 检视的前端版本管理交互及 AI 提交说明。
- [x] 补充单元、集成和端到端测试并修复问题。

### 未解决项与下一步
实现与分层核验已完成。未执行真实 Electron 窗口连接真实 Git 仓库的全栈 GUI 自动化；真实 Git 由 Server 隔离仓库测试证明，浏览器 E2E 使用确定性 IPC 仿真。

## 关键证据及证据分析
- 正确性优先修 Diff 数据契约与提交历史 hash，再实现状态流转。
- 写操作带 expectedRevision 并按仓库串行，操作后返回新快照，前端丢弃过期响应。
- 未跟踪撤销移动到 `.git/ai-agent-backups`； tracked 撤销仅恢复工作区到 index，不动暂存区。
- AI 提交说明只基于实际 staged diff，限制体积，用户可编辑且显式提交；不自动 add，不跳过 hooks。
- 合并不自动选 ours/theirs，不隐式 stash；冲突提供 ours/theirs/当前工作区标记解决。
- 已落地：四类变更分区、Monaco 并排/内联 Diff、正确 scope 与历史 commit、逐文件暂存/取消暂存/撤销、版本指纹、冲突解决、中止合并、AI 提交说明及人工编辑提交。
- 正确性修复：旧 FileEditor 三处 `result.content` 改为 `original.content`；StatusBar 适配快照；未跟踪撤销确认文案与备份行为一致；整提交历史显示完整 patch。
- 验证证据：Server 2 文件 15 项通过（12 真实 GitService + 3 AI service）；Client 3 文件 10 项通过；Playwright 主路径 1 项通过；Client/Server/Electron 类型检查通过；前端生产构建、Electron main/preload 构建、相关 diff --check 通过。
- 首次真实仓库测试发现未跟踪内容未进入 revision、Windows 换行与历史父提交断言问题，均已修复并复验；首次浏览器 E2E 因操作按钮 hover 才显示超时，修正操作路径后通过。

## 工具使用与问题反馈
无。

## 中间产物与文档
- 工作文档：`D:\web-ide-agent\.dumate\ai-git-review-management.md`。
- 核心产物：`server/src/services/GitService.ts`、`GitCommitMessageService.ts`、`server/src/types/git.ts`、`electron/src/main/ipc/git-handlers.ts`、`client/src/components/SourceControl.tsx`、`GitDiffViewer.tsx`、`client/src/hooks/useGitRepository.ts`。
- 测试产物：Server Git 测试、SourceControl/useGitRepository/electronBridge 测试及 `client/e2e/source-control.spec.ts`。
- 未创建 Git 提交；所有真实 Git 操作均在临时隔离仓库执行。
