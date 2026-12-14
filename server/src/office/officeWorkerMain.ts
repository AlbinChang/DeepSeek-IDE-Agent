/** 独立 Office Worker：stdout 仅传 NDJSON，所有 OfficeTools/OfficeCLI 执行留在本进程。 */
import { createInterface } from 'node:readline';
import * as path from 'node:path';
import { OfficeTools } from '@/tools/OfficeTools.js';
import { OfficeCliService } from '@/services/OfficeCliService.js';
import {
    OFFICE_ERROR_CODES,
    OFFICE_MAX_MESSAGE_BYTES,
    OFFICE_PROTOCOL_VERSION,
    OFFICE_TOOL_NAMES,
    OfficeToolError,
    isOfficeClientMessage,
    type OfficeExecutePayload,
    type OfficeResponse,
    type OfficeWorkerMessage,
} from './officeProtocol.js';

const expectedSessionId = String(process.env.AGENT_SESSION_ID || '').trim();
const expectedSessionDir = String(process.env.AGENT_SESSION_DIR || '').trim();
const inFlight = new Map<number, { controller: AbortController; timer?: NodeJS.Timeout }>();
let closing = false;
let cachedTools: { workspaceRoot: string; tools: OfficeTools } | undefined;

function send(message: OfficeWorkerMessage): void {
    try { process.stdout.write(`${JSON.stringify(message)}\n`); } catch { /* pipe closed */ }
}
function sendLog(level: 'info' | 'warn' | 'error', message: string): void {
    process.stderr.write(`[office-worker ${level}] ${message}\n`);
}
console.log = (...args: unknown[]) => { process.stderr.write(`${args.map(String).join(' ')}\n`); };
console.info = console.log;
console.debug = console.log;
console.warn = console.log;

function assertSession(value: { sessionId?: string; sessionDir?: string } | undefined): void {
    if (!expectedSessionId || !expectedSessionDir || value?.sessionId !== expectedSessionId
        || path.resolve(value?.sessionDir || '') !== path.resolve(expectedSessionDir)) {
        throw new OfficeToolError(OFFICE_ERROR_CODES.sessionMismatch, 'Office 请求不属于当前 office worker 会话。');
    }
}

function rejectSessionMismatch(id: number): void {
    const error = new OfficeToolError(OFFICE_ERROR_CODES.sessionMismatch, 'Office 控制帧不属于当前 office worker 会话。');
    send({ id, ok: false, error: error.toPayload() });
}

function assertPayload(value: OfficeExecutePayload): void {
    assertSession(value);
    if (!value.workspaceRoot?.trim() || !OFFICE_TOOL_NAMES.includes(value.toolName)
        || !value.params || typeof value.params !== 'object' || Array.isArray(value.params)) {
        throw new OfficeToolError(OFFICE_ERROR_CODES.invalidRequest, 'Office 请求缺少有效的 workspaceRoot、toolName 或 params。');
    }
}

async function executeOffice(payload: OfficeExecutePayload, signal: AbortSignal): Promise<string> {
    assertPayload(payload);
    if (process.env.OFFICE_WORKER_TEST_CRASH === '1') process.exit(42);
    const delay = Number(process.env.OFFICE_WORKER_TEST_DELAY_MS || 0);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (signal.aborted) throw new OfficeToolError(OFFICE_ERROR_CODES.cancelled, 'Office 工具调用已取消。');
    if (process.env.OFFICE_WORKER_TEST_LARGE_UNICODE === '1') return '汉'.repeat(40_000);
    if (process.env.OFFICE_WORKER_TEST_FAKE === '1') {
        return JSON.stringify({
            fake: true,
            sessionId: payload.sessionId,
            toolName: payload.toolName,
            workspaceRoot: payload.workspaceRoot,
            params: payload.params,
        });
    }
    const workspaceRoot = path.resolve(payload.workspaceRoot);
    if (!cachedTools || cachedTools.workspaceRoot !== workspaceRoot) {
        cachedTools = {
            workspaceRoot,
            tools: new OfficeTools(workspaceRoot, {
                sessionId: expectedSessionId,
                sessionDir: expectedSessionDir,
            }),
        };
    }
    return cachedTools.tools.execute(payload.toolName, payload.params, signal);
}

async function handleLine(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;
    if (Buffer.byteLength(line, 'utf8') > OFFICE_MAX_MESSAGE_BYTES) {
        sendLog('warn', 'dropped oversized IPC message');
        return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (error) {
        sendLog('warn', `dropped malformed IPC message: ${(error as Error).message}`);
        return;
    }
    if (!isOfficeClientMessage(parsed)) {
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
    const payload = (request.payload || {}) as unknown as OfficeExecutePayload;
    const controller = new AbortController();
    const timeoutMs = Number(request.timeoutMs);
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    timer?.unref?.();
    inFlight.set(request.id, { controller, timer });
    let response: OfficeResponse;
    try {
        const result = await executeOffice(payload, controller.signal);
        response = { id: request.id, ok: true, result };
    } catch (error) {
        const toolError = error instanceof OfficeToolError ? error : new OfficeToolError(
            OFFICE_ERROR_CODES.executionFailed,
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
    await OfficeCliService.getInstance().dispose().catch(() => undefined);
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
send({ type: 'ready', protocolVersion: OFFICE_PROTOCOL_VERSION, pid: process.pid, node: process.version, sessionId: expectedSessionId });
