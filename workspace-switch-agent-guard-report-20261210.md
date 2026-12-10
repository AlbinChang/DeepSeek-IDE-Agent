# 工作区切换运行中 Agent 任务拦截报告

日期：2026-12-10

## 结论

已完成工作区切换前的运行中 Agent 任务拦截与提示。只要当前工作区仍有流式生成、工具执行、恢复尝试或前端排队中的 Agent 对话，用户切换到其他工作区或重置工作区都会被阻止；当前工作区、文件树和打开内容保持不变。同根恢复/重绑定不受影响，其他工作区的后台任务也不会造成跨工作区误拦截。

## 深度分析结论

### 1. 状态根因

真实运行态原本只存在于每个 `AgentSessionRuntime` 内：

- `useAgentSSE.isLoading` 覆盖流式生成、工具执行、恢复 attempt 和前端排队。
- `AgentSessionWorkspace.runningIds` 只用于会话下拉显示和防止运行中 runtime 被 LRU 卸载。
- `WorkspaceSwitchService` 无法读取这些状态，因此切换入口没有拦截。
- 会话持久化 `status === 'running'` 可能落后于实时流，进程崩溃后也可能残留，不能作为唯一判定。

### 2. 切换入口

已覆盖全部最终会调用 `WorkspaceSwitchService.switchWorkspace` 的入口：

- Header 最近工作区直接切换。
- App 工作区切换弹窗。
- FileTree 初始化/切换/创建新工作区。
- 空路径重置工作区。

主进程最终门禁覆盖 `workspace:init` 与 `workspace:reset`，防止 renderer 预检后、IPC 提交前又启动新任务的竞态。启动恢复的 `ensureWorkspaceInitialized` 是同根重绑定场景，主进程也做了同根放行处理。

### 3. 停止语义

用户点击“停止”只会终止当前 attempt，已排队指令仍会按 FIFO 接续。因此提示文案明确要求“停止任务并清空排队指令，或等待全部对话结束”，避免只停止当前项后仍无法切换造成困惑。

## 优化方案

### 1. Renderer 活动注册表

新增 `client/src/services/agentActivityRegistry.ts`：

- 按 `normalizeWorkspaceKey(workspaceRoot) + sessionId` 登记真实 `isLoading`。
- 会话卸载、任务完成或组件卸载时自动清除。
- 提供 `getRunningAgentTasks(workspaceRoot)` 给统一切换服务查询。

### 2. 统一前端预检

新增 `client/src/services/workspaceSwitchGuard.ts`，并在 `WorkspaceSwitchService.switchWorkspace` 创建切换 token 和进入操作队列之前预检：

- 当前工作区无任务：放行。
- 同根切换/恢复：即使任务运行也放行。
- 其他工作区有任务：不误拦截当前切换。
- 当前工作区有任务：抛出 `AGENT_TASKS_RUNNING`，不产生任何切换副作用。

### 3. 主进程最终门禁

- `AgentSessionManager.listActiveSessionIdsForWorkspace()` 只返回当前工作区真实非终态会话流，不依赖可能过期的会话 `status`。
- `peekAgentSessionManager()` 只检查已存在的 Agent runtime，不会为了检查而创建 worker。
- `workspace:init` 在 `WorkspaceRegistry.switchWorkspace()` 前检查。
- `workspace:reset` 在清空注册表前检查。
- 主进程错误携带统一 `AGENT_TASKS_RUNNING` 和明确文案，renderer 统一转换，避免不同入口文案分叉。

### 4. 用户体验

- 阻止信息：`当前工作区还有 N 个 Agent 对话正在执行或排队，已阻止切换。请先停止任务并清空排队指令，或等待全部对话结束后再切换；当前工作区和已打开内容保持不变。`
- App/Header/弹窗入口保留当前工作区，回到输入步骤并显示该提示。
- FileTree 初始化入口把“运行中拦截”视为用户主动取消，不再回退到空工作区锁定页。
- 不新增二次确认弹窗；复用现有错误展示位置，减少重复交互。

## 测试设计

### WorkspaceSwitchService

覆盖：

1. 当前工作区有运行任务时，切换其他工作区被阻止，不调用 init/status。
2. 有运行任务时，重置工作区被阻止，不调用 reset。
3. 错误 code 为 `AGENT_TASKS_RUNNING`、任务数为 1、文案包含停止/清空排队/等待。
4. 任务结束后，同一操作放行。
5. 同根恢复即使运行中也放行。
6. 只有其他工作区有任务时，当前工作区切换不误报。
7. 主进程最终门禁错误在 renderer 中保持同一 code 和友好文案。

### AgentSessionWorkspace

新增真实 runtime 到注册表的联动测试：

1. 发起对话后，当前工作区能查到运行任务；其他工作区为空。
2. 收到 done 后，注册表自动清空。
3. 保留原有 A→B→A 后台 runtime 测试，确保外部强制切换根路径时既有状态隔离行为不被破坏。

### AgentSessionManager

新增主进程活动流测试：

1. 当前工作区只返回非终态会话。
2. 其他工作区会话不会混入。
3. 空闲会话不会误报。
4. 收到终态事件后，活动列表立即清空。
5. 不同工作区路径大小写/分隔符差异按同一根路径归一。

## 验证结果

| 验证项 | 结果 |
| --- | --- |
| WorkspaceSwitchService 专项 | 7/7 通过 |
| AgentSessionWorkspace 专项 | 23/23 通过 |
| AgentSessionManager 专项 | 26/26 通过 |
| Client 类型检查 | `tsc -b` 通过 |
| Server 类型检查 | `tsc --noEmit` 通过 |
| Electron main/preload 构建 | 通过 |
| Electron 生产打包 | `pnpm electron:pack` 成功 |
| 生产包探针 | **32/32 通过** |
| 生产包密钥检查 | `resources/.env` 不存在 |
| Git 检查 | `git diff --check` 无空白错误；未创建提交 |

### 已知非绿项

Client 全量 Vitest 两轮均为 **188/189**，唯一失败集中在既有 `FileEditor.test.tsx` 的“截断工作区仍可编辑，Worker hunks 驱动按钮与 Ctrl+Alt 快捷键导航”用例；该用例单独运行通过。本轮未修改 FileEditor、Monaco 或 diff worker 链路，判断为全量运行环境相关失败。已如实保留，不宣称 client 全量全绿。

## 生产产物

- 目录：`D:\web-ide-agent\electron\release\win-unpacked`
- 入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`
- 部署时复制整个 `win-unpacked` 目录。
- 生产密钥仍放在目标机 Electron `app.getPath('userData')` 下的 `.env`。

## 文件变更

### 新增

- `client/src/services/agentActivityRegistry.ts`
- `client/src/services/workspaceSwitchGuard.ts`
- `server/src/services/WorkspaceSwitchGuard.ts`

### 修改

- `client/src/components/AgentSessionWorkspace.tsx`：上报真实运行状态。
- `client/src/components/AgentSessionWorkspace.test.tsx`：注册表联动测试。
- `client/src/services/WorkspaceSwitchService.ts`：统一切换预检与主进程错误转换。
- `client/src/services/WorkspaceSwitchService.test.ts`：拦截边界测试。
- `client/src/components/FileTree.tsx`：运行中拦截保留当前工作区现场。
- `client/src/App.tsx`：统一拦截文案展示。
- `electron/src/main/agent/agent-runtime.ts`：只读获取已存在 manager。
- `electron/src/main/ipc/app-handlers.ts`：init/reset 最终门禁。
- `electron/src/main/preload.ts`：错误 code 返回类型。
- `server/src/session/AgentSessionManager.ts`：按工作区查询非终态活动会话。
- `server/src/session/AgentSessionManager.test.ts`：活动流过滤与终态清理测试。

### 保留的既有未提交变更

当前工作区仍包含此前“PDF 图片引用优化”和性能检视任务的未提交文件。本轮继续遵守不创建 Git 提交的约束。

## 残余风险

1. 本轮未做真实 Electron GUI E2E 冒烟；已用 renderer 专项、主进程专项和生产打包探针覆盖核心路径。
2. 进程崩溃后 renderer 注册表会随进程消失；重启后主进程恢复/活动流语义仍由后端门禁兜底。
3. 未来如新增绕过 `WorkspaceSwitchService` 的直接 IPC 切换入口，必须接入主进程最终门禁；目前未发现此类入口。
4. Client 全量存在上述与本次改动无关的 FileEditor 全量失败，后续建议单独排查测试隔离。
