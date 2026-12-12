# PG 多表索引信息工具（pg_list_indexes）

## 任务要求

### 用户原始 QUERY
> pg工具，应该提供一个函数，支持Agent快速获取多个表的索引信息，方便Agent诊断SQL性能问题

### 明确调整
无

### 需求清单
- r1（must / content_quality + delivery）：在现有 PG 只读工具集中原地新增一个工具函数，一次调用即可获取**多个表**的索引信息，无需逐表调用 `pg_inspect`。
- r2（must / content_quality）：输出须支撑 SQL 性能诊断，而不只是索引定义罗列：至少包含索引列顺序、类型（btree/gin…）、唯一/主键/部分/表达式/是否有效、索引大小、使用统计（idx_scan）、表级 seq_scan vs idx_scan、表行数估算与统计新鲜度，并给出可执行的诊断提示。
- r3（must / delivery）：沿用现有 PG 体系（工具 schema → PgSessionService → Worker op → PgWorkerCore），只读与脱敏边界不变；工具登记进 Agent 注册、Workflow 只读白名单与完成声明白名单。
- r4（must / delivery）：补充单元测试与真实库 E2E（WSL2 PostgreSQL），同步 `pg-query` 技能与 `docs/pg-session-worker.md` 文档；原地修改、不提交 Git。

## 环境理解
- 代码位置：`server/src/pg/`（PgTools / PgSessionService / PgProcessClient / PgWorkerCore / pgProtocol / pgSqlGuard）。
- 现有 7 个工具：`pg_list_connections` / `pg_open_session` / `pg_list_sessions` / `pg_close_session` / `pg_query` / `pg_export_csv` / `pg_inspect`；`pg_inspect action=indexes` 只能按 schema 全量列索引，`action=table` 只能单表。
- 注册点：`server/src/services/AgentService.ts` 的 PgTools 循环；只读白名单 `server/src/workflow/workflowToolPolicy.ts`、`server/src/services/CompletionClaimGuard.ts`。
- 文档：`docs/pg-session-worker.md`、`server/src/config/skills/pg-query/SKILL.md`。
- 测试：Vitest；E2E `PgWorkerE2E.test.ts` 需 `PG_E2E=1`，本机 WSL2 PostgreSQL 端口 55432 由 `.temp/wsl-pg-e2e-setup.sh` 初始化。

## 规划及进度

### 当前计划
- [x] 需求与现状确认：现有工具/注册点/测试基线。
- [x] 实现 Worker 层 `indexes` op（多表解析、索引明细、统计、诊断 findings）与协议 op。
- [x] 实现服务层 `pg_list_indexes`（text/json 双模式、连接解析、错误脱敏）。
- [x] 工具定义与注册（AgentService、Workflow/CompletionClaim 白名单）。
- [x] 单测 + 真实库 E2E + typecheck。
- [x] 文档同步（pg-query 技能、pg-session-worker.md）。

### 未解决项与下一步
- 交付完成。残留两项环境性证据缺口，均已核实与被改代码无关：
  - E2E「错误密码被拒」用例因本地 WSL PG 的 `pg_hba.conf` 为 `trust`（错误密码也能登录）无法验证，其余 16 项 E2E 通过。
  - 全量回归 1779 项通过、1 项失败为 `DocumentProcessClient` 文档 Worker 偶发退出（`src/document` 单独复跑 28 项全通过）。

## 关键证据及证据分析
- `PgWorkerCore.inspect` 已有 `indexes`（schema 级）与 `describeTable`（单表）两条 SQL，但都不含列顺序、使用统计、大小与诊断，也无法一次覆盖多表。
- `PgTools.getDefinitions()` 为工具 schema 单一来源；`PgSessionService` 负责文本渲染与 `finalize` 超限落盘。
- `pg_query` 已有 `resultFormat: 'text' | 'json'` 先例，新工具沿用同模式以便 Workflow 消费。
- 实现落地：`pgProtocol.ts` 新增 `indexes` op；`pgSqlGuard.ts` 新增 `indexesTablesDefault/Max`（20/200）；`PgWorkerCore.indexes()` 四条只读查询（表清单 / 索引明细含 `pg_get_indexdef` 列拆分与 INCLUDE / `pg_stat_user_indexes` / `pg_stat_user_tables`）+ `computeIndexFindings()` 诊断；`PgSessionService.indexes()` text/JSON 双模式与 `finalize` 超限落盘；`PgTools` 定义 `pg_list_indexes`。
- 测试结果：`src/pg` 57 项通过（新增 Worker 5 项 + Service 2 项）；真实库 E2E 新增用例单跑通过（17 项中 16 通过、1 项环境性失败）；`tsc --noEmit` 无错误。
- 索引明细 SQL 用 `unnest(string_to_array(indkey::text,' ')::int2[]) WITH ORDINALITY` 拆列，`attnum=0` 回退 `pg_get_indexdef(indexrelid, k, true)` 覆盖表达式索引；`indnkeyatts/indnatts` 区分键列与 INCLUDE 列。
- 统计读取失败自动降级（`statsAvailable=false`），不阻断主结果，也不认定「索引未使用」。

## 工具使用与问题反馈
- WSL 路径必须写 `MSYS_NO_PATHCONV=1 wsl -d Ubuntu-24.04 -e bash /mnt/...`，否则 git-bash 会把 `/mnt/d/...` 误转为本地路径。
- WSL2 PostgreSQL 18.6 由 `.temp/wsl-pg-e2e-setup.sh` 启动于 127.0.0.1:55432（crm / app / crm_ro / 500 用户 / 5000 订单），认证为 `trust`，因此错误密码也能登录。
- E2E 依赖 `electron/dist/workers/pgWorker.cjs`：改动 Worker 后必须 `node electron/scripts/build-pg-worker.mjs` 重建，否则测的是旧 bundle。
- 全量 `vitest run` 中 `DocumentProcessClient` 文档 Worker 偶发退出，`src/document` 单独复跑 28 项全部通过，与本次 PG 改动无关。

## 中间产物与文档
- `electron/dist/workers/pgWorker.cjs`：重建后的 PG Worker bundle（含 `indexes` op），供 E2E 与生产包使用。
- 文档已同步：`docs/pg-session-worker.md`（架构图、8 个原子工具、工具表、示例与索引诊断定位）、`server/src/config/skills/pg-query/SKILL.md`（选工具表、第 7 节索引与慢查询诊断）。