# PDF 转 Markdown 图片引用优化报告

日期：2026-12-10

## 结论

生产截图中的 `<!-- image -->` 不是图片路径丢失，而是 docling.rs 的默认输出模式：未显式设置时，`imageMode` 默认为 `placeholder`，只输出占位注释。

现已改为默认导出图片资产：PDF/DOCX/PPTX 转 Markdown 时使用 `imageMode: 'referenced'`，图片在原正文位置生成相对路径引用，图片文件写入每份 Markdown 独立的 `*-assets` 目录。真实带图 PDF 已在开发 worker 和生产包 worker 下验证通过。

## 优化后的输出形态

假设输出为：

`.../tools/document-markdown/report-abc.md`

则正文图片为：

`![Image](report-abc-assets/image_000000.png)`

图片落盘为：

`.../tools/document-markdown/report-abc-assets/image_000000.png`

工具结果新增：

- `imageCount`：成功导出的图片数量。
- `imageBytes`：图片总字节数。
- `assetsDir`：图片资产绝对目录；无图片时缺省。
- `imagePlaceholders`：仍无法导出的图片占位符数量，并在 warnings 中提示。

图片字节只在 document worker 内接收并直接落盘，不进入 Markdown、Agent 上下文或主进程 IPC，避免 base64 放大。

## 代码修改

### 1. 默认 referenced 导出

`server/src/document/documentConversion.ts`

- PDF quality：JSON → Markdown 阶段设置 `imageMode: 'referenced'` 和独立 `artifactsDir`。
- PDF fast、DOCX、PPTX：同样设置 referenced；fast 仍受文本层模式能力限制。
- Markdown 写入前完成图片资产落盘；Markdown 写入失败时清理本次资产，避免断链。
- docling 返回畸形图片项时交由写入层拒绝，不静默丢弃。

### 2. 图片资产安全写入

新增 `server/src/document/documentImages.ts`：

- 每份 Markdown 使用独立 `<文件名>-assets` 目录，避免跨转换覆盖。
- 限制最多 256 张、单张 32 MiB、总计 128 MiB。
- 只接受 png/jpg/jpeg/gif/webp。
- 拒绝绝对路径、反斜杠、空段、`.`/`..`、越界、重复路径和空图片。
- 全部校验通过后写临时目录，再原子 rename；失败不留下半份正式资产。

### 3. Agent 可查看会话图片

`server/src/services/AgentVisionService.ts`

`view_image` 现在允许读取：

- 工作区内图片（原行为）。
- 当前 `sessionDir` 内图片，包括 `document_to_markdown` 导出的 assets。

绝对路径和相对路径均支持；realpath 后再次校验，阻止 symlink/junction 逃逸。其他会话目录仍拒绝。工具描述同步更新。

### 4. 协议与工具说明

- `documentProtocol.ts` 增加图片统计字段和 `IMAGE_EXPORT_FAILED`。
- `DocumentMarkdownTool.ts` 说明正文引用、assetsDir 和 view_image 使用方式。

## 测试验证

| 验证项 | 结果 |
| --- | --- |
| 图片资产、视觉权限、工具专项 | **23/23 通过** |
| document worker 真实回归 | **17/17 通过** |
| Server 类型检查 | `tsc --noEmit` 通过 |
| 生产打包 | `pnpm electron:pack` 成功 |
| 生产包探针 | **32/32 通过** |
| 生产 worker 带图 PDF 复测 | **1/1 通过**，其余 8 项按测试筛选跳过 |
| Git 检查 | `git diff --check` 通过；未创建提交 |

真实 PDF 测试动态生成含标题和大幅图片的 PDF，并验证：

1. `imageCount = 1`、`imageBytes > 100`、`imagePlaceholders = 0`。
2. Markdown 不再包含 `<!-- image -->`。
3. 正文含相对图片链接，链接位置就是 docling 正文图片位置。
4. 链接解析到当前 Markdown 的独立 assets 目录。
5. 图片文件存在、PNG 魔数正确、文件字节数与工具元数据一致。

安全测试覆盖路径穿越、绝对路径、反斜杠、非法格式、空图片、重复路径、图片数量上限、已有目录不覆盖、临时目录清理和无图片文档。

## 生产产物

- 生产目录：`D:\web-ide-agent\electron\release\win-unpacked`
- 入口：`D:\web-ide-agent\electron\release\win-unpacked\DeepSeek IDE Agent.exe`
- `resources/.env` 不存在；部署时复制整个 `win-unpacked` 目录。

## 使用边界与残余风险

1. 要导出 PDF 图片，使用默认 `quality`；`fast` 只读取文本层，无法保证图片区域识别与导出。
2. 扫描件仍沿用 `noOcr: true`，本次没有新增 OCR 能力。
3. 超出图片数量/体积安全上限时，转换返回 `IMAGE_EXPORT_FAILED`，不会留下半份正式 assets。
4. 已验证生产 worker 的真实文件结果；本轮未做 MarkdownPreview 的真实 GUI 点击/渲染冒烟，前端相对路径加载逻辑沿用既有实现。
5. 未创建 Git 提交。
