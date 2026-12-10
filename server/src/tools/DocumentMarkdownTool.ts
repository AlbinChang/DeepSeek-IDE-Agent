/** Agent 工具：PDF/DOCX/PPTX → 会话隔离的 Markdown 文件。 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ToolExecutionContext } from '@/services/ToolManager.js';
import { PathUtils } from '@/utils/PathUtils.js';
import { DocumentProcessClient } from '@/document/DocumentProcessClient.js';
import {
    DOCUMENT_ERROR_CODES,
    DocumentToolError,
    type DocumentConversionMode,
} from '@/document/documentProtocol.js';

const SUPPORTED_EXTENSIONS = new Set(['.pdf', '.docx', '.pptx']);

export const DocumentMarkdownTool = {
    name: 'document_to_markdown',
    description: '将标准数字版 PDF、DOCX、PPTX 转为适合大模型阅读的 UTF-8 Markdown。默认 quality：Office 原生结构解析，PDF 使用版面与表格模型；fast 仅用于 PDF 文本层快速降级。输出保存到当前 session 的 tools/document-markdown 目录；正文图片以相对路径引用同目录的 *-assets 资产，imageCount/assetsDir 给出导出结果，可用 view_image 查看当前会话图片。结构化编辑仍使用 office_* 工具。',
    parameters: {
        type: 'object',
        properties: {
            file: { type: 'string', description: '工作区相对路径或已授权的绝对路径，扩展名为 .pdf/.docx/.pptx' },
            mode: { type: 'string', enum: ['quality', 'fast'], default: 'quality', description: '默认 quality；fast 只允许降低 PDF 结构质量换取速度' },
            maxPreviewChars: { type: 'number', minimum: 0, maximum: 4000, default: 2000, description: '返回给模型的最大预览字符数；完整内容始终写入文件' },
        },
        required: ['file'],
        additionalProperties: false,
    },
    normalizeArgs(args: any) {
        const normalized = { ...(args || {}) };
        if (!normalized.file && typeof normalized.path === 'string') normalized.file = normalized.path;
        delete normalized.path;
        if (!normalized.mode && typeof normalized.profile === 'string') normalized.mode = normalized.profile;
        delete normalized.profile;
        // 这些字段是工具运行时身份，不是模型参数。模型误传时直接丢弃，由 ToolManager 注入。
        delete normalized.workspaceRoot;
        delete normalized.sessionId;
        delete normalized.sessionDir;
        return normalized;
    },
    async execute(params: any, context?: ToolExecutionContext) {
        const workspaceRoot = context?.workspaceRoot;
        const sessionId = context?.sessionId?.trim();
        const sessionDir = context?.sessionDir?.trim();
        if (!workspaceRoot || !sessionId || !sessionDir) {
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.invalidRequest, 'document_to_markdown 运行时缺少 workspaceRoot/sessionId/sessionDir；这些字段由工具上下文注入，模型无需传递。');
        }
        const file = typeof params.file === 'string' ? params.file.trim() : '';
        if (!file || !SUPPORTED_EXTENSIONS.has(path.extname(file).toLowerCase())) {
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.unsupportedFormat, 'file 必须是 .pdf、.docx 或 .pptx 文件。');
        }
        const mode: DocumentConversionMode = params.mode === 'fast' ? 'fast' : 'quality';
        const inputPath = PathUtils.resolveReadPath(file, workspaceRoot);
        const stat = await fs.stat(inputPath).catch(() => null);
        if (!stat?.isFile()) {
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.inputMissing, `输入文件不存在：${inputPath}`);
        }
        const extension = path.extname(inputPath).toLowerCase();
        const stem = path.basename(inputPath, extension)
            .replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'document';
        const outputPath = path.join(sessionDir, 'tools', 'document-markdown', `${stem}-${randomUUID()}.md`);
        const result = await DocumentProcessClient.getInstance({ sessionId, sessionDir }).convert({
            sessionId,
            sessionDir,
            inputPath,
            outputPath,
            mode,
        }, { signal: context?.abortSignal });
        const maxPreviewChars = params.maxPreviewChars === undefined
            ? 2000 : Math.max(0, Math.min(4000, Math.trunc(Number(params.maxPreviewChars))));
        const originalPreviewLength = result.preview.length;
        return {
            ...result,
            preview: result.preview.slice(0, maxPreviewChars),
            previewTruncated: result.previewTruncated || originalPreviewLength > maxPreviewChars,
        };
    },
};
