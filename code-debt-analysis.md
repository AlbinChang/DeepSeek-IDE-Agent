# 代码历史债务分析与优化

## 任务要求

### 用户原始 QUERY
> 全面分析代码，识别历史债务，进行深度分析优化

### 明确调整
- 用户反馈本轮优化后启动即出现严重 UI 卡顿，要求深度定位根因并修复，进行深度性能测试，确保交付版本不存在该重大性能问题。
- 用户再次强调启动后仍存在重大卡顿，本轮重点检视 Git 管理与 AI 代码检视体验，确保真实仓库下可用且流畅。
- 用户提供当前 UI 截图，指出“历史/合并”等多余图标导致文字不对齐、Diff 被挤压在左下角，要求全面优化 Git 管理的信息架构、视觉和代码检视/合并/撤销/手工微调体验。
- 用户要求模拟千万级大规模代码仓库做前后端性能压测，确保无同步阻塞、复杂任务有高效算法支撑。
- 用户进一步要求消除当前全量GitService.getStatus的32MiB输出缓冲和全量changes物化边界，接入真实Git输出流式读取与分页IPC，并完成千万级生产链路压测。

### 需求清单
- r1（must/content_quality）：全面分析当前工作区代码，识别影响正确性、稳定性、性能、安全性与可维护性的历史债务，并给出有证据的分级结论。
- r2（must/content_quality）：在分析基础上实施深度优化，优先处理高风险且可安全修复的问题，保留无关行为与用户已有修改。
- r3（must/delivery）：对本次修改执行匹配的测试或静态检查，交付优化结果、验证证据及仍需后续处理的事项；未指定独立报告文件载体。
- r4（must/content_quality）：复现启动后 UI 严重卡顿，以主进程/渲染进程/Worker 的实际证据定位本轮回归根因，不能用静态推断替代。
- r5（must/content_quality）：修复回归并保持此前正确性优化，不通过简单回退全部成果掩盖问题。
- r6（must/delivery）：深度测试启动、Monaco 编辑、Tab/视图切换、CSV 打开及后台 Workflow/DuckDB 场景，提供响应性或性能数据；仅测试通过不等于性能验收通过。
- r7（must/content_quality）：重点审查 SourceControl、useGitRepository、Electron Git IPC、GitService、Monaco Diff 的状态刷新、渲染规模、并发与生命周期，定位真实仓库下仍存在的卡顿。
- r8（must/delivery）：实测源码管理面板、文件选择、Diff、暂存/取消暂存、提交等操作，保持 expectedRevision 与写操作安全边界；不能用小型 mock E2E 替代大型真实仓库性能验收。
- r9（must/content_quality）：优化 Git 管理 UI：标签与按钮视觉对齐、去除截图所指多余图标、建立清晰层级；Diff 移至中央编辑器区域，支持友好的代码检视、合并冲突处理、撤销与手工微调。
- r10（must/delivery）：对 Git 列表、Diff、状态查询和关键操作做大规模模拟压测；目标口径为千万级仓库元数据，必须区分算法模拟、IPC/UI数据集规模与真实文件数，不虚构创建千万文件或证明无限规模无瓶颈。
- r11（must/delivery）：完成视觉实测与交互回归，检查常见窗口尺寸下不逼仄、无溢出、中央Diff可用，且无新增同步阻塞或明显性能回归。
- r12（must/content_quality）：新增生产可用的流式Git status解析与分页IPC，首屏和后续页均限制物化数量，不能把千万records/JS对象一次性传入主进程或Renderer。
- r13（must/content_quality）：大规模模式保持expectedRevision写安全、冲突/stage语义和结构变化检测；分页加载不能退化为摘要revision写操作，也不能让旧页覆盖新仓库状态。
- r14（must/delivery）：千万级模拟必须覆盖实际生产流式解析/归并/分页/revision路径，记录吞吐、内存、事件循环响应；大规模UI验证DOM有界、分页加载和Git写操作，明确真实磁盘文件数与合成数据边界。

## 环境理解
- 工作目录：D:\web-ide-agent，为 Git 仓库。
- 技术栈为 Electron + React 19 + TypeScript + Vitest；根目录通过 pnpm workspace 管理 client/server/electron。
- 当前工作树存在此前多轮优化的大量未提交修改，必须保留，不通过回退或覆盖实现本轮优化。
- 已有性能审计文档 `code-performance-optimization.md` 与历史回归证据：1128 项通过、43 项环境跳过，类型检查与构建通过；本轮只复用未受影响部分。
- 客户端 lint 基线未通过，存在大量历史规则错误和警告；该结果不能作为本轮修改回归的唯一判据，后续使用定向测试、类型检查与构建验证。

## 规划及进度

### 当前计划
- [x] 盘点项目结构、运行入口、依赖、测试与当前修改。
- [x] 分析核心链路及跨模块债务，按影响和证据确定优化范围。
- [x] 原地实施高优先级优化并补充必要测试。
- [x] 运行验证，汇总已修复项、遗留风险和后续建议。
- [x] 复现并定位启动后 UI 卡顿的实际根因。
- [x] 修复性能回归并补充针对性压力/竞态测试。
- [x] 在真实应用中完成启动、编辑、切换、CSV 和后台任务性能验收。
- [x] 复现并定位真实 Git 仓库下源码管理与代码检视卡顿。
- [x] 修复 Git 管理性能与可用性问题，并补回归测试。
- [x] 在大型真实仓库完成源码管理端到端性能验收。
- [x] 设计并实现 Git 侧栏与中央 Diff 的新交互布局。
- [x] 完成代码检视、合并、撤销、手工微调及视觉回归。
- [x] 完成千万级元数据模拟算法压测和大规模 UI/IPC 性能验收。
- [x] 实现流式Git status、强revision和分页IPC。
- [x] 接入前端分页加载与大规模状态一致性保护。
- [x] 完成千万级生产链路、事件循环、内存和真实UI写操作验收。

### 未解决项与下一步
此前静态回归通过但真实 UI 出现重大性能回归，说明此前验收不足。当前优先采集实际运行证据并定位，不沿用“无性能问题”的结论。
- 首次进程采样：Renderer 空闲 10 秒 CPU 1.52 秒，GPU 2.73 秒，Main 为 0；提示渲染/GPU 持续负载，尚不足以定根因。
- 电脑操作组件尚未就绪，但已通过 Playwright Electron + CDP 完成真实应用自动化追踪。
- 普通启动/编辑空闲稳定约 60 FPS、无长任务；打开普通文本有一次 89ms 长任务；连续输入 200 字符约 1.98s、无长任务。
- CSV 决定性根因：Worker 仍把完整二维数组结构化克隆回主线程，随后整表元数据/DOM/布局形成长任务。5 万行 CSV 出现 5360ms 长任务，1000 列宽表出现 10664ms 长任务；仅 Worker 化并未解决端到端卡顿。
- 已修复普通 Monaco 每键全文拼接；CSV 旧 Worker 可真正取消，Worker 保存全量数据，主线程按最多 500 行×50 列取页。
- 最终决定性根因：表格模式仍隐藏挂载 Monaco，word-wrap 对整份 CSV/超长行执行 `getClientRects`、`createLineBreaks`、`discoverBreaks`，CPU 采样占绝对多数。分页本身未能消除长任务，移除表格模式 Monaco 视图后才消除。
- 修复首次按需卸载引入的 `InstantiationService has been disposed`：离开编辑模式时清理失效 view ref、保存视图状态，保留 TextModel 与未保存内容。
- 修复后真实 Electron 压测：5万行 CSV 约1167ms、无长任务；1000列CSV约1264ms、最高长任务67ms；200字符连续输入约1946ms、无长任务；启动与编辑空闲约60FPS、无长任务。快速6次切换仍有单次146ms长任务，需生产模式复测确认。
- 生产模式最终复测：启动空闲、5万行CSV、1000列CSV、快速6次切换、200字符输入均无长任务；上述场景约60FPS，>50ms帧均为0。普通编辑器初次挂载89ms、返回编辑器空闲80ms，不属于持续卡顿。
- 最终客户端：13个测试文件57项通过，Playwright 3项通过，TypeScript/生产构建通过；Electron Main/Preload构建通过。服务端此前1182项全量回归仍适用于未改动的 Workflow/DuckDB 后台链路。
- 验证环境限制：电脑操作组件未就绪；真实 Electron 界面通过 Playwright Electron + CDP 自动化操作与采样，而非人工 GUI 操作。
- Git 实测基线（真实仓库145个变更）：打开面板约1989ms（含1s稳定等待）；选中README Diff约2703ms（含1.5s等待），出现148ms长任务并创建3个Monaco视图；Diff空闲仍有52ms长任务。
- Git 根因：Diff未传已有revision导致额外完整status；每5秒完整status读取哈希所有变更，revision变化又重建Diff；145行列表无虚拟化；只读刷新与写操作缺少generation隔离，旧快照可覆盖新状态；超过200路径退化为全index读取；AI提交信息对50文件可产生200+ Git进程。
- 已修复：轻量summary轮询、只读singleflight、读写generation隔离、同revision状态复用、Diff复用revision并保留视图、Git专用模型复用、扁平Virtuoso有界列表、分批index pathspec、有界磁盘diff、AI staged patch常数进程。
- 5000变更真实Electron全链路：实际文件DOM 7行；Diff切换复用同一视图；stage/unstage/commit/discard全部成功，commit内容与Git历史核验一致，untracked撤销进入备份，页面错误为0。首次强状态约10s但UI约60FPS且无长任务；操作阶段除首次Diff 92ms外无长任务。
- 扁平列表修复后真实145变更仓库复测：打开面板、11秒轮询空闲、Diff空闲均无长任务，约60FPS，文件DOM 7行；首次Diff仅100ms一次性长任务。浏览器GroupedVirtuoso零尺寸问题已通过扁平Virtuoso消除。
- 最终回归：Server 1189项通过、43项环境跳过、0失败；Client 65项通过；Playwright 3项通过（含Git完整闭环及Zero-sized断言）；类型检查和构建通过。所有真实写测试均在临时仓库执行，未修改用户仓库的Git历史或暂存区。
- UI/UX最终改造：变更/历史等宽对齐并去装饰图标；合并来源默认折叠；提交区紧凑、空组隐藏、状态分色、历史紧凑；侧栏不再挂载Diff。中央FileEditor支持五种scope、每Tab记忆、整提交Patch中央只读展示；工作区/未跟踪/冲突可编辑保存，staged/commit只读。
- 冲突编辑链路：conflict original=ours(:2)，modified=实际工作区；保存后先刷新revision再解决，修复首次点击过期revision；关闭Monaco 0.52 hunk gutter菜单，消除大段删除后的EditorGutter行号越界。
- 真实Electron验收：中央Diff约681×684px，侧栏Monaco为0；冲突编辑保存后第一次点击即变为 `M  conflict.txt`；5000变更下完成Diff、微调、撤销和保存，页面错误0，Diff初始化单次72ms长任务，列表有界。截图版本 `2d3931a30002` 已复核。
- 千万级生产算法压测：10,000,000条流式元数据，2217.35ms、4,509,895条/s、峰值RSS 48.41MiB、heap差9.34MiB，最终物化64条。该结果只覆盖线性归并/分页算法；现有全量GitService仍有32MiB原始输出和全量changes物化边界，未宣称完整协议支持千万对象。
- 本轮最终回归：Server 1193项通过、43项环境跳过、0失败；Client 76项通过；Playwright 3项通过；Client/Server类型检查、Client生产构建、Electron Main/Preload构建及diff check通过。
- 流式分页生产链路：`GitService.getStatusPage` + `git:statusPage`，spawn异步stdout、跨chunk UTF-8/NUL、backpressure、每1000条让出事件循环；首页200条、上限1000，summary保留全量structureRevision，full revision流式组合status/diff/untracked内容并做二次结构与HEAD/operation校验，变化重试一次，持续变化报GIT_STATUS_CHANGED。
- 写安全与资源治理：full/page/write revision统一；写前保留必要全量检查，写后仅返回200条并保留分页元数据；stage/unstage遇STALE_REVISION安全刷新重试一次，commit/discard/merge不自动重试；每30秒内容级full刷新，stdout错误kill child，Windows统一队列键。
- 前端：首屏200条，loadMore摘要追加并保留强revision，root/generation/revision/structure四重守卫；分组总数与已加载数分离，虚拟DOM有界，revision为空禁止写操作。
- 千万级最终全量回归实测：10,000,000唯一记录、两次扫描共20,000,000条，24,984.4ms、400,249条/s、heap差5.8MiB、最大事件循环心跳间隔36.4ms、最终物化64条、0失败。该结果为合成流生产解析/revision路径，不是千万真实磁盘文件IO。
- 真实5000变更UI：首页1.407s/200条，追加1.968s至400条，stage 1.478s、unstage 1.436s，写后仍分页，实际DOM约14行，无长任务、无页面错误。
- 流式分页最终回归：Server 1205项通过、43项环境跳过、0失败；Client 92项通过；Playwright 4项通过；Client/Server类型检查、Client生产构建、Electron Main/Preload构建及diff check通过。每页仍需完整status扫描，full额外一次校验扫描和diff/未跟踪IO，真实大仓库耗时主要受Git与磁盘影响。

## 关键证据及证据分析
- Workflow：普通步骤触发多次完整 run.json 深拷贝、序列化与原子重写；Remote Promise 未形成主进程背压；结果消息排队后心跳停止可能误判 interrupted；preview 总长度无界；控制消息受持久化队头阻塞。
- DuckDB：无界 Promise 队列不含排队超时；maxWorkers 在全部忙碌时可被突破；timeout/abort 后可能复用尚未停止的连接；close/shutdown 不能拒绝 queued 请求。
- 客户端：Monaco 普通内容监听每键 getValue 并更新完整 React 状态；CSV 默认在主线程整文件解析，虚拟滚动只减少 DOM；解析器矩形补齐带来额外内存。
- Electron：JAR 目录与条目、二进制预览使用同步文件 I/O；JAR DEFLATE 使用 inflateRawSync 且缺少解压后大小上限。
- 优化策略：优先采用不改业务协议的保存代际合并、显式有界调度、增量编辑缓存、Worker 异步解析和异步文件/解压 API；真正增量 journal 与完整 Remote credit 协议若仍需格式改造则保留为后续项。

### 本轮已落地优化
- Workflow：单写者 + 最新快照代际合并，保留调用方持久化确认与失败重试；preview 总长度有界；结果待应用状态避免心跳误中断；控制面绕过慢持久化；修复 result 与 cancel/rate 的竞态。
- DuckDB：显式有界 FIFO、排队/容量等待统一 deadline、排队取消、maxWorkers 硬上限、pinned 防驱逐、timeout/abort 回收、terminal close、防旧进程事件污染、有限停止 deadline、16MiB 入站限制与无 timer 请求取消。
- Electron：JAR/二进制/创建/存在性检查异步化，MD5 流式化；DEFLATE 异步解压，声明与实际大小双重限制，文本 2.5MiB、二进制 50MiB，JAR 解压全局单并发。
- 客户端：Monaco 增量缓存和版本化 dirty，统一 Windows 文件缓存键并处理模型重建；切视图时同步最新全文；CSV Worker 异步解析、竞态淘汰、故障重建；稀疏行避免矩形内存放大。

### 最终验证
- Server 全量：112 个测试文件通过、5 个环境跳过；1182 项通过、43 项跳过，0 失败、无 unhandled error。
- Client：10 个测试文件、43 项全部通过；TypeScript 与生产构建通过，CSV Worker 独立产物生成。
- Server TypeScript 通过；Electron Main、Preload、DuckDB Worker 构建通过；`git diff --check` 通过（仅 LF/CRLF 提示）。
- 客户端 lint 基线仍有大量历史错误，未宣称 lint 通过；未执行真实 Electron GUI 或浏览器 Playwright 实测，不宣称完成桌面端交互与帧率验收。

### 保留的后续债务
- Remote Workflow 尚未实现主进程累计 ack/credit 的端到端背压；run.json 仍是全量快照格式，未引入增量 journal/replay。
- events.jsonl 与 run.json.lastSeq 的崩溃恢复校正、CSV 列虚拟化和进一步驻留内存优化仍需专项改造。
- PG ProcessClient 仍存在与 DuckDB 治理前类似的队列/容量问题；本轮未扩大修改。
- 未创建 Git 提交，保留工作区全部既有未提交内容。

## 工具使用与问题反馈
暂无。

## 中间产物与文档
- 工作文档：D:\web-ide-agent\code-debt-analysis.md（仅记录任务状态，不作为用户交付报告）。
