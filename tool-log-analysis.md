# Agent 工具日志异常分析

## 任务要求

### 用户原始 QUERY
> "D:\A股高价值股票\.tools\tools.log"
> "D:\A股高价值股票\.tools\tools.2026-12-07T15-23-52-166.log"
> "D:\A股高价值股票\.tools\tools.2026-12-07T15-12-49-382.log"
> 这是用户真实使用Agent的tool日志，重点关注异常信息，深入分析根因，如果是bug，可以优化一下，如果是模型幻觉，概率比较低可以不用优化，概率高的话，可以深度思考一下怎么优化再决定落地

### 明确调整
暂无。

### 需求清单
- r1（must / content_quality）：完整分析三份真实工具日志，重点关注异常、失败、超时和错误堆栈。
- r2（must / content_quality）：区分代码 bug、环境/业务失败、模型误调用或幻觉，给出可追溯证据与根因，不凭异常字面猜测。
- r3（must / content_quality）：证据充分的代码 bug 实施修复；低概率模型误调用可记录不优化，高概率幻觉需评估并决定是否增加护栏。
- r4（must / delivery）：若修改代码，补充受影响测试并执行复验；交付异常清单、根因、处置和验证结果。

## 环境理解
- 日志目录：`D:\A股高价值股票\.tools`。
- 代码工作区：`D:\web-ide-agent`。
- 日志文件：`tools.log`、`tools.2026-12-07T15-23-52-166.log`、`tools.2026-12-07T15-12-49-382.log`。
- 未知：日志格式、大小、异常是否已恢复、是否为历史旧版本代码产生。

## 规划及进度
### 当前计划
- [x] 扫描三份日志的异常分布并回读关键上下文。
- [x] 对照当前代码确认根因和是否仍可复现。
- [x] 修复 `office_validate` 错误详情透出，以及两个股票文档生成器的 OpenXML 子节点顺序；对模型幻觉按发生概率/影响决定是否加护栏。
- [x] 运行受影响测试与静态检查，输出交付结论。

### 未解决项与下一步
三份 JSONL 共 889 行均成功解析，已完成根因归类、最小修复和复验。既有正式 DOCX 未重新生成或发布；其中已确认的 2 个 schema 错误需下次重跑生成流程后才会消除。

## 关键证据及证据分析
- 日志规模：210 + 321 + 358 = 889 行；约 2.5MB；无损坏 JSON。
- `office_validate` 多次只有 `[2]` Mixed CJK/Latin punctuation，却输出 `[fail]` 与 `officecli_error`。真实 officecli 只读复现确认文档有 2 个 schema 错误：`/w:styles[1]/w:style[36]` 的 `w:rPr` 顺序错误，以及 `/w:styles[1]/w:style[36]/w:tblStylePr[1]/w:tcPr[1]` 的 `w:tcBorders` 顺序错误。当前工具吞掉 `data.errors`，导致日志看不到真正原因；这是 Agent 可观测性 bug，失败判定本身正确。
- 当前 `stockpotential/render_docx.py` 与 `stockweekly/render_docx.py` 的 `TABLE_STYLE` 仍分别将 `w:rPr` 放在 `w:tblPr` 后、`w:tcBorders` 放在 `w:shd` 后，违反 OpenXML 顺序，是真实文档生成 bug。
- 脚本真实 bug：早期 render_article 调用把 `bold_cols=2` 传入 tuple 参数导致 `TypeError: argument of type int is not iterable`，日志后文已通过修正调用恢复，不属于 Agent 工具缺陷。
- 模型误用：多条 PowerShell 失败由内联 python -c、引号/括号/$() 拼接或不存在路径导致；已有工具提示建议落盘脚本，无需先改代码。
- 正常业务失败：neg_gate 的 FAIL 是故意负向用例，不应计入缺陷。
- `run_workflow` 的 `result:null` 对应 `WORKFLOW_ENGINE_UNAVAILABLE` 禁用协议；`view_image` 的 `result:null` 是成功返回图片内容在日志中的脱敏序列化，均非异常。

## 工具使用与问题反馈
- `stockweekly/tests/neg_gate.py` 在复制现有产物后的基线阶段输出 `None/None（exit 1）`，未进入负向用例，也未执行本次修改的源码，因此不作为本次回归通过或失败证据；不为该无关基线问题修改业务数据。
- 真实 schema 复验初次同进程加载两个生成器时发生 `common.py` 模块路径串用；改用隔离进程后通过。该问题仅属于临时验证脚本。
- 新增顺序测试初次缺少片段 XML 的 `xmlns:w`，修正测试夹具后通过。

## 修复与验证结果
- `server/src/tools/OfficeTools.ts`：新增 `formatOfficeSchemaErrors`，`office_validate` 失败时展示 `data.errors` 的类型、原因、path、part，并按 limit 截断；失败判定协议不变。
- `server/src/tools/OfficeTools.test.ts`：新增 2 项回归测试；目标文件 17/17 通过，`npm run typecheck` 通过，`git diff --check` 通过。
- `stockpotential/render_docx.py`、`stockweekly/render_docx.py`：将 Table 样式的 `w:rPr` 移到 `w:tblPr` 前，将 `w:tcBorders` 移到 `w:shd` 前。
- 两个 `tests/test_openxml_style_order.py`：各 1/1 通过。
- 两个生成器分别在临时目录构建 reference DOCX，真实 officecli 1.0.163 均返回 `Validation passed: no errors found.`。
- `stockpotential/tests/neg_gate.py`：53/53 符合预期。
- 模型误用处置：PowerShell 引号、正则和路径错误已有明确 stderr 与落盘建议，不增加额外护栏；`replace_in_file` 单次 oldText 不匹配属于低频模型输入错误，不优化。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\tool-log-analysis.md`。
- 结构化失败明细：`C:\Users\zhang\AppData\Local\Temp\tool-log-analysis.json`。
