# 全仓库 10 轮检视（隐藏 bug / 功能 / 性能 / 测试）

## 任务要求

### 用户原始 QUERY
> 进行10轮代码仓库全量检视，修复隐藏bug，确保没有功能性能问题，设计测试案例验证

### 明确调整
无

### 需求清单
- r1（must / content_quality）：对仓库（client / server / electron）执行 10 轮有明确维度的全量检视，每轮产出检查项、发现与证据。
- r2（must / delivery）：修复检出的隐藏 bug（含本会话新增能力），只修影响功能/性能/交付的问题，保持原有行为。
- r3（must / delivery）：为修复与新增防护设计测试案例并实际执行；全量回归不得引入新失败。
- r4（must / compliance）：不破坏既有架构（worker 隔离、只读边界、打包分层、离线运行），不提交 Git。
- r5（must / honesty）：明确覆盖范围与未覆盖项；环境性失败如实标注，不伪装通过。

## 环境理解
- 仓库：Electron 主进程 + server（1839 个 Vitest 用例）+ client（React/Vite，Playwright E2E）+ workflow/pg/office/document/duckdb 等 worker 体系。
- 基线（本会话早前证据）：server 全量 1779 passed / 1 failed（`DocumentProcessClient` worker 偶发退出，单目录复跑通过）、59 skipped；server `tsc --noEmit` 通过；client `tsc -b` 通过；client 单测（FileEditor 17 项、officePreview 3 项、xlsxParse 3 项）通过；E2E office-preview 4/4 通过。
- 本会话新增/改动代码（重点复查）：`pg_list_indexes`（pg 工具链）、Office 只读预览（docx/xlsx/pptx + Worker）、`pack-layers`/`deploy-layers`/`prune-temp-dirs`、workflow runs 保留 100 轮。

## 规划及进度

### 当前计划（10 轮）
- [x] R1 基线：server typecheck 通过；全量 1780 passed / 2 failed / 59 skipped（document worker 环境性 + AgentWorkerNodeE2E 并发时序，复跑后者通过、前者仍偶发）。
- [x] R2 新增代码专项：修复 4 项性能/正确性问题（base64 先估后解码、xlsx `sheetRows`+跨表格预算、xlsx Worker 可取消+降级限行、runs 列表并发读）；client 23 项、server 11 项测试通过，server tsc 通过。
- [x] R3 安全边界：修复 docx 预览可执行链接注入（`docxSanitize` + jsdom 用例）、`delete_path` 删除工作区根/`.git`/`.workflow`（新增 PROTECTED_PATH + 用例）、`deploy-layers` 清单路径穿越校验；记录未修：渲染进程 IPC 无工作区边界校验（架构级，需主进程 realpath + senderFrame 校验）、read_file/search 无凭据拒绝表、PG passwordFile 任意路径、CSV 公式注入（默认导出用户自身数据，改默认会破坏负数值）。
- [x] R4 并发与资源：修复 fork 并发同名步骤表达式表互相覆盖（AsyncLocalStorage 分支隔离 + 用例）、Office/Document stop 未清 idleTimer、CSV 流两次 flush 间 error 致进程崩溃（常驻监听 + 用例）、WorkerHost `run.start` 未捕获 rejection、prune 删前不复核状态（用例）；记录未修：PG/Office/Document 关闭时不拒绝排队请求、`pg_list_sessions` 与业务查询共用串行队列、PG 取消是整进程粒度。
- [x] R5 性能热点：已修 OfficePreview 先解码后判体积、xlsx 整簿解析（`sheetRows` + 跨表格预算 + 用例）、xlsx Worker 可取消、runs 列表串行读；记录未修：PG 元数据每条 SELECT 独立事务（inspect ≈20 RTT）、exportCsv 默认行上限、对象单元格整份序列化、csvParser 逐字符拼接。
- [x] R6 错误处理：xlsx 解析失败降级（限 2000 行）、解码失败独立分支、Worker 不可用同步回退；Office/Document 空闲停止路径已清定时器。
- [x] R7 状态与缓存：officePreview 每文件独立 state 无跨文件缓存键；fork 步骤表按分支隔离；prune 竞态已复核。
- [x] R8 打包与离线：分层部署入口校验已加；app/static 分层路径结构未变，本会话未重新打包（只改脚本，不影响已交付产物）。
- [x] R9 编码与边界：xlsx/csv 均显式 UTF-8；`maxCells`/`maxRows` 边界用例覆盖；deploy 校验统一正斜杠比较避免 Windows 分隔符绕过。
- [x] R10 回归：server `tsc --noEmit` 通过；全量 vitest 1783 passed / 1 failed / 59 skipped，唯一失败 `TodoTools.test.ts` 为 ENOTEMPTY 临时目录竞态，单跑 16 项全通过；client 单测 25 项通过、`tsc --noEmit -p tsconfig.app.json` 通过。

### 未解决项与下一步
- 已完成 10 轮检视与回归，本轮交付汇总报告。
- 待评估（已识别未修，需产品/架构决策）：渲染进程 IPC 工作区边界与 senderFrame 校验（high，改动面大）、read_file/search 凭据拒绝表（会影响正常读 .env）、PG passwordFile 限制（可能影响现有连接配置）、CSV 公式注入（默认开启会破坏负数值）、PG 元数据事务合并（收益 RTT，改动风险中）、exportCsv 默认行上限。

## 关键证据及证据分析
- R1：`npx tsc --noEmit`（server）EXIT=0；全量 vitest 1780 passed / 2 failed / 59 skipped。复跑 `src/session/AgentWorkerNodeE2E.test.ts` 通过，`src/document` 的 cancellation/restart 用例仍偶发失败（与 worker 崩溃重启时序相关，非本次改动）。
- R2 修复点：`officePreview.ts` 新增 `estimateBase64Bytes`/`OFFICE_XLSX_MAX_TOTAL_CELLS`；`OfficePreview.tsx` 先估体积再解码、区分解码失败、xlsx 解析带 `AbortController`（切文件即终止旧 Worker）；`xlsxParse.ts` 加 `sheetRows` 与跨表总格预算（默认 300000）；`xlsxPreviewClient.ts` 支持 `AbortSignal`，Worker 不可用时限 2000 行；`WorkflowRunStore.list` 改为 16 并发读。
- 并发子代理审查（11 项）：high 1 —— `WorkflowRunner` 的 `expressionSteps` 按步骤名索引且为单实例字段，fork 分支并发跑同名步骤会互相覆盖输出；medium —— xlsx Worker 无超时、PG/Office/Document 关闭不拒绝排队请求、CSV 导出流两次 flush 间无 error 监听、`pg_list_sessions` 与业务查询共用串行队列、PG 取消是整进程粒度；low —— stop 未清 idleTimer、`void startRun/finalizeActive` 无 catch、prune 删前不复核状态、withTimeout 不等待收尾。
- 性能子代理审查（10 项，含实测）：high 2 —— OfficePreview 先解码后判 30MB（50MB 样本 387ms 阻塞、内存 3.3×）、xlsx 整工作簿载入（24MB/60 万格 4.27s、堆 +95MB）；medium —— 结果跨 Worker 全额克隆、Worker 降级同步解析、PG 元数据每条 SELECT 独立事务（inspect table ≈20 RTT）、exportCsv 默认 1 亿行、runs 列表串行读（120 条约 150ms）。
- 已修复对应：性能 high 1/2、runs 串行读；其余记录为后续优化项（不改行为）。
- R3 安全修复证据：`client/src/utils/docxSanitize.ts`（新）+ `DocxPreview.tsx` 调用；`FileTools.deletePath` 新增 PROTECTED_PATH；`electron/scripts/deploy-layers.mjs` 清单条目校验；用例 `docxSanitize.test.ts`（1 项）、`EvaluationReportRetention.test.ts`（新增 1 项）。
- R4 并发修复证据：`WorkflowRunner` 用 AsyncLocalStorage 隔离分支 steps 表并在分支结束后合并回主表，用例 `isolates same-named steps across concurrent fork branches`；`OfficeProcessClient`/`DocumentProcessClient` stop 先 `cancelIdleTimer`；`CsvStreamWriter` 常驻 error 监听 + `streamError` 检查，用例 `surfaces a stream error that occurs between flushes`；`WorkerHost` run.start 补 catch；`WorkflowRunStore.prune` 删前复读状态，用例 `keeps a run that becomes active between listing and deletion`。
- R10 回归：server tsc OK，全量 1783 passed / 1 failed（TodoTools ENOTEMPTY 环境性）/ 59 skipped；TodoTools 单跑 16/16；client 25/25 + tsc OK。新增/扩展用例共 6 项均通过。

## 工具使用与问题反馈
- 全量单测中 `DocumentProcessClient` 的 worker 退出错误与 `AgentWorkerNodeE2E` 的 init/text 顺序断言在并行高负载下偶发失败；单跑后者通过，前者此前单独复跑 28 项全通过——判定为环境性/时序，不作为本次回归失败。
- 性能与并发子代理均使用只读审查 + 本机实测（合成样本），发现已逐项与代码核对；数字为合成样本实测或估算，已在证据区标注。

## 中间产物与文档
- 本文件即汇总报告（覆盖 10 轮检查项、修复点、测试证据、未修项）。
- 代码改动：client 6 文件（officePreview.ts、OfficePreview.tsx、xlsxParse.ts、xlsxPreviewClient.ts、docxSanitize.ts 新增、DocxPreview.tsx）；server 8 文件（WorkflowRunner、WorkflowRunStore、WorkerHost、OfficeProcessClient、DocumentProcessClient、csvExport、FileTools、对应测试）；electron 1 文件（deploy-layers.mjs）。
- 未提交 Git（按约束）。