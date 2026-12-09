/**
 * ESB TCP Worker 进程入口（独立进程，NDJSON over stdio）。
 *
 * 启动方式：Electron / Node 以 `ELECTRON_RUN_AS_NODE=1` 或纯 node 运行本 bundle。
 * stdout 只写协议消息；所有日志改写到 stderr，避免污染 IPC。
 */
import { createInterface } from 'node:readline';
import * as path from 'node:path';
import {
    ESB_TCP_ERROR_CODES,
    ESB_TCP_MAX_MESSAGE_BYTES,
    ESB_TCP_PROTOCOL_VERSION,
    EsbTcpError,
    isEsbTcpClientMessage,
    type EsbTcpRequest,
    type EsbTcpResponse,
    type EsbTcpWorkerMessage,
} from './esbTcpProtocol.js';
import { EsbTcpWorkerCore } from './EsbTcpWorkerCore.js';

const startedAt = Date.now();

function send(message: EsbTcpWorkerMessage): void {
    try {
        process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
        // stdout 已断开，进程即将退出
    }
}

function sendLog(level: 'info' | 'warn' | 'error', message: string): void {
    process.stderr.write(`[esb-tcp-worker ${level}] ${message}\n`);
}

// 依赖可能 console.log，必须全部转向 stderr。
console.log = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(' ')}\n`);
};
console.info = console.log;
console.debug = console.log;
console.warn = console.log;

const agentSessionId = process.env.AGENT_SESSION_ID?.trim() ?? '';
const rawSessionDir = process.env.AGENT_SESSION_DIR?.trim() ?? '';
if (!agentSessionId || !rawSessionDir) {
    process.stderr.write('[esb-tcp-worker error] AGENT_SESSION_ID and AGENT_SESSION_DIR are required\n');
    process.exit(1);
}
const agentSessionDir = path.resolve(rawSessionDir);

const maxSessions = Number(process.env.ESB_TCP_MAX_SESSIONS);
const core = new EsbTcpWorkerCore({
    log: sendLog,
    maxSessions: Number.isFinite(maxSessions) && maxSessions >= 1 ? Math.trunc(maxSessions) : undefined,
});
const inFlight = new Map<number, { timer?: NodeJS.Timeout; sessionId?: string }>();
let closing = false;

function scopeError(message: { agentSessionId?: string; agentSessionDir?: string }): EsbTcpError | undefined {
    if (!message.agentSessionId?.trim() || !message.agentSessionDir?.trim()) {
        return new EsbTcpError(ESB_TCP_ERROR_CODES.agentSessionRequired, '请求缺少非空 agentSessionId/agentSessionDir。');
    }
    if (message.agentSessionId !== agentSessionId || path.resolve(message.agentSessionDir) !== agentSessionDir) {
        return new EsbTcpError(
            ESB_TCP_ERROR_CODES.agentSessionMismatch,
            `Agent session 不匹配：Worker 属于 ${agentSessionId}，请求属于 ${message.agentSessionId}。`,
        );
    }
    return undefined;
}


/** 取消/超时只中断对应会话，避免误伤同进程内的其他 TCP 会话。 */
function sessionIdOf(request: EsbTcpRequest): string | undefined {
    const payload = request.payload ?? {};
    if (request.op === 'session.send') {
        return typeof payload.sessionId === 'string' ? payload.sessionId : undefined;
    }
    if (request.op === 'session.open') {
        const config = payload.config;
        if (config && typeof config === 'object') {
            const value = (config as Record<string, unknown>).sessionId;
            return typeof value === 'string' ? value : undefined;
        }
    }
    return undefined;
}

async function handleLine(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;

    if (Buffer.byteLength(text, 'utf8') > ESB_TCP_MAX_MESSAGE_BYTES) {
        sendLog('warn', 'dropped IPC message exceeding size limit');
        return;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        sendLog('warn', `dropped malformed IPC message: ${(error as Error).message}`);
        return;
    }

    if (!isEsbTcpClientMessage(parsed)) {
        sendLog('warn', 'dropped IPC message with invalid shape');
        return;
    }

    const invalidScope = scopeError(parsed);
    if (invalidScope) {
        send({ id: parsed.id, ok: false, error: invalidScope.toPayload() });
        return;
    }

    if ('type' in parsed) {
        const entry = inFlight.get(parsed.id);
        if (entry) {
            sendLog('info', `cancelling request #${parsed.id}${entry.sessionId ? ` session=${entry.sessionId}` : ''}`);
            core.interrupt(entry.sessionId);
        }
        return;
    }

    const request = parsed;
    const timeoutMs = Number(request.timeoutMs);
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            sendLog('warn', `request #${request.id} (${request.op}) exceeded ${timeoutMs}ms, interrupting`);
            core.interrupt(sessionIdOf(request));
        }, timeoutMs)
        : undefined;
    if (timer) timer.unref?.();
    const sessionId = sessionIdOf(request);
    if (timer) inFlight.set(request.id, { timer, sessionId });

    let response: EsbTcpResponse;
    try {
        const result = await core.handle(request.op, request.payload || {});
        response = {
            id: request.id,
            ok: true,
            result: request.op === 'ping' && result && typeof result === 'object'
                ? { ...result, agentSessionId, agentSessionDir }
                : result,
        };
    } catch (error) {
        const toolError = error instanceof EsbTcpError
            ? error
            : new EsbTcpError(
                ESB_TCP_ERROR_CODES.readTimeout,
                (error as Error)?.message || String(error),
                { detail: (error as Error)?.stack },
            );
        response = { id: request.id, ok: false, error: toolError.toPayload() };
    } finally {
        const entry = inFlight.get(request.id);
        if (entry?.timer) clearTimeout(entry.timer);
        inFlight.delete(request.id);
    }
    send(response);
}

async function shutdown(code = 0): Promise<void> {
    if (closing) return;
    closing = true;
    for (const entry of inFlight.values()) {
        if (entry.timer) clearTimeout(entry.timer);
    }
    inFlight.clear();
    await core.close().catch(() => undefined);
    process.exit(code);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    void handleLine(line);
});
rl.on('close', () => {
    sendLog('info', `stdin closed after ${Date.now() - startedAt}ms, shutting down`);
    void shutdown(0);
});

process.on('uncaughtException', (error) => {
    sendLog('error', `uncaughtException: ${error.stack || error.message}`);
    void shutdown(1);
});
process.on('unhandledRejection', (reason) => {
    sendLog('error', `unhandledRejection: ${String(reason)}`);
    void shutdown(1);
});
process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));

send({
    type: 'ready',
    protocolVersion: ESB_TCP_PROTOCOL_VERSION,
    pid: process.pid,
    agentSessionId,
    agentSessionDir,
    node: process.version,
});
