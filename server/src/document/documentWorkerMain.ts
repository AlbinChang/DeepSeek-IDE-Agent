/** 独立文档转换 Worker：stdout 仅传 NDJSON，所有 docling 计算留在本进程。 */
import { createInterface } from 'node:readline';
import * as path from 'node:path';
import {
    DOCUMENT_ERROR_CODES,
    DOCUMENT_MAX_MESSAGE_BYTES,
    DOCUMENT_PROTOCOL_VERSION,
    DocumentToolError,
    isDocumentClientMessage,
    type DocumentConvertPayload,
    type DocumentResponse,
    type DocumentWorkerMessage,
} from './documentProtocol.js';
import { convertDocumentToMarkdown } from './documentConversion.js';

const expectedSessionId = String(process.env.AGENT_SESSION_ID || '').trim();
const expectedSessionDir = String(process.env.AGENT_SESSION_DIR || '').trim();
const inFlight = new Map<number, { controller: AbortController; timer?: NodeJS.Timeout }>();
let closing = false;

function send(message: DocumentWorkerMessage): void {
    try { process.stdout.write(`${JSON.stringify(message)}\n`); } catch { /* pipe closed */ }
}
function sendLog(level: 'info' | 'warn' | 'error', message: string): void {
    process.stderr.write(`[document-worker ${level}] ${message}\n`);
}
console.log = (...args: unknown[]) => { process.stderr.write(`${args.map(String).join(' ')}\n`); };
console.info = console.log;
console.debug = console.log;
console.warn = console.log;

function assertSession(
    payload: { sessionId?: string; sessionDir?: string } | undefined,
    message = '请求不属于当前 document worker 会话。',
): void {
    if (!expectedSessionId || !expectedSessionDir || payload?.sessionId !== expectedSessionId
        || path.resolve(payload?.sessionDir || '') !== path.resolve(expectedSessionDir)) {
        throw new DocumentToolError(DOCUMENT_ERROR_CODES.sessionMismatch, message);
    }
}

function rejectSessionMismatch(id: number): void {
    const error = new DocumentToolError(DOCUMENT_ERROR_CODES.sessionMismatch, '控制帧不属于当前 document worker 会话。');
    send({ id, ok: false, error: error.toPayload() });
}

async function handleLine(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;
    if (Buffer.byteLength(line, 'utf8') > DOCUMENT_MAX_MESSAGE_BYTES) {
        sendLog('warn', 'dropped oversized IPC message');
        return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (error) {
        sendLog('warn', `dropped malformed IPC message: ${(error as Error).message}`);
        return;
    }
    if (!isDocumentClientMessage(parsed)) {
        sendLog('warn', 'dropped IPC message with invalid shape');
        return;
    }
    if ('type' in parsed) {
        if (parsed.type === 'cancel') {
            try { assertSession(parsed); } catch { rejectSessionMismatch(parsed.id); return; }
            inFlight.get(parsed.id)?.controller.abort();
        }
        return;
    }
    const request = parsed;
    if (request.op === 'ping' || request.op === 'shutdown') {
        try { assertSession(request); } catch { rejectSessionMismatch(request.id); return; }
    }
    if (request.op === 'ping') {
        send({ id: request.id, ok: true, result: { pong: true, pid: process.pid, sessionId: expectedSessionId } });
        return;
    }
    if (request.op === 'shutdown') {
        send({ id: request.id, ok: true, result: { shutdown: true } });
        void shutdown(0);
        return;
    }
    const payload = (request.payload || {}) as unknown as DocumentConvertPayload;
    const controller = new AbortController();
    const timeoutMs = Number(request.timeoutMs);
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    timer?.unref?.();
    inFlight.set(request.id, { controller, timer });
    let response: DocumentResponse;
    try {
        assertSession(payload, '转换请求不属于当前 document worker 会话。');
        if (process.env.DOCUMENT_WORKER_TEST_CRASH === '1') process.exit(42);
        const delay = Number(process.env.DOCUMENT_WORKER_TEST_DELAY_MS || 0);
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        const result = await convertDocumentToMarkdown({
            ...payload, timeoutMs, signal: controller.signal,
        });
        response = { id: request.id, ok: true, result };
    } catch (error) {
        const toolError = error instanceof DocumentToolError ? error : new DocumentToolError(
            DOCUMENT_ERROR_CODES.conversionFailed,
            (error as Error)?.message || String(error),
            (error as Error)?.stack,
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
        entry.controller.abort();
        if (entry.timer) clearTimeout(entry.timer);
    }
    inFlight.clear();
    setTimeout(() => process.exit(code), 25).unref?.();
}

if (!expectedSessionId || !expectedSessionDir) {
    sendLog('error', 'AGENT_SESSION_ID and AGENT_SESSION_DIR are required');
    process.exit(1);
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => { void handleLine(line); });
rl.on('close', () => void shutdown(0));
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
send({ type: 'ready', protocolVersion: DOCUMENT_PROTOCOL_VERSION, pid: process.pid, node: process.version, sessionId: expectedSessionId });
