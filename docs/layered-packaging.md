# 打包产物分层：静态层 + 代码层

> 目的：完整产物约 1.1GB，每次代码改动都整包拷贝代价过高。构建后自动拆成两层，
> **首次部署 static + app，后续只部署 app**（约占两层总量的 22.7%）。
>
> 使用方式（命令、部署/回滚、压缩传输、故障排查）见 [build-and-package.md](./build-and-package.md)；
> 本文说明分层设计与实测数据。

## 1. 分层清单（实测体积，2026-12 构建）

| 层 | 内容 | 体积 | 文件数 | 变更频率 |
| --- | --- | --- | --- | --- |
| `static` | `resources/docling-models`、`resources/officecli`、`resources/ripgrep`、`resources/typescript-runtime`、`resources/app.asar.unpacked`（node-pty / @duckdb / sharp / docling.rs 原生模块与 DLL） | 585.6MB | 297 | 模型、外部二进制、原生依赖升级时 |
| `app` | `resources/app.asar`、`resources/workers`、`resources/config`、`resources/three` | 171.7MB | 42 | **每次代码变更** |

逐条目体积（构建时写入 `manifest.json` 的 `entriesDetail`）：

| 条目 | 层 | 体积 | 文件数 |
| --- | --- | --- | --- |
| `resources/docling-models` | static | 366.7MB | 10 |
| `resources/app.asar.unpacked` | static | 169.4MB | 180 |
| `resources/officecli` | static | 32.0MB | 1 |
| `resources/typescript-runtime` | static | 12.3MB | 104 |
| `resources/ripgrep` | static | 5.2MB | 2 |
| `resources/app.asar` | app | 109.0MB | 1 |
| `resources/workers` | app | 61.7MB | 18 |
| `resources/three` | app | 0.8MB | 1 |
| `resources/config` | app | 0.2MB | 22 |

两层合计 757.3MB，覆盖 `resources/` 下全部条目；Electron 基座（`DeepSeek IDE Agent.exe` 193MB、`locales`、`icudtl.dat`、`*.dll`、`resources.pak` 等）不参与分层，随完整包/Electron 升级更新。

NSIS 构建还会在 `resources/` 下额外产出 `elevate.exe`（提权卸载用，107KB），它在 `pack-layers.ts` 里登记为
`BASE_ENTRIES`（基座条目）：不参与分层、不随增量部署更新，只随整包/安装包更新，并记录在 `manifest.json` 的 `base` 字段。


产出位置：

```
electron/release/
├── win-unpacked/          # 完整产物（可直接整包拷贝，行为与以前一致）
├── layers/
│   ├── static/            # 静态层（保留包内相对路径：resources/...）
│   ├── app/               # 代码层（保留包内相对路径：resources/...）
│   └── manifest.json      # 层清单：条目、逐条目体积/文件数、基座条目、汇总、生成时间
└── layers-archive/
    └── <时间戳>/          # pack-layers --archive 生成的上一版层（回滚点）
```

## 2. 构建

`pack` / `dist` 已自动在 `verify-package.ts` 之后生成两层，无需额外操作：

```powershell
pnpm run electron:pack      # 编译 + 完整体检 + 完整产物 + 两层
pnpm run electron:dist      # 编译 + NSIS 安装包 + 两层
pnpm run electron:layers    # 已有 win-unpacked 时，只重算分层
pnpm --dir electron exec tsx scripts/pack-layers.ts --archive   # 重算分层，并把上一版存档到 layers-archive/<时间戳>
```

`pack-layers.ts` 会做三项校验，任何一项失败即退出非 0：

1. 每个层条目在完整产物中存在；
2. `resources/` 下**每个条目都被某一层覆盖或登记为基座条目**（新增资源未归类会直接报错，避免漏层）；
3. 层内声明与实际产物一致（配置过期会报错）。

校验发生在重建输出目录之前，失败时上一版 `release/layers` 保持原样。

## 3. 部署

首次部署（二选一）：

```powershell
# 方式 A：整包拷贝（最省心）
Copy-Item -Recurse electron\release\win-unpacked\* "D:\apps\DeepSeek IDE Agent\" -Force

# 方式 B：先放完整基座（或已有旧版本），再按层覆盖
pnpm --dir electron exec tsx scripts/deploy-layers.ts --target "D:\apps\DeepSeek IDE Agent" --layer all --verify
```

后续代码更新（只拷约 172MB，压缩后约 14MB）：

```powershell
pnpm --dir electron exec tsx scripts/deploy-layers.ts --target "D:\apps\DeepSeek IDE Agent" --layer app --verify
```

参数说明：

| 参数 | 作用 |
| --- | --- |
| `--target <dir>` | 生产安装目录（必填，支持映射盘 / UNC 路径） |
| `--layer static\|app\|all` | 部署哪一层，默认 `app` |
| `--layers-dir <dir>` | 指定层目录（默认 `release/layers`），回滚时指向 `release/layers-archive/<时间戳>` |
| `--verify` | 复制后**逐文件**比对存在性与字节数（含目录型条目内部文件） |
| `--prune` | 镜像删除目标里源层已不存在的文件（默认只覆盖、不删除） |
| `--dry-run` | 只打印将覆盖的条目与体积，不写文件 |
| `--force` | 目标目录没有可执行文件时仍允许部署（谨慎） |

安全约定：目标目录必须存在 `DeepSeek IDE Agent.exe`，避免误拷到空目录或错误路径；目标文件被运行中的应用占用时，脚本在写入前失败并提示先退出应用；层目录的文件数/字节数必须与 `manifest.json` 的 `entriesDetail` 一致，否则拒绝部署。

## 4. 何时需要更新 static 层

| 变更 | 需要部署 static？ |
| --- | --- |
| 业务代码、worker、renderer、技能配置（`config/`）、`three` | 否，只 `--layer app` |
| `docling-models` 换模型 / `officecli`、`ripgrep` 升级版本 | 是，`--layer static` |
| `typescript` 版本变化（`typescript-runtime`） | 是 |
| 原生依赖升级（node-pty、@duckdb、sharp、docling.rs 及其 DLL） | 是（`app.asar.unpacked` 在 static 层） |
| Electron 版本升级（exe、locales、dll、pak） | 用完整包重新部署，两层一起替换 |

不确定时用 `--layer all --verify` 全量覆盖，代价约 757MB，仍小于完整包的 1.1GB。

## 5. 回滚

`release/layers/` 每次构建都会被整体重建。用 `pack-layers.ts --archive` 时，上一版层会被移动到
`release/layers-archive/<时间戳>/`（同盘 rename，不占额外空间），回滚就是把它铺回去：

```powershell
pnpm --dir electron exec tsx scripts/deploy-layers.ts --target "D:\apps\DeepSeek IDE Agent" `
    --layer app --layers-dir "release/layers-archive/2026-12-14T01-12-34-431Z" --verify
```

没有存档时，部署前手工备份生产目录的 `resources\app.asar`、`workers\`、`config\`、`three\`
（约 172MB）同样可以回滚。存档目录不会自动清理。

## 6. 已知限制

- `app.asar` 内部同时含 `dist/main`、renderer 与生产 `node_modules`（109MB），electron-builder 以 asar 为原子单位，无法再按文件拆分；依赖未变化时这部分内容不变，但每次构建会重写整个 asar，所以 `app` 层仍需整份拷贝。
- 分层脚本只做「提取 + 复制 + 清单校验」，不改变 electron-builder 的输出结构，运行时代码仍按 `process.resourcesPath/<name>` 解析，路径不变。
- `manifest.json` 记录的是构建时体积/文件数，不保存哈希；需要强校验时用 `--verify`（逐文件字节数）或对层目录额外做签名/哈希归档。
- NSIS 安装包始终是全量（不参与分层）；分层只服务于「绿色目录 + 增量覆盖」的部署方式。
- 层内新增/删除条目时，目标目录不会自动同步删除（`--prune` 才镜像删除），残留文件一般不影响运行，但会让「目标目录 = 本次构建」的假设不成立。