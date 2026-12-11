# 第四轮全仓检视与修复（2026-12-11 16:05）

## 任务要求

### 用户原始 QUERY

> 再次对代码仓库进行全量检视，修复隐藏bug，包括功能性能问题

### 明确调整

无。

### 需求清单

- r1（must）：对 `D:\web-ide-agent` 全仓（server / electron 主进程与打包脚本 / client）再做全量检视。
- r2（must）：修复确认的隐藏功能 bug 与性能问题，每条须有 file:line 依据。
- r3（must）：补受影响范围测试并跑通；不得改断言、不放宽用例掩盖问题。
- r4（must）：重点复核上一轮（第三轮）12 项残余风险中可修项，以及上一轮改动本身是否引入新缺陷。
- r5（must）：跑全量回归 + 打包探针；如实记录未修项与残余风险，不宣称零缺陷；不创建 Git 提交。

## 环境理解

- 工程根 `D:\web-ide-agent`，pnpm workspace（client / server / electron），Windows + git-bash，Electron 36.9.5。
- 上一轮（15:05–16:00）已修 13 组缺陷，基线：server 174 文件 / 1660 通过 / 47 跳过；client 37 文件 / 221 通过；探针 34/34；CDP 冒烟通过；生产包 `electron\release\win-unpacked` 已重建。
- 上一轮遗留 12 项残余风险，其中较高 3 项：① 窗口重建后 5 处 IPC handler 闭包捕获旧 mainWindow；② previewRenderer 无 abortSignal 贯通；③ CSP `frame-src chrome-extension:` 与 `connect-src blob:` 未在生产包实机验证。
- 中等 6 项：blenderEnvironment 对 BLENDER_PYTHON 布局的假设、McpService isReusableSession 全断重连、探针 worker 只查存在性、打包仅 Windows 却声明 dmg/AppImage、completion:cancel 空转、rehype-raw 未配 sanitize。
- 较低 3 项：AgentContext 主 Provider 未 memo、GitDiffViewer 大提交全量渲染与 openFilesRef 单向同步、Mermaid 新标签页失效。
- 上一轮改动清单（本轮需重点复核其正确性）：glbBuilder node 去变换 / invScale / emissive 截断、sceneToScene3d 材质落位、McpService 局部句柄与重连 close、useAgentSSE append 返回 true、BlenderTools 原子写、client CSP 补齐、Mermaid DOMParser 白名单、FileTree 连续 3 次失败阈值、AgentContext todo/problem memo、主进程 deferLoad、FileTreeWorkerClient 复位与兜底、spawner shutdown 等待、builder.yml 排除 dist/three、dev.mjs external 对齐。

## 规划及进度

### 当前计划

- [x] T1 确认起点：上轮残余风险 + 上轮改动的复核范围。
- [x] T2 三域只读审查（server / electron / client），返回 file:line 缺陷清单。
- [x] T3 复核并修复确认缺陷（优先上轮 3 项「较高」），补受影响测试。完成 15 项。
- [x] T4 全量回归 + 打包探针 + 生产包实测（CSP 与首屏）。
- [x] T5 交付报告（修复清单 + 证据 + 残余风险）。

### 未解决项与下一步

- 本轮未修的 15 项已写入报告第 6 节；优先级：glb 轴系/负缩放 → completion 取消与 Git 补丁截断 → FileTree 计数 → 主进程 getter。

## 关键证据及证据分析

### T2 三域只读审查（16:10–16:20）
- server 域 10 条（P1×4：raster 旋转单位错、McpService disconnectAll 竞态、previewRenderer 无 signal、completion:cancel 空转）；
- electron 域 10 条（P1×3：窗口引用未 getter 化、DiagnosticsWorkerClient 超时不复位、GitDiffWorkerClient 旧代际误杀）；
- client 域 10 条（P0×1：Mermaid 白名单漏 `<style>`；P1×5：loose 渲染期执行、FileTree 计数、Git 补丁截断、App 订阅 problems、rehype-raw 无 sanitize）。
- 复核结论：上轮 `sceneToScene3d` 材质、`glbBuilder` node 去变换、McpService 单次连接路径、`FileTreeWorkerClient` 复位、`spawner.shutdown` 轮询均正确；但 `glbBuilder` 负缩放/Y-up 与 `sceneToScene3d` 旋转单位、Mermaid 白名单、FileTree 计数是上轮/本轮新增代码里的真缺陷。

### T3 本轮已修 15 项
1. `sceneToScene3d.ts`：rotation 弧度当度 → 姿态缩小 57.3 倍；改度数落规格（+ 新断言）。
2. `sceneToScene3d.ts`：负/零缩放原样写入导致 scene3d 校验报错整场景失败 → abs + 0→1 + warning。
3. `McpService.ts` disconnectAll：await 后无条件 `delete(key)` 会搛掉并发 connectAll 的新 states → 改按身份删除（先摘再关）。
4. `Mermaid.tsx`：白名单漏 `<style>` → 所有流程图退化成黑底黑图（上轮回归，P0）；补 `style/title/desc/switch`，`<style>` 内容只裁 `@import`/`expression()`/远程 url。
5. `Mermaid.tsx`：loose 下 HTML 在渲染期就进真实 DOM → 渲染前先剥危险标签与内联事件、去 `javascript:`。
6. `Mermaid.tsx`：每次重渲染都 DOMParser+XMLSerializer，且新标签页用未清洗 svg → 按串缓存 + 新标签页统一走缓存清洗。
7. `AgentContext.tsx`：`addProblems`/`replaceFileProblems` 内容未变也换数组身份 → 未变时返回 `prev`。
8. `client/index.html`：CSP 补 `base-uri 'none'; form-action 'none'`。
9. `DiagnosticsWorkerClient.ts`：超时杀进程不复位，`taskkill` 失败后诊断面板永久空转 → 先复位再杀 + 1s 兜底 kill。
10. `GitDiffWorkerClient.ts`：旧代际 worker exit 无条件 `rejectAll`，跨代误杀在飞请求 → 仅当前代际才 rejectAll；killChild 补 1s 兜底。
11. `utility-process-spawner.ts`：shutdown 的 2s 窗口内新 spawn 的 handle 会被 `clear()` 丢掉 → 加 `shuttingDown` 守卫，到点未退再补一刀并记日志。

### 回归
- client `tsc -b` 0；全量 **37 文件 / 223 通过**（基线 221，+2 为新增 `<style>` 保留与 `expression()` 用例）。
- server `tsc --noEmit` 0；electron `tsc --noEmit` 0；blender 专项 20 项通过（含新的 rotation 度数与材质断言）。

## 工具使用与问题反馈

（暂无。）

## 中间产物与文档

- 本轮交付报告：`repo-review-round4-report-20261211.md`（15 项修复 + 15 项残余风险 + 优先级建议）。
- 生产包已重建：`electron\release\win-unpacked`（探针 34/34）。
- 上轮报告：`repo-review-round3-report-20261211.md`（修复清单 + 12 项残余风险，本轮起点）。
- 上轮工作文档：`repo-review-round3-20261211.md`。