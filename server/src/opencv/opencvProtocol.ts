/**
 * Agent ↔ OpenCV 计算 Worker 的 IPC 协议（NDJSON over stdio）。
 *
 * 设计约束与 imageProtocol 保持一致：
 * - stdout 只允许协议消息，日志一律写 stderr；
 * - 传递文件绝对路径与参数，不在这条协议里搬运 base64 大对象；
 * - 请求带 session scope，杜绝跨会话共享 worker。
 *
 * 与 image worker 的差异：本 worker 承担 CPU 密集的人脸检测/换脸，
 * 因此增加了 `probe`（能力自检）与逐帧进度回报 `progress`。
 */

export const OPENCV_PROTOCOL_VERSION = 1;

/** 单条 IPC 消息上限：只含路径与参数，1 MiB 足够。 */
export const OPENCV_MAX_MESSAGE_BYTES = 1 * 1024 * 1024;

export type OpenCvOperation =
    | 'ping'
    | 'probe'
    | 'swap_image'
    | 'swap_batch'
    | 'swap_video'
    | 'shutdown';

export interface OpenCvSessionScope {
    sessionId: string;
    sessionDir: string;
}

export interface FaceBoxPayload {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** 单次换脸的几何参数。 */
export interface FaceSwapParamsPayload {
    faceBox: FaceBoxPayload;
    featherPx?: number;
    scale?: number;
    offsetX?: number;
    offsetY?: number;
}

export interface SwapImagePayload {
    /** 源图片绝对路径 */
    sourcePath: string;
    /** 目标脸图片绝对路径 */
    facePath: string;
    params: FaceSwapParamsPayload;
    /** 产物输出目录 */
    outputDir: string;
    /** 产物文件名（不含扩展名），需文件系统安全 */
    outputName: string;
    /** 输出格式，默认 png */
    format?: 'png' | 'jpeg';
}

export interface SwapBatchItemPayload extends SwapImagePayload {}

export interface SwapBatchPayload {
    items: SwapBatchItemPayload[];
}

export interface SwapVideoPayload {
    /** 输入视频绝对路径 */
    videoPath: string;
    /** 目标脸图片绝对路径 */
    facePath: string;
    params: FaceSwapParamsPayload;
    outputDir: string;
    outputName: string;
    /** 抽帧/编码质量（1-31，越小越清晰），默认 4 */
    crf?: number;
    /** 只处理前 N 帧（用于快速验证），0/缺省表示全片 */
    maxFrames?: number;
    /** ffmpeg 可执行文件路径，缺省从 PATH / resources 探测 */
    ffmpegPath?: string;
}

export interface OpenCvRequest extends OpenCvSessionScope {
    id: number;
    op: OpenCvOperation;
    payload?: Record<string, unknown>;
    timeoutMs?: number;
}

export interface OpenCvCancelRequest extends OpenCvSessionScope {
    type: 'cancel';
    id: number;
}

export type OpenCvClientMessage = OpenCvRequest | OpenCvCancelRequest;

export interface OpenCvReadyMessage extends OpenCvSessionScope {
    type: 'ready';
    protocolVersion: number;
    pid: number;
    node: string;
}

export interface OpenCvLogMessage extends OpenCvSessionScope {
    type: 'log';
    level: 'info' | 'warn' | 'error';
    message: string;
}

/** 长耗时任务（视频）的阶段回报，不占用响应通道。 */
export interface OpenCvProgressMessage extends OpenCvSessionScope {
    type: 'progress';
    id: number;
    stage: string;
    current: number;
    total: number;
    /** 0-1，total 为 0 时缺省 */
    ratio?: number;
}

export interface OpenCvErrorPayload {
    code: string;
    message: string;
    detail?: string;
}

export type OpenCvResponse =
    | ({ id: number; ok: true; result: unknown } & OpenCvSessionScope)
    | ({ id: number; ok: false; error: OpenCvErrorPayload } & OpenCvSessionScope);

export type OpenCvWorkerMessage =
    | OpenCvReadyMessage
    | OpenCvLogMessage
    | OpenCvProgressMessage
    | OpenCvResponse;

export const OPENCV_ERROR_CODES = {
    invalidRequest: 'INVALID_REQUEST',
    workerUnavailable: 'WORKER_UNAVAILABLE',
    workerExited: 'WORKER_EXITED',
    workerTimeout: 'WORKER_TIMEOUT',
    inputMissing: 'INPUT_MISSING',
    inputTooLarge: 'INPUT_TOO_LARGE',
    invalidFaceBox: 'INVALID_FACE_BOX',
    invalidImage: 'INVALID_IMAGE',
    swapFailed: 'SWAP_FAILED',
    ffmpegUnavailable: 'FFMPEG_UNAVAILABLE',
    videoFailed: 'VIDEO_FAILED',
    cancelled: 'CANCELLED',
} as const;

export type OpenCvErrorCode = typeof OPENCV_ERROR_CODES[keyof typeof OPENCV_ERROR_CODES];

/** 可安全跨进程传递的 OpenCV 工具错误。 */
export class OpenCvToolError extends Error {
    public readonly code: string;
    public readonly detail?: string;

    constructor(code: string, message: string, detail?: string) {
        super(message);
        this.name = 'OpenCvToolError';
        this.code = code;
        this.detail = detail;
    }

    public toPayload(): OpenCvErrorPayload {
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

export function isOpenCvClientMessage(value: unknown): value is OpenCvClientMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (!hasSessionScope(message)) return false;
    if (message.type === 'cancel') return Number.isInteger(message.id);
    return Number.isInteger(message.id)
        && typeof message.op === 'string'
        && (message.payload === undefined || (typeof message.payload === 'object' && message.payload !== null));
}

export function isOpenCvWorkerMessage(value: unknown): value is OpenCvWorkerMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (!hasSessionScope(message)) return false;
    if (message.type === 'ready') {
        return message.protocolVersion === OPENCV_PROTOCOL_VERSION && typeof message.pid === 'number';
    }
    if (message.type === 'log') return typeof message.message === 'string';
    if (message.type === 'progress') {
        return Number.isInteger(message.id) && typeof message.stage === 'string';
    }
    return Number.isInteger(message.id)
        && typeof message.ok === 'boolean'
        && (message.ok === true || (typeof message.error === 'object' && message.error !== null));
}