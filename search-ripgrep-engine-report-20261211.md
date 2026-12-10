# 文件内容检索底层切换 ripgrep 交付报告

日期：2026-12-11

## 结论

工作区内**全部文件内容检索**的底层执行已切换为 ripgrep（rg 15.0.0，随生产包分发，离线可用），上层调用代码零改动：编辑器搜索面板（`SearchPanel` → IPC `file:search`）与 Agent 工具 `search_in_files`（含历史别名 `search_files`）的入参、返回结构、错误码、目录/编码/二进制语义全部保持兼容。rg 不可用时自动回退原 JS 实现，不会失去检索能力。

生产包已重建并通过 **33/33** 离线自检，其中新增的 `resources:ripgrep` 检查会真实执行一次带负向 glob 的检索。

## 上层入口扫描结果

| 入口 | 位置 | 底层 |
| --- | --- | --- |
| 搜索面板 | `client/src/components/SearchPanel.tsx` → `electronBridge.searchFiles` → preload `file:search` | ripgrep（`--files` 文件名通道 + `-m 1` 内容首行通道） |
| Agent 工具 | `server/src/services/AgentService.ts` 注册 `search_in_files` → `FileTools.searchInFiles` | ripgrep（`--json` 文件级预筛 + 逐行复核） |
| Workflow 步骤 `call: tool` | 复用同一 Agent 工具注册表（`workflowToolPolicy` 白名单含 `search_in_files`） | 同上，自动继承 |
| 历史别名 `search_files` | `toolNames.ts` 别名表 | 同上，自动继承 |

扫描确认无其他文件内容检索实现：无 REST 检索路由、`fileTreeWorker` 无搜索、`scene3d/manifest.ts` 的 `includes` 属资产元数据过滤而非文件内容检索、`RuleService`/`SkillService` 仅读取固定路径。

## 架构

新增单一底层引擎 `server/src/utils/RipgrepSearch.ts`，职责收敛为：rg 二进制发现、进程启动、`--json` NDJSON 流式解析、超时/取消/早停、编码通道合并、稳定排序。

```
SearchPanel ─┐
             ├─→ RipgrepSearch ─→ rg.exe ─→ NDJSON ─→ 结果
search_in_files ┘        │
                         └─ 不可用/参数被拒 → 原 JS 实现（回退）
```

二进制发现顺序（均校验 PE/ELF 头，避免把 PATH 上的 shell 包装脚本当 rg）：`DUMATE_RIPGREP_PATH` → 打包副本 `<resources>/ripgrep/<platform>-<arch>/` → 仓库 `electron/resources/ripgrep/` → `node_modules/@vscode/ripgrep-*` → PATH。

### 关键语义对齐决策（均来自实测）

| 问题 | 实测结论 | 采用方案 |
| --- | --- | --- |
| 点目录白名单 | rg 无法「先 `!.*/` 排除再重新包含」（结果为空），故不能靠正向 glob 白名单 | `--hidden` + 仅下发枚举负向 glob（`SEARCH_SKIP_DIRS`、`AGENT_INTERNAL_DIRS`、`BINARY_EXTENSIONS`、锁文件），未知点目录由结果侧 `shouldSkipSearchDir` 复核 |
| 负向 glob 缺失的代价 | 无排除全仓扫描 99.3s（进入 node_modules/release） | 负向 glob 始终下发，禁止空排除 |
| `--max-filesize` | 仅对目录遍历生效，显式文件参数不受限 | 单文件目标在调用侧先判尺寸 |
| NUL 二进制 | rg 仍会给出 match 并回报 `binary_offset` | 结果侧 NUL 哨兵复核，等价「含 NUL 整文件跳过」 |
| 编码 | 默认通道对 GBK 只能字节命中（输出乱码）；`--encoding=gb18030` 可正确命中中文 | 非 ASCII 查询并行补一趟 gb18030，行文本以 `FileIO.decodeBuffer` 重读为准 |
| 正则 | 默认引擎拒绝 lookahead（rc=2）；`--auto-hybrid-regex` 可用；CRLF 行尾 `$` 需 `--crlf` | auto-hybrid + `--crlf`；rg 报错则整段回退 JS 正则，保留 `INVALID_REGEX` |
| 排序 | rg 并行输出顺序不稳定 | 结果按「目录段先于同层文件段」排序，复刻旧 walk 顺序，保证截断位置可复现 |

### 文本保真策略

rg 只用于**文件级预筛**；命中文件再用原有 `FileIO.decodeBuffer` 解码并逐行重跑原匹配谓词，因此 `text`、`isMatch`、`contextLines`、400 字截断、行号与旧实现逐字节一致（GBK/UTF-8/UTF-16/BOM 全部由既有解码器决定）。

## 兼容性矩阵

| 项 | 状态 |
| --- | --- |
| `file:search` 入参 `{pattern, root?, maxResults?}` | 不变 |
| `file:search` 返回 `{success, results:[{path,line,content}]}` | 不变（`line=0` + `[文件名匹配]` 前缀保留） |
| `search_in_files` 入参/返回 `{status,query,matchedFiles,scannedFiles,truncated,matches}` | 不变 |
| 错误码 `EMPTY_QUERY`/`PATH_SECURITY_VIOLATION`/`PATH_NOT_FOUND`/`INVALID_REGEX`/`INVALID_GLOB` | 不变（对拍逐字段验证） |
| 忽略目录、点目录白名单、Agent 内部目录 | 不变（专项测试 + 对拍） |
| 二进制扩展名、NUL、锁文件、256KB/2MB 尺寸上限 | 不变 |
| 大小写、glob、regex、contextLines、maxResults 截断 | 不变（对拍逐条相等） |
| `SEARCH_ABORTED`（新请求取代旧请求）、2.5s 预算 | 保留（rg 进程 kill） |
| 无 rg 环境 | 自动回退 JS 实现，行为与历史一致 |

## 测试与证据

| 验证项 | 结果 |
| --- | --- |
| 引擎专项 `RipgrepSearch.test.ts` | **8/8**：二进制发现、点目录/依赖目录过滤、大小写、`-m`、lookahead、CRLF 尾锚点、GBK 中文、早停截断、取消、排序、开关 |
| Agent 通道对拍 `FileTools.searchParity.test.ts` | **6/6**：rg 通道 vs JS 通道逐字段相等（9 组字面参数、4 组正则参数、中文/GBK、忽略与二进制语义、错误码、3000 文件性能） |
| 搜索面板 `ElectronFileHandlers.search.test.ts` | **7/7**：文件名优先、内容首行与 200 字裁剪、依赖/构建/锁文件排除、`.workflow` 保留、maxResults 与单字符、NUL 跳过、两通道结果一致、空 pattern |
| 既有用例 | `FileTools.test.ts` 35/35、`AgentSessionState.test.ts` 6/6 |
| Server 全量 | **163 文件 / 1554 通过 / 43 跳过**（无失败） |
| 类型检查 | `tsc --noEmit` 通过 |
| Electron 构建 | `build:main` 通过 |
| 生产打包自检 | **33/33 通过**（含 `resources:ripgrep → real search OK`） |

### 性能

| 场景 | 结果 |
| --- | --- |
| 本仓库带排除内容扫描（11063 文件） | 1.34s / 9 个命中文件（旧实现 2.5s 预算内只读 300 个候选文件，覆盖面更小） |
| 本仓库 `--files` 枚举 | 0.19s / 11063 文件 |
| 无排除对照 | 99.3s（证明负向 glob 是性能前提） |
| 3000 文件稀疏命中（rg vs JS 通道） | rg 通道更快（测试断言通过） |

## 生产产物

- 目录：`D:\web-ide-agent\electron\release\win-unpacked`
- 随包二进制：`resources/ripgrep/win32-x64/rg.exe`（5,429,760 B，附 `RIPGREP_NOTICE.txt` 含版本与 SHA256）
- `resources/.env` 不存在；部署时整目录复制

## 文件变更

**新增**
- `server/src/utils/RipgrepSearch.ts` —— 底层引擎
- `server/src/utils/RipgrepSearch.test.ts` —— 引擎专项
- `server/src/tools/FileTools.searchParity.test.ts` —— rg/JS 对拍
- `server/src/utils/ElectronFileHandlers.search.test.ts` —— 搜索面板专项
- `electron/scripts/copy-ripgrep.mjs` —— 二进制准备（含 PE/ELF 校验、NOTICE/SHA256）
- `electron/resources/ripgrep/win32-x64/rg.exe` —— 随包二进制（构建期生成，已 gitignore）
- `search-ripgrep-engine-20261211.md` / 本报告

**修改**
- `server/src/tools/FileTools.ts` —— `searchInFiles` 改为 rg 优先，原实现抽为 `searchInFilesViaJs` 回退
- `electron/src/main/ipc/file-handlers.ts` —— `file:search` 增加 rg 通道，原 BFS 保留回退；新增 `isSearchableByPanel` 结果侧复核
- `electron/package.json` —— `build:ripgrep`、`build`/`pack` 链路、`@vscode/ripgrep` devDependency
- `electron/electron-builder.yml` —— `extraResources: resources/ripgrep`
- `electron/scripts/package-probe.cjs` —— `resources:ripgrep` 检查
- `.gitignore` —— `electron/resources/ripgrep/`

未创建 Git 提交。

## 残余风险与已知限制（如实记录）

1. **`scannedFiles` 口径微调**：改为「rg 实际检索过的文件数」，可能大于旧实现「读过的文件数」；仅影响 `[search_in_files] files=N` 的诊断计数，不影响命中结果（对拍已逐条验证命中一致）。
2. **非 GBK 的旧编码**：GBK/GB18030 已覆盖；Big5/Shift-JIS/EUC-KR 等中文查询依赖 rg 默认 UTF-8 通道，可能漏检，此类文件需回退通道（设置 `DUMATE_RIPGREP_DISABLE=1`）或改用 UTF-8。
3. **极端大小写折叠**：rg `-i` 与 JS `toLowerCase()` 在罕见 Unicode 字符上折叠可能不同，可能导致文件级候选差异；逐行复核保证不会产生**错误文本**，但极端字符存在漏检可能。
4. **小规模检索的进程开销**：单次 rg 启动约 30–60ms，文件很少时相对 JS 无明显优势（稀疏命中、大仓库收益最大）。
5. **包体积**：随包 rg.exe 增加约 5.4MB。
6. **回退通道仍在**：为保证离线/异常环境可用，JS 实现被保留（非死代码），两条通道需长期保持语义一致——本次对拍测试即为该约束的守门用例。

## 复现命令

```bash
pnpm --dir server exec vitest run src/utils/RipgrepSearch.test.ts \
  src/tools/FileTools.searchParity.test.ts \
  src/utils/ElectronFileHandlers.search.test.ts
pnpm --dir server run typecheck
pnpm --dir server test
pnpm electron:pack        # 构建 + 打包 + 33 项离线自检
```