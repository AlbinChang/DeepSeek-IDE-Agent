---
name: pg-query
description: PostgreSQL 只读查询、批量流式 CSV 导出与会话管理规范；涉及 PostgreSQL、pg_* 工具、数据库表结构探查、只读 SQL 查询或连接配置时使用。
triggers:
  - postgres
  - postgresql
  - pg_
  - 数据库查询
  - 只读查询
  - 表结构
  - schema
  - sql
---

# PostgreSQL 只读查询规范

## 0. 一句话原则

数据库只经 `pg_*` 工具访问；只写单条只读 SQL，先看结构再写查询。**禁止**用 `run_powershell_command` 调 `psql`、用 `read_file` 读连接配置、或试图绕过只读限制。

## 1. 选工具

| 需求 | 工具 |
| --- | --- |
| 看有哪些连接 | `pg_list_connections` |
| 打开/重建会话 | `pg_open_session`（改密码后加 `force:true`） |
| 看会话状态 | `pg_list_sessions` |
| 关闭会话 | `pg_close_session`（`all:true` 全部关闭） |
| 查数据 | `pg_query`；Workflow 需要流转 rows 时加 `resultFormat:"json"` |
| 大结果流式导出 CSV | `pg_export_csv` |
| 看 schema / 表 / 列 / 索引 | `pg_inspect` |
| 批量看多表索引与使用统计（慢查询诊断） | `pg_list_indexes`（Workflow 需要结构化结果时加 `resultFormat:"json"`） |

## 2. 标准流程

1. `pg_list_connections` 确认 `connection`（只有一个时可省略）。
2. `pg_inspect { action: "tables" }` → 确认表名与 kind（table/view/materialized view）。
3. `pg_inspect { action: "table", table: "users" }` → 确认列名、类型、主键、索引。
4. `pg_query` 写查询：
   - 多条件优先用 `$1,$2…` + `params`，不要手拼字符串；
   - 一定带 `LIMIT` 或明确的聚合，宽表只取需要的列；
   - `schema.table` 全限定，避免 `search_path` 歧义。
5. 结果被截断时（提示 `maxRows`），提高 `maxRows`（≤5000）或加 `WHERE` 缩小范围。
6. Workflow 后续步骤需要直接消费行数据时使用 `resultFormat:"json"`；需要完整大表明细做数据分析时改用 `pg_export_csv`，不要把整表放进模型上下文。

## 3. 查询模式

```jsonc
// 参数化 + 排序分页
{ "sql": "SELECT id, name FROM app.users WHERE status = $1 ORDER BY id DESC LIMIT $2 OFFSET $3",
  "params": ["active", 20, 0] }

// 只读统计
{ "sql": "SELECT date_trunc('day', created_at) AS day, count(*) AS n FROM app.orders GROUP BY 1 ORDER BY 1 DESC LIMIT 30" }

// JSON 列
{ "sql": "SELECT id, payload->>'level' AS level FROM app.events WHERE payload @> $1::jsonb LIMIT 50", "params": ["{\"kind\":\"login\"}"] }

// 执行计划（只读）
{ "sql": "EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM app.orders WHERE user_id = 42" }
```

## 4. 只读边界（不要尝试）

- 写数据 / DDL / 事务控制：`INSERT` `UPDATE` `DELETE` `MERGE` `CREATE` `ALTER` `DROP` `TRUNCATE` `GRANT` `SET` `BEGIN` `COMMIT`。
- `WITH x AS (DELETE … RETURNING …) SELECT …`：数据修改 CTE 同样被拒绝。
- `SELECT … INTO`、`FOR UPDATE` / `FOR SHARE`。
- 副作用函数：`pg_read_file`、`lo_import`、`dblink`、`set_config`、`nextval`、`query_to_xml` 等。
- 多语句（`;` 分隔）：一次只发一条。

被拒绝是设计使然；需要变更数据时，请让用户在数据库侧执行，或改用具备写权限的专用流程。

## 5. 报错处理

| SQLSTATE | 处理 |
| --- | --- |
| `42P01` | 表不存在 → `pg_inspect { action: "tables" }` 核对 schema 与表名（大小写敏感时加双引号） |
| `42703` | 列不存在 → `pg_inspect { action: "table" }` 核对列名 |
| `42601` | 语法错误 → 检查引号/逗号/括号；确认只有一条语句 |
| `57014` | 超时 → 加 `WHERE`/`LIMIT`，或提高 `timeoutMs`（≤300000） |
| `25006` | 只读事务拒绝写入 → 预期行为 |
| `42501` | 权限不足 → 需要 DBA 授予只读账号 `SELECT` |
| `28P01` / `28000` | 认证失败 → 检查配置或 `pg_hba.conf`；改密码后用 `force:true` 重连 |

## 6. 性能与上下文预算

- 单次结果默认 200 行 / 48KB；超限会落盘 `.pg/exports/` 并给出预览，请用 `read_file` 分段查看。
- 大表统计优先让数据库聚合（`count/sum/group by`），不要把明细拉回模型。
- 需要样本时用 `LIMIT` + `ORDER BY` 保证结果稳定。
- 避免 `SELECT *`；宽文本列用 `left(col, 120)` 或 `substring()`。

## 7. 索引与慢查询诊断

慢查询先看索引，不要靠猜。`pg_list_indexes` 一次覆盖多表，避免逐表 `pg_inspect`。

```jsonc
// 指定的几张表（支持 schema.table 与通配 order*）
{ "tables": ["users", "orders", "order_items"], "includeStats": true }

// 整个 schema（默认最多 20 张，提高 maxTables 可到 200）
{ "includeStats": true, "maxTables": 50 }
```

- **先看 findings**：`no_index`（无索引）、`unused_index`（idx_scan=0）、`duplicate_index` / `prefix_redundant`（重复或前缀冗余）、`invalid_index`（需 REINDEX）、`seq_scan_dominant`（顺序扫描远多于索引扫描）、`never_analyzed` / `stale_stats`（统计过期）、`bloat`（死元组偏高）。
- **看列顺序**：索引只服务最左前缀列；`(status, created_at)` 不能用于只按 `created_at` 过滤。`ORDER BY` 需与索引列顺序/方向一致。
- **看标记**：`expression`（查询要用相同表达式，如 `lower(email)`）、`partial`（查询要含相同谓词）、`INCLUDE`（覆盖列，利于 index-only scan）。
- **统计口径**：`idx_scan` 为自上次统计重置的累计值，0 不等于绝对无用（可能刚重置或低频），删索引前确认。
- **最终依据**：`pg_query { sql: "EXPLAIN (ANALYZE, BUFFERS) <你的 SQL>" }`；索引诊断只缩小排查范围。
- 统计不可用（`statsAvailable=false`，权限或 `track_counts=off`）时只依据索引定义判断，不要断言「索引没被使用」。
