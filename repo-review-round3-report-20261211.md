# 第三轮全仓检视与修复报告

- 仓库：`D:\web-ide-agent`（pnpm workspace：client / server / electron）
- 时间：2026-12-11 15:05 起
- 环境：Windows + git-bash，Electron 36.9.5，Node 22.x
- 结论：**条件通过**。修掉 13 组确认缺陷（含 4 处会在生产暴露的功能错误、2 处安全缺口），全部回归与打包探针通过；仍有 12 项残余风险未修，见第 6 节。**不宣称零缺陷。**

## 1. 检视方法

三路只读审查并行（server / electron 主进程+打包链路 / client），要求每条发现给出 `file:line + 触发条件 + 证据 + 建议`；主任务逐条复核代码后区分真缺陷与误报，只修有代码依据者，并为每处补受影响范围测试（不放宽既有断言）。

覆盖上一轮之后新引入的代码：Blender 阶段 0/1 的 `blenderEnvironment.ts` / `glbBuilder.ts` / `sceneToScene3d.ts` 与 `BlenderTools` 改造、Electron 33→36 升级，以及上一轮遗留的两条未取证项。

## 2. 修复清单（13 组）

### 2.1 会直接产出错误结果的功能缺陷

| # | 位置 | 问题 | 修法 |
|---|---|---|---|
| 1 | `server/src/blender/glbBuilder.ts:401` | 顶点已按 location/rotation/scale 烘焙成世界坐标，node 上又挂了一份同样的变换 → 导出的 glb 位置翻倍、旋转叠加两次、缩放平方 | node 只保留 `name`/`mesh`，变换只存在于顶点；`glbBuilder.test.ts` 断言改为「node 不得有 translation/rotation/scale」 |
| 2 | `server/src/blender/glbBuilder.ts:340` | 法线按 `1/scale` 反缩放，`scale` 某轴为 0 时得到 Infinity → NaN 写进 BIN 块，导入器直接拒收 | 引入 `invScale`，`|scale|<1e-6` 视作 1 |
| 3 | `server/src/blender/glbBuilder.ts:378` | `emissiveFactor` 乘 `emissionStrength`（上限 1000）远超 glTF 规定的 `[0,1]` | 乘完截断到 1 |
| 4 | `server/src/blender/sceneToScene3d.ts:182` | 材质写在对象顶层（`object.color/metalness/roughness/emissive`），而 `scene-runtime` 只读 `object.material.*` → `engine=raster` 预览所有对象退化成默认灰蓝，且校验器只给 warning | 改为 `object.material = { color, metalness, roughness, emissive, emissiveIntensity }`；`emissiveIntensity` 上限与运行时对齐为 10；新增材质落位断言 |
| 5 | `client/src/hooks/useAgentSSE.ts:1626` | `append()` 正常跑完的路径以 `return false` 结束，只有入队分支返回 true；`AgentChat.tsx:314` 据此判定 → 点「继续恢复」时恢复其实已开始输出，仍弹「恢复未能完成」 | 成功路径 `return true`，错误/被抢占路径保持 `false`（已在 catch 内提前返回） |
| 6 | `server/src/tools/BlenderTools.ts:370`、`:449` | 直接 `fs.writeFile` 到模型指定路径：并发写同一 output 会互相截断，失败留下半文件被当作有效产物 | 临时文件 + `rename` 原子替换（png / glb 各一处） |

### 2.2 资源泄漏（上一轮遗留未取证项，本轮已证实存在）

| # | 位置 | 问题 | 修法 |
|---|---|---|---|
| 7 | `server/src/services/McpService.ts:321` | `connect` 成功但 `listTools()` 抛错时，`state.client/transport` 还没赋值，`catch` 里 `state.transport?.close()` 是空操作 → 已 spawn 并握手的 MCP 子进程无人关闭 | 用局部 `pendingClient/pendingTransport` 持有句柄，任何一步失败都关；失败状态不入 `sessionClients` |
| 8 | `server/src/services/McpService.ts:513` | 断线重连时直接 `states[idx] = newState`，旧 state 的 client/transport 从不 close → 每次重连漏一个子进程 | 覆盖前先 close 旧连接 |

### 2.3 安全

| # | 位置 | 问题 | 修法 |
|---|---|---|---|
| 9 | `client/src/components/Mermaid.tsx:64` | 原正则清洗要求属性前有空白、且不识别实体编码与控制字符：`<svg/onload=alert(1)>`、`href="&#106;avascript:…"`、`java\tscript:` 全部漏过。CSP 放行了 `'unsafe-inline'`，内联事件处理器照常执行，这条清洗是唯一防线 | 改为 `DOMParser` + 标签/属性白名单遍历（删非白名单标签、删全部 `on*`、URL 去控制字符后再判 `javascript:/vbscript:/data:text/html`）；解析失败时回退到加强版正则；新增 `Mermaid.sanitize.test.ts` 6 例（含斜杠 onload、实体编码、制表符、script/iframe、解析失败回退） |
| 10 | `client/index.html:11` | CSP 上一轮新增时缺项：`connect-src` 无 `blob:`（生产 `file://` 源下 blob 是不透明源，3D 模型预览的 `fetch(blob:)` 会被拦）、`frame-src` 无 `chrome-extension:`（Chromium 内置 PDF 查看器以扩展子框架装载）、`img-src` 无 `http:`、无 `media-src` | 一次补齐 `blob:` / `chrome-extension:` / `http:` / `media-src` |

### 2.4 可用性与性能

| # | 位置 | 问题 | 修法 |
|---|---|---|---|
| 11 | `client/src/components/FileTree.tsx:503` | 上一轮把「根目录刷新失败」从「清空工作区」改成「只写日志」，导致工作区被外部删除/移动后 UI 永远停在旧树、无任何提示；原先兜底的 `system:ready/standby` 分支实际是死代码（主进程发的是 `system:event` + `workspace_ready`） | 连续 3 次（约 45s 轮询）根刷新失败才回退锁定态并清树，成功即重置计数；单次失败仍保留树 |
| 12 | `client/src/providers/AgentContext.tsx:427` | Provider value 每次渲染新建对象，28 个消费方跟着任意状态变化重渲染 | `todos` / `problems` 两个 value 改 `useMemo`（AgentContext 主 value 含不稳定回调，留待单独处理） |
| 13 | `electron/src/main/index.ts` 等 | ① 窗口 `loadURL` 在 `registerIpcHandlers()` 之前执行，首屏 `workspace:status` 可能撞上 "No handler registered"；② 打包态缺 `dist/renderer` 时静默回退 localhost，白屏无法诊断；③ `FileTreeWorkerClient` 超时杀进程后不复位 `child/ready`，`taskkill` 失败时 worker 永久卡死；④ `utility-process-spawner.shutdown()` 不等待进程退出，`app.quit()` 抢先导致 workflow worker 残留；⑤ `dist/three` 在 asar 与 `resources` 双份打包；⑥ `dev.mjs` 的 external 清单与 `build:main` 不一致（缺 `@duckdb/*`） | ① 窗口延后到 IPC 注册完成后再加载；② 打包态改 `dialog.showErrorBox` + `exit(1)`；③ 先复位再杀 + 1s 无条件 kill 兜底；④ shutdown 轮询等 exit（2s 上限）；⑤ `files` 增加 `!dist/three/**`；⑥ dev 对齐 `@duckdb/*` |

另：`BlenderTools.ts:235` 静态 `info` 的 `cyclesAvailable/gltfExporterAvailable` 本为「预期值而非实测」，hint 文案已显式标注，避免模型误判通路。

## 3. 新增测试

- `server/src/blender/glbBuilder.test.ts`：断言由「node.translation 等于 [1,2,3]」改为「node 不得有 translation/rotation/scale」（原断言把双重变换固化成期望值）。
- `server/src/blender/sceneToScene3d.test.ts`：新增「材质落在 object.material 下」用例（顶层 color/metalness 必须为空，material 内 color/emissive/metalness/roughness/emissiveIntensity 正确）。
- `client/src/components/Mermaid.sanitize.test.ts`：6 例 XSS 清洗用例（保留 `<br/>`、大小写事件属性、`<svg/onload=>`、制表符与实体编码 javascript:、script/iframe 剥离、解析失败回退）。

## 4. 验证结果

| 项 | 结果 |
|---|---|
| server `tsc --noEmit` | 0 错误 |
| server 全量测试 | **174 文件 / 1660 通过 / 47 跳过**（基线 1659，+1 为新增材质断言） |
| client `tsc -b` | 0 错误 |
| client 全量测试 | **37 文件 / 221 通过**（基线 36 文件 / 215，+6 为新增 Mermaid 用例） |
| electron `tsc --noEmit` | 0 错误 |
| `pnpm run pack`（build 全链路 + `electron-builder --dir` + verify） | 退出码 0；**探针 34/34 全绿**（含 ConPTY spawn、Chrome+WebGL、离线 PDF 质检 2135ms/8 headings/5 table rows、duckdb SELECT 42、ripgrep 真检索、officecli、`.env-absent`） |
| CDP 冒烟（`release/win-unpacked` 真实启动） | `readyState=complete`、`title=DeepSeek-IDE-Agent`、`#root` 有内容、正文为首屏锁定态文案（工作区未激活 / 请初始化工作区 / 终端已锁定），证明「延后加载」改动没有引入白屏或首屏 IPC 失败 |

## 5. 产物

- 生产包：`D:\web-ide-agent\electron\release\win-unpacked`（整目录复制即可部署，入口 `DeepSeek IDE Agent.exe`）
- 本轮未创建任何 Git 提交；工作区仅有本轮新建的检视文档与测试文件。

## 6. 残余风险（未修，如实记录）

**较高**
1. **窗口重建后事件丢失**：`electron/src/main/index.ts` 的 5 处 `register*Ipc(ipcMain, mainWindow!)` 在注册时捕获窗口对象，macOS `activate` 重建窗口后 agent/terminal/completion 事件仍发往已销毁的旧窗口。Windows 生产路径不触发（窗口不重建），但需改 5 个 handler 签名为 getter 才能彻底修好。
2. **`previewRenderer` 无 abort 贯通**：`engine=raster` 渲染请求没有 `signal` 字段，用户停止后 Chromium 渲染仍跑满并占住全局串行渲染队列（`runExclusive`）。
3. **CSP 两处改动未实机验证**：`frame-src chrome-extension:` 是为 Chromium 内置 PDF 查看器加的，但本轮未在生产包里打开真实 PDF 确认；`connect-src blob:` 修复基于 `file://` 源下 blob 为不透明源的判断，未实测 `.glb` 预览。两处都需一次实机确认（打开一个 PDF、一个 glb）。

**中等**
4. `blenderEnvironment.ts:31` 假定 python 在 `<venv>/Scripts/python.exe`；`BLENDER_PYTHON` 指向系统/conda python 时 `venvRoot` 推断错误 → `info` 报不可用，而 `run_blender_python` 实际可用（自相矛盾）。
5. `McpService.isReusableSession` 要求「全部 connected」，只要一个常驻 MCP 启动失败，每轮对话都会 disconnectAll 重连全部健康 server。
6. 打包探针的 `resources:workers` 仍只断言 8 个 worker 文件存在，未启动验证（terminal/fileTree/likec4 已有 `probeWorkerPing` 能力可复用）。
7. 打包链路只支持 Windows：`check-package-inputs.mjs` 硬编码 `resources/document-runtime/win-x64`，`afterPack` 对非 win32 直接 return，`verify-package.mjs` 只找 `.exe`；而 `electron-builder.yml` 声明了 dmg/AppImage 目标，属声明与实现不一致。
8. `completion:cancel` 空转：`AbortController` 从未传给 `CompletionService.getCompletion`，取消只丢弃回包，上游请求继续跑。
9. `MarkdownPreview` 的 `rehype-raw` 仍未配 `rehype-sanitize`（需新增依赖），Markdown 内联 HTML 可注入；CSP 放行 `'unsafe-inline'` 不构成拦截。

**较低**
10. `AgentContext` 主 Provider value 未 memo（含 `setModel/setLocale/updateSettings` 等未稳定化的回调，需先 `useCallback` 化）。
11. `GitDiffViewer` 查看整个提交时把全部 patch 一次性渲染，大提交掉帧；`App.openFilesRef` 与 state 单向同步（当前无触发调用点）。
12. Mermaid 右键「在新标签页中查看」在 Electron 下被 `setWindowOpenHandler` 拒绝，是静默空操作（功能失效，非安全）。

**已知非绿（历史遗留，勿当本轮回归）**：`FileEditor.test.tsx` diff 导航用例在 client 全量下偶发失败（单跑通过）。

## 7. 交付建议

生产交付前建议补做两件事（各有明确验收动作，不需要再改代码）：

1. 在目标机上打开一个 `.pdf` 与一个 `.glb`/`.obj` 模型，确认预览正常（对应风险 3）。
2. 确认目标机是否安装 bpy venv：不装则四个 `run_blender_python/info/render(cycles)/export(glb, source=bpy)` 返回 `BLENDER_UNAVAILABLE`，raster 渲染与纯 JS glb 导出不受影响。