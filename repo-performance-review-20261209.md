# 全仓库性能检视与优化

## 任务要求

### 用户原始 QUERY

> 已知测试超时（未改动源码）：client Vitest 跑 32 个文件中 31 个全通过（181 项通过），仅 AgentChat.vision.test.tsx 中的 h4 用例无论串行全量或单文件运行均在 5000ms 默认超时边界超时失败；未擅自改动测试或业务源码，如需修复可后续单独排查。
>
> 全面代码检视，进行性能优化，并设计测试案例验证

### 明确调整

无。

### 需求清单

- r1（must）：完成全仓库代码检视，覆盖 client、server、electron 关键链路，识别隐藏 bug 与性能退化点。
- r2（must）：实施有明确证据、可局部回归的性能优化，并保持既有行为。
- r3（must）：设计并落地测试案例验证修复；修复已知 AgentChat.vision.test.tsx 的 h4 超时。
- r4（must）：运行专项测试、完整 client/server 测试、类型检查及必要的 Electron 构建验证，如实报告残余风险。
- r5（must）：不创建 Git 提交，保留用户未提交改动。

## 环境理解

- 工程根目录：`D:\web-ide-agent`；Electron + React + TypeScript + pnpm workspace。
- 本轮开始时工作区干净；随后已有 3 个未提交修改：`client/src/components/AgentChat.vision.test.tsx`、`client/src/services/chatHistorySnapshot.ts`、`server/src/services/AgentService.ts`。
- h4 根因已确认：测试在图片 staging 未完成时点击“加入排队”，按钮 disabled，队列未创建，`findByTestId(..., {timeout:5000})` 超时；不是稳定业务渲染性能问题。
- 并行 Client 测试存在资源竞争，完整验证优先使用串行模式。

## 规划及进度

### 当前计划

- [x] 只读审查 client/server/electron 热点并定位 h4 根因。
- [x] 修复 h4 测试等待点。
- [x] 为聊天历史指纹增加 WeakMap 缓存。
- [x] 将 AgentService 历史裁剪改为尾部线性计算。
- [x] 修复 AgentChat 图片 staging 关闭/卸载竞态并补测试。
- [x] 为 FileTree `refresh-many` 无父子关系场景增加单遍遍历并补测试。
- [x] 将 ToolLogger 改为按 workspace 串行异步写入，shutdown 前 flush，并补测试。
- [x] 补聊天指纹缓存与历史裁剪序列化次数测试。
- [x] 运行专项测试、完整测试、类型检查和 Electron 构建，整理报告并导出。

### 未解决项与下一步

- 本轮验证与交付已完成；报告已导出为 `repo-performance-review-report-20261209.md`。
- 残余风险：context:update 未做合并、活跃消息仍有全量克隆、诊断记录无统一上限；进程强杀可能丢失未 flush 日志；本轮未做真实 GUI 交互冒烟。

## 关键证据及证据分析

- h4：`AgentChat.vision.test.tsx:398` 在 `isStagingImages` 未结束时点击 disabled 按钮；20s 超时下用例约 1.81s 通过，排除稳定渲染瓶颈。
- `useAgentSSE.ts:559-585`：每次 flush 对已完成历史消息重复稳定序列化；`chatHistorySnapshot` 已加 WeakMap 指纹缓存。
- `AgentService.ts`：历史裁剪原先反复 `JSON.stringify` 切片；已改为从尾部逐条累计字符长度。
- `ToolLogger.ts`：日志写入使用同步 fs API，位于 Agent 工具热路径；已改为按 workspace 串行异步写入并提供 flush。
- `FileTreeCore.ts`：`refresh-many` 对多个无父子关系目录逐次全树扫描；已增加单遍合并快路径，父子目录仍走顺序语义。
- 专项回归：client 22/22、server 20/20；client 全量 32 文件/185 项通过。
- server 全量首轮：157 文件通过、1 失败、5 跳过；1495 项通过、1 失败、43 跳过；唯一失败已修复并复查通过。
- 类型检查：client `tsc -b`、server `tsc --noEmit` 均通过。
- server 全量复跑：158 文件通过、5 跳过；1496 项通过、43 跳过、0 失败，356.77s。
- `pnpm electron:pack` 成功，生产探针 25/25；`resources/.env` 不存在。
- `git diff --check` 通过；未创建 Git 提交。

## 工具使用与问题反馈

- `task_context` 与 `todowrite` 曾因缺少必填参数反复失败；本次已修正。
- 未创建 Git 提交。

## 中间产物与文档

- 工作文档：`D:\web-ide-agent\repo-performance-review-20261209.md`
- 代码与测试修改共 14 个文件，详见最终报告的文件变更清单。
- 最终报告：`D:\web-ide-agent\repo-performance-review-report-20261209.md`（已导出）
- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`
