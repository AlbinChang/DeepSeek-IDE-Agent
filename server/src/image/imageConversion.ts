/**
 * 图像转换纯核心（只在转换 worker 进程内执行）。
 *
 * 规则（按用户需求与 DeepSeek 指南）：
 * - 宽统一缩放到 1024 像素（保宽高比，小图放大、大图缩小）；
 * - 缩放后高度若超过 1024 像素，竖向切成 ceil(h/1024) 片，片内后缀序号 1..N；
 * - 输出统一 WebP（quality 85），GIF 取首帧；
 * - 格式按内容嗅探（magic bytes），不信任扩展名；
 * - 单张输入超 32MiB、或转换后 base64 总字节超 48MiB 直接熔断。
 *
 * 本模块不依赖 Electron，可在 vitest 中直接测试。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import sharp from 'sharp';
import { IMAGE_ERROR_CODES, ImageToolError } from './imageProtocol.js';

export const IMAGE_TARGET_WIDTH = 1024;
export const IMAGE_SLICE_HEIGHT = 1024;
export const IMAGE_TOTAL_BASE64_LIMIT_BYTES = 48 * 1024 * 1024;
export const IMAGE_SINGLE_INPUT_LIMIT_BYTES = 32 * 1024 * 1024;
/** 每张（片）图片按 1024 token 计入上下文预算，可用 2048 字节估算。 */
export const IMAGE_TOKENS_PER_SLICE = 1024;
export const IMAGE_TOKEN_ESTIMATE_BYTES_PER_SLICE = 2048;
export const IMAGE_OUTPUT_MIME = 'image/webp';

export interface ImageSliceResult {
    /** 分片序号，从 1 开始。 */
    index: number;
    /** 产物文件绝对路径。 */
    filePath: string;
    /** base64 编码后的字节数（ASCII 字符数）。 */
    base64Bytes: number;
    width: number;
    height: number;
}

export interface ConvertedImage {
    sourcePath: string;
    width: number;
    height: number;
    resizedWidth: number;
    resizedHeight: number;
    slices: ImageSliceResult[];
    totalBase64Bytes: number;
    estimatedTokens: number;
}

export interface ConvertBatchResult {
    images: ConvertedImage[];
    totalBase64Bytes: number;
    totalEstimatedTokens: number;
    totalSlices: number;
}

export interface ConvertBatchOptions {
    inputs: { path: string }[];
    outputDir: string;
    idPrefix: string;
    /** 测试可注入的取消信号。 */
    signal?: AbortSignal;
    /** 测试用小阈值验证熔断；生产始终使用 48MiB 默认值。 */
    totalBase64LimitBytes?: number;
}

const SNIFFERS: { mime: string; test: (buf: Buffer) => boolean }[] = [
    { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
    {
        mime: 'image/png',
        test: (b) => b.length > 8
            && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
            && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
    },
    {
        mime: 'image/gif',
        test: (b) => b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46
            && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61,
    },
    {
        mime: 'image/webp',
        test: (b) => b.length > 12
            && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
            && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
    },
];

export function sniffImageMime(header: Buffer): string | null {
    for (const sniffer of SNIFFERS) {
        if (sniffer.test(header)) return sniffer.mime;
    }
    return null;
}

function assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new ImageToolError(IMAGE_ERROR_CODES.cancelled, '图像转换已取消');
    }
}

function sanitizeFileToken(value: string): string {
    const base = path.basename(value).replace(/[^a-zA-Z0-9._-]+/g, '_');
    return base.length > 60 ? base.slice(-60) : base;
}

async function convertOne(
    input: { path: string },
    outputDir: string,
    idPrefix: string,
    fileIndex: number,
    signal?: AbortSignal,
): Promise<ConvertedImage> {
    assertNotAborted(signal);
    let stat;
    try {
        stat = await fs.stat(input.path);
    } catch {
        throw new ImageToolError(
            IMAGE_ERROR_CODES.inputMissing,
            `图片文件不存在或不可读：${input.path}`,
        );
    }
    if (!stat.isFile()) {
        throw new ImageToolError(IMAGE_ERROR_CODES.inputMissing, `不是有效的图片文件：${input.path}`);
    }
    if (stat.size > IMAGE_SINGLE_INPUT_LIMIT_BYTES) {
        throw new ImageToolError(
            IMAGE_ERROR_CODES.inputTooLarge,
            `单张图片超过 32MiB 限制：${path.basename(input.path)}（${(stat.size / 1024 / 1024).toFixed(1)}MiB）`,
        );
    }

    const buffer = await fs.readFile(input.path);
    const mime = sniffImageMime(buffer.subarray(0, 16));
    if (!mime) {
        throw new ImageToolError(
            IMAGE_ERROR_CODES.unsupportedFormat,
            `不支持的图片格式（仅支持 JPEG/PNG/GIF/WebP，按文件内容判断）：${path.basename(input.path)}`,
        );
    }
    assertNotAborted(signal);

    let metadata;
    try {
        metadata = await sharp(buffer, { animated: false }).metadata();
    } catch (error) {
        throw new ImageToolError(
            IMAGE_ERROR_CODES.conversionFailed,
            `图片解码失败：${path.basename(input.path)}（${(error as Error)?.message || error}）`,
        );
    }
    const width = metadata.width || 0;
    const height = metadata.height || 0;
    if (!width || !height) {
        throw new ImageToolError(IMAGE_ERROR_CODES.conversionFailed, `无法读取图片尺寸：${path.basename(input.path)}`);
    }

    // 宽统一到 1024，保宽高比；小图放大、大图缩小。
    const resizedWidth = IMAGE_TARGET_WIDTH;
    const resizedHeight = Math.max(1, Math.round((height / width) * IMAGE_TARGET_WIDTH));
    const resized = await sharp(buffer, { animated: false })
        .resize({ width: resizedWidth, height: resizedHeight, fit: 'fill' })
        .toBuffer();
    assertNotAborted(signal);

    // 高度超过 1024 → 竖向分片 1..N。
    const sliceCount = Math.max(1, Math.ceil(resizedHeight / IMAGE_SLICE_HEIGHT));
    const fileToken = sanitizeFileToken(input.path);
    const slices: ImageSliceResult[] = [];
    let totalBase64Bytes = 0;
    for (let index = 1; index <= sliceCount; index += 1) {
        assertNotAborted(signal);
        const top = (index - 1) * IMAGE_SLICE_HEIGHT;
        const sliceHeight = Math.min(IMAGE_SLICE_HEIGHT, resizedHeight - top);
        const outName = `${idPrefix}-${fileIndex}-${fileToken}-part${index}.webp`;
        const outPath = path.join(outputDir, outName);
        const encoded = await sharp(resized)
            .extract({ left: 0, top, width: resizedWidth, height: sliceHeight })
            .webp({ quality: 85 })
            .toBuffer();
        await fs.writeFile(outPath, encoded);
        const base64Bytes = Math.ceil(encoded.length / 3) * 4;
        totalBase64Bytes += base64Bytes;
        slices.push({
            index,
            filePath: outPath,
            base64Bytes,
            width: resizedWidth,
            height: sliceHeight,
        });
    }

    return {
        sourcePath: input.path,
        width,
        height,
        resizedWidth,
        resizedHeight,
        slices,
        totalBase64Bytes,
        estimatedTokens: slices.length * IMAGE_TOKENS_PER_SLICE,
    };
}

/** 顺序转换一批图片；任何一张失败或总量超限即整体熔断。 */
export async function convertImageBatch(options: ConvertBatchOptions): Promise<ConvertBatchResult> {
    const { inputs, outputDir, idPrefix, signal } = options;
    const totalBase64LimitBytes = options.totalBase64LimitBytes ?? IMAGE_TOTAL_BASE64_LIMIT_BYTES;
    if (!Array.isArray(inputs) || inputs.length === 0) {
        throw new ImageToolError(IMAGE_ERROR_CODES.invalidRequest, '转换输入为空');
    }
    await fs.mkdir(outputDir, { recursive: true });

    const images: ConvertedImage[] = [];
    let totalBase64Bytes = 0;
    let totalSlices = 0;
    for (let index = 0; index < inputs.length; index += 1) {
        assertNotAborted(signal);
        const converted = await convertOne(inputs[index], outputDir, idPrefix, index + 1, signal);
        totalBase64Bytes += converted.totalBase64Bytes;
        totalSlices += converted.slices.length;
        images.push(converted);
        if (totalBase64Bytes > totalBase64LimitBytes) {
            throw new ImageToolError(
                IMAGE_ERROR_CODES.sizeLimitExceeded,
                `图片转换后总大小超过 48MB 限制（当前约 ${(totalBase64Bytes / 1024 / 1024).toFixed(1)}MB），已停止任务。请减少图片数量或降低图片体积后重试。`,
            );
        }
    }

    return {
        images,
        totalBase64Bytes,
        totalEstimatedTokens: totalSlices * IMAGE_TOKENS_PER_SLICE,
        totalSlices,
    };
}
