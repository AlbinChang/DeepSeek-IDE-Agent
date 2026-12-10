/**
 * 视觉理解后端编排（Agent worker 内）。
 *
 * - 场景1：把 staged 附件与指令文本中的图片路径合并后转换，生成首条 user 消息的 blocks；
 * - 场景2：为 view_image 工具准备批次，并维护同一任务内的图片去重状态；
 * - 本模块只做调度与校验，实际图像计算始终由 ImageProcessClient 的独立 worker 完成。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { IMAGE_ERROR_CODES, ImageToolError } from '@/image/imageProtocol.js';
import type { VisionImageBlock, VisionImageBatch, VisionImageInput } from '@/image/VisionImageService.js';

export const VISION_IMAGE_BATCH_MARKER = '__dumate_image_batch';
export const DEFAULT_VISION_INSTRUCTION = '请查看并理解随消息提供的图片内容。';
export const MAX_VIEW_IMAGE_PATHS = 10;
const MAX_ATTACHMENT_ID_LENGTH = 128;
const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp)$/i;

export interface VisionAttachmentReference {
    attachmentId: string;
}

export interface StagedVisionAttachment {
    attachmentId: string;
    name: string;
    path: string;
    size: number;
}

export interface VisionTurnState {
    /** 本会话转换产物目录（images/converted）。 */
    outputDir: string;
    /** 已提供给模型的图片：规范化路径 + mtime + size。 */
    providedImageKeys: Set<string>;
    /** 重复调用时用于返回原批次关联。 */
    batchIdByImageKey: Map<string, string>;
}

export interface InitialVisionResult {
    text: string;
    inputs: VisionImageInput[];
    batch: VisionImageBatch | null;
}

export interface ViewImageToolBatchResult {
    [VISION_IMAGE_BATCH_MARKER]: true;
    batchId: string;
    items: Array<{
        displayName: string;
        width: number;
        height: number;
        resizedWidth: number;
        resizedHeight: number;
        sliceCount: number;
        estimatedTokens: number;
    }>;
    summary: string;
    blocks: VisionImageBlock[];
}

export interface ViewImageAlreadyProvidedResult {
    alreadyProvided: true;
    batchId?: string;
    summary: string;
}

export type ViewImageToolResult = ViewImageToolBatchResult | ViewImageAlreadyProvidedResult;

/** 首条 user 消息：说明文本 + 全部 image blocks。 */
export function buildInitialVisionMessageContent(
    text: string,
    batch: VisionImageBatch,
): Array<{ type: 'text'; text: string } | VisionImageBlock> {
    return [{ type: 'text', text: text || DEFAULT_VISION_INSTRUCTION }, ...batch.blocks];
}

/** 默认模式必须完全看不到 view_image；视觉模式保留完整工具集。 */
export function selectVisionToolsMetadata<T extends { function: { name: string } }>(
    tools: T[],
    visionEnabled: boolean,
): T[] {
    return visionEnabled ? tools : tools.filter((tool) => tool.function.name !== 'view_image');
}

export function createVisionTurnState(sessionDir?: string): VisionTurnState {
    const dir = sessionDir || process.env.AGENT_SESSION_DIR;
    if (!dir) {
        throw new Error('视觉理解模式需要在 Agent 会话目录中运行（AGENT_SESSION_DIR 未设置）');
    }
    return {
        outputDir: path.join(dir, 'images', 'converted'),
        providedImageKeys: new Set<string>(),
        batchIdByImageKey: new Map<string, string>(),
    };
}

/**
 * 恢复请求必须沿用崩溃前请求的视觉模式，而不是恢复那一刻的 UI 开关。
 * 原 payload 中是否包含 view_image 是既有 journal 无需迁移的最可靠标记。
 */
export function resolveVisionEnabledForChat(
    visionOptions?: { enabled?: boolean },
    resumeRequest?: { payload?: { tools?: unknown; messages?: unknown } },
): boolean {
    if (!resumeRequest) return visionOptions?.enabled === true;
    const tools = resumeRequest.payload?.tools;
    if (Array.isArray(tools)) {
        return tools.some((tool) => (tool as { function?: { name?: string } })?.function?.name === 'view_image');
    }
    // Older journals may predate the tools field. Infer from concrete request evidence before
    // falling back to the UI snapshot, so a visual request stays visual even if the UI was closed.
    const messages = resumeRequest.payload?.messages;
    if (Array.isArray(messages)) {
        const hasVisionEvidence = messages.some((message: any) => (
            Array.isArray(message?.tool_calls)
            && message.tool_calls.some((call: any) => call?.function?.name === 'view_image')
        ) || (
            Array.isArray(message?.content)
            && message.content.some((block: any) => block?.type === 'image_url')
        ));
        if (hasVisionEvidence) return true;
        return false;
    }
    return visionOptions?.enabled === true;
}

function normalizePathKey(filePath: string): string {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function imageIdentityKey(filePath: string): Promise<string> {
    let canonical = filePath;
    try {
        canonical = await fs.realpath(filePath);
    } catch {
        // 保留原路径，后续 stat 会给出明确错误。
    }
    const stat = await fs.stat(canonical);
    return `${normalizePathKey(canonical)}|${stat.mtimeMs}|${stat.size}`;
}

function isImagePath(filePath: string): boolean {
    return IMAGE_EXTENSION_PATTERN.test(filePath);
}

function assertAttachmentId(value: unknown): string {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id || id.length > MAX_ATTACHMENT_ID_LENGTH || !ATTACHMENT_ID_PATTERN.test(id)) {
        throw new Error('图片附件 ID 非法');
    }
    return id;
}

/** 在会话 images/inbox 中定位 staged 文件；不根据用户输入拼接任意路径。 */
export async function resolveStagedImages(
    references: VisionAttachmentReference[] | undefined,
    sessionDir?: string,
): Promise<StagedVisionAttachment[]> {
    if (!references || references.length === 0) return [];
    const effectiveSessionDir = sessionDir || process.env.AGENT_SESSION_DIR;
    if (!effectiveSessionDir) {
        throw new Error('视觉理解模式需要在 Agent 会话目录中运行（AGENT_SESSION_DIR 未设置）');
    }
    const inboxDir = path.join(effectiveSessionDir, 'images', 'inbox');

    let entries: string[] = [];
    try {
        entries = await fs.readdir(inboxDir);
    } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
    }

    const resolved: StagedVisionAttachment[] = [];
    for (const reference of references) {
        const attachmentId = assertAttachmentId(reference?.attachmentId);
        const prefix = `${attachmentId}-`;
        const fileName = entries.find((entry) => entry.startsWith(prefix));
        if (!fileName) {
            throw new Error(`找不到已暂存的图片附件：${attachmentId}。请重新粘贴图片后再发送。`);
        }
        const filePath = path.join(inboxDir, fileName);
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) throw new Error(`暂存图片不是有效文件：${attachmentId}`);
        resolved.push({
            attachmentId,
            name: fileName.slice(prefix.length) || fileName,
            path: filePath,
            size: stat.size,
        });
    }
    return resolved;
}

function dedupeInputs(inputs: VisionImageInput[]): VisionImageInput[] {
    const seen = new Set<string>();
    const result: VisionImageInput[] = [];
    for (const input of inputs) {
        const key = normalizePathKey(input.path);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(input);
    }
    return result;
}

/** 场景1：转换 staged 图片与 userInstruct 中真实存在的工作区图片路径。 */
export async function prepareInitialVisionImages(options: {
    text: string;
    imageAttachments?: VisionAttachmentReference[];
    workspaceRoot: string;
    sessionId?: string;
    sessionDir?: string;
    signal?: AbortSignal;
    state?: VisionTurnState;
}): Promise<InitialVisionResult> {
    const text = typeof options.text === 'string' ? options.text : '';
    const { extractImagePathsFromText, prepareVisionImages } = await import('@/image/VisionImageService.js');
    const staged = await resolveStagedImages(options.imageAttachments, options.sessionDir);
    const extracted = await extractImagePathsFromText(text, options.workspaceRoot);

    const inputs = dedupeInputs([
        ...staged.map((item) => ({
            path: item.path,
            origin: 'paste' as const,
            displayName: item.name,
        })),
        ...extracted.imagePaths.map((imagePath) => ({
            path: imagePath,
            origin: 'path' as const,
        })),
    ]);

    if (inputs.length === 0) {
        return { text: text || DEFAULT_VISION_INSTRUCTION, inputs, batch: null };
    }

    const state = options.state ?? createVisionTurnState(options.sessionDir);
    const batch = await prepareVisionImages({
        inputs,
        outputDir: state.outputDir,
        idPrefix: `chat-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
        signal: options.signal,
        ...(options.sessionId && options.sessionDir
            ? { sessionScope: { sessionId: options.sessionId, sessionDir: options.sessionDir } }
            : {}),
    });

    for (const input of inputs) {
        try {
            const key = await imageIdentityKey(input.path);
            state.providedImageKeys.add(key);
            state.batchIdByImageKey.set(key, batch.batchId);
        } catch {
            // 转换已经成功；这里仅为去重补充索引，stat 失败不阻断本轮。
        }
    }

    return {
        text: text || DEFAULT_VISION_INSTRUCTION,
        inputs,
        batch,
    };
}

function isInsideDirectory(parent: string, candidate: string): boolean {
    const relative = path.relative(parent, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** 工作区保持原行为；document_to_markdown 等会话资产仅允许读取当前 sessionDir。 */
async function validateAccessibleImage(
    workspaceRoot: string,
    sessionDir: string | undefined,
    requested: string,
): Promise<string> {
    const roots = [...new Set([workspaceRoot, sessionDir]
        .filter((value): value is string => Boolean(value?.trim()))
        .map(value => path.resolve(value)))];
    const absolute = path.isAbsolute(requested);
    let rejectedOutside = false;
    let notAFile = false;

    for (const root of roots) {
        const candidate = absolute ? path.resolve(requested) : path.resolve(root, requested);
        if (!isInsideDirectory(root, candidate)) {
            rejectedOutside = true;
            continue;
        }
        let realRoot: string;
        let realCandidate: string;
        try {
            realRoot = await fs.realpath(root);
            realCandidate = await fs.realpath(candidate);
        } catch {
            continue;
        }
        // 真实路径再次校验，阻止 symlink/junction 逃离允许根目录。
        if (!isInsideDirectory(realRoot, realCandidate)) {
            rejectedOutside = true;
            continue;
        }
        const stat = await fs.stat(realCandidate);
        if (stat.isFile()) return realCandidate;
        notAFile = true;
    }

    if (rejectedOutside) {
        throw new Error(`view_image 只允许读取工作区或当前会话目录内的图片：${requested}`);
    }
    if (notAFile) throw new Error(`不是有效图片文件：${requested}`);
    throw new Error(`图片文件不存在或不可读：${requested}`);
}

function normalizeRequestedPaths(args: any): string[] {
    const raw = Array.isArray(args?.paths)
        ? args.paths
        : typeof args?.path === 'string'
            ? [args.path]
            : [];
    const uniquePaths = new Set<string>();
    for (const entry of raw) {
        if (typeof entry !== 'string') continue;
        const value = entry.trim();
        if (value) uniquePaths.add(value);
    }
    const paths = [...uniquePaths];
    if (paths.length === 0) {
        throw new Error('view_image 需要 paths（或 path）参数，且至少包含一个图片路径');
    }
    if (paths.length > MAX_VIEW_IMAGE_PATHS) {
        throw new Error(`view_image 单次最多处理 ${MAX_VIEW_IMAGE_PATHS} 张图片`);
    }
    return paths;
}

/** docling 导出的当前会话图片也走同一 realpath/文件类型校验。 */
async function validateWorkspaceImage(
    workspaceRoot: string,
    requested: string,
    sessionDir?: string,
): Promise<string> {
    if (!isImagePath(requested)) {
        throw new Error(`view_image 只支持 png/jpg/jpeg/gif/webp 图片：${requested}`);
    }
    return validateAccessibleImage(workspaceRoot, sessionDir, requested);
}

function compactBatchItems(batch: VisionImageBatch): ViewImageToolBatchResult['items'] {
    return batch.items.map((item) => ({
        displayName: item.displayName,
        width: item.width,
        height: item.height,
        resizedWidth: item.resizedWidth,
        resizedHeight: item.resizedHeight,
        sliceCount: item.sliceCount,
        estimatedTokens: item.estimatedTokens,
    }));
}

/** 场景2：view_image 执行体。返回 blocks 仅供引擎拦截，不会进入 tool 消息。 */
export async function prepareToolVisionImages(options: {
    args: any;
    workspaceRoot: string;
    state: VisionTurnState;
    sessionId?: string;
    sessionDir?: string;
    signal?: AbortSignal;
}): Promise<ViewImageToolResult> {
    const { buildVisionBatchId, prepareVisionImages } = await import('@/image/VisionImageService.js');
    const requested = normalizeRequestedPaths(options.args);
    const validated: string[] = [];
    for (const entry of requested) {
        validated.push(await validateWorkspaceImage(options.workspaceRoot, entry, options.sessionDir));
    }

    const inputs: VisionImageInput[] = [];
    for (const filePath of dedupeInputs(validated.map((item) => ({ path: item, origin: 'tool' as const })))) {
        const key = await imageIdentityKey(filePath.path);
        if (options.state.providedImageKeys.has(key)) continue;
        inputs.push(filePath);
    }

    if (inputs.length === 0) {
        const firstKey = await imageIdentityKey(validated[0]);
        const batchId = options.state.batchIdByImageKey.get(firstKey);
        return {
            alreadyProvided: true,
            ...(batchId ? { batchId } : {}),
            summary: batchId
                ? `已提供过该图片，关联批次 ${batchId}；未重复插入图片消息。`
                : '已提供过该图片，未重复插入图片消息。',
        };
    }

    const batch = await prepareVisionImages({
        inputs,
        outputDir: options.state.outputDir,
        idPrefix: `tool-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
        signal: options.signal,
        ...(options.sessionId && options.sessionDir
            ? { sessionScope: { sessionId: options.sessionId, sessionDir: options.sessionDir } }
            : {}),
    });
    for (const input of inputs) {
        const key = await imageIdentityKey(input.path);
        options.state.providedImageKeys.add(key);
        options.state.batchIdByImageKey.set(key, batch.batchId);
    }

    return {
        [VISION_IMAGE_BATCH_MARKER]: true,
        batchId: batch.batchId,
        items: compactBatchItems(batch),
        summary: batch.summary,
        blocks: batch.blocks,
    };
}

/** 把转换/工具错误转成用户可读文案；视觉失败必须停止本轮而不是静默降级。 */
export function formatVisionErrorMessage(error: unknown): string {
    if (error instanceof ImageToolError) {
        if (error.code === IMAGE_ERROR_CODES.sizeLimitExceeded) {
            return `图片处理失败：${error.message} 已停止任务，请减少图片数量或压缩图片后重试。`;
        }
        if (error.code === IMAGE_ERROR_CODES.cancelled) return '图片处理已取消。';
        return `图片处理失败：${error.message}`;
    }
    return error instanceof Error ? error.message : String(error);
}
