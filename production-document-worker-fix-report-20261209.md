# 生产环境 PDF 转 Markdown 失败修复报告

- 日期：2026-12-09
- 工程根目录：`D:\web-ide-agent`
- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`
- 结论：已修复、已重打包、已通过生产探针和真实 Agent 工具链路验证。未创建 Git 提交。

## 1. 故障现象

生产环境调用 `document_to_markdown` 转换 PDF 时失败，界面错误为：

> 文档 Worker 在就绪前退出。

失败发生在 Document Worker 发出 `ready` 握手前，与 PDF 内容无关。

## 2. 根因

`documentWorker.cjs` 在启动早期静态加载 `docling.rs`：

- 旧 bundle 顶层存在 `require("docling.rs")`；
- `docling.rs` 的 `index.js` 顶层加载 `native.js`；
- `native.js` 继续加载 `docling-rs.win32-x64-msvc.node`；
- 该 `.node` 文件依赖 Windows 原生运行库：`DirectML.dll`、`msvcp140.dll`、`msvcp140_1.dll`、`vcruntime140.dll`、`vcruntime140_1.dll`。

原生产包只包含 `docling.rs` 的 JS 与 `.node`，没有随包分发上述 Windows 运行库。开发机 System32 已有这些 DLL，因此本机探针容易通过；目标生产机缺少任一 DLL 时，Worker 会在 `ready` 前直接退出，Agent 侧只能看到“文档 Worker 在就绪前退出”。

隔离复现也验证了加载位置：把无效的 DirectML/VC DLL 放到 docling `.node` 同目录，`docling.rs` 立即加载失败并报告 `is not a valid Win32 application`。

## 3. 修复内容

### 3.1 延迟加载 docling.rs

修改 `server/src/document/documentConversion.ts`：

- 移除顶层 `import ... from 'docling.rs'`；
- 改为实际转换时动态加载；
- 原生模块加载失败时包装为结构化 `MODEL_DEPENDENCIES_MISSING` 错误，并携带堆栈；
- Worker `ready` 握手不再依赖原生模块和 Windows 运行库。

### 3.2 随生产包分发 x64 原生运行库

新增 `electron/scripts/after-pack-document-runtime.cjs`：

- 从 `electron/resources/document-runtime/win-x64` 复制运行库；
- 目标位置为 `resources/app.asar.unpacked/node_modules/docling.rs-win32-x64-msvc`，与 docling `.node` 同目录；
- 校验 `.node` 和 DLL 均为有效 PE，且 machine 为 `0x8664`（x64）；
- 随包复制 DirectML 许可证与第三方声明。

随包 DLL：

| 文件 | 来源/版本 | 大小 |
| --- | --- | ---: |
| `DirectML.dll` | Microsoft.AI.DirectML 1.15.4，x64 | 18,527,776 bytes |
| `msvcp140.dll` | Visual C++ Redistributable，x64 | 575,568 bytes |
| `msvcp140_1.dll` | Visual C++ Redistributable，x64 | 35,920 bytes |
| `vcruntime140.dll` | Visual C++ Redistributable，x64 | 120,400 bytes |
| `vcruntime140_1.dll` | Visual C++ Redistributable，x64 | 49,776 bytes |

### 3.3 打包配置与回归探针

- `electron/electron-builder.yml` 注册 `afterPack: scripts/after-pack-document-runtime.cjs`；
- `electron/scripts/package-probe.cjs` 新增 `resources:docling-runtime` 检查；
- 探针会确认 6 个 x64 原生/运行库文件与 docling `.node` 同目录，防止未来构建机再次漏包。

## 4. 验证结果

### 4.1 构建与静态检查

- `pnpm --dir electron run build:document-worker`：通过；
- 新 `documentWorker.cjs` 无顶层 `require("docling.rs")`，动态加载位于转换路径；
- `pnpm --dir server run typecheck`：通过；
- `node --check` 校验新增 hook 与探针脚本：通过。

### 4.2 专项回归测试

`vitest` 文档专项：

- 5 个测试文件全部通过；
- 21/21 测试通过；
- 覆盖真实 PDF quality/fast、DOCX、PPTX、双栏阅读顺序、会话隔离、超时恢复、崩溃重启、队列上限和路径解析。

### 4.3 生产包探针

`pnpm --dir electron run pack` 成功。生产自检 25/25 通过，包括：

- `resources:docling-runtime`：6 个 x64 native/runtime 文件随包；
- `native:docling-rs`：N-API 加载和最小转换成功；
- `runtime:document-worker`：中性 cwd 下 NDJSON ready/ping 成功；
- `runtime:document-pdf-quality-offline`：离线 PDF quality 转换成功，8 headings、5 table rows、1265ms；
- sharp、node-pty、DuckDB、Office、PG、ESB、TypeScript、浏览器等既有生产探针继续通过。

### 4.4 真实 Agent 工具链路

使用 Electron `utilityProcess` 启动本次生产包的 `resources/workers/agentWorker.cjs`，发送 `init` 后执行 `tool:execute(document_to_markdown)`：

- 初始化成功；
- PDF quality 转换成功；
- 输出 1304 bytes，8 headings，5 table rows，耗时 1258ms；
- 输出 Markdown 文件真实落盘；
- Agent worker 正常退出。

## 5. 当前生产包

- 入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`
- 可执行文件时间：2026-12-09 18:44:23
- `resources/app.asar` 时间：2026-12-09 18:44:21
- `resources/workers/documentWorker.cjs` 时间：2026-12-09 18:41:53
- `resources/.env`：不存在，符合“密钥只放在 userData/.env”的部署要求。

## 6. 部署要求

1. 必须整目录复制新的 `electron\release\win-unpacked`，不能只复制 `DeepSeek IDE Agent.exe`。
2. 保留或重新配置目标机 Electron `app.getPath('userData')` 下的 `.env`；安装包/生产目录内不得放入 `.env`。
3. 不要求目标机预先安装 docling 模型、Node.js 或开发机依赖；PDF 模型和 Windows 运行库均已随包。
4. 本次修复未创建 Git 提交，保留用户现有未提交改动。

## 7. 证据定位

- 修复说明：`production-document-worker-fix-report-20261209.md`
- 过程与证据文档：`production-document-worker-failure-20261209.md`
- 运行库复制 hook：`electron/scripts/after-pack-document-runtime.cjs`
- 延迟加载实现：`server/src/document/documentConversion.ts`
- 打包探针：`electron/scripts/package-probe.cjs`
