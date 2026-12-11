# 工具参数别名归一化（提升 Agent 工具成功率）（2026-12-11 20:05）

## 任务要求

### 用户原始 QUERY

> 阅读图像，search_in_file工具报错了，优化一下，看看pattern字段、query字段能不能在工具层统一归化，提升工具成功率

附件 `image(18).png`：Agent 调用 `search_in_files` 时传 `{pattern, path, regex, maxResults}`，被工具层以 `INVALID_TOOL_ARGS ... query 缺少必填字段` 拒绝。

### 明确调整

无。

### 需求清单

- r1（must）：让 `search_in_files` 对 `pattern` 与 `query` 两种写法都接受，不再因此失败。
- r2（must）：在**工具层统一归一化**（不是改单个工具），覆盖其它工具的同类别名问题，提升整体成功率。
- r3（must）：归一化不得覆盖/误伤工具 schema 里本就合法的同名字段；不得放宽既有校验强度（真正缺参数时仍要报错）。
- r4（must）：补测试（别名命中、不覆盖已有值、不抢合法字段、类型收窄、真缺参仍失败），不放宽断言。
- r5（must）：沿既有基线（server 174 文件 / 1661 通过、client 38 文件 / 235 通过），不回归；不创建 Git 提交。

## 环境理解

- 报错来源：`server/src/services/ToolManager.ts:243`（`INVALID_TOOL_ARGS`）。
- 工具定义：`server/src/services/AgentService.ts:560-600`，`required: ['query']` 在 `:575`。
- 已存在工具名别名表 `server/src/tools/toolNames.ts:13`（`search_files → search_in_files`），但**没有参数级别名**。
- 待确认：ToolManager 校验对未知字段是否严格拒绝；search_in_files 实现是否已支持 regex/多模式。

## 规划及进度

### 当前计划

- [x] T1 取证：读 ToolManager 校验实现、search_in_files 定义与实现、是否有既有归一化。
- [x] T2 设计：别名表 + 生效条件（仅必填、不覆盖、不抢合法字段）+ 类型收窄 + 提示文案。
- [x] T3 实施：新增归一化模块并接入 ToolManager；补日志/提示。
- [x] T4 测试与回归：单测 + 该工具集成用例 + server 全量。

### 未解决项与下一步

- 生产包需重建才生效：`electron\release\win-unpacked` 仍是 16:00 版本（本次改的是 server 源码，打包后才会带上）。
- 同义组目前 11 组，是覆盖率与误伤风险的平衡；后续若发现其它高频错写法，往 `SYNONYM_GROUPS` 加一组即可。

## 关键证据及证据分析

### T3 实施记录
- 新增 `server/src/services/toolArgAliases.ts`：`SYNONYM_GROUPS`（11 组）、`listArgAliases`、`normalizeArgAliases`（五条生效条件，未命中返回原引用）。
- `ToolManager.ts` 四处改动：顶部 import（第 2 行）；`executeTool` 在 `coerceParams` 前调归一 + 命中日志；`getAITools` 同样接入；`validateParams` 失败文案追加「必填字段的同义写法」。
- 新增 `server/src/services/toolArgAliases.test.ts`：9 例纯函数 + 2 例 ToolManager 集成（含截图里的真实参数）。
- `server tsc --noEmit`：0 错。

### T1 取证结果
- 校验链路：`ToolManager.executeTool:366` `coerceParams()` → `:368` `validateParams()`（第二处入口 `:456-458`，workflow 路径）。
- `coerceParams`（`:143-224`）已做类型矫正（字符串数字/布尔、字符串化对象/数组、单对象→数组）与 enum 归一；**没有字段级别名能力**（`:217` 注释提到 x-alias，但全仓 grep 无 x-alias 实现，实际只做 enum canonicalize）。
- `collectSchemaIssues`（`:252-330`）只校验 required 缺失与已声明字段类型，**不拒绝未声明字段**（无 additionalProperties 检查）→ 因此 `pattern` 不会报“未知字段”，只会因 `query` 缺失而报 `缺少必填字段`（`:243`）。
- `search_in_files`：`AgentService.ts:562-600`，`required:['query']`（`:575`），其余 `path/glob/regex/caseSensitive/maxResults/contextLines` 均可选。

### T2 设计
- 新增纯函数模块 `server/src/services/toolArgAliases.ts`：同义组表 + `normalizeArgAliases(args, schema)`。
- 生效条件（防误伤）：① 只处理 `schema.required` 里的字段；② 规范字段已有值则不覆盖；③ 同义成员若本身是该 schema 的已声明属性则不抢；④ 仅接受 string/number/boolean 标量；⑤ 双向（required 是 `pattern` 而模型传 `query` 也能补）。
- 类型收窄交给现有 `coerceParams`；未命中时保持原行为（照旧报 `INVALID_TOOL_ARGS`）。
- 额外：校验失败文案里为必填字段附上“可接受的同义写法”，帮模型自我修正。
- 接入点：`executeTool` 两处（`:366` 与 `:456`）在 `coerceParams` 之前调用。

## 工具使用与问题反馈

（暂无。）

### T4 验证结果
- `server/src/services/toolArgAliases.test.ts`：11 例全过（含截图里的真实参数 `{pattern, path, regex, maxResults}`）。
- `server/src/services/ToolManager.test.ts`：13 例全过（未受影响）。
- server 全量：**175 文件 / 1672 通过 / 47 跳过**（基线 174 / 1661，+1 文件 / +11 用例）。
- `server tsc --noEmit`：0 错。

## 中间产物与文档

- 新增：`server/src/services/toolArgAliases.ts`、`server/src/services/toolArgAliases.test.ts`。
- 修改：`server/src/services/ToolManager.ts`（import、executeTool、getAITools、validateParams 文案）。
- 未创建 Git 提交。