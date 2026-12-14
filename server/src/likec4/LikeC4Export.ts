import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';

import {
    invalidateLikeC4Instance,
    likeC4Directory,
    likeC4ExportRelativeDirectory,
    likeC4FilesSignature,
    runLikeC4Exclusive,
    withLikeC4Instance,
    withLikeC4Timeout,
} from '@/likec4/LikeC4Assets.js';
import { PathUtils } from '@/utils/PathUtils.js';
import { createPackagedRequire, interopDefault } from '@/utils/RuntimeRequire.js';

export type LikeC4ExportFormat = 'svg' | 'png';

/** PNG 渲染上限：超出在 agent worker 内会造成大块 Buffer 与长时间压缩，宁可明确报错。 */
const PNG_MAX_PIXELS = 40_000_000;
const PNG_MAX_EDGE = 8000;
const PNG_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_EXPORT_TIMEOUT_MS = 120_000;

export interface LikeC4ExportedFile {
    viewId: string;
    /** 相对于工作区根目录的 POSIX 路径。 */
    path: string;
    bytes: number;
    /** 与既有产物内容一致，本次未重写（避免无意义的 git 变更） */
    skipped?: boolean;
}

export interface LikeC4ExportResult {
    format: LikeC4ExportFormat;
    files: LikeC4ExportedFile[];
    durationMs: number;
    /** 产品目录相对路径，便于工具层直接告知用户 */
    exportDir: string;
}

function safeExportFileName(viewId: string): string {
    const normalized = viewId.normalize('NFKC')
        .replace(/[^\p{L}\p{N}._-]+/gu, '-')
        .replace(/\.{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
        .slice(0, 80);
    if (normalized) return normalized;
    return `view-${createHash('sha256').update(viewId).digest('hex').slice(0, 10)}`;
}

async function writeExportAtomic(absolutePath: string, content: string | Buffer): Promise<void> {
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    const temp = path.join(
        path.dirname(absolutePath),
        `.${path.basename(absolutePath)}.${process.pid}-${randomUUID()}.tmp`,
    );
    try {
        await fs.writeFile(temp, content);
        await fs.rename(temp, absolutePath);
    } finally {
        await fs.rm(temp, { force: true }).catch(() => undefined);
    }
}

async function isUnchanged(absolutePath: string, content: string | Buffer): Promise<boolean> {
    const existing = await fs.readFile(absolutePath).catch(() => null);
    if (!existing) return false;
    const next = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    return existing.equals(next);
}

interface CachedExportViews {
    signature: string;
    views: Array<{ id: string; svg: string }>;
}

const exportViewsCache = new Map<string, CachedExportViews>();
const MAX_EXPORT_CACHE_ENTRIES = 16;
// PNG 栅格化（Sharp/libvips）远比 SVG 输出贵，按 工作区+签名+视图 缓存压缩结果，
// 重复导出/导出 SVG 后再导出 PNG 都无需重新栅格化。
const exportPngCache = new Map<string, Buffer>();
const MAX_EXPORT_PNG_CACHE_ENTRIES = 8;

function exportCacheKey(root: string): string {
    const resolved = path.resolve(root);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function cacheExportViews(key: string, entry: CachedExportViews): void {
    if (exportViewsCache.has(key)) exportViewsCache.delete(key);
    exportViewsCache.set(key, entry);
    if (exportViewsCache.size > MAX_EXPORT_CACHE_ENTRIES) {
        const oldest = exportViewsCache.keys().next().value;
        if (oldest !== undefined) exportViewsCache.delete(oldest);
    }
}

function cacheExportPng(key: string, png: Buffer): void {
    if (exportPngCache.has(key)) exportPngCache.delete(key);
    exportPngCache.set(key, png);
    if (exportPngCache.size > MAX_EXPORT_PNG_CACHE_ENTRIES) {
        const oldest = exportPngCache.keys().next().value;
        if (oldest !== undefined) exportPngCache.delete(oldest);
    }
}

/**
 * 使用 LikeC4 自身的 Graphviz SVG 输出；PNG 由 Sharp 从同一份 SVG 转换。
 *
 * 变更（相对早期实现）：
 * - 产物写到工作区 `likec4-exports/`，不再写进被预览 worker watch 的 `.c4/`（避免文件事件风暴）；
 * - 全流程带超时，且与解析共用同工作区串行队列（避免 dispose 竞态）；
 * - PNG 有单边/像素/体积上限，超出明确报错而不是 OOM；
 * - 内容未变则跳过写入，避免重复导出产生无意义 git 变更。
 */
export async function exportLikeC4Views(
    root: string,
    format: LikeC4ExportFormat,
    viewId?: string,
    options: { timeoutMs?: number } = {},
): Promise<LikeC4ExportResult> {
    if (format !== 'svg' && format !== 'png') throw new Error(`不支持的 LikeC4 导出格式: ${format}`);
    const directory = likeC4Directory(root);
    const dirStat = await fs.stat(directory).catch(() => null);
    if (!dirStat?.isDirectory()) {
        throw new Error('工作区没有 .c4 模型目录；先 create_likec4_model 再导出');
    }
    const startedAt = Date.now();
    const timeoutMs = Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : (Number(process.env.LIKEC4_TIMEOUT_MS) > 0 ? Number(process.env.LIKEC4_TIMEOUT_MS) * 2 : DEFAULT_EXPORT_TIMEOUT_MS);

    return await runLikeC4Exclusive(root, async () => {
        const signature = await likeC4FilesSignature(root);
        const cacheKey = exportCacheKey(root);
        const cached = exportViewsCache.get(cacheKey);
        let outputViews: Array<{ id: string; svg: string }> | undefined;
        if (cached && cached.signature === signature) {
            outputViews = cached.views;
            exportViewsCache.delete(cacheKey);
            exportViewsCache.set(cacheKey, cached);
        }
        if (!outputViews) {
            try {
                const loadedViews = await withLikeC4Instance(root, timeoutMs, async (instance) => {
                    const errors = instance.getErrors();
                    if (errors.length > 0) {
                        const details = errors.slice(0, 5).map((error: any) => {
                            const start = error?.range?.start;
                            const line = typeof error?.line === 'number' ? error.line : (typeof start?.line === 'number' ? start.line + 1 : 0);
                            const column = typeof start?.character === 'number' ? `:${start.character + 1}` : '';
                            return `${error.sourceFsPath || '.c4'}:${line}${column} ${error.message}`;
                        }).join('\n');
                        throw new Error(`LikeC4 模型存在 ${errors.length} 个错误，已停止导出：\n${details}`);
                    }

                    const outputs = await withLikeC4Timeout(
                        Promise.resolve().then(() => instance.viewsService.viewsAsGraphvizOut()),
                        timeoutMs,
                        'LikeC4 视图渲染',
                    );
                    if (outputs.length === 0) throw new Error('LikeC4 工作区没有可导出的视图');
                    return outputs.map((view: any) => ({
                        id: String(view.id),
                        svg: String(view.svg),
                    }));
                });
                outputViews = loadedViews;
                cacheExportViews(cacheKey, { signature, views: loadedViews });
            } catch (error: any) {
                if (String(error?.message || '').includes('超时')) {
                    await invalidateLikeC4Instance(root);
                }
                throw error;
            }
        }
        const viewsForExport = outputViews;
        if (!viewsForExport) throw new Error('LikeC4 工作区没有可导出的视图');

        const selectedId = String(viewId || '').trim();
        const selected = selectedId ? viewsForExport.filter((view) => view.id === selectedId) : viewsForExport;
        if (selected.length === 0) {
            throw new Error(`LikeC4 视图不存在: ${selectedId}；可用视图: ${viewsForExport.map((view) => view.id).join(', ')}`);
        }

        const usedNames = new Map<string, string>();
        for (const view of selected) {
            const fileName = safeExportFileName(view.id);
            const previous = usedNames.get(fileName);
            if (previous) throw new Error(`视图 ${previous} 与 ${view.id} 的导出文件名冲突: ${fileName}`);
            usedNames.set(fileName, view.id);
        }

        const exportDir = likeC4ExportRelativeDirectory(format);
        const files = await Promise.all(selected.map(async (view): Promise<LikeC4ExportedFile> => {
            const relativePath = `${exportDir}/${safeExportFileName(view.id)}.${format}`;
            const absolutePath = PathUtils.resolveWritePath(relativePath, root);
            let content: string | Buffer;
            if (format === 'svg') {
                content = view.svg;
            } else {
                const pngKey = `${cacheKey}\0${signature}\0${view.id}`;
                const cachedPng = exportPngCache.get(pngKey);
                if (cachedPng) {
                    exportPngCache.delete(pngKey);
                    exportPngCache.set(pngKey, cachedPng);
                    content = cachedPng;
                } else {
                    const png = await convertSvgToPng(view.svg, view.id);
                    cacheExportPng(pngKey, png);
                    content = png;
                }
            }
            if (await isUnchanged(absolutePath, content)) {
                return { viewId: view.id, path: relativePath, bytes: Buffer.byteLength(content), skipped: true };
            }
            await writeExportAtomic(absolutePath, content);
            return { viewId: view.id, path: relativePath, bytes: Buffer.byteLength(content) };
        }));
        return { format, files, durationMs: Date.now() - startedAt, exportDir };
    });
}

let sharpModulePromise: Promise<any> | null = null;

function loadSharpModule(): Promise<any> {
    if (!sharpModulePromise) {
        // 生产包里 sharp 位于 app.asar；worker 在 asar 之外，动态 import() 解析不到，改用打包感知的 require。
        sharpModulePromise = (async () => {
            try {
                return interopDefault(createPackagedRequire(import.meta.url)('sharp') as typeof import('sharp'));
            } catch (error) {
                sharpModulePromise = null;
                throw error;
            }
        })();
    }
    return sharpModulePromise;
}

async function convertSvgToPng(svg: string, viewId: string): Promise<Buffer> {
    const sharp = await loadSharpModule();
    // Graphviz 默认按 72 DPI 输出；144 DPI 提供 2 倍清晰度，且无需 Chromium。
    const { data, info } = await sharp(Buffer.from(svg, 'utf8'), {
        density: 144,
        limitInputPixels: PNG_MAX_PIXELS,
    }).png({ compressionLevel: 4 }).toBuffer({ resolveWithObject: true });
    if (info.width > PNG_MAX_EDGE || info.height > PNG_MAX_EDGE || info.width * info.height > PNG_MAX_PIXELS) {
        throw new Error(
            `视图 ${viewId} 渲染尺寸 ${info.width}×${info.height} 超过上限（单边 ${PNG_MAX_EDGE}px / ${PNG_MAX_PIXELS / 1_000_000}MP）：`
            + '请拆分视图（detail 视图只 include 必要元素）或改用 export_likec4_svg 导出矢量图',
        );
    }
    if (data.length > PNG_MAX_BYTES) {
        throw new Error(`视图 ${viewId} 的 PNG 超过 ${Math.round(PNG_MAX_BYTES / 1024 / 1024)}MB 上限；请改用 SVG 或拆分视图`);
    }
    return data;
}

export function formatLikeC4Export(result: LikeC4ExportResult): string {
    const lines = result.files.map((file) =>
        `- ${file.path} (${file.viewId}, ${file.bytes} bytes${file.skipped ? ', 未变跳过' : ''})`);
    const written = result.files.filter((file) => !file.skipped).length;
    return `[likec4] 已导出 ${written}/${result.files.length} 个 ${result.format.toUpperCase()} 文件（重复导出只更新变化项），耗时 ${result.durationMs}ms\n${lines.join('\n')}`;
}