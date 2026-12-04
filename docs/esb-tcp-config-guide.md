# ESB TCP 工具配置指南（新用户）

> 读者：第一次在本 IDE 中接入企业内网 TCP 接口（ESB / 前置 / 主机交易）的同学。
> 目标：按本文配置完成后，Agent 能直接调用 `esb_tcp_*` 工具列目标、组包、发包、跑批量用例。
>
> 本文只讲「怎么配、怎么验、怎么让 Agent 用起来」；组包解包细节、错误码全集、压测与历史导出见
> [esb-tcp-worker.md](./esb-tcp-worker.md)。

## 0. 30 秒结论

1. 用 IDE 打开你的项目文件夹（所有配置都以**工作区根目录**为基准）。
2. 新建 `.esb-tcp/tcp-targets.json`，至少写清 `host` / `port` / 报文头参数。
3. 在 Agent 对话框里说：「用 `esb_tcp_list_targets` 看下目标，然后对 `crm-esb` 发 `PING`」。

不需要改 IDE 设置，也不需要手动「启用工具」：`esb_tcp_*` 已随应用注册，只要配置文件能被找到即可使用。

---

## 1. 前置条件

| 条件 | 说明 | 不满足时的表现 |
| --- | --- | --- |
| 已用 IDE 打开工作区 | 配置、历史、导出都相对当前工作区根目录定位 | 工具报 `Workspace not initialized` |
| 本机能访问目标 `host:port` | 内网 / VPN / 防火墙白名单 / 跳板已打通 | `E-CONN-001`（拒绝或不可达）、`E-CONN-002`（超时） |
| 知道服务端报文头规则 | `msglength` / `strhead` / `ishead` / `encoding`；不确定可先用 `dryRun` 试 | `E-PROTO-001/002/003` |
| Worker 可用 | 开发模式 `pnpm dev` 会自动构建；安装包自带 `resources/workers` | `E-ENV-001`（Worker 不可用） |

> 临时探路可以不建配置文件：`esb_tcp_send` 直接传 `host` + `port` + `request` 即可发一条。

---

## 2. 三步完成配置

### 2.1 第 1 步：创建配置文件

在**工作区根目录**下创建目录和文件：

```text
<你的项目>\
└─ .esb-tcp\
   └─ tcp-targets.json
```

PowerShell：

```powershell
New-Item -ItemType Directory -Force .esb-tcp | Out-Null
New-Item -ItemType File -Force .esb-tcp\tcp-targets.json | Out-Null
```

### 2.2 第 2 步：写入目标配置

最小可用示例（字符串 5 位头 + GBK 报文，常见老前置）：

```json
{
  "version": 1,
  "targets": [
    {
      "id": "crm-esb",
      "name": "CRM 前置（测试）",
      "description": "交易前置，头部 5 位字符串长度，GBK 报文",
      "host": "10.1.1.10",
      "port": 9000,
      "mode": "SHORT",
      "protocol": {
        "msglength": 5,
        "strhead": true,
        "ishead": false,
        "encoding": "GBK"
      }
    }
  ]
}
```

写完先做一次 JSON 语法自检（可选）：

```powershell
Get-Content -Raw .esb-tcp\tcp-targets.json | ConvertFrom-Json | Out-Null
```

没有报错即语法合法。

### 2.3 第 3 步：让 Agent 验证

在对话框依次粘贴：

1. `用 esb_tcp_list_targets 列出 TCP 目标。`
2. `用 esb_tcp_send 对 crm-esb 做 dryRun，request 是 "PING"，把组包头部一起给我。`
3. `用 esb_tcp_send 对 crm-esb 发 "PING"，先不要加断言。`

第 1 步正常输出形如：

```text
[esb_tcp_list_targets] 1 个目标 · 配置：.esb-tcp/tcp-targets.json
- crm-esb · CRM 前置（测试）  10.1.1.10:9000 · mode=SHORT · connect=3000ms · read=5000ms · msglength=5 strhead=true ishead=false encoding=GBK maxBodyBytes=10485760 · 未建立会话
  （第二行以下是 description，可选）
```

看到目标行就说明配置已被 Agent 识别，后续发包都走 `esb_tcp_send`。

---

## 3. 配置文件放在哪里

按以下优先级查找，**找到第一个就停**：

| 优先级 | 路径 | 适用场景 |
| --- | --- | --- |
| 1 | `$ESB_TCP_CONFIG_PATH` 指向的文件 | 集中管理 / 配置放在工作区外 |
| 2 | `<工作区>\.esb-tcp\tcp-targets.json` | **推荐**：工作区私有；Agent 的文件搜索/文件树会忽略它 |
| 3 | `<工作区>\tcp-targets.json` | 兼容旧习惯 |
| 4 | `<工作区>\esb-tcp-targets.json` | 兼容旧命名 |
| 5 | `C:\Users\<你>\.deepseek-ide-agent\tcp-targets.json` | 用户级默认配置（所有工作区共享） |

说明：

- **工作区根目录 = IDE 当前打开的文件夹**。如果打开的是子目录，`.esb-tcp` 就应放在该子目录下。
- `ESB_TCP_CONFIG_PATH` 建议写**绝对路径**；相对路径按应用进程的当前目录解析，容易踩坑。
- 配置按 `mtime` 热加载：改完保存即可，下一次工具调用生效，**无需重启应用**。
- 多个工作区需要同一批目标时，用优先级 1 或 5，避免每个仓库复制一份。
- 根目录的 `tcp-targets.json` / `esb-tcp-targets.json` 不会被 Agent 的文件搜索忽略，也更容易误提交；
  除非有特殊理由，优先用 `.esb-tcp\`。

---

## 4. 配置字段详解

### 4.1 顶层结构

```jsonc
{
  "version": 1,
  "defaults": { /* 所有 target 的默认值 */ },
  "limits":   { /* Worker 会话与历史上限 */ },
  "targets":  [ /* 目标列表 */ ]
}
```

顶层还支持三种简写，解析器都认：

- 裸数组：`[ { "host": "...", "port": 9000 } ]`
- `connections` 作为 `targets` 的别名
- 单个目标对象（对象里直接写 `host`/`port`，不必套数组）

### 4.2 `targets[]` 字段

| 字段 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `id` | 否 | 由 `host-port` 生成 | 目标/会话句柄；字母、数字、`.`、`_`、`-`，≤64 |
| `name` | 否 | — | 展示名，也可作为 `target` 参数匹配（不区分大小写） |
| `description` | 否 | — | 备注，只用于 `esb_tcp_list_targets` 展示 |
| `host` / `ip` / `hostname` | ✅ | — | 内网地址或主机名 |
| `port` | 否 | `9000` | 1–65535 |
| `mode` | 否 | `SHORT` | `SHORT`：每次请求新建连接；`LONG`：复用 socket 并自动重连 |
| `connectTimeoutMs` | 否 | `3000` | 连接超时（100–120000） |
| `readTimeoutMs` | 否 | `5000` | 单次收发超时（100–600000） |
| `protocol` | 否 | 见 4.3 | 组包/解包参数 |
| `tags` | 否 | — | 标签，仅展示 |

`id` 不区分大小写且必须唯一，重复会直接报 `E-CONF-001`；`name` 也能用于匹配，建议同样保持唯一，避免歧义。

### 4.3 `protocol` 字段

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `msglength` | `5` | 报文头长度；字符串头是位数，二进制头是字节数（1–10，二进制 ≤8） |
| `strhead` | `true` | `true`=ASCII 左补零长度串；`false`=大端二进制整数 |
| `ishead` | `false` | 头部长度**是否计入**报文总长 |
| `encoding` | `UTF-8` | 报文体字符集：`UTF-8` / `GBK` / `GB18030` / `ISO-8859-1` 等 |
| `maxBodyBytes` | `10485760` | 单次报文体上限（≤64MB） |

### 4.4 `limits`

| 字段 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `maxSessions` | `8` | 1–32 | 单 Worker 内会话上限，超限回收空闲最久者 |
| `idleTimeoutMs` | `600000` | 30s–1h | Worker 空闲回收时间；长任务期间由工具层保活 |
| `history.enabled` | `true` | — | 是否自动写 `.esb-tcp/history.jsonl` |
| `history.maxRecords` | `200` | 1–5000 | 历史保留条数，超限裁剪最早记录 |
| `history.maxRequestChars` | `4096` | 64–4MB | 单条历史保存的请求字符上限，超出截断并标记 |

一般情况**保持默认**即可；只有并发压测（需要多会话）或历史留档需求才调整。

---

## 5. 把协议参数对齐服务端

### 5.1 组包规则（与 tcp-client 一致）

1. `body = request` 按 `encoding` 编码成字节。
2. `len = body.length + (ishead ? msglength : 0)`。
3. `head = strhead ? 左补零 ASCII(len, msglength) : 大端整数(len, msglength)`。
4. 发送 `head + body`；响应按同样规则读头、循环读满报文体。

### 5.2 常见组合

```jsonc
// 1) 字符串 5 位头，头部不计总长，UTF-8（最常见的现代前置）
{ "msglength": 5, "strhead": true, "ishead": false, "encoding": "UTF-8" }

// 2) 字符串 5 位头，头部计入总长，GBK（常见老前置）
{ "msglength": 5, "strhead": true, "ishead": true, "encoding": "GBK" }

// 3) 二进制 4 字节大端头，头部计入总长
{ "msglength": 4, "strhead": false, "ishead": true }
```

### 5.3 用 `dryRun` 自检

`esb_tcp_send { dryRun: true }` 只组包、不建连、不发包，返回头部与帧十六进制。例如请求
`PING`（4 字节）+ `msglength=5 / strhead=true / ishead=true`，应看到头部 `00009`，帧为
`3030303039` + `50494E47`。头部与长度对不上时先改参数，不要盲目实发。

### 5.4 症状对照

| 现象 | 优先检查 |
| --- | --- |
| 头部不是预期格式 / 解析失败 `E-PROTO-001` | `strhead` 是否为二进制头；`msglength` 是否与服务端一致 |
| 长度差一个头 / 越界 `E-PROTO-002` | `ishead` 是否应设为 `true` |
| 服务端提前断开 `E-PROTO-003` | 服务端未回包即关闭，或长度字段解析错 |
| 中文乱码 | `encoding` 改为 `GBK` / `GB18030`；必要时 `includeHex: true` 看原始字节 |
| 报文过大 | 调大 `maxBodyBytes`（≤64MB） |
| 读超时 `E-IO-002` | 服务端是否真会回包；确认后调大 `readTimeoutMs` |

---

## 6. 多目标与多环境怎么写

```json
{
  "version": 1,
  "defaults": {
    "mode": "SHORT",
    "connectTimeoutMs": 3000,
    "readTimeoutMs": 8000,
    "protocol": { "msglength": 5, "strhead": true, "ishead": false, "encoding": "GBK" }
  },
  "targets": [
    { "id": "crm-test", "name": "CRM 测试", "host": "10.1.1.10", "port": 9000, "tags": ["test"] },
    { "id": "crm-uat",  "name": "CRM UAT",  "host": "10.2.1.10", "port": 9000, "tags": ["uat"] },
    {
      "id": "oms-esb",
      "name": "OMS 前置",
      "host": "10.3.1.20",
      "port": 9100,
      "mode": "LONG",
      "protocol": { "msglength": 4, "strhead": false, "ishead": true }
    }
  ]
}
```

- 同一个目标需要两套协议参数（如 GBK 与 UTF-8 各测一遍）时，用不同 `session` 名区分，例如
  `crm-esb-gbk` / `crm-esb-utf8`；同一 `session` 内请求严格串行，保证一问一答。
- 生产目标建议写进 `id`/`name` 里（如 `crm-prod`），避免误发。

---

## 7. 让 Agent 调度使用

`esb_tcp_*` 是全局注册的普通工具，不需要额外开关。Agent 会在命中「tcp / esb / 报文 / 组包」等
场景时自动加载内置技能 `esb-tcp`；也可以显式要求：`先 read_skill("esb-tcp") 再操作`。

### 7.1 直接对话

```text
用 esb_tcp_list_targets 看下目标。
对 crm-esb 发 "TRX|QUERY|1001"，断言包含 SUCCESS。
把这次请求的 traceId 和历史给我（esb_tcp_list_history）。
```

### 7.2 常用工具一览

| 需求 | 工具 |
| --- | --- |
| 看目标与会话状态 | `esb_tcp_list_targets` |
| 显式建链 / 改配置后重连 | `esb_tcp_open_session`（`force: true` 强制重连） |
| 看存活会话 | `esb_tcp_list_sessions` |
| 关闭会话 | `esb_tcp_close_session`（`all: true` 全部关闭） |
| 发一条报文 | `esb_tcp_send` |
| 批量回归 | `esb_tcp_batch` |
| 复盘执行历史 | `esb_tcp_list_history` |

### 7.3 Workflow 编排

```yaml
schema: "1.0"
document:
  dsl: "1.0.0"
  name: crm-esb-smoke
do:
  - probe:
      call: tool
      with:
        tool: esb_tcp_send
        args:
          target: crm-esb
          request: "PING"
          outputFormat: json
      timeout:
        after: 30s

  - remember:
      set:
        tcpOk: ${ .steps.probe.output.ok }
        tcpText: ${ .steps.probe.output.responseText }

  - regress:
      call: tool
      continueOnError: true
      with:
        tool: esb_tcp_batch
        args:
          target: crm-esb
          caseFile: .workflow/assets/tcp-cases
          stopOnFailure: false
```

编排要点：

1. `outputFormat: "json"` 时 `steps.<name>.output` 是对象，可直接取 `ok` / `responseText` /
   `responseBytes` / `traceId`。
2. 断言失败默认抛 `E-ASSERT-001`，批量有失败抛 `E-TEST-001`——这是步骤判失败、`continueOnError`
   生效的依据。只要统计不要失败时用 `softAssert: true` / `allowFailure: true`。
3. **agent 步骤必须显式授权发包**：`esb_tcp_send` / `esb_tcp_batch` 不在默认只读工具集内，
   需写 `with.tools: [esb_tcp_send, esb_tcp_batch]`；`esb_tcp_list_*` / `open_session` /
   `close_session` 默认可用。
4. 评估 Agent 一律禁止 `esb_tcp_send` / `esb_tcp_batch`（它们会写下游业务系统），只能观察。
5. 步骤超时触发的取消只中断对应会话的 socket，其他会话不受影响。

### 7.4 批量用例

内联：

```jsonc
{
  "target": "crm-esb",
  "cases": [
    { "caseId": "query", "request": "Q|1001", "assertContains": ["OK"] },
    { "caseId": "regress", "request": "R|1002", "assertNotContains": ["ERROR"] },
    { "caseId": "manual", "request": "M", "enabled": false }
  ],
  "stopOnFailure": false
}
```

也可以放文件：`caseFile` 指向工作区内的单个 JSON 或目录，兼容 tcp-client 的
`caseId` / `caseName` / `enabled` / `requestText` / `connection` / `protocol` / `assertions` 格式。

---

## 8. 环境变量与 `.env` 位置

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `ESB_TCP_CONFIG_PATH` | — | 显式指定配置文件（建议绝对路径） |
| `ESB_TCP_WORKER_ENTRY` | 自动探测 | 显式指定 Worker bundle |
| `ESB_TCP_NODE_PATH` | `process.execPath` | 运行 Worker 的可执行文件 |
| `ESB_TCP_IDLE_TIMEOUT_MS` | `600000` | Worker 空闲回收 |
| `ESB_TCP_REQUEST_TIMEOUT_MS` | `60000` | 单次 IPC 兜底超时 |
| `ESB_TCP_MAX_SESSIONS` | `8` | Worker 启动时会话上限（配置文件优先） |
| `ESB_TCP_WORKER_HEAP_MB` | `256` | Worker 堆上限 |
| `ESB_TCP_DISABLED` | — | 设为 `1` 会**关闭**全部 `esb_tcp_*`；不要误设 |

环境变量由应用进程在启动时读取，放置位置（任选其一，改完都要重启应用）：

- **开发模式**：仓库根目录 `D:\web-ide-agent\.env`。
- **安装包（推荐）**：Windows 系统环境变量，例如
  `setx ESB_TCP_CONFIG_PATH "D:\esb\tcp-targets.json"`。
- **安装包（备选）**：`<安装目录>\resources\.env`。应用启动时**优先**读取该文件；
  只有它不存在时才会读取用户数据目录下的 `.env`。

> 改了 `.env` 必须重启应用；只改 `tcp-targets.json` 不用重启（mtime 热加载）。

开发模式下若提示找不到 Worker：

```powershell
pnpm --filter deepseek-ide-agent-electron run build:esb-tcp-worker
```

产物为 `electron\dist\workers\esbTcpWorker.cjs`；也可以用 `ESB_TCP_WORKER_ENTRY` 指向它。

---

## 9. 安全边界

1. `.esb-tcp\` 会被 Agent 的文件搜索/文件树忽略，不会被当成普通源码扫出来；请同时把它加入**你项目**的 `.gitignore`，避免内网地址入仓。
2. 工具输出会对账号、证件号、手机号、密码等键值脱敏；十六进制原文需显式 `includeHex: true`。
3. `dryRun` 可在不建连、不发包的前提下核对组包，适合生产报文预检。
4. 发包会真实写入下游业务系统：生产目标请谨慎，必要时先用只读/查询类交易验证链路。
5. Agent 技能中明确禁止用 `run_powershell_command` 拼 `telnet` / `nc` / 自写脚本绕过工具。

---

## 10. 排障

| 错误码 | 含义 | 处理 |
| --- | --- | --- |
| `E-CONF-001` | 配置缺失或非法 | 检查 JSON 语法、port 范围、重复 `id`、`msglength` |
| `E-REQ-001` | 工具参数非法 | 按报错补 `request` / `requestHex` / 合法会话名 |
| `E-CONN-001` / `E-CONN-002` | 连不上 / 连接超时 | 核对 host/port、服务是否启动、防火墙与 VPN；必要时调大 `connectTimeoutMs` |
| `E-IO-001` / `E-IO-002` | 发送失败 / 读超时 | 确认服务端会回包；调大 `readTimeoutMs` |
| `E-PROTO-001` | 头部解析失败 | 核对 `strhead` 与 `msglength` |
| `E-PROTO-002` | 长度非法/超限 | 核对 `ishead`，必要时调大 `maxBodyBytes` |
| `E-PROTO-003` | 报文不完整（连接提前关闭） | 服务端未回包即断开，或长度字段不一致 |
| `E-ENC-001` | 编码/解码失败 | 确认 `encoding` 受支持且与服务端一致 |
| `E-ASSERT-001` | 断言不满足 | 看响应正文；探索阶段可加 `softAssert: true` |
| `E-TEST-001` | 批量用例存在失败 | 看失败用例清单与历史；或加 `allowFailure: true` |
| `E-ENV-001/002/003` | Worker 不可用/退出/请求中断 | 先构建 Worker；崩溃后下次调用会自动重启 |
| `Workspace not initialized` | 没有打开工作区 | 在 IDE 中打开项目文件夹后重试 |

推荐排障顺序：`esb_tcp_list_targets` → `esb_tcp_send { dryRun: true }` → 实发 →
`esb_tcp_list_history { includeRequest: true }` → 必要时 `includeHex: true`。

---

## 11. 验收清单

- [ ] `.esb-tcp\tcp-targets.json` 存在且为合法 JSON。
- [ ] `esb_tcp_list_targets` 能列出目标，且显示的 `host:port` 与协议参数正确。
- [ ] `esb_tcp_send { dryRun: true }` 的头部与帧符合服务端约定。
- [ ] `esb_tcp_send` 实发能收到预期响应；带 `assertContains` 时断言通过。
- [ ] `esb_tcp_list_history` 能看到刚才的执行记录。
- [ ] `.esb-tcp\` 已在项目 `.gitignore` 中（`git status` 看不到它）。

完成以上检查后，就可以把 TCP 回归用例交给 Agent 或 Workflow 自动执行了。
