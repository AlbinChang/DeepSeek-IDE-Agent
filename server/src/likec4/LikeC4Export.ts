import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { LikeC4 } from 'likec4';

import { likeC4Directory } from '@/likec4/LikeC4Assets.js';
import { PathUtils } from '@/utils/PathUtils.js';
import { createPackagedRequire, interopDefault } from '@/utils/RuntimeRequire.js';

export type LikeC4ExportFormat = 'svg' | 'png';

export interface LikeC4ExportedFile {
    viewId: string;
    /** 相对于工作区根目录的 POSIX 路径。 */
    path: string;
    bytes: number;
}

export interface LikeC4ExportResult {
    format: LikeC4ExportFormat;
    files: LikeC4ExportedFile[];
    durationMs: number;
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

/**
 * 使用 LikeC4 自身的 Graphviz SVG 输出；PNG 由 Sharp 从同一份 SVG 转换。
 * 不启动 Vite、HTTP 服务或 Chromium，导出产物固定在工作区 .c4/exports 下。
 */
export async function exportLikeC4Views(
    root: string,
    format: LikeC4ExportFormat,
    viewId?: string,
): Promise<LikeC4ExportResult> {
    if (format !== 'svg' && format !== 'png') throw new Error(`不支持的 LikeC4 导出格式: ${format}`);
    const startedAt = Date.now();
    const instance = await LikeC4.fromWorkspace(likeC4Directory(root), { logger: false, watch: false });
    try {
        const errors = instance.getErrors();
        if (errors.length > 0) {
            const details = errors.slice(0, 5).map((error) =>
                `${error.sourceFsPath || '.c4'}:${error.line || 0} ${error.message}`
            ).join('\n');
            throw new Error(`LikeC4 模型存在 ${errors.length} 个错误，已停止导出：\n${details}`);
        }

        const outputs = await instance.viewsService.viewsAsGraphvizOut();
        if (outputs.length === 0) throw new Error('LikeC4 工作区没有可导出的视图');
        const selectedId = String(viewId || '').trim();
        const selected = selectedId ? outputs.filter((view) => view.id === selectedId) : outputs;
        if (selected.length === 0) {
            throw new Error(`LikeC4 视图不存在: ${selectedId}；可用视图: ${outputs.map((view) => view.id).join(', ')}`);
        }

        const usedNames = new Map<string, string>();
        for (const view of selected) {
            const fileName = safeExportFileName(view.id);
            const previous = usedNames.get(fileName);
            if (previous) throw new Error(`视图 ${previous} 与 ${view.id} 的导出文件名冲突: ${fileName}`);
            usedNames.set(fileName, view.id);
        }

        const files: LikeC4ExportedFile[] = [];
        for (const view of selected) {
            const relativePath = `.c4/exports/${format}/${safeExportFileName(view.id)}.${format}`;
            const absolutePath = PathUtils.resolveWritePath(relativePath, root);
            const content = format === 'svg'
                ? view.svg
                : await convertSvgToPng(view.svg);
            await writeExportAtomic(absolutePath, content);
            files.push({ viewId: view.id, path: relativePath, bytes: Buffer.byteLength(content) });
        }
        return { format, files, durationMs: Date.now() - startedAt };
    } finally {
        await instance.dispose();
    }
}

async function convertSvgToPng(svg: string): Promise<Buffer> {
    // 生产包里 sharp 位于 app.asar；worker 在 asar 之外，动态 import() 解析不到，改用打包感知的 require。
    const sharp = interopDefault(createPackagedRequire(import.meta.url)('sharp') as typeof import('sharp'));
    // Graphviz 默认按 72 DPI 输出；144 DPI 提供 2 倍清晰度，且无需 Chromium。
    return sharp(Buffer.from(svg, 'utf8'), { density: 144 }).png().toBuffer();
}

export function formatLikeC4Export(result: LikeC4ExportResult): string {
    const lines = result.files.map((file) => `- ${file.path} (${file.viewId}, ${file.bytes} bytes)`);
    return `[likec4] 已导出 ${result.files.length} 个 ${result.format.toUpperCase()} 文件，耗时 ${result.durationMs}ms\n${lines.join('\n')}`;
}
