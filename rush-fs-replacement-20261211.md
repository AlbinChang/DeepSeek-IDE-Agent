# 底层 fs 替换为 rush-fs（2026-12-11）

## 任务要求

### 用户原始 QUERY

> rush-fs 的性能更强，底层用rush-fs库替换fs，并设计测试案例验证，确保没有功能性能问题

### 明确调整

无。

### 需求清单

- r1（must）：核实 `rush-fs` 的真实存在性、版本、许可证、维护状态与 API 兼容性；不凭名称或印象假定其能力。
- r2（must）：若确为 `node:fs` 的可行替代，按仓库实际用法（异步/同步、`fs.promises`、流、`fs.watch`、`constants` 等）评估替换范围与语义差异。
- r3（must）：设计并运行功能测试与性能基准，用实测数据而非库方宣称来判断“是否更快”。
- r4（must）：替换不得改变既有行为契约（错误码、路径语义、符号链接/边界处理），不得放宽既有测试断言。
- r5（must）：若核实结论为该库不存在或不适用，如实说明并给出替代方案，不进行无依据替换。
- r6（must）：不创建 Git 提交，保留用户既有未提交改动。

## 环境理解

- 工程根 `D:\web-ide-agent`，pnpm workspace（client / server / electron），Windows + git-bash，Node v22.22.3（内置 `node:fs` 已含 libuv 线程池）。
- `fs` 使用面很广：server 工具层（文件读写/搜索/文档转换）、electron 主进程 IPC（file-handlers）、打包脚本、client 侧（多为浏览器无法用 fs）。
- 上一轮刚完成 Blender 阶段 0/1 改造，生产包已重建（探针 34/34），本轮改动若涉及 server 需重新构建与回归。

## 规划及进度

### 当前计划

- [ ] T1 核实 rush-fs：npm 实查（版本/许可证/依赖/发布者/维护）+ 联网检索其机制与兼容性。
- [ ] T2 统计仓库内 `fs` 实际用法分布（同步/异步/流/watch/constants），确定可替换范围与风险点。
- [ ] T3 若适用：做替换 + 功能测试 + 性能基准（同负载对比）。
- [ ] T4 若不适用：给出证据与替代建议。
- [ ] T5 交付结论与验证报告。

### 未解决项与下一步

- 待核：rush-fs 是否为真实 npm 包；是否为 `fs` 的 drop-in 替代；是否有原生依赖（影响 Electron 打包与离线部署）。

## 关键证据及证据分析

### T1 rush-fs 现状（npm 实查 + 官方文档，2026-12-11）

- `rush-fs@0.0.5`（MIT，Rust/napi-rs，个人维护者 seriohhhh，0 dependents，9–10 个月前发布）。
- 已**改名并弃用**：作者把它迁到 `@vooya/fs`（Rust crate `vooya_fs`，二进制 `vooya-fs`）；`rush-fs` / `@rush-fs/core` 在 npm 上标记 deprecated。
- **定位已收回**：新文档明确 “It is not intended to make every node:fs call faster. Tiny operations such as existsSync are normally best left to Node.”，并改称 “boundary-first batch engine”（聚焦大批量目录遍历 / glob / 递归 copy/remove）。
- 官方基准（自行公布，AMD/Apple 环境）：递归 readdir ~30k 条目 12x、glob 17–70x、cp/rm 多线程 1.75–2.6x；但 **existsSync 反而慢 3x（444ns → 1.34µs）**，单文件 stat/readFile/writeFile 持平。（表略）
- **Node 版本硬约束**：`@vooya/fs` 要求 Node ≥ 22；`rush-fs@0.0.5` 支持 Node 18+。

### 仓库 fs 使用面（粗统，待按 API 精度复核）

220 个文件引入 fs（server 170 / electron 14 / scripts 36 / client 0）。出现次数：writeFile 369、readFile 289、existsSync 207、mkdir 243、rm 144、readdir 68、fs.promises 134、stat 90、rename 53、realpath 20、createWriteStream 14、createReadStream 7、symlink 8、lstat 2、readlink 1；`fs.watch` 0。

**关键矛盾**：仓库里最高频的 `existsSync`（207 处，多在热路径小判断）正是 rush-fs 官方承认**比 Node 慢**的 API；而能获益的递归遍历/批量删除在本仓库多为小目录/单文件场景。因此“全仓替换 fs”按官方数据看大概率**整体变慢**，不能无验证执行。

### 硬事实（实测，2026-12-11）

- **【已纠正】生产运行时是 Node v22.21.1**（用户 2026-12-11 11:20 确认）。注：本机 `electron/release/win-unpacked/DeepSeek IDE Agent.exe` 带 `ELECTRON_RUN_AS_NODE=1` 实测为 Node 20.18.3（Electron 33.4.11，ABI 130）——说明生产并未用 Electron 内置 Node 跑服务端，而是独立 Node 22.21.1。根据该纠正，`@vooya/fs`（Node ≥22）**从不可用变为可用候选**，必须纳入对比。
- `rush-fs@0.0.5` 的 optionalDependencies 写的是**不存在的包名**（`rush-fs-win32-x64-msvc`，npm 404），实际平台包在 scope 下（`@rush-fs/rush-fs-win32-x64-msvc`）→ **开箱安装即 `Cannot find native binding`**，必须手工补装平台包。
- 手工补装后，`rush-fs@0.0.5` 与 `@rush-fs/core@0.1.1` 在 **Node 22 与 Electron Node 20 下都能加载**（napi 稳定 ABI）。
- 两者均导出 **52 个 API**，**都没有 `promises`，也没有 `createReadStream` / `createWriteStream` / `watch` / `constants`**（`rush.createWriteStream` 实测抛 `TypeError`）。
- 仓库对应缺口：`fs.promises` **134 处**、`createReadStream` 7 处、`createWriteStream` 14 处 → **全仓替换必然大面积崩溃**。

### 第一轮基准（Node 22，绝对值受 Defender 污染，仅作参考）

existsSync 45–46µs（rush） vs 55µs（node）；readdir 非递归 **rush 慢 2.2x**；readdir 递归 **rush 快 4.46x**；writeFile 小文件 rush 慢 12%；cpSync 递归 rush 慢 32%；rmSync 递归 1.11x 快。
绝对值 55µs 明显异常（正常 <5µs）→ 已改用整批计时 + 交替取中位重测（`bench2.cjs`），并把 Electron Node 20 纳入对比。

### 最终实测（`bench3.cjs`，node/rush/vooya 交替 3 轮取中位，2026-12-11）

**功能面向（决定性）**
- `rush-fs` 缺失文件错误码 = **`GenericFailure`**（不是 `ENOENT`）；`@vooya/fs` = `ENOENT`。仓库多处依赖 `err.code === 'ENOENT'`。
- 两者均无 `promises`、无 `createReadStream`/`createWriteStream`（`rush.createWriteStream` 实测 TypeError）。
- 其余对照（readFile utf8/Buffer、readdir withFileTypes、stat、mkdir 幂等、rm force、symlink/lstat/realpath）均一致。

**性能（ratio = node ÷ 库，>1 表示库更快）**
- existsSync：rush 1.19 / vooya 1.20（略快）
- readdir 非递归 server/src：rush **0.55** / vooya **0.40**（明显更慢）
- readdir 800 项平目录：rush 0.57 / vooya 0.25（明显更慢）
- readdir 递归：rush **5.25** / vooya **5.96**（大幅更快，但仓库无此用法）
- readFile 小文件：rush 0.82 / vooya 0.83（慢 18%）
- writeFile 小文件：rush 0.88 / vooya 1.02
- rmSync 递归 1000 文件：rush 0.95 / vooya 1.02（持平）

**仓库落点核实**：无任何 `readdir({recursive:true})`；需遍历的 10+ 处（SkillService / SessionStore / FileTools / assetChecker 等）均为逐层 readdir + isDirectory 手写递归，正好是两者更慢的形态。大规模检索已走 ripgrep。

### 结论（已交付）

**不建议替换**：API 缺口（134 处 promises + 21 处流）与错误码语义是硬伤，且实测在使用分布上总体变慢。若将来出现真实的大目录全量遍历场景，只在该调用点定向使用 `@vooya/fs` 的 recursive/scan（实测 5–6x）。
报告：`fs-library-replacement-evaluation-report-20261211.md`。

### 待核

- 未覆盖：Linux/macOS 平台包、vooya 的 scan/glob 具体语义、>10 万文件稳定性。
- 若后续定向替换：需补受影响函数回归 + 打包探针（原生 .node 可加载）+ 离线部署验证。

## 工具使用与问题反馈

- `rush-fs@0.0.5` 开箱即坏（optionalDependencies 包名写错，npm 404），需手工 `npm i @rush-fs/rush-fs-win32-x64-msvc@0.0.5` 才能加载；`@vooya/fs@0.1.2` 安装正常。
- 库只装在临时目录 `%TEMP%\rushfs-probe`（**未写入工程依赖**）；本轮**未修改仓库任何代码**，因此未跑服务端回归与重打包。
- 第一轮基准用 `gl.finish` 之外的常规计时得到 existsSync 55µs（异常偏高，Defender 噪声）→ 已改为整批计时 + 交替取中位，并以 ratio 作依据。

## 中间产物与文档

- 交付报告：`fs-library-replacement-evaluation-report-20261211.md`。
- 基准脚本（临时，不入库）：`%TEMP%\rushfs-probe\bench3.cjs`（结论以此为准）；`bench.cjs`/`bench2.cjs` 为前两轮，已废弃。