# PostgreSQL 只读会话 Worker 体系

> 目标：模型只能通过 `pg_*` 工具对 PostgreSQL 做**只读查询**；连接凭据、连接对象、会话生命周期全部由后台 Worker 进程托管。
>
> 第一次接入请先看新用户配置指南：[pg-config-guide.md](./pg-config-guide.md)。

## 1. 架构

```
模型 / Workflow
   │  pg_list_connections / pg_open_session / pg_query / pg_export_csv / pg_inspect / pg_list_indexes / pg_list_sessions / pg_close_session
   ▼
PgTools            server/src/pg/PgTools.ts            工具 schema（8 个原子工具）
   ▼
PgSessionService   server/src/pg/PgSessionService.ts   配置解析、结果压缩、SQLSTATE 翻译、超限落盘
   ▼
PgProcessClient    server/src/pg/PgProcessClient.ts    会话管理器（单例）：每连接 1 个 Worker、空闲回收、保活、崩溃重启
   ▼  NDJSON over stdio
pgWorkerMain       server/src/pg/pgWorkerMain.ts       独立进程入口：ready 握手、超时中断、优雅退出
   ▼
PgWorkerCore       server/src/pg/PgWorkerCore.ts       唯一持有 pg.Client 的地方：三层只读、限行、结构探查
   ▼
PostgreSQL
```

设计要点：

- **进程隔离**：数据库连接只存在于 Worker 子进程；主进程崩溃/重启不影响直连，Worker 崩溃只需重连。
- **每条连接一个会话**：`workspaceRoot + connection.id` 唯一确定一个 Worker，同一时刻只跑一条请求（pg 单连接串行）。
- **无状态化调用**：`pg_query` 会话不存在时会自动打开；“打开/关闭”只是显式控制生命周期的便捷入口。
- **纯 Node 生态**：`pg`（node-postgres）是唯一新增运行时依赖，随 Worker bundle 一起打包，打包后无需额外 node_modules。

## 2. 配置文档

### 2.1 查找顺序

| 优先级 | 路径 | 用途 |
| --- | --- | --- |
| 1 | `$PG_CONFIG_PATH` | 显式指定（可放在工作区外，适合共享/集中的凭据管理） |
| 2 | `<workspace>/.pg/pg-connections.json` | **推荐**：工作区私有，已加入 `.gitignore` 与索引忽略 |
| 3 | `<workspace>/pg-connections.json` | 兼容已有文档习惯（同样已加入 `.gitignore`） |
| 4 | `~/.deepseek-ide-agent/pg-connections.json` | 用户级默认配置 |

配置文件按 `mtime` 热加载：改完配置无需重启，下一次工具调用即生效（改密码后用 `pg_open_session { force: true }` 重建会话）。

### 2.2 格式

```json
{
  "version": 1,
  "connections": [
    {
      "id": "crm-prod",
      "name": "CRM 生产库（只读）",
      "description": "仅授权 app schema 的 SELECT",
      "host": "10.0.0.12",
      "port": 5432,
      "database": "crm",
      "schema": "app",
      "user": "crm_ro",
      "password": "${CRM_DB_PASSWORD}",
      "ssl": "require",
      "maxRows": 200,
      "statementTimeoutMs": 30000
    }
  ]
}
```

- 顶层支持 `{ "connections": [...] }`、裸数组、或“单连接对象”（对象里直接写 `host`/`database`）。
- `ip` / `dbname` / `db` / `username` 是 `host` / `database` / `user` 的别名。
- `id` 省略时由 `database` 生成；`id` 与 `name` 不区分大小写唯一。

| 字段 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `id` | 否 | 由 database 生成 | 连接句柄（字母/数字/`.``_`/`-`，≤64） |
| `host` / `ip` | ✅ | — | 主机名或 IP |
| `port` | 否 | `5432` | 1–65535 |
| `database` / `dbname` | ✅ | — | 库名 |
| `schema` | 否 | `public` | 默认 `search_path`；必须是合法标识符 |
| `user` | ✅ | — | 登录用户（强烈建议只读角色） |
| `password` | 否 | — | 明文或 `${ENV_VAR}`；省略时依赖 `.pgpass` / trust / peer |
| `passwordEnv` | 否 | — | 直接指定环境变量名（与 `password`/`passwordFile` 互斥） |
| `passwordFile` | 否 | — | 从文件读取密码（首行） |
| `ssl` | 否 | `prefer` | `disable` / `prefer` / `require` / `verify-ca` / `verify-full` / 布尔 / `{rejectUnauthorized,ca,cert,key}` |
| `maxRows` | 否 | `200` | 默认返回行数上限（≤5000） |
| `statementTimeoutMs` | 否 | `30000` | 服务端语句超时（≤300000） |
| `connectTimeoutMs` | 否 | `8000` | 连接超时 |
| `applicationName` | 否 | `deepseek-ide-agent` | 出现在 `pg_stat_activity` |

> `ssl: true` 等价于 `require`（加密但不校验证书）；需要校验证书请用 `verify-full` 或 `{ "rejectUnauthorized": true }`。

### 2.3 凭据安全

1. **优先 `${ENV_VAR}` / `passwordEnv` / `passwordFile`**，配置文件里不落明文。
2. `.pg/` 与 `.pg-connections.json` 已在 `.gitignore` 中；`.pg/` 同时被文件搜索/文件树忽略，模型不会把配置当普通文件扫出来。
3. 工具输出、日志、错误信息统一经 `redactSecrets()` 处理；`pg_list_connections` 只报告“密码已配置/未配置”。
4. 数据库侧请使用**只读角色**（这是最终边界）：

```sql
CREATE ROLE crm_ro LOGIN PASSWORD '***';
GRANT CONNECT ON DATABASE crm TO crm_ro;
GRANT USAGE ON SCHEMA app TO crm_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA app TO crm_ro;
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO crm_ro;
```

## 3. 只读保障（四层）

| 层 | 位置 | 机制 | 作用 |
| --- | --- | --- | --- |
| 1 | 工具层 + Worker 层 | `pgSqlGuard.assertReadOnlySql()` | 单条语句；首关键字白名单（`select/with/values/table/explain/show`）；拒绝 DML/DDL/事务控制/`SELECT INTO`/`FOR UPDATE`；拒绝 `pg_read_file`、`lo_*`、`dblink*`、`set_config`、`nextval`、`query_to_xml` 等副作用函数 |
| 2 | 连接建立时 | `SET default_transaction_read_only = on` + `SHOW` 校验 | 会话级默认只读，任何漏网写语句都会被 PG 拒绝 |
| 3 | 每条查询 | `BEGIN TRANSACTION READ ONLY` → `SET LOCAL statement_timeout` → 查询 → `ROLLBACK`，并校验 `SHOW transaction_read_only = on` | 语句级硬保证：写函数/写 CTE 也会报 `25006` |
| 4 | 数据库角色 | 只读账号 + 最小授权 | 即使前 3 层全部被绕过，也没有写权限 |

另外：

- **限行**：`SELECT/WITH/VALUES/TABLE` 会被包成 `SELECT * FROM (<sql>) AS pg_agent_view LIMIT maxRows+1`，多取 1 行用于判断截断，不会把整表拉进内存。
- **超时**：PG 侧 `statement_timeout` 先取消查询（SQLSTATE `57014`）；Worker 侧定时器兜底，先 `pg_cancel_backend`，再断开 socket。
- **结果预算**：单元格 160 字符展示（Worker 侧单值上限 4000 字符）、单次结果 48KB；超出落盘 `.pg/exports/` 并返回预览 + 指针。

### 3.1 只读事务覆盖不到的地方（运维加固）

只读事务约束的是**当前连接**的写操作；以下情况需要在数据库侧收紧：

- 用户自定义函数若通过 `dblink`/外部数据包装器写**其他数据库**，只读事务无法阻止。请撤销只读角色对这类函数的 `EXECUTE`（`REVOKE EXECUTE ON FUNCTION ... FROM crm_ro`）。
- 超大内存占用（如 `repeat('x', 1e9)`）不由 `statement_timeout` 拦截。建议在角色级别设置 `ALTER ROLE crm_ro SET statement_timeout = '30s'`、`SET work_mem = '16MB'`，并配合数据库侧资源监控。
- 只读角色仍可执行 `pg_sleep` 等耗时函数（会被 `statement_timeout` 取消），如无必要可撤销 `EXECUTE`。

## 4. 工具

| 工具 | 作用 |
| --- | --- |
| `pg_list_connections` | 列出配置中的连接（脱敏）与会话状态 |
| `pg_open_session` | 打开/复用会话；`force:true` 重建（改密码后） |
| `pg_list_sessions` | 存活会话：状态、backend pid、查询数、空闲/运行时长 |
| `pg_close_session` | 关闭指定会话；`all:true` 关闭全部 |
| `pg_query` | 单条只读 SQL，支持 `$1,$2…` 绑定、`maxRows`、`timeoutMs`；`resultFormat:"json"` 返回结构化 columns/rows 供 Workflow 使用 |
| `pg_export_csv` | 服务端游标分批流式导出 CSV，支持批次、总超时、编码/表头/分隔符/NULL/换行配置，原子发布、覆盖备份回滚与取消清理 |
| `pg_inspect` | `schemas` / `tables` / `table`（列+约束+索引）/ `indexes` |
| `pg_list_indexes` | 一次查多表索引：列顺序、方法、唯一/主键/部分/表达式/是否有效、大小、`idx_scan` 使用统计与表级 `seq_scan`/`idx_scan` 对比，并给出诊断提示；`resultFormat:"json"` 供 Workflow 消费 |

示例：

```jsonc
// 1. 先看有哪些库
{ "connection": "crm-prod", "action": "tables" }

// 2. 看表结构
{ "connection": "crm-prod", "action": "table", "table": "users" }

// 3. 参数化查询
{ "connection": "crm-prod",
  "sql": "SELECT id, name FROM app.users WHERE created_at >= $1 ORDER BY id LIMIT 20",
  "params": ["2026-01-01"], "maxRows": 20 }

// 4. 一次看多表索引（慢查询诊断）
{ "connection": "crm-prod", "tables": ["users", "orders"], "includeStats": true }
```

`pg_list_indexes` 的定位：

- 输入 `tables` 支持 `table` / `schema.table` / 通配 `order*`，省略则覆盖当前 schema 全部表（`maxTables` 默认 20）。
- 输出含索引列顺序（`PK (id)`、`INCLUDE` 列）、方法、唯一/部分/表达式/是否有效、索引大小、`idx_scan`/`idx_tup_read` 使用统计，以及表级 `seq_scan`/`idx_scan`、行数估算与 `last_analyze`。
- `findings` 直接给出可执行结论：无索引、未使用索引、重复索引、前缀冗余、部分/表达式索引限制、顺序扫描主导、统计过期、表膨胀、invalid 索引。
- 统计读取失败（权限或 `track_counts=off`）时自动降级为「只看索引定义」，`statsAvailable=false`。
- 结论只用于缩小排查范围；命中与否最终以 `pg_query { sql: "EXPLAIN (ANALYZE, BUFFERS) ..." }` 为准。

## 5. 会话生命周期

```
(未创建) --pg_query/ pg_open_session--> connecting --> connected --(空闲 N 分钟)--> 回收(Worker 退出)
                                            │                    ▲
                                            └──(崩溃)──> 下次调用自动重启并重连 ──┘
```

- **空闲回收**：默认 10 分钟（`PG_IDLE_TIMEOUT_MS`，10s–1h）；回收后调用自动重连。
- **会话上限**：默认 5（`PG_MAX_SESSIONS`，1–16），超限时淘汰最久未用的空闲会话。
- **崩溃重启**：60s 内崩溃 5 次暂停重启并给出 stderr 摘要；空闲回收不计入崩溃。
- **长任务保活**：`run_workflow` / 单次工具调用期间自动 pin，避免步骤之间被回收。
- **应用退出**：`PgProcessClient.shutdownAll()` 会关闭全部 Worker（Worker 收到 stdin EOF 后自行断开 pg 连接）。

## 6. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PG_CONFIG_PATH` | — | 显式配置文档路径 |
| `PG_WORKER_ENTRY` | 自动探测 | Worker bundle 路径 |
| `PG_NODE_PATH` | `process.execPath` | 启动 Worker 的可执行文件 |
| `PG_WORKER_HEAP_MB` | `512` | Worker 堆上限 |
| `PG_QUERY_TIMEOUT_MS` | `60000` | 客户端单请求超时（应大于语句超时） |
| `PG_IDLE_TIMEOUT_MS` | `600000` | 空闲回收时间 |
| `PG_MAX_SESSIONS` | `5` | 并发会话上限 |
| `PG_DISABLED=1` | — | 完全关闭 PostgreSQL 能力 |

## 7. 构建与打包

```bash
# 开发 / 打包都会自动构建（build:workers 已包含）
pnpm --filter deepseek-ide-agent-electron run build:pg-worker
```

- 产物：`electron/dist/workers/pgWorker.cjs`（`pg` 已打进 bundle，仅 `pg-native` 为可选 external）。
- 打包时 `dist/workers` 通过 `extraResources` → `resources/workers`，`package-probe.ts`（构建时生成 `package-probe.cjs`）会检查 `pgWorker.cjs` 是否存在。

## 8. 验证

单元测试（无需数据库）：

```bash
pnpm --filter deepseek-ide-agent-server exec vitest run src/pg/pgSqlGuard.test.ts src/pg/pgConfig.test.ts src/pg/PgWorkerCore.test.ts
```

真实库端到端（`PgWorkerE2E.test.ts`，默认跳过）：

```bash
# 1. 准备一个 PG（示例用 Docker）
docker run --rm -d --name pg-agent-test -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=crm -p 55432:5432 pgvector/pgvector:pg16

# 2. 建 schema / 数据 / 只读角色（见 2.3 的 SQL，另建 app.try_write() 用于验证只读事务）

# 3. 运行
cd server
PG_E2E=1 PG_E2E_PORT=55432 PG_E2E_PASSWORD=ro_pass_123 \
PG_WORKER_ENTRY=../electron/dist/workers/pgWorker.cjs \
npx vitest run src/pg/PgWorkerE2E.test.ts
```

E2E 覆盖：SCRAM 正确/错误认证与密码脱敏、参数化/结构化查询、`transaction_read_only=on`、写语句/写 CTE/`FOR UPDATE` 拒绝、写函数被只读事务拒绝（25006）、`statement_timeout`（57014）恢复、结果截断、结构探查、会话关闭/空闲回收/Worker 崩溃恢复；CSV 覆盖多批游标、中文/引号/多行/JSON/NULL、限行、默认不覆盖、覆盖备份回滚、主动取消清理及 10 万行性能与完整性校验。

## 9. 排障

| 现象 | 原因 / 处理 |
| --- | --- |
| `PG_CONFIG_INVALID 未找到配置文档` | 按 2.1 放置 `.pg/pg-connections.json` 或设置 `PG_CONFIG_PATH` |
| `引用的环境变量 X 未设置` | 启动进程的环境里缺少变量；桌面端请写入 `.env` 后重启 |
| `PG_CONNECT_FAILED ECONNREFUSED` | host/port 不通、容器未启动、pg_hba 未放行 |
| `28P01` 认证失败 | 密码/用户不对（密码不会出现在日志中）；改完用 `force:true` 重连 |
| `42P01` 表不存在 | `schema` 不对或表名大小写；先用 `pg_inspect { action: "tables" }` |
| `42501` 权限不足 | 只读角色缺少 `USAGE` / `SELECT` 授权 |
| `57014` 查询取消 | 触发 `statement_timeout`；加 `WHERE/LIMIT` 或调大配置 |
| `25006` 只读事务 | 这是预期保护：`pg_query` 不支持写操作 |
| `WORKER_UNAVAILABLE 未找到 pgWorker 入口` | 先执行 `build:pg-worker` 或设置 `PG_WORKER_ENTRY` |
