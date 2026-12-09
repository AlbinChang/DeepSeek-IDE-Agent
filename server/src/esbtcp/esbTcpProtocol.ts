/**
 * Agent ↔ ESB TCP Worker IPC 协议。
 *
 * 传输：子进程 stdio，按行分隔的 JSON（NDJSON），UTF-8。
 * 约束：stdout 只允许协议消息；Worker 日志一律写 stderr。
 * 本文件不依赖 net / electron，可在工具侧、Worker 侧与单测中共享。
 */

export const ESB_TCP_PROTOCOL_VERSION = 1;

/** 单条 IPC 消息上限（防误用超大 payload 撑爆管道）。 */
export const ESB_TCP_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

export const ESB_TCP_MODES = ['SHORT', 'LONG'] as const;
export type EsbTcpMode = typeof ESB_TCP_MODES[number];

/** 组包/解包参数（对齐 tcp-client 的 protocol.msglength/strhead/ishead/encoding/maxBodyBytes）。 */
export interface EsbTcpProtocolConfig {
    /** 报文头字节数（字符串头即位数，二进制头即字节数） */
    msglength: number;
    /** true=ASCII 左补零字符串头；false=大端二进制头 */
    strhead: boolean;
    /** 头部长度是否计入总长 */
    ishead: boolean;
    /** 报文体字符集，如 UTF-8 / GBK */
    encoding: string;
    /** 单次报文体字节上限 */
    maxBodyBytes: number;
}

/** 一个 TCP 会话的完整配置：连接参数 + 协议参数 + 连接模式。 */
export interface EsbTcpSessionConfig {
    sessionId: string;
    targetId?: string;
    label?: string;
    host: string;
    port: number;
    mode: EsbTcpMode;
    connectTimeoutMs: number;
    readTimeoutMs: number;
    protocol: EsbTcpProtocolConfig;
}

export type EsbTcpOperation =
    | 'ping'
    | 'session.open'
    | 'session.send'
    | 'session.list'
    | 'session.close';

export interface EsbTcpAgentSessionScope {
    /** Agent 会话 id；不是 EsbTcpSessionConfig.sessionId（业务 TCP 会话）。 */
    sessionId: string;
    sessionDir: string;
}

interface EsbTcpAgentSessionFields {
    agentSessionId: string;
    agentSessionDir: string;
}

export interface EsbTcpRequest extends EsbTcpAgentSessionFields {
    id: number;
    op: EsbTcpOperation;
    payload?: Record<string, unknown>;
    /** Worker 侧兜底超时（连接 + 写 + 读 + 余量）。 */
    timeoutMs?: number;
}

export interface EsbTcpCancelRequest extends EsbTcpAgentSessionFields {
    type: 'cancel';
    id: number;
}

export type EsbTcpClientMessage = EsbTcpRequest | EsbTcpCancelRequest;

export interface EsbTcpReadyMessage extends EsbTcpAgentSessionFields {
    type: 'ready';
    protocolVersion: number;
    pid: number;
    node: string;
}

export interface EsbTcpLogMessage {
    type: 'log';
    level: 'info' | 'warn' | 'error';
    message: string;
}

/** 可安全跨进程传递的错误载荷。 */
export interface EsbTcpErrorPayload {
    code: string;
    message: string;
    detail?: string;
    hint?: string;
    traceId?: string;
}

export type EsbTcpResponse =
    | { id: number; ok: true; result: unknown }
    | { id: number; ok: false; error: EsbTcpErrorPayload };

export type EsbTcpWorkerMessage = EsbTcpReadyMessage | EsbTcpLogMessage | EsbTcpResponse;

/** 错误码分层与 tcp-client SRS 第 11 章一致，额外补 ENV / SESSION 两类。 */
export const ESB_TCP_ERROR_CODES = {
    invalidRequest: 'E-REQ-001',
    configInvalid: 'E-CONF-001',
    connectFailed: 'E-CONN-001',
    connectTimeout: 'E-CONN-002',
    sendFailed: 'E-IO-001',
    readTimeout: 'E-IO-002',
    headParseFailed: 'E-PROTO-001',
    lengthInvalid: 'E-PROTO-002',
    incompletePacket: 'E-PROTO-003',
    encodingFailed: 'E-ENC-001',
    assertFailed: 'E-ASSERT-001',
    /** 批量用例存在失败（workflow 以此判定用例集未通过） */
    testFailed: 'E-TEST-001',
    workerUnavailable: 'E-ENV-001',
    workerExited: 'E-ENV-002',
    interrupted: 'E-ENV-003',
    sessionNotFound: 'E-SESSION-001',
    agentSessionRequired: 'E-SESSION-002',
    agentSessionMismatch: 'E-SESSION-003',
} as const;

export type EsbTcpErrorCode = typeof ESB_TCP_ERROR_CODES[keyof typeof ESB_TCP_ERROR_CODES];

export class EsbTcpError extends Error {
    public readonly code: string;
    public readonly detail?: string;
    public readonly hint?: string;
    public readonly traceId?: string;

    constructor(
        code: string,
        message: string,
        options: { detail?: string; hint?: string; traceId?: string } = {},
    ) {
        super(message);
        this.name = 'EsbTcpError';
        this.code = code;
        this.detail = options.detail;
        this.hint = options.hint;
        this.traceId = options.traceId;
    }

    public toPayload(): EsbTcpErrorPayload {
        return {
            code: this.code,
            message: this.message,
            ...(this.detail ? { detail: this.detail } : {}),
            ...(this.hint ? { hint: this.hint } : {}),
            ...(this.traceId ? { traceId: this.traceId } : {}),
        };
    }
}

export function isEsbTcpClientMessage(value: unknown): value is EsbTcpClientMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'cancel') {
        return Number.isInteger(message.id);
    }
    return Number.isInteger(message.id)
        && typeof message.op === 'string'
        && (message.payload === undefined || (typeof message.payload === 'object' && message.payload !== null));
}

export function isEsbTcpWorkerMessage(value: unknown): value is EsbTcpWorkerMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'ready') {
        return message.protocolVersion === ESB_TCP_PROTOCOL_VERSION
            && typeof message.pid === 'number';
    }
    if (message.type === 'log') {
        return typeof message.message === 'string';
    }
    return Number.isInteger(message.id)
        && typeof message.ok === 'boolean'
        && (message.ok === true || (typeof message.error === 'object' && message.error !== null));
}
