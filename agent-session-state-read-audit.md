# 多会话下 Agent 状态目录读取审计

## 任务要求

### 用户原始 QUERY
> 多会话重构前，单会话架构时，Agent是可以直接读 .command目录下的命令行工具的输出结果的，
> 现在重构后，Agent是否还能够读取到会话.command目录下的命令行工具的输出结果
> 同理，单会话架构时，Agent是可以直接读 .evaluate目录下的评估Agent的输出结果的，
> 现在重构后，Agent是否还能够读取到会话.evaluate目录下的评估Agent的输出结果

### 明确调整
- 无。

### 需求清单
- r1（must / content_quality）：确认 `.command/output.txt` 在重构后仍能通过 Agent 的 `read_file` 逻辑路径读取，并限定在当前会话。
- r2（must / content_quality）：确认 `.evaluate/evl_result.md` 在重构后仍能通过 Agent 的逻辑路径读取，并限定在当前会话。
- r3（must / content_quality）：若读取映射缺失，按会话目录补齐；不得回落到共享工作区或其他会话。
- r4（must / delivery）：增加双会话隔离回归测试，运行类型检查与受影响测试。

## 环境理解
- 会话私有状态根：`resolveAgentStateRoot(workspaceRoot, kind)`；kind 包含 `command`、`evaluation`。
- `.command` 实际落盘：`<sessionDir>/command/.command/output.txt`。
- `.evaluate` 实际落盘：`<sessionDir>/evaluation/.evaluate/evl_result.md`。
- `FileTools.resolveAgentReadPath` 当前只映射 `.command`，`.evaluate` 未映射，存在直接读取回归风险。
- Agent 的 `workspaceRoot` 仍是共享工作区；会话隔离依赖环境变量 `AGENT_SESSION_DIR` 与逻辑路径映射。

## 规划及进度

### 当前计划
- [x] 复核 `.command` / `.evaluate` 的写入、读取、列举与搜索链路。
- [x] 增加双会话回归测试并复现 `.evaluate` 读取失败。
- [x] 补齐 `.evaluate` 读取映射，修正会话目录下的逻辑相对路径。
- [x] 运行类型检查、全量回归、完整构建与生产打包自检。

### 未解决项与下一步
`.command` 与 `.evaluate` 的直接读取、目录列举和内容搜索均已恢复，并按会话目录隔离。无剩余阻塞项。

## 关键证据及证据分析
- `EvaluationAgentService.saveEvaluationReport` 写入 `resolveAgentStateRoot(root, 'evaluation')`；`AgentChatComponent.clearSession` 从同一位置删除。
- `FileTools.resolveAgentReadPath` 原先只对 `.command` 前缀使用 `resolveAgentStateRoot(..., 'command')`。
- 既有 `AgentSessionState.test.ts` 原先覆盖 `.command` 读取和 `.evaluate` 写入隔离，但未覆盖 `.evaluate` 的 Agent 读取。
- 已补 `AGENT_STATE_READ_ALIASES`：`.command → command`、`.evaluate → evaluation`；`read_file`、`read_file_by_byte`、`getFileMd5`、`list_files`、`search_in_files` 均走统一映射。
- 新增 `resolveAgentReadRelativePath`，将物理路径还原为 `.command/...`、`.evaluate/...`，避免向 Agent 暴露 `../<session>/...`。
- 回归测试：`.command` 双会话读取、列举、搜索通过；`.evaluate` 双会话读取、列举、搜索通过，空会话读取返回 `FILE_NOT_FOUND`。
- `AgentSessionState.test.ts` 6/6、`FileTools.test.ts` 31/31，共 37/37 通过；typecheck 通过。
- 全量 Server 回归：148 个测试文件通过、5 个跳过；1422 项通过、43 项跳过、0 失败。
- Electron 完整构建成功；`pack` 复打包成功，`verify:package` 23/23 通过。

## 工具使用与问题反馈
- 无权限或环境阻塞；生产目录已重新打包，入口为 `electron/release/win-unpacked/DeepSeek IDE Agent.exe`。

## 中间产物与文档
- 修复：`server/src/tools/FileTools.ts`。
- 回归测试：`server/src/session/AgentSessionState.test.ts`。
- 生产包：`electron/release/win-unpacked`。
