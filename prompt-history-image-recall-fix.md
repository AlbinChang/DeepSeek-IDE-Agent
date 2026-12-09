# 清空会话后召回历史指令丢失图片修复

## 任务要求

### 用户原始 QUERY
> 现在用户遇到这样一个场景问题，第一次粘贴图片，发送指令，经过base64预处理后，正常跟Agent对话执行任务，
> 用户终止对话，重新打开会话，清空会话，利用 方向键上 召唤出上次 指令，但这个时候，发送给Agent对话时，Agent找不到 上次指令的图片了？

### 明确调整
- 无。

### 需求清单
- r1（must / content_quality）：定位方向键上召回指令时，文本、图片附件和会话清理之间的数据链路，确认为什么图片丢失。
- r2（must / content_quality）：恢复召回后发送可用图片，不得把 base64 直接持久化到指令历史。
- r3（must / content_quality）：兼容清空会话、重开应用、多会话切换后的历史召回，避免引用已删除的临时附件。
- r4（must / delivery）：增加可复现回归测试，运行前端测试、类型检查和生产构建。

## 环境理解
- 图片发送前会经过 base64 预处理并转为附件。
- 用户操作链：粘贴图片 → 发送 → 终止 → 重开 → 清空会话 → 方向键上召回 → 再次发送。
- 待确认：指令历史是否仅保存文本；清空会话是否删除附件文件或附件记录。

## 规划及进度

### 当前计划
- [x] 定位前端指令历史、向上召回和附件发送链路。
- [x] 复现清空会话后图片附件丢失并确认根因。
- [x] 历史记录保存附件引用，清空聊天保留可复用暂存图片，并增加测试。
- [x] 运行前端回归、类型检查和生产构建。

### 未解决项与下一步
本任务已完成：代码修复、前后端全量回归、类型检查、生产构建与打包自检均通过。修复前已保存的旧指令历史只有文本、没有附件引用，无法找回当时图片，需重新粘贴一次。

## 关键证据及证据分析
- `AgentChat.tsx` 的 `instructHistory` 为 `string[]`；ArrowUp 只 `setInput`，不会恢复 `visionAttachments`。
- 发送成功后 `clearVisionAttachments` 清空 chips，因此召回后 `toAttachmentRefs` 返回空数组，Agent 收不到图片。
- `SessionStore.clearSessionData` 当前删除整个 `images` 目录；即使只恢复 attachmentId，也会触发“找不到已暂存的图片附件”。
- `AgentVisionService.resolveStagedImages` 按 attachmentId 从 `sessionDir/images/inbox` 定位文件；保留 inbox 即可支持清空后的再次发送。
- 会话 delete/evict 删除整个 sessionDir，本地 instruct history 也随之删除，生命周期可以保持一致。
- `AgentChat.vision.test.tsx` 14/14：覆盖发送带图指令、清空、重新挂载、ArrowUp 召回、再次发送仍携带原 attachmentId。
- `AgentSessionManager.test.ts` 24/24：清空后 `resolveStagedImages` 仍可解析原附件，删除会话后 inbox 被清理。
- client/server typecheck 均通过。
- 全量前端 166/166 通过；全量服务端 1426 项通过、43 跳过、0 失败。
- `pnpm --dir electron run build && pnpm --dir electron run pack` 成功，打包自检 23/23 通过。

## 工具使用与问题反馈
- 指令历史只保存附件 ID、名称、大小等元数据，不持久化 base64 或 Blob URL，避免体积、隐私和生命周期问题。
- 清空会话保留 `images/inbox` 暂存附件，仅清理 `images/converted` 及消息、事件、todo、日志等会话数据；删除或淘汰会话仍整体删除 sessionDir。
- 历史召回恢复附件 chips，再次发送沿用原 attachmentId；失效附件给出可见提示，不静默丢弃。

## 中间产物与文档
- 本文记录根因、修复和验证证据。
- 修改文件：`client/src/services/visionAttachments.ts`、`client/src/components/AgentChat.tsx`、`server/src/session/SessionStore.ts`。
- 测试文件：`client/src/components/AgentChat.vision.test.tsx`、`client/src/services/visionAttachments.test.ts`、`server/src/session/AgentSessionManager.test.ts`。
- 生产包：`D:\web-ide-agent\electron\release\win-unpacked\千帆桌面端.exe`（需整体使用 `win-unpacked` 目录）。
