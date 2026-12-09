# Docling PDF quality 模型国内镜像安装

## 任务要求

### 用户原始 QUERY
> 已完成文档转 Markdown 工具集成并交付报告。DOCX/PPTX 转换、独立 Worker、多会话隔离和 Electron 打包均已验证；PDF quality 因官方模型下载失败，尚未完成实机质量验收，因此不宣称全部目标已闭环。
> 能不能尝试国内镜像的方式去下载

### 明确调整
- 使用国内镜像下载 docling.rs quality 模型，完成 PDF quality 实机验收，不再停留在“模型下载失败”的边界。
- 继续设计测试案例验证，确保无功能性能问题，纯 CPU 环境可运行。
- 把下载的模型文件集成到项目仓库，重新审视编译打包过程，确保生产离线环境也能正常运行。

### 需求清单
- r1（must / content_quality）：验证可用的国内 GitHub 加速镜像，记录 HTTP 状态、耗时与失败原因。
- r2（must / delivery）：通过可用镜像下载 layout 与 tableformer 全部模型，并逐一通过脚本内置官方 SHA256 校验。
- r3（must / content_quality）：在模型就绪后实机执行 PDF quality 转换，验证标题/表格结构与输出质量，而非只确认文件存在。
- r4（must / delivery）：运行受影响测试与必要打包验证，更新交付报告，明确成功项和仍存边界。
- r5（must / content_quality）：保留 docling 文档结构修正双栏阅读顺序，不采用手工拼接 Markdown。
- r6（must / content_quality）：新增双栏、单栏、标题、表格、连续转换及双会话隔离测试，真实模型在纯 CPU 环境回归。
- r7（must / delivery）：把 quality 模型纳入项目仓库和 Electron 打包资源，生产环境不依赖用户缓存或联网下载。
- r8（must / delivery）：运行全量构建、回归与打包自检，更新交付报告。

## 环境理解
- 模型安装脚本：`electron/scripts/install-document-models.mjs`，支持 `DOCLING_RS_MODELS_URL` 和 `DOCLING_RS_MODELS_DIR`。
- 默认下载目录：`C:\Users\zhang\.cache\docling.rs\models`；当前无模型缓存。
- 需要文件：`layout_heron_int8.onnx`、`tableformer/encoder_fp16.onnx`、`tableformer/decoder_int8.onnx`、`tableformer/bbox.onnx`、`tableformer/bbox.onnx.data`，合计约 212 MB；连同 fp32 调试模型，仓库资源合计约 367 MB。
- 仓库资源：`electron/resources/docling-models`；打包到 `resources/docling-models`，由生产路径解析，不依赖用户缓存。
- 官方资产：`https://github.com/docling-project/docling.rs/releases/download/models-v1`。
- 小文件探测：`gh-proxy.com` 200/1.84s、`ghfast.top` 200/2.02s、GitHub 直连 200/5.15s；`ghproxy.net` 200/10.97s；`gh.llkk.cc`、`hub.gitmirror.com`、`github.moeyy.xyz` 返回 502。

## 规划及进度

### 当前计划
- [x] 用镜像下载全部 quality 模型并完成 SHA256 校验。
- [x] 定位双栏错序根因，在 docling JSON 文档层修正阅读顺序并保留标题/表格结构。
- [x] 新增双栏、单栏、标题、表格、连续转换与双会话隔离测试，真实模型纯 CPU 回归。
- [x] 把模型纳入仓库与 Electron 打包资源，验证生产离线 quality 转换。
- [x] 完成全量构建、服务端全量回归、打包探针和交付报告更新。

### 未解决项与下一步
本轮范围内的数字版 PDF quality、双栏阅读顺序、标题/表格结构、纯 CPU 运行和生产离线模型均已闭环。扫描件/OCR 仍不在当前 quality 能力范围，需要在后续独立任务中评估。下一步仅需按需提交 Git 变更（用户未要求提交，未擅自提交）。

## 关键证据及证据分析
- 镜像探测：GitHub 直连 200/5.15s；`gh-proxy.com` 200/1.84s、`ghfast.top` 200/2.02s、`ghproxy.net` 200/10.97s；`gh.llkk.cc`、`hub.gitmirror.com`、`github.moeyy.xyz` 返回 502。
- `gh-proxy.com` 成功下载并校验 `layout_heron_int8.onnx`（68695321 字节），但在 `encoder_fp16.onnx` 上超时；改用 `ghfast.top` 后完成剩余 5 个文件。全部文件与脚本内置 SHA256 一致。
- `checkDependencies()` 在设置 `DOCLING_LAYOUT_ONNX` 后返回 `layout:true`、`tableformer:true`、`onnxRuntime:true`、`ready:true`、`missing:[]`。
- quality 实机转换返回 `success`，标题和表格结构通过；但 sample.pdf 第 2 页实际顺序为 `Left column → 5. Conclusion → Right column`，期望 `Left column → Right column → 5. Conclusion`。
- 另下载 fp32 `layout_heron.onnx`（172208540 字节），官方 SHA256 为 `4f6125ab049d2844c85f13f3d9db527c6aeee88e5da2cf15e08379d456ad55d2`；输出与 int8 相同，排除量化精度原因。
- 根因是页面顶部偏左的章节标题把左栏与 `5. Conclusion` 串成引用链，右栏成为独立头节点；并非检测框缺失，分隔线开关无影响。
- 新增 `server/src/document/pdfReadingOrder.ts`，仅在全宽章节边界、已有左栏上下文、边界后仍有几何位置更靠上的右栏块时移动右栏；quality 流程改为 PDF→JSON→修正引用顺序→官方 JSON→Markdown，保留标题和表格结构。
- `pdfReadingOrder.test.ts` 5/5、`DocumentWorker.real.test.ts` 8/8，共 13/13 通过；覆盖双栏错序、正确顺序、单栏、无全宽证据、跨页/缺 prov、连续转换一致性和双会话 PID/输出隔离。
- 完整构建与打包成功；`verify:package` 23/23 通过，离线 quality 探针在空 HOME/USERPROFILE、空 PROJECT_ROOT、清除模型环境变量后仍输出 8 个标题、5 行表格，耗时 1385ms，并保持 `Left column → Right column → 5. Conclusion`。
- 服务端全量回归：148 个测试文件通过、5 个跳过；1421 项测试通过、43 项跳过、0 项失败，耗时 118.54s。
- 最终 DOCX：`document-markdown-worker-report.docx` 已按全量回归、双栏修复、生产离线和 23/23 探针更新；Word 可打开为 9 页，并已转图检查关键页面。

## 工具使用与问题反馈
- 仓库模型目录：`D:\web-ide-agent\electron\resources\docling-models`（约 367 MB）；打包目录：`D:\web-ide-agent\electron\release\win-unpacked\resources\docling-models`。
- 生产解析顺序：显式 `DOCLING_RS_MODELS_DIR` → `process.resourcesPath/docling-models` → 开发态项目资源目录；设置 layout int8 与 tableformer 三模型环境变量。
- 重新安装模型命令：`DOCLING_RS_MODELS_URL="https://ghfast.top/https://github.com/docling-project/docling.rs/releases/download/models-v1" pnpm --dir electron run models:document`；生产包已内置模型，无需联网下载。
- 不绕过 SHA256 校验；镜像只作为下载源，模型字节仍与官方 digest 一致。打包探针会检查模型、许可证和离线 quality 转换。

## 中间产物与文档
- 本文件为任务工作文档：`D:\web-ide-agent\docling-quality-model-mirror-install.md`。
- 交付报告：`D:\web-ide-agent\document-markdown-worker-report.docx`，已更新为双栏修复、模型入库、生产离线与全量回归结论，并已导出交付。
- 生产包：`D:\web-ide-agent\electron\release\win-unpacked`，入口 `DeepSeek IDE Agent.exe`；必须整体复制该目录运行。
