---
name: office-docs
description: Word/Excel/PowerPoint（docx/xlsx/pptx）的读写、批量编辑、模板填充与交付校验规范，基于 officecli 内核。
triggers:
  - pptx
  - docx
  - xlsx
  - powerpoint
  - excel
  - word
  - 电子表格
  - 表格
  - 工作表
  - 工作簿
  - office
  - 公文
---

# Office 文档规范（docx / xlsx / pptx）

## 0. 路由：先判断载体

| 用户要的产物 | 走哪里 |
| --- | --- |
| `.pptx` / `.docx` / `.xlsx` 文件 | 本技能 + `office_*` 工具 |
| 用户只说「PPT / 幻灯片」、未指定文件格式 | `read_skill("ppt-design")` 出 HTML 幻灯片，并在回复里说明可改出 `.pptx` |
| HTML / SVG 网页幻灯片 | `read_skill("ppt-design")` |
| Markdown / 纯文本报告 | `read_skill("doc-writing")` |
| `.md` / `.html` 转 PDF | `read_skill("md-to-pdf")`（officecli 的 pdf 模式需 exporter 插件） |

`office_*` 只处理 `.docx/.xlsx/.pptx`；`.doc/.xls/.ppt` 旧格式请让用户在 Office 里另存为新格式。

## 1. 工具与职责

- `office_read`：`outline` 结构树 / `text` 正文 / `element` 单节点（含子节点）/ `query` 选择器 / `stats` 统计 / `issues` 问题 / `forms` 表单域 / `dump` 可回放脚本 / `raw` 原始 XML。
- `office_edit`：`create` 建空白文档；`operations` 一次原子 batch（`add/set/remove/move/swap`）；`merge` 套 `{{key}}` 模板。
- `office_render`：`screenshot`(png) / `html` / `svg` / `pdf`，产物落工作区，供用户或视觉复核。
- `office_validate`：OpenXML schema + issues 清单，**交付门禁**。
- `office_help`：查可写属性/取值；`skill:"pptx"|"word"|"excel"` 拉取内置排版范式（较长，按需用）。

**铁律**：禁止 `read_file` 读 Office 文件、禁止 `write_file` 改、禁止解压后手改 XML（会破坏 `[Content_Types].xml` 与关系表）。

## 2. 核心流程

1. `office_read(mode:"outline")` 摸清结构；已有文件再按需 `element` / `text` 看细节。
2. 用 `append_todo` 拆任务（章节 / 页 / 工作表），一次规划到位。
3. `office_edit` 用**一个 batch** 提交同类修改；失败整体回滚，按返回的 `code`+`suggestion` 修正后重试。
4. `office_validate`：schema 必须通过、issues 中 error 级问题必须清零。
5. 需要视觉确认时 `office_render(mode:"screenshot")` 出图（或 `grid` 拼缩略图）；交付时给出文件路径与关键结构说明。
6. 最终回复前 `office_read` 回读关键字，确认用户点名内容真的写入。

## 3. 路径与单位

- 路径 1 基：pptx `/slide[1]/shape[2]`、docx `/body/p[1]`、xlsx `/Sheet1/A1`（A1 引用，不是行列下标）。
- 不确定结构时先 `dump` 看真实路径，再按 dump 结果组织 batch。
- 长度单位 `cm` / `pt`；颜色 `#RRGGBB`；角度用度。

## 4. PPTX 要点

- 默认 16:9 = 960×540pt；版心建议左右留白 ≥ 3cm、标题区高 3–4cm。
- 新页：`{"command":"add","parent":"/","type":"slide"}`；文本框：`type:"shape"` + `props:{text,x,y,width,height}`。
- 文本样式：`fontSize`（正文 ≥ 14pt、注释 ≥ 10pt）、`bold`、`color`、`align`、`fill`、`line`。
- 每页只讲一个论点；关键数字用大字号指标卡；禁止整页裸文本堆叠、禁止用重复页凑数。
- 交付前用 `stats` 检查 `slidesWithoutTitle`，用 `issues` 检查溢出与低对比。

## 5. DOCX 要点

- 结构：`/body` 下 `paragraph`（`style:"Heading1"`）+ `table`；标题层级靠 style，不要靠加大字号模拟。
- 中文排版：正文首行缩进 2 字符、行距 1.5、段前段后 6pt；标题用「微软雅黑 / 黑体」，正文「宋体 / 微软雅黑」。
- 表格：显式设置表头底色与列宽，避免自动列宽导致换行错乱。
- 目录/页码等派生字段写完用 `refresh` 重算（docx + Windows + Word 可用）。
- `issues` 中「Body paragraph missing first-line indent」属常见格式问题，按建议修。

## 6. XLSX 要点

- 写值：`{"command":"set","path":"/Sheet1/A1","props":{"value":"区域"}}`；数字直接给 number。
- 公式：`props:{formula:"SUM(B2:B3)"}`，写完用 `office_read(mode:"element", path:"/Sheet1/B4")` 看 `format.computedValue` 核对（内置公式引擎，无需打开 Excel）。
- 格式：`numberformat:"#,##0.00"`、`"0.0%"`、`"yyyy-mm-dd"`、`"@"`（强制文本）。
- 表头加粗 + 冻结首行 + 合理列宽；大表用 `office_read(mode:"text", range:"Sheet1!A1:C20")` 抽样，禁止一次性拉全表。
- CSV/TSV 导入：`officecli import <file> <parent-path> <source-file>` 支持，但需经由 `run_powershell_command` 显式调用并确认 `officecli` 在 PATH、随包内置目录 `<resources>/officecli/<版本>/` 或缓存 `.officecli/<版本>/` 下。

## 7. 模板与批量

- 模板一次性做好版式，占位符写 `{{key}}`；数据侧用 `office_edit(merge:{output,data})` 批量产出。
- 同一批多文档：先建 TODO 列表，逐个 merge → validate；禁止并行写同一文件（会 `file_locked`）。

## 8. 失败处理

- `not_found`：路径索引越界，按 `suggestion` 给的范围重取；先 `office_read` 确认现有元素。
- `invalid_value` / `unsupported_property`：按提示改属性名或取值，别硬猜；必要时 `office_help`。
- `file_locked`：文件被 Word/Excel/PPT 或残留进程占用，提示用户关闭后重试（工具已自动重试 2 次）。
- 退出码 2：`success:true` + `warnings` 表示部分属性被丢弃，**必须**读 warnings 并补齐。
- 二进制缺失（仅源码工程可能发生；生产包已内置）：提示用户配置 `OFFICECLI_MIRRORS` / `OFFICECLI_PATH`（国内默认走 d.officecli.ai 与 ghproxy）。

## 9. 交付自检清单

1. 结构：标题层级 / 页码 / 工作表命名是否合理；
2. 内容：无占位符残留（`{{`）、无 TODO、无重复段落；
3. 数值：表格中的数字来自 `calculate` 或 `office_read` 的 `computedValue`；
4. 版式：`office_validate` 无 error，`issues` 无溢出 / 低对比；
5. 文件：路径、大小、修改时间已回报，并说明可复现的生成方式。
