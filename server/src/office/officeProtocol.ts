/** Agent/Workflow ↔ 会话级 Office Worker 的 NDJSON IPC 协议。 */
export const OFFICE_PROTOCOL_VERSION = 1;
export const OFFICE_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const OFFICE_TOOL_NAMES = ['office_read', 'office_edit', 'office_render', 'office_validate', 'office_help',
] as const;
export type OfficeToolName = typeof OFFICE_TOOL_NAMES[number];
export type OfficeOperation = 'ping' | 'execute' | 'shutdown';
export interface OfficeSessionScope {
    sessionId: string;
    sessionDir: string;
}
export interface OfficeExecutePayload extends OfficeSessionScope {
    workspaceRoot: string;
    toolName: OfficeToolName;
    params: Record<string, unknown>;
}
export interface OfficeRequest extends Partial<OfficeSessionScope> {
    id: number;
    op: OfficeOperation;
    payload?: Record<string, unknown>;
    timeoutMs?: number;
}
export interface OfficeCancelRequest extends Partial<OfficeSessionScope> {
    type: 'cancel';
    id: number;
}
export type OfficeClientMessage = OfficeRequest | OfficeCancelRequest;
export interface OfficeReadyMessage {
    type: 'ready';
    protocolVersion: number;
    pid: number;
    node: string;
    sessionId: string;
}
export interface OfficeLogMessage {
    type: 'log';
    level: 'info' | 'warn' | 'error';
    message: string;
}
export interface OfficeErrorPayload {
    code: string;
    message: string;
    detail?: string;
}
export type OfficeResponse = {
    id: number;
    ok: true;
    result: unknown;
} | { id: number;
    ok: false;
    error: OfficeErrorPayload;
};
export type OfficeWorkerMessage = OfficeReadyMessage | OfficeLogMessage | OfficeResponse;
export const OFFICE_ERROR_CODES = { invalidRequest: 'INVALID_REQUEST', workerUnavailable: 'WORKER_UNAVAILABLE',
    workerExited: 'WORKER_EXITED', workerTimeout: 'WORKER_TIMEOUT', queueFull: 'QUEUE_FULL', cancelled: 'CANCELLED',
    sessionMismatch: 'SESSION_MISMATCH', executionFailed: 'OFFICE_EXECUTION_FAILED', } as const;
export class OfficeToolError extends Error {
    public readonly code: string;
    public readonly detail?: string;
    constructor(code: string, message: string, detail?: string) { super(message);
        this.name = 'OfficeToolError';
        this.code = code;
        this.detail = detail;
    }
    public toPayload(): OfficeErrorPayload {
        return { code: this.code, message: this.message, ...(this.detail ? { detail: this.detail } : {}) };
    }
}
export function isOfficeClientMessage(value: unknown): value is OfficeClientMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'cancel')
        return Number.isInteger(message.id);
    return Number.isInteger(message.id)
        && ['ping', 'execute', 'shutdown'].includes(String(message.op))
        && (message.payload === undefined || (typeof message.payload === 'object' && message.payload !== null));
}
export function isOfficeWorkerMessage(value: unknown): value is OfficeWorkerMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'ready') { return message.protocolVersion === OFFICE_PROTOCOL_VERSION
            && typeof message.pid === 'number'
            && typeof message.sessionId === 'string';
    }
    if (message.type === 'log')
        return typeof message.message === 'string';
    return Number.isInteger(message.id)
        && typeof message.ok === 'boolean'
        && (message.ok === true || (typeof message.error === 'object' && message.error !== null));
}
