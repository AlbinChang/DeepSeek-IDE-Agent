# 生产 PDF 转 Markdown 图片占位符优化

## 任务要求

### 用户原始 QUERY

> 这是生产环境Agent利用工具pdf转md的效果， 图片只有image占位符，没有对应的图片引用位置？看看有什么办法可以优化一下，先深度分析代码，再决定优化方案，再设计测试案例验证
>
> （附件：`D:\web-ide-agent\.dumate\inbox\9b1d273d17f0912ed65e1ce55e8b1153.jpg`，截图显示转换结果中只有 `<!-- image -->` 占位符，无对应图片引用/位置）

### 明确调整

无。

### 需求清单

- r1（must）：深度分析 PDF→Markdown 转换链路，定位 `<!-- image -->` 占位符产生原因与数据流。
- r2（must）：先分析再决定优化方案，产出可定位的图片引用（转换结果应包含图片文件或可定位引用）。
- r3（must）：设计并落地测试案例验证；不引入安全回归（路径穿越、体积、会话隔离）。
- r4（must）：运行专项测试与类型检查，必要时打包验证；不创建 Git 提交。

## 环境理解

- 转换链路：`server/src/document/documentConversion.ts`（docling.rs）→ `documentWorkerMain.ts`（独立 worker）→ `DocumentProcessClient.ts` → `DocumentMarkdownTool.ts`。
- quality 模式：docling 转 JSON → `repairPdfColumnReadingOrder` → 再转 markdown。
- fast 模式：native textLayerOnly，无版面模型。
- 会话隔离/安全约束沿用现有 `documentConversion.ts`。

## 规划及进度

### 当前计划

- [x] 读完整链路与测试，梳理 docling.rs 图片导出能力（JSON 图片数据、markdown 渲染选项）。
- [x] 梳理 client markdown 预览对图片引用路径的解析方式，确定落盘与引用格式。
- [x] 实施优化并设计测试案例。
- [x] 运行专项测试、类型检查与必要打包验证。

### 未解决项与下一步

- 本轮优化、测试、生产打包与报告交付已完成。
- 使用边界：PDF 图片导出使用 quality；fast 文本层模式不保证图片识别。未做 MarkdownPreview 真实 GUI 渲染冒烟。

## 关键证据及证据分析

- 用户截图：转换结果含 `<!-- image -->` 占位符，无图片引用。
- 根因：docling.rs 2.100.1 默认 `imageMode: 'placeholder'`；现有三条 Markdown 转换路径都未设置 imageMode。
- 真实带图 PDF 探针：设置 `imageMode:'referenced', artifactsDir:'assets'` 后，正文原位置生成 `![Image](assets/image_000000.png)`，返回 1 张 PNG（43736 bytes），占位符为 0。
- 前端 `MarkdownPreview` 已支持相对路径图片：MD 目录相对优先，工作区根兜底，IPC base64 加载；因此采用相对路径引用。
- `view_image` 原本只允许工作区，而 sessionDir 在 userData；已扩展为工作区或当前会话目录，realpath 二次校验，跨会话拒绝。
- 图片资产：每份 MD 独立 `*-assets` 目录；最多 256 张、单张 32MiB、总计 128MiB；非法/穿越/重复路径拒绝，临时目录原子 rename。
- 专项单测：23/23 通过；真实 PDF + document worker 回归：17/17 通过（含真实图片资产、正文引用、PNG 字节校验）；document worker 构建通过。
- 额外收紧：docling 畸形图片项交由写入层拒绝，不静默丢弃导致断链。
- 最终验证：server 类型检查通过；生产打包 32/32 探针通过；生产包 document worker 带图 PDF 复测 1/1 通过；`resources/.env` 不存在；`git diff --check` 通过。
- 报告：`D:\web-ide-agent\pdf-image-markdown-report-20261210.md`（已导出）；未创建 Git 提交。

## 中间产物与文档

- 工作文档：`D:\web-ide-agent\pdf-image-markdown-20261210.md`
- 最终报告：`D:\web-ide-agent\pdf-image-markdown-report-20261210.md`
- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`
