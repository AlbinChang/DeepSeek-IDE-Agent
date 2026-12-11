# 全仓代码检视与生产打包报告（2026-12-11）

## 结论

**有条件通过，可交付生产试用。** 本轮修掉 15 处确认缺陷（含 1 处「生产包根本无法构建」的阻断），生产目录已按最新代码重建，打包自检 33/33、真实启动冒烟、双侧全量测试全部通过。

不宣称「零隐藏 bug」：仍有 2 条上轮发现未取证、1 处前端渲染路径缺 sanitize、Blender 运行时未随包（需你决策）。

## 一、最关键的发现：生产包此前构建不出来

`client` 的 `tsc -b` 在 `src/three/scene-runtime.ts` 报 3 处类型错误，`pnpm run build` 的 renderer 阶段直接失败。也就是说上一轮的 3D 后期/多镜头改动只经 esbuild 出过 `scene-runtime.js`，从未通过类型检查——**用当时仓库状态打不出生产包**，而 `release/win-unpacked` 里躺着的是更早的旧产物，很容易被误当成「已可用」。

| 位置 | 原因 | 修法 |
| --- | --- | --- |
| `scene-runtime.ts:1253/1262` | `parseCameraTrack` 的 `.map()` 返回两种对象联合，类型谓词 `key is Scene3dParsedKey` 失效 | 给 map 回调标注 `{ time: number; value: Scene3dParsedValue \| undefined }` |
| `scene-runtime.ts:1782` | `BokehPass.uniforms` 在 three 类型里是宽 `object` | 按实际结构 cast 后读 `focus.value` |

修复后 `tsc -b` 退出码 0，`pnpm run build` 退出码 0（renderer 32.62s，`dist/renderer` 已复制）。

## 二、编译打包链路（对应「重新审视编译打包过程」）

| 风险 | 证据 | 修复 |
| --- | --- | --- |
| dev 模式漏编 5 个 worker | `scripts/dev.mjs` 只有 14 个构建函数，`package.json` 有 19 个 `build:workers` | 补 filetree / likec4 / typescript / desktop / blender 五个构建函数并接入主流程 |
| worker 打进两份 | `electron-builder.yml` 的 `files` 为 `dist/**/*`，未排除 `dist/workers/**`，同时又在 `extraResources` | 加 `- "!dist/workers/**"`（省约 61MB） |
| `pack` / `dist` 用旧产物 | 两者都不跑 `build`，直接 `electron-builder` | 均前置 `pnpm run build` |
| 干净 clone 静默缺件 | `resources/document-runtime` 的 DLL 与 `docling-models` 不入库，afterPack 直接读 | 新增 `scripts/check-package-inputs.mjs`（5 个 DLL + 至少一个 `.onnx`），挂在 `build` 最前，缺失即中断并给出补救命令 |
| 探针不覆盖新 worker | `package-probe.cjs` 的清单止于 `likec4Worker.cjs` | 补 `blenderWorker.cjs` |

注意两处行为变化：**`pnpm run pack` / `run dist` 现在会先全量构建**（更慢但不会打到旧代码）；**缺 DLL/模型时会直接中断构建**（此前是静默出包、运行时才 500）。

部署方式不变：整目录复制 `electron/release/win-unpacked`，入口 `DeepSeek IDE Agent.exe`；密钥只放目标机 `userData` 下的 `.env`，包内 `resources/.env` 必须不存在（探针 `resources:.env-absent` 已断言）。

## 三、功能与稳定性修复

服务端：

1. `Logger.ts` 原在 `SIGINT/SIGTERM` 里 `flushSync(); process.exit(0)`——会跳过宿主优雅关闭并把退出码洗成 0。改为只保留 `exit` 刷盘。
2. `Logger.openStream()` 建写流无 `'error'` 监听，日志目录被删/磁盘满时异步 `error` 会变成未捕获异常杀掉宿主。加监听并降级置空，`flush()` 退化为同步追加。
3. `GitService.raw/rawBuffer` 的 `execFileAsync` 无 timeout，仓库锁或网络盘会让工具调用无限挂。统一 `timeout: 30_000`。
4. `SystemTools.getEnvInfo()` 每次调用串行 `execSync` 探测 PowerShell / cmd / java，Workflow 步骤传 `requestId=undefined` 还绕过缓存。抽出 `probeEnvInfo()` 并加 10 分钟进程级缓存。
5. `scene3d/previewRenderer.ts` 动画导出无截止时间、`page.evaluate` 无超时（Playwright 对 evaluate 不做超时），一个挂死页面会永久占住 `renderQueue`，之后所有 3D 预览一起卡死。加 15 分钟墙钟上限 + 单次 evaluate 120s 上限，在采样/逐帧/收尾三处生效。
6. `OfficeCliService.onAbort` 原走 `finish(null, new Error('cancelled'))`，被映射成 `spawn_failed`，调用方会当成启动失败重试。改为显式 `error.code='cancelled'`。

客户端：

7. `FileTree.tsx` 根目录刷新失败即 `setWorkspaceRoot(null)` + 清空节点，worker 重启这类瞬时错误会把工作区和 localStorage 记录一起丢掉。改为保留现场、丢弃该目录版本号让下轮真正重试。
8. `App.tsx openFile` 用闭包 `openFiles.length` 推索引，同批次连开两个文件会激活同一索引（点了 B 显示 A）。改为 `openFilesRef` 按最新列表推算。
9. `Mermaid.tsx` 原 `securityLevel: 'loose'` + `dangerouslySetInnerHTML`，图里的 HTML 标签就是可执行载荷。保留 loose 不破坏 `<br/>` 排版，新增 `sanitizeMermaidSvg()` 剥离 script/iframe/object/embed/link/meta、`on*=`、`javascript:`。
10. `client/index.html` 渲染进程此前完全没有 CSP。新增 CSP meta：放行 Vite HMR 的 ws、Monaco 的 blob worker、远程图片，拦 `object-src`。

## 四、验证证据

| 项目 | 结果 |
| --- | --- |
| server 类型检查 | `npx tsc --noEmit` 退出码 0 |
| server 全量测试 | 170 文件通过 / 5 跳过，**1628 用例通过** / 47 跳过 |
| client 类型检查 | `npx tsc -b` 退出码 0 |
| client 全量测试 | **36 文件 / 215 用例全部通过** |
| 受影响范围（改后首轮） | server 10 文件 151 通过 / 7 跳过；client 3 通过 |
| 生产打包 | `electron-builder --dir` 退出码 0 |
| 打包自检 | **33/33 OK**，含 `blenderWorker.cjs`、`.env-absent`、docling 原生运行库、ripgrep 真实检索、officecli、离线 PDF→MD 质检（1838ms）、WebGL |
| 真实启动冒烟 | CDP 打开 `app.asar/dist/renderer/index.html`，`#root` 已渲染，首屏为工作区锁定态，无页面异常，进程存活 |

client 首次全量在**与服务端全量并发**时，`AgentSessionWorkspace.test.tsx` 所在 worker 以 exit 134（V8 heap 上限）崩溃；该文件单独重跑 23/23 通过，无并发全量 215/215 通过。判定为测试运行器内存压力（jsdom 在本轮被创建 36 次、累计 180s），不是产品回归。

## 五、需要你决策：Blender 运行时

`blender_info / run_python / render / export_glb` 四个工具已注册，依赖 `tools/blender-venv`（Python 3.13.3 + bpy 5.2.2，约 750MB）。当前**没有打进包**，所以生产环境这四个工具会返回 `BLENDER_UNAVAILABLE`——优雅降级、不阻断 Agent，但等于 3D 资产的 Blender 链路在生产不可用。

- ① 随包携带 `tools/blender-venv` → 离线即用，包体 +≈750MB；
- ② 目标机预置 venv 并设 `BLENDER_PYTHON` → 包体不变，多一步运维；
- ③ 明示不提供 → 工具恒不可用，靠 three.js 链路兜底。

告诉我选哪个，我改 `electron-builder.yml` 与探针断言（现在探针只校验 worker，不校验 venv，选 ① 会同时补上「存在性」断言）。

## 六、残余风险与未完成项（如实记录）

1. **两条上轮发现本轮仍未取证**，不能当已排除：MCP 子进程泄漏、`append()` 恒假导致恢复误判。
2. `MarkdownPreview` 的 `rehype-raw` 未配 `rehype-sanitize`（需新增依赖），Markdown 内联 HTML 仍可注入；Mermaid 侧已单独清洗。CSP 因放行 `unsafe-inline` 对这类内联注入不构成拦截。
3. 打包输入预检覆盖了不入库的二进制，但**未覆盖** `resources/officecli`、`resources/ripgrep` 这类由脚本生成的目录——它们在 `build` 链内生成，靠 `verify-package` 兜底。
4. 探针没有 Blender venv 断言（见第五节），也没有 macOS/Linux 分支校验；代码的进程路径目前只实现 win32。
5. 3D 渲染的墙钟上限（15min）与单次 evaluate 上限（120s）未做故障注入测试，只做了正常路径回归。
6. 未创建任何 Git 提交；未修改测试断言、未放宽任何用例。
7. 已知历史非绿项仍在：`FileEditor` diff 导航用例在 client 全量下偶发失败（单跑通过）。

## 七、产物

- 生产目录：`electron/release/win-unpacked`（入口 `DeepSeek IDE Agent.exe`，整目录复制部署）
- 安装器：`electron/release/DeepSeek IDE Agent Setup 1.0.0.exe`（本轮未重建，仅验证了 dir 产物）
- 探针：`electron/scripts/verify-package.mjs` + `electron/scripts/package-probe.cjs`
- 新增预检：`electron/scripts/check-package-inputs.mjs`