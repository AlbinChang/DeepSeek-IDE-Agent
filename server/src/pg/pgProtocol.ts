/**
 * Agent ↔ PostgreSQL Worker IPC 协议。
 *
 * 传输：子进程 stdio，按行分隔的 JSON（NDJSON），UTF-8。
 * 约束：stdout 只允许协议消息；Worker 日志一律写 stderr。
 * 本文件不依赖 pg / electron，可在工具侧、Worker 侧与单测中共享。
 */

export const PG_PROTOCOL_VERSION = 1;

/** 单条 IPC 消息上限（防误用超大 payload 撑爆管道）。 */
export const PG_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export type PgOperation =
    | 'ping'
    | 'connect'
    | 'query'
    | 'exportCsv'
    | 'inspect'
    | 'indexes'
    | 'status'
    | 'close';

export interface PgAgentSessionScope {
    /** Agent 会话 id；与 PostgreSQL connectionId 无关。 */
    sessionId: string;
    sessionDir: string;
}

interface PgAgentSessionFields {
    agentSessionId: string;
    agentSessionDir: string;
}

export interface PgRequest extends PgAgentSessionFields {
    id: number;
    op: PgOperation;
    payload?: Record<string, unknown>;
    /** 两条防线：PG 侧 statement_timeout 与 Worker 侧兜底中断。 */
    timeoutMs?: number;
}

export interface PgCancelRequest extends PgAgentSessionFields {
    type: 'cancel';
    id: number;
}

export type PgClientMessage = PgRequest | PgCancelRequest;

export interface PgReadyMessage extends PgAgentSessionFields {
    type: 'ready';
    protocolVersion: number;
    pid: number;
    node: string;
}

export interface PgLogMessage {
    type: 'log';
    level: 'info' | 'warn' | 'error';
    message: string;
}

export interface PgErrorPayload {
    code: string;
    message: string;
    detail?: string;
    hint?: string;
    /** PostgreSQL 原始 SQLSTATE，如 42P01 / 57014。 */
    pgCode?: string;
}

export type PgResponse =
    | { id: number; ok: true; result: unknown }
    | { id: number; ok: false; error: PgErrorPayload };

export type PgWorkerMessage = PgReadyMessage | PgLogMessage | PgResponse;

export const PG_ERROR_CODES = {
    invalidRequest: 'INVALID_REQUEST',
    workerUnavailable: 'WORKER_UNAVAILABLE',
    workerExited: 'WORKER_EXITED',
    workerTimeout: 'WORKER_TIMEOUT',
    notConnected: 'PG_NOT_CONNECTED',
    connectFailed: 'PG_CONNECT_FAILED',
    configInvalid: 'PG_CONFIG_INVALID',
    sqlRejected: 'SQL_REJECTED',
    limitExceeded: 'LIMIT_EXCEEDED',
    readOnlyViolation: 'READ_ONLY_VIOLATION',
    pgError: 'PG_ERROR',
    interrupted: 'INTERRUPTED',
    sessionRequired: 'AGENT_SESSION_REQUIRED',
    sessionMismatch: 'AGENT_SESSION_MISMATCH',
} as const;

export type PgErrorCode = typeof PG_ERROR_CODES[keyof typeof PG_ERROR_CODES];

/** 可安全跨进程传递的工具层错误。 */
export class PgToolError extends Error {
    public readonly code: string;
    public readonly detail?: string;
    public readonly hint?: string;
    public readonly pgCode?: string;

    constructor(
        code: string,
        message: string,
        options: { detail?: string; hint?: string; pgCode?: string } = {},
    ) {
        super(message);
        this.name = 'PgToolError';
        this.code = code;
        this.detail = options.detail;
        this.hint = options.hint;
        this.pgCode = options.pgCode;
    }

    public toPayload(): PgErrorPayload {
        return {
            code: this.code,
            message: this.message,
            ...(this.detail ? { detail: this.detail } : {}),
            ...(this.hint ? { hint: this.hint } : {}),
            ...(this.pgCode ? { pgCode: this.pgCode } : {}),
        };
    }
}

export function isPgClientMessage(value: unknown): value is PgClientMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'cancel') {
        return Number.isInteger(message.id);
    }
    return Number.isInteger(message.id)
        && typeof message.op === 'string'
        && (message.payload === undefined || (typeof message.payload === 'object' && message.payload !== null));
}

export function isPgWorkerMessage(value: unknown): value is PgWorkerMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'ready') {
        return message.protocolVersion === PG_PROTOCOL_VERSION
            && typeof message.pid === 'number';
    }
    if (message.type === 'log') {
        return typeof message.message === 'string';
    }
    return Number.isInteger(message.id)
        && typeof message.ok === 'boolean'
        && (message.ok === true || (typeof message.error === 'object' && message.error !== null));
}
