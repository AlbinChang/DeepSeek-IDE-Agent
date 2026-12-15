# 编译打包使用说明

> 适用对象：需要出生产包的开发者 / 发布人员。
> 覆盖范围：从源码编译 → electron-builder 打包 → 产物自检 → 产物分层 → 生产环境部署与回滚。
>
> 配套文档：
> - 分层方案的设计与体积实测依据见 [layered-packaging.md](./layered-packaging.md)
> - 生产环境安装、多实例、API Key 配置见 [DEPLOYMENT.md](../DEPLOYMENT.md)

---

## 0. 一页速查

```powershell
cd d:\web-ide-agent

# 首次或依赖变化：装依赖
pnpm install

# 只编译（不打包）：electron/dist + client/dist
pnpm run electron:build

# 绿色版打包：编译 → electron-builder --dir → 产物自检 → 产物分层
pnpm run electron:pack

# 安装包打包：编译 → NSIS 安装包 → 产物自检 → 产物分层
pnpm run electron:dist

# 已有 win-unpacked，只重算分层
pnpm run electron:layers

# 部署到生产目录（默认只铺代码层 app）
pnpm run electron:deploy -- --target "D:\apps\DeepSeek IDE Agent" --layer app --verify

# 压缩传输包（full = 整包；app / static = 单层）
.\一键压缩生产包.cmd                 # 整包（上次构建实测 436 MiB / 44 卷）
.\一键压缩生产包.cmd -Layer app      # 只压缩代码层（实测 13.5 MiB / 2 卷）
```

耗时参考（本机 NVMe + 8 核，2026-12 实测）：`electron:pack` 全流程约 **3 分钟**（实测 2.9 min），
`electron:dist` 约 **4.5 分钟**（实测 4.3 min，多出 NSIS 安装包生成）。
其中渲染层 `tsc + vite build` 约 45 s，19 个 worker + 主进程编译约 10 s，electron-builder 约 40 s，
34 项产物自检约 40 s，分层（`pack-layers`）约 7 s。只重算分层：

```powershell
pnpm run electron:layers    # 约 7 s
```

---

## 1. 环境与前置输入

### 1.1 工具链

| 项 | 要求 | 说明 |
| --- | --- | --- |
| Windows | 10 / 11 x64 | 产物目标平台；NSIS 安装包只在 Windows 上生成 |
| Node.js | ≥ 20（实测 v24） | 构建脚本均为 ESM，需 `node --experimental-*` 之外的现代特性 |
| pnpm | ≥ 9（实测 11.7） | 仓库为 pnpm workspace（`client` / `server` / `electron`） |
| 磁盘 | ≥ 6 GB 可用 | `electron/dist` + `client/dist` + `release/win-unpacked` + `release/layers` |

不需要安装 Visual Studio Build Tools：`electron-builder.yml` 中 `npmRebuild: false`，
直接复用 `node-pty` 等原生模块自带的 win32-x64 预编译二进制。

### 1.2 必须手工准备的打包输入（不入库）

构建开始的 `check-package-inputs.ts` 会校验前两项，缺失直接中断（避免打出「能装但功能静默降级」的包）：

| 输入 | 位置 | 缺失时的补救 |
| --- | --- | --- |
| docling 原生运行库 | `electron/resources/document-runtime/win-x64/`（DirectML.dll、msvcp140*.dll、vcruntime140*.dll） | 从 DirectML 官方运行时包手工 vendoring |
| PDF 质量模型 | `electron/resources/docling-models/`（至少一个 `.onnx`） | `$env:DOCLING_RS_MODELS_DIR="resources/docling-models"; pnpm --filter deepseek-ide-agent-electron run models:document` |
| OfficeCLI 二进制 | `electron/resources/officecli/<版本>/officecli.exe` | 构建时若本地缓存缺失会尝试按镜像下载；离线构建请预先拷贝，或用 `OFFICECLI_PATH` 指定 |
| ripgrep 二进制 | `electron/resources/ripgrep/<platform>-<arch>/rg[.exe]` | 优先复用 `@vscode/ripgrep` 平台包；也可用 `DUMATE_RIPGREP_PATH` 或 PATH 上的真实 `rg` |

### 1.3 内网 / 首次构建的镜像变量

Electron 二进制与 electron-builder 工具包（winCodeSign、NSIS）从 GitHub 下载，首次构建极易超时：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
```

缓存命中后这两项可以不设；报 `ETIMEDOUT` / `ECONNRESET` 时先补上再重试。

---

## 2. 命令与产物矩阵

### 2.1 根目录命令

| 命令 | 实际执行 | 产物 | 用途 |
| --- | --- | --- | --- |
| `pnpm run electron:dev` | `pnpm --dir electron exec tsx scripts/dev.ts` | — | 开发调试（Vite + Electron 热更新） |
| `pnpm run electron:build` | `check-package-inputs → clean → build:hooks → officecli/ripgrep → 19 个并行编译 → 主进程 → 渲染层` | `electron/dist/**`、`client/dist/**` | 只编译，验证代码能构建 |
| `pnpm run electron:pack` | `build → electron-builder --dir → verify:package → pack-layers` | `release/win-unpacked/` + `release/layers/` | 绿色版（免安装）出包 |
| `pnpm run electron:dist` | `build → electron-builder（NSIS）→ verify:package → pack-layers` | `release/win-unpacked/` + `Setup x.y.z.exe` + `release/layers/` | 正式安装包出包 |
| `pnpm run electron:layers` | `tsx scripts/pack-layers.ts` | `release/layers/` | 已有 win-unpacked，只重算分层（秒级） |
| `pnpm run electron:deploy -- <参数>` | `tsx scripts/deploy-layers.ts <参数>` | 目标安装目录 | 把层铺到生产目录 |
| `pnpm --filter deepseek-ide-agent-electron run verify:package [-- --skip-browser]` | `tsx scripts/verify-package.ts` | — | 只对已有产物做自检 |

> `electron:pack` / `electron:dist` 内部已包含完整编译，**不要再手动加 `electron:build`**（会重复编译一遍）。

### 2.2 打包相关子命令（在 `electron/` 目录下）

```powershell
# 只重算分层，可把上一版层存档成回滚点
pnpm exec tsx scripts/pack-layers.ts --archive

# 分层部署
pnpm exec tsx scripts/deploy-layers.ts --target <安装目录> [--layer static|app|all] [--layers-dir <层目录>] [--dry-run] [--verify] [--prune] [--force]
```

### 2.3 压缩传输包

```powershell
.\一键压缩生产包.cmd                  # 整包：win-unpacked.7z.001…（上次构建实测 436 MiB）
.\一键压缩生产包.cmd -Layer app       # 代码层：layers-app.7z.001…（实测 13.5 MiB）
.\一键压缩生产包.cmd -Layer static    # 静态层：layers-static.7z.001…（模型/二进制为主，压缩率低）

# 自定义分卷大小 / 线程数 / 字典（默认 10 MiB 卷、8 线程、256 MiB 字典）
.\一键压缩生产包.cmd -Layer app -VolumeSizeMB 100 -Threads 4
```

输出统一在 `electron/release/7z-package/`：

| 文件 | 内容 |
| --- | --- |
| `win-unpacked.7z.00N` | 完整绿色包（归档内是 `win-unpacked\…`，解压得到整个目录） |
| `layers-app.7z.00N` / `layers-static.7z.00N` | 单层包（归档内直接是 `resources\…`，可解压到安装目录覆盖） |
| `SHA256SUMS*.txt` | 每个分卷的 SHA256 |
| `build-info*.txt` | 层、源目录体积、压缩率、耗时、7z 参数 |
| `layers-*-manifest.json` | 该层对应的 `manifest.json` 快照（可追溯是哪次构建） |

---

## 3. 流水线拆解

```
check-package-inputs ──▶ clean ──▶ officecli + ripgrep ──▶ 19 个并行编译 ──▶ 主进程 ──▶ 渲染层
                                                                                  │
                              pack-layers ◀── verify-package ◀── electron-builder ◀─┘
```

| # | 阶段 | 执行者 | 输入 → 输出 | 失败表现 |
| --- | --- | --- | --- | --- |
| 1 | 打包输入预检 | `scripts/check-package-inputs.ts` | `resources/document-runtime`、`resources/docling-models` → 校验 | `[package-inputs] 打包输入不完整，已中断构建` |
| 2 | 清理 | `scripts/clean.ts` | 删除 `electron/dist`、`client/dist` | — |
| 2.1 | 构建钩子 | `scripts/build-hooks.ts` | `package-probe.ts`、`after-pack-document-runtime.ts` → 同名 `.cjs` 运行产物 | 产物为空 / 语法校验失败 |
| 3 | 外部二进制准备 | `copy-officecli.ts`、`copy-ripgrep.ts` | 缓存/网络 → `electron/resources/{officecli,ripgrep}` | 提示可用 `OFFICECLI_PATH` / `DUMATE_RIPGREP_PATH` |
| 4 | 并行编译 19 个入口 | `concurrently` + `build:workers` | `src/**` → `dist/preload.cjs`、`dist/workers/*.cjs`、`dist/three/scene-runtime.js` | 任一子任务失败整组失败（`--kill-others-on-fail`） |
| 5 | 主进程 | `esbuild build:main` | `src/main/index.ts`（`@` 别名指向 `server/src`）→ `dist/main/index.js`（约 17.6 MB） | 打包期别名/外部依赖错误 |
| 6 | 渲染层 | `tsc -b && vite build` + `copy-renderer.ts` | `client/src/**` → `client/dist` → `electron/dist/renderer` | TS 类型错误、Vite 构建失败 |
| 7 | electron-builder | `electron-builder.yml` + 生成的 `after-pack-document-runtime.cjs` | `dist/**` + `extraResources` → `release/win-unpacked`（+ NSIS 安装包） | asar/资源缺失、原生模块缺失 |
| 8 | 产物自检 | `scripts/verify-package.ts` → 生成的 `package-probe.cjs` | `win-unpacked` → 34 项结构化检查 | `[Verify] 自检失败: <项名>` |
| 9 | 产物分层 | `scripts/pack-layers.ts` | `win-unpacked/resources/*` → `release/layers/{static,app}` + `manifest.json` | 未归类条目 / 配置过期 |

### 3.1 第 4 阶段包含的 19 个编译任务

`preload` 与 18 个 worker（括号内为产物）：

agent（`agentWorker.cjs`）、image、document、office、workflow、duckdb、pg、esb-tcp、playwright、
desktop（`agentDesktopMcpWorker.cjs`）、terminal、diagnostics、filetree、git-diff、typescript
（`typescriptProgramCheck.worker.mjs`，由 `server/src/workers/typescriptProgramCheck.worker.ts` 构建）、scene（`dist/three/scene-runtime.js`）、likec4、blender。

> 新增 worker 时必须在 `electron/package.json` 的 `build:workers` 与对应 `build:xxx-worker` 里登记，
> 否则产物里不会有该文件（`verify-package` 的 `resources:workers` 会列出实际打进包的 worker 清单）。

### 3.2 第 7 阶段：electron-builder 的资源布局

| 配置 | 作用 |
| --- | --- |
| `files: dist/**/*` | asar 内只放编译产物 + 生产 `package.json`（`!dist/workers`、`!dist/three` 避免重复，`!**/*.map`、`!**/*.md` 压缩体积） |
| `extraResources` | `config`（内置技能/配置）、`workers`、`three`、`docling-models`、`officecli`、`ripgrep`、`typescript-runtime` → `resources/<同名>` |
| `asarUnpack` | `node-pty`、`@duckdb`、`sharp`/`@img`、`docling.rs` → `resources/app.asar.unpacked` |
| `afterPack` | 把 `document-runtime/win-x64` 的 DirectML/VC++ DLL 复制到 `docling.rs` 原生模块同目录，并校验 PE 架构为 x64 |
| `.env` | **不打包**（自检项 `resources:.env-absent` 专门守这条），密钥走 `userData` 或 `resources/.env` |
| 基座条目 | `resources/elevate.exe`（仅 NSIS 构建生成，供提权卸载）归类为基座，不参与分层；`pack`（`--dir`）构建没有它 |

### 3.3 第 8 阶段：34 项产物自检

自检用**打包后的 Electron 以 Node 模式**加载 `app.asar` / `resources` 里的真实模块，因此能拦住
「包装出来了、目标机跑不起来」的问题：

| 分组 | 检查项 |
| --- | --- |
| asar 内容 | `asar:dist/main/index.js`、`asar:dist/preload.cjs`、`asar:renderer`（相对路径） |
| resources | `resources:workers`、`resources:three`、`resources:config`、`resources:typescript-runtime`、`resources:officecli`、`resources:ripgrep`、`resources:docling-models`、`resources:docling-runtime`、`resources:blender-venv`（可选，缺失时跳过）、`resources:.env-absent` |
| worker 静态检查 | `workers:module-resolution`、`workers:production-module-paths`、`workers:no-esm-native-imports` |
| 原生模块 | `native:node-pty`、`native:sharp`、`native:duckdb`、`native:docling-rs`、`runtime:agent-worker-sharp-resolution` |
| 第三方模块 | `module:playwright-mcp` |
| 运行时行为 | `runtime:duckdb-query`、`runtime:duckdb-worker`、`runtime:image-worker`、`runtime:document-worker`、`runtime:document-pdf-quality-offline`、`runtime:typescript-worker`、`runtime:git-diff-worker-load`、`runtime:pg-worker`、`runtime:office-worker`、`runtime:esb-tcp-worker`、`runtime:node-pty-spawn`、`runtime:browser`（Chromium + WebGL） |

需要跳过浏览器启动检查（无显卡/远程会话环境）：

```powershell
pnpm --filter deepseek-ide-agent-electron run verify:package -- --skip-browser
```

---

## 4. 产物结构与体积

```
electron/release/
├── DeepSeek IDE Agent Setup 1.0.0.exe      安装包（约 490 MiB，全量，不参与分层）
├── win-unpacked/                            完整绿色版（约 1046 MiB / 411 文件）
│   ├── DeepSeek IDE Agent.exe               193 MiB（Electron 基座，分层不含它）
│   ├── locales/  *.dll  *.pak  *.dat        Electron 基座其余文件
│   └── resources/
│       ├── app.asar                        109.0 MiB  代码（主进程 + 渲染层 + 生产依赖）
│       ├── app.asar.unpacked/              169.4 MiB  原生模块（node-pty/@duckdb/sharp/docling.rs）
│       ├── workers/                         61.7 MiB  18 个 worker
│       ├── config/                         170 KB     内置技能与 Agent 配置
│       ├── three/                          846 KB     3D 运行时
│       ├── docling-models/                 366.7 MiB  PDF 质量模型
│       ├── officecli/                       32.0 MiB  OfficeCLI 二进制
│       ├── ripgrep/                          5.2 MiB  rg 二进制
│       └── typescript-runtime/              12.3 MiB  TS 编译器 + 标准库声明
├── layers/
│   ├── static/         585.6 MiB / 297 文件   （docling-models、officecli、ripgrep、typescript-runtime、app.asar.unpacked）
│   ├── app/            171.7 MiB / 42 文件    （app.asar、workers、config、three）
│   └── manifest.json                         层清单（条目、逐条目体积/文件数、汇总）
├── layers-archive/<时间戳>/                  上一版层（pack-layers --archive 生成，用于回滚）
└── 7z-package/                               分卷压缩产物 + 校验清单
```

两层合计 757.3 MiB，覆盖 `resources/` 下全部条目；Electron 基座（exe、locales、dll、pak）不参与分层。

---

## 5. 分层部署

### 5.1 为什么要分层

| 层 | 内容 | 体积 | 变更频率 |
| --- | --- | --- | --- |
| `static` | 模型、外部二进制、TS 标准库、原生模块（`app.asar.unpacked`） | 585.6 MiB | 依赖/模型升级时 |
| `app` | `app.asar`、`workers`、`config`、`three` | 171.7 MiB | **每次代码变更** |

首次部署把两层铺满；之后日常更新只铺 `app`（占两层总量 **22.7%**）。若再经 7z 压缩，代码层只有
**约 14 MiB**（JS 文本压缩率极高），内网/U 盘传输成本接近可忽略。

### 5.2 首次部署（三选一）

```powershell
# A. 安装包（推荐给最终用户）
Start-Process "electron\release\DeepSeek IDE Agent Setup 1.0.0.exe"

# B. 整目录拷贝（绿色版）
Copy-Item -Recurse "electron\release\win-unpacked\*" "D:\apps\DeepSeek IDE Agent\" -Force

# C. 先铺基座，再按层覆盖（基座可由旧版本或 Setup 安装得到）
pnpm --dir electron exec tsx scripts/deploy-layers.ts --target "D:\apps\DeepSeek IDE Agent" --layer all --verify
```

### 5.3 日常代码更新

```powershell
# 1) 出包（含自检与分层）
pnpm run electron:pack

# 2) 先看要覆盖什么（不写文件）
pnpm run electron:deploy -- --target "D:\apps\DeepSeek IDE Agent" --layer app --dry-run

# 3) 部署代码层并逐文件校验
pnpm run electron:deploy -- --target "D:\apps\DeepSeek IDE Agent" --layer app --verify
```

部署要点：

- **必须先完全退出应用**（含托盘与子进程）：`app.asar`、原生 DLL 被占用时脚本会在写入前报
  `目标文件不可写：… 通常是 DeepSeek IDE Agent 仍在运行`，不会写坏半份文件。
- 目标目录必须已有 `DeepSeek IDE Agent.exe`（防误拷到空目录/错路径）；确需强来用 `--force`。
- 默认**只覆盖不删除**；需要镜像删除源层已移除的文件（例如下线了某个 worker）时加 `--prune`。
- `--target` 可以是映射盘或 UNC 路径（`\\server\share\app`）：在开发机/跳板机上直接推送到生产机。
- 生产机没有 Node.js 时：用映射盘/UNC 推送，或把 `layers-app.7z.001…` 拷过去解压到安装目录覆盖
  （归档内直接是 `resources\…`，解压即覆盖）。

### 5.4 什么时候必须连 static 一起部署

| 变更 | 部署哪层 |
| --- | --- |
| 业务代码、worker、renderer、内置技能配置（`config/`）、`three` | 只 `--layer app` |
| `docling-models` 换模型，`officecli` / `ripgrep` 升级 | `--layer static` |
| TypeScript 版本变化（`typescript-runtime`） | `--layer static` |
| 原生依赖升级（node-pty、@duckdb、sharp、docling.rs 及其 DLL） | `--layer static`（**必须**，`app.asar` 与 `app.asar.unpacked` 需同批） |
| Electron 版本升级（exe、locales、dll、pak） | 整包重新部署（分层层不含基座） |

不确定时用 `--layer all --verify`（757 MiB，仍小于整包），或按下面判断：本次改动有没有动
`electron/electron-builder.yml` 的 `extraResources` / `asarUnpack` / `electron/package.json` 依赖版本。

### 5.5 回滚

```powershell
# 构建时就留回滚点：上一版 layers 会被移到 layers-archive/<时间戳>
pnpm --dir electron exec tsx scripts/pack-layers.ts --archive

# 回滚：用存档层覆盖生产目录的代码层（时间戳换成 layers-archive 下的实际目录名）
pnpm --dir electron exec tsx scripts/deploy-layers.ts --target "D:\apps\DeepSeek IDE Agent" `
    --layer app --layers-dir "release/layers-archive/<时间戳>" --verify
```

- `--layers-dir` 相对 `electron/` 目录解析，也可传绝对路径；必须指向含 `manifest.json` 的层目录。
- 没有存档时，部署前手工备份生产目录的 `resources\app.asar`、`workers\`、`config\`、`three\`（约 172 MiB）也可回滚。
- 存档目录不会自动清理，确认新版本稳定后自行删除。

### 5.6 层清单（manifest.json）

```jsonc
{
  "generatedAt": "2026-12-14T01:11:21.013Z",
  "source": "D:\\web-ide-agent\\electron\\release\\win-unpacked",
  "layers": {
    "app": {
      "entries": ["resources/app.asar", "resources/workers", "resources/config", "resources/three"],
      "entriesDetail": { "resources/app.asar": { "bytes": 114334308, "files": 1 }, "…": {} },
      "bytes": 180056490, "files": 42
    }
  },
  "base": { "resources/elevate.exe": { "bytes": 107520, "files": 1 } },
  "summary": { "staticBytes": 614050050, "appBytes": 180056490, "totalBytes": 794106540, "appShareOfTotal": 0.2267 }
}
```

`deploy-layers` 以此清单为准：条目做绝对路径/`..` 校验并限定在层目录与目标目录内，非法清单直接拒绝；
复制前还会把层目录的实际「文件数 + 字节数」与 `entriesDetail` 比对，层目录被手工改动或拷贝不完整时直接失败。

---

## 6. 打包前验证（建议流程）

```powershell
# 后端/工具链单测（必须）
pnpm test

# 前端单测（改动渲染层时）
pnpm --filter client test

# 类型检查（只改类型/接口时更快）
pnpm --filter deepseek-ide-agent-server typecheck
pnpm --filter client typecheck

# 出包（内含 34 项产物自检 + 分层校验）
pnpm run electron:pack
```

`electron:pack` / `electron:dist` 的退出码即结论：自检或分层任一环节失败都会返回非 0，不需要人眼核对日志。

---

## 7. 故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `[package-inputs] 打包输入不完整` | 缺 `document-runtime` DLL 或 `docling-models/*.onnx` | 按 1.2 节补齐（模型可跑 `models:document`） |
| `[ripgrep] 未找到可用的 rg 二进制` | 未装 `@vscode/ripgrep` 且 PATH 无 rg | `pnpm --filter deepseek-ide-agent-electron add -D @vscode/ripgrep@1.18.0` 或设 `DUMATE_RIPGREP_PATH` |
| OfficeCLI 构建阶段下载失败 | 无本地缓存且网络受限 | 预置 `electron/resources/officecli/<版本>/officecli.exe`，或 `OFFICECLI_PATH` 指定；彻底不需要 Office 能力可用 `OFFICECLI_BUNDLE_SKIP=1` |
| electron / NSIS 下载超时 | 未配镜像 | 设 1.3 节两个镜像变量后重试 |
| `[Verify] 自检失败: <项名>` | 对应模块没进包或运行时加载失败 | 看该行 `—` 后面的细节；`resources:*` 多为 `extraResources` 配置/输入缺失，`runtime:*` 多为生产依赖被裁掉 |
| `[pack-layers] resources 下存在未归类条目` | 新增了 `extraResources` 但没归层 | 在 `electron/scripts/pack-layers.ts` 的 `LAYERS` 里归类；只有随基座更新的文件（如 NSIS 的 `elevate.exe`）才登记到 `BASE_ENTRIES`（故意设计成硬失败，避免漏层） |
| `[pack-layers] LAYERS 中声明的条目在产物里不存在（配置已过期）` | 移除了资源但层配置没改 | 同步删除 `LAYERS` 中的条目 |
| `[deploy-layers] 目标文件不可写` | 应用还在运行，或目标文件只读/被安全软件锁定 | 退出应用（含托盘/子进程）后重试；仍失败则检查文件属性 |
| `[deploy-layers] 目标目录缺少可执行文件` | 指错目录或目录是空的 | 确认路径；确属特殊场景加 `--force` |
| `[deploy-layers] 层内容与清单不一致` | 层目录被手工改动，或拷贝到生产机时缺文件 | 重新 `pnpm run electron:layers`（或重新解压分层压缩包）后再部署 |
| `[deploy-layers] 层目录缺少条目` | `--layers-dir` 指到的目录里没有清单声明的条目 | 确认指向的是完整层目录（含 `app/`、`static/` 与 `manifest.json`） |
| `[deploy-layers] 未找到层清单` | 没有先分层，或 `--layers-dir` 指错 | 先跑 `pnpm run electron:layers`，或指向含 `manifest.json` 的目录 |
| 部署后界面/功能异常但自检通过 | 只部署了 `app` 而 `static` 已过期（依赖升级未同步） | 按 5.4 判定，用 `--layer all --verify` 重铺 |
| 部署后功能缺失（某 worker 还在跑旧逻辑） | 目标目录残留旧文件 | 用 `--prune` 重铺 `app` 层（会镜像删除源层已不存在的文件） |
| 安装包正常但绿色版报缺少 DLL | `afterPack` 未执行或 `document-runtime` 缺失 | 重新 `electron:pack`，确认日志出现 `[afterPack] docling.rs x64 runtime copied` |

---

## 8. 维护约定

1. **新增 `extraResources` 必须同步归层**：`pack-layers.ts` 会校验 `resources/` 下每个条目都被
   `static` / `app` 覆盖（或登记在 `BASE_ENTRIES` 表示随基座更新），未归类直接让打包失败。
   目前唯一的基座条目是 NSIS 构建生成的 `resources/elevate.exe`（`pack` 构建没有它）。
2. **新增 worker 必须登记 `build:workers`**，并确认它出现在 `verify-package` 的 `resources:workers`
   输出里。
3. **不要往包里塞密钥**：`.env` 不入包，自检项 `resources:.env-absent` 会拦截。
4. **分层不改变运行时路径**：所有层都保留包内相对路径（`resources/...`），运行时代码继续按
   `process.resourcesPath/<name>` 解析。
5. **`app` 层是原子替换**：`app.asar` 内部含 `dist/main`、renderer 与生产 `node_modules`，
   electron-builder 以 asar 为单位重写，因此依赖没变也需整份替换（这是 171.7 MiB 的来源）。
6. **归档/清单不含哈希**：`--verify` 只比对逐文件字节数；需要强校验时用 `SHA256SUMS*.txt`
   或对层目录额外做签名归档。
