# counting-sort 3D 动画文字残影/遮挡：根因分析与修复报告

## 1. 结论摘要

`D:\算法可视化\docs\images\counting-sort.gif` 里「写回」等文字并非被几何体遮挡，而是**跨帧的旧文字贴图残留**，叠加了**导出前覆盖率预采样污染首帧**。两条缺陷同时存在：

1. **文字画布尺寸变化后复用旧 `CanvasTexture`（主因）**
   `client/src/three/scene-runtime.ts` 的 `createLabel()` 每次 `setText()` 都会按新文字宽度重设 `canvas.width/height`，但之前始终复用同一个 `THREE.CanvasTexture`，只置 `needsUpdate = true`。
   three.js 0.187 的 `WebGLTextures` 只在 `texture.source` 首次上传时用 `texStorage2D` 分配**不可变** GL 纹理存储，之后只执行 `texSubImage2D`，不会按新画布尺寸重新分配：
   - 新文字变短：只覆盖左上角新宽度区域，右侧仍是上一段文字的像素；
   - 新文字变长：上传区域超过旧存储，`texSubImage2D` 失败，纹理保持旧内容；
   - 文字平面几何却按新画布宽高比缩小/放大，UV `0..1` 仍采样整张旧纹理。

   于是新文字被横向压缩，旧文字尾部留在同一平面右侧，形成「写回」「5) 回」这类残影。

2. **文本轨道在首帧前不回退到基准文字（次因）**
   `applyBinding()` 会重置位置/旋转/缩放/材质，但之前不会把标签文字重置回场景基准 `object.text`；文本轨道在 `time < keys[0].time` 时返回 `undefined`，`setText()` 就不会被调用。
   而 `render_3d_animation` 在逐帧截图前，会先用 `pixelStatsAt()` 在整段时长上做 9 点覆盖率预采样（最后停在 `to`）。counting-sort 的 `phase` 文本轨道首个关键帧在 `1.3s`，于是预采样结束时 `phase` 被写成 `✓ 排好了`；回到 `t=0` 时轨道未生效，不再重置，首帧实际显示 `✓ 排好了`——叠加缺陷 1 残留的 `值`，正是原始 `frame-0000.png` 中的 **`✓ 排好了值`**。这也导致同一时刻 `setTime` 在顺序播放与跳帧/回跳下画面不一致。

3. **现有检查器的结构性盲区**
   - `check_3d_asset` 只做字段/规范/引用/光照/相机/时间轴合法性检查，不看文字投影到屏幕后的相互重叠或几何遮挡；counting-sort 场景的字段全部合法，旧检查器返回 OK。
   - `qc-anim-frame` / `qc-gif-ink` / `text-ink-check.mjs` 只检查「预期矩形里墨迹是否 ≥ 下限、字形盒是否 ≥ 最小尺寸」。残影反而会增加墨迹、仍落在同一文字平面宽度内，因此旧 `qc-gif-ink` 对缺陷 GIF 实测 `pass: true`、退出码 0。
   - workflow 的 `staticCheck` 是 `call: tool`，而 `check_3d_asset` 默认只返回报告字符串不抛错；即使报告 `ERROR`，workflow 步骤也不会因字符串内容失败。

## 2. 复现与证据

原始输入：

- 缺陷 GIF：`D:\算法可视化\docs\images\counting-sort.gif`，720×405、10fps、291 帧。
- 源场景：`D:\算法可视化\.3d\scenes\counting-sort-demo.scene3d.json`，37 个 `text` 对象，`duration=29.07s`、`fps=20`；`phase` 的 `text` 轨道首个关键帧在 `1.3s`，`caption` 有 28 个文本关键帧。
- 工作流：`D:\算法可视化\.workflow\algorithm-visual-tutorial.workflow.yaml`：`genDemoScene → verifyTracks → staticCheck → renderAnimation → qcAnimFrame → makeGif → qcGifInk`。

关键取证：

| 证据 | 修复前 | 修复后 |
| --- | --- | --- |
| 源渲染 `frame-0000.png` / GIF 第 0 帧 `phase` | `✓ 排好了值`（应为 `① 找最大值`） | `① 找最大值` |
| GIF 12.3s `caption` | `前缀和 · count[1] = 1 + 0 = 1 5) 回` | `前缀和 · count[1] = 1 + 0 = 1` |
| 直接跳到 12.33s `caption` | `前缀和 · count[2] = 2 + 1 = 3 3写回` | `前缀和 · count[2] = 2 + 1 = 3` |
| 24.17s / 末帧 | 旧字幕尾部残留叠印 | 无残影 |
| `qc-gif-ink.mjs`（旧 GIF） | `pass: true`，退出码 0 | 缺陷 GIF 仍会假通过，故新增静态门禁与运行时回归 |
| `check_3d_asset`（旧逻辑，counting-sort 场景） | 无文字可见性问题，秒过 | 新检查器报 7 个 `SCENE3D_TEXT_OVERLAP` 错误 + 15 个遮挡告警，`strict` 直接阻断 |

另：修复前的序列帧在 12.3s 顺序播放与跳帧画面不同（尾部分别是 `5) 回` 与 `3写回`），说明画面依赖遍历历史，不是单纯的字体/缩放问题。

## 3. 修复方案

### 3.1 运行时：文字贴图与时间可逆（客户端共用的 `scene-runtime.ts`）

文件：[client/src/three/scene-runtime.ts](client/src/three/scene-runtime.ts)

- `createLabel()` 记录创建当前 `CanvasTexture` 时的 `canvas.width/height`；尺寸变化时创建新的 `CanvasTexture`（产生新的 `texture.source`，three.js 会重新 `texStorage2D` 分配存储），更新 `material.map` 并 `dispose()` 旧纹理。尺寸不变时仍只置 `needsUpdate = true`，保留热路径性能。
- 新增 `resolveBindingText(baseText, tracks, time)`：按时间计算所有文本轨道的最终值，没有生效文本轨道时返回基准文字。
- `createTrackBinding()` 记录 `baseText`；`applyBinding()` 在每个时刻先按轨道求值并一次性设置最终文字（`setText` 内部相同文本会跳过），再应用非文字轨道；文本不再依赖上一次遍历残留的状态。
- 导出 `Scene3dLabelOptions` / `createLabel` / `resolveBindingText` 供回归测试使用。

### 3.2 编译检查器：文字屏幕可见性静态推演

新增：[server/src/scene3d/textVisibility.ts](server/src/scene3d/textVisibility.ts)
接入：[server/src/scene3d/assetChecker.ts](server/src/scene3d/assetChecker.ts)

在 `check_3d_asset` 的 scene3d 检查中增加不渲染的静态推演，按 960×540 导出口径（`render_3d_animation` 默认视口）和相机透视投影采样整个时间轴（默认最多 192 个时刻，自动纳入所有文本/位移关键帧与前后时刻）：

| 代码 | 级别 | 含义 |
| --- | --- | --- |
| `SCENE3D_TEXT_OFFSCREEN` | error | 文字可见字形盒任一边超出画面（含仅在动画中途出屏） |
| `SCENE3D_TEXT_CANVAS_CLAMP` | error | 单行原始需求宽度超过 2048px，运行时 canvas 会裁字 |
| `SCENE3D_TEXT_OVERLAP` | error | 两条同时可见文字的字形屏幕盒相交 ≥ 较小盒面积 15% |
| `SCENE3D_TEXT_OCCLUDED` | warning | 前景不透明几何投影覆盖文字 ≥ 20% 且更靠近相机 |
| `SCENE3D_TEXT_TOO_SMALL` | warning | 字形投影高度 < 6px，难以辨认 |
| `SCENE3D_TEXT_VISIBILITY_SKIPPED` | warning | 有文字但缺少相机，无法投影 |

实现对齐运行时：`createLabel` 的 64px 字体/108% 行高/2048 上限/`padding` 语义、`sampleTrack` 的 offset/absolute 与 ease 语义、billboard 朝向相机的屏幕矩形、几何 `scale`/`rotation`/`opacity` 轨道（counting-sort 的计数格高度由 `scale` 轨道驱动，已纳入）。检查结果写入报告统计 `textObjects` / `textSamples`。

### 3.3 把检查变成 workflow 真门禁

- [server/src/tools/Scene3dTools.ts](server/src/tools/Scene3dTools.ts)：`check_3d_asset` 新增可选参数 `strict`（默认 `false`，保持原有返回报告字符串行为）。`strict:true` 且存在 error（单文件/content 的 `report.errorCount > 0` 或目录 `batch.errorCount > 0`）时直接抛错，错误消息包含完整格式化报告；`call: tool` 步骤会因此失败并阻断后续渲染。
- [D:\算法可视化\.workflow\algorithm-visual-tutorial.workflow.yaml](D:/算法可视化/.workflow/algorithm-visual-tutorial.workflow.yaml)：`staticCheck` 改为检查本轮 `${ .inputs.slug }-demo.scene3d.json` 并传 `strict: true`（避免目录里其它算法遗留场景把每次流水线一起卡死；cover 场景仍由后续预览/QC 步骤把关）。

### 3.4 文档与测试

- 文档：[docs/3d-integration.md](docs/3d-integration.md) 补充文字可见性检查项、`textObjects/textSamples`、`strict` 参数说明与回归覆盖说明。
- 客户端回归：[client/src/three/scene-runtime.label.test.ts](client/src/three/scene-runtime.label.test.ts)（8 用例）覆盖：
  - 文字变短画布变窄 → 必须重建纹理并释放旧纹理；
  - 文字变长画布变宽 → 必须重建纹理（旧存储无法扩容）；
  - 行数变化高度变化 → 重建；
  - 尺寸不变/相同文本 → 复用且不重复绘制；
  - `resolveBindingText` 首帧前回到基准、前进/后退可逆、忽略非文本轨道。
- 编译检查回归：
  - [server/src/scene3d/textVisibility.test.ts](server/src/scene3d/textVisibility.test.ts)（15 用例）：静态重叠、动画中途重叠、几何遮挡、半透明不误报、离屏、2048 裁字、尺度轨道放大后遮挡、轨道语义、counting 字幕带零误报、性能上限。
  - [server/src/scene3d/assetChecker.test.ts](server/src/scene3d/assetChecker.test.ts)：动态重叠/几何遮挡/动画中途出屏经 `check_3d_asset` 拦截；并用取自 counting-sort 原场景的 `lbl2`/`binv2` 坐标与相机做代表缺陷用例（该场景无任何 `SCENE3D_SPEC` 错误，旧检查器仅凭字段校验会漏检，新检查器报 `SCENE3D_TEXT_OVERLAP`）。
  - [server/src/scene3d/previewRenderer.test.ts](server/src/scene3d/previewRenderer.test.ts)：新增 `RUN_3D_RENDER_TEST=1` 端到端回归「动画导出的覆盖率预采样不会污染 t=0 文字（时间可逆）」，用 `renderScene3dPreview(time=0)` 的新鲜画面作为参考，与 `renderScene3dAnimation` 首帧按像素比对（PNG 编码通道数不同，因此解码 RGB/RGBA 后比较像素）。
  - [server/src/tools/Scene3dTools.test.ts](server/src/tools/Scene3dTools.test.ts)：`strict` 对 error 抛错、对合法场景正常返回。

## 4. 验证结果

| 验证项 | 命令 / 场景 | 结果 |
| --- | --- | --- |
| 服务端受影响单测 | `pnpm --filter deepseek-ide-agent-server exec vitest run src/scene3d src/tools/Scene3dTools.test.ts src/services/SyntaxCheckService.scene3d.test.ts` | 12 个测试文件通过、2 个跳过；145 passed / 20 skipped |
| 服务端类型检查 | `pnpm --filter deepseek-ide-agent-server typecheck` | 通过 |
| 客户端文字标签单测 | `pnpm exec vitest run src/three/scene-runtime.label.test.ts` | 8 passed |
| 客户端类型检查与构建 | `pnpm --filter client exec tsc -b`；`pnpm --filter client run build` | 通过（Vite 7102 modules） |
| 无头运行时构建 | `pnpm --filter deepseek-ide-agent-electron run build:scene-runtime` | 生成 `electron/dist/three/scene-runtime.js`（846KB） |
| 端到端回归（修复后运行时） | `$env:RUN_3D_RENDER_TEST='1'; pnpm --filter deepseek-ide-agent-server exec vitest run src/scene3d/previewRenderer.test.ts -t "覆盖率预采样"` | 通过；首帧像素与新鲜预览一致 |
| 端到端回归（旧运行时对照） | 同上但 `SCENE3D_RUNTIME=...\scene-runtime.OLD.js` | 失败（exit 1），证明该用例能捕获旧实现的两个缺陷 |
| 真实 counting-sort 场景静态门禁 | `check_3d_asset` + `strict:true` | 抛出 `3D 资产编译检查未通过（7 个错误）`；最小代表场景仅新增 `SCENE3D_TEXT_OVERLAP` 一条 issue |
| 缺陷 GIF 的原 QC 门禁 | `node .workflow/tools/qc-gif-ink.mjs --job .3d/.temp/jobs/current.json`（原 `.3d/renders/.../counting-sort.gif`） | `pass: true`、退出码 0（证明旧门禁漏检） |
| 修复后 GIF 的原 QC 门禁 | 同上，指向按生产流程重渲染的 GIF | `pass: true`、退出码 0 |
| 修复后 GIF 逐帧目检 | 生产流程（覆盖率 9 点预采样 + 581 帧 `duration/(frameCount-1)` 精确步长）→ 720×405/291 帧 GIF | 第 0/123/250/290 帧无「写回」、`✓ 排好了值` 等残影，首帧 `phase=① 找最大值` |

修复后 GIF 交付件：[docs/images/counting-sort-fixed.gif](docs/images/counting-sort-fixed.gif)（336,080 字节，720×405，291 帧；由修复后的 `scene-runtime.ts` 按生产导出流程重渲染）。

## 5. 未覆盖范围与遗留问题

1. **场景本身的真实文字碰撞未在本次修改**：新检查器在真实 `counting-sort-demo.scene3d.json` 上检出 7 个 `SCENE3D_TEXT_OVERLAP`（如 `lbl2`+`binv2` @0.00s 相交 89%、`lbl5`+`asl3` @17.65s 25%、`lbl4`+`asl2` @19.05s 87%）和 15 个遮挡告警；其它算法 demo 场景也有类似告警/错误。这些是 `D:\算法可视化\.workflow\tools\gen-sort-scene.mjs` 的布局问题，不是贴图残影。修复后 GIF 的首帧仍能看到 `5`/`0` 重叠等既有版面问题；启用 `strict:true` 后，下一次 workflow 会在 `staticCheck` 被这些真实错误拦下，需要再调整场景生成器的布局/字号/纵深位置。
2. **静态推演是近似模型**：字体宽度用 CJK=1em、ASCII=0.55em 估算，不读取实际字体 `measureText`；时间轴最多采 192 个时刻，极快穿越可能漏过；几何使用投影 AABB + 中心深度判定遮挡（告警级、非精确像素覆盖）；旋转对几何盒已建模，非 billboard 文字的旋转/复杂缩放相互作用仍为近似；`bars`/`graph`/`particles` 等复合基元自动生成的标签不在此次 `text` 对象分析范围内。
3. **帧级墨迹检查无法可靠识别平面内残影**：旧文字尾部被压进同一平面宽度内，`qc-gif-ink`/`text-ink-check.mjs` 的「预期矩形内墨迹下限/最小字形盒」判据天然会假通过；若要单帧 OCR 级检测需要模板渲染或识别栈，稳定性不足。本次用运行时单测（贴图重建不变量）+ 端到端时间可逆回归（需 `RUN_3D_RENDER_TEST=1`）+ `strict` 编译门禁替代。若 CI 不跑 gated 渲染用例，建议把 `RUN_3D_RENDER_TEST=1` 纳入发布前流水线。
4. **workflow 覆盖范围**：`staticCheck` 只严格检查本轮 demo 场景，cover 场景与历史场景未纳入本轮严格门禁；修复后 GIF 仅作为本次根因验证交付，未覆盖 `docs/images` 下其它算法 GIF 的重新出图。

## 6. 本次改动文件清单

- [client/src/three/scene-runtime.ts](client/src/three/scene-runtime.ts)
- [client/src/three/scene-runtime.label.test.ts](client/src/three/scene-runtime.label.test.ts)
- [server/src/scene3d/textVisibility.ts](server/src/scene3d/textVisibility.ts)
- [server/src/scene3d/textVisibility.test.ts](server/src/scene3d/textVisibility.test.ts)
- [server/src/scene3d/assetChecker.ts](server/src/scene3d/assetChecker.ts)
- [server/src/scene3d/assetChecker.test.ts](server/src/scene3d/assetChecker.test.ts)
- [server/src/scene3d/previewRenderer.test.ts](server/src/scene3d/previewRenderer.test.ts)
- [server/src/tools/Scene3dTools.ts](server/src/tools/Scene3dTools.ts)
- [server/src/tools/Scene3dTools.test.ts](server/src/tools/Scene3dTools.test.ts)
- [server/src/config/skills/3d-asset/SKILL.md](server/src/config/skills/3d-asset/SKILL.md)
- [docs/3d-integration.md](docs/3d-integration.md)
- [docs/images/counting-sort-fixed.gif](docs/images/counting-sort-fixed.gif)
- `D:\算法可视化\.workflow\algorithm-visual-tutorial.workflow.yaml`（`staticCheck` 改为 `strict: true` + 当前 demo 场景）
