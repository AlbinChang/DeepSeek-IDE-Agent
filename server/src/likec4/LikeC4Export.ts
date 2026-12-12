import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { LikeC4 } from 'likec4';

import {
    likeC4Directory,
    likeC4ExportRelativeDirectory,
    runLikeC4Exclusive,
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

function sha256(content: string | Buffer): string {
    return createHash('sha256').update(content).digest('hex');
}

async function isUnchanged(absolutePath: string, content: string | Buffer): Promise<boolean> {
    const existing = await fs.readFile(absolutePath).catch(() => null);
    if (!existing) return false;
    return sha256(existing) === sha256(content);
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
        const instance = await withLikeC4Timeout(
            LikeC4.fromWorkspace(directory, { logger: false, watch: false }),
            timeoutMs,
            'LikeC4 导出解析',
        );
        try {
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
                instance.viewsService.viewsAsGraphvizOut(),
                timeoutMs,
                'LikeC4 视图渲染',
            );
            if (outputs.length === 0) throw new Error('LikeC4 工作区没有可导出的视图');
            const selectedId = String(viewId || '').trim();
            const selected = selectedId ? outputs.filter((view: any) => view.id === selectedId) : outputs;
            if (selected.length === 0) {
                throw new Error(`LikeC4 视图不存在: ${selectedId}；可用视图: ${outputs.map((view: any) => view.id).join(', ')}`);
            }

            const usedNames = new Map<string, string>();
            for (const view of selected as any[]) {
                const fileName = safeExportFileName(view.id);
                const previous = usedNames.get(fileName);
                if (previous) throw new Error(`视图 ${previous} 与 ${view.id} 的导出文件名冲突: ${fileName}`);
                usedNames.set(fileName, view.id);
            }

            const exportDir = likeC4ExportRelativeDirectory(format);
            const files: LikeC4ExportedFile[] = [];
            for (const view of selected as any[]) {
                const relativePath = `${exportDir}/${safeExportFileName(view.id)}.${format}`;
                const absolutePath = PathUtils.resolveWritePath(relativePath, root);
                const content = format === 'svg'
                    ? String(view.svg)
                    : await convertSvgToPng(String(view.svg), String(view.id));
                if (await isUnchanged(absolutePath, content)) {
                    files.push({ viewId: view.id, path: relativePath, bytes: Buffer.byteLength(content), skipped: true });
                    continue;
                }
                await writeExportAtomic(absolutePath, content);
                files.push({ viewId: view.id, path: relativePath, bytes: Buffer.byteLength(content) });
            }
            return { format, files, durationMs: Date.now() - startedAt, exportDir };
        } finally {
            await instance.dispose().catch(() => undefined);
        }
    });
}

async function convertSvgToPng(svg: string, viewId: string): Promise<Buffer> {
    // 生产包里 sharp 位于 app.asar；worker 在 asar 之外，动态 import() 解析不到，改用打包感知的 require。
    const sharp = interopDefault(createPackagedRequire(import.meta.url)('sharp') as typeof import('sharp'));
    // Graphviz 默认按 72 DPI 输出；144 DPI 提供 2 倍清晰度，且无需 Chromium。
    const { data, info } = await sharp(Buffer.from(svg, 'utf8'), {
        density: 144,
        limitInputPixels: PNG_MAX_PIXELS,
    }).png().toBuffer({ resolveWithObject: true });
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