/**
 * 图像转换 Worker 进程入口（独立进程，NDJSON over stdio）。
 *
 * 启动方式：Electron / Node 以 `ELECTRON_RUN_AS_NODE=1` 或纯 node 运行本 bundle。
 * stdout 只写协议消息；所有日志改写到 stderr，避免污染 IPC。
 * 计算（sharp 缩放/切片/编码）只发生在本进程，调用方只负责调度。
 */
import { createInterface } from 'node:readline';
import {
    IMAGE_ERROR_CODES,
    IMAGE_MAX_MESSAGE_BYTES,
    IMAGE_PROTOCOL_VERSION,
    ImageToolError,
    isImageClientMessage,
    type ImageResponse,
    type ImageWorkerMessage,
} from './imageProtocol.js';
import { convertImageBatch } from './imageConversion.js';

const startedAt = Date.now();
const sessionId = process.env.IMAGE_SESSION_ID?.trim() || '';
const sessionDir = process.env.IMAGE_SESSION_DIR?.trim() || '';
if (!sessionId || !sessionDir) {
    throw new Error('imageWorker 需要非空 IMAGE_SESSION_ID 和 IMAGE_SESSION_DIR，禁止全局共享 worker');
}
const sessionScope = { sessionId, sessionDir };

function send(message: ImageWorkerMessage): void {
    try {
        process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
        // stdout 已断开，进程即将退出
    }
}

function sendLog(level: 'info' | 'warn' | 'error', message: string): void {
    process.stderr.write(`[image-worker ${level}] ${message}\n`);
}

// sharp / 依赖可能 console.log，必须全部转向 stderr。
console.log = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(' ')}\n`);
};
console.info = console.log;
console.debug = console.log;
console.warn = console.log;

const inFlight = new Map<number, { controller: AbortController; timer?: NodeJS.Timeout }>();
let closing = false;

async function handleLine(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;
    if (Buffer.byteLength(line, 'utf8') > IMAGE_MAX_MESSAGE_BYTES) {
        sendLog('warn', `dropped IPC message exceeding ${IMAGE_MAX_MESSAGE_BYTES} bytes`);
        return;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        sendLog('warn', `dropped malformed IPC message: ${(error as Error).message}`);
        return;
    }

    if (!isImageClientMessage(parsed)) {
        sendLog('warn', 'dropped IPC message with invalid shape');
        return;
    }

    if ('type' in parsed) {
        if (parsed.sessionId !== sessionId || parsed.sessionDir !== sessionDir) return;
        if (parsed.type === 'cancel' && inFlight.has(parsed.id)) {
            sendLog('info', `cancelling request #${parsed.id}`);
            inFlight.get(parsed.id)?.controller.abort();
        }
        return;
    }

    const request = parsed;
    if (request.sessionId !== sessionId || request.sessionDir !== sessionDir) {
        if (!('type' in request)) {
            send({
                ...sessionScope,
                id: request.id,
                ok: false,
                error: new ImageToolError(IMAGE_ERROR_CODES.invalidRequest, '图像请求 session scope 与 worker 不匹配').toPayload(),
            });
        }
        return;
    }
    if (request.op === 'ping') {
        send({ ...sessionScope, id: request.id, ok: true, result: { pong: true, pid: process.pid } });
        return;
    }
    if (request.op === 'shutdown') {
        send({ ...sessionScope, id: request.id, ok: true, result: { shutdown: true } });
        void shutdown(0);
        return;
    }
    if (request.op !== 'convert') {
        send({
            ...sessionScope,
            id: request.id,
            ok: false,
            error: new ImageToolError(IMAGE_ERROR_CODES.invalidRequest, `未知操作：${request.op}`).toPayload(),
        });
        return;
    }

    const payload = (request.payload || {}) as any;
    const controller = new AbortController();
    const timeoutMs = Number(request.timeoutMs);
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            sendLog('warn', `request #${request.id} (convert) exceeded ${timeoutMs}ms, aborting`);
            controller.abort();
        }, timeoutMs)
        : undefined;
    if (timer) timer.unref?.();
    inFlight.set(request.id, { controller, timer });

    let response: ImageResponse;
    try {
        const result = await convertImageBatch({
            inputs: Array.isArray(payload.inputs) ? payload.inputs : [],
            outputDir: String(payload.outputDir || ''),
            idPrefix: String(payload.idPrefix || 'img'),
            signal: controller.signal,
        });
        response = { ...sessionScope, id: request.id, ok: true, result };
    } catch (error) {
        const toolError = error instanceof ImageToolError
            ? error
            : new ImageToolError(
                IMAGE_ERROR_CODES.conversionFailed,
                (error as Error)?.message || String(error),
                (error as Error)?.stack,
            );
        response = { ...sessionScope, id: request.id, ok: false, error: toolError.toPayload() };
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
    // 给 abort 传播与 stdout flush 留出极短时间，然后退出。
    setTimeout(() => process.exit(code), 25).unref?.();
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
    ...sessionScope,
    type: 'ready',
    protocolVersion: IMAGE_PROTOCOL_VERSION,
    pid: process.pid,
    node: process.version,
});
