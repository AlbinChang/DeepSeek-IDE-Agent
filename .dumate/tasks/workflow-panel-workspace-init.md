# 修复工作流面板 Workspace not initialized

## 任务要求

### 用户原始 QUERY
> 左侧，工作流面板 有bug，workspace not initialized 
> 深度分析代码，修复bug，并做好端到端的测试，确保用户使用无功能性能问题

### 明确调整
无

### 需求清单
- r1（must / content_quality）：深入分析工作流面板显示“Workspace not initialized”且可用工作流为空的根因，不只做表面文案或状态掩盖。
- r2（must / content_quality）：直接修复 D:\web-ide-agent 中对应代码，保持现有项目结构与用户已有修改。
- r3（must / content_quality + delivery）：完成端到端测试，覆盖工作区初始化、工作流发现/展示及关键交互，确保用户可正常使用。
- r4（must / content_quality）：检查修复相关路径的性能与回归情况，不引入明显功能或性能问题；如实记录未能实测的项目。

## 环境理解
- 项目目录：D:\web-ide-agent，Windows，Git Bash。
- 截图显示左侧“工作流 (WORKFLOWS)”面板报错“Workspace not initialized”，提示工作区 `.workflow/` 下没有工作流，运行记录为空；同一工作区似乎已有其他 agent 任务和生成文件。
- 已确认根因是 renderer 恢复路径与主进程内存注册表脱节，并非 `.workflow` 目录扫描故障。

## 规划及进度

### 当前计划
- [x] 复现并定位初始化/工作流加载链路根因。
- [x] 实施最小且完整的修复并补充回归测试。
- [x] 运行相关单元/集成测试与真实端到端验证，检查关键路径性能。

### 未解决项与下一步
全部要求已完成，无剩余阻塞。

## 关键证据及证据分析
- 用户截图：左侧面板明确显示“Workspace not initialized”，错误图标位于工作流区域顶部。
- `client/src/providers/AgentContext.tsx:157-169` 从 URL/localStorage 恢复 root，但当前没有向主进程重新绑定；`WorkspaceRegistry` 仅在内存保存 root。
- `electron/src/main/ipc/workflow-handlers.ts:35-46` 只接受主进程已注册 root，未注册即抛出截图错误；文件 IPC 与 Agent 使用请求 root，所以其他功能可同时正常。
- `client/src/services/WorkspaceSwitchService.ts:64-67` 对同 root 直接成功返回，主进程未初始化时无法通过重选同目录自愈。
- `client/src/components/WorkflowPanel.tsx:137-149` 仅依赖 root 触发加载，和父级恢复绑定存在首屏 effect 竞态，因此修复需暴露明确的初始化就绪状态，而非只追加一个父级 effect。
- 仓库已有大量未提交改动；目标文件 `AgentContext.tsx` 也含用户/前序诊断改动，后续只做局部追加，不覆盖现有变更。
- 修复：`WorkspaceSwitchService` 统一串行执行工作区操作并对同 root 并发初始化去重；同 root 也以主进程状态为准。`AgentContext` 在恢复 root 后重绑主进程并按 root 派生 ready/error；`WorkflowPanel` 仅在 ready 后请求列表，支持失败重试。
- 已通过：Client 类型检查与生产构建、Electron 全量构建；Client 全量单测 105/105；相关 Workspace/Workflow 服务测试 27/27；完整 Playwright 7/7。
- 真实生产 Renderer + Electron 双启动 E2E：第二次仅从 localStorage 恢复，工作流列表、详情、运行成功、步骤展示和刷新均通过；恢复列表约 10ms，主进程初始化计数 1，交互期间 PerformanceObserver 捕获长任务 0。
- 成功截图已视觉复核：工作流计数 1、运行记录成功、步骤均 succeeded，无“Workspace not initialized”错误。
- `git diff --check` 通过；只有仓库既有的 LF/CRLF 提示，无空白错误。未创建 Git 提交，未改动其他已有工作。

## 工具使用与问题反馈
暂无。

## 中间产物与文档
- 用户截图：D:\web-ide-agent\.dumate\inbox\image(4).png。
- 新增测试：`client/src/services/WorkspaceSwitchService.test.ts`、`client/src/providers/AgentContext.test.tsx`、`client/src/components/WorkflowPanel.test.tsx`、`client/e2e/workflow-restore-app.spec.ts`。
- E2E 成功截图：`client/test-results/workflow-restore-app-真实-Electron-重启后恢复工作区，工作流可列出、选择并运行/workflow-restore-e2e.png`。
