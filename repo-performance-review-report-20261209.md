# 全仓库代码检视与性能优化报告

日期：2026-12-09

## 结论

本轮全仓检视、性能优化、回归测试与生产打包已完成，当前版本可作为生产候选交付：客户端 185 项、服务端 1496 项测试通过，client/server 类型检查通过，Electron 生产打包及 25/25 探针通过，生产包未携带 `resources/.env`。

已知 `AgentChat.vision.test.tsx` 的 h4 超时已修复，并在默认 5000ms 超时下通过。以上为当前验证范围内的结论，不宣称“零隐藏 bug”或“零性能风险”。

## 本轮修复与优化

| 范围 | 问题 | 处理 |
| --- | --- | --- |
| Client 测试 | h4 在图片 staging 未完成时点击 disabled 的“加入排队”，最终等待队列超时 | 等待附件 chips 出现且按钮 enabled 后再点击；队列查找恢复 1500ms 超时 |
| Client 视觉附件 | 关闭视觉、清空或卸载后，迟到的 staging 结果可能回填 chips、泄漏预览 URL 或干扰新任务 loading | 引入 staging epoch；旧代际结果直接丢弃并释放预览，旧任务不再修改新代际计数 |
| Client 聊天持久化 | 每次 flush 对未变化的已完成历史消息重复稳定序列化与 FNV 遍历 | 使用 WeakMap 按不可变消息对象缓存指纹；新增缓存命中与对象替换测试 |
| Server 会话历史 | 历史裁剪反复 `JSON.stringify` 不同尾部切片，存在近似 O(n²) 序列化开销 | 从尾部逐条计算序列化长度，每个候选最多序列化一次，保持原有保留尾部语义 |
| Server 文件树 | `refresh-many` 对多个无父子关系目录逐次全树扫描 | 独立目录合并为单遍遍历；根目录或父子目录仍走原顺序算法，避免改变合并语义 |
| Server 工具日志 | 工具热路径使用同步 mkdir/stat/rename/append/readdir/unlink | 改为按 workspace 串行异步写入，提供 `flush()`；Agent worker shutdown 前等待日志落盘 |
| Server 测试生命周期 | 异步日志与临时目录删除存在竞态 | 相关测试在删除工作区前显式 `ToolLogger.flush(root)`，消除 ENOTEMPTY/ENOENT |

## 验证结果

| 验证项 | 结果 |
| --- | --- |
| Client 专项：Vision + ChatPersistence | 2 文件，22/22 通过；h4 使用默认 5000ms 超时 |
| Server 专项：FileTree + ToolLogger + AgentService persistence | 3 文件，20/20 通过 |
| 异步日志清理竞态复查 | 3 文件，22/22 通过 |
| Client 全量 Vitest（串行） | 32 文件，185/185 通过，52.60s |
| Server 全量 Vitest（串行） | 158 文件通过、5 跳过；1496 项通过、43 跳过、0 失败，356.77s |
| Client 类型检查 | `tsc -b` 通过 |
| Server 类型检查 | `tsc --noEmit` 通过 |
| Electron 生产构建与打包 | `pnpm electron:pack` 成功 |
| 生产包探针 | 25/25 通过，包含 worker、native、sharp、docling、DuckDB、PDF 离线转换、浏览器等 |
| 生产密钥隔离 | `electron/release/win-unpacked/resources/.env` 不存在 |
| Git 变更检查 | `git diff --check` 通过；未创建提交 |

## 性能验证口径

- FileTree：20,000 个节点、25 个独立目录更新的用例通过，CPU 上限断言为 2,000ms；父子目录顺序语义另有回归用例。
- ToolLogger：连续 200 条日志按 FIFO 落盘，测试确认未调用同步 `appendFileSync/mkdirSync/statSync/renameSync/readdirSync/unlinkSync`。
- AgentService：10 条历史消息裁剪时，`JSON.stringify` 调用次数不超过 10 次。
- 聊天指纹：同一不可变消息对象第二次选择落库时不再读取 `parts`；替换为新对象后指纹会重新计算。

这些是针对本轮热点的回归与复杂度验证，不等同于真实生产数据的端到端 SLA。

## 生产产物

- 目录：`D:\web-ide-agent\electron\release\win-unpacked`
- 入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`
- 部署时必须复制整个 `win-unpacked` 目录，不能只复制 exe。
- 生产密钥仍应配置在目标机 Electron `app.getPath('userData')` 下的 `.env`，不要放入安装包。

## 保留的残余风险

1. `context:update` 尚无单飞合并，空会话可能触发不必要的 Agent worker fork；本轮未改。
2. `useAgentSSE` 活跃消息仍存在 parts/content 全量克隆，诊断记录也缺少统一上限；本轮未改。
3. ToolLogger 已在正常 shutdown 前 flush；进程崩溃或被强杀时，尚未落盘的队列日志仍可能丢失。
4. 聊天指纹 WeakMap 缓存依赖消息不可变更新约定；若未来原地修改消息对象，需要同步调整缓存策略。
5. 本轮未做真实 GUI 交互冒烟；生产试运行前仍建议选择 2–3 条核心业务链路做目标机验收。

## 文件变更清单

### 修改

- `client/src/components/AgentChat.tsx`：staging 代际与迟到结果清理。
- `client/src/components/AgentChat.vision.test.tsx`：h4 等待点及关闭/卸载竞态测试。
- `client/src/services/ChatPersistence.test.ts`：指纹缓存回归测试。
- `client/src/services/chatHistorySnapshot.ts`：WeakMap 指纹缓存。
- `electron/src/workers/agentWorker.ts`：shutdown 前 flush 工具日志。
- `server/src/filetree/FileTreeCore.ts`：独立目录单遍刷新。
- `server/src/filetree/FileTreeCore.test.ts`：独立/父子目录及 20k 节点性能测试。
- `server/src/services/AgentService.ts`：历史裁剪线性序列化。
- `server/src/services/AgentService.persistence.test.ts`：裁剪序列化次数测试。
- `server/src/services/AgentService.office-runtime-context.test.ts`：清理前 flush。
- `server/src/services/AgentService.vision-runtime-context.test.ts`：清理前 flush。
- `server/src/utils/ToolLogger.ts`：按 workspace 串行异步日志。
- `server/src/utils/ToolLogger.test.ts`：异步 FIFO、无同步 I/O 与滚动测试。
- `server/src/workflow/WorkflowStepExecutor.test.ts`：清理前 flush。

### 新建

- `repo-performance-review-20261209.md`：任务工作文档。
- `repo-performance-review-report-20261209.md`：本报告。

未创建 Git 提交。
