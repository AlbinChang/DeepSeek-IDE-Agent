/**
 * ESB TCP Worker 核心：一个 Worker 进程内管理多个 TCP 会话。
 *
 * - 会话 = 目标（host/port）+ 协议参数 + 连接模式，由 `sessionId` 唯一标识。
 * - 短连接（SHORT，企业内部默认）：每次发送新建 socket，写完读完立即关闭；
 *   Worker 进程常驻，省掉进程启动开销，同时保持「一请求一连接」的服务端语义。
 * - 长连接（LONG）：复用 socket，连接级失败自动重连并重试一次。
 * - 同一会话内请求串行（一问一答不可交错），不同会话可并行。
 */
import * as net from 'node:net';
import { randomUUID } from 'node:crypto';
import {
    ESB_TCP_ERROR_CODES,
    EsbTcpError,
    type EsbTcpMode,
    type EsbTcpProtocolConfig,
    type EsbTcpSessionConfig,
} from './esbTcpProtocol.js';
import {
    ESB_TCP_LIMITS,
    bodyLengthFromTotal,
    buildFrame,
    decodeBody,
    describeProtocol,
    encodeRequestText,
    normalizeEncoding,
    normalizeMode,
    normalizeProtocol,
    parseHeadLength,
    parseHexPayload,
    toHexPreview,
} from './esbTcpCodec.js';
import { ESB_TCP_TIMEZONE, formatBeijingTime } from './esbTcpUtil.js';

export interface EsbTcpWorkerLogger {
    (level: 'info' | 'warn' | 'error', message: string): void;
}

export interface EsbTcpSendRequest {
    text?: string;
    hex?: string;
    dryRun?: boolean;
    includeHex?: boolean;
    /** 单次收发超时；缺省用会话的 readTimeoutMs */
    timeoutMs?: number;
    protocol?: Partial<EsbTcpProtocolConfig>;
}

export interface EsbTcpSendResult {
    status: 'SUCCESS';
    dryRun: boolean;
    traceId: string;
    sessionId: string;
    targetId?: string;
    label?: string;
    host: string;
    port: number;
    mode: EsbTcpMode;
    protocol: EsbTcpProtocolConfig;
    requestAt: string;
    responseAt: string | null;
    costMs: number;
    requestBytes: number;
    requestDeclaredLength: number;
    requestHead: string;
    requestHex: string | null;
    requestHexTruncated: boolean;
    responseHeadRaw: string | null;
    responseHeadHex: string | null;
    responseDeclaredLength: number | null;
    responseBytes: number | null;
    responseText: string | null;
    responseHex: string | null;
    responseHexTruncated: boolean;
    extraBufferedBytes: number;
    timezone: string;
}

export interface EsbTcpSessionInfo {
    sessionId: string;
    targetId?: string;
    label?: string;
    host: string;
    port: number;
    mode: EsbTcpMode;
    protocol: EsbTcpProtocolConfig;
    state: 'idle' | 'busy' | 'connected' | 'disconnected';
    connected: boolean;
    busy: boolean;
    sentCount: number;
    errorCount: number;
    lastError: string | null;
    lastTraceId: string | null;
    createdAt: string;
    lastUsedAt: string;
    uptimeSeconds: number;
    idleSeconds: number;
}

const RETRYABLE_CODES: ReadonlySet<string> = new Set([
    ESB_TCP_ERROR_CODES.connectFailed,
    ESB_TCP_ERROR_CODES.connectTimeout,
    ESB_TCP_ERROR_CODES.sendFailed,
    ESB_TCP_ERROR_CODES.incompletePacket,
]);

function nextTraceId(): string {
    return randomUUID().replace(/-/g, '').slice(0, 12);
}

function headToText(head: Buffer, strhead: boolean): string {
    return strhead ? head.toString('ascii') : head.toString('hex').toUpperCase();
}

function normalizeRequest(raw: unknown): EsbTcpSendRequest {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'session.send 需要 request 对象（text 或 hex）。');
    }
    const item = raw as Record<string, unknown>;
    const text = typeof item.text === 'string' ? item.text : undefined;
    const hex = typeof item.hex === 'string' ? item.hex : undefined;
    if (text === undefined && hex === undefined) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'request 需要 text（按 encoding 编码）或 hex（报文体十六进制）。');
    }
    if (text !== undefined && hex !== undefined) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'request.text 与 request.hex 只能二选一。');
    }
    const timeoutMs = Number(item.timeoutMs);
    return {
        text,
        hex,
        dryRun: item.dryRun === true,
        includeHex: item.includeHex === true,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : undefined,
        protocol: item.protocol === undefined ? undefined : (item.protocol as Partial<EsbTcpProtocolConfig>),
    };
}

function normalizeSessionConfig(raw: unknown): EsbTcpSessionConfig {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'session.open 需要 config 对象。');
    }
    const item = raw as Record<string, unknown>;
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
    if (!sessionId) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'config.sessionId 不能为空。');
    }
    const host = typeof item.host === 'string' ? item.host.trim() : '';
    if (!host) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `会话 ${sessionId} 缺少 host。`);
    }
    const port = Number(item.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `会话 ${sessionId} 的 port 必须是 1~65535 的整数。`);
    }
    const connectTimeoutMs = Number(item.connectTimeoutMs);
    const readTimeoutMs = Number(item.readTimeoutMs);
    return {
        sessionId,
        targetId: typeof item.targetId === 'string' && item.targetId.trim() ? item.targetId.trim() : undefined,
        label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : undefined,
        host,
        port,
        mode: normalizeMode(item.mode, 'SHORT'),
        connectTimeoutMs: Number.isFinite(connectTimeoutMs) && connectTimeoutMs >= 100
            ? Math.min(Math.trunc(connectTimeoutMs), ESB_TCP_LIMITS.connectTimeoutMaxMs)
            : ESB_TCP_LIMITS.connectTimeoutDefaultMs,
        readTimeoutMs: Number.isFinite(readTimeoutMs) && readTimeoutMs >= 100
            ? Math.min(Math.trunc(readTimeoutMs), ESB_TCP_LIMITS.readTimeoutMaxMs)
            : ESB_TCP_LIMITS.readTimeoutDefaultMs,
        protocol: normalizeProtocol(item.protocol),
    };
}

function sameEndpoint(left: EsbTcpSessionConfig, right: EsbTcpSessionConfig): boolean {
    return left.host === right.host
        && left.port === right.port
        && left.mode === right.mode
        && left.protocol.msglength === right.protocol.msglength
        && left.protocol.strhead === right.protocol.strhead
        && left.protocol.ishead === right.protocol.ishead
        && normalizeEncoding(left.protocol.encoding) === normalizeEncoding(right.protocol.encoding)
        && left.protocol.maxBodyBytes === right.protocol.maxBodyBytes;
}

function connectSocket(config: EsbTcpSessionConfig): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: config.host, port: config.port });
        socket.setNoDelay(true);
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            socket.destroy();
            reject(new EsbTcpError(
                ESB_TCP_ERROR_CODES.connectTimeout,
                `连接超时：${config.host}:${config.port}（${config.connectTimeoutMs}ms）。`,
                { hint: '确认目标地址/端口可达、防火墙放行，或调大 connectTimeoutMs。' },
            ));
        }, config.connectTimeoutMs);
        timer.unref?.();

        socket.once('error', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new EsbTcpError(
                ESB_TCP_ERROR_CODES.connectFailed,
                `连接失败：${config.host}:${config.port} —— ${error.message}`,
                { hint: '确认目标服务已启动、地址与端口正确。' },
            ));
        });
        socket.once('connect', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(socket);
        });
    });
}

function writeFully(socket: net.Socket, buffer: Buffer, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
        };
        const timer = setTimeout(() => {
            socket.destroy();
            finish(new EsbTcpError(
                ESB_TCP_ERROR_CODES.sendFailed,
                `发送超时：${timeoutMs}ms 内未能写出完整报文。`,
                { hint: '目标可能已停止收包（连接已死）；长连接会自动重连后重试。' },
            ));
        }, timeoutMs);
        timer.unref?.();
        socket.write(buffer, (error) => {
            if (error) {
                finish(new EsbTcpError(
                    ESB_TCP_ERROR_CODES.sendFailed,
                    `TCP 发送失败：${error.message}`,
                ));
                return;
            }
            finish();
        });
    });
}

function gracefulClose(socket: net.Socket): void {
    if (socket.destroyed) return;
    // 短连接收包完毕后先发 FIN（避免服务端看到 RST），1s 内未关闭则强制销毁。
    const timer = setTimeout(() => socket.destroy(), 1_000);
    timer.unref?.();
    socket.once('close', () => clearTimeout(timer));
    try {
        socket.end();
    } catch {
        socket.destroy();
    }
}

interface ReadBuffer {
    remainder: Buffer;
}

/** 读满固定字节数：半包循环累积，超时/提前关闭给出明确错误码。 */
function readExact(
    socket: net.Socket,
    bufferState: ReadBuffer,
    length: number,
    timeoutMs: number,
): Promise<Buffer> {
    if (length === 0) return Promise.resolve(Buffer.alloc(0));

    const buffered = bufferState.remainder;
    if (buffered.length >= length) {
        bufferState.remainder = buffered.subarray(length);
        return Promise.resolve(buffered.subarray(0, length));
    }

    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = buffered.length ? [buffered] : [];
        let bufferedLength = buffered.length;
        bufferState.remainder = Buffer.alloc(0);
        let settled = false;
        const finish = (error?: Error, value?: Buffer) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.removeListener('data', onData);
            socket.removeListener('end', onClose);
            socket.removeListener('close', onClose);
            socket.removeListener('error', onSocketError);
            if (error) reject(error);
            else resolve(value as Buffer);
        };
        const timer = setTimeout(() => {
            socket.destroy();
            finish(new EsbTcpError(
                ESB_TCP_ERROR_CODES.readTimeout,
                `读取超时：${timeoutMs}ms 内未收到完整报文（已收到 ${bufferedLength}/${length} 字节）。`,
                { hint: '确认服务端确实回包；必要时调大 readTimeoutMs，或核对 msglength/ishead/strhead。' },
            ));
        }, timeoutMs);
        timer.unref?.();
        const onData = (chunk: Buffer) => {
            chunks.push(chunk);
            bufferedLength += chunk.length;
            if (bufferedLength < length) {
                // 有进展就续期，避免慢速分片被整体超时误杀（对齐 tcp-client 的 lastProgressAt 语义）
                timer.refresh();
                return;
            }
            // 分片阶段只累计长度；读满后一次复制，避免逐片 concat 的 O(B²) 拷贝。
            const buffer = Buffer.concat(chunks, bufferedLength);
            bufferState.remainder = buffer.subarray(length);
            finish(undefined, buffer.subarray(0, length));
        };
        const onClose = () => finish(new EsbTcpError(
            ESB_TCP_ERROR_CODES.incompletePacket,
            `连接提前关闭，报文读取不完整（已收到 ${bufferedLength}/${length} 字节）。`,
            { hint: '服务端可能未回包即断开，或解析出的长度与实际报文不一致。' },
        ));
        const onSocketError = (error: Error) => finish(bufferedLength === 0
            // 一个字节都没收到就断开：属于「报文不完整」，比读超时更贴近事实
            ? new EsbTcpError(
                ESB_TCP_ERROR_CODES.incompletePacket,
                `连接在收到任何响应前关闭：${error.message}`,
                { hint: '目标可能拒绝本次报文、未回包即断开，或地址端口指向了别的服务。' },
            )
            : new EsbTcpError(
                ESB_TCP_ERROR_CODES.readTimeout,
                `TCP 读取失败：${error.message}`,
            ));

        socket.on('data', onData);
        socket.once('end', onClose);
        socket.once('close', onClose);
        socket.on('error', onSocketError);
    });
}

class TcpSession {
    public createdAt = Date.now();
    public lastUsedAt = Date.now();
    public busy = false;
    public sentCount = 0;
    public errorCount = 0;
    public lastError: string | null = null;
    public lastTraceId: string | null = null;

    private config: EsbTcpSessionConfig;
    private socket?: net.Socket;
    private longBuffer: ReadBuffer = { remainder: Buffer.alloc(0) };
    private queue: Promise<unknown> = Promise.resolve();
    private interrupted = false;
    private connected = false;

    constructor(config: EsbTcpSessionConfig, private readonly log: EsbTcpWorkerLogger) {
        this.config = config;
    }

    public get sessionId(): string {
        return this.config.sessionId;
    }

    public get currentConfig(): EsbTcpSessionConfig {
        return this.config;
    }

    /** 配置漂移时重绑：端点/模式/协议变化必须丢弃已有 socket。 */
    public updateConfig(next: EsbTcpSessionConfig): boolean {
        const changed = !sameEndpoint(this.config, next);
        this.config = next;
        if (changed) this.destroySocket('配置变更');
        return changed;
    }

    public async open(force: boolean): Promise<EsbTcpSessionInfo> {
        return await this.enqueue(async () => {
            if (force) this.destroySocket('force 重连');
            if (this.config.mode === 'LONG') {
                await this.ensureSocket();
            } else {
                // 短连接没有「常驻连接」，用一次连通性探测代替，问题当场暴露。
                const probe = await connectSocket(this.config);
                probe.destroy();
                this.connected = true;
            }
            this.lastUsedAt = Date.now();
            this.log('info', `session.open id=${this.config.sessionId} mode=${this.config.mode} `
                + `target=${this.config.host}:${this.config.port} ${describeProtocol(this.config.protocol)}`);
            return this.info();
        });
    }

    public async send(request: EsbTcpSendRequest): Promise<EsbTcpSendResult> {
        return await this.enqueue(async () => {
            this.busy = true;
            this.interrupted = false;
            this.lastUsedAt = Date.now();
            try {
                const traceId = nextTraceId();
                this.lastTraceId = traceId;
                const protocol = request.protocol
                    ? normalizeProtocol(request.protocol, this.config.protocol)
                    : this.config.protocol;
                const frame = request.hex !== undefined
                    ? buildFrame(parseHexPayload(request.hex), protocol)
                    : encodeRequestText(request.text ?? '', protocol);
                const includeHex = request.includeHex === true || request.dryRun === true;
                const requestHex = includeHex ? toHexPreview(frame.frame) : null;
                const startedAt = Date.now();
                const timeoutMs = request.timeoutMs
                    ?? Math.max(this.config.readTimeoutMs, this.config.connectTimeoutMs);

                const result: EsbTcpSendResult = {
                    status: 'SUCCESS',
                    dryRun: request.dryRun === true,
                    traceId,
                    sessionId: this.config.sessionId,
                    targetId: this.config.targetId,
                    label: this.config.label,
                    host: this.config.host,
                    port: this.config.port,
                    mode: this.config.mode,
                    protocol,
                    requestAt: formatBeijingTime(new Date(startedAt)),
                    responseAt: null,
                    costMs: 0,
                    requestBytes: frame.frame.length,
                    requestDeclaredLength: frame.declaredLength,
                    requestHead: headToText(frame.head, protocol.strhead),
                    requestHex: requestHex ? requestHex.hex : null,
                    requestHexTruncated: requestHex ? requestHex.truncated : false,
                    responseHeadRaw: null,
                    responseHeadHex: null,
                    responseDeclaredLength: null,
                    responseBytes: null,
                    responseText: null,
                    responseHex: null,
                    responseHexTruncated: false,
                    extraBufferedBytes: 0,
                    timezone: ESB_TCP_TIMEZONE,
                };

                if (result.dryRun) {
                    result.costMs = Date.now() - startedAt;
                    this.log('info', `session.encode id=${this.config.sessionId} reqBytes=${result.requestBytes} `
                        + `head=${result.requestHead} result=SUCCESS`);
                    return result;
                }

                this.sentCount += 1;
                await this.exchange(frame.frame, protocol, result, timeoutMs);
                result.responseAt = formatBeijingTime();
                result.costMs = Date.now() - startedAt;
                this.connected = true;
                this.lastError = null;
                this.log('info', `session.send id=${this.config.sessionId} traceId=${traceId} `
                    + `reqBytes=${result.requestBytes} rspBytes=${result.responseBytes} `
                    + `costMs=${result.costMs} result=SUCCESS`);
                return result;
            } catch (error) {
                const normalized = this.normalizeSendError(error);
                this.errorCount += 1;
                this.lastError = `${normalized.code} ${normalized.message}`;
                this.connected = false;
                this.log('error', `session.send id=${this.config.sessionId} traceId=${normalized.traceId ?? '-'} `
                    + `code=${normalized.code} result=FAIL message=${normalized.message}`);
                throw normalized;
            } finally {
                this.busy = false;
                this.lastUsedAt = Date.now();
            }
        });
    }

    public async close(): Promise<void> {
        this.destroySocket('会话关闭');
        this.connected = false;
        this.log('info', `session.close id=${this.config.sessionId}`);
    }

    public interrupt(): void {
        this.interrupted = true;
        this.destroySocket('请求取消');
    }

    public info(): EsbTcpSessionInfo {
        const now = Date.now();
        const connected = this.config.mode === 'LONG' && this.connected && Boolean(this.socket);
        return {
            sessionId: this.config.sessionId,
            targetId: this.config.targetId,
            label: this.config.label,
            host: this.config.host,
            port: this.config.port,
            mode: this.config.mode,
            protocol: this.config.protocol,
            state: this.busy ? 'busy' : connected ? 'connected' : this.config.mode === 'LONG' ? 'disconnected' : 'idle',
            connected,
            busy: this.busy,
            sentCount: this.sentCount,
            errorCount: this.errorCount,
            lastError: this.lastError,
            lastTraceId: this.lastTraceId,
            createdAt: formatBeijingTime(new Date(this.createdAt)),
            lastUsedAt: formatBeijingTime(new Date(this.lastUsedAt)),
            uptimeSeconds: Math.round((now - this.createdAt) / 1000),
            idleSeconds: Math.round((now - this.lastUsedAt) / 1000),
        };
    }

    // ─── 内部 ──────────────────────────────────────────────

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const result = this.queue.then(task, task);
        this.queue = result.then(() => undefined, () => undefined);
        return result;
    }

    /** 一次收发：长连接失败后重连重试一次（对齐 tcp-client 的长连接策略）。 */
    private async exchange(
        frame: Buffer,
        protocol: EsbTcpProtocolConfig,
        result: EsbTcpSendResult,
        timeoutMs: number,
    ): Promise<void> {
        try {
            await this.attempt(frame, protocol, result, timeoutMs);
        } catch (error) {
            const code = error instanceof EsbTcpError ? error.code : '';
            const retryable = this.config.mode === 'LONG' && RETRYABLE_CODES.has(code);
            if (!retryable) throw error;
            this.log('warn', `session.send retry id=${this.config.sessionId} code=${code}`);
            this.destroySocket('长连接自动重连');
            await this.attempt(frame, protocol, result, timeoutMs);
        }
    }

    private async attempt(
        frame: Buffer,
        protocol: EsbTcpProtocolConfig,
        result: EsbTcpSendResult,
        timeoutMs: number,
    ): Promise<void> {
        const owned = this.config.mode === 'SHORT';
        const socket = owned ? await connectSocket(this.config) : await this.ensureSocket();
        const bufferState: ReadBuffer = owned ? { remainder: Buffer.alloc(0) } : this.longBuffer;
        try {
            await writeFully(socket, frame, timeoutMs);
            const head = await readExact(socket, bufferState, protocol.msglength, timeoutMs);
            const declaredLength = parseHeadLength(head, protocol.strhead);
            const bodyLength = bodyLengthFromTotal(declaredLength, protocol);
            const body = await readExact(socket, bufferState, bodyLength, timeoutMs);
            const text = decodeBody(body, protocol.encoding);

            result.responseHeadRaw = protocol.strhead
                ? head.toString('ascii')
                : head.toString('hex').toUpperCase();
            result.responseHeadHex = head.toString('hex').toUpperCase();
            result.responseDeclaredLength = declaredLength;
            result.responseBytes = body.length;
            result.responseText = text;
            result.extraBufferedBytes = bufferState.remainder.length;
            if (result.responseHex !== null || result.requestHex !== null) {
                const preview = toHexPreview(body);
                result.responseHex = preview.hex;
                result.responseHexTruncated = preview.truncated;
            }
        } catch (error) {
            socket.destroy();
            if (!owned && this.socket === socket) {
                this.socket = undefined;
                this.connected = false;
            }
            throw error;
        } finally {
            if (owned) gracefulClose(socket);
        }
    }

    private normalizeSendError(error: unknown): EsbTcpError {
        if (this.interrupted) {
            return new EsbTcpError(ESB_TCP_ERROR_CODES.interrupted, '请求已被取消。');
        }
        if (error instanceof EsbTcpError) return error;
        return new EsbTcpError(
            ESB_TCP_ERROR_CODES.readTimeout,
            (error as Error)?.message || String(error),
            { detail: (error as Error)?.stack },
        );
    }

    private async ensureSocket(): Promise<net.Socket> {
        if (this.socket && !this.socket.destroyed) return this.socket;
        const socket = await connectSocket(this.config);
        // 常驻错误监听：避免长连接在两次请求之间 emit('error') 变成未捕获异常。
        socket.on('error', () => undefined);
        socket.once('close', () => {
            if (this.socket === socket) {
                this.socket = undefined;
                this.connected = false;
            }
        });
        this.socket = socket;
        this.longBuffer = { remainder: Buffer.alloc(0) };
        this.connected = true;
        this.log('info', `session.connect id=${this.config.sessionId} target=${this.config.host}:${this.config.port}`);
        return socket;
    }

    private destroySocket(reason: string): void {
        const socket = this.socket;
        this.socket = undefined;
        this.longBuffer = { remainder: Buffer.alloc(0) };
        this.connected = false;
        if (!socket) return;
        try {
            socket.destroy();
        } catch {
            // ignore
        }
        this.log('info', `session.socket-closed id=${this.config.sessionId} reason=${reason}`);
    }
}

export interface EsbTcpWorkerCoreOptions {
    log: EsbTcpWorkerLogger;
    maxSessions?: number;
}

export class EsbTcpWorkerCore {
    private readonly sessions = new Map<string, TcpSession>();
    private readonly startedAt = Date.now();
    private maxSessions: number;

    constructor(private readonly options: EsbTcpWorkerCoreOptions) {
        this.maxSessions = options.maxSessions ?? 8;
    }

    public async handle(op: string, payload: Record<string, unknown>): Promise<unknown> {
        switch (op) {
            case 'ping':
                return {
                    pong: true,
                    pid: process.pid,
                    node: process.version,
                    uptimeMs: Date.now() - this.startedAt,
                    sessions: this.sessions.size,
                };
            case 'session.open':
                return await this.openSession(payload);
            case 'session.send':
                return await this.send(payload);
            case 'session.list':
                return this.listSessions(payload);
            case 'session.close':
                return await this.closeSessions(payload);
            default:
                throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, `未支持的操作：${op}`);
        }
    }

    public interrupt(sessionId?: string): void {
        if (sessionId) {
            this.sessions.get(sessionId)?.interrupt();
            return;
        }
        for (const session of this.sessions.values()) session.interrupt();
    }

    public async close(): Promise<void> {
        const sessions = Array.from(this.sessions.values());
        this.sessions.clear();
        await Promise.all(sessions.map(async (session) => {
            await session.close().catch(() => undefined);
        }));
    }

    private async openSession(payload: Record<string, unknown>): Promise<EsbTcpSessionInfo> {
        const requestedMax = Number(payload.maxSessions);
        if (Number.isFinite(requestedMax) && requestedMax >= 1) {
            this.maxSessions = Math.min(ESB_TCP_LIMITS.sessionsMax, Math.trunc(requestedMax));
        }
        const config = normalizeSessionConfig(payload.config);
        const force = payload.force === true;
        let session = this.sessions.get(config.sessionId);
        if (!session) {
            this.evictIfNeeded();
            session = new TcpSession(config, this.options.log);
            this.sessions.set(config.sessionId, session);
        } else {
            session.updateConfig(config);
        }
        return await session.open(force);
    }

    /**
     * 发送请求：带 config 时自动建会话/热更新配置（少一次 round-trip），
     * 不带 config 时只允许对已存在会话发送。
     */
    private async send(payload: Record<string, unknown>): Promise<EsbTcpSendResult> {
        const config = payload.config === undefined ? undefined : normalizeSessionConfig(payload.config);
        const requestedMax = Number(payload.maxSessions);
        if (Number.isFinite(requestedMax) && requestedMax >= 1) {
            this.maxSessions = Math.min(ESB_TCP_LIMITS.sessionsMax, Math.trunc(requestedMax));
        }
        const sessionId = config?.sessionId
            ?? (typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '');
        if (!sessionId) {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'session.send 需要 sessionId 或 config。');
        }
        if (config && payload.sessionId !== undefined && payload.sessionId !== config.sessionId) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.invalidRequest,
                `sessionId(${String(payload.sessionId)}) 与 config.sessionId(${config.sessionId}) 不一致。`,
            );
        }

        let session = this.sessions.get(sessionId);
        if (!session) {
            if (!config) {
                throw new EsbTcpError(
                    ESB_TCP_ERROR_CODES.sessionNotFound,
                    `会话 ${sessionId} 不存在，请先 esb_tcp_open_session。`,
                );
            }
            this.evictIfNeeded();
            session = new TcpSession(config, this.options.log);
            this.sessions.set(sessionId, session);
        } else if (config) {
            session.updateConfig(config);
        }
        return await session.send(normalizeRequest(payload.request));
    }

    private listSessions(payload: Record<string, unknown>): EsbTcpSessionInfo[] {
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
        const all = Array.from(this.sessions.values()).map((session) => session.info());
        return sessionId ? all.filter((item) => item.sessionId === sessionId) : all;
    }

    private async closeSessions(payload: Record<string, unknown>): Promise<{ closed: string[] }> {
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
        const targets = sessionId
            ? [this.sessions.get(sessionId)].filter((session): session is TcpSession => Boolean(session))
            : Array.from(this.sessions.values());
        for (const session of targets) {
            this.sessions.delete(session.sessionId);
            await session.close();
        }
        return { closed: targets.map((session) => session.sessionId) };
    }

    /** 会话数上限：优先回收空闲最久的会话，全忙则拒绝新建。 */
    private evictIfNeeded(): void {
        if (this.sessions.size < this.maxSessions) return;
        const idle = Array.from(this.sessions.values())
            .filter((session) => !session.busy)
            .sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
        if (!idle) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.invalidRequest,
                `会话数已达上限 ${this.maxSessions} 且全部忙：先 esb_tcp_close_session 释放，或调大 limits.maxSessions。`,
            );
        }
        this.sessions.delete(idle.sessionId);
        void idle.close();
        this.options.log('warn', `session.evict id=${idle.sessionId} reason=maxSessions=${this.maxSessions}`);
    }
}
