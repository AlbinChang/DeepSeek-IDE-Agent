/** Agent ↔ 文档 Markdown Worker 的 NDJSON IPC 协议。 */
export const DOCUMENT_PROTOCOL_VERSION = 1;
export const DOCUMENT_MAX_MESSAGE_BYTES = 64 * 1024;
export type DocumentOperation = 'ping' | 'convert' | 'shutdown';
export type DocumentConversionMode = 'quality' | 'fast';
export interface DocumentConvertPayload {
    sessionId: string;
    sessionDir: string;
    inputPath: string;
    outputPath: string;
    mode: DocumentConversionMode;
}
export interface DocumentConversionResult {
    sessionId: string;
    inputPath: string;
    outputPath: string;
    format: 'pdf' | 'docx' | 'pptx';
    engine: 'docling.rs';
    engineVersion: string;
    mode: DocumentConversionMode;
    status: string;
    degraded: boolean;
    warnings: string[];
    inputBytes: number;
    outputBytes: number;
    chars: number;
    lines: number;
    headings: number;
    tableRows: number;
    durationMs: number;
    /** 已落盘的图片数量/字节数；不包含仍无法导出的占位符。 */
    imageCount: number;
    imageBytes: number;
    /** 图片资产目录（绝对路径）；无图片时缺省。 */
    assetsDir?: string;
    /** 仍保留的正文图片占位符数量；大于 0 表示部分图片无法导出。 */
    imagePlaceholders: number;
    preview: string;
    previewTruncated: boolean;
}
export interface DocumentSessionScope {
    sessionId: string;
    sessionDir: string;
}
export interface DocumentRequest extends Partial<DocumentSessionScope> {
    id: number;
    op: DocumentOperation;
    payload?: Record<string, unknown>;
    timeoutMs?: number;
}
export interface DocumentCancelRequest extends Partial<DocumentSessionScope> {
    type: 'cancel';
    id: number;
}
export type DocumentClientMessage = DocumentRequest | DocumentCancelRequest;
export interface DocumentReadyMessage {
    type: 'ready';
    protocolVersion: number;
    pid: number;
    node: string;
    sessionId: string;
}
export interface DocumentLogMessage {
    type: 'log';
    level: 'info' | 'warn' | 'error';
    message: string;
}
export interface DocumentErrorPayload {
    code: string;
    message: string;
    detail?: string;
}
export type DocumentResponse = {
    id: number;
    ok: true;
    result: unknown;
} | { id: number;
    ok: false;
    error: DocumentErrorPayload;
};
export type DocumentWorkerMessage = DocumentReadyMessage | DocumentLogMessage | DocumentResponse;
export const DOCUMENT_ERROR_CODES = { invalidRequest: 'INVALID_REQUEST', workerUnavailable: 'WORKER_UNAVAILABLE',
    workerExited: 'WORKER_EXITED', workerTimeout: 'WORKER_TIMEOUT', queueFull: 'QUEUE_FULL', cancelled: 'CANCELLED',
    sessionMismatch: 'SESSION_MISMATCH', unsupportedFormat: 'UNSUPPORTED_FORMAT', inputMissing: 'INPUT_MISSING',
    inputTooLarge: 'INPUT_TOO_LARGE', outputOutsideSession: 'OUTPUT_OUTSIDE_SESSION',
    modelDependenciesMissing: 'MODEL_DEPENDENCIES_MISSING', imageExportFailed: 'IMAGE_EXPORT_FAILED',
    conversionFailed: 'CONVERSION_FAILED', } as const;
export class DocumentToolError extends Error {
    public readonly code: string;
    public readonly detail?: string;
    constructor(code: string, message: string, detail?: string) { super(message);
        this.name = 'DocumentToolError';
        this.code = code;
        this.detail = detail;
    }
    public toPayload(): DocumentErrorPayload {
        return { code: this.code, message: this.message, ...(this.detail ? { detail: this.detail } : {}) };
    }
}
export function isDocumentClientMessage(value: unknown): value is DocumentClientMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'cancel')
        return Number.isInteger(message.id);
    return Number.isInteger(message.id)
        && ['ping', 'convert', 'shutdown'].includes(String(message.op))
        && (message.payload === undefined || (typeof message.payload === 'object' && message.payload !== null));
}
export function isDocumentWorkerMessage(value: unknown): value is DocumentWorkerMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'ready') { return message.protocolVersion === DOCUMENT_PROTOCOL_VERSION
            && typeof message.pid === 'number'
            && typeof message.sessionId === 'string';
    }
    if (message.type === 'log')
        return typeof message.message === 'string';
    return Number.isInteger(message.id)
        && typeof message.ok === 'boolean'
        && (message.ok === true || (typeof message.error === 'object' && message.error !== null));
}
