/** docling referenced 图片资产的安全落盘；图片字节不经过 Agent/主进程 IPC。 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { DOCUMENT_ERROR_CODES, DocumentToolError } from './documentProtocol.js';

export interface DocumentImageInput {
    path: string;
    data: Uint8Array;
}

export interface DocumentImageWriteResult {
    imageCount: number;
    imageBytes: number;
    assetsDir?: string;
}

export const DOCUMENT_IMAGE_LIMITS = {
    maxCount: 256,
    maxBytesPerImage: 32 * 1024 * 1024,
    maxTotalBytes: 128 * 1024 * 1024,
} as const;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

function imageExportError(message: string, detail?: unknown): DocumentToolError {
    return new DocumentToolError(
        DOCUMENT_ERROR_CODES.imageExportFailed,
        message,
        detail instanceof Error ? detail.message : detail === undefined ? undefined : String(detail),
    );
}

function isInside(parent: string, candidate: string): boolean {
    const relative = path.relative(parent, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** 每份 Markdown 使用独立 assets 目录，正文引用天然相对且不会跨转换覆盖。 */
export function documentArtifactsDirName(outputPath: string): string {
    return `${path.basename(outputPath, path.extname(outputPath))}-assets`;
}

interface ValidatedImage {
    path: string;
    segments: string[];
    data: Uint8Array;
}

function validateImages(images: DocumentImageInput[], assetsName: string): ValidatedImage[] {
    if (images.length > DOCUMENT_IMAGE_LIMITS.maxCount) {
        throw imageExportError(`图片数量超过 ${DOCUMENT_IMAGE_LIMITS.maxCount} 张上限。`);
    }
    const seen = new Set<string>();
    let totalBytes = 0;
    return images.map((image, index) => {
        const raw = String(image?.path || '');
        if (!raw || raw.includes('\\') || raw.includes('\0') || path.isAbsolute(raw) || raw.startsWith('/')) {
            throw imageExportError(`第 ${index + 1} 张图片的资产路径非法：${raw || '(empty)'}`);
        }
        const segments = raw.split('/');
        if (segments[0] !== assetsName || segments.length < 2
            || segments.some(segment => !segment || segment === '.' || segment === '..')) {
            throw imageExportError(`图片资产必须位于 ${assetsName}/ 内：${raw}`);
        }
        const extension = path.extname(segments[segments.length - 1]).toLowerCase();
        if (!IMAGE_EXTENSIONS.has(extension)) {
            throw imageExportError(`不支持的图片资产格式：${raw}`);
        }
        const collisionKey = segments.join('/').toLowerCase();
        if (seen.has(collisionKey)) throw imageExportError(`图片资产路径重复：${raw}`);
        seen.add(collisionKey);
        if (!(image.data instanceof Uint8Array) || image.data.byteLength === 0) {
            throw imageExportError(`图片资产为空或字节格式非法：${raw}`);
        }
        if (image.data.byteLength > DOCUMENT_IMAGE_LIMITS.maxBytesPerImage) {
            throw imageExportError(`单张图片超过 ${DOCUMENT_IMAGE_LIMITS.maxBytesPerImage / 1024 / 1024} MiB：${raw}`);
        }
        totalBytes += image.data.byteLength;
        if (totalBytes > DOCUMENT_IMAGE_LIMITS.maxTotalBytes) {
            throw imageExportError(`图片总大小超过 ${DOCUMENT_IMAGE_LIMITS.maxTotalBytes / 1024 / 1024} MiB。`);
        }
        return { path: raw, segments, data: image.data };
    });
}

/** 全部校验通过后写临时目录，再原子 rename；失败不会留下半份正式 assets。 */
export async function writeDocumentImageArtifacts(
    outputPath: string,
    images: DocumentImageInput[],
): Promise<DocumentImageWriteResult> {
    if (images.length === 0) return { imageCount: 0, imageBytes: 0 };
    const outputDir = path.dirname(outputPath);
    const assetsName = documentArtifactsDirName(outputPath);
    const assetsDir = path.join(outputDir, assetsName);
    const validated = validateImages(images, assetsName);
    for (const image of validated) {
        const relativeToMd = path.resolve(outputDir, ...image.segments);
        if (!isInside(assetsDir, relativeToMd)) {
            throw imageExportError(`图片资产越出会话目录：${image.path}`);
        }
    }

    const temporaryDir = `${assetsDir}.tmp-${process.pid}-${randomUUID()}`;
    try {
        await fs.mkdir(temporaryDir, { recursive: true });
        for (const image of validated) {
            const target = path.join(temporaryDir, ...image.segments.slice(1));
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, image.data, { flag: 'wx' });
        }
        await fs.rename(temporaryDir, assetsDir);
    } catch (error) {
        await fs.rm(temporaryDir, { recursive: true, force: true }).catch(() => undefined);
        if (error instanceof DocumentToolError) throw error;
        throw imageExportError('图片资产写入失败。', error);
    }

    return {
        imageCount: validated.length,
        imageBytes: validated.reduce((total, image) => total + image.data.byteLength, 0),
        assetsDir,
    };
}
