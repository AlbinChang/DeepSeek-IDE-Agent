---
name: likec4-architecture
description: 用 LikeC4（C4 模型）画企业级架构图：从自然语言/架构材料生成模型、按企业规范校验修复、导出 SVG/PNG，并可固化成可复用 workflow。
triggers:
  - likec4
  - c4模型
  - c4 模型
  - 架构图
  - 系统上下文
  - 容器图
  - 组件图
  - 部署图
  - 架构设计
  - 企业架构
---

# LikeC4 架构图工作流（企业规范优先）

## 1. 选型：什么时候用 LikeC4

| 场景 | 选择 |
|---|---|
| 系统/容器/组件分层、需要多人复用、需要企业规范与评审 | **LikeC4**（本技能） |
| 单张示意图、流程图、时序图、ER 图、无层级关系 | `read_skill("svg-diagram")`（SVG / Mermaid） |
| 3D 空间示意、算法可视化动画 | `read_skill("3d-asset")` |

LikeC4 的产物是**可 diff 的 DSL 文本**（`.c4/*.c4`），能随仓库走评审与版本管理；这是它相对手绘 SVG 的核心价值，不要为了省事退回手写 SVG。

## 2. 开工前必须做的两件事

1. **看企业样例图**：`list_likec4_templates` → 有模板就用 `read_file` 读原文，对齐 kind 分层、id 风格、metadata 约定、视图组织方式。样例比任何描述都准确。
2. **看企业规则**：`check_likec4_rules`（不传参数）。
   - 返回 `status: "no-rules"` 表示还没配规范：把 `sample` 里的骨架按企业惯例改好，用 `check_likec4_rules({ rules: {...}, write: true })` 落盘到 `.c4/likec4.rules.json`，**并向用户确认这份规则**再继续。
   - 返回具体问题时先看 `rulesFile` 确认读的是哪份规则。

## 3. 标准流程（自然语言/架构材料 → 合格架构图）

```
材料 → 提炼元素与关系 → create_likec4_model → validate → check_rules → 修复 → export → 汇报
```

1. **提炼**：从材料里抽出 人（actor）/ 外部系统 / 系统（system）/ 容器（container）/ 组件（component）/ 数据库（database），以及它们之间的数据流或调用。**不要虚构材料里没有的元素**；不确定的层级先放 system，再在追问中细化。
2. **一次写全模型**：`create_likec4_model` 传入完整 DSL（specification + model + views）。首次就包含：
   - `specification` 里声明所有用到的 element kind 与 relationship kind；
   - 每个元素带 `title "中文业务名"`，重要的带 `description`；
   - 按企业规则补 `metadata`（如 `owner`）；
   - **至少一张系统上下文视图**（include *），复杂系统再加容器/组件视图。
3. **语法校验**：`validate_likec4_model`。返回 `status: "error"` 时按 `file:line:column` 修，`text` 里只显示前 12 条错误——先修最前面（通常是根因）。
4. **规范校验**：`check_likec4_rules`。逐条按 `issue.fix` 修；`error` 必须清零，`warning` 尽量清。
5. **迭代修改**：`update_likec4_model`（先 `read_file` 拿全文，再整篇写回）。并行会话可能同时改同一文件——保留工具返回的冲突提示，重新读取后再写，不要强行覆盖。
6. **导出**：`export_likec4_svg`（默认矢量，优先）或 `export_likec4_png`（需要位图时）。产物在 `likec4-exports/svg|png/`，重复导出内容未变会自动跳过。
7. **汇报**：给出模型路径、视图清单、规则通过情况、导出产物路径。**不要声称已经"打开预览"**——预览只在对话界面（有 UI）可弹，workflow 里不可用。

## 4. DSL 约定（企业可读性优先）

- **id**：小写 + `.` 分层，父层是子层的 id 前缀（`shop` → `shop.web`、`shop.payment`）。这是子元素上限规则与可读性的基础。
- **kind 选择**：`actor`（人/外部角色）/ `system`（独立系统）/ `container`（系统内的可部署单元）/ `component`（容器内的模块）/ `database`（存储）。
- **title**：中文业务名，不要用 id 当标题。
- **description**：一句话写清职责与边界，不写实现细节。
- **relationship**：带语义 label（"调用 HTTP"、"订阅事件"、"SQL"），不要写空箭头。
- **views**：视图 id 用 `system-context` / `container-view` / `component-xxx` 这类可读命名；每个视图给 `title`。

## 5. 固化成可复用 workflow（给架构师用）

把"材料 → 图"固化成 workflow 后，架构师只需提供输入。骨架：

```yaml
document:
  dsl: 1.0.0
  namespace: arch
  name: architecture-diagram
  version: 1.0.0
  title: 生成企业架构图
  input:
    schema:
      type: object
      required: [material]
      properties:
        material: { type: string, description: "架构材料：系统清单/调用关系" }
        modelName: { type: string }
do:
  - check-rules:
      call: tool
      with:
        tool: check_likec4_rules
        args: {}
  - create-model:
      call: agent
      output:
        schema:
          type: object
          required: [content]
          properties:
            content: { type: string }
      with:
        prompt: |
          按企业 LikeC4 规范，把下面的材料写成完整 DSL（specification + model + views）。
          必须带 description 与 metadata.owner；至少一张系统上下文视图。
          材料：${ .inputs.material }
  - write-model:
      call: tool
      with:
        tool: update_likec4_model
        args:
          path: ${ .inputs.modelName }
          content: ${ .steps.create-model.output.content }
  - validate:
      call: tool
      with:
        tool: validate_likec4_model
        args: {}
  - rules:
      call: tool
      with:
        tool: check_likec4_rules
        args: {}
  - export:
      call: tool
      with:
        tool: export_likec4_svg
        args: {}
```

要点：
- `call: tool` 节点直接调用 likec4 工具（`with.tool` + `with.args`），不需要经过 Agent 推理；
- 校验类工具返回结构化 `status`：`ok` / `error`，`status: "error"` 会让该步骤失败，从而**阻断后续导出**——这是天然的质量门。若希望"校验失败仍继续但记录"，在该步骤加 `allowErrorResult: true`；
- workflow 内**不会弹预览窗口**（无 UI 上下文），需要图片就用导出工具；
- 让 Agent 生成 DSL 的步骤（`call: agent`）务必用 `output.schema` 约束成 `{ content: string }`，避免把解释性文字写进 `.c4` 文件。

## 6. 常见错误与修法

| 现象 | 原因 | 修法 |
|---|---|---|
| `validate` 报某行 parse error | DSL 块没闭合、kind 未在 specification 声明 | 先补 `specification`，再查括号/引号 |
| 视图空 / 只显示部分元素 | `include` 范围太窄或视图引用了不存在的元素 | 上下文图用 `include *`；detail 视图显式列元素 |
| 关系画不出来 | 端 id 拼错（如 `shop.web` 写成 `web`） | 用完整层级 id，并在 `validate` 里确认无 error |
| 规则报 id-pattern | id 用了驼峰/下划线 | 改成 `kebab-case` 或点号分层，并同步改引用 |
| 规则报 require-metadata | 缺 `metadata { owner "..." }` | 在元素块内补 metadata |
| PNG 导出报尺寸超限 | 单视图元素过多（>8000px 或 >40MP） | 拆 detail 视图，或改用 `export_likec4_svg` |
| 写入报"已被其它会话修改" | 并行会话/工作流同时改同一模型 | 重新 `read_file` 后整篇写回，不要盲写 |

## 7. 边界（如实告知用户）

- 预览窗口需要 UI 上下文；workflow 跑完后给的是**模型文件 + 导出图片**。
- 单模型文件上限 1 MiB；解析/导出有超时（默认 60s 解析、120s 导出），超大模型应拆分。
- 企业规则是加成，不是语法校验：规则文件缺失时工具返回 `no-rules` 与骨架，不阻断出图。