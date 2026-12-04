# ESB TCP 接口测试 Worker 体系（esb-tcp）

> 把企业内部 `D:\tcp-client` 的 TCP 测试能力（组包 / 解包 / 用例 / 历史）收编为 Agent 工具 `esb_tcp_*`：
> **一个 Worker 进程托管多个 TCP 会话**，短连接按请求建连、收包即关，长连接复用 socket 并自动重连。
>
> 第一次接入请先看新用户配置指南：[esb-tcp-config-guide.md](./esb-tcp-config-guide.md)。

## 1. 架构

```
模型 / Workflow
   │  esb_tcp_list_targets / esb_tcp_open_session / esb_tcp_send / esb_tcp_batch /
   │  esb_tcp_list_sessions / esb_tcp_close_session / esb_tcp_list_history
   ▼
EsbTcpTools          server/src/esbtcp/EsbTcpTools.ts          工具 schema（7 个原子工具）
   ▼
EsbTcpService        server/src/esbtcp/EsbTcpService.ts        目标解析、参数夹取、断言、历史、结果压缩
   ▼
EsbTcpProcessClient  server/src/esbtcp/EsbTcpProcessClient.ts  每工作区 1 个 Worker：空闲回收、保活、崩溃重启
   ▼  NDJSON over stdio
esbTcpWorkerMain     server/src/esbtcp/esbTcpWorkerMain.ts     独立进程入口：ready 握手、按会话取消、优雅退出
   ▼
EsbTcpWorkerCore     server/src/esbtcp/EsbTcpWorkerCore.ts     会话表：短/长连接、每会话串行队列、统计
   ▼
net.Socket（企业内网 ESB / 前置 / 主机交易）
```

设计要点：

- **进程隔离**：socket 只存在于 Worker 子进程；Agent 进程崩溃不影响连接，Worker 崩溃下次调用自动重启。
- **一个 Worker 管多个会话**：会话 = 目标（host/port）+ 协议参数 + 连接模式，用 `sessionId` 标识；不同会话可并行收发，同一会话内严格串行（一问一答不可交错）。
- **短连接是一等公民**：企业内部多为「一请求一连接」，Worker 常驻只省进程启动开销，不改变服务端的连接语义；短连接每次发送新建 socket，收包后立刻关闭。
- **无状态化调用**：`esb_tcp_send` 自带会话配置，会话不存在会自动创建；`open/close` 只是显式控制生命周期。
- **纯 Node 生态**：只用内置 `net` + `iconv-lite`（已在依赖里），Worker 打包成单文件，无需额外 node_modules。

## 2. 配置文档

### 2.1 查找顺序

| 优先级 | 路径 | 用途 |
| --- | --- | --- |
| 1 | `$ESB_TCP_CONFIG_PATH` | 显式指定（可放在工作区外，集中管理内网目标） |
| 2 | `<workspace>/.esb-tcp/tcp-targets.json` | **推荐**：工作区私有，已加入 `.gitignore` 与索引忽略 |
| 3 | `<workspace>/tcp-targets.json` | 兼容已有文档习惯 |
| 4 | `<workspace>/esb-tcp-targets.json` | 同上（老命名） |
| 5 | `~/.deepseek-ide-agent/tcp-targets.json` | 用户级默认配置 |

配置按 `mtime` 热加载：改完无需重启，下一次调用生效。

### 2.2 格式

```json
{
  "version": 1,
  "defaults": {
    "mode": "SHORT",
    "connectTimeoutMs": 3000,
    "readTimeoutMs": 5000,
    "protocol": { "msglength": 5, "strhead": true, "ishead": false, "encoding": "GBK" }
  },
  "limits": {
    "maxSessions": 8,
    "idleTimeoutMs": 600000,
    "history": { "enabled": true, "maxRecords": 200, "maxRequestChars": 4096 }
  },
  "targets": [
    {
      "id": "crm-esb",
      "name": "CRM 前置（测试）",
      "description": "交易前置，字符串头 5 位，GBK 报文",
      "host": "10.1.1.10",
      "port": 9000,
      "tags": ["crm", "test"]
    }
  ]
}
```

- 顶层支持 `{ "targets": [...] }`、裸数组、以及「单目标对象」（对象里直接写 `host`/`port`）。
- `connections` 是 `targets` 的别名（兼容 PG 风格文档习惯）；`ip`/`hostname` 是 `host` 的别名。
- `id` 省略时由 `host-port` 生成；`id` 与 `name` 不区分大小写唯一。

| 字段 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `id` | 否 | `host-port` | 会话/目标句柄（字母/数字/`.`/`_`/`-`，≤64） |
| `name` | 否 | — | 展示名；也可作为 `target` 参数匹配 |
| `description` | 否 | — | 备注，出现在 `esb_tcp_list_targets` |
| `host` / `ip` / `hostname` | ✅ | — | 内网地址或主机名 |
| `port` | 否 | `9000` | 1–65535 |
| `mode` | 否 | `SHORT` | `SHORT` 每次请求新建连接；`LONG` 复用连接并自动重连重试 |
| `connectTimeoutMs` | 否 | `3000` | 连接超时（100–120000） |
| `readTimeoutMs` | 否 | `5000` | 单次收发超时（100–600000） |
| `protocol` | 否 | 见下 | 组包/解包参数 |
| `tags` | 否 | — | 标签，仅展示 |

`protocol` 字段（对齐 tcp-client 的 `config.properties`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `msglength` | `5` | 报文头字节数；字符串头即位数，二进制头即字节数（≤8） |
| `strhead` | `true` | `true`=ASCII 左补零长度串；`false`=大端二进制整数 |
| `ishead` | `false` | 头部长度是否计入总长 |
| `encoding` | `UTF-8` | 报文体字符集（`UTF-8` / `GBK` / `GB18030` / `ISO-8859-1` 等） |
| `maxBodyBytes` | `10485760` | 单次报文体上限（≤64MB） |

`limits`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxSessions` | `8` | 单 Worker 内会话上限（≤32），超限回收空闲最久者 |
| `idleTimeoutMs` | `600000` | Worker 空闲回收（30s–1h）；长任务期间由工具层保活 |
| `history.enabled` | `true` | 是否自动落执行历史 |
| `history.maxRecords` | `200` | 历史保留条数（≤5000），超限裁剪最早记录 |
| `history.maxRequestChars` | `4096` | 单条历史保存的请求字符数上限，超出截断并标记 |

> 没有配置文件也能用：`esb_tcp_send { host, port, request }` 可直接临时探测。

## 3. 协议规则（与 tcp-client 一致）

组包：

1. `body = payload` 按 `encoding` 编码为字节。
2. `len = body.length + (ishead ? msglength : 0)`。
3. `head = strhead ? 左补零 ASCII(len, msglength) : 大端二进制(len, msglength)`。
4. 发送 `head + body`。

解包：

1. 读满 `msglength` 字节头 → 解析总长（字符串头按十进制，二进制头按大端整数）。
2. `bodyLen = ishead ? total - msglength : total`；`bodyLen < 0` 判协议异常；超过 `maxBodyBytes` 中止。
3. 半包循环读满 `bodyLen` 字节。
4. 按 `encoding` 解码为字符串。

边界：`bodyLen == 0` 合法（空字符串）；非数字字符串头 → `E-PROTO-001`；长度越界 → `E-PROTO-002`；读取中连接关闭 → `E-PROTO-003`。

## 4. 会话模型

| 场景 | 行为 |
| --- | --- |
| 短连接（默认） | `esb_tcp_send` 每次新建 socket → 写 → 读头 → 读体 → 关闭；`esb_tcp_open_session` 只做一次连通性探测 |
| 长连接 | socket 常驻；连接级失败（`E-CONN-*`/`E-IO-001`/`E-PROTO-003`）自动重连并重试一次 |
| 配置漂移 | 同一 `sessionId` 换了 host/port/mode/protocol → 丢弃旧 socket 重绑 |
| 并发 | 不同会话并行；同一会话请求排队（保证一问一答） |
| 上限 | 会话数达 `maxSessions` 时回收空闲最久者；全部忙则报错要求关闭会话 |
| 回收 | Worker 空闲超过 `idleTimeoutMs` 被回收，下次调用冷启动 |
| 取消 | 工具取消只中断目标会话的 socket，同进程内其他会话不受影响 |

## 5. 工具参考

| 工具 | 用途 |
| --- | --- |
| `esb_tcp_list_targets` | 列出配置目标 + 会话状态；零目标时提示创建配置 |
| `esb_tcp_open_session` | 打开/复用会话（短连接探测、长连接建链），支持 `force` 重连 |
| `esb_tcp_list_sessions` | 会话表：模式、目标、状态、请求/失败数、空闲秒数、最近 traceId |
| `esb_tcp_close_session` | 关闭指定会话或 `all:true` 全部关闭 |
| `esb_tcp_send` | 单发：组包/发送/解析/断言；`dryRun` 只组包，`includeHex` 带原始字节，`outputFormat:"json"` 出结构化结果 |
| `esb_tcp_batch` | 批量用例：`cases` 内联或 `caseFile`（JSON/目录），统计成功/失败/跳过，`allowFailure` 只回报统计 |
| `esb_tcp_list_history` | 最近执行历史（含失败与跳过），`traceId` 过滤，`includeRequest` 取回原文 |

**失败语义（编排关键）**：

- 断言不满足 → `esb_tcp_send` 抛 `E-ASSERT-001`（message 里带响应正文摘要），加 `softAssert:true` 改为返回 `ASSERT_FAIL` 文本。
- 批量用例有失败 → `esb_tcp_batch` 抛 `E-TEST-001`（message 列出失败用例），加 `allowFailure:true` 只回报统计。
- 传输/协议错误照旧抛 `E-CONN-* / E-IO-* / E-PROTO-*`。
- 因此 workflow 的 `call: tool` 步骤天然把「用例未通过」判为步骤失败，配合 `continueOnError` 可容忍预期失败。

`esb_tcp_send` 常用参数：

```jsonc
{
  "target": "crm-esb",              // 或 host + port 临时探测
  "session": "crm-esb-gbk",         // 同一目标多套协议参数时区分会话
  "request": "{\"txn\":\"1001\"}",  // 与 requestHex 二选一
  "protocol": { "ishead": true },   // 临时覆盖（其余取目标配置）
  "dryRun": true,                   // 只组包，返回帧十六进制
  "includeHex": true,               // 结果附带请求/响应十六进制
  "assertContains": ["SUCCESS"],     // 响应断言
  "timeoutMs": 8000
}
```

批量用例既可以内联，也可以指向工作区内的用例文件（兼容 tcp-client 的 `caseId` / `connection` / `protocol` / `requestText` / `assertions` 格式）：

```json
{
  "caseId": "order-query",
  "caseName": "订单查询",
  "enabled": true,
  "requestText": "ORDER|1001",
  "assertions": { "contains": ["OK"], "notContains": ["ERROR"] }
}
```

## 6. 历史与导出

- 每次执行（含失败、批量里被跳过的用例）自动写 `.esb-tcp/history.jsonl`，一条执行一行 JSON：`savedAt` / `timezone=Asia/Shanghai` / `status` / `traceId` / `target` / `mode` / `protocol` / 请求摘要与字符数 / 响应字节 / `errorCode` / `costMs`。
- 历史写盘失败只记 `console.warn`，不影响本次请求结果。
- 结果超过 48KB 时完整 JSON 落盘到 `.esb-tcp/exports/`，工具只返回预览 + 文件指针。
- `.esb-tcp/` 已被 `.gitignore` 与文件搜索/文件树忽略（`IgnorePaths.SEARCH_SKIP_DIRS`）。

## 6.5 与 Workflow / 自动化测试编排

`esb_tcp_*` 是普通注册工具，workflow 的 `call: tool` 步骤可直接编排；`validate_workflow` 通过
`knownTools`（= ToolManager 实时注册表）识别它们，不会报 `tool_unknown`。

```yaml
schema: "1.0"
document:
  dsl: "1.0.0"
  name: crm-esb-smoke
do:
  # 1) 单发 + 结构化输出，后续步骤可直接取字段
  - probe:
      call: tool
      with:
        tool: esb_tcp_send
        args:
          target: crm-esb
          request: "TRX|QUERY|1001"
          outputFormat: json        # 返回 { ok, responseText, responseBytes, traceId, ... }
      timeout:
        after: 30s

  - remember:
      set:
        tcpOk: ${ .steps.probe.output.ok }
        tcpText: ${ .steps.probe.output.responseText }

  # 2) 批量回归：有失败即步骤失败（E-TEST-001）
  - regress:
      call: tool
      with:
        tool: esb_tcp_batch
        args:
          target: crm-esb
          caseFile: .workflow/assets/tcp-cases   # 目录或单文件，兼容 tcp-client 用例格式
          stopOnFailure: false
      continueOnError: true         # 预期失败时只记录不中断，后续步骤可读 .steps.regress.tolerated

  # 3) 取值判断（表达式直接读结构化输出）
  - gate:
      when: ${ .steps.remember.tcpOk == true }
      call: tool
      with:
        tool: esb_tcp_send
        args: { target: crm-esb, request: "TRX|CONFIRM|1001", assertContains: ["SUCCESS"] }
```

编排要点：

1. **断言失败必须是步骤失败**：`esb_tcp_send` 默认抛 `E-ASSERT-001`，`esb_tcp_batch` 默认抛 `E-TEST-001`，
   这样 `continueOnError`、步骤 `status`、`then: exit`、失败统计都能按预期工作。
   需要「只记录不失败」时用 `softAssert:true` / `allowFailure:true`。
2. **结构化输出**：`outputFormat: "json"` 时 `steps.<name>.output` 是对象，可直接
   `${ .steps.<name>.output.responseText }` / `.responseBytes` / `.traceId` / `.ok`。
3. **agent 步骤需显式授权**：`esb_tcp_send` / `esb_tcp_batch` 不在默认只读工具集内，
   `call: agent` 步骤必须写 `with.tools: [esb_tcp_send, esb_tcp_batch]`；
   `esb_tcp_list_*` / `open_session` / `close_session` 默认可用。
4. **评估 Agent 不可发包**：`esb_tcp_send` / `esb_tcp_batch` 在 `EVALUATOR_FORBIDDEN_WRITE_TOOLS` 中，
   evaluator 步骤即使显式声明也会被移除。
5. **并发**：同一 `sessionId` 的请求在 Worker 内串行；需要并发压测时用多个 `session` 名。
6. **超时**：步骤 `timeout.after` 触发取消时，Worker 只中断该会话 socket，其他会话不受影响。

## 7. 错误码与排障

| 错误码 | 含义 | 常见处理 |
| --- | --- | --- |
| `E-REQ-001` | 工具参数非法（缺 request、hex 奇数、会话名非法等） | 按提示补参数 |
| `E-CONF-001` | 配置缺失/非法（JSON、port、重复 id、msglength） | 修 `.esb-tcp/tcp-targets.json` |
| `E-CONN-001` | 连接失败（拒绝/不可达） | 核对 host/port、服务是否启动 |
| `E-CONN-002` | 连接超时 | 调大 `connectTimeoutMs`，查防火墙 |
| `E-IO-001` | 发送失败/超时 | 目标不再收包；长连接会自动重连重试 |
| `E-IO-002` | 读取失败/超时 | 调大 `readTimeoutMs`；确认服务端会回包 |
| `E-PROTO-001` | 头部解析失败 | 核对 `strhead`/`msglength` 与服务端一致 |
| `E-PROTO-002` | 长度非法/超限 | 核对 `ishead`；必要时调大 `maxBodyBytes` |
| `E-PROTO-003` | 报文不完整（连接提前关闭） | 服务端未回包即断开，或长度字段不一致 |
| `E-ENC-001` | 编码/解码失败 | 确认 `encoding` 受支持且与服务端一致 |
| `E-ASSERT-001` | 断言失败（默认抛错；`softAssert:true` 时仅标记 ASSERT_FAIL） | 看响应正文确认业务返回 |
| `E-TEST-001` | 批量用例存在失败（`allowFailure:true` 时不抛） | 看失败用例清单与历史记录 |
| `E-SESSION-001` | 会话不存在（未带配置发送） | 用 `esb_tcp_open_session` 或直接 `esb_tcp_send` |
| `E-ENV-001/002/003` | Worker 不可用/退出/请求中断 | 首次使用先构建 Worker；崩溃后自动重启 |

排障顺序：`esb_tcp_list_targets` → `esb_tcp_send { dryRun: true }` 核对头部与长度 → 实发 →
`esb_tcp_list_history { includeRequest: true }` 复盘 → 必要时 `includeHex: true` 看原始字节。

## 8. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ESB_TCP_CONFIG_PATH` | — | 显式指定配置文件 |
| `ESB_TCP_WORKER_ENTRY` | — | 显式指定 Worker bundle（`dist/workers/esbTcpWorker.cjs`） |
| `ESB_TCP_NODE_PATH` | `process.execPath` | 指定运行 Worker 的 Node/Electron |
| `ESB_TCP_DISABLED=1` | — | 关闭全部 `esb_tcp_*` 能力 |
| `ESB_TCP_IDLE_TIMEOUT_MS` | `600000` | Worker 空闲回收 |
| `ESB_TCP_REQUEST_TIMEOUT_MS` | `60000` | 单次 IPC 兜底超时 |
| `ESB_TCP_MAX_SESSIONS` | `8` | Worker 启动时的会话上限（配置文件优先） |
| `ESB_TCP_WORKER_HEAP_MB` | `256` | Worker 堆上限 |

## 9. 构建与打包

```bash
pnpm --filter deepseek-ide-agent-electron run build:esb-tcp-worker
```

- 入口 `server/src/esbtcp/esbTcpWorkerMain.ts` → 产物 `electron/dist/workers/esbTcpWorker.cjs`（CJS，单文件）。
- `electron-builder.yml` 的 `extraResources` 已把 `dist/workers` 全量拷到 `resources/workers`，打包后走 `resourcesPath` 查找。
- `scripts/package-probe.cjs` 的 `runtime:esb-tcp-worker` 会拉起 Worker 做一次真实 TCP 往返（`00009PONG`）自检。

## 10. 与 tcp-client（Java 桌面版）的对应关系

| tcp-client 能力 | 本工具 |
| --- | --- |
| GUI 连接区 / 协议参数区 | `.esb-tcp/tcp-targets.json` + 工具参数覆盖 |
| `socketchannel` 收发 + 半包循环 | Worker `TcpSession`，`E-PROTO-003` 兜底 |
| `LengthCodec` 字符串头/二进制头 | `esbTcpCodec.buildHead` / `parseHeadLength` |
| 长连接复用 + 失败重连 | `mode: "LONG"`，连接级失败重连重试一次 |
| 批量执行用例 + 断言 + 跳过 | `esb_tcp_batch`（`contains` / `notContains` / `enabled`） |
| 历史自动保存与恢复 | `.esb-tcp/history.jsonl` + `esb_tcp_list_history` |
| 手工点按回归 / JMeter 压测脚本 | workflow `call: tool` 编排（`outputFormat: json` 取数、断言失败即步骤失败、`continueOnError` 容忍已预期失败） |
| 北京时间与脱敏日志 | `formatBeijingTime`（Asia/Shanghai）/ `maskSensitive` |
| CSV 结果导出 | 历史 JSONL + `.esb-tcp/exports/*.json`（超限结果） |

## 11. 安全边界

1. 配置与历史只在本机工作区（`.esb-tcp/`），已被 `.gitignore` 与搜索/文件树忽略。
2. 工具输出会对账号/证件号/手机号/密码等键值脱敏（`maskSensitive`），默认不打印原始报文十六进制（需显式 `includeHex`）。
3. `dryRun` 可在不建连、不发包的前提下核对组包参数，适合生产报文预检。
4. 评估 Agent 默认只允许 `esb_tcp_list_*` 观察；`esb_tcp_send` / `esb_tcp_batch` 会写下游业务系统，被列入 `EVALUATOR_FORBIDDEN_WRITE_TOOLS`。
