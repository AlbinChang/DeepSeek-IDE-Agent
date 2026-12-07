# PostgreSQL 工具配置指南（新用户）

> 读者：第一次在本 IDE 中接入 PostgreSQL 的同学。
> 目标：按本文配置完成后，Agent 能通过 `pg_*` 工具安全地做**只读查询**与表结构探查。
>
> 本文只讲「怎么配、怎么验、怎么让 Agent 用起来」；Worker 架构、四层只读实现与安全边界见
> [pg-session-worker.md](./pg-session-worker.md)。

## 0. 30 秒结论

1. 用 IDE 打开你的项目文件夹（所有配置都以**工作区根目录**为基准）。
2. 在工作区建 `.pg\pg-connections.json`，写清 `host` / `port` / `database` / `user` 和密码来源。
3. 让 DBA 给这个账号**只读授权**。
4. 在 Agent 对话框说：「用 `pg_list_connections` 看下连接，然后 `pg_inspect` 看 app schema 有哪些表」。

不需要改 IDE 设置，也不需要手动「启用工具」：`pg_*` 已随应用注册，只要配置文件能被找到即可使用。

---

## 1. 前置条件

| 条件 | 说明 | 不满足时的表现 |
| --- | --- | --- |
| 已用 IDE 打开工作区 | 配置、导出都相对当前工作区根目录定位 | 工具报 `Workspace not initialized` |
| 网络可达 `host:port` | 内网 / VPN / 安全组放行 | `PG_CONNECT_FAILED`（`ECONNREFUSED` / `ENOTFOUND`） |
| `pg_hba.conf` 允许该用户从本机 IP 连接 | 尤其是远程连接与 SSL 策略 | `28P01`（认证失败）/ `28000`（连接被拒） |
| 有一个**只读**数据库账号 | 最终安全边界，强烈建议单独建角色 | 缺少 `SELECT` 时 `42501` |
| Worker 可用 | 开发模式 `pnpm dev` 会自动构建；安装包自带 `resources/workers` | `WORKER_UNAVAILABLE` |

> 连接配置与 Worker 都在本机；数据库凭据不会进入工具输出、日志或模型上下文。

---

## 2. 三步完成配置

### 2.1 第 1 步：让 DBA 建只读账号（数据库侧）

```sql
-- 用 DBA 账号执行；把库名、schema、口令替换为实际值
CREATE ROLE crm_ro LOGIN PASSWORD '把这里换成强口令';
GRANT CONNECT ON DATABASE crm TO crm_ro;
GRANT USAGE ON SCHEMA app TO crm_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA app TO crm_ro;
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO crm_ro;

-- 可选加固：角色级超时与内存上限
ALTER ROLE crm_ro SET statement_timeout = '30s';
ALTER ROLE crm_ro SET work_mem = '16MB';
```

### 2.2 第 2 步：创建连接配置

在工作区根目录创建：

```text
<你的项目>\
└─ .pg\
   └─ pg-connections.json
```

PowerShell：

```powershell
New-Item -ItemType Directory -Force .pg | Out-Null
New-Item -ItemType File -Force .pg\pg-connections.json | Out-Null
```

写入最小配置（推荐 `passwordFile`，密码不落配置文件）：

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
      "passwordFile": "C:\\secrets\\crm_ro.pw",
      "ssl": "require",
      "maxRows": 200,
      "statementTimeoutMs": 30000
    }
  ]
}
```

创建密码文件（只放一行密码，末尾单个换行会被去掉；文件需为 UTF-8 且不要带 BOM）：

```powershell
New-Item -ItemType Directory -Force C:\secrets | Out-Null
[System.IO.File]::WriteAllText('C:\secrets\crm_ro.pw', '把这里换成真实口令')
```

> 只想先跑通、之后再收紧密码时，也可以直接写 `"password": "明文口令"`；
> 但不要把含明文密码的文件提交到 Git。

写完做一次 JSON 语法自检（可选）：

```powershell
Get-Content -Raw .pg\pg-connections.json | ConvertFrom-Json | Out-Null
```

### 2.3 第 3 步：让 Agent 验证

在对话框依次粘贴：

1. `用 pg_list_connections 列出数据库连接。`
2. `用 pg_open_session 打开 crm-prod 会话。`
3. `用 pg_inspect 看 app 这个 schema 下有哪些表。`
4. `用 pg_query 查 app 下任意一张表的 5 行数据。`

第 1 步正常输出形如：

```text
[pg_list_connections] 1 个连接 · 配置：.pg/pg-connections.json
- crm-prod（CRM 生产库（只读））  10.0.0.12:5432/crm · schema=app · user=crm_ro · 密码 已配置（不显示） · ssl=require · 未建立会话
  （第二行以下是 description，可选）
```

第 2 步应返回类似 `[pg_open_session] crm-prod · PostgreSQL 16.x · 只读已启用`，
并带上 `backend_pid` / `worker_pid`。看到这些就说明 Agent 已经能正常查询。

---

## 3. 配置文件放在哪里

按以下优先级查找，**找到第一个就停**：

| 优先级 | 路径 | 适用场景 |
| --- | --- | --- |
| 1 | `$PG_CONFIG_PATH` 指向的文件 | 集中管理 / 配置放在工作区外 |
| 2 | `<工作区>\.pg\pg-connections.json` | **推荐**：工作区私有；Agent 的文件搜索/文件树会忽略它 |
| 3 | `<工作区>\pg-connections.json` | 兼容旧习惯；若用这个位置，请自行加入项目 `.gitignore` |
| 4 | `C:\Users\<你>\.deepseek-ide-agent\pg-connections.json` | 用户级默认配置（所有工作区共享） |

说明：

- **工作区根目录 = IDE 当前打开的文件夹**。打开的是子目录时，`.pg` 就要放在该子目录下。
- `PG_CONFIG_PATH` 建议写**绝对路径**；相对路径按应用进程的当前目录解析，容易踩坑。
- 注意：文件名是 `pg-connections.json`。`.pg-connections.json`（根目录、带前导点的单文件）
  **不会**被自动发现，请用 `.pg\pg-connections.json` 或 `pg-connections.json`。
- 根目录的 `pg-connections.json` 不会被 Agent 的文件搜索忽略，也更容易误提交；
  除非有特殊理由，优先用 `.pg\`。
- 配置在每次工具调用时按 `mtime` 重新读取：改完保存即生效，无需重启。
  但**已建立的会话不会自动用新配置重连**，改密码/账号后用 `pg_open_session { force: true }` 重建。

---

## 4. 配置字段详解

### 4.1 顶层结构

```jsonc
{
  "version": 1,
  "connections": [ /* 连接列表 */ ]
}
```

顶层还支持两种简写，解析器都认：

- 裸数组：`[ { "host": "...", "database": "crm", "user": "crm_ro" } ]`
- 单连接对象（对象里直接写 `host` / `database`，不必套数组）

### 4.2 `connections[]` 字段

| 字段 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `id` | 否 | 由 `database` 生成 | 连接句柄（字母、数字、`.`、`_`、`-`，≤64） |
| `name` | 否 | — | 展示名，也可作为 `connection` 参数匹配（不区分大小写） |
| `description` | 否 | — | 备注，只用于 `pg_list_connections` 展示 |
| `host` / `ip` / `hostname` | ✅ | — | 主机名或 IP |
| `port` | 否 | `5432` | 1–65535 |
| `database` / `dbname` / `db` | ✅ | — | 库名 |
| `schema` | 否 | `public` | 默认 `search_path`；必须是合法标识符 |
| `user` / `username` | ✅ | — | 登录用户（强烈建议只读角色） |
| `password` | 否 | — | 明文或 `${ENV_VAR}` |
| `passwordEnv` | 否 | — | 直接指定环境变量名 |
| `passwordFile` | 否 | — | 从文件读取密码（只放一行） |
| `ssl` | 否 | `prefer` | 见 4.3 |
| `maxRows` | 否 | `200` | 默认返回行数上限（1–5000） |
| `statementTimeoutMs` | 否 | `30000` | 服务端语句超时（1000–300000） |
| `connectTimeoutMs` | 否 | `8000` | 连接超时（1000–60000） |
| `applicationName` | 否 | `deepseek-ide-agent` | 出现在 `pg_stat_activity`，便于 DBA 定位 |
| `tags` | 否 | — | 标签，仅展示 |

`password` / `passwordEnv` / `passwordFile` **三者只能选一**，同时出现会报 `PG_CONFIG_INVALID`。
`id` 不区分大小写且必须唯一（重复报 `PG_CONFIG_INVALID`）；`name` 也能用于匹配，建议同样保持唯一。

### 4.3 `ssl` 取值

| 写法 | 含义 |
| --- | --- |
| `"disable"` / `false` | 不加密 |
| `"prefer"` / 省略 | 能加密就加密，不校验证书（默认） |
| `"require"` / `"no-verify"` / `true` | 强制加密，但不校验证书（内网自签证书常用） |
| `"verify-ca"` / `"verify-full"` | 校验服务端证书（需要证书链可达） |
| `{ "rejectUnauthorized": false }` | 同上「加密不校验」 |
| `{ "rejectUnauthorized": true, "ca": "<PEM>" }` | 自定义 CA；`ca` / `cert` / `key` 直接透传给 node-postgres |

> 云数据库通常要求 `require` 或 `verify-full`；不确定时先问 DBA。

---

## 5. 密码怎么放（三种方式）

### 5.1 `passwordFile`（桌面端最省事）

```json
"passwordFile": "C:\\secrets\\crm_ro.pw"
```

- 文件内容就是密码；末尾**一个**换行会被去掉。请只放一行，不要加注释、空行或 BOM（用 UTF-8 保存）。
- 建议绝对路径；相对路径按应用进程当前目录解析。
- 文件不要放进 Git 仓库。

### 5.2 环境变量（`${ENV}` 或 `passwordEnv`）

```json
"password": "${CRM_DB_PASSWORD}"
```

或：

```json
"passwordEnv": "CRM_DB_PASSWORD"
```

`${VAR}` 的展开发生在读取配置时，使用的是**应用进程**的环境变量。放置位置（任选其一，改完都要重启应用）：

- **开发模式**：仓库根目录 `D:\web-ide-agent\.env`
- **安装包（推荐）**：Windows 系统环境变量，例如
  `setx CRM_DB_PASSWORD "真实口令"`（新开进程生效）
- **安装包（备选）**：`<安装目录>\resources\.env`。应用启动时**优先**读取该文件；
  只有它不存在时才会读取用户数据目录下的 `.env`。

若变量缺失，工具会报 `PG_CONFIG_INVALID ... 引用的环境变量 CRM_DB_PASSWORD 未设置`。

> 工作区根目录的 `.env` 是给业务代码用的，**不会被应用加载**用于数据库凭据。别放错地方。

### 5.3 省略密码

不写任何密码字段时，依赖 `.pgpass` / `trust` / `peer` 认证。`pg_list_connections` 会显示
`密码 未配置` 作为提示。

---

## 6. 只读保障（为什么 Agent 改不了数据）

| 层 | 机制 |
| --- | --- |
| 1. SQL 策略 | 只允许单条 `SELECT` / `WITH` / `VALUES` / `TABLE` / `EXPLAIN` / `SHOW`；拒绝 DML/DDL/事务控制、`SELECT INTO`、`FOR UPDATE`、以及 `pg_read_file`、`dblink`、`set_config`、`nextval` 等副作用函数 |
| 2. 会话默认只读 | 连接建立后执行 `SET default_transaction_read_only = on` 并校验 |
| 3. 每条查询只读事务 | `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout` + `ROLLBACK`，并校验 `transaction_read_only=on` |
| 4. 数据库角色 | 只读账号 + 最小授权，即使前三层被绕过也没有写权限 |

另外：

- **限行**：`SELECT` / `WITH` / `VALUES` / `TABLE` 会自动包一层 `LIMIT maxRows+1`，不会把整表拉回内存。
- **超时**：服务端 `statement_timeout` 先取消（`57014`），Worker 侧定时器兜底。
- **结果预算**：单元格 160 字符、单次结果 48KB；超出会落盘 `.pg\exports\` 并返回预览与文件指针。

因此 `pg_query` 报 `SQL_REJECTED`（SQL 策略拒绝）或 SQLSTATE `25006`（只读事务拒绝）**不是故障**，是设计边界。
需要改数据时，请让用户在数据库侧执行，或走具备写权限的专用流程。

---

## 7. 让 Agent 调度使用

`pg_*` 是全局注册的普通工具，不需要额外开关。Agent 会在命中「数据库查询 / 表结构 / schema / SQL」
等场景时自动加载内置技能 `pg-query`；也可以显式要求：`先 read_skill("pg-query") 再查询`。

### 7.1 直接对话

```text
用 pg_list_connections 看下有哪些库。
用 pg_inspect 看 app schema 的表，再查 users 表的列和索引。
用 pg_query 统计最近 30 天每天新增订单数，按日期倒序。
```

### 7.2 常用工具一览

| 需求 | 工具 |
| --- | --- |
| 看连接配置与会话状态 | `pg_list_connections` |
| 打开 / 重建会话 | `pg_open_session`（改密码后 `force: true`） |
| 看存活会话 | `pg_list_sessions` |
| 关闭会话 | `pg_close_session`（`all: true` 全部关闭） |
| 执行只读 SQL | `pg_query` |
| 探查 schema / 表 / 列 / 索引 | `pg_inspect` |

`pg_inspect` 的 `action` 取值：`schemas` / `tables` / `table`（需配合 `table` 参数）/ `indexes`；
省略时按 `tables` 处理。

### 7.3 查询写法建议

```jsonc
// 参数化 + 分页
{
  "connection": "crm-prod",
  "sql": "SELECT id, name FROM app.users WHERE status = $1 ORDER BY id DESC LIMIT $2 OFFSET $3",
  "params": ["active", 20, 0],
  "maxRows": 20
}

// 聚合统计
{
  "connection": "crm-prod",
  "sql": "SELECT date_trunc('day', created_at) AS day, count(*) AS n FROM app.orders GROUP BY 1 ORDER BY 1 DESC LIMIT 30"
}
```

- 优先用 `$1,$2…` + `params` 绑定，不要手拼字符串。
- 一定带 `LIMIT` 或明确的聚合；宽表只取需要的列。
- 用 `schema.table` 全限定，避免 `search_path` 歧义。
- 只配置了一条连接时，`pg_query` / `pg_inspect` 可以省略 `connection`；多条连接必须显式指定。

### 7.4 Workflow 编排

`pg_*` 通过 workflow 的 `call: tool` 节点显式执行；`call: agent` 不挂载工具，只接收查询结果做纯 JSON 推理：

```yaml
schema: "1.0"
document:
  dsl: "1.0.0"
  name: pg-report
do:
  - tables:
      call: tool
      with:
        tool: pg_inspect
        args: { connection: crm-prod, action: tables }
  - count:
      call: tool
      with:
        tool: pg_query
        args:
          connection: crm-prod
          sql: "SELECT count(*) AS n FROM app.orders"
          resultFormat: json
```

`pg_query` 默认返回文本；设置 `resultFormat: json` 后直接返回 `{ columns, rows, rowCount, ... }`，
可供表达式和后续节点结构化取值，无需 Agent 代查。需要语义整理时，再把
`${ .steps.count.output }` 传给带根对象 `output.schema` 的纯 LLM Agent。

---

## 8. 环境变量与 `.env` 位置

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `PG_CONFIG_PATH` | — | 显式指定连接配置（建议绝对路径） |
| `PG_WORKER_ENTRY` | 自动探测 | 显式指定 Worker bundle |
| `PG_NODE_PATH` | `process.execPath` | 运行 Worker 的可执行文件 |
| `PG_WORKER_HEAP_MB` | `512` | Worker 堆上限 |
| `PG_QUERY_TIMEOUT_MS` | `60000` | 客户端单请求兜底超时（应大于语句超时） |
| `PG_IDLE_TIMEOUT_MS` | `600000` | Worker 空闲回收 |
| `PG_MAX_SESSIONS` | `5` | 并发会话上限（1–16） |
| `PG_DISABLED` | — | 设为 `1` 会**关闭**全部 PostgreSQL 能力；不要误设 |

放置位置（任选其一，改完都要重启应用）：

- **开发模式**：仓库根目录 `D:\web-ide-agent\.env`
- **安装包（推荐）**：Windows 系统环境变量，例如
  `setx PG_CONFIG_PATH "D:\pg\pg-connections.json"`
- **安装包（备选）**：`<安装目录>\resources\.env`（应用启动时优先读取；它不存在时才读用户数据目录的 `.env`）

开发模式下若提示找不到 Worker：

```powershell
pnpm --filter deepseek-ide-agent-electron run build:pg-worker
```

产物为 `electron\dist\workers\pgWorker.cjs`；也可以用 `PG_WORKER_ENTRY` 指向它。

---

## 9. 会话生命周期

- **自动开会话**：`pg_query` / `pg_inspect` 时若会话不存在会自动连接，无需先 `open`。
- **空闲回收**：默认 10 分钟（`PG_IDLE_TIMEOUT_MS`），回收后下次调用自动重连。
- **会话上限**：默认 5 条（`PG_MAX_SESSIONS`，1–16），超限淘汰最久未用的空闲会话。
- **崩溃重启**：60 秒内崩溃 5 次会暂停重启并给出 Worker stderr 摘要；空闲回收不计入崩溃。
- **长任务保活**：workflow / 单次工具调用期间自动 pin，避免步骤之间被回收。
- **改配置后重连**：`pg_open_session { "connection": "crm-prod", "force": true }`。
- **退出应用**：会关闭全部 Worker 与数据库连接。

---

## 10. 常见部署形态

| 场景 | 建议 |
| --- | --- |
| 本机 Docker / 本地库 | `host: "127.0.0.1"`，`ssl: "disable"`；确保容器端口已映射 |
| 内网自签证书 | `ssl: "require"`（加密不校验证书） |
| 云数据库 / 强制 TLS | `ssl: "verify-full"`；证书链不可达时改用 `require`，或配置 `ca` |
| 只读副本 | 直接把 `host` 指向副本；这是最省心的隔离方式 |
| 多环境（test/uat/prod） | 每条连接一个 `id`，如 `crm-test` / `crm-uat` / `crm-prod`；Agent 调用时显式传 `connection` |

`pg_hba.conf` 示例（远程只读账号走 TLS）：

```text
hostssl  crm  crm_ro  10.0.0.0/24  scram-sha-256
```

---

## 11. 排障

| 现象 | 原因 / 处理 |
| --- | --- |
| `PG_CONFIG_INVALID 未找到 PostgreSQL 连接配置文档` | 文件不在工作区根目录，或文件名不是 `.pg\pg-connections.json` / `pg-connections.json` |
| `引用的环境变量 X 未设置` | 应用进程环境里没有该变量；写入应用 `.env` 或系统变量后重启 |
| `passwordEnv 指向的环境变量 X 未设置` | 同上 |
| `passwordFile 读取失败` | 路径不对或权限不足；改用绝对路径 |
| `PG_CONNECT_FAILED ECONNREFUSED` | host/port 不通、容器未启动、`listen_addresses` / `pg_hba` 未放行 |
| `PG_CONNECT_FAILED ENOTFOUND` | 主机名写错或 DNS 不可达 |
| `28P01` 认证失败 | 用户/密码不对；改完用 `pg_open_session { force: true }` 重连 |
| `28000` 连接被拒 | `pg_hba.conf` 不允许该用户从当前 IP 连接 |
| `3D000` 数据库不存在 | `database` 写错 |
| `42501` 权限不足 | 只读角色缺少 `USAGE` / `SELECT` 授权 |
| `42P01` 表不存在 | `schema` 不对或表名大小写；先用 `pg_inspect { action: "tables" }` |
| `42703` 列不存在 | 先用 `pg_inspect { action: "table", table: "..." }` 核对列名 |
| `57014` 查询被取消 | 触发 `statement_timeout`；加 `WHERE` / `LIMIT`，或调大 `statementTimeoutMs` |
| `SQL_REJECTED` / SQLSTATE `25006` | 只读保护生效（SQL 策略或只读事务拒绝写入），`pg_query` 不支持写操作 |
| `LIMIT_EXCEEDED` | 参数超出上限（`params` 最多 200 项、单个参数 ≤256KB）；减少参数或拆分查询 |
| `WORKER_UNAVAILABLE` | 先执行 `build:pg-worker` 或设置 `PG_WORKER_ENTRY` |
| `Workspace not initialized` | 没有打开工作区 |

---

## 12. 验收清单

- [ ] `.pg\pg-connections.json` 存在且为合法 JSON，`password` / `passwordEnv` / `passwordFile` 只出现一个。
- [ ] 数据库侧已用只读角色授权，且 `pg_hba.conf` 允许本机连接。
- [ ] `pg_list_connections` 能列出连接，且显示 `密码 已配置（不显示）`。
- [ ] `pg_open_session` 返回 `只读已启用` 与 `backend_pid`。
- [ ] `pg_inspect { action: "tables" }` 能看到预期表。
- [ ] `pg_query` 能查数据；尝试写语句会被拒绝（`25006` / `SQL_REJECTED`）。
- [ ] 密码没有出现在任何工具输出或日志中。
- [ ] `.pg\`（以及实际使用的配置文件名）已在项目 `.gitignore` 中，`git status` 看不到它。

完成以上检查后，就可以把只读查询与表结构梳理交给 Agent 或 Workflow 自动执行了。
