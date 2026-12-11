# 第四轮全仓检视与修复报告

- 仓库：`D:\web-ide-agent`（pnpm workspace：client / server / electron）
- 时间：2026-12-11 16:05 起
- 环境：Windows + git-bash，Electron 36.9.5
- 结论：**条件通过**。修掉 15 项确认缺陷，其中 **1 项是上一轮亲手引入的 P0 回归**（Mermaid 白名单漏 `<style>`，所有流程图变黑底黑图）。全部回归、打包探针与生产包实测通过；仍有 15 项残余风险未修，见第 6 节。**不宣称零缺陷。**

## 1. 检视方法

三路只读审查并行（server / electron 主进程+打包 / client），每路都要求先**复核上一轮改动是否正确**，再挖新缺陷；主任务逐条读代码复核，只修有依据者，并为每处补受影响范围测试。

## 2. 上一轮改动的复核结论

| 改动 | 结论 |
|---|---|
| `sceneToScene3d.ts` 材质改 `object.material` | **正确**，无副作用（`MATERIAL_KEYS` 白名单刚好覆盖产出字段；`text`/`particles`/`beam` 走顶层 color 不受影响） |
| `glbBuilder.ts` node 去变换 / invScale / emissive 截断 | **主体正确**（node 无变换、bbox 与顶点同源、accessor/bufferView 多对象不错位），但负缩放与 Y-up 轴系仍是错的（见第 6 节 1、2） |
| `McpService.ts` 局部句柄 + 重连前 close | **单次连接/重连路径正确**，但 `disconnectAll` 与 `connectAll` 之间无互斥（本轮已修） |
| `useAgentSSE.ts` append 返回 true | **正确** |
| `BlenderTools.ts` 原子写 | **方向正确但不够**：`process.pid` 在同进程并发下会撞名，rename 无重试，失败不清理（见第 6 节 3） |
| `client/index.html` CSP 补齐 | **正确**：`blob:` 与 `chrome-extension:` 经生产包实测生效（见第 5 节） |
| `Mermaid.tsx` DOMParser 白名单 | **有问题**：白名单漏 `<style>` → P0 回归（本轮修复） |
| `FileTree.tsx` 连续 3 次失败阈值 | **有问题**：计数未在切换工作区时清零、15s 轮询不计入（见第 6 节 7） |
| `AgentContext.tsx` todo/problem memo | **写法正确但收益≈0**：主 Provider value 仍内联，消费方照旧重渲染（见第 6 节 8） |
| `main/index.ts` deferLoad | **正确**：无白屏、`activate` 分支仍立即加载、`pendingWindowLoad` 不残留 |
| `FileTreeWorkerClient` 复位 + 兜底、`spawner.shutdown` 轮询 | **正确**，但同类修复未推广到 Diagnostics/GitDiff/LikeC4（本轮修了前两个） |
| `electron-builder.yml` 排除 `dist/three`、`dev.mjs` external | **正确**：`resources/three` 仍在、运行时首选 `SCENE3D_RUNTIME`、全仓无 fastify 引用 |

## 3. 本轮修复（15 项）

### 3.1 P0 回归（上一轮引入）

**`client/src/components/Mermaid.tsx:60`** — 我上一轮的白名单里没有 `style`，遍历时 `child.remove()` 把 mermaid 渲染时插入的主题 `<style>` 整段删掉。mermaid 11 的节点填充/描边/文字色全部依赖该 CSS，SVG 本体没有对应的 presentation 属性 → 容器底色 `#050505` 上所有流程图退化成黑底黑图。上一轮新增的测试只断言 `<rect>`/`<br>` 存在，构造不出这个回归。

修法：白名单补 `style`/`title`/`desc`/`switch`；对 `<style>` 单独裁剪（只删 `@import`、`expression()`、`http(s)|javascript:` 的 `url()`），其余样式原样保留。新增两条用例：`<style>` 必须存活且 `@import` 被裁掉、`expression()` 与 `javascript:` url 被裁掉。

### 3.2 会产出错误结果的功能缺陷

1. **`sceneToScene3d.ts:174` 旋转单位错** — `convertEuler` 返回**弧度**，而 scene3d 规格与 `scene-runtime` 都按**度**解释（`rotation[i] * DEG2RAD`）。任何带旋转的对象姿态被缩小 57.3 倍：Blender 里转 90° 的立方体在光栅预览里只歪 1.57°。校验器只按「度」限幅（36_000），**全程无告警**。修法：落规格前换算成度并保留 4 位小数；新增「rotation 以度落规格」断言。
2. **`sceneToScene3d.ts:176` 负/零缩放** — Blender 的镜像手法（`scale=-1`）会让 `validateScene3dSpec` 报「分量必须大于 0」，**整个场景**预览失败，用户只看到原因不明的 `invalidRequest`。修法：按绝对值预览、`|s|<1e-6 → 1`，并 push 一条 warning 说明法线/环绕方向可能与 Blender 不一致。
3. **`McpService.ts:372` disconnectAll 竞态** — `AgentService` 里是 fire-and-forget 调用：disconnect 拿到旧数组后逐个 `await close`，期间新一轮 `connectAll` 已写入新 states，随后 `delete(key)` 把新 entry 摘掉且不关闭 → 子进程失联（活着但谁也关不掉）。修法：按身份删除（`get(key) === states` 才 delete），且先摘再关。

### 3.3 安全

4. **`Mermaid.tsx` loose 渲染期执行** — `securityLevel: 'loose'` 下 mermaid 会把标签里的 HTML 插进**真实 document.body** 再 draw，`<img onerror>` 在渲染期就执行，渲染后的清洗拿到的只是事后快照。修法：渲染前先对 chart 源剥掉 `img/iframe/script/object/embed/link/meta/base/form/video/audio/svg` 标签与内联事件属性、去掉 `javascript:`。
5. **`client/index.html` CSP 缺 `base-uri`/`form-action`** — 两者不继承 `default-src`，注入 `<base href>` 可劫持全部相对 URL。已补 `base-uri 'none'; form-action 'none'`。

### 3.4 进程与状态复位

6. **`DiagnosticsWorkerClient.ts:189`** — 超时只杀进程不复位 `child/ready`；`taskkill` 失败或 exit 迟到时，下次 `pump` 会把请求 postMessage 给死句柄且无 try/catch → `active` 永久挂住，诊断面板此后每个请求都排到 15s 超时，只能重启应用。修法：先复位 `child/ready` 再杀（与 `FileTreeWorkerClient` 同一修法）+ 1s 无条件 kill 兜底。
7. **`GitDiffWorkerClient.ts:116`** — 旧代际 worker 迟到的 exit 无条件 `rejectAll`，会把新代际刚发出的在飞请求一起 reject，用户看到随机 "worker exited" 失败。修法：只有 `this.child === child` 时才 `rejectAll`；`killChild` 补 1s 兜底。
8. **`utility-process-spawner.ts:64`** — 上一轮的 2s 等待把「shutdown 与新 spawn 竞争」的窗口拉长了：期间新起的 handle 会被 `handles.clear()` 丢掉且从未 kill。修法：加 `shuttingDown` 守卫（shutdown 后拒绝 spawn，已 spawn 的直接 kill 并抛错）；到点未退出的再补一刀并 `console.error` 记日志。

### 3.5 性能与重渲染

9. **`AgentContext.tsx:226/251`** — `addProblems`/`replaceFileProblems` 无条件返回新数组，内容未变也换身份，导致每次工具回包、每次诊断防抖都触发根组件重渲染。修法：结果与 `prev` 逐项同引用时 `return prev`。
10. **`Mermaid.tsx:264`** — `dangerouslySetInnerHTML` 里每次渲染都 `DOMParser` 解析 + `XMLSerializer` 序列化（约 1–5ms/块），且「在新标签页中查看」插入的是**未清洗**的原始 svg。修法：按 svg 字符串缓存清洗结果（上限 32），内联与新标签页统一走缓存清洗。

## 4. 新增测试

- `server/src/blender/sceneToScene3d.test.ts`：新增「rotation 以度落规格」（`Math.PI/2` 转换后最大分量 ≈ 90）。
- `client/src/components/Mermaid.sanitize.test.ts`：新增「保留 `<style>` 且裁 `@import`/远程 url」「`style` 内 `expression()` 与 `javascript:` 被裁」。

## 5. 验证结果

| 项 | 结果 |
|---|---|
| server `tsc --noEmit` | 0 错误 |
| server 全量测试 | **174 文件 / 1661 通过 / 47 跳过**（基线 1660，+1 为新增 rotation 断言） |
| client `tsc -b` | 0 错误 |
| client 全量测试 | **37 文件 / 223 通过**（基线 221，+2） |
| electron `tsc --noEmit` | 0 错误 |
| `pnpm run pack` | 退出码 0；**探针 34/34 全绿**（离线 PDF 质检 1880ms/8 headings/5 table rows、ConPTY、Chrome+WebGL、duckdb、ripgrep） |
| 生产包实测（CDP，`file://` 源） | `readyState=complete`、`title` 正确、`#root` 有内容；**`fetch(blob:)` 返回 `probe-ok`**（`connect-src blob:` 生效）；**`chrome-extension://…/index.html` iframe `loaded=true`**；`securitypolicyviolation` **0 条** |

最后一行同时补掉了上一轮遗留的两条「未实机验证」项，并证明本轮主进程改动没有引入白屏或首屏 IPC 失败。

## 6. 残余风险（本轮未修，如实记录）

**会产出肉眼可见的错误结果（建议下一轮优先）**

1. **`glbBuilder.ts` 轴系不一致** — 纯 JS 通路把 Blender 的 Z-up 坐标直接写成顶点，而 bpy 通路（`export_scene.gltf` 默认 `export_yup=True`）和 raster 通路都是 Y-up。同一 scene 两条通路导出的朝向差 90°，`bbox` 轴含义也不同。修法明确（烘焙处加 `(x,y,z)→(x,z,-y)`，同步改 bbox 断言），但会牵动既有断言与三条通路的一致性，需单独一轮对齐。
2. **`glbBuilder.ts` 负缩放环绕翻转** — 变换烘焙进顶点后，镜像对象的三角形环绕方向翻转，而 glb 里已没有负行列式节点提示导入器，结果呈内翻/单面消失。需按 `det<0` 交换 index 顺序。
3. **`BlenderTools.ts:371/452` 原子写不够** — tmp 名只含 `process.pid`，同进程并发写同一 output 会撞名；rename 在目标被占用时抛 `EPERM/EBUSY` 无重试；写失败不清理 tmp。需抽统一 `writeFileAtomic`（唯一名 + 退避重试 + 失败清理），`Scene3dTools.ts:124` 的 `writeBinaryFile` 直写同类缺陷一并替换。

**功能/性能明显受损**

4. **`previewRenderer.ts` 无 `abortSignal`** — `engine=raster` 与 3D 动画渲染请求没有 signal，用户停止后 Chromium 仍跑满，并占住**全局单队列** `runExclusive`，期间所有 3D 预览排队。需要 7 处改动（请求类型、入队前/排队中/出队后检查、`openPreviewSession` 透传、deadline 判断改 `assertAlive`、两个工具补 `context.abortSignal`）。
5. **`completion:cancel` 空转** — `AbortController` 从未传到 `chat.completions.create`，取消只丢弃回包；上游继续跑并已计入 `MAX_COMPLETIONS_PER_MINUTE=60`，连打几次会命中配额错误。
6. **`GitService.ts:412` 整提交补丁静默截断** — `bufferSide` 在 256KB 硬切但返回 `truncated=false`，`GitDiffWorkerCore` 只按单侧 truncated 推 `analysis.truncated`，所以视图的截断横幅永不显示、后面的文件直接从列表消失。用户以为看全了。
7. **`FileTree.tsx:479/592` 计数逻辑不完整**（上一轮遗留） — 切换工作区不清 `rootFailureRef`（老工作区攒 2 次后，新工作区第一次失败就锁）；15s 轮询失败路径不计数，所以「工作区被外部删除且会话空闲」仍不会自愈；反过来 Agent 活跃期 `refreshPath('.')` 被连续触发时，3 次失败可在 1 秒内凑满（我上一轮注释里写的「约 45s 轮询」没有代码依据）。
8. **`App.tsx:154` 订阅 `problems`** — 角标在根组件渲染期 `problems.filter(...)`，诊断更新即整棵 App 重渲染（`FileTree`/`FileEditor`/`SourceControl` 均未 `React.memo`）。需把角标下沉到 `StatusBar`。
9. **`AgentContext.tsx:435` 主 value 未 memo** — `setModel`/`setLocale`/`updateSettings`/`refreshSettings` 都是普通函数，需先 `useCallback` 化才能 memo。

**安全（需新增依赖或改渲染策略）**

10. **`MarkdownPreview.tsx:90` `rehype-raw` 无 sanitize** — Markdown 内联 HTML 直达 DOM，`<iframe srcdoc>` 配合 `script-src 'unsafe-inline'` 可执行并继承父文档来源（可触达 `window.api`）。当前唯一有效约束是 `object-src 'none'`。修法需新增 `rehype-sanitize` 依赖或自写 hast 白名单。
11. **CSP 放行面仍宽** — `script-src` 含 `'unsafe-inline' 'unsafe-eval'`、`connect-src` 含 `http: https:`。去掉 `unsafe-eval` 需先实测 Monaco/three；生产可只留 `'self' blob:`，dev 用独立 CSP 注入。
12. **Mermaid loose 只做了输入侧缓解** — 根治需 `securityLevel: 'strict'`（会丢 `<br/>` 排版）或 sandbox iframe 渲染。

**进程/打包覆盖**

13. **主进程窗口引用** — 5 处 `register*Ipc(ipcMain, mainWindow!)` 仍按值捕获；`activate` 重建窗口后 agent/terminal/completion/context/`workspace_ready` 事件静默丢失。子代理已给出完整 getter 改动清单（5 个文件、14 处引用、TS 会标红漏改）。Windows 生产路径不重建窗口，故仅 macOS 触发。
14. **探针 4 个 worker 只查存在性** — terminal/fileTree/likec4/diagnostics 走 `process.parentPort`，不能复用 `probeWorkerPing`（等 stdout NDJSON）。需用 `package-probe.cjs:792` 已有的 parentPort 桩 + 同进程 `require(entry)`，且**禁止发 `*.shutdown`**（worker 收到就 `process.exit(0)`，会把探针自己杀掉）。
15. **其他** — `LikeC4Runtime.shutdown` 不等 exit；`TerminalWorkerClient.create` 超时后迟到回包留下孤儿 pty（不进 `activeSessions`，无人 destroy）；`index.ts` 拿不到单实例锁的实例仍会跑完整清理链（最坏多等 15s）；打包态缺 renderer 用 `app.exit` 会跳过 `before-quit` 清理；打包链路仅 Windows 却声明 dmg/AppImage；`blenderEnvironment` 对 `BLENDER_PYTHON` 指向系统/conda python 的布局假设未修。

## 7. 产物

- 生产包：`D:\web-ide-agent\electron\release\win-unpacked`（本轮已重建，探针 34/34）
- 未创建任何 Git 提交。

## 8. 建议

若继续投入，按以下顺序收益最高：

1. 第 6 节 1、2（glb 轴系 + 负缩放）—— 两条都属于「导出的模型看起来不对」，且共用一处烘焙代码。
2. 第 6 节 5、6（completion 取消、Git 补丁截断）—— 用户可感知、改动面小。
3. 第 6 节 7（FileTree 计数）—— 上一轮遗留的不完整修复，属「我改过但没改对」，应当收口。
4. 第 6 节 13（主进程 getter）—— 清单已就绪，一次机械改动。