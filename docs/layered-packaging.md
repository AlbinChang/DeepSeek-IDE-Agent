# 打包产物分层：静态层 + 代码层

> 目的：完整产物约 1.1GB，每次代码改动都整包拷贝代价过高。构建后自动拆成两层，
> **首次部署 static + app，后续只部署 app**（约占两层总量的 22%）。

## 1. 分层清单（实测体积）

| 层 | 内容 | 体积 | 文件数 | 变更频率 |
| --- | --- | --- | --- | --- |
| `static` | `resources/docling-models`、`resources/officecli`、`resources/ripgrep`、`resources/typescript-runtime`、`resources/app.asar.unpacked`（node-pty / @duckdb / sharp / docling.rs 原生模块与 DLL） | 585.6MB | 297 | 模型、外部二进制、原生依赖升级时 |
| `app` | `resources/app.asar`、`resources/workers`、`resources/config`、`resources/three` | 168.8MB | 42 | **每次代码变更** |

两层合计 754.4MB，覆盖 `resources/` 下全部条目；Electron 基座（`DeepSeek IDE Agent.exe` 194MB、`locales`、`icudtl.dat`、`*.dll`、`resources.pak` 等）不参与分层，随完整包/Electron 升级更新。

产出位置：

```
electron/release/
├── win-unpacked/          # 完整产物（可直接整包拷贝，行为与以前一致）
└── layers/
    ├── static/            # 静态层（保留包内相对路径：resources/...）
    ├── app/               # 代码层（保留包内相对路径：resources/...）
    └── manifest.json      # 层清单：条目、体积、文件数、生成时间
```

## 2. 构建

`pack` / `dist` 已自动在 `verify-package.mjs` 之后生成两层，无需额外操作：

```bash
pnpm --filter deepseek-ide-agent-electron pack    # 完整体检 + 完整产物 + 两层
pnpm --filter deepseek-ide-agent-electron dist    # 安装包 + 两层
# 已有 win-unpacked 时，只重算分层：
pnpm --filter deepseek-ide-agent-electron run pack:layers
```

`pack-layers.mjs` 会做三项校验，任何一项失败即退出非 0：

1. 每个层条目在完整产物中存在；
2. `resources/` 下**每个条目都被某一层覆盖**（新增资源未归类会直接报错，避免漏层）；
3. 层内声明与实际产物一致（配置过期会报错）。

## 3. 部署

首次部署（二选一）：

```powershell
# 方式 A：整包拷贝（最省心）
Copy-Item -Recurse electron\release\win-unpacked\* "D:\apps\DeepSeek IDE Agent\" -Force

# 方式 B：先放完整基座（或已有旧版本），再按层覆盖
node electron\scripts\deploy-layers.mjs --target "D:\apps\DeepSeek IDE Agent" --layer all --verify
```

后续代码更新（只拷约 169MB）：

```powershell
node electron\scripts\deploy-layers.mjs --target "D:\apps\DeepSeek IDE Agent" --layer app --verify
```

参数说明：

| 参数 | 作用 |
| --- | --- |
| `--target <dir>` | 生产安装目录（必填） |
| `--layer static\|app\|all` | 部署哪一层，默认 `app` |
| `--verify` | 复制后逐个顶层条目比对大小 |
| `--dry-run` | 只打印将覆盖的条目，不写文件 |
| `--force` | 目标目录没有可执行文件时仍允许部署（谨慎） |

安全约定：目标目录必须存在 `DeepSeek IDE Agent.exe`，避免误拷到空目录或错误路径；部署只覆盖、不删除目标里多余文件。

## 4. 何时需要更新 static 层

| 变更 | 需要部署 static？ |
| --- | --- |
| 业务代码、worker、renderer、技能配置（`config/`）、`three` | 否，只 `--layer app` |
| `docling-models` 换模型 / `officecli`、`ripgrep` 升级版本 | 是，`--layer static` |
| `typescript` 版本变化（`typescript-runtime`） | 是 |
| 原生依赖升级（node-pty、@duckdb、sharp、docling.rs 及其 DLL） | 是（`app.asar.unpacked` 在 static 层） |
| Electron 版本升级（exe、locales、dll、pak） | 用完整包重新部署，两层一起替换 |

不确定时用 `--layer all --verify` 全量覆盖，代价约 754MB，仍小于完整包的 1.1GB。

## 5. 回滚

`release/layers/` 每次构建都会被整体重建，建议对生产环境保留上一版 `app/` 目录（约 169MB）作为回滚点：出问题时用 `--target ... --layer app` 指回旧层目录覆盖（或直接保留上一版 `release/layers` 重命名存档）。

## 6. 已知限制

- `app.asar` 内部同时含 `dist/main`、renderer 与生产 `node_modules`（107MB），electron-builder 以 asar 为原子单位，无法再按文件拆分；依赖未变化时这部分内容不变，但每次构建会重写整个 asar，所以 `app` 层仍需整份拷贝。
- 分层脚本只做「提取 + 复制 + 清单校验」，不改变 electron-builder 的输出结构，运行时代码仍按 `process.resourcesPath/<name>` 解析，路径不变。
- `manifest.json` 记录的是构建时体积/文件数，不保存哈希；需要强校验时用 `--verify`（大小）或对层目录额外做签名/哈希归档。