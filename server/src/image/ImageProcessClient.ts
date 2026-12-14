/**
 * 图像转换 Worker 进程客户端（Agent 侧唯一入口）。
 *
 * - 转换计算全部发生在独立子进程；本客户端只负责调度，不做任何图像计算。
 * - Worker 无状态（不像 PG 有连接），因此一个懒启动的进程服务全部请求，串行队列执行。
 * - 请求/响应走 NDJSON over stdio；大图像数据不走协议——输入输出都传文件路径。
 * - 取消：sharp 无法原地中断，取消/超时后直接回收进程，下次调用自动重启。
 * - 崩溃自动重启（窗口限流）；空闲一段时间后自动回收内存。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import {
    IMAGE_ERROR_CODES,
    IMAGE_PROTOCOL_VERSION,
    ImageToolError,
    isImageWorkerMessage,
    type ImageWorkerMessage,
    type ImageSessionScope,
} from './imageProtocol.js';
import type { ConvertBatchResult } from './imageConversion.js';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';

export interface ImageProcessClientOptions {
    entryPath?: string;
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
    /** 单次转换默认超时。 */
    convertTimeoutMs?: number;
    /** 空闲多久后自动回收 Worker（0 禁用）。 */
    idleTimeoutMs?: number;
}

export interface ImageConvertOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

interface PendingRequest {
    finish: (error?: Error, value?: unknown) => void;
    timer?: NodeJS.Timeout;
}

const DEFAULT_CONVERT_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const READY_TIMEOUT_MS = 20_000;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_IN_WINDOW = 5;
const STOP_GRACE_MS = 800;

function normalizeImageSessionScope(scope: ImageSessionScope): ImageSessionScope {
    const sessionId = scope?.sessionId?.trim() || '';
    const sessionDir = scope?.sessionDir?.trim() || '';
    if (!sessionId || !sessionDir) {
        throw new ImageToolError(
            IMAGE_ERROR_CODES.invalidRequest,
            '图像转换需要显式非空 sessionId 和 sessionDir，生产环境禁止默认全局 worker。',
        );
    }
    return { sessionId, sessionDir: path.resolve(sessionDir) };
}

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
}

/** 解析图像 worker bundle 入口；测试/打包环境路径不同，逐个候选探测。 */
export function resolveWorkerEntry(explicit?: string): string | null {
    const candidates: string[] = [];
    if (explicit) candidates.push(explicit);
    if (process.env.IMAGE_WORKER_ENTRY) candidates.push(process.env.IMAGE_WORKER_ENTRY);
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'workers', 'imageWorker.cjs'));
    const roots = [
        process.env.ELECTRON_PROJECT_ROOT,
        PROJECT_ROOT,
        process.cwd(),
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
    for (const root of roots) {
        candidates.push(
            path.join(root, 'electron', 'dist', 'workers', 'imageWorker.cjs'),
            path.join(root, 'dist', 'workers', 'imageWorker.cjs'),
            path.join(root, 'resources', 'workers', 'imageWorker.cjs'),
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

export class ImageProcessClient {
    private static readonly instances = new Map<string, ImageProcessClient>();

    private readonly scope: ImageSessionScope;
    private readonly options: Required<Pick<ImageProcessClientOptions, 'convertTimeoutMs' | 'idleTimeoutMs'>> &
        Pick<ImageProcessClientOptions, 'entryPath' | 'nodePath' | 'env'>;

    private child?: ChildProcessWithoutNullStreams;
    private startPromise?: Promise<void>;
    private stopPromise?: Promise<void>;
    private stopping = false;
    private restarts: number[] = [];
    private sequence = 0;
    private readonly pending = new Map<number, PendingRequest>();
    /** 串行队列：同一时刻只跑一批转换，避免内存尖峰。 */
    private queue: Promise<unknown> = Promise.resolve();
    private stderrTail = '';
    private idleTimer?: NodeJS.Timeout;
    private startedAtValue?: number;

    public static getInstance(scope: ImageSessionScope, options: ImageProcessClientOptions = {}): ImageProcessClient {
        const normalized = normalizeImageSessionScope(scope);
        const key = `${normalized.sessionId}\u0000${normalized.sessionDir}`;
        let client = ImageProcessClient.instances.get(key);
        if (!client) {
            client = new ImageProcessClient(normalized, options);
            ImageProcessClient.instances.set(key, client);
        }
        return client;
    }

    public static async shutdownAll(): Promise<void> {
        const clients = [...ImageProcessClient.instances.values()];
        ImageProcessClient.instances.clear();
        await Promise.allSettled(clients.map((client) => client.shutdown()));
    }

    constructor(scope: ImageSessionScope, options: ImageProcessClientOptions = {}) {
        this.scope = normalizeImageSessionScope(scope);
        this.options = {
            convertTimeoutMs: options.convertTimeoutMs
                ?? readEnvInt('IMAGE_CONVERT_TIMEOUT_MS', DEFAULT_CONVERT_TIMEOUT_MS, 5_000, 600_000),
            idleTimeoutMs: options.idleTimeoutMs
                ?? readEnvInt('IMAGE_WORKER_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0, 3_600_000),
            entryPath: options.entryPath,
            nodePath: options.nodePath,
            env: options.env,
        };
    }

    /** 转换一批图片；输入输出均为文件路径。失败抛出 ImageToolError。 */
    public async convert(
        payload: { inputs: { path: string; origin?: string }[]; outputDir: string; idPrefix: string },
        options: ImageConvertOptions = {},
    ): Promise<ConvertBatchResult> {
        const run = this.queue.then(() => this.convertLocked(payload, options));
        // 队列尾指针必须吞掉错误，否则一次失败会毒化后续所有请求。
        this.queue = run.catch(() => undefined);
        return run;
    }

    private async convertLocked(
        payload: { inputs: { path: string; origin?: string }[]; outputDir: string; idPrefix: string },
        options: ImageConvertOptions,
    ): Promise<ConvertBatchResult> {
        this.cancelIdleTimer();
        if (options.signal?.aborted) {
            throw new ImageToolError(IMAGE_ERROR_CODES.cancelled, '图像转换已被取消。');
        }
        try {
            await this.ensureStarted();
            const result = await this.send('convert', payload as unknown as Record<string, unknown>,
                options.timeoutMs ?? this.options.convertTimeoutMs, options.signal);
            return result as ConvertBatchResult;
        } finally {
            this.scheduleIdleStop();
        }
    }

    /** 主动关闭（测试与工作区清理用）。 */
    public async shutdown(): Promise<void> {
        await this.stop();
    }

    public isRunning(): boolean {
        return Boolean(this.child && !this.child.killed);
    }

    public currentPid(): number | undefined {
        return this.child?.pid;
    }

    // ---- 进程生命周期 ----

    private async ensureStarted(): Promise<void> {
        if (this.stopPromise) {
            await this.stopPromise;
        }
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
            throw new ImageToolError(
                IMAGE_ERROR_CODES.workerUnavailable,
                `图像转换 Worker 在 ${RESTART_WINDOW_MS / 1000}s 内崩溃 ${this.restarts.length} 次，已暂停重启。`,
                this.stderrTail.slice(-2000),
            );
        }

        const entry = resolveWorkerEntry(this.options.entryPath);
        if (!entry) {
            throw new ImageToolError(
                IMAGE_ERROR_CODES.workerUnavailable,
                '未找到 imageWorker 入口。请先运行 `pnpm --dir electron run build:image-worker`，'
                + '或设置 IMAGE_WORKER_ENTRY。',
            );
        }

        const execPath = this.options.nodePath || process.env.IMAGE_NODE_PATH || process.execPath;
        const isElectronRuntime = Boolean((process.versions as any).electron);
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(this.options.env || {}),
            ...(isElectronRuntime ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
            AGENT_SESSION_ID: this.scope.sessionId,
            AGENT_SESSION_DIR: this.scope.sessionDir,
            IMAGE_SESSION_ID: this.scope.sessionId,
            IMAGE_SESSION_DIR: this.scope.sessionDir,
        };

        const child = spawn(execPath, [entry], {
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        }) as ChildProcessWithoutNullStreams;
        this.child = child;
        this.startedAtValue = Date.now();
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
                reject(new ImageToolError(
                    IMAGE_ERROR_CODES.workerUnavailable,
                    `图像转换 Worker 启动超时（${READY_TIMEOUT_MS}ms）。`,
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
                        reject(new ImageToolError(
                            IMAGE_ERROR_CODES.workerUnavailable,
                            `图像转换 Worker session 不匹配：${parsed.sessionId} != ${this.scope.sessionId}。`,
                        ));
                        return;
                    }
                    if (parsed.protocolVersion !== IMAGE_PROTOCOL_VERSION) {
                        clearTimeout(timer);
                        reject(new ImageToolError(
                            IMAGE_ERROR_CODES.workerUnavailable,
                            `图像转换 Worker 协议版本不匹配：${parsed.protocolVersion} != ${IMAGE_PROTOCOL_VERSION}。`,
                        ));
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
                this.handleResponse(parsed);
            });
            lineReader.on('close', () => {
                clearTimeout(timer);
                reject(new ImageToolError(
                    IMAGE_ERROR_CODES.workerExited,
                    '图像转换 Worker 在就绪前退出。',
                    this.stderrTail.slice(-2000),
                ));
            });
        });

        child.once('exit', (code) => this.handleExit(child, code));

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
        // 主动停止时立刻拒绝本进程的 pending：宽限期结束时可能收不到 exit（SIGKILL 失败/句柄残留），
        // 迟到的 exit 又会因身份守卫被丢弃，调用方只能等到自己的请求超时（最长 120s）。
        this.rejectAll(new ImageToolError(
            IMAGE_ERROR_CODES.workerExited,
            '图像转换 Worker 已停止（下次调用会自动重启）。',
        ));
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
            // 宽限到期先返回时旧进程可能仍在退出：立即脱钩，保证下一次 ensureStarted
            // 启动新进程，而不是把请求写到垂死的旧进程（第 77 轮对齐 Document/Blender 口径）。
            // 旧 exit 迟到时由身份守卫跳过清场；stop() 已按会话拒绝过 pending。
            if (this.child === child) {
                this.child = undefined;
                this.startPromise = undefined;
            }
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

    // ---- 协议 ----

    private send(
        op: 'convert',
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const child = this.child;
        if (!child) {
            return Promise.reject(new ImageToolError(
                IMAGE_ERROR_CODES.workerUnavailable,
                '图像转换 Worker 未运行。',
            ));
        }
        const id = ++this.sequence;
        return new Promise<unknown>((resolve, reject) => {
            const finish = (error?: Error, value?: unknown) => {
                if (entry.timer) clearTimeout(entry.timer);
                this.pending.delete(id);
                if (signal) signal.removeEventListener('abort', onAbort);
                if (error) reject(error);
                else resolve(value);
            };
            const onAbort = () => {
                this.write({ type: 'cancel', id });
                finish(new ImageToolError(IMAGE_ERROR_CODES.cancelled, '图像转换已被取消。'));
                // sharp 执行不可原地中断；回收进程保证资源释放，下次调用自动重启。
                void this.stop();
            };
            const entry: PendingRequest = { finish };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            entry.timer = setTimeout(() => {
                this.write({ type: 'cancel', id });
                finish(new ImageToolError(
                    IMAGE_ERROR_CODES.workerTimeout,
                    `图像转换超时（${Math.round(timeoutMs / 1000)}s）。`,
                ));
                void this.stop();
            }, timeoutMs);
            entry.timer.unref?.();
            this.pending.set(id, entry);

            const written = this.write({ id, op, payload, timeoutMs });
            if (!written) {
                finish(new ImageToolError(
                    IMAGE_ERROR_CODES.workerExited,
                    '图像转换 Worker 管道已关闭。',
                    this.stderrTail.slice(-2000),
                ));
            }
        });
    }

    private write(message: Record<string, unknown>): boolean {
        const child = this.child;
        if (!child || child.stdin.destroyed) return false;
        const scopedMessage = message.type === 'ready' ? message : { ...this.scope, ...message };
        try {
            child.stdin.write(`${JSON.stringify(scopedMessage)}\n`);
            return true;
        } catch {
            return false;
        }
    }

    private parseMessage(line: string): ImageWorkerMessage | null {
        const text = line.trim();
        if (!text) return null;
        try {
            const parsed = JSON.parse(text);
            return isImageWorkerMessage(parsed) ? parsed : null;
        } catch {
            this.stderrTail = `${this.stderrTail}${text}\n`.slice(-8000);
            return null;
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
        entry.finish(new ImageToolError(
            message.error?.code || IMAGE_ERROR_CODES.conversionFailed,
            message.error?.message || '图像转换失败。',
            message.error?.detail ? String(message.error.detail) : undefined,
        ));
    }

    /**
 * 子进程退出处理。
 *
 * stop() 最多等 STOP_GRACE_MS 就放行：旧进程的 exit 可能在新进程已 spawn、已就绪之后才到。
 * 旧实现无条件清空 child/startPromise 并 rejectAll，会把新进程刚建立的状态一起打掉。
 * 迟到的旧 exit 直接丢弃；pending 在 stop() 时已按会话 reject 过，不存在悬挂请求。
 */
private handleExit(child: ChildProcessWithoutNullStreams, code: number | null): void {
        if (this.child !== child) return;
        if (!this.stopping) this.restarts.push(Date.now());
        const detail = this.stderrTail.slice(-2000);
        this.child = undefined;
        this.startPromise = undefined;
        this.rejectAll(new ImageToolError(
            IMAGE_ERROR_CODES.workerExited,
            `图像转换 Worker 退出（code=${code ?? 'null'}）。下次调用会自动重启。`,
            detail,
        ));
    }

    private rejectAll(error: ImageToolError): void {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) {
            entry.finish(error);
        }
    }
}
