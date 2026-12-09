# 全部 Agent 工具 Worker 会话绑定审计

## 任务要求

### 用户原始 QUERY
> 再全面检查一下，所有工具的worker进程都应该是跟会话sessionid一一绑定，防止不同会话之间相互干扰

### 明确调整
- 本次为全量复审，不只检查最近新增的 document/office worker；必须覆盖既有工具进程、连接池和独立 workflow 调用路径。

### 需求清单
- r1（must / content_quality）：建立全部 Agent 工具及基础设施 Worker 清单，核对进程创建入口、调用链和 sessionId/sessionDir 传递，不能只凭既有架构描述判定安全。
- r2（must / content_quality）：每个 Agent 工具 Worker 进程启动时绑定唯一非空 sessionId，握手和每次请求校验；同会话同工具可复用，不同会话不得共享同一工具 Worker 进程。
- r3（must / content_quality）：禁止以 userId/workspaceRoot 作为进程隔离边界，禁止生产工具请求隐式归入 standalone 或全局池；进程内缓存、任务状态、临时文件和默认输出按会话隔离，仅共享已授权工作区。
- r4（must / delivery）：SessionToolRuntime、会话淘汰和 Workflow 退出必须精确清理本会话 Worker；清理 A 不影响 B，不遗留孤儿进程。
- r5（must / content_quality）：不同会话可并行执行；同会话既有串行/复用语义不变，避免为了隔离引入无界进程增长、频繁重启或 CPU 轮询。
- r6（must / delivery）：为每个工具 Worker 建立进程级 PID/session 验证，覆盖双会话并发、请求错配拒绝、输出/缓存隔离、A 清理 B 继续及异常回收；运行受影响回归、完整构建和打包验证。
- r7（must / content_quality）：区分 Agent 工具 Worker 与 IDE 基础设施 Worker；若基础设施确实全局共享，必须证明不承载会话任务/状态，否则也纳入会话绑定改造。

## 环境理解
- 工程：`D:\web-ide-agent`，Windows / Git Bash；当前为一会话一 Agent utilityProcess，另有 Workflow 子进程。
- 已确认并测试 document/office 的会话级 Worker；Playwright、Workflow、Desktop、通用 MCP、Image、DuckDB、PostgreSQL、ESB TCP、PowerShell 等有既有隔离实现或清理入口，但不能据此推定全部满足进程级一一绑定。
- 既有 `SessionToolRuntime` 注释显示 DuckDB/PG/ESB TCP 可能是一进程多会话，Image 可能无会话 scope，这些是重点扫描对象而非既定缺陷。
- 生产包已有 21 项 Worker/原生模块探针，可复用但需补会话矩阵，不能用文件存在或单进程握手替代隔离验证。

## 规划及进度

### 当前计划
- [x] 全量盘点工具 Worker、进程池、session 上下文、缓存/输出与清理，形成隔离矩阵。
- [x] 规划不符合项的最小改造和跨 Agent/Workflow 一致性方案。
- [x] 实施会话绑定、握手、隔离与清理修复，并补进程级测试。
- [x] 运行多会话矩阵、异常回收、回归、构建与打包验收，迭代至交付。

### 未解决项与下一步
无阻断项。实现已覆盖：Workflow call:tool/run.shell 同会话路由；Image/DuckDB/PG/ESB/MCP/Desktop/PowerShell/Playwright/SyntaxCheck 的启动绑定、握手/请求校验与精确清理；Document/Office 控制帧校验。Terminal/Diagnostics 登记为不承载 Agent 工具的 IDE 基础设施。

剩余验证边界：Playwright 真实双会话进程证据来自 child_process 路径，未运行 Electron utilityProcess 的真实浏览器全流程；真实浏览器 re-start→重连→调用未单独复验。

## 关键证据及证据分析
主集成已完成：AgentService、ToolManager、SessionToolRuntime、WorkflowStepExecutor/WorkflowRunner 统一传递非空 sessionId/sessionDir；Workflow 工具步骤与 shell 步骤按会话身份执行；视觉 Image worker、MCP/Desktop/Playwright/PowerShell、DuckDB/PG/ESB 保活与清理均绑定会话 scope。类型检查通过；受影响 6 个测试文件 44/44 通过。

审计修复已完成：Playwright Electron Worker ready 上报 sessionId，connect/call/cancel/restart/dispose 校验 scope；Desktop ready 不再被 spawner 盖章；Document/Office cancel/ping/shutdown 校验 scope；Workflow run.cancel/run.tool.cancel 校验 session；PowerShell 宿主命令帧校验 sessionId/sessionDir。

最终验收：完整服务端回归 147 个测试文件通过、1413 项通过、0 失败、43 项跳过；真实 Workflow→Agent→工具双会话并发、A 退出后 B 继续通过；真实 Image A 清理后 B 保持原 PID 继续转换通过；真实 Workflow/Playwright/Desktop/Document/Office/DuckDB/PG/ESB/PowerShell/SyntaxCheck 双会话用例通过；完整生产构建通过；win-unpacked 打包自检 21/21 通过。

既有证据：document/office 双会话 PID、输出隔离、清理和打包握手已通过；会话连续指令 FIFO 已完成。上述证据不覆盖其他工具，需逐项补查。
审计确认缺陷：DuckDB 键为 workspaceRoot；PG 键为 workspaceRoot+connectionId；ESB 键为 workspaceRoot；MCP/Desktop 键为 userId+workspaceRoot；Image 无 scope；PowerShell 缺 env 时退化 user/default；Playwright 有 scope 键但 ready/call 不校验 session；SyntaxCheck worker_thread 无 session。Agent 与 Workflow 各有 AgentService/静态单例，同 session 也会各建工具 Worker。SessionToolRuntime 是父进程全清器而非共享注册表。Terminal/Diagnostics 走 IDE IPC，不承载 Agent ToolManager 调用，可作为基础设施例外。一次性 PowerShell/CMD 每次独立进程，不属于长驻共享池。

## 工具使用与问题反馈
暂无。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\all-tool-worker-session-audit.md`。
