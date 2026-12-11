# 底层 fs 替换 rush-fs：实测评估报告（2026-12-11）

## 结论

**不建议替换。** 理由有三条，前两条是功能硬伤，第三条是实测性能反向：

1. **功能硬伤**：`rush-fs` / `@vooya/fs` 都**没有 `fs.promises`，也没有流 API**。本仓库有 `fs.promises` **134 处**、`createReadStream` 7 处、`createWriteStream` 14 处，替换后这些调用直接 `TypeError`。
2. **语义硬伤**：`rush-fs` 在“文件不存在”时返回的错误码是 **`GenericFailure`，不是 `ENOENT`**；仓库大量分支依赖 `err.code === 'ENOENT'` 判断“文件不存在”，替换会让这些分支全部失效（`@vooya/fs` 已修正为 `ENOENT`）。
3. **性能反向**：在本仓库的真实高频用法上，两个库**大多比 `node:fs` 慢**。唯一显著更快的是“递归 readdir”（5–6x），而仓库没有任何 `readdir({ recursive: true })` 调用。

一句话：**“rush-fs 更快”这个前提，在“这个仓库的用法分布”下不成立。**

## 一、库的现状（必须先说清）

| 项 | rush-fs | @vooya/fs |
| --- | --- | --- |
| 版本 | 0.0.5 | 0.1.2 |
| 状态 | **已弃用（deprecated）** | 官方继任者 |
| Node 要求 | ≥ 18 | **≥ 22** |
| 导出 API 数 | 52 | 55（多 `scan`/`scanSync`/`constants`） |
| `promises` | **无** | **无** |
| 流 API | **无** | **无** |
| 错误码 | `GenericFailure` | `ENOENT`（已修正） |
| 安装可用性 | **开箱即坏**：optionalDependencies 指向不存在的包名（`rush-fs-win32-x64-msvc` → npm 404），实际平台包在 `@rush-fs/*` scope 下 | 正常（`@vooya/fs-win32-x64-msvc`） |

作者已收回“万能 drop-in / 全面提速”的定位，新文档明确：**“not intended to make every `node:fs` call faster”**，改称 “boundary-first batch engine”（聚焦大批量目录遍历 / glob / 递归 copy-remove）。

生产运行时按你的确认是 **Node v22.21.1**，所以 `@vooya/fs` 可用。（补充一条实测提醒：本机 `DeepSeek IDE Agent.exe` 带 `ELECTRON_RUN_AS_NODE=1` 跑出来是 **Node 20.18.3 / Electron 33**。如果将来 worker 改用 Electron 内置 Node 启动，`@vooya/fs` 会因 Node < 22 无法加载。）

## 二、功能对照（同一负载、同机实测）

| 检查项 | `node:fs` | rush-fs | @vooya/fs |
| --- | --- | --- | --- |
| readFileSync utf8 / Buffer | 正确 | 内容一致 | 内容一致 |
| readdir `withFileTypes` 的 `isDirectory()` | 有 | 有 | 有 |
| statSync `size` / `isFile()` | 190 / true | 一致 | 一致 |
| **缺失文件错误码** | **ENOENT** | **GenericFailure** ✗ | ENOENT |
| mkdirSync recursive 幂等 | 通过 | 通过 | 通过 |
| rmSync force 不存在 | 不抛 | 不抛 | 不抛 |
| symlink + lstat + realpath | 通过 | 通过 | 通过 |
| **`fs.promises`** | 有 | **无** ✗ | **无** ✗ |
| **`createReadStream`** | 有 | **无** ✗ | **无** ✗ |

`rush.createWriteStream` 实测直接抛 `TypeError`。

## 三、性能实测（Node 22.22.3，本机 NTFS，Defender 开启）

方法：整批计时，node/rush/vooya 交替 3 轮取中位，ratio = node 耗时 ÷ 库耗时（>1 表示库更快）。

| 场景 | node:fs | rush-fs | vooya | 判断 |
| --- | --- | --- | --- | --- |
| existsSync 命中（仓库 207 处） | 55.6µs | 46.8µs (**1.19x**) | 46.1µs (**1.20x**) | 略快 |
| readdirSync 非递归 server/src（68 处主用） | 42.5µs | 76.7µs (**0.55x**) | 106.9µs (**0.40x**) | **明显更慢** |
| readdirSync 800 项平目录 | 506µs | 881.6µs (**0.57x**) | 2.06ms (**0.25x**) | **明显更慢** |
| readdirSync 递归 server/src | 13.73ms | 2.61ms (**5.25x**) | 2.30ms (**5.96x**) | **大幅更快** |
| readFileSync 小文件（289 处） | 65.2µs | 79.5µs (**0.82x**) | 78.9µs (**0.83x**) | 慢约 18% |
| writeFileSync 小文件（369 处） | 576.7µs | 654.3µs (**0.88x**) | 565.0µs (1.02x) | 持平或略慢 |
| rmSync 递归 1000 文件 | 184.6ms | 194.2ms (0.95x) | 181.7ms (1.02x) | 持平 |

说明：`existsSync` 绝对值 55µs 明显高于常规（正常 <5µs），说明本机有强环境噪声（Defender 实时扫描）。因此**绝对值只作参考，判断依据是同一进程内交替对比的 ratio**。即便如此，`readdir` 非递归慢 1.8–2.5 倍、`readFile` 慢 18% 的差距远超噪声可解释范围。

## 四、为什么“更快”没落在我们的用法上

仓库 `fs` 调用分布（220 个文件）：

- 高频且都是**小操作**：`writeFile` 369、`readFile` 289、`mkdir` 243、`existsSync` 207、`rm` 144、`stat` 90、`readdir` 68。
- 唯一被这些库大幅加速的“递归遍历”，仓库里**一处都没有**：没有任何 `readdir({ recursive: true })`；需要遍历的地方（`SkillService`、`SessionStore`、`FileTools`、`assetChecker` 等 10+ 处）都是**逐层 `readdir` + `isDirectory()` 手写递归**——而这正是两者都**比 Node 慢**的 API 形态。
- 真正的大规模文件检索早就走 `ripgrep`（`file:search` / `search_in_files`），不是 `fs` 遍历。

结论：换库等于把 90% 的调用从“持平”推到“慢 10–150%”，只为换一个仓库没用到的能力。

## 五、如果仍想提速，正确的落点在哪

不建议全局替换，建议**只在确有大目录遍历的调用点做定向优化**：

1. 找到真实的“深目录全量遍历”场景（当前没有；若将来要索引整个工作区），在那个函数内部用 `@vooya/fs` 的 `readdir({ recursive: true })` 或 `scan`，**其余代码继续用 `node:fs`**。实测该场景 5.3–6.0x 提速，值得。
2. 大文件复制/移动：`copyFileSync`/`cpSync` 本次实测**没有收益**（rush 慢 32%、vooya 持平），不要换。
3. 搜索类需求继续用 `ripgrep`，那是量级差异（`--files` 11063 文件 0.19s）。

## 六、如果坚持要替换，成本与风险清单

- 必须保留 `node:fs` 给 `promises` 与流（21 处流 + 134 处 promises），**变成双库并存**，代码里要维护两套语义。
- `rush-fs` 必须手工补装 `@rush-fs/rush-fs-win32-x64-msvc`（主包 optional 依赖名写错，开箱必坏）；`@vooya/fs` 安装正常。
- 原生 `.node` 需要随包分发并注入模块解析路径（打包侧要改 `agentWorkerModulePaths.cjs` 与 `electron-builder.yml` 的 unpack 规则），离线部署要求同步更新。
- 错误码差异（`GenericFailure` vs `ENOENT`）必须在每个 `catch` 里做映射，否则“文件不存在”语义漂移。
- 引入的库是个人维护、0 dependents、`rush-fs` 已 deprecated，长期维护风险需自担。

## 七、本轮性质与验证边界

- 本轮为**评估 + 实测**，**未修改仓库任何代码、未新增依赖到工程**（库只装在临时目录 `%TEMP%\rushfs-probe`），因此不需要重跑服务端回归与重打包。
- 若后续决定定向替换，需要补：受影响函数的行为回归 + 打包探针（原生 `.node` 存在性与可加载）+ 离线部署验证。
- 未覆盖：Linux/macOS 平台包表现、`@vooya/fs` 的 `scan`/`glob` 具体语义、超大数据集（>10 万文件）下的稳定性。

## 八、证据位置

- 基准与对照脚本：`C:\Users\zhang\AppData\Local\Temp\rushfs-probe\bench3.cjs`（本轮结论以此为准；`bench.cjs`/`bench2.cjs` 为前两轮，已废弃）
- 库版本与元数据：`npm view rush-fs` / `npm view @vooya/fs`（2026-12-11 实查）
- 官方定位与自测数据：`https://www.npmjs.com/package/rush-fs`（含“not intended to make every node:fs call faster”与 benchmark 表）