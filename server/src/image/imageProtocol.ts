/**
 * Agent ↔ 图像转换 Worker IPC 协议。
 *
 * 传输：子进程 stdio，按行分隔的 JSON（NDJSON），UTF-8。
 * 约束：stdout 只允许协议消息；Worker 日志一律写 stderr。
 * 输入/输出都传文件路径，不在这条协议里搬运大 base64 数据，
 * 转换产物写在工作目录下，由调用方按需读取并组装 data URL。
 */

export const IMAGE_PROTOCOL_VERSION = 1;

/** 单条 IPC 消息上限（路径与元数据规模，远小于图像数据）。 */
export const IMAGE_MAX_MESSAGE_BYTES = 1 * 1024 * 1024;

export type ImageOperation = 'ping' | 'convert' | 'shutdown';

export interface ImageConvertInputFile {
    /** 原始图片绝对路径。 */
    path: string;
    /** 来源标记：用户粘贴 / 路径引用 / 工具发现。 */
    origin?: 'paste' | 'path' | 'tool';
}

export interface ImageConvertRequestPayload {
    inputs: ImageConvertInputFile[];
    /** 转换产物输出目录（已创建或由 worker 创建）。 */
    outputDir: string;
    /** 产物文件名前缀，需对文件系统安全。 */
    idPrefix: string;
}

export interface ImageSessionScope {
    sessionId: string;
    sessionDir: string;
}

export interface ImageRequest extends ImageSessionScope {
    id: number;
    op: ImageOperation;
    payload?: Record<string, unknown>;
    timeoutMs?: number;
}

export interface ImageCancelRequest extends ImageSessionScope {
    type: 'cancel';
    id: number;
}

export type ImageClientMessage = ImageRequest | ImageCancelRequest;

export interface ImageReadyMessage extends ImageSessionScope {
    type: 'ready';
    protocolVersion: number;
    pid: number;
    node: string;
}

export interface ImageLogMessage extends ImageSessionScope {
    type: 'log';
    level: 'info' | 'warn' | 'error';
    message: string;
}

export interface ImageErrorPayload {
    code: string;
    message: string;
    detail?: string;
}

export type ImageResponse =
    | ({ id: number; ok: true; result: unknown } & ImageSessionScope)
    | ({ id: number; ok: false; error: ImageErrorPayload } & ImageSessionScope);

export type ImageWorkerMessage = ImageReadyMessage | ImageLogMessage | ImageResponse;

export const IMAGE_ERROR_CODES = {
    invalidRequest: 'INVALID_REQUEST',
    workerUnavailable: 'WORKER_UNAVAILABLE',
    workerExited: 'WORKER_EXITED',
    workerTimeout: 'WORKER_TIMEOUT',
    unsupportedFormat: 'UNSUPPORTED_FORMAT',
    inputMissing: 'INPUT_MISSING',
    inputTooLarge: 'INPUT_TOO_LARGE',
    sizeLimitExceeded: 'IMAGE_SIZE_LIMIT_EXCEEDED',
    conversionFailed: 'CONVERSION_FAILED',
    cancelled: 'CANCELLED',
} as const;

export type ImageErrorCode = typeof IMAGE_ERROR_CODES[keyof typeof IMAGE_ERROR_CODES];

/** 可安全跨进程传递的图像工具错误。 */
export class ImageToolError extends Error {
    public readonly code: string;
    public readonly detail?: string;

    constructor(code: string, message: string, detail?: string) {
        super(message);
        this.name = 'ImageToolError';
        this.code = code;
        this.detail = detail;
    }

    public toPayload(): ImageErrorPayload {
        return {
            code: this.code,
            message: this.message,
            ...(this.detail ? { detail: this.detail } : {}),
        };
    }
}

function hasSessionScope(message: Record<string, unknown>): boolean {
    return typeof message.sessionId === 'string' && message.sessionId.trim().length > 0
        && typeof message.sessionDir === 'string' && message.sessionDir.trim().length > 0;
}

export function isImageClientMessage(value: unknown): value is ImageClientMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (!hasSessionScope(message)) return false;
    if (message.type === 'cancel') {
        return Number.isInteger(message.id);
    }
    return Number.isInteger(message.id)
        && typeof message.op === 'string'
        && (message.payload === undefined || (typeof message.payload === 'object' && message.payload !== null));
}

export function isImageWorkerMessage(value: unknown): value is ImageWorkerMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (!hasSessionScope(message)) return false;
    if (message.type === 'ready') {
        return message.protocolVersion === IMAGE_PROTOCOL_VERSION
            && typeof message.pid === 'number';
    }
    if (message.type === 'log') {
        return typeof message.message === 'string';
    }
    return Number.isInteger(message.id)
        && typeof message.ok === 'boolean'
        && (message.ok === true || (typeof message.error === 'object' && message.error !== null));
}
