# 打包产物分层：静态资产 / 代码层

## 任务要求

### 用户原始 QUERY
> 现在用户每次编译打包出来的产出非常大，一些非代码类的能不能单独拆出一个目录来，用户只需要第一次打包拷贝到生产环境就可以了，代码类每次都可能发生变化，原地不动，这样用户第2次以及后续只需要拷贝代码类的打包产出物到生产环境

### 明确调整
无

### 需求清单
- r1（must / delivery）：构建产出拆成「非代码静态层」与「代码层」两个独立目录，均可直接覆盖到生产目录。
- r2（must / delivery）：首次部署使用完整包（或 static + app 两层）；后续代码变更只拷代码层，不再重复拷贝数百 MB 静态资产。
- r3（must / content_quality）：生产运行路径不变（沿用 `resources/...` 相对结构），分层部署后应用仍能离线正常运行。
- r4（must / delivery）：提供可执行的分层产物生成与部署手段，并验证层内容与完整包一致（不遗漏、不重复）。
- r5（ideal）：记录各层体积与文件清单，明确哪些变更需要更新静态层（模型/二进制/原生依赖/Electron 升级）。

## 环境理解
- 构建：`electron/electron-builder.yml`（asar + extraResources），产物 `electron/release/win-unpacked`，当前 **1.1GB**。
- 体积构成（实测 du）：
  - 静态资产：`resources/docling-models` 367M、`resources/officecli` 33M、`resources/document-runtime` 19M、`resources/ripgrep` 5.2M。
  - 半静态（依赖/运行时升级才变）：`resources/app.asar.unpacked` 170M（node-pty/@duckdb/sharp/docling.rs 原生模块）、`resources/typescript-runtime` 13M。
  - 代码层：`resources/app.asar` 107M、`resources/workers` 62M、`resources/config` 218K、`resources/three` 848K。
  - Electron 基座（版本升级才变）：`DeepSeek IDE Agent.exe` 194M、`locales` 43M、`icudtl.dat` 10M、`libGLESv2.dll` 7.7M、`resources.pak` 5.8M 等。
- 打包脚本：`electron/package.json` 的 `build`（clean + officecli/ripgrep + workers + main + renderer），打包由 electron-builder 输出 `release/win-unpacked`。
- `afterPack: scripts/after-pack-document-runtime.cjs` 负责把 document-runtime 放进 resources（需确认其来源与结构）。

## 规划及进度

### 当前计划
- [x] 核对打包配置、构建脚本与体积分布。
- [x] 设计分层边界（静态 / 代码；原生模块与 Electron 基座如何归属）并落地分层产物生成脚本。
- [x] 提供部署脚本（首次 full/static，后续仅 app），保留相对路径不改运行时代码。
- [x] 验证：层清单与 win-unpacked 一致、部署后目录结构完整、导出体积对比。
- [x] 文档：分层清单、首次/增量步骤、何时必须更新静态层。

### 未解决项与下一步
- 交付完成。`resources/document-runtime` 并不存在于产物（它是构建输入，由 afterPack 把 DLL 拷进 `app.asar.unpacked/node_modules/docling.rs-win32-x64-msvc/`），因此随 `app.asar.unpacked` 进入静态层。

## 关键证据及证据分析
- 代码层（app.asar + workers + config + three）合计约 170M，占 1.1GB 的 15%；静态资产合计约 424M，Electron 基座约 270M。
- 运行时代码在 `app.asar` 与 `resources/workers`，只需替换这两处即可更新逻辑；静态资产通过 `process.resourcesPath/<name>` 解析，位置不变即可。
- electron-builder 每次都会重写整个 win-unpacked，因此分层必须在构建产物之后做「提取 + 清单校验」，不改变 electron-builder 主流程，风险最低。

## 工具使用与问题反馈
- 实测分层结果：static 585.6MB / 297 文件；app 168.8MB / 42 文件；两层合计 754.4MB（791,094,794 字节），app 占 22.4%。
- 一致性校验：逐文件遍历 339 个文件比对与 `win-unpacked` 源，0 大小不一致、0 缺失。
- 部署验证：空目标目录 + `--layer all --force --verify`，写入后 339 文件 / 791,094,794 字节与层完全一致（0 不一致 / 0 缺失）；临时目录已清理。
- 修正一处统计口径：`deploy-layers` 原先把目录型条目按 null 计，日志显示 106.6MB；改为递归求和后为 754.4MB。
- 分层不改 electron-builder 主流程，只在其后提取；`resources/` 出现未归类条目时 `pack-layers` 直接失败，防止将来新增资源漏层。

## 中间产物与文档
- `electron/scripts/pack-layers.mjs`：生成 `release/layers/{static,app}` + `manifest.json`（含覆盖校验）。
- `electron/scripts/deploy-layers.mjs`：按层覆盖到生产目录（`--layer static|app|all`、`--dry-run`、`--verify`、`--force`）。
- `electron/package.json`：`pack`/`dist` 末尾自动生成层；新增 `pack:layers`、`deploy:layers`。
- `docs/layered-packaging.md`：分层清单、构建/部署命令、何时更新静态层、回滚与限制。
- 实际产物：`electron/release/layers/`（static / app / manifest.json）。