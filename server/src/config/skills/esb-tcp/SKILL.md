---
name: esb-tcp
description: 企业内网 TCP（ESB/前置/主机交易）接口测试规范；涉及 tcp 报文、组包解包、msglength/strhead/ishead、短连接/长连接、批量回归、esb_tcp_* 工具时使用。
triggers:
  - tcp
  - esb
  - 报文
  - 组包
  - 拆包
  - 解包
  - 前置
  - 主机交易
  - msglength
  - strhead
  - ishead
  - socket
---

# ESB TCP 接口测试规范

## 0. 一句话原则

内网 TCP 接口只经 `esb_tcp_*` 工具访问；先确认目标和协议参数，再 `dryRun` 核对组包，最后实发。
**禁止**用 `run_powershell_command` 拼 `telnet`/`nc`/自写脚本，也禁止用 `read_file` 读 `.esb-tcp/` 里的配置。

## 1. 选工具

| 需求 | 工具 |
| --- | --- |
| 看有哪些目标 | `esb_tcp_list_targets` |
| 显式建会话 / 改配置后重连 | `esb_tcp_open_session`（`force:true` 强制重连） |
| 看会话状态 | `esb_tcp_list_sessions` |
| 关闭会话 | `esb_tcp_close_session`（`all:true` 全部关闭） |
| 发一条报文 | `esb_tcp_send` |
| 批量回归 | `esb_tcp_batch` |
| 复盘上次怎么调的 | `esb_tcp_list_history` |

## 2. 标准流程

1. `esb_tcp_list_targets` 确认 `target`（只配了一个目标时可省略）。
2. 组包参数不确定时先 `esb_tcp_send { target, request, dryRun: true }`：
   核对 `head="00025"`、`requestBytes`、帧十六进制是否符合服务端约定。
3. 实发 `esb_tcp_send { target, request }`，读结果里的 `head` / `response` 长度 / `--- response text ---`。
4. 结果不符合预期时：
   - 头部对不上 → 调 `strhead` / `msglength`；
   - 长度差一个头 → 调 `ishead`；
   - 中文乱码 → 调 `encoding`（GBK/UTF-8），或加 `includeHex: true` 看原始字节；
   - 报文太大 → 调 `maxBodyBytes`。
5. 同一个目标不要反复盲试参数：先把 `dryRun` 的头部与长度对齐。

## 3. 连接模式

- **默认短连接（SHORT）**：企业内部常见「一请求一连接」，每次发送新建 socket，收包立即关闭。
  这是首选；除非服务端明确要求保持会话。
- **长连接（LONG）**：仅当服务端按会话保持状态（登录态、序列号）时才用。连接级失败会自动重连并重试一次。
- 同一目标需要两套协议参数时，用 `session` 区分（如 `crm-esb-gbk` / `crm-esb-utf8`），不要互相覆盖。

## 4. 参数速查

```jsonc
// 字符串头 5 位、头部计入总长、GBK 报文（常见老前置）
{ "target": "crm-esb", "request": "TRX0001|6222...",
  "protocol": { "msglength": 5, "strhead": true, "ishead": true, "encoding": "GBK" } }

// 二进制 4 字节大端头
{ "target": "oms-esb", "request": "ping",
  "protocol": { "msglength": 4, "strhead": false, "ishead": true } }

// 直接发原始字节（跳过文本编码）
{ "target": "crm-esb", "requestHex": "0x01 02 03 FF" }

// 临时探测（无配置文件）
{ "host": "10.1.1.10", "port": 9000, "request": "PING",
  "protocol": { "msglength": 5, "strhead": true, "ishead": false } }
```

## 5. 断言与批量

- `assertContains` / `assertNotContains` 只做文本包含判断。**断言失败默认抛 `E-ASSERT-001`**
  （message 带响应正文摘要），这是 workflow 判定「用例未通过」的依据；
  探索阶段想看完整报文且不中断，加 `softAssert: true`。
- `esb_tcp_batch` 有失败默认抛 `E-TEST-001`；只想要统计加 `allowFailure: true`。
- `outputFormat: "json"` 返回结构化对象（`ok` / `responseText` / `responseBytes` / `traceId` / `protocol` …），
  workflow 步骤可直接用 `${ .steps.<name>.output.responseText }` 取值。
- 批量用例：

```jsonc
{ "target": "crm-esb",
  "cases": [
    { "caseId": "query", "request": "Q|1001", "assertContains": ["OK"] },
    { "caseId": "regress", "request": "R|1002", "assertNotContains": ["ERROR"] },
    { "caseId": "manual", "request": "M", "enabled": false }
  ],
  "stopOnFailure": false }
```

- 用例也可以放文件（工作区路径）：单文件、数组、或目录；兼容 tcp-client 的
  `caseId` / `caseName` / `enabled` / `requestText` / `connection` / `protocol` / `assertions` 字段。

## 5.5 Workflow 编排（自动化测试）

```yaml
- probe:
    call: tool
    with:
      tool: esb_tcp_send
      args: { target: crm-esb, request: "PING", outputFormat: json }
- remember:
    set:
      tcpOk: ${ .steps.probe.output.ok }
      tcpText: ${ .steps.probe.output.responseText }
- regress:
    call: tool
    continueOnError: true            # 预期失败时只记录，不中断后续步骤
    with:
      tool: esb_tcp_batch
      args: { target: crm-esb, caseFile: .workflow/assets/tcp-cases }
```

- 断言失败默认抛 `E-ASSERT-001`、批量失败抛 `E-TEST-001`，步骤状态即为 `failed`；
  需要「只统计不失败」用 `softAssert:true` / `allowFailure:true`。
- agent 步骤要发包必须显式写 `with.tools: [esb_tcp_send, esb_tcp_batch]`（默认只读集不含它们）。
- 步骤超时触发的取消只中断对应会话，不影响其他会话。

## 6. 错误码处理

| 错误码 | 处理 |
| --- | --- |
| `E-CONN-001` / `E-CONN-002` | 地址/端口/服务状态；先用 `host/port` 临时探测定位 |
| `E-IO-002` | 读取超时：确认服务端会回包，必要时调大 `readTimeoutMs` |
| `E-PROTO-001` | 头部不是期望格式：核对 `strhead` 与 `msglength` |
| `E-PROTO-002` | 长度非法/超限：核对 `ishead` 与 `maxBodyBytes` |
| `E-PROTO-003` | 连接提前关闭：多半是服务端未回包即断开，或长度字段解析错 |
| `E-ENC-001` | 字符集：改 `encoding` |
| `E-CONF-001` | 配置文件非法：按报错定位到字段 |
| `E-ASSERT-001` | 业务返回不符：看响应正文，不要用同样参数重试 |

## 7. 上下文预算

- 响应正文默认上限 48KB，超限时完整结果落盘到 `.esb-tcp/exports/`，用 `read_file` 分段查看。
- 大报文优先用 `requestHex` 精确构造，避免长文本转义歧义。
- 历史查询默认只给摘要；需要复现时用 `esb_tcp_list_history { includeRequest: true }`。
