# 第三轮全仓检视与修复（2026-12-11 15:05）

## 任务要求

### 用户原始 QUERY

> 再次对代码仓库进行全量检视，修复隐藏bug，包括功能性能问题

### 明确调整

无。

### 需求清单

- r1（must）：对 `D:\web-ide-agent` 全仓（server / electron 主进程与打包脚本 / client）做全面检视。
- r2（must）：修复确认的隐藏功能 bug 与性能问题；每条修复须有代码依据（file:line）。
- r3（must）：为修复补受影响范围测试并跑通；不得改断言、不放宽用例来掩盖问题。
- r4（must）：覆盖上一轮之后新引入的代码：Blender 阶段 0/1 三个新模块与工具改动、Electron 36 升级。
- r5（must）：处理上一轮遗留的未取证项（MCP 子进程泄漏、`append()` 恒假致恢复误判）与本轮新发现。
- r6（must）：如实记录未修复项与残余风险，不宣称零缺陷；不创建 Git 提交。

## 环境理解

- 工程根 `D:\web-ide-agent`，pnpm workspace（client / server / electron），Windows + git-bash。
- 当前状态：Electron **36.9.5**（本轮前刚升级，34/34 探针通过）；Blender 阶段 0/1 已实施（新增 `blenderEnvironment.ts` / `glbBuilder.ts` / `sceneToScene3d.ts`，`BlenderTools` 改造）。
- 上一轮（同一天早些时候）已修复 15 处（CSP、dev.mjs 漏编 5 worker、Logger 流错误与信号接管、GitService 无超时、SystemTools 无缓存、previewRenderer 无 deadline、OfficeCli 取消码、FileTree 误清工作区、App.openFile 竞态、Mermaid SVG 清洗、asar 双份 worker、pack 陈旧产物、打包输入预检、探针补 blenderWorker）。
- 上轮未取证：MCP 子进程泄漏、`append()` 恒 false 致恢复误判。上轮残余风险：`MarkdownPreview` 的 `rehype-raw` 未配 sanitize。
- 既有验证基线：server 174 文件 / 1659 通过 / 47 跳过；client 36 文件 / 215 通过；探针 34/34；GUI 冒烟通过。

## 规划及进度

### 当前计划

- [ ] T1 汇总上轮未修复/未取证项，确认本轮起点。
- [ ] T2 分域只读审查（server / electron 主进程+打包 / client），返回 file:line 缺陷清单。
- [ ] T3 主任务逐条复核，区分真缺陷/误报，必要时实机验证。
- [ ] T4 修复确认缺陷并补受影响范围测试。
- [ ] T5 全量回归（server / client）+ 受影响打包探针复验。
- [ ] T6 交付检视与修复报告（含残余风险）。

### 未解决项与下一步

- 待 T1 完成：上轮两条未取证项的具体代码位置与本轮是否仍存在。

## 关键证据及证据分析

### T2 三域只读审查（2026-12-11 15:1x）
- server 域 11 条（1×P1 glb 双重变换、1×P1 材质未落位、1×P1 MCP connect 后 listTools 失败泄漏、1×P1 append 恒假、其余 P2）；electron 域 11 条（1×P1 首屏 IPC 竞态、1×P1 窗口重建丢事件、1×P1 worker 超时杀进程无兜底，其余 P2）；client 域 9 条（1×P1 Mermaid 正则可绕过、1×P1 CSP 缺 blob:、1×P1 FileTree 工作区被删无终点，其余 P2）。
- 上轮遗留两项已取证：MCP 泄漏**存在**（McpService.ts:321 / :513），append 恒假**存在**（useAgentSSE.ts:1626）。

### T3 已修 13 处（均带 file:line 依据）
1. glbBuilder.ts:401 顶点已烘焙又挂 node 变换 → 位置翻倍/旋转叠加/缩放平方；去 node 变换。
2. glbBuilder.ts:340 0 缩放轴致法线 Infinity→NaN；改 invScale 保护。glbBuilder.ts:378 emissiveFactor 超 [0,1]；截断到 1。
3. sceneToScene3d.ts:182 材质写对象顶层（scene-runtime 只读 object.material）→ 光栅预览全灰；改 material 落位。
4. McpService.ts:321 connect 成功但 listTools 失败时 state 未赋值 → 子进程泄漏；改局部句柄清理。
5. McpService.ts:513 重连覆盖旧 state 不 close → 每次泄漏一个子进程；覆盖前 close。
6. useAgentSSE.ts:1626 成功路径 return false → 恢复被误判失败；改 return true。
7. BlenderTools.ts:370/449 非原子写（并发截断、失败留半文件）→ 临时文件 + rename；:235 静态 info 补「未实测」文案。
8. client/index.html:11 CSP 缺 blob:（生产 file:// 源下 3D 预览 fetch 被拦）、缺 chrome-extension:（PDF 预览）、img-src 缺 http:、无 media-src → 一次补齐。
9. Mermaid.tsx:64 正则清洗挡不住 `<svg/onload=`、实体编码、制表符 javascript: → DOMParser 白名单 + 正则回退；新增 Mermaid.sanitize.test.ts 6 例。
10. FileTree.tsx:503 上轮「失败不清空」导致工作区被删后 UI 永远停在旧树 → 连续 3 次失败才回退锁定态。
11. AgentContext.tsx:427 Todo/Problem Provider value 未 memo → 消费方全量重渲染；改 useMemo。
12. electron/src/main/index.ts 首屏 IPC 竞态（先 load 后 registerIpcHandlers）→ 延后加载；打包态缺 renderer 改 dialog + exit(1)。
13. FileTreeWorkerClient.ts:184 超时杀进程不复位 + taskkill 失败无兜底 → 复位 child/ready + 1s 兜底 kill；utility-process-spawner.ts:64 shutdown 不 await → 轮询等 exit（2s 上限）；electron-builder.yml 排除 dist/three（去掉 asar 双份）；dev.mjs external 与 build:main 对齐（@duckdb/*）。

### 回归（T4）
- server `tsc --noEmit` 0；全量 **174 文件 / 1660 通过 / 47 跳过**（基线 1659，+1 为新增材质断言）。
- client `tsc -b` 0；全量 **37 文件 / 221 通过**（基线 215，+6 为 Mermaid sanitize 用例）。
- electron `tsc --noEmit` 0。
- `pnpm run pack`：build 全链路 + `electron-builder --dir` + verify **34/34 全绿**（PDF 质检 2135ms/8 headings/5 table rows、ConPTY、Chrome+WebGL、duckdb SELECT 42、ripgrep 真检索、`.env-absent`）。
- CDP 冒烟（`release/win-unpacked` 真实启动）：`readyState=complete`、title 正确、`#root` 有内容、正文为首屏锁定态文案 → 延后加载改动未引入白屏/首屏 IPC 失败。

## 工具使用与问题反馈

1. 冒烟脚本用 heredoc + 反斜杠路径时被 shell 吞反斜杠导致 ENOENT；改用 python 写脚本 + 正斜杠路径解决。
2. patch 脚本误用空字符串 anchor 导致整批失败；另有一处替换漏了闭合 `}`（TS1005），补上后 tsc 通过。
3. `Mermaid.tsx` 整函数替换在 python heredoc 下因转义失真失败，改用 r-string + 行区间替换成功。

## 中间产物与文档

- 交付报告：`D:\web-ide-agent\repo-review-round3-report-20261211.md`（修复清单 + 验证结果 + 12 项残余风险）。
- 新增测试：`server/src/blender/glbBuilder.test.ts`（改断言）、`server/src/blender/sceneToScene3d.test.ts`（新增材质用例）、`client/src/components/Mermaid.sanitize.test.ts`（6 例）。
- 生产包已重建：`D:\web-ide-agent\electron\release\win-unpacked`。