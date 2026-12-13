/**
 * DuckDB Worker 进程入口（独立进程，NDJSON over stdio）。
 *
 * 启动方式：Electron / Node 以 `ELECTRON_RUN_AS_NODE=1` 或纯 node 运行本 bundle。
 * stdout 只写协议消息；所有日志改写到 stderr，避免污染 IPC。
 */
import { createInterface } from 'node:readline';
import * as path from 'node:path';
import {
    DUCKDB_ERROR_CODES,
    DUCKDB_MAX_MESSAGE_BYTES,
    DUCKDB_PROTOCOL_VERSION,
    DuckDbToolError,
    isDuckDbClientMessage,
    type DuckDbResponse,
    type DuckDbWorkerMessage,
} from './duckdbProtocol.js';
import { DuckDbWorkerCore } from './DuckDbWorkerCore.js';
import { shouldInterruptActive } from './cancelTargeting.js';

const startedAt = Date.now();

function send(message: DuckDbWorkerMessage): void {
    try {
        process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
        // stdout 已断开，进程即将退出
    }
}

function sendLog(level: 'info' | 'warn' | 'error', message: string): void {
    process.stderr.write(`[duckdb-worker ${level}] ${message}\n`);
}

// 原生库 / 依赖可能 console.log，必须全部转向 stderr。
console.log = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(' ')}\n`);
};
console.info = console.log;
console.debug = console.log;
console.warn = console.log;

const agentSessionId = process.env.AGENT_SESSION_ID?.trim() ?? '';
const rawSessionDir = process.env.AGENT_SESSION_DIR?.trim() ?? '';
if (!agentSessionId || !rawSessionDir) {
    process.stderr.write('[duckdb-worker error] AGENT_SESSION_ID and AGENT_SESSION_DIR are required\n');
    process.exit(1);
}
const agentSessionDir = path.resolve(rawSessionDir);

const core = new DuckDbWorkerCore({ log: sendLog });
const inFlight = new Map<number, { timer?: NodeJS.Timeout }>();
/** 当前真正进入 core.handle 的请求；interrupt 是连接级，只有它才能被取消/超时打断。 */
let activeRequestId: number | null = null;
let closing = false;

function scopeError(message: { agentSessionId?: string; agentSessionDir?: string }): DuckDbToolError | undefined {
    if (!message.agentSessionId?.trim() || !message.agentSessionDir?.trim()) {
        return new DuckDbToolError(
            DUCKDB_ERROR_CODES.sessionRequired,
            '请求缺少非空 agentSessionId/agentSessionDir。',
        );
    }
    if (message.agentSessionId !== agentSessionId || path.resolve(message.agentSessionDir) !== agentSessionDir) {
        return new DuckDbToolError(
            DUCKDB_ERROR_CODES.sessionMismatch,
            `Agent session 不匹配：Worker 属于 ${agentSessionId}，请求属于 ${message.agentSessionId}。`,
        );
    }
    return undefined;
}


async function handleLine(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;
    if (Buffer.byteLength(line, 'utf8') > DUCKDB_MAX_MESSAGE_BYTES) {
        sendLog('warn', `dropped IPC message exceeding ${DUCKDB_MAX_MESSAGE_BYTES} bytes`);
        return;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        sendLog('warn', `dropped malformed IPC message: ${(error as Error).message}`);
        return;
    }

    if (!isDuckDbClientMessage(parsed)) {
        sendLog('warn', 'dropped IPC message with invalid shape');
        return;
    }

    const invalidScope = scopeError(parsed);
    if (invalidScope) {
        send({ id: parsed.id, ok: false, error: invalidScope.toPayload() });
        return;
    }

    if ('type' in parsed) {
if (parsed.type === 'cancel' && inFlight.has(parsed.id)) {
            if (shouldInterruptActive(activeRequestId, parsed.id)) {
                sendLog('info', `interrupting request #${parsed.id}`);
                core.interrupt();
            } else {
                // 目标还在排队：DuckDB 的 interrupt 是连接级，此刻调用会打断正在执行的另一条查询。
                sendLog('info', `request #${parsed.id} cancelled before start; skip interrupt`);
            }
        }
        return;
    }

    const request = parsed;
    const timeoutMs = Number(request.timeoutMs);
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
? setTimeout(() => {
            if (shouldInterruptActive(activeRequestId, request.id)) {
                sendLog('warn', `request #${request.id} (${request.op}) exceeded ${timeoutMs}ms, interrupting`);
                core.interrupt();
            } else {
                sendLog('warn', `request #${request.id} (${request.op}) exceeded ${timeoutMs}ms while queued; skip interrupt`);
            }
        }, timeoutMs)
        : undefined;
    if (timer) timer.unref?.();
    // 即使未设置 timeout 也必须登记，否则 cancel 无法 interrupt 长查询。
inFlight.set(request.id, { timer });
    activeRequestId = request.id;

    let response: DuckDbResponse;
    try {
        const payload = request.op === 'open'
            ? {
                ...(request.payload || {}),
                dbPath: path.join(agentSessionDir, '.duckdb', 'kg.duckdb'),
                agentSessionDir,
                tempDir: path.join(agentSessionDir, '.duckdb', 'tmp'),
            }
            : request.payload || {};
        const result = await core.handle(request.op, payload);
        response = {
            id: request.id,
            ok: true,
            result: request.op === 'ping' && result && typeof result === 'object'
                ? { ...result, agentSessionId, agentSessionDir }
                : result,
        };
    } catch (error) {
        const toolError = error instanceof DuckDbToolError
            ? error
            : new DuckDbToolError(
                DUCKDB_ERROR_CODES.duckdbError,
                (error as Error)?.message || String(error),
                (error as Error)?.stack,
            );
        response = { id: request.id, ok: false, error: toolError.toPayload() };
} finally {
        if (activeRequestId === request.id) activeRequestId = null;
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
    protocolVersion: DUCKDB_PROTOCOL_VERSION,
    pid: process.pid,
    agentSessionId,
    agentSessionDir,
    node: process.version,
});
