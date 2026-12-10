# Workflow 资产三级目录与分类管理

## 任务要求

### 用户原始 QUERY

> 用户在实际使用中发现，Agent建立的工作流workflow资产会越来越多，因此工作流资产有必要分类，.workflow第一层
> 是资产主题目录，第二层是场景目录，第三层工作流资产
>
> 先深度分析用户的需求，再结合代码决策架构，确保兼容现有资产管理方式，再拆分任务，再拆解步骤，再落地实施，并设计测试案例验证，确保没有功能性能问题，直到质量满足交付状态

### 明确调整

无。

### 需求清单

- r1（must）：新工作流资产采用 `.workflow/<资产主题>/<场景>/<工作流资产>.workflow.yaml` 三层结构。
- r2（must）：兼容既有根目录、单层目录资产及其读取、校验、执行、恢复和子工作流引用，不自动迁移或破坏历史路径。
- r3（must）：工作流面板能按主题/场景分类浏览，资产增多时可定位；保留选择、运行与详情链路。
- r4（must）：Agent 新资产创建引导与目录约定一致；保留 tools/assets/.runs 系统目录。
- r5（must）：处理跨目录同名资产的歧义，避免静默执行错误工作流。
- r6（must）：补专项与性能测试，执行相关全量、类型检查、构建/打包验证；不创建 Git 提交。

## 环境理解

- 当前资产发现/读取核心：`server/src/workflow/WorkflowRegistry.ts`，递归扫描深度 3，目标三层结构恰好可容纳。
- 当前没有专门的工作流创建/重命名/删除 API；Agent 通过通用文件工具写 YAML，目录由 FileIO 自动创建。
- 现有 UI：`client/src/components/WorkflowPanel.tsx`，平铺列表，选择/运行传完整 `workflow.path`。
- 运行记录固定 `.workflow/.runs`，脚本与资源保留 `.workflow/tools`、`.workflow/assets`。
- 当前真实示例为 `.workflow/examples/*.workflow.yaml`，属于需要保留的旧布局。
- 已有测试只有一层嵌套，缺少主题/场景、同名歧义和大量资产测试。

## 规划及进度

### 架构决策

1. 不做文件迁移，不改变 run.workflowPath 与 definitionHashes 的路径语义。
2. Registry 在 summary 中增加可选 `topic`/`scenario`/`layout` 元数据；三层路径直接取两个目录，旧布局归入兼容分组。
3. 新资产创建通过更新 workflow SKILL 引导到三层目录，不新增写入 API，保持现有 FileIO 安全与创建方式。
4. 前端按元数据构建主题→场景→资产的可折叠树，增加按名称/标题/路径过滤；选择仍使用完整路径。
5. 裸 `document.name` 回退若命中多个同名资产则明确报错，要求完整路径；不静默执行排序后的第一个。

### 任务拆解与步骤

- [x] T1 Registry：统一解析层级元数据、保留旧路径、同名歧义保护、专项与性能测试。
- [x] T2 创建引导：更新 SKILL 与必要工具说明，明确新资产必须三层、旧资产兼容。
- [x] T3 前端：实现主题/场景折叠树、搜索、旧资产兼容分组与同名叶子独立选择。
- [x] T4 验证：专项测试、相关全量、client/server 类型检查、Electron 构建/生产打包。
- [x] T5 报告：记录兼容矩阵、性能结果、残余风险并导出。

### 未解决项与下一步

- 专项已通过：client 分类树/面板 6/6，server Registry/WorkflowTools 29/29；client/server 类型检查通过。
- Workflow 全量：24 文件通过、1 跳过；227 项通过、3 跳过、0 失败。
- client 全量：192/193，唯一失败仍为既有 FileEditor 全量用例（此前已验证单用例通过），本轮未改该链路。
- 真实 Electron 三层目录 E2E 通过（1/1，约 9.2s）：重启恢复、主题/场景可见、完整路径选择、运行成功、刷新与 longtask<200ms 断言通过。
- 生产打包 32/32 通过，`resources/.env` 不存在；最终报告已生成并导出，任务收尾完成。

## 关键证据及证据分析

- `WorkflowRegistry.resolveFilePath` 已支持多段相对路径；执行/恢复/子工作流均以完整路径为键，天然兼容三层。
- `scanFiles` 跳过隐藏目录，`.runs` 不会被列为资产；tools/assets 仅顶层保留。
- 裸名回退当前在全库中命中第一个同名文档，层级增多后会放大误执行风险。
- 前端 path 已是完整相对路径，树化不需要改变 IPC 或运行协议。
- 已实现 summary 的可选 topic/scenario/layout；旧 preload 无元数据时由前端按 path 回退分组。
- 新 UI 默认展开以保持旧用户习惯，支持主题/场景折叠、全部展开/折叠、关键词筛选和旧布局徽标。
- 新增性能用例：150 个三层 YAML 的 Registry 列表+直接路径读取（专项约 0.88s）；5000 个摘要的前端过滤+分组（1s 预算内通过）。

## 工具使用与问题反馈

- 已完成 server/electron 与 client 两路只读探索，未修改文件。

## 中间产物与文档

- 工作文档：`D:\web-ide-agent\workflow-asset-hierarchy-20261210.md`
- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`
- 最终报告：`D:\web-ide-agent\workflow-asset-hierarchy-report-20261210.md`
