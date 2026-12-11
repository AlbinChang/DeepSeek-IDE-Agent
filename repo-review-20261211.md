# 再次全仓代码检视（2026-12-11）

## 任务要求

### 用户原始 QUERY

> 再次对代码仓库进行全面检视，确保没有隐藏bug，修复功能性能问题

### 明确调整

- 2026-12-11 08:38（本轮用户新请求）：

> 再次进行全仓库代码检视，修复隐藏bug，确保没有功能性能问题，
> 重新审视编译打包过程，确保生产离线环境，用户可以正常使用

本轮在 r1–r5 基础上新增打包与离线可用要求；用户明确要求审视编译打包并保证生产可用，因此本轮允许重建 `electron/release/win-unpacked`。

### 需求清单

- r1（must）：对 `D:\web-ide-agent` 全仓库做一次全面代码检视，覆盖 server / electron / client 三端与打包脚本。
- r2（must）：发现并修复确认的隐藏 bug（功能正确性）与性能问题。
- r3（must）：每条修复必须有代码依据，修复后执行受影响范围测试；不得为掩盖问题而改测试或放宽断言。
- r4（must）：不创建 Git 提交，保留用户既有未提交改动。
- r5（must）：如实记录未修复项与残余风险，不宣称零缺陷。
- r6（must）：重新审视编译打包链路（dev 构建、`build:workers`、`build:main`、`build:renderer`、electron-builder 配置、afterPack、`verify-package` 探针），修复导致生产缺文件/缺依赖/带敏感文件的问题。
- r7（must）：产出并验证生产包，确认离线可用：生产目录内含全部 worker/运行时/随包二进制，`resources/.env` 不存在，密钥走 userData；真实启动冒烟通过。
- r8（must）：不宣称零缺陷；未修复项与残余风险如实记录。

## 环境理解

- 工程根 `D:\web-ide-agent`，pnpm workspace（client / server / electron），Windows + git-bash。
- 上一任务（ripgrep 底层检索）刚交付，未提交改动集中在：`server/src/utils/RipgrepSearch.ts`、`server/src/tools/FileTools.ts`、`electron/src/main/ipc/file-handlers.ts`、`electron/scripts/copy-ripgrep.mjs`、`electron/scripts/package-probe.cjs`、`electron/electron-builder.yml`、`electron/package.json`、`.gitignore`，以及 `electron/resources/ripgrep/`（gitignore）。
- 既有验证基线：server 全量 163 文件 / 1554 通过 / 43 跳过；类型检查通过；生产打包自检 33/33；client 既有 1 项 FileEditor diff 用例为历史已知非绿项。
- 本轮检视策略：并行只读子代理分域审查 → 主任务逐条复核代码 → 仅修复有依据的确认缺陷 → 受影响范围测试 + 全量回归 + 打包复验。

## 规划及进度

### 当前计划

- [x] T1 复核上一轮已知发现（CSP 真、dev.mjs 漏编 5 worker 真、白名单在 `ToolManager.ts:338-363` 已归一为误报）。
- [x] T2 分域并行只读审查（server 13 / electron+打包 14 / client 12 条）。
- [x] T3 修复确认缺陷（15 处）并跑受影响范围测试。
- [x] T4 审视并修复编译打包链路（dev.mjs / asar 重复 / pack 陈旧 / 输入预检 / 探针补 blenderWorker）。
- [x] T5 重建生产包并验证离线可用（探针 33/33 + CDP 真实启动冒烟通过）。
- [x] T6 全量回归与交付报告（server 175 文件/1628 用例、client 36 文件/215 用例、双侧 tsc 退出码 0）。

### 未解决项与下一步

- 待用户决策：Blender 运行时是否随包。当前 `electron-builder.yml` 未打 `tools/blender-venv`（≈750MB），生产环境 `blender_info/run_python/render/export_glb` 会返回 `BLENDER_UNAVAILABLE`（工具优雅降级，不阻断 Agent）。选项：① 随包携带 venv；② 目标机预置 venv 并设 `BLENDER_PYTHON`；③ 明示不提供。
- 上轮两条发现本轮仍未取证，不得当作已排除：MCP 子进程泄漏、`append()` 恒假致恢复误判。
- `MarkdownPreview` 的 `rehype-raw` 未配 sanitize（需新依赖），Mermaid 侧已单独清洗，先记为残余风险。

## 关键证据及证据分析

### 本轮确认并修复的缺陷（2026-12-11）

打包链路：
1. `electron/scripts/dev.mjs` 只编译 14 个 worker，漏 filetree / likec4 / typescript / desktop / blender 五个 → 补 5 个构建函数并接入主流程（`node --check` 通过）。
2. `electron/electron-builder.yml` 的 `files` 未排除 `dist/workers/**`，worker 同时进 asar 与 `extraResources`（双份约 61MB）→ 加 `- "!dist/workers/**"`。
3. `electron/package.json` 的 `pack` / `dist` 不跑 `build`，直接执行会把旧产物打进包 → 两者前置 `pnpm run build`。
4. 新增 `electron/scripts/check-package-inputs.mjs` 打包输入预检（`resources/document-runtime/win-x64` 的 5 个 DLL + `resources/docling-models` 至少一个 `.onnx`），接在 `build` 最前，避免干净 clone 上静默缺件；本机实测输出「校验通过」。
5. `electron/scripts/package-probe.cjs` 的 workers 清单补 `blenderWorker.cjs`（此前探针不覆盖新 worker）。

服务端：
6. `server/src/utils/Logger.ts:84` 原 `SIGINT/SIGTERM` 里 `flushSync(); process.exit(0)` → 删除信号接管，只保留 `exit` 刷盘。
7. `Logger.ts:210` `openStream()` 建写流无 `'error'` 监听（异步 error 会成未捕获异常杀掉宿主）→ 加监听并降级置空；`flush()` 在流不可用时退化为 `appendFileSync`。
8. `server/src/services/GitService.ts:110/129` `raw` / `rawBuffer` 的 `execFileAsync` 无 timeout（仓库锁/网络盘可无限挂）→ 均加 `timeout: 30_000`、`killSignal: 'SIGTERM'`。
9. `server/src/tools/SystemTools.ts` `getEnvInfo()` 每次调用都串行 `execSync` 探测 PowerShell/cmd/java → 抽出 `probeEnvInfo()`，外层加 10 分钟进程级缓存。
10. `server/src/scene3d/previewRenderer.ts` 动画导出无截止时间、`page.evaluate` 无超时（Playwright 对 evaluate 不做超时），一个挂死页面会永久占住 `renderQueue` → 加 `MAX_RENDER_WALL_MS=15min`、`PAGE_EVALUATE_TIMEOUT_MS=120s` 与 `withPageTimeout`，在采样/逐帧/收尾三处生效。
11. `server/src/services/OfficeCliService.ts:546` `onAbort` 走 `finish(null, new Error('cancelled'))`，被映射成 `spawn_failed` → 改为直接 resolve `error.code='cancelled'`。

客户端：
12. `client/src/components/FileTree.tsx:730` 根目录刷新失败即 `setWorkspaceRoot(null)` + `setNodes([])`，瞬时错误会把工作区与 localStorage 记录一起丢掉 → 不再清空，改为丢弃该目录版本号让下轮真正重试。
13. `client/src/App.tsx:100` `openFile` 用闭包 `openFiles.length` 推索引，同批次连开两个文件会激活同一索引 → 引入 `openFilesRef` 按最新列表推算。
14. `client/src/components/Mermaid.tsx:43/189` `securityLevel: 'loose'` + `dangerouslySetInnerHTML` → 保留 loose（不破坏 `<br/>` 排版），新增 `sanitizeMermaidSvg()` 剥离 script/iframe/object/embed/link/meta、`on*=` 与 `javascript:` URL。
15. `client/index.html` 渲染进程无 CSP → 增加 CSP meta（放行 Vite HMR 的 ws、Monaco blob worker、远程图片，拦 `object-src`）。

### 本轮最关键的阻断（构建层）

`client` 的 `tsc -b` 在 `src/three/scene-runtime.ts` 报 3 处类型错误（1253/1262/1782），导致 `pnpm run build` 的 renderer 阶段直接失败 —— 即上一轮 3D P0 改动只经 esbuild 出过产物，从未通过 `tsc -b`，生产包事实上无法构建：
- `parseCameraTrack` 的 `.map()` 返回两种对象联合导致类型谓词 `key is Scene3dParsedKey` 失效 → 给 map 回调标注 `{ time: number; value: Scene3dParsedValue | undefined }`。
- `dofPass.uniforms.focus` 中 BokehPass 的 `uniforms` 在 three 类型里是宽 `object` → 按实际结构 cast 后取值。

修复后 `npx tsc -b` 退出码 0，`pnpm run build` 退出码 0（renderer 32.62s 通过，`dist/renderer` 已复制）。

### 受影响范围测试

- server：`src/scene3d src/utils/Logger src/services/GitService src/services/OfficeCliService src/tools/SystemTools` → 10 文件通过 / 2 跳过，151 用例通过 / 7 跳过。
- client：`src/components/FileTree src/components/Mermaid src/App` → 2 文件 3 用例通过。

### 全量回归与生产包（2026-12-11 09:0x–09:1x）

- server `npx tsc --noEmit` 退出码 0；`npx vitest run` → 170 文件通过 / 5 跳过，1628 用例通过 / 47 跳过，退出码 0。
- client 首次全量（与服务端全量并发）35 文件通过，`AgentSessionWorkspace.test.tsx` 所在 worker 以 exit 134（V8 heap 上限）崩溃；单独重跑该文件 23/23 通过，随后无并发全量 **36 文件 / 215 用例全部通过**，退出码 0。结论：运行器内存压力，不是产品回归。
- `npx electron-builder --dir` 退出码 0；`node scripts/verify-package.mjs` → **33 项全部 OK**（含 `blenderWorker.cjs`、`resources:.env-absent`、docling 6 个 x64 原生文件、ripgrep 15.0.0 真实检索、officecli 1.0.164、`runtime:document-pdf-quality-offline` 1838ms、`runtime:browser` WebGL）。
- GUI 冒烟（`--remote-debugging-port=9333` + CDP）：页面为 `file:///.../app.asar/dist/renderer/index.html`，`#root` 有子节点，首屏文案为「工作区未激活 (LOCKED) … 系统AGENT助手待机」，无页面异常输出，进程存活 → PASS。

## 工具使用与问题反馈

- 上一任务遗留：`rm` 与其他命令混在同一次调用会被删除范围校验拒绝，须单独执行删除命令。

## 中间产物及文档

- 本轮交付报告：`repo-review-report-20261211.md`（结论：有条件通过，可生产试用）。
- 生产包：`electron/release/win-unpacked`（本轮重建，2026-12-11 09:0x）；安装器 `DeepSeek IDE Agent Setup 1.0.0.exe` 未重建。
- 新增：`electron/scripts/check-package-inputs.mjs`（打包输入预检，已接入 `build`）。
- 临时冒烟脚本：`C:\Users\zhang\AppData\Local\Temp\gui-smoke.cjs`（不入库）。

- 上一任务交付：`search-ripgrep-engine-20261211.md`、`search-ripgrep-engine-report-20261211.md`。
- 更早任务交付：`workflow-asset-hierarchy-report-20261210.md` 等（见仓库根目录）。
