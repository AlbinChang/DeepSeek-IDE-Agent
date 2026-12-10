# Workflow 资产三级目录与分类管理交付报告

日期：2026-12-10

## 结论

已完成 `.workflow` 资产三级分类改造：新资产采用 **`.workflow/<资产主题>/<场景>/<工作流资产>.workflow.yaml`**，工作流面板支持主题/场景分组、折叠和搜索。既有根目录、单层目录资产保持原路径，不迁移、不改名，继续读取、校验、执行和恢复。真实 Electron 三层目录 E2E 与生产打包均通过。

## 需求与架构决策

### 用户问题

资产持续增长后，平铺列表难以定位；不同业务主题和场景的流程混在同一目录，且跨目录同名 `document.name` 存在误执行风险。

### 决策

1. **不迁移旧文件**：保留 `run.workflowPath`、definitionHashes 和子工作流引用的历史路径语义。
2. **Registry 提供分类元数据**：`topic`、`scenario`、`layout` 为可选字段，兼容旧 preload/server。
3. **创建方式不变**：继续使用通用文件工具自动创建父目录，通过 workflow SKILL 强制引导新资产写三层目录，不新增重复的写入 API。
4. **UI 只改展示，不改运行身份**：树形分组和过滤在 renderer 完成，选择/运行仍传完整 `workflow.path`。
5. **同名调用显式拒绝**：裸 `document.name` 命中多个资产时返回歧义错误，要求完整路径，不再静默取排序后的第一个。

## 目录与兼容矩阵

| 布局 | 展示分组 | 读取/执行 | 说明 |
| --- | --- | --- | --- |
| `.workflow/topic/scene/a.workflow.yaml` | `topic / scene` | 完整支持 | 新资产标准布局 |
| `.workflow/examples/a.workflow.yaml` | `examples / 默认场景` | 保持兼容 | 旧单层目录，标记“旧布局” |
| `.workflow/a.workflow.yaml` | `未分类 / 默认场景` | 保持兼容 | 旧根目录资产 |
| `.workflow/.runs/**` | 不展示 | 系统管理 | 运行记录目录不变 |
| `.workflow/tools/**`、`.workflow/assets/**` | 不扫描 | 保留资源目录 | 不能作为新主题目录 |

扫描深度不变，目标三层结构位于现有限制内。旧 preload 未返回元数据时，前端按完整路径回退分组。

## 实施内容

### Server / Agent

- 新增 `workflowAssetLayout.ts`，统一三层与旧布局分类。
- `WorkflowRegistry.list/get` 返回 `topic/scenario/layout`，YAML 读取失败项也有兼容分组。
- 裸 `document.name` 回退改为全量确认唯一性；多个匹配时列出冲突路径并报错。
- `list_workflows` 输出分类元数据，工具说明引导完整路径。
- workflow SKILL 明确：新资产必须三层，主题/场景应简短稳定复用，禁止为每个流程单独创建主题；旧文件不得擅自迁移。

### Client

- 新增 `workflowAssetTree.ts`：按主题→场景→资产分组、过滤与排序，复杂度为 O(N + 分组排序)。
- `WorkflowPanel` 从平铺列表升级为可折叠分类树：
  - 默认展开，保持既有用户习惯。
  - 支持主题/场景独立折叠、全部展开/折叠。
  - 支持按主题、场景、标题、名称和完整路径过滤。
  - 显示“旧布局”徽标。
  - 同名叶子以完整 path 作为 React key 和选择/运行身份。
- 工作区切换时清空筛选和折叠状态，避免跨工作区状态污染。

## 测试与性能验证

| 验证项 | 结果 |
| --- | --- |
| Client 分类树/面板专项 | **6/6 通过** |
| Server Registry/WorkflowTools 专项 | **29/29 通过** |
| Workflow 全量 | **227 通过、3 跳过、0 失败** |
| Client 类型检查 | `tsc -b` 通过 |
| Server 类型检查 | `tsc --noEmit` 通过 |
| Electron main + client 构建 | 通过 |
| 真实 Electron 三层目录 E2E | **1/1 通过，约 9.2s** |
| 生产打包探针 | **32/32 通过** |
| Git 检查 | 未创建提交 |

### 专项覆盖

- 三层资产 list/get/loadDefinition 与元数据。
- 根目录和单层旧资产的路径、分组和读取。
- 跨主题同名裸名调用报歧义；完整路径独立选择。
- 主题/场景折叠、过滤、空结果、旧布局徽标。
- 同名叶子使用完整路径选择，不相互覆盖。

### 性能证据

- Registry：150 个三层 YAML 的列表解析 + 直接路径读取在 10s 预算内通过；专项文件实测约 0.88s。
- Client：5000 个摘要的过滤与分组在 1s CPU 预算内通过。
- 真实 Electron E2E：重启恢复、主题/场景展示、选择、运行、刷新均通过，longtask < 200ms 断言通过。

### 已知非绿项

Client 全量为 **192/193**。唯一失败仍是既有 `FileEditor.test.tsx` 的 diff 导航用例，此前已验证单用例通过，本轮未修改 FileEditor、Monaco 或 diff worker。该非绿项已保留，不宣称 client 全量全通过。

## 生产产物

- 目录：`D:\web-ide-agent\electron\release\win-unpacked`
- 入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`
- 生产探针 32/32，`resources/.env` 不存在。
- 部署时复制整个 `win-unpacked` 目录。

## 文件变更

### 新增

- `server/src/workflow/workflowAssetLayout.ts`：层级分类与 summary 元数据。
- `client/src/components/workflowAssetTree.ts`：前端过滤与分类树。
- `client/src/components/workflowAssetTree.test.ts`：分组、同名、过滤和 5000 项性能测试。
- `workflow-asset-hierarchy-20261210.md`：工作文档。
- `workflow-asset-hierarchy-report-20261210.md`：本报告。

### 修改

- `server/src/workflow/WorkflowRegistry.ts`：分类元数据与同名歧义保护。
- `server/src/workflow/types.ts`：可选 topic/scenario/layout。
- `server/src/workflow/WorkflowRegistry.test.ts`：三层、旧布局、歧义与 150 项性能测试。
- `server/src/tools/WorkflowTools.ts`：工具说明与分类输出说明。
- `server/src/config/skills/workflow/SKILL.md`：新资产三层创建规范。
- `client/src/components/WorkflowPanel.tsx`：分类树、折叠与搜索。
- `client/src/components/WorkflowPanel.test.tsx`：分组、过滤和完整路径选择测试。
- `client/src/services/electron-bridge.ts`、`client/src/types/electron.d.ts`：同步可选分类字段。
- `client/e2e/workflow-restore-app.spec.ts`：真实 Electron 三层目录与主题/场景断言。

未创建 Git 提交；此前任务的未提交变更继续保留。

## 残余风险与后续建议

1. 裸 `document.name` 回退仍需扫描并解析候选文件；新代码和 Agent 应优先使用完整相对路径。后续如资产达到更大规模，可增加基于 mtime/size 的只读索引缓存。
2. 本轮没有自动迁移旧资产，这是有意的兼容策略；如未来需要迁移，应另行设计引用改写、运行记录映射与回滚方案。
3. 面板折叠状态不跨重启持久化，避免把临时 UI 状态扩展到全局存储；如用户有明确需求，可按 workspace 分区保存。
4. 真实 Electron E2E 覆盖三层主链路；旧布局通过 Registry 和组件单元测试覆盖。
