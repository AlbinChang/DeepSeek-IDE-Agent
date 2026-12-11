/**
 * 独立 Blender Worker：守护一个常驻的 bpy Python 进程，并把父进程的请求串行转发过去。
 *
 * 父进程（server/src/blender/BlenderProcessClient.ts）以 Node 子进程方式拉起本文件，
 * stdin/stdout 走 NDJSON，协议与 server/src/blender/blenderProtocol.ts 一致。
 * 本进程负责：定位 venv Python 与 bpy 脚本、按工作目录重启、超时/取消（必要时终止
 * Python）、崩溃后对未完成请求回结构化失败包、bpy 缺失时冷却并返回 BLENDER_UNAVAILABLE。
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BlenderPythonProcess } from '@/blender/BlenderPythonProcess.js';
import {
    BLENDER_ERROR_CODES,
    BLENDER_MAX_MESSAGE_BYTES,
    BLENDER_PROTOCOL_VERSION,
    BlenderToolError,
    isBlenderClientMessage,
    isBlenderPythonOperation,
    normalizeBlenderTimeout,
    type BlenderRequest,
    type BlenderWorkerMessage,
} from '@/blender/blenderProtocol.js';
import { NdjsonLineDecoder, encodeNdjsonLine } from '@/blender/ndjson.js';

/** 由 electron/scripts/build-blender-worker.mjs 注入的 bpy_worker.py 源码；未打包运行时缺省。 */
declare const __BPY_WORKER_SOURCE__: string | undefined;

const MAX_QUEUE = 8;
/** bpy 启动失败后的冷却：冷却期内直接回放上一次的结构化错误，避免反复拉起。 */
const UNAVAILABLE_COOLDOWN_MS = 30_000;

let python: BlenderPythonProcess | undefined;
let pythonWorkDir = '';
let queue: Promise<void> = Promise.resolve();
let queued = 0;
let inFlightId: number | undefined;
const cancelledIds = new Set<number>();
let unavailableUntil = 0;
let lastUnavailable: BlenderToolError | undefined;
let closing = false;

function send(message: BlenderWorkerMessage): void {
    try { process.stdout.write(encodeNdjsonLine(message)); } catch { /* pipe closed */ }
}
function sendLog(level: 'info' | 'warn' | 'error', message: string): void {
    process.stderr.write(`[blender-worker ${level}] ${message}\n`);
}
console.log = (...args: unknown[]) => { process.stderr.write(`${args.map(String).join(' ')}\n`); };
console.info = console.log;
console.debug = console.log;
console.warn = console.log;

function toToolError(error: unknown): BlenderToolError {
    if (error instanceof BlenderToolError) return error;
    return new BlenderToolError(
        BLENDER_ERROR_CODES.error,
        (error as Error)?.message || String(error),
        (error as Error)?.stack,
    );
}

function reply(id: number, result: unknown): void {
    send({ id, ok: true, result });
}
function fail(id: number, error: BlenderToolError): void {
    send({ id, ok: false, error: error.toPayload() });
}

function firstExisting(candidates: string[]): string | null {
    for (const candidate of candidates) {
        if (!candidate) continue;
        try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
    }
    return null;
}

function projectRoots(): string[] {
    return [process.env.ELECTRON_PROJECT_ROOT, process.env.PROJECT_ROOT, process.cwd()]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
}

function resolvePython(): string | null {
    const candidates: string[] = [];
    if (process.env.BLENDER_PYTHON) candidates.push(process.env.BLENDER_PYTHON);
    const bin = process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
    for (const root of projectRoots()) candidates.push(path.join(root, 'tools', 'blender-venv', bin));
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'blender-venv', bin));
    return firstExisting(candidates);
}

/** 把内嵌的 Python 源码落到临时目录（内容哈希命名），供 venv Python 直接执行。 */
function materializeScript(source: string): string | null {
    try {
        const digest = createHash('sha256').update(source).digest('hex').slice(0, 16);
        const directory = path.join(os.tmpdir(), 'web-ide-agent-blender');
        const target = path.join(directory, `bpy_worker-${digest}.py`);
        if (!fs.existsSync(target)) {
            fs.mkdirSync(directory, { recursive: true });
            const temporary = `${target}.${process.pid}.tmp`;
            try {
                fs.writeFileSync(temporary, source, 'utf8');
                fs.renameSync(temporary, target);
            } catch {
                fs.writeFileSync(target, source, 'utf8');
            }
        }
        return target;
    } catch (error) {
        sendLog('error', `无法写出内嵌 bpy 脚本：${(error as Error)?.message || String(error)}`);
        return null;
    }
}

function resolveScript(): string | null {
    const candidates: string[] = [];
    if (process.env.BLENDER_WORKER_SCRIPT) candidates.push(process.env.BLENDER_WORKER_SCRIPT);
    // 开发环境优先用仓库里的源文件，避免打进包里的内嵌副本过期。
    for (const root of projectRoots()) candidates.push(path.join(root, 'server', 'src', 'blender', 'bpy_worker.py'));
    const direct = firstExisting(candidates);
    if (direct) return direct;
    const source = typeof __BPY_WORKER_SOURCE__ === 'string' ? __BPY_WORKER_SOURCE__ : '';
    return source ? materializeScript(source) : null;
}

async function ensurePython(workDir?: string): Promise<BlenderPythonProcess> {
    const target = path.resolve(workDir || process.env.BLENDER_WORK_DIR || process.cwd());
    if (python && pythonWorkDir === target && python.isRunning()) return python;
    if (python) {
        const previous = python;
        python = undefined;
        pythonWorkDir = '';
        await previous.stop().catch(() => undefined);
    }
    const pythonPath = resolvePython();
    if (!pythonPath) {
        throw new BlenderToolError(
            BLENDER_ERROR_CODES.unavailable,
            '未找到 Blender 专用 Python（tools/blender-venv）。请先创建 venv 并安装 bpy==5.2.2，或设置 BLENDER_PYTHON。',
        );
    }
    const scriptPath = resolveScript();
    if (!scriptPath) {
        throw new BlenderToolError(
            BLENDER_ERROR_CODES.unavailable,
            '未找到 bpy Worker 脚本（server/src/blender/bpy_worker.py）。请重新构建 blenderWorker，或设置 BLENDER_WORKER_SCRIPT。',
        );
    }
    const proc = new BlenderPythonProcess({
        pythonPath,
        scriptPath,
        workDir: target,
        onLog: (level, message) => send({ type: 'log', level, message }),
    });
    python = proc;
    pythonWorkDir = target;
    try {
        await proc.start();
    } catch (error) {
        python = undefined;
        pythonWorkDir = '';
        throw error;
    }
    return proc;
}

async function discardPython(): Promise<void> {
    const current = python;
    python = undefined;
    pythonWorkDir = '';
    if (current) await current.stop().catch(() => undefined);
}

async function runRequest(request: BlenderRequest): Promise<void> {
    const { id, op } = request;
    if (!isBlenderPythonOperation(op)) {
        fail(id, new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `不支持的操作：${String(op)}`));
        return;
    }
    if (cancelledIds.delete(id)) {
        fail(id, new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。'));
        return;
    }
    if (Date.now() < unavailableUntil && lastUnavailable) {
        fail(id, lastUnavailable);
        return;
    }
    const timeoutMs = normalizeBlenderTimeout(op, request.timeoutMs);
    let proc: BlenderPythonProcess | undefined;
    try {
        const target = path.resolve(request.workDir || process.env.BLENDER_WORK_DIR || process.cwd());
        if (!(python && pythonWorkDir === target && python.isRunning())) {
            // 告知父进程即将拉起 Python（含 import bpy）：父进程只对该请求放宽一次兜底定时器
            send({ type: 'progress', id, phase: 'python-start' });
        }
        proc = await ensurePython(request.workDir);
        if (cancelledIds.delete(id)) {
            fail(id, new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。'));
            return;
        }
        inFlightId = id;
        reply(id, await proc.request(op, request.payload || {}, timeoutMs));
    } catch (error) {
        const toolError = toToolError(error);
        if (toolError.code === BLENDER_ERROR_CODES.unavailable) {
            unavailableUntil = Date.now() + UNAVAILABLE_COOLDOWN_MS;
            lastUnavailable = toolError;
        }
        if (toolError.code === BLENDER_ERROR_CODES.timeout
            || toolError.code === BLENDER_ERROR_CODES.cancelled
            || toolError.code === BLENDER_ERROR_CODES.workerExited) {
            // 超时/取消/崩溃后 Python 可能仍在退出途中：立即丢弃，下一次请求强制新进程。
            await discardPython();
        }
        fail(id, toolError);
    } finally {
        inFlightId = undefined;
    }
}

function handleCancel(id: number): void {
    if (cancelledIds.size > 64) cancelledIds.clear();
    cancelledIds.add(id);
    if (inFlightId === id) python?.cancelAll();
}

function handleRequest(request: BlenderRequest): void {
    const { id, op } = request;
    if (op === 'ping') {
        reply(id, { pong: true, pid: process.pid, pythonPid: python?.pid() ?? null });
        return;
    }
    if (op === 'shutdown') {
        reply(id, { shutdown: true });
        void shutdown(0);
        return;
    }
    if (queued >= MAX_QUEUE) {
        fail(id, new BlenderToolError(BLENDER_ERROR_CODES.busy, `Blender 请求队列已满（${MAX_QUEUE}）。`));
        return;
    }
    queued += 1;
    queue = queue
        .then(() => runRequest(request))
        .catch((error) => { fail(id, toToolError(error)); })
        .finally(() => { queued -= 1; });
}

function handleMessage(value: unknown): void {
    if (!isBlenderClientMessage(value)) {
        sendLog('warn', 'dropped IPC message with invalid shape');
        return;
    }
    if ('type' in value) {
        handleCancel(value.id);
        return;
    }
    handleRequest(value);
}

async function shutdown(code = 0): Promise<void> {
    if (closing) return;
    closing = true;
    await discardPython();
    setTimeout(() => process.exit(code), 25).unref?.();
}

process.stdout.on('error', () => { /* parent closed */ });
process.stdin.on('error', () => { void shutdown(1); });
const decoder = new NdjsonLineDecoder({ maxLineBytes: BLENDER_MAX_MESSAGE_BYTES });
process.stdin.on('data', (chunk: Buffer) => {
    for (const item of decoder.push(chunk)) {
        if (!item.ok) {
            sendLog('warn', `dropped ${item.reason} IPC line${item.raw ? `: ${item.raw.slice(0, 300)}` : ''}`);
            continue;
        }
        handleMessage(item.value);
    }
});
process.stdin.on('end', () => {
    for (const item of decoder.flush()) {
        if (item.ok) handleMessage(item.value);
    }
    void shutdown(0);
});
process.on('uncaughtException', (error) => {
    sendLog('error', `uncaughtException: ${error.stack || error.message}`);
    void shutdown(1);
});
process.on('unhandledRejection', (reason) => {
    sendLog('error', `unhandledRejection: ${String(reason)}`);
});
process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));
send({ type: 'ready', protocolVersion: BLENDER_PROTOCOL_VERSION, pid: process.pid, runtime: `node ${process.version}` });
