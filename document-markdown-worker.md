# 文档转 Markdown 会话级 Worker

## 任务要求

### 用户原始 QUERY
> docling这个开源项目好像非常强，非常适合纯CPU环境，对 pdf、docx、pptx 转md 的转换，先调研纯CPU环境，这个开源项目是不是顶级的，如果有更好的工具，可以换成更顶级的开源项目，用户的主要目标是把标准非扫描的pdf、docx、pptx能够高效准确的转换为md文档，适合大模型阅读理解
>
> 集成 md转换工具能力，用woker进程实现转换计算任务，主进程只负责调度不负责计算，
>
> 先理解用户需求，进行需求拆解，再进行架构规划、任务拆分、步骤分解、落地实施、测试验证、迭代优化，直到质量满足交付状态

### 明确调整
- 运行环境为纯 CPU；主要输入是标准数字文本型 PDF、DOCX、PPTX，不把扫描件 OCR 作为本轮主目标。
- 转换结果必须适合大模型阅读，重视结构、顺序、表格和可控上下文体积，而不只是抽取纯文本。

### 需求清单
- r1（must / content_quality）：基于可靠资料调研 Docling 及更优/互补开源方案，给出明确选型、适用边界和依据。
- r2（must / content_quality）：支持 PDF、DOCX、PPTX 到 Markdown，纯 CPU 可运行，标准非扫描文档高效准确，覆盖标题、段落、列表、表格与合理阅读顺序。
- r3（must / content_quality）：转换计算全部在独立 worker 进程执行，主进程只负责参数校验、排队、调度、IPC、超时与生命周期，不在主进程执行转换库。
- r4（must / content_quality）：沿用一会话一 worker 的隔离模型，sessionId 贯穿创建、复用、清理；不同会话的转换状态与输出互不干扰，共享工作区不变。
- r5（must / delivery）：提供 Agent 可调用的 Markdown 转换工具，输出文件及必要的元信息/错误信息，控制资源与上下文大小。
- r6（must / delivery）：完成单元、协议、真实 worker 和多会话隔离测试，覆盖三种格式、异常输入、超时/崩溃、并发与清理；执行静态检查和受影响回归，迭代至可交付。

## 环境理解
- 工程：`D:\web-ide-agent`，Windows / Git Bash，Node/TypeScript 与 Python 可用。
- 当前架构：一会话一 Agent worker；Workflow/Playwright 已按 sessionId 隔离并有统一 SessionToolRuntime 清理。
- 调研已覆盖 Python Docling、docling.rs、MarkItDown、MinerU、PyMuPDF4LLM、Pandoc、Unstructured。新增强候选 docling.rs：MIT、Rust 原生、Node/Electron 接口，Office 无需模型，PDF 完整管线需要模型；项目较新且 Python 绑定标注 experimental，必须本地实测。
- 现有代码扫描已完成；优先验证 Node 原生转换 worker，以避免新增生产 Python/Torch 运行时。最终选型仍以三格式样本、质量和进程隔离验证为准。

## 规划及进度
### 当前计划
- [x] 调研并确定转换引擎与质量验收口径：docling.rs 主引擎；PDF quality=完整版面管线，fast=文本层降级。
- [x] 扫描现有工具/worker 架构，设计会话级转换 worker 协议和文件输出约定。
- [x] 实现转换 worker、主进程调度与 Agent 工具。
- [ ] 准备三类数字文档样本，执行质量、性能、异常与多会话测试并迭代（14/14 相关测试、全量构建和打包探针通过；PDF quality 模型实机证据仍缺，受官方资产下载故障阻塞）。
- [x] 完成静态检查、全量回归、构建、打包验证和交付说明。

### 未解决项与下一步
实现已完成：document_to_markdown → DocumentProcessClient → NDJSON → documentWorker → docling.rs 2.100.1。支持会话握手、输出目录校验、有界队列、取消/超时/崩溃回收、空闲清理和 SessionToolRuntime。14/14 相关测试、Server typecheck、全部 worker/main 构建、git diff --check 和打包探针 17/17 通过。Server 全量回归 142 文件中 136 通过、1 失败、5 跳过；1392 用例中 1348 通过、1 失败、43 跳过，唯一 GitService 20 秒超时项单独复跑通过，无本次相关回归。PDF quality 模型实机验证仍受官方资产下载 502/404/超时阻塞；已检查新的浏览器演示模型路径，未取得可校验资产，不再重复盲试。交付报告 `D:\web-ide-agent\document-markdown-worker-report.docx` 已生成、严格渲染与 8 页视觉复核通过并导出。

## 关键证据及证据分析
- 现有 OfficeCLI 无 PDF/DOCX/PPTX → Markdown 能力；FileTools 对 Office/PDF 文本读取有明确拒绝/跳过边界。
- 进程层级：Electron 主进程 → session Agent worker（只调度）→ 该 session 的 Node document worker（全部转换计算）。
- 必须包含：sessionId 握手、全局 maxWorkers、有界队列/排队超时、取消与崩溃清理、输出原子落盘、IPC 仅返回路径/统计/短 preview。
- 当前工程没有生产 Python venv/lock/打包体系；若采用 docling.rs Node 原生包，可避免把用户全局 Python 或 Torch 引入生产，但必须处理原生模块外部化、Electron 打包/解包和版本锁定。
- docling.rs 官方 2.100.1 数据为项目自测，PDF 质量基准与 Python Docling 同源，不能据此直接宣称绝对顶级；本地对照是最终选型依据。
- 本机小样本直接 Node 实测：DOCX 约 22ms、PPTX 约 3ms、PDF fast 约 7ms；前两者标题/列表/表格/中英文保留，PDF fast 不保证标题、表格和双栏顺序，已显式标为 degraded。
- 完整 electron-builder 目录打包后 package probe 17/17，包含 docling.rs 原生模块与 N-API 转换探针；主进程/Agent worker 不加载转换库的静态检查通过。
- 最终报告使用 business-report profile，strict 与 content-check 无警告，8 页排版视觉复核通过。

### 研究任务（≤5）
1. Docling 官方格式能力、CPU 后端、依赖和转换管线。
2. MarkItDown、MinerU、PyMuPDF4LLM、Pandoc、Unstructured 的同维度比较。
3. 质量/性能 benchmark、维护状态、许可证与部署成本证据。
4. worker 工程适配、实测样本与最终选型/降级策略。

## 工具使用与问题反馈
- Python Docling 对照安装因依赖下载超时未完成；不作为生产依赖。
- arXiv/GitHub/Hugging Face 的样本与模型下载多次超时或 502；无模型 PDF 快速路径已通过 native 接口验证，但质量不达标。
- docling.rs 2.100.1 高层 JS guard 对 textLayerOnly 也要求 layout 模型；fast 后端需在 worker 内使用 native 接口，quality 后端使用标准 guard，避免绕过模型安全检查。
- 模型滚动 release 的 SHA256SUMS 已取得；任何镜像下载必须校验 layout_heron_int8.onnx=387be1f67bd58ec7fc575c53966492890d91af0810866bb383af45a18cc66161，不能用未校验文件。
- 取消竞态已修复：worker 启动途中 abort 后不再提交计算；启动期取消不会无意义重启空 worker，崩溃测试需先显式关闭再注入环境变量。
- 新增 `electron/scripts/install-document-models.mjs` 与 `models:document`，默认安装到 `~/.cache/docling.rs/models`，只下载数字 PDF quality 所需模型，不下载 OCR。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\document-markdown-worker.md`。
- 最终交付报告：`D:\web-ide-agent\document-markdown-worker-report.docx`，已导出。
- 报告源与预览：`D:\web-ide-agent\.dumate\docx-document-markdown-20261207-190307\`，仅供复核，不是额外交付物。
