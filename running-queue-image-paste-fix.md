# 运行中任务队列图片粘贴修复

## 任务要求

### 用户原始 QUERY
> 阅读图像，这是用户在执行一个Agent任务，还没有完成，但是用户非常想粘贴图片+任务指令，再发一个进入当前会话的任务队列，但是发现无法粘贴图片，深度分析代码，找到根因，进行优化，并设计测试案例进行验证，确保交付给用户无功能性能问题

### 明确调整
- 当前会话已有 Agent 任务正在运行。
- 用户需要在此期间粘贴图片并填写新指令，将“图片 + 指令”追加到当前会话任务队列，而非只能追加纯文本。

### 需求清单
- r1（must / content_quality）：定位运行中无法粘贴图片的实际代码根因，覆盖剪贴板事件、附件暂存、发送队列和后端接收链路。
- r2（must / content_quality）：支持运行中粘贴图片并与新指令一起进入当前会话队列，保持会话隔离。
- r3（must / content_quality）：避免破坏非运行态发送、历史召回、停止/清空和附件生命周期；不产生明显性能回归。
- r4（must / delivery）：增加可复现测试，执行受影响测试、必要回归、类型检查和生产构建。

## 环境理解
- 截图显示当前任务“十、数据与口径·运行中”，右侧存在工具执行和任务流水线；底部输入框可见且提示“视觉理解已开启，可直接粘贴图片”。
- 用户希望在当前会话中继续排队，不切换会话、不终止当前任务。
- 工程根：`D:\web-ide-agent`，当前实现已有图片暂存、视觉附件与指令队列能力，具体运行态限制待代码核实。

## 规划及进度

### 当前计划
- [x] 定位运行中图片粘贴、附件发送与队列构造链路。
- [x] 复现问题并确认根因。
- [x] 最小范围修复并补充测试。
- [x] 执行全量回归、类型检查和生产构建。

### 未解决项与下一步
任务已完成：修复、目标回归、全量前后端回归、类型检查、生产构建、打包和离线自检均通过。未发现阻断交付的问题。

## 关键证据及证据分析
- 根因：`server/src/session/AgentSessionManager.ts` 的 `stageImages()` 复用 `enqueue(sessionId)`，与一次完整 `chat` 共用同会话串行队列；`chat` 请求无超时，长任务期间暂存图片一直等待，前端 `isStagingImages` 保持 true，附件 chips 不出现，发送按钮也被禁用。
- 前端剪贴板、附件冻结、队列指令本身已支持 `imageAttachments`；`useAgentSSE.append()` 会冻结附件引用并在接续时发给 `startAgentChat`，展示层剥离附件只影响渲染，不影响发送。
- 修复：新增独立 `stagingQueues`，`stageImages()` 改走 `enqueueStaging()`，不再被长 chat 阻塞；`waitForSession()` 同时等待 chat 队列与 staging 队列，保证删除/淘汰会话不会与图片落盘竞争。
- UI：待执行队列每条指令显示 `含 N 张图片`，避免用户误以为图片丢失。
- 新增测试：服务端验证同一会话 chat 运行中 `stageImages()` 能立即完成；前端验证运行中粘贴图片、入队、显示图片数，并在前一条完成后以原 `attachmentId` 继续发送。
- 目标回归：`AgentSessionManager.test.ts` 25/25；`AgentChat.vision.test.tsx` 15/15。
- client/server typecheck 均通过。
- 全量前端 167/167 通过；全量服务端 1427 项通过、43 跳过、0 失败。
- `pnpm --dir electron run build && pnpm --dir electron run pack` 成功；产物离线自检 23/23 通过，覆盖 asar 入口、renderer、workers、配置与 `.env`、原生模块、docling 离线模型、DuckDB/PG/Office/ESB/PTY/浏览器运行时。

## 工具使用与问题反馈
- 首次运行服务端全文件时，既有空闲 worker 回收用例出现一次超时；单独复跑同用例通过，随后全文件 25/25 通过，判定为时序敏感波动而非本次改动回归。
- 前端新增运行中排队用例首次使用运行态下的旧按钮标题，导致定位不到按钮；已改为运行态标题“加入排队，前一条完成后自动执行”。
- 同名不同字节重复粘贴用例在两次异步暂存完成前断言，导致偶发只看到 1 个 chip；已改为显式 `waitFor` 两个 chip 和两次 stage 调用。

## 中间产物与文档
- 本文记录根因、修复和验证证据。
- 修改文件：`server/src/session/AgentSessionManager.ts`、`client/src/hooks/useAgentSSE.ts`、`client/src/components/AgentChat.tsx`。
- 测试文件：`server/src/session/AgentSessionManager.test.ts`、`client/src/components/AgentChat.vision.test.tsx`。
- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`；入口：`DeepSeek IDE Agent.exe`。
