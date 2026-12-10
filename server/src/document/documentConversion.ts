/**
 * 唯一允许加载 docling.rs 的模块；本文件只被独立 document worker 引用。
 * Agent worker 不执行解析、版面分析、表格恢复或 Markdown 序列化。
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createPackagedRequire } from '@/utils/RuntimeRequire.js';
import { configureDocumentModels } from './documentModels.js';
import { repairPdfColumnReadingOrder } from './pdfReadingOrder.js';
import { documentArtifactsDirName, writeDocumentImageArtifacts, type DocumentImageInput } from './documentImages.js';
import {
    DOCUMENT_ERROR_CODES,
    DocumentToolError,
    type DocumentConversionResult,
    type DocumentConvertPayload,
} from './documentProtocol.js';

const ENGINE_VERSION = '2.100.1';
const MAX_INPUT_BYTES = 200 * 1024 * 1024;
const PREVIEW_CHARS = 4000;
const SUPPORTED = new Map<string, 'pdf' | 'docx' | 'pptx'>([
    ['.pdf', 'pdf'], ['.docx', 'docx'], ['.pptx', 'pptx'],
]);

type DoclingModule = typeof import('docling.rs');

interface NativeDoclingImage { path: string; data: Uint8Array }
interface NativeDoclingResult {
    content: string;
    status?: string;
    errors?: unknown[];
    images?: NativeDoclingImage[];
}

interface NativeDocling {
    convertFileAsync(inputPath: string, options: Record<string, unknown>): Promise<NativeDoclingResult>;
}

interface ConversionOutput extends NativeDoclingResult {
    readingOrderRepairs?: number;
}

let doclingModule: DoclingModule | undefined;
let nativeDocling: NativeDocling | undefined;

/**
 * docling.rs 的 require 基准：生产包依赖在 resources/app.asar/node_modules
 * （原生 .node + DLL 在 app.asar.unpacked），worker 本身在 asar 之外，
 * ESM `import()` 既读不到 module.paths 也读不到 asar，必须走 asar 感知的 require。
 */
function doclingRequire() {
    return createPackagedRequire(import.meta.url);
}

/** 延迟加载 docling.rs；ready 握手不能依赖原生模块和 Windows 运行库。 */
async function loadDoclingModule(): Promise<DoclingModule> {
    if (doclingModule) return doclingModule;
    try {
        doclingModule = doclingRequire()('docling.rs') as DoclingModule;
        return doclingModule;
    } catch (error) {
        throw new DocumentToolError(
            DOCUMENT_ERROR_CODES.modelDependenciesMissing,
            `docling.rs 原生模块加载失败：${(error as Error)?.message || String(error)}`,
            (error as Error)?.stack,
        );
    }
}

function loadNativeDocling(): NativeDocling {
    if (nativeDocling) return nativeDocling;
    // docling.rs 2.100.1 的高层 guard 对 textLayerOnly 也要求 layout 模型。
    // fast 明确只走无模型原生文本层；quality 仍使用标准高层 guard。
    try {
        const require = doclingRequire();
        const entry = require.resolve('docling.rs');
        nativeDocling = require(path.join(path.dirname(entry), 'native.js')) as NativeDocling;
        return nativeDocling;
    } catch (error) {
        throw new DocumentToolError(
            DOCUMENT_ERROR_CODES.modelDependenciesMissing,
            `docling.rs 原生模块加载失败：${(error as Error)?.message || String(error)}`,
            (error as Error)?.stack,
        );
    }
}

export function isPathInside(parent: string, candidate: string): boolean {
    const relative = path.relative(path.resolve(parent), path.resolve(candidate));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function computeMarkdownStats(content: string): Pick<DocumentConversionResult,
    'outputBytes' | 'chars' | 'lines' | 'headings' | 'tableRows' | 'preview' | 'previewTruncated'> {
    return {
        outputBytes: Buffer.byteLength(content, 'utf8'),
        chars: content.length,
        lines: content ? content.split(/\r?\n/).length : 0,
        headings: (content.match(/^#{1,6} /gm) || []).length,
        tableRows: (content.match(/^\|/gm) || []).length,
        preview: content.slice(0, PREVIEW_CHARS),
        previewTruncated: content.length > PREVIEW_CHARS,
    };
}

async function missingQualityDependencies(): Promise<string[]> {
    configureDocumentModels();
    const { checkDependencies } = await loadDoclingModule();
    const status = checkDependencies();
    const missing: string[] = [];
    if (!status.ready) missing.push(...status.missing);
    if (!status.tableformer) missing.push('tableformer/{encoder,decoder,bbox}.onnx');
    return [...new Set(missing)];
}

function toImageInputs(images: unknown): DocumentImageInput[] {
    if (!Array.isArray(images)) return [];
    // 畸形项交给写入层统一拒绝，不能静默丢弃后让 Markdown 留下断链。
    return images.map((image) => {
        const value = image as { path?: unknown; data?: unknown };
        return {
            path: typeof value?.path === 'string' ? value.path : '',
            data: value?.data instanceof Uint8Array ? value.data : new Uint8Array(),
        };
    });
}

async function convertWithDocling(
    payload: DocumentConvertPayload,
    format: 'pdf' | 'docx' | 'pptx',
    timeoutMs?: number,
): Promise<ConversionOutput> {
    // 不使用默认 placeholder：referenced 让 docling 返回图片字节和正文相对链接，
    // 由 worker 写入 outputPath 同级的独立 assets 目录，正文引用位置保持不变。
    const artifactsDir = documentArtifactsDirName(payload.outputPath);
    if (format === 'pdf' && payload.mode === 'fast') {
        const result = await loadNativeDocling().convertFileAsync(payload.inputPath, {
            to: 'markdown', textLayerOnly: true, noOcr: true, compactTables: true,
            imageMode: 'referenced', artifactsDir,
        });
        return { ...result, images: toImageInputs(result.images) };
    }
    if (format === 'pdf') {
        const missing = await missingQualityDependencies();
        const docling = await loadDoclingModule();
        if (missing.length > 0) {
            throw new DocumentToolError(
                DOCUMENT_ERROR_CODES.modelDependenciesMissing,
                `PDF quality 模式缺少模型：${missing.join(', ')}。请安装 docling.rs 模型，或显式使用 fast 模式（不保留完整标题/表格结构）。`,
                '生产包应内置 resources/docling-models；源码工程可执行 pnpm --dir electron run models:document。',
            );
        }
        const layoutResult = await docling.convertFileAsync(payload.inputPath, {
            to: 'json',
            compactTables: true,
            pictureAltText: true,
            noOcr: true,
            ...(timeoutMs && timeoutMs > 0 ? { documentTimeout: Math.max(1, Math.ceil(timeoutMs / 1000)) } : {}),
        });
        if (String(layoutResult.status || '').toLowerCase() === 'failure') {
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.conversionFailed, 'docling.rs PDF quality 转换失败。', JSON.stringify(layoutResult.errors || []));
        }
        let document: any;
        try {
            document = JSON.parse(String(layoutResult.content || '{}'));
        } catch (error) {
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.conversionFailed, 'docling.rs 未返回有效 JSON 文档。', error instanceof Error ? error.message : String(error));
        }
        const readingOrderRepairs = repairPdfColumnReadingOrder(document);
        const rendered = await docling.convertAsync({
            name: `${path.basename(payload.inputPath)}.json`,
            data: Buffer.from(JSON.stringify(document), 'utf8'),
            format: 'json_docling',
        }, { to: 'markdown', compactTables: true, pictureAltText: true, imageMode: 'referenced', artifactsDir });
        return {
            content: rendered.content,
            status: layoutResult.status === 'partial_success' ? layoutResult.status : rendered.status,
            errors: [...(layoutResult.errors || []), ...(rendered.errors || [])],
            readingOrderRepairs,
            images: toImageInputs(rendered.images),
        };
    }
    const { convertFileAsync } = await loadDoclingModule();
    const result = await convertFileAsync(payload.inputPath, {
        to: 'markdown',
        compactTables: true,
        pictureAltText: true,
        imageMode: 'referenced',
        artifactsDir,
    });
    return { ...result, images: toImageInputs(result.images) };
}

export async function convertDocumentToMarkdown(
    payload: DocumentConvertPayload & { timeoutMs?: number; signal?: AbortSignal },
): Promise<DocumentConversionResult> {
    const startedAt = Date.now();
    if (!payload.sessionId?.trim() || !payload.sessionDir?.trim()) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.invalidRequest, 'sessionId 与 sessionDir 不能为空。');
    }
    if (!isPathInside(payload.sessionDir, payload.outputPath)) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.outputOutsideSession, 'Markdown 输出必须位于当前会话目录。');
    }
    if (payload.signal?.aborted) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.cancelled, '文档转换已取消。');
    }
    const format = SUPPORTED.get(path.extname(payload.inputPath).toLowerCase());
    if (!format) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.unsupportedFormat, '仅支持 PDF、DOCX、PPTX 转 Markdown。');
    }
    let stat;
    try {
        stat = await fs.stat(payload.inputPath);
    } catch {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.inputMissing, `输入文件不存在：${payload.inputPath}`);
    }
    if (!stat.isFile()) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.inputMissing, '输入路径不是普通文件。');
    }
    if (stat.size > MAX_INPUT_BYTES) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.inputTooLarge, `输入文件超过 ${MAX_INPUT_BYTES / 1024 / 1024} MiB 限制。`);
    }

    const result = await convertWithDocling(payload, format, payload.timeoutMs);
    if (payload.signal?.aborted) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.cancelled, '文档转换已取消。');
    }
    const content = String(result.content || '');
    if (!content.trim()) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.conversionFailed, '转换结果为空，未写入 Markdown。');
    }
    if (String(result.status || 'success').toLowerCase() === 'failure') {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.conversionFailed, 'docling.rs 返回转换失败。', JSON.stringify(result.errors || []));
    }

    await fs.mkdir(path.dirname(payload.outputPath), { recursive: true });
    const imageArtifacts = await writeDocumentImageArtifacts(payload.outputPath, result.images || []);
    const temporaryPath = `${payload.outputPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(temporaryPath, content, 'utf8');
        await fs.rename(temporaryPath, payload.outputPath);
    } catch (error) {
        // Markdown 没有就绪时不能留下“正文已引用但文件不存在”的 assets。
        if (imageArtifacts.assetsDir) {
            await fs.rm(imageArtifacts.assetsDir, { recursive: true, force: true }).catch(() => undefined);
        }
        throw error;
    } finally {
        await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }

    const warnings: string[] = [];
    const imagePlaceholders = (content.match(/<!--\s*image\s*-->/gi) || []).length;
    const degraded = format === 'pdf' && payload.mode === 'fast';
    if (degraded) {
        warnings.push('fast 仅读取 PDF 文本层，不保证标题、表格结构和多栏阅读顺序；需要高质量结构时请使用 quality。');
    }
    if (String(result.status || '').toLowerCase() === 'partial_success') {
        warnings.push('docling.rs 返回 partial_success，输出可能不完整。');
    }
    if ((result.readingOrderRepairs || 0) > 0) {
        warnings.push(`已按页面几何修正 ${result.readingOrderRepairs} 个双栏区块的阅读顺序。`);
    }
    if (imagePlaceholders > 0) {
        warnings.push(`仍有 ${imagePlaceholders} 个图片区域无法导出为图片文件，正文保留占位符。`);
    }
    return {
        sessionId: payload.sessionId,
        inputPath: payload.inputPath,
        outputPath: payload.outputPath,
        format,
        engine: 'docling.rs',
        engineVersion: ENGINE_VERSION,
        mode: payload.mode,
        status: String(result.status || 'success'),
        degraded,
        warnings,
        inputBytes: stat.size,
        durationMs: Date.now() - startedAt,
        imageCount: imageArtifacts.imageCount,
        imageBytes: imageArtifacts.imageBytes,
        ...(imageArtifacts.assetsDir ? { assetsDir: imageArtifacts.assetsDir } : {}),
        imagePlaceholders,
        ...computeMarkdownStats(content),
    };
}
