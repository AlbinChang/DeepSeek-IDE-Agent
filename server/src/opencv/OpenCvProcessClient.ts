/**
 * OpenCV 计算 Worker 进程客户端（Agent 侧唯一入口）。
 *
 * - 换脸/检测等 CPU 密集计算全部在独立子进程；本客户端只调度，不做像素运算。
 * - NDJSON over stdio；输入输出都传文件路径，不搬运 base64。
 * - 串行队列，避免多路视频任务同时抢 CPU。
 * - 取消/超时：OpenCV 与 ffmpeg 都无法原地中断，直接回收进程，下次调用自动重启
 *   （与 ImageProcessClient 同一策略，避免"取消了但 CPU 还在烧"）。
 * - 支持 progress 回调（视频逐帧进度）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';

import {
    OPENCV_ERROR_CODES,
    OPENCV_PROTOCOL_VERSION,
    OpenCvToolError,
    isOpenCvWorkerMessage,
    type OpenCvOperation,
    type OpenCvWorkerMessage,
    type OpenCvSessionScope,
} from './opencvProtocol.js';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';

export interface OpenCvProcessClientOptions {
    entryPath?: string;
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
    /** 单次请求默认超时。视频较长时要放大。 */
    requestTimeoutMs?: number;
    /** 空闲多久后自动回收 Worker（0 禁用）。 */
    idleTimeoutMs?: number;
}

export interface OpenCvCallOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (progress: { stage: string; current: number; total: number; ratio?: number }) => void;
}

interface PendingRequest {
    finish: (error?: Error, value?: unknown) => void;
    timer?: NodeJS.Timeout;
    onProgress?: OpenCvCallOptions['onProgress'];
}

const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
const DEFAULT_VIDEO_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
const READY_TIMEOUT_MS = 25_000;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_IN_WINDOW = 5;
const STOP_GRACE_MS = 800;

function normalizeScope(scope: OpenCvSessionScope): OpenCvSessionScope {
    const sessionId = scope?.sessionId?.trim() || '';
    const sessionDir = scope?.sessionDir?.trim() || '';
    if (!sessionId || !sessionDir) {
        throw new OpenCvToolError(
            OPENCV_ERROR_CODES.invalidRequest,
            'OpenCV 计算需要显式非空 sessionId 和 sessionDir，禁止默认全局 worker。',
        );
    }
    return { sessionId, sessionDir: path.resolve(sessionDir) };
}

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
}

/** 解析 worker bundle 入口；源码/测试/打包三种布局都探测。 */
export function resolveOpenCvWorkerEntry(explicit?: string): string | null {
    const candidates: string[] = [];
    if (explicit) candidates.push(explicit);
    if (process.env.OPENCV_WORKER_ENTRY) candidates.push(process.env.OPENCV_WORKER_ENTRY);
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'workers', 'opencv4Worker.cjs'));
    const roots = [process.env.ELECTRON_PROJECT_ROOT, PROJECT_ROOT, process.cwd()]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
    for (const root of roots) {
        candidates.push(
            path.join(root, 'electron', 'dist', 'workers', 'opencv4Worker.cjs'),
            path.join(root, 'dist', 'workers', 'opencv4Worker.cjs'),
            path.join(root, 'resources', 'workers', 'opencv4Worker.cjs'),
        );
    }
    for (const candidate of candidates) {
        try {
            if (candidate && fs.existsSync(candidate)) return candidate;
        } catch {
            // try next
        }
    }
    return null;
}

export class OpenCvProcessClient {
    private static readonly instances = new Map<string, OpenCvProcessClient>();

    private readonly scope: OpenCvSessionScope;
    private readonly options: Required<Pick<OpenCvProcessClientOptions, 'requestTimeoutMs' | 'idleTimeoutMs'>> &
        Pick<OpenCvProcessClientOptions, 'entryPath' | 'nodePath' | 'env'>;

    private child?: ChildProcessWithoutNullStreams;
    private startPromise?: Promise<void>;
    private stopPromise?: Promise<void>;
    private stopping = false;
    private restarts: number[] = [];
    private sequence = 0;
    private readonly pending = new Map<number, PendingRequest>();
    private queue: Promise<unknown> = Promise.resolve();
    private stderrTail = '';
    private idleTimer?: NodeJS.Timeout;

    public static getInstance(scope: OpenCvSessionScope, options: OpenCvProcessClientOptions = {}): OpenCvProcessClient {
        const normalized = normalizeScope(scope);
        const key = `${normalized.sessionId}\u0000${normalized.sessionDir}`;
        let client = OpenCvProcessClient.instances.get(key);
        if (!client) {
            client = new OpenCvProcessClient(normalized, options);
            OpenCvProcessClient.instances.set(key, client);
        }
        return client;
    }

    public static async shutdownAll(): Promise<void> {
        const clients = [...OpenCvProcessClient.instances.values()];
        OpenCvProcessClient.instances.clear();
        await Promise.allSettled(clients.map((client) => client.shutdown()));
    }

    constructor(scope: OpenCvSessionScope, options: OpenCvProcessClientOptions = {}) {
        this.scope = normalizeScope(scope);
        this.options = {
            requestTimeoutMs: options.requestTimeoutMs
                ?? readEnvInt('OPENCV_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS, 5_000, 3_600_000),
            idleTimeoutMs: options.idleTimeoutMs
                ?? readEnvInt('OPENCV_WORKER_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0, 3_600_000),
            entryPath: options.entryPath,
            nodePath: options.nodePath,
            env: options.env,
        };
    }

    /** 调度一次 OpenCV 计算；串行执行，失败不污染后续队列。 */
    public async call(op: OpenCvOperation, payload: Record<string, unknown> = {}, options: OpenCvCallOptions = {}): Promise<unknown> {
        const run = this.queue.then(() => this.callLocked(op, payload, options));
        this.queue = run.catch(() => undefined);
        return run;
    }

    public async probe(options: OpenCvCallOptions = {}): Promise<unknown> {
        return this.call('probe', {}, options);
    }

    public async shutdown(): Promise<void> {
        await this.stop();
    }

    public isRunning(): boolean {
        return Boolean(this.child && !this.child.killed);
    }

    public currentPid(): number | undefined {
        return this.child?.pid;
    }

    private async callLocked(op: OpenCvOperation, payload: Record<string, unknown>, options: OpenCvCallOptions): Promise<unknown> {
        this.cancelIdleTimer();
        if (options.signal?.aborted) {
            throw new OpenCvToolError(OPENCV_ERROR_CODES.cancelled, 'OpenCV 任务已被取消。');
        }
        try {
            await this.ensureStarted();
            const timeout = options.timeoutMs
                ?? (op === 'swap_video' ? DEFAULT_VIDEO_TIMEOUT_MS : this.options.requestTimeoutMs);
            return await this.send(op, payload, timeout, options);
        } finally {
            this.scheduleIdleStop();
        }
    }

    private async ensureStarted(): Promise<void> {
        if (this.stopPromise) await this.stopPromise;
        if (this.child && this.startPromise) {
            await this.startPromise;
            return;
        }
        if (!this.startPromise) {
            this.startPromise = this.start().catch((error) => {
                this.startPromise = undefined;
                throw error;
            });
        }
        await this.startPromise;
    }

    private async start(): Promise<void> {
        this.stopping = false;
        const now = Date.now();
        this.restarts = this.restarts.filter((timestamp) => now - timestamp < RESTART_WINDOW_MS);
        if (this.restarts.length >= MAX_RESTARTS_IN_WINDOW) {
            throw new OpenCvToolError(
                OPENCV_ERROR_CODES.workerUnavailable,
                `OpenCV Worker 在 ${RESTART_WINDOW_MS / 1000}s 内崩溃 ${this.restarts.length} 次，已暂停重启。`,
                this.stderrTail.slice(-2000),
            );
        }

        const entry = resolveOpenCvWorkerEntry(this.options.entryPath);
        if (!entry) {
            throw new OpenCvToolError(
                OPENCV_ERROR_CODES.workerUnavailable,
                '未找到 opencv4Worker 入口。请先运行 `pnpm --dir electron run build:opencv-worker`，'
                + '或设置 OPENCV_WORKER_ENTRY。',
            );
        }

        const execPath = this.options.nodePath || process.env.OPENCV_NODE_PATH || process.execPath;
        const isElectronRuntime = Boolean((process.versions as any).electron);
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(this.options.env || {}),
            ...(isElectronRuntime ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
            AGENT_SESSION_ID: this.scope.sessionId,
            AGENT_SESSION_DIR: this.scope.sessionDir,
            OPENCV_SESSION_ID: this.scope.sessionId,
            OPENCV_SESSION_DIR: this.scope.sessionDir,
        };

        const child = spawn(execPath, [entry], {
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        }) as ChildProcessWithoutNullStreams;
        this.child = child;
        this.stderrTail = '';

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string | Buffer) => {
            this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-8000);
        });
        child.on('error', (error) => {
            this.stderrTail = `${this.stderrTail}\nspawn error: ${error.message}`.slice(-8000);
        });

        const ready = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new OpenCvToolError(
                    OPENCV_ERROR_CODES.workerUnavailable,
                    `OpenCV Worker 启动超时（${READY_TIMEOUT_MS}ms）。`,
                    this.stderrTail.slice(-2000),
                ));
            }, READY_TIMEOUT_MS);
            timer.unref?.();

            const lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
            lineReader.on('line', (line) => {
                const parsed = this.parseMessage(line);
                if (!parsed) return;
                if ('type' in parsed && parsed.type === 'ready') {
                    if (parsed.sessionId !== this.scope.sessionId || parsed.sessionDir !== this.scope.sessionDir) {
                        clearTimeout(timer);
                        reject(new OpenCvToolError(OPENCV_ERROR_CODES.workerUnavailable,
                            `OpenCV Worker session 不匹配：${parsed.sessionId} != ${this.scope.sessionId}。`));
                        return;
                    }
                    if (parsed.protocolVersion !== OPENCV_PROTOCOL_VERSION) {
                        clearTimeout(timer);
                        reject(new OpenCvToolError(OPENCV_ERROR_CODES.workerUnavailable,
                            `OpenCV Worker 协议版本不匹配：${parsed.protocolVersion} != ${OPENCV_PROTOCOL_VERSION}。`));
                        return;
                    }
                    clearTimeout(timer);
                    resolve();
                    return;
                }
                if ('type' in parsed && parsed.type === 'log') {
                    this.stderrTail = `${this.stderrTail}${parsed.message}\n`.slice(-8000);
                    return;
                }
                if ('type' in parsed && parsed.type === 'progress') {
                    this.handleProgress(parsed);
                    return;
                }
                this.handleResponse(parsed);
            });
            lineReader.on('close', () => {
                clearTimeout(timer);
                reject(new OpenCvToolError(OPENCV_ERROR_CODES.workerExited,
                    'OpenCV Worker 在就绪前退出。', this.stderrTail.slice(-2000)));
            });
        });

        child.once('exit', (code) => {
            if (!this.stopping) this.restarts.push(Date.now());
            const detail = this.stderrTail.slice(-2000);
            this.child = undefined;
            this.startPromise = undefined;
            this.rejectAll(new OpenCvToolError(OPENCV_ERROR_CODES.workerExited,
                `OpenCV Worker 退出（code=${code ?? 'null'}）。下次调用会自动重启。`, detail));
        });

        try {
            await ready;
        } catch (error) {
            try {
                child.kill();
            } catch {
                // ignore
            }
            throw error;
        }
    }

    private async stop(): Promise<void> {
        if (this.stopPromise) return this.stopPromise;
        const child = this.child;
        if (!child) return;
        this.stopping = true;
        this.stopPromise = (async () => {
            try {
                child.kill();
            } catch {
                // ignore
            }
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    try {
                        (child as any).kill('SIGKILL');
                    } catch {
                        // ignore
                    }
                    resolve();
                }, STOP_GRACE_MS);
                timer.unref?.();
                child.once('exit', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        })().finally(() => {
            this.stopPromise = undefined;
        });
        return this.stopPromise;
    }

    private cancelIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
    }

    private scheduleIdleStop(): void {
        this.cancelIdleTimer();
        if (!this.options.idleTimeoutMs || this.options.idleTimeoutMs <= 0) return;
        const timer = setTimeout(() => {
            if (this.idleTimer === timer) this.idleTimer = undefined;
            void this.stop();
        }, this.options.idleTimeoutMs);
        timer.unref?.();
        this.idleTimer = timer;
    }

    private send(
        op: OpenCvOperation,
        payload: Record<string, unknown>,
        timeoutMs: number,
        options: OpenCvCallOptions,
    ): Promise<unknown> {
        const child = this.child;
        if (!child) {
            return Promise.reject(new OpenCvToolError(OPENCV_ERROR_CODES.workerUnavailable, 'OpenCV Worker 未运行。'));
        }
        const id = ++this.sequence;
        return new Promise<unknown>((resolve, reject) => {
            const finish = (error?: Error, value?: unknown) => {
                if (entry.timer) clearTimeout(entry.timer);
                this.pending.delete(id);
                if (options.signal) options.signal.removeEventListener('abort', onAbort);
                if (error) reject(error);
                else resolve(value);
            };
            const onAbort = () => {
                this.write({ type: 'cancel', id });
                finish(new OpenCvToolError(OPENCV_ERROR_CODES.cancelled, 'OpenCV 任务已被取消。'));
                // OpenCV/ffmpeg 不可原地中断，回收进程确保 CPU 真正停下。
                void this.stop();
            };
            const entry: PendingRequest = { finish, onProgress: options.onProgress };
            if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });
            entry.timer = setTimeout(() => {
                this.write({ type: 'cancel', id });
                finish(new OpenCvToolError(OPENCV_ERROR_CODES.workerTimeout,
                    `OpenCV 任务超时（${Math.round(timeoutMs / 1000)}s）。`));
                void this.stop();
            }, timeoutMs);
            entry.timer.unref?.();
            this.pending.set(id, entry);

            const written = this.write({ id, op, payload, timeoutMs });
            if (!written) {
                finish(new OpenCvToolError(OPENCV_ERROR_CODES.workerExited,
                    'OpenCV Worker 管道已关闭。', this.stderrTail.slice(-2000)));
            }
        });
    }

    private write(message: Record<string, unknown>): boolean {
        const child = this.child;
        if (!child || child.stdin.destroyed) return false;
        try {
            child.stdin.write(`${JSON.stringify({ ...this.scope, ...message })}\n`);
            return true;
        } catch {
            return false;
        }
    }

    private parseMessage(line: string): OpenCvWorkerMessage | null {
        const text = line.trim();
        if (!text) return null;
        try {
            const parsed = JSON.parse(text);
            return isOpenCvWorkerMessage(parsed) ? parsed : null;
        } catch {
            this.stderrTail = `${this.stderrTail}${text}\n`.slice(-8000);
            return null;
        }
    }

    private handleProgress(message: any): void {
        if (message.sessionId !== this.scope.sessionId || message.sessionDir !== this.scope.sessionDir) return;
        const entry = this.pending.get(message.id);
        if (!entry?.onProgress) return;
        try {
            entry.onProgress({
                stage: String(message.stage),
                current: Number(message.current) || 0,
                total: Number(message.total) || 0,
                ratio: typeof message.ratio === 'number' ? message.ratio : undefined,
            });
        } catch {
            // 进度回调异常不能打断主流程
        }
    }

    private handleResponse(message: any): void {
        if (message.sessionId !== this.scope.sessionId || message.sessionDir !== this.scope.sessionDir) return;
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.ok) {
            entry.finish(undefined, message.result);
            return;
        }
        entry.finish(new OpenCvToolError(
            message.error?.code || OPENCV_ERROR_CODES.swapFailed,
            message.error?.message || 'OpenCV 任务失败。',
            message.error?.detail ? String(message.error.detail) : undefined,
        ));
    }

    private rejectAll(error: OpenCvToolError): void {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) {
            entry.finish(error);
        }
    }
}