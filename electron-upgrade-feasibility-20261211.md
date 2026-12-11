# Electron 升级可行性评估（2026-12-11）

## 结论

**能升级，而且应该升。** 但动机要说清：**不是因为 fs 库**，而是因为**当前 33.4.11 已经 EOL 一年多**。

- 33.x 的官方支持在 **2025-04-29 结束**，现在（2026-12）已停更约 20 个月，Chromium 130 的已知漏洞都不会再修。
- 好消息：本仓库四个原生模块**全是 N-API**，升级 Electron **不需要重新编译**（实测证据见第三节），升级成本比通常预期低。
- 主要工作量不在原生模块，而在**跨 11–12 个大版本的破坏性 API 回归**和**打包工具链换代**。

## 一、版本对照（官方 release 数据）

| Electron | Chromium | Node | 支持状态 |
| --- | --- | --- | --- |
| **33.4.11（当前）** | 130 | **20.18** | **EOL 2025-04-29** |
| 36 | 136 | **22.14** | EOL 2025-10-28 |
| 37 | 138 | 22.16 | EOL 2026-01-13（一个月后） |
| 38 | 140 | 22.18 | EOL 2026-03-10 |
| 39 | 142 | 22.20 | EOL 2026-05-05 |
| **40** | 144 | **24.11** | 支持到 2026-06-30 |
| 43 | 150 | 24.17 | 当前支持 |
| 44 | 152 | 24.18 | 当前支持 |
| **45（最新）** | 156 | 24.22 | 当前支持（2026-10 发布，较新） |

关键节点：

- **首个内置 Node 22 的是 36**（22.14），但 36 也已 EOL。
- 想要 **Node ≥ 22.23.3**（`likec4` 新版的硬要求）→ 必须 **40+**（Node 24.11 起）。
- 想要 **vooya（Node ≥22）** → 36+ 就够；但我在 fs 评估里已说明**不建议用它**，所以别拿这个当升级理由。

## 二、推荐目标：43 或 44（不是最新的 45）

- **43 / 44**：当前支持窗口内，Chromium 150/152、Node 24.17/24.18，生态（builder、原生包、社区）已经跑顺。
- **45** 发布仅约 2 个月，打包工具链与周边生态适配未必完全跟上；除非你愿意承担新版本风险，否则不必抢。
- **40** 是保守过渡选项（支持到 2026-06-30），但半年后又要再升一次，不如一次到 43/44。

不建议停在 37/38/39：它们都在半年内陆续 EOL，等于再交一次迁移成本。

## 三、原生模块：不需要重编译（实测）

对生产包里四个 `.node` 直接做了符号探测（`napi_register_module_v1`）：

| 模块 | 产物 | N-API 符号 |
| --- | --- | --- |
| `node-pty@1.1.0` | `prebuilds/win32-x64/pty.node`、`conpty.node` | 命中 |
| `sharp@0.35.6` | `sharp-win32-x64-0.35.6.node` | 命中 |
| `@duckdb/node-api@2.0.1-r.1` | `duckdb.node` | 命中 |
| `docling.rs@2.100.1` | `docling-rs.win32-x64-msvc.node` | 命中（3 处） |

N-API 的意义：ABI 跨 Node/Electron 版本稳定，**换 Electron 大版本不需要 rebuild**（这也是为什么 `node-pty` 用 `node-addon-api`、`docling.rs` 用 napi-rs）。这削掉了升级里最不可控的一环。

仍需保留的打包侧动作（已在现有链路里，重验即可）：
- `afterPack` 把 docling 的 DirectML/MSVC 运行库复制进 `app.asar.unpacked`；
- `agentWorkerModulePaths.cjs` 的模块搜索路径注入；
- `package-probe.cjs` 的 34 项断言（尤其 `native:node-pty`、`native:sharp`、`workers:module-resolution`）。

## 四、必须一并处理的工具链

| 项 | 现状 | 升级后 |
| --- | --- | --- |
| `electron-builder` | **25.1.8** | 需升到 **26.18.x**（25.x 对 Electron 40+ 的 Windows 打包支持不足） |
| `electron-builder.yml` | 现有配置 | 需核对 26.x 的配置项兼容性（`extraResources`/`afterPack`/`asarUnpack` 语义） |
| 打包脚本 | `pack`/`dist` 已前置 `build` | 不变，但探针需重跑确认 34 项全绿 |
| Signing | 未签名（`no signing info identified`） | 不变 |

## 五、破坏性变更：真正的工作量所在

33 → 43/44 跨 11–12 个大版本。官方每个大版本的 release blog 都列了 breaking changes，已知方向包括：

- `session` 的扩展 API 废弃、`session.clearStorageData({ quota: 'syncable' })` 移除；
- `app.commandLine` 行为变化；
- GTK4 在 GNOME 成默认（本项目仅 Windows，不受影响）；
- `systemPreferences.isAeroGlassEnabled()` 等废弃 API。

**本项目最可能踩到的三类**：
1. `utilityProcess` / worker 生命周期语义（我们有 19 个 worker，含 Blender 长驻子进程）；
2. `protocol` / `webContents` / `session` 相关 IPC 与加载路径（渲染进程 `file://` + asar）；
3. `node-pty` 的 conpty 行为（Windows 终端）。

这些需要**逐版本对照官方 breaking-changes 文档核一遍**，不能靠猜测。本轮未做逐条核对（属于升级实施阶段的工作）。

## 六、建议的升级路径（灰度，可回滚）

1. **准备**：从当前分支拉升级分支；记录基线（探针 34/34、server 1659、client 215、GUI 冒烟通过）。
2. **最小可行升级**：`electron@43`（或 44）+ `electron-builder@26.18.x`；`pnpm install` 重装原生依赖（N-API 但需确认平台包版本被拉对）。
3. **构建与打包**：`pnpm run build` → `electron-builder --dir` → `verify-package`（34 项）；预期 `resources:blender-venv absent` 保持通过。
4. **冒烟**：CDP 真实启动 + 首屏渲染 + 终端（node-pty）+ 打开文件 + Agent 一轮工具调用。
5. **全量回归**：server / client 全量测试。
6. **生产试运行**：整目录替换 `win-unpacked`，观察 1–3 天；保留旧包回滚。

预计工作量：**1–2 人日**（原生模块不用重编译的情况下），主要时间花在 breaking changes 回归与打包探针修复。

## 七、收益 / 代价

收益：

- **安全**：脱离 EOL，Chromium 130 → 150+ 的漏洞面大幅收窄（这是核心理由）。
- **能力**：Node 20 → 24；解锁 `likec4` 新版（需 ≥22.23.3）；`@vooya/fs` 类库可用（虽不建议用）。
- **维护**：工具链不再卡在一年半前的版本。

代价与风险：

- 11–12 个大版本的破坏性变更需要逐条回归；
- electron-builder 换代可能牵动 `electron-builder.yml` 与签名/安装器行为；
- 新版本体积略增（Chromium 156 vs 130），需重测包体与启动耗时；
- 生产无 GPU 环境，Chromium 新版对 WebGPU/ANGLE 的改动不影响现有渲染路径（场景 3D 走 SwiftShader/软件光栅），但需在冒烟里确认 3D 预览仍可用。

## 八、未核实项（不当作结论）

- 未逐条核对 34→45 的 breaking changes 清单对本仓库的实际影响。
- 未实测 `electron-builder@26` 与现有 `electron-builder.yml` 的兼容性。
- 未实测 `node-pty@1.1.0` 在 Electron 43+ 下的 conpty 行为（N-API 兼容不代表行为不变）。
- 未实测新版 Electron 的包体与冷启动耗时变化。
- 本轮为可行性评估，**未执行任何升级动作、未修改依赖、未创建提交**。

## 九、证据位置

- 版本对照：`https://releases.electronjs.org/`、`https://www.electronjs.org/blog`（2026-12-11 查）
- 支持窗口表：`https://electron.js.cn/docs/latest/tutorial/electron-timelines`
- 当前运行时实测：`electron 33.4.11 / Chromium 130.0.6723.191 / Node 20.18.3 / modules 130`
- 原生模块符号：生产包 `app.asar.unpacked` 内 4 个 `.node` 的 `napi_register_module_v1` 命中