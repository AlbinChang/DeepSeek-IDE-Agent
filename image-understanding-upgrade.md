# DeepSeek 图像理解模式升级

## 任务要求

### 用户原始 QUERY
> D:\web-ide-agent\docs\deepseek-image-understanding.md
> 这是deepseek图像理解的使用指南，
> UI前端 思考强度和模型列表之间增加一个选项 视觉理解， 默认关闭，用户点击选择开启 视觉理解
>
> 在视觉理解模型模式下，应该有一个 image_base64 转换工具， 输入可以是多个图片，输出是多个base64字符串，可以直接喂给deepseekapi使用，不需要二次加工，
> image_base64 转换工具内部，需要把图片统一压缩或放大 宽为1024像素，高度1024像素，如果高度超过1024像素进行分片，后缀从1到N片
>
> image_base64 转换后总大小 如果超过了48MB，直接触发熔断停止任务运行，明确提示用户图片大小超过限制
>
> 特别注意， 每张图片消耗的 token 数存在上限（1024 个），因此一张图片按1024个token计算，可以用2048个字节进行估算
>
> 图像的来源有2种场景
> 场景1：用户在指令窗口复制黏贴图片，或者引用图片路径，这个场景需要对用户指令进行预处理，利用base64转换工具得base64数组，
> 场景2：在思考模式下工具调用过程中，发现图片资源，这个时候，需要利用base64转换工具，拿到转换后的base64数组，中间动态插入user消息，这样才能让大模型理解图像，不能在system、assistant、tool等其他消息放入base64数组，大模型不能直接理解，因此如果是工具调用过程中，转换工具返回的base64数组不要直接给大模型，而是拼接到user消息，这样base64数组不会重复，tool返回base64图片的元素数据信息就行，能够跟user消息建立关联关系
>
> base64转换工具 非常消耗计算资源，需要单独worker进程进行任务计算，主进程只负责调度不负责计算，同时主要worker进程需要精心设计，确保功能性能都没问题
>
> 由于 图像理解模式 会导致Agent对话流变得更复杂，所以引入 图像理解模式 后需要注意不能影响原来 默认模式的功能和性能，注意架构和代码层面的隔离性
>
> 必须进行全链路的端到端测试，20张图片压测，确保交付给用户没有功能性能问题
>
> 先对用户的需求进行全面深入的分析，做好需求拆解，再进行架构规划，再进行拆分任务，再进行步骤拆解，再进行落地实施，再进行测试案例设计，再进行测试运行，再进行迭代优化，直到可交付状态

### 明确调整
暂无。

### 需求清单
- v1（must / content_quality）：先完成需求拆解、代码扫描、架构规划、任务拆分、步骤拆解，再实施；实施后设计并运行测试，按结果迭代到可交付。
- v2（must / content_quality）：UI 在“思考强度”和“模型列表”之间增加“视觉理解”选项，默认关闭，用户可显式开启。
- v3（must / content_quality）：视觉理解开启时提供 image_base64 转换工具；输入支持多个图片，输出多个可直接用于 DeepSeek API 的 base64 字符串，不需要调用方二次加工。
- v4（must / content_quality）：转换工具内部统一处理图片尺寸：宽/高目标规则按指南与用户需求实现；高度超过 1024 像素时切片，分片后缀从 1 到 N。
- v5（must / content_quality）：转换后总大小超过 48MB 时熔断停止任务运行，并向用户明确提示图片大小超限。
- v6（must / content_quality）：按每张图片 1024 token、可用 2048 字节估算的规则纳入 token/大小控制。
- v7（must / content_quality）：场景 1——指令窗口粘贴图片或引用图片路径时，对用户指令预处理并调用转换工具得到 base64 数组。
- v8（must / content_quality）：场景 2——思考模式工具调用中发现图片资源时，动态插入 user 消息承载 base64 数组；不得把 base64 数组放进 system/assistant/tool 消息；tool 仅返回能与 user 消息关联的元素数据信息，避免重复。
- v9（must / content_quality）：转换计算必须在独立 worker 进程执行，主进程只调度不计算；worker 设计需保证功能与性能。
- v10（must / content_quality）：视觉理解模式与默认模式在架构和代码层面隔离，不得影响默认模式功能和性能。
- v11（must / delivery）：必须完成全链路端到端测试与 20 张图片压测，确认无功能性能问题后交付。

## 环境理解
- 工程：`D:\web-ide-agent`，Windows，前端 `client`、服务端引擎 `server`、Electron 主进程/worker `electron`。
- 当前工程已有多会话 agent worker 架构；本功能应尽量复用会话隔离与 worker 调度原则，但图像转换计算需独立 worker。
- DeepSeek 指南路径：`D:\web-ide-agent\docs\deepseek-image-understanding.md`，尚未阅读。

## 规划及进度

### 当前计划
- [x] 阅读 DeepSeek 图像理解指南并提炼 API 约束。
- [x] 扫描前端模型/思考强度 UI、聊天输入粘贴与路径引用、消息持久化链路。
- [x] 扫描后端 Agent 对话流、工具调用、消息构造、worker 进程与熔断/取消链路。
- [x] 形成架构设计与任务/步骤拆解，明确默认模式隔离策略。
- [x] 实施图像转换核心+独立 worker（sharp、切片、熔断、缓存）与构建打包接线。
- [x] 实施后端消息流：类型扩展、路径提取预处理、blocks 构造、view_image 工具、引擎动态 user 注入、token 估算、历史占位。
- [x] 实施前端：视觉理解开关、paste 捕获与 staging IPC、附件 chips、发送链路。
- [x] 单元/集成/真实 Electron E2E 与 20 图压测；修复问题并复验；默认模式无回归。
- [x] 更新证据并交付。

### 未解决项与下一步
视觉理解模式验收已收口，无当前交付阻断。真实 sharp 转换、独立 image worker、20 图压测、高度切片、48MB 熔断、工具循环动态 user 注入、持久化历史无 base64、默认模式隔离与真实 Electron UI 链路均已验证。完整生产构建、服务端全量回归与前端全量回归通过。剩余边界：E2E 使用受控模型端验证消息与链路，未发起真实 DeepSeek 外网调用；未做连续 24 小时图像负载压测；真实安装包探针本轮未重新执行。

## 关键证据及证据分析

### DeepSeek 指南约束（docs/deepseek-image-understanding.md）
- 图片格式 JPEG/PNG/GIF/WebP，按内容判断；OpenAI 兼容 content block 数组，`image_url` + `data:` URL；base64 计入 48MiB 请求体上限。
- 每张图片 token 上限 1024；模型自动缩放（大图约 1300×1300 等效）。单边最长 8192px，15 张及以上降为 4096px。
- 指南称图片可出现在 user/system/tool，但用户明确要求只放 user 消息——以用户要求为准。

### 现状扫描结论
- 前端：`AgentChat.tsx:1147-1187` 思考强度按钮组，`:1188-1237` 模型选择器，视觉理解开关插在两者之间；输入框无 paste/附件处理；`useAgentSSE.append` 发送纯文本 `userInstruct`；`readFileBinary` IPC 已存在（50MB 上限）可复用模式；思考强度经 localStorage `reasoning_effort` 传递。
- 后端：OpenAI SDK 层与 Unicode 清洗可透传 block array；但 `pinnedUserMessage` 模板字符串化、`recoveryContext` 字符串、tool 结果强制 JSON 字符串——需适配；`MessagePreparationService.buildMessages` 普通 user 消息可原样透传 content。
- worker 模式：PG/DuckDB `ProcessClient`（spawn process.execPath + ELECTRON_RUN_AS_NODE、NDJSON stdio、ready 握手、串行队列、超时/取消、空闲回收）是图像 worker 的最佳模板；NDJSON 单行 16MiB 上限不够承载大 base64——转换结果走临时文件传输。
- 无 sharp/jimp 等图片依赖；node-pty 是 native external + asarUnpack 先例，sharp 同法处理。

### 架构决策（已定型）
1. **图像转换 worker**：`server/src/image/`——`imageConversion.ts` 纯核心（sharp 缩放/切片/编码 WebP q85）、`imageProtocol.ts`、`imageWorkerMain.ts`、`ImageProcessClient.ts`（每 agent worker 懒启动一个子进程，NDJSON stdio，输入传文件路径，输出写 `sessionDir/images/converted/` 文件返回路径+元数据，调用方读文件得 base64；结果文件即缓存，key=路径+mtime+size；崩溃重启、空闲回收、取消传播）。构建：`build-image-worker.mjs` + package.json/dev.mjs/probe/asarUnpack。
2. **尺寸规则**：宽统一到 1024（保宽高比缩放），若结果高 >1024 则竖向切成 ceil(h/1024) 片，每片 1024×≤1024，后缀 1..N。GIF 取首帧。输出统一 WebP q85（DeepSeek 明确支持）。
3. **熔断**：转换后 base64 总字节 >48MB 抛出专用 `ImageSizeLimitError`→停止任务、清晰报错；每片按 1024 token / 2048 字节计入上下文预算。
4. **场景1**：渲染进程 paste 捕获图片 → `agent:images:stage` IPC 写入 session `images/inbox/`（只传字节一次，后续全走路径）；agent worker 预处理：staged 附件 + 从 userInstruct 提取图片路径（存在性校验）→ 转换 → 首条 user 消息 content 为 block array（text + image_url blocks）。
5. **场景2**：新增 `view_image` 工具（仅视觉模式注册进 toolsMetadata）；execute 返回带 `__dumate_image_batch` 标记的结构；AgentTurnEngine 拦截：tool 消息只放元数据文本（imageRefId、片数、尺寸、token 估算），紧随其后插入 user 消息承载 text 说明 + image blocks；同任务内同图去重（不再重复插入）。
6. **历史与恢复**：session 持久历史绝不存 base64——跨任务退化为紧凑文本占位（图片名/片数/尺寸）；任务内 activeHistory 保留完整 blocks 供工具循环；journal 原样记录（正确性优先，随会话淘汰清理，已知磁盘边界）。
7. **隔离**：`visionEnabled` 经 chat params 传递；false 时无 view_image 工具、无预处理、无转换进程、消息构造与现状完全一致；系统提示词仅视觉模式追加图像说明；前端开关默认关、localStorage `vision_enabled`。
8. **token 估算**：裁剪/预算路径对 image block 按 2048 字节计而非 base64 长度。

### 已实现证据
- 前端：视觉开关、粘贴捕获、附件 chips、staging IPC 与发送参数；29 个前端测试文件、149 项通过。
- 后端：39 项视觉流程测试通过，覆盖默认隔离、text+image blocks、工具后动态 user 注入、去重、历史无 base64、48MB 熔断、2048B/片预算。
- 图像转换：独立 `imageWorker.cjs`，sharp 外部化；agent worker 不执行图像计算，经 NDJSON 文件路径协议调度；server typecheck 与 agent/image/preload/main 构建通过。

## 工具使用与问题反馈

### 最终验收证据
- 服务端全量：131 个测试文件，1309 项通过、43 项跳过、0 失败。
- 前端全量：29 个测试文件，149 项通过、0 失败。
- 完整生产构建：`pnpm run electron:build` 通过，包含 imageWorker.cjs、agentWorker.cjs、preload、main 与 renderer。
- 真实 Electron E2E：12 expected / 0 unexpected / 0 flaky，总耗时 200.67s；覆盖既有 10 条多会话场景和视觉理解 2 条全链路场景。
- 20 图压测：20 张真实 JPEG 通过 UI 粘贴 → `agent:images:stage` → agent worker → 独立 image worker；实测墙钟 2616ms，产出 20 片 WebP data URL，估算 20,480 token，agent PID 与 image worker PID 不同；随后路径引用再转换 1 张成功。
- 服务端独立进程压测：20 张混合尺寸图片产出 22 片、22,528 token，转换耗时 1.5–3.0s，调度进程 RSS 增量不超过 416KB，多次实测为负值；切片高度均不超过 1024。
- 熔断与格式：核心测试验证按内容嗅探 JPEG/PNG/GIF/WebP、伪装扩展名拒绝、阈值触发 `IMAGE_SIZE_LIMIT_EXCEEDED` 且生产常量为 48MiB。
- 消息协议：真实 `view_image` 集成测试确认第二次模型请求中 tool/system/assistant 消息无 `data:image`，紧随 tool 的 user 消息包含 3 个 image blocks 并携带 tool_call_id 关联；重复调用不重复插入。
- 默认模式：视觉开关关闭时无 `[vision:]` 输出，会话目录不创建 `images/`；前端 15 项新增视觉测试与既有多会话 E2E 全部通过。
- 差异检查：`git diff --check` 通过，仅存在既有行尾转换提示。

### 交付边界
- DeepSeek API 请求结构已按官方 OpenAI 兼容格式构造，并通过受控模型端校验；为避免外部计费与用户图片外发，最终 E2E 未调用真实 DeepSeek 网络 API。
- agent worker 内转换结果读取进消息 payload 属于必要链路；图像缩放/切片/编码始终在独立 image worker。后续可按需进一步压缩 payload 或流式分页。
- 24 小时连续真实模型负载与安装包安装后探针未包含在本轮验收范围。

## 中间产物与文档
暂无。
