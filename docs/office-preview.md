# 编辑器 Office 只读预览（docx / xlsx / pptx）

> 目标：在编辑器里直接查看 Office 文档，不提供编辑能力；优先保证打开速度与版面保真，其次控制包体积。

## 1. 选型结论

| 格式 | 采用方案 | 解析位置 | 体积（npm unpacked） | 实测耗时（本机 Windows） |
| --- | --- | --- | --- | --- |
| `.docx` / `.docm` | [`docx-preview`](https://www.npmjs.com/package/docx-preview) 0.4.1 | 渲染进程 | 978KB（仅依赖 jszip） | 5.7KB/3 段 6~20ms；8KB/200 段 7~16ms |
| `.xlsx` / `.xlsm` | [`xlsx`（SheetJS CE）](https://www.npmjs.com/package/xlsx) 0.18.5 | **Web Worker** 解析 + 虚拟表格渲染 | 7.5MB（懒加载） | 4.4KB 2~20ms；1.38MB/5000 行 100~140ms（Node 121ms） |
| `.pptx` / `.pptm` | [`pptx-preview`](https://www.npmjs.com/package/pptx-preview) 1.0.7（注入 UMD 构建） | 渲染进程 | 1.76MB（含 echarts 依赖） | 3 页 7~50ms；20 页 15~22ms |

评估过的其他方案：

- `mammoth` 1.13.1（BSD-2-Clause，1.67MB）：docx → 语义 HTML，16.8ms。**只保留段落/标题/表格骨架，字号、加粗、颜色、分页、页眉页脚全部丢失**，不适合版面预览，只能做文本速览。
- `exceljs` 4.4.0（21.8MB）：能读单元格样式，但体积与解析耗时都明显高于 SheetJS，且预览不需要写能力。
- `pptx2json` 0.0.10（4.88MB）/ `officeparser` 8.9.0（37.9MB）：前者需自建渲染层，后者偏文本抽取（含 OCR 依赖），都不满足「打开即见版面」。
- LibreOffice headless → PDF：保真最高，但需要数百 MB 外部运行时、冷启动数秒，与项目的离线包和打开速度要求冲突。

取舍：

1. **docx/pptx 放渲染进程**：两者的高质量渲染库都直接操作 DOM，Node 侧无法产出同等保真的结果；实测渲染在几十毫秒级，懒加载 chunk 只在打开文件时下载。
2. **xlsx 解析放 Worker**：大表解析 100ms+ 会阻塞主线程，改为 Worker 解析成行数据后，主线程只跑虚拟列表（DOM 行数恒定）。
3. **不做整表 JSON 化**：只按 `!ref` 读取「前 N 行 × 前 M 列」，5000 行解析稳定在百毫秒级。

## 2. 架构与接入点

```
FileEditor（viewMode = 'office'）
  │  electronBridge.readFileBinary → base64
  ▼
OfficePreview（client/src/components/OfficePreview.tsx）
  ├─ .docx → DocxPreview（docx-preview renderAsync）
  ├─ .pptx → PptxPreview（pptx-preview init + preview）
  └─ .xlsx → parseXlsxForPreviewAsync
               └─ Web Worker（client/src/workers/officeXlsx.worker.ts）
                    └─ parseXlsxForPreview（client/src/utils/xlsxParse.ts，纯函数）
              → XlsxPreview（TableVirtuoso 虚拟表格 + 工作表切换）
```

- 视图分派：`FileEditor.resolveTargetViewMode()` 新增 `'office'`，docx/xlsx/pptx 一律进入只读预览，不提供文本编辑；`mode="diff"` 优先级不变。
- 二进制通道复用 `file:readBinary`（与 PDF/图片同一条），不新增主进程 IPC。
- 组件全部 `lazy()`，主包不引入三个解析库；xlsx 的 SheetJS 只出现在 xlsx 相关 chunk 与 Worker 中。
- 只读边界：无 `contenteditable`、无保存入口，`handleSaveFile` 对 `viewMode === 'office'` 直接返回。

## 3. 保护与降级

| 情况 | 行为 |
| --- | --- |
| 文件 > 30MB（`OFFICE_PREVIEW_MAX_BYTES`） | 跳过渲染，提示体积上限并引导用 `office_read` 读取内容 |
| xlsx 超过 20000 行 / 64 列 | 只渲染前一部分，表头提示「数据量超出预览上限」 |
| xlsx 有多个工作表 | 顶部工作表页签切换；空工作表跳过并计数 |
| 统计/解析失败 | 显示具体错误（Worker 异常信息透传），不留空白页 |
| 旧格式 `.doc` / `.xls` / `.ppt` | 不进入预览（扩展名不匹配），按文本打开，避免渲染出错 |

## 4. 测试

| 层级 | 用例 |
| --- | --- |
| 单元 | `src/utils/officePreview.test.ts`：扩展名识别、base64 解码、体积格式与上限常量 |
| 单元 | `src/utils/xlsxParse.test.ts`：表头/数据行、空表跳过与空行过滤、maxRows/maxColumns 截断、5000×8 性能基线（< 2000ms） |
| 单元 | `src/components/FileEditor.test.tsx`：`resolveTargetViewMode` 对 office/pdf/文本/diff 的分派 |
| E2E | `e2e/office-preview.spec.ts`（Playwright + Chromium，真实文档）：docx 正文/表格/分页与只读边界、xlsx 表头/数据/工作表切换/虚拟行数上界、pptx 多页文本、读取失败提示 |

E2E 夹具是 `client/public/e2e-fixtures/{doc.docx,book.xlsx,deck.pptx}`，由 officecli 生成（段落、3×3 表格、双工作表 6 行数据、3 页幻灯片）。

复现命令：

```bash
# 单元
cd client && npx vitest run src/utils/officePreview.test.ts src/utils/xlsxParse.test.ts
# E2E（自动拉起 e2e 专用 vite）
cd client && npx playwright test e2e/office-preview.spec.ts
```

## 5. 已知限制

- docx-preview 对复杂样式（文本框、SmartArt、部分 WordArt）支持有限，属于库能力边界；需要精确版式时仍建议用 `office_render`（officecli）出 PDF/截图。
- pptx-preview 的 ESM 产物在浏览器运行时会抛 `Cannot convert undefined or null to object`（其内部对 node 内置模块 shim 的差异），因此改为 `?url` 注入 UMD 构建；开发环境 React StrictMode 会二次执行 effect，可能在控制台多打一条同类错误，不影响渲染结果（E2E 已验证三页文本完整）。
- pptx-preview 的动画、切换效果不还原（只读预览不需要），内嵌图表依赖 echarts 渲染为静态图。
- xlsx 只读值不读公式与样式（字体/颜色/条件格式不还原），列宽按内容自适应；这是「预览数据」而非「复刻表格外观」的取舍。
- 30MB 上限与行/列上限都是常量，后续如需可做成设置项。