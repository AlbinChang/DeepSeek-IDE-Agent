# 知识图谱与本体推理升级

## 任务要求

### 用户原始 QUERY
> 项目中已经有知识图谱，但用户不希望它只是一个简单的知识图谱，用户希望的是数据层是知识图谱duckdb，逻辑层是本体模型，支持本体推理，本体编译检查，全面分析代码，升级知识图谱的能力，全方位支持本体建模、编译、推理，支持百万级本体对象复杂推理。深度挖掘用户需求，先进行架构分析规划，再拆分任务，拆解步骤，端到端测试验证，确保知识图谱工具具备高阶本体推理能力。

### 明确调整
无。

### 需求清单
- r1（must / content_quality）：全面分析现有 KG、DuckDB Worker、工具注册、持久化、测试及 Workflow 集成，形成分层架构和兼容方案。
- r2（must / content_quality + delivery）：数据层以 DuckDB 知识图谱为持久化与批量计算基础，逻辑层建立显式本体模型，支持类、属性、层级、约束和关系的建模。
- r3（must / content_quality + delivery）：提供本体编译检查，覆盖语法、引用、类型/角色、约束与可推理规则验证，错误可定位。
- r4（must / content_quality + delivery）：实现有明确语义边界的本体推理与结果物化/查询，支持复杂关系规则；不得把简单图遍历冒充完整 OWL 推理，未支持的语义必须显式报告。
- r5（must / content_quality + delivery）：面向百万级本体对象设计批处理、增量/不动点计算、内存预算、超时取消和性能指标，并用可复现规模数据执行性能验证。
- r6（must / delivery）：升级 KG 工具并接入现有注册/Workflow 调用体系，保留兼容性或明确迁移。
- r7（must / delivery）：完成单元、编译、推理正确性、端到端、并发/取消及性能测试，记录真实数据规模和未覆盖语义，不伪造 OWL 完整性或性能结论。

## 环境理解
- 工作目录 `D:\web-ide-agent`，Electron + TypeScript，已有 DuckDB、KG 工具及 Workflow 工具调用链。
- 当前日期 2026-12-05；本任务不需要日期计算。
- 具体 KG 数据模型、DuckDB API 和现有测试待代码检查。

## 规划及进度

### 当前计划
- [x] 分析现有 KG/DuckDB 架构、推理语义缺口与性能基线。
- [x] 设计并实现本体模型、编译检查和 DuckDB 推理执行。
- [x] 接入 KG 工具与真实 Worker。
- [x] 完成 Workflow、使用文档、端到端、百万级性能和可靠性验证。

### 未解决项与下一步
本体建模、编译、联合推理、18 个工具、Workflow 和百万级验证均已完成，无功能阻塞。语义边界仍是明确的正 Datalog/OWL 子集，不是完整 OWL DL；百万性能只适用于已记录规则组合和本机环境。

## 关键证据及证据分析
- 当前链路：KnowledgeGraphTools → KnowledgeGraphService → DuckDbProcessClient → DuckDbWorkerCore → `.duckdb/kg.duckdb`；每工作区一个串行 Worker，已有事务、超时中断、临时目录、导出和 Workflow 通用 call:tool 保活。
- 当前 schema v3 已有 nodes/edges/vocab/attr/identity；vocab parent 单父级、domain/range 是约束、symmetric/transitive 是 lint，merge 是物理合并，不是 sameAs 推理。新本体层不得静默改变这些旧语义。
- 现有 15 个 kg 工具保留；新增模型/编译/推理工具经同一 ToolManager 自动进入 Workflow，不新增 DSL 或 Worker 类型。
- 语义边界：只对实现的固定正规则集声称最小不动点完备；不支持类表达式、disjoint/negation、基数、datatype、blank-node 存在性、任意递归/聚合等，编译时明确报 unsupported，不宣称完整 OWL2 RL/DL。
- 百万级不能等于无限闭包：长传递链和 sameAs 大分量会平方爆炸，必须预算失败且不发布部分结果；性能报告以真实规则、数据规模、硬件、耗时和最终事实计数为准。
- 最终实现：`OntologyCompiler` 13 项通过；`OntologyReasoner` 4 项含小图朴素参考全集合对比通过；schema v4、revision、model/compile/reason 和原图隔离集成完成，KG 69 项与真实 Worker 2 项通过。
- 百万 benchmark：1,000,000 个体、2,000,000 基础边，联合类/属性层级、domain/range、inverse、2段chain；两轮均精确得到 10,000,000 类型事实与 7,000,000 关系事实，2 次迭代。物化 16.469s/48.804s，wall 17.843s/51.001s，RSS 3492.98/2908.36 MiB；原始表MD5、唯一性和幂等性均通过。结果已写入 docs/duckdb-knowledge-graph.md。
- Workflow `KgOntologyWorkflowIntegration` 真实 ToolManager+Runner+Worker 最终 3/3 通过，覆盖 modelId/buildId数据流、参数Schema失败不编译、编译失败不reason。全量首轮 1112 通过、唯一一个测试断言问题，修复后受影响3项复验全过；其余1112项证据仍有效，0未处理错误。
- DuckDB Worker 226.1kb、Workflow Worker 15.3mb构建成功，server typecheck和git diff check通过。文档、KG Skill与README已更新，未创建Git提交。

## 工具使用与问题反馈
无。

## 中间产物与文档
- 工作文档：`D:\web-ide-agent\ontology-knowledge-graph-upgrade.md`。
