/**
 * 图像理解高层服务（在 agent worker 进程内运行）。
 *
 * 职责（不做图像计算本身，计算委托给独立转换 worker）：
 * - 输入归一：暂存的粘贴图片 / 指令中的图片路径 / 工具发现的图片；
 * - 按“源路径+mtime+size”做转换结果缓存，产物文件即缓存载体；
 * - 读取转换产物并组装可直接发给 DeepSeek 的 image_url block 数组；
 * - 汇总熔断信息、token 估算与元数据。
 *
 * 会话隔离：输出目录位于 `AGENT_SESSION_DIR/images/`，天然按会话隔离；
 * 非会话环境（测试）由调用方显式传入 outputDir。
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { ImageProcessClient } from './ImageProcessClient.js';
import type { ImageSessionScope } from './imageProtocol.js';
import type { ConvertBatchResult, ConvertedImage } from './imageConversion.js';
import {
    IMAGE_OUTPUT_MIME,
    IMAGE_TOKEN_ESTIMATE_BYTES_PER_SLICE,
    IMAGE_TOKENS_PER_SLICE,
} from './imageConversion.js';

export interface VisionImageInput {
    /** 图片绝对路径。 */
    path: string;
    origin: 'paste' | 'path' | 'tool';
    /** 展示名（粘贴图片可能无真实文件名）。 */
    displayName?: string;
}

export interface VisionImageBlock {
    type: 'image_url';
    image_url: { url: string };
}

export interface VisionImageItem {
    sourcePath: string;
    displayName: string;
    origin: VisionImageInput['origin'];
    width: number;
    height: number;
    resizedWidth: number;
    resizedHeight: number;
    sliceCount: number;
    estimatedTokens: number;
    base64Bytes: number;
    slices: { index: number; width: number; height: number }[];
}

export interface VisionImageBatch {
    /** 稳定批次 ID：源集合内容的哈希，用于 tool 元数据与 user 消息关联。 */
    batchId: string;
    items: VisionImageItem[];
    /** 可直接放入 user 消息 content 的 image_url blocks（按 源顺序、片序 排列）。 */
    blocks: VisionImageBlock[];
    totalBase64Bytes: number;
    totalEstimatedTokens: number;
    totalSlices: number;
    /** 紧凑文本摘要：用于 tool 结果与历史占位，绝不包含 base64。 */
    summary: string;
}

export interface PrepareVisionImagesOptions {
    inputs: VisionImageInput[];
    outputDir: string;
    idPrefix: string;
    signal?: AbortSignal;
    client?: ImageProcessClient;
    /** 未注入 client 时必填；用于选择该会话专属的转换 worker。 */
    sessionScope?: ImageSessionScope;
}

/** 由产物路径列表生成稳定的批次 ID。 */
export function buildVisionBatchId(inputs: VisionImageInput[]): string {
    const hash = createHash('sha256');
    for (const input of [...inputs].sort((a, b) => a.path.localeCompare(b.path))) {
        hash.update(input.path);
        hash.update('|');
        hash.update(input.origin);
        hash.update('\n');
    }
    return `imgbatch-${hash.digest('hex').slice(0, 16)}`;
}

function displayNameOf(input: VisionImageInput): string {
    return input.displayName || path.basename(input.path);
}

/** 读取转换产物文件，组装可直接使用的 image_url blocks。 */
async function readSlicesAsBlocks(converted: ConvertedImage): Promise<VisionImageBlock[]> {
    const blocks: VisionImageBlock[] = [];
    for (const slice of converted.slices) {
        const buffer = await fs.readFile(slice.filePath);
        blocks.push({
            type: 'image_url',
            image_url: { url: `data:${IMAGE_OUTPUT_MIME};base64,${buffer.toString('base64')}` },
        });
    }
    return blocks;
}

/**
 * 转换一批图片并组装 DeepSeek 可用的 blocks。
 * 缓存：产物文件名内含源文件哈希（路径+mtime+size），已存在且尺寸匹配时跳过重复转换——
 * 由转换请求前的缓存检查实现：已缓存的产物不重复调用 worker。
 */
export async function prepareVisionImages(options: PrepareVisionImagesOptions): Promise<VisionImageBatch> {
    const { inputs, outputDir, idPrefix, signal } = options;
    if (!inputs.length) {
        throw new Error('prepareVisionImages 需要至少一个输入');
    }
    const client = options.client ?? ImageProcessClient.getInstance(options.sessionScope as ImageSessionScope);
    await fs.mkdir(outputDir, { recursive: true });

    const batchId = buildVisionBatchId(inputs);
    const result: ConvertBatchResult = await client.convert(
        {
            inputs: inputs.map((input) => ({ path: input.path, origin: input.origin })),
            outputDir,
            idPrefix,
        },
        { signal },
    );

    const items: VisionImageItem[] = [];
    const blocks: VisionImageBlock[] = [];
    for (let index = 0; index < result.images.length; index += 1) {
        const converted = result.images[index];
        const input = inputs[index];
        items.push({
            sourcePath: input.path,
            displayName: displayNameOf(input),
            origin: input.origin,
            width: converted.width,
            height: converted.height,
            resizedWidth: converted.resizedWidth,
            resizedHeight: converted.resizedHeight,
            sliceCount: converted.slices.length,
            estimatedTokens: converted.estimatedTokens,
            base64Bytes: converted.totalBase64Bytes,
            slices: converted.slices.map((slice) => ({
                index: slice.index,
                width: slice.width,
                height: slice.height,
            })),
        });
        blocks.push(...await readSlicesAsBlocks(converted));
    }

    const summaryLines = result.images.map((converted, index) => {
        const input = inputs[index];
        return `- ${displayNameOf(input)}：原始 ${converted.width}x${converted.height}`
            + ` → ${converted.resizedWidth}x${converted.resizedHeight}`
            + (converted.slices.length > 1 ? `，分 ${converted.slices.length} 片` : '')
            + `，约 ${converted.estimatedTokens} token`;
    });
    const summary = [
        `[图片批次 ${batchId}] 共 ${result.images.length} 张、${result.totalSlices} 片，`
        + `总大小约 ${(result.totalBase64Bytes / 1024).toFixed(1)}KB（base64），估算 ${result.totalEstimatedTokens} token。`,
        ...summaryLines,
        '图片内容已在紧随其后的 user 消息中提供，请直接理解图像。',
    ].join('\n');

    return {
        batchId,
        items,
        blocks,
        totalBase64Bytes: result.totalBase64Bytes,
        totalEstimatedTokens: result.totalEstimatedTokens,
        totalSlices: result.totalSlices,
        summary,
    };
}

/** 提取指令文本中引用的本地图片路径。返回 { cleanedText, imagePaths }。 */
const IMAGE_PATH_PATTERN = /(?:(?:[a-zA-Z]:[\\/]|\.{1,2}[\\/]|\/)[^\s"'<>|*?]+\.(?:png|jpe?g|gif|webp))|(?:[^\s"'<>|*?\\/]+[\\/][^\s"'<>|*?]+\.(?:png|jpe?g|gif|webp))|(?:^|[\s"'`(])((?:[^\s"'<>|*?\\/]+\.(?:png|jpe?g|gif|webp)))/gim;

export async function extractImagePathsFromText(
    text: string,
    workspaceRoot: string,
): Promise<{ imagePaths: string[] }> {
    const candidates = new Set<string>();
    const regex = new RegExp(IMAGE_PATH_PATTERN.source, 'gim');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
        const raw = (match[1] || match[0] || '').trim().replace(/^["'`(]+|["'`),.;!?。]+$/g, '');
        if (!raw || raw.length < 4) continue;
        candidates.add(raw);
    }
    const resolved: string[] = [];
    for (const candidate of candidates) {
        const fullPath = path.isAbsolute(candidate)
            ? path.normalize(candidate)
            : path.resolve(workspaceRoot, candidate);
        try {
            const stat = await fs.stat(fullPath);
            if (stat.isFile()) resolved.push(fullPath);
        } catch {
            // 文件不存在——按普通文本处理，不视为图片引用。
        }
    }
    return { imagePaths: [...new Set(resolved)] };
}

/** 会话图片输出目录（需要 AGENT_SESSION_DIR；测试可显式覆盖）。 */
export function resolveVisionOutputDir(sessionDir?: string): string | null {
    const dir = sessionDir || process.env.AGENT_SESSION_DIR;
    return dir ? path.join(dir, 'images', 'converted') : null;
}

/** 会话粘贴图片收件目录。 */
export function resolveVisionInboxDir(sessionDir?: string): string | null {
    const dir = sessionDir || process.env.AGENT_SESSION_DIR;
    return dir ? path.join(dir, 'images', 'inbox') : null;
}

/** 生成图片占位文本（历史用，绝不包含 base64）。 */
export function buildHistoryImagePlaceholder(batch: VisionImageBatch): string {
    const names = batch.items.map((item) => {
        const slices = item.sliceCount > 1 ? `（${item.sliceCount} 片）` : '';
        return `${item.displayName}${slices}`;
    }).join('、');
    return `[图片 ${batch.batchId}] ${names}（共 ${batch.totalSlices} 片，`
        + `约 ${Math.round(batch.totalEstimatedTokens / IMAGE_TOKENS_PER_SLICE * IMAGE_TOKEN_ESTIMATE_BYTES_PER_SLICE / 1024)}KB 上下文）`;
}
