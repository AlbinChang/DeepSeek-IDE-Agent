# 全项目性能扫描与优化

## 任务要求

### 用户原始 QUERY
> 全面扫描代码，重点关注时间复杂度、空间复杂度、同步阻塞等性能问题，深度分析根因，如果有优化空间可以进行性能优化。

### 明确调整
无。

### 需求清单
- r1（must / content_quality）：按 Workflow/LLM、DuckDB/本体/PG、Electron/客户端主链路全面扫描，分析时间复杂度、空间复杂度、I/O 与同步阻塞根因，保留文件与定位证据。
- r2（must / content_quality）：区分理论问题、真实热点和可接受权衡；优先优化收益明确、影响正确交付且风险可控的问题，不为形式完整进行无关重构。
- r3（must / delivery）：实施的优化必须有基准或可验证行为证据，保持现有业务语义、安全边界和未提交的用户修改。
- r4（must / delivery）：执行受影响单元/集成/E2E、类型检查、构建及必要性能对比，记录优化前后数据和未修项；不伪造全量性能结论。

## 环境理解
- 工作区 `D:\web-ide-agent`，Electron + React + TypeScript；当前存在本会话此前 Workflow、PG、CSV、本体等未提交改动，必须保留。
- 已有百万级本体推理基线：1,000,000 个体、2,000,000 基础边，物化 16.469s/48.804s，RSS 3492.98/2908.36 MiB；这是热点证据，不是普遍 SLA。
- 客户端 CSV 已有虚拟滚动，但整文件读取/解析与 Electron 文件处理仍需审查。

## 规划及进度

### 当前计划
- [x] 分链路扫描复杂度、内存与阻塞，建立证据和优先级。
- [x] 对高价值、低风险热点实施优化并补充基准。
- [x] 执行受影响回归、构建和性能对比，交付审计结论。

### 未解决项与下一步
五项优化及全部验证已完成。服务端 107 个测试文件通过、5 个按环境跳过；1128 项通过、43 项跳过，无失败，TypeScript 检查通过。客户端 10/10 通过并完成生产构建；Electron 主进程、preload、全部 Worker 和渲染资源构建通过。真实 PG E2E 默认跳过，沿用此前 16/16 真实实例验证；本轮 writer 另有 10 万行流式性能与字节完整性测试。

## 关键证据及证据分析
- P1 Workflow：每步多次全量run.json深拷贝/美化序列化/原子重写，200×64KiB输出数量级可写GB级；Remote IPC缺背压。步骤upsert O(N)、表达式每步重建全部历史并复制env，累计O(N²)。本轮先做索引和视图复用，持久化协议合并留后续。
- P1 Electron：file:read/write在主进程readFileSync/writeFileSync，read无2.5MB上限且为lineCount无条件split；CSV虚拟行不等于主线程解析降载；JAR同步inflate和Monaco每键全文getValue为后续高风险项。
- P1 本体：多份all/delta/next和结果表导致内存放大，源nodes/edges主键已唯一所以初始化GROUP BY冗余；next复制delta可换表名。字符串键字典化需剖析后决定，不盲加索引。
- P1 PG：内存/背压已正确，但每行await+map/join+byteLength/write重复扫描；改chunk不改变CSV字节或原子发布。
- P1 ESB：每分片Buffer.concat最坏接近O(B²/片长)，改chunk数组+总长度一次合并。
- P1 DuckDB：排队无界、排队时间不计timeout、全忙仍突破maxWorkers；是重要未修项，需专门协议与压力测试，本轮不与低-risk改动混在一起。
- 基准纠偏：现有ontology wallMs不含后续核验，文档“含生成/核验”需更正为“调用wall elapsed”；第二轮是直接物化，不是生产cache命中路径。
- 百万复验：1,000,000 个体、2,000,000 基础边，精确得到 10,000,000 类型事实和 7,000,000 关系事实。首轮 materialization 16.469s→11.245s（约 31.7%），wall 17.843s→12.367s；第二轮 48.804s→30.898s（约 36.7%），wall 51.001s→32.854s。不同进程/并发环境下 RSS 首轮 4884.65MiB、第二轮 3643.16MiB，未证明内存下降，不外推为通用 SLA。
- PG writer 本轮全量回归中的 100,000 行、1,877,792 字节测试为 168.0ms；此前独立运行为 96.8ms。保留两次实测，不用并行负载下数据宣称稳定时延。
- 未修高风险项：Workflow 每步全量 run.json 持久化与 Remote IPC 背压、DuckDB 队列上限/排队超时/Worker 上限语义、JAR 同步解压、Monaco 每键 getValue、CSV 主线程整文件解析。这些需要协议或交互改造，未为追求表面全修而引入高风险重写。

## 工具使用与问题反馈
无。

## 中间产物与文档
- 工作文档：`D:\web-ide-agent\code-performance-optimization.md`。
