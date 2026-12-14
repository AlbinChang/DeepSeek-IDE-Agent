/**
 * 会话级文档 Worker 调度客户端。只负责队列、IPC、超时与生命周期，不加载转换库。
 * 当前进程是一会话一 Agent worker，因此本单例也是该会话唯一的 document worker。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import {
    DOCUMENT_ERROR_CODES,
    DOCUMENT_PROTOCOL_VERSION,
    DocumentToolError,
    isDocumentWorkerMessage,
    type DocumentConvertPayload,
    type DocumentConversionResult,
    type DocumentSessionScope,
    type DocumentWorkerMessage,
} from './documentProtocol.js';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';

export type { DocumentSessionScope } from './documentProtocol.js';
export interface DocumentProcessClientOptions extends Partial<DocumentSessionScope> {
    entryPath?: string;
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
    convertTimeoutMs?: number;
    idleTimeoutMs?: number;
    maxQueueSize?: number;
}
export interface DocumentConvertOptions { timeoutMs?: number; signal?: AbortSignal }
interface PendingRequest {
    finish: (error?: Error, value?: unknown) => void;
    timer?: NodeJS.Timeout;
    /** 请求所属子进程：旧进程迟到的 exit 只能拒绝它自己的 pending，不能误伤已重启的新进程请求。 */
    child?: ChildProcessWithoutNullStreams;
}

const DEFAULT_CONVERT_TIMEOUT_MS = 180_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const READY_TIMEOUT_MS = 30_000;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_IN_WINDOW = 5;
const STOP_GRACE_MS = 800;

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
}

export function resolveDocumentWorkerEntry(explicit?: string): string | null {
    const candidates: string[] = [];
    if (explicit) candidates.push(explicit);
    if (process.env.DOCUMENT_WORKER_ENTRY) candidates.push(process.env.DOCUMENT_WORKER_ENTRY);
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'workers', 'documentWorker.cjs'));
    const roots = [process.env.ELECTRON_PROJECT_ROOT, PROJECT_ROOT, process.cwd()]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
    for (const root of roots) {
        candidates.push(
            path.join(root, 'electron', 'dist', 'workers', 'documentWorker.cjs'),
            path.join(root, 'dist', 'workers', 'documentWorker.cjs'),
            path.join(root, 'resources', 'workers', 'documentWorker.cjs'),
        );
    }
    return candidates.find((candidate) => {
        try { return Boolean(candidate && fs.existsSync(candidate)); } catch { return false; }
    }) || null;
}

export class DocumentProcessClient {
    private static instance?: DocumentProcessClient;
    private readonly options: Required<Pick<DocumentProcessClientOptions, 'convertTimeoutMs' | 'idleTimeoutMs' | 'maxQueueSize'>> &
        Pick<DocumentProcessClientOptions, 'entryPath' | 'nodePath' | 'env' | 'sessionId' | 'sessionDir'>;
    private child?: ChildProcessWithoutNullStreams;
    private startPromise?: Promise<void>;
    private stopPromise?: Promise<void>;
    private stopping = false;
    private restarts: number[] = [];
    private sequence = 0;
    private readonly pending = new Map<number, PendingRequest>();
    private queue: Promise<unknown> = Promise.resolve();
    private queuedRequests = 0;
    private stderrTail = '';
    private idleTimer?: NodeJS.Timeout;

    public static getInstance(scope?: DocumentSessionScope): DocumentProcessClient {
        if (!DocumentProcessClient.instance) DocumentProcessClient.instance = new DocumentProcessClient(scope);
        if (scope) DocumentProcessClient.instance.assertScope(scope);
        return DocumentProcessClient.instance;
    }

    constructor(options: DocumentProcessClientOptions = {}) {
        this.options = {
            convertTimeoutMs: options.convertTimeoutMs
                ?? readEnvInt('DOCUMENT_CONVERT_TIMEOUT_MS', DEFAULT_CONVERT_TIMEOUT_MS, 1_000, 3_600_000),
            idleTimeoutMs: options.idleTimeoutMs
                ?? readEnvInt('DOCUMENT_WORKER_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0, 3_600_000),
            maxQueueSize: options.maxQueueSize
                ?? readEnvInt('DOCUMENT_WORKER_MAX_QUEUE', 16, 1, 128),
            entryPath: options.entryPath,
            nodePath: options.nodePath,
            env: options.env,
            sessionId: options.sessionId,
            sessionDir: options.sessionDir,
        };
    }

    private assertScope(scope: DocumentSessionScope): void {
        if (this.options.sessionId !== scope.sessionId
            || !this.options.sessionDir
            || path.resolve(this.options.sessionDir) !== path.resolve(scope.sessionDir)) {
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.sessionMismatch, 'document worker 客户端已绑定其它会话。');
        }
    }

    public async convert(
        payload: DocumentConvertPayload,
        options: DocumentConvertOptions = {},
    ): Promise<DocumentConversionResult> {
        this.assertScope(payload);
        if (this.queuedRequests >= this.options.maxQueueSize) {
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.queueFull, '文档转换队列已满，请稍后重试。');
        }
        this.queuedRequests += 1;
        const run = this.queue.then(() => this.convertLocked(payload, options))
            .finally(() => { this.queuedRequests -= 1; });
        this.queue = run.catch(() => undefined);
        return run;
    }

    private async convertLocked(
        payload: DocumentConvertPayload,
        options: DocumentConvertOptions,
    ): Promise<DocumentConversionResult> {
        this.cancelIdleTimer();
        if (options.signal?.aborted) {
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.cancelled, '文档转换已取消。');
        }
        try {
            await this.ensureStarted();
            // 取消可能发生在 worker 启动期间；不能在启动完成后继续提交计算。
            if (options.signal?.aborted) {
                throw new DocumentToolError(DOCUMENT_ERROR_CODES.cancelled, '文档转换已取消。');
            }
            return await this.send('convert', payload as unknown as Record<string, unknown>,
                options.timeoutMs ?? this.options.convertTimeoutMs, options.signal) as DocumentConversionResult;
        } finally {
            this.scheduleIdleStop();
        }
    }

    public async ping(): Promise<unknown> {
        await this.ensureStarted();
        return this.send('ping', {}, READY_TIMEOUT_MS);
    }

    public async shutdown(): Promise<void> { await this.stop(); }
    public isRunning(): boolean { return Boolean(this.child && !this.child.killed); }
    public currentPid(): number | undefined { return this.child?.pid; }
    public queuedCount(): number { return this.queuedRequests; }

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
            throw new DocumentToolError(DOCUMENT_ERROR_CODES.workerUnavailable, '文档 Worker 崩溃过于频繁，已暂停重启。', this.stderrTail);
        }
        const entry = resolveDocumentWorkerEntry(this.options.entryPath);
        if (!entry) {
            throw new DocumentToolError(
                DOCUMENT_ERROR_CODES.workerUnavailable,
                '未找到 documentWorker 入口。请运行 `pnpm --dir electron run build:document-worker`，或设置 DOCUMENT_WORKER_ENTRY。',
            );
        }
        const execPath = this.options.nodePath || process.env.DOCUMENT_NODE_PATH || process.execPath;
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(this.options.env || {}),
            AGENT_SESSION_ID: this.options.sessionId,
            AGENT_SESSION_DIR: this.options.sessionDir,
            ...((process.versions as any).electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        };
        const child = spawn(execPath, [entry], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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
            const timer = setTimeout(() => reject(new DocumentToolError(
                DOCUMENT_ERROR_CODES.workerUnavailable,
                `文档 Worker 启动超时（${READY_TIMEOUT_MS}ms）。`,
                this.stderrTail.slice(-2000),
            )), READY_TIMEOUT_MS);
            timer.unref?.();
            const lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
            lineReader.on('line', (line) => {
                const parsed = this.parseMessage(line);
                if (!parsed) return;
                if ('type' in parsed && parsed.type === 'ready') {
                    clearTimeout(timer);
                    if (parsed.sessionId !== this.options.sessionId) {
                        reject(new DocumentToolError(DOCUMENT_ERROR_CODES.sessionMismatch, '文档 Worker 握手 sessionId 不匹配。'));
                    } else {
                        resolve();
                    }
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
                reject(new DocumentToolError(DOCUMENT_ERROR_CODES.workerExited, '文档 Worker 在就绪前退出。', this.stderrTail.slice(-2000)));
            });
        });
        child.once('exit', (code) => this.handleExit(child, code));
        try { await ready; } catch (error) {
            this.terminate(child);
            throw error;
        }
    }

    private terminate(child: ChildProcessWithoutNullStreams): void {
        try {
            if (process.platform === 'win32' && child.pid) {
                const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                    windowsHide: true, stdio: 'ignore',
                });
                killer.on('error', () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
            } else {
                child.kill();
            }
        } catch { /* already exited */ }
    }

    private async stop(): Promise<void> {
        if (this.stopPromise) return this.stopPromise;
        this.cancelIdleTimer();
        const child = this.child;
        if (!child) return;
        this.stopping = true;
        // 只拒绝绑定该子进程的请求：宽限期后可能没有 exit，而迟到 exit 会被身份守卫丢弃，
        // 不在这里拒绝的话调用方只能等自己的请求超时。
        this.rejectFor(child, new DocumentToolError(
            DOCUMENT_ERROR_CODES.workerExited,
            '文档 Worker 已停止（下次调用会自动重启）。',
            this.stderrTail.slice(-2000),
        ));
        this.stopPromise = (async () => {
            this.terminate(child);
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    try { child.kill('SIGKILL'); } catch { /* ignore */ }
                    resolve();
                }, STOP_GRACE_MS);
                timer.unref?.();
                child.once('exit', () => { clearTimeout(timer); resolve(); });
            });
            // 宽限到期先返回时旧进程可能仍在退出：立即脱钩，保证下一次 ensureStarted
            // 启动新进程而不是把请求写到垂死的旧进程（旧 exit 迟到时由身份守卫跳过清场）。
            if (this.child === child) {
                this.child = undefined;
                this.startPromise = undefined;
            }
        })().finally(() => { this.stopPromise = undefined; });
        return this.stopPromise;
    }

    private cancelIdleTimer(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
    }
    private scheduleIdleStop(): void {
        this.cancelIdleTimer();
        if (this.options.idleTimeoutMs <= 0) return;
        const timer = setTimeout(() => {
            if (this.idleTimer === timer) this.idleTimer = undefined;
            void this.stop();
        }, this.options.idleTimeoutMs);
        timer.unref?.();
        this.idleTimer = timer;
    }

    private send(
        op: 'ping' | 'convert',
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const child = this.child;
        if (!child) return Promise.reject(new DocumentToolError(DOCUMENT_ERROR_CODES.workerUnavailable, '文档 Worker 未运行。'));
        const id = ++this.sequence;
        return new Promise<unknown>((resolve, reject) => {
            const finish = (error?: Error, value?: unknown) => {
                if (entry.timer) clearTimeout(entry.timer);
                this.pending.delete(id);
                if (signal) signal.removeEventListener('abort', onAbort);
                if (error) reject(error); else resolve(value);
            };
            const onAbort = () => {
                this.write({ type: 'cancel', id, ...this.requestScope() });
                finish(new DocumentToolError(DOCUMENT_ERROR_CODES.cancelled, '文档转换已取消。'));
                void this.stop();
            };
            const entry: PendingRequest = { finish, child };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            entry.timer = setTimeout(() => {
                this.write({ type: 'cancel', id, ...this.requestScope() });
                finish(new DocumentToolError(DOCUMENT_ERROR_CODES.workerTimeout, `文档转换超时（${Math.round(timeoutMs / 1000)}s）。`));
                void this.stop();
            }, timeoutMs);
            entry.timer.unref?.();
            this.pending.set(id, entry);
            if (!this.write({ id, op, payload, timeoutMs, ...this.requestScope() })) {
                finish(new DocumentToolError(DOCUMENT_ERROR_CODES.workerExited, '文档 Worker 管道已关闭。', this.stderrTail.slice(-2000)));
            }
        });
    }

    private requestScope(): DocumentSessionScope {
        return {
            sessionId: this.options.sessionId || '',
            sessionDir: this.options.sessionDir || '',
        };
    }

    private write(message: Record<string, unknown>): boolean {
        const child = this.child;
        if (!child || child.stdin.destroyed) return false;
        try { child.stdin.write(`${JSON.stringify(message)}\n`); return true; } catch { return false; }
    }

    private parseMessage(line: string): DocumentWorkerMessage | null {
        const text = line.trim();
        if (!text) return null;
        try {
            const parsed = JSON.parse(text);
            return isDocumentWorkerMessage(parsed) ? parsed : null;
        } catch {
            this.stderrTail = `${this.stderrTail}${text}\n`.slice(-8000);
            return null;
        }
    }

    private handleResponse(message: DocumentWorkerMessage): void {
        if ('type' in message) return;
        const entry = this.pending.get(message.id);
        if (!entry) return;
        if (message.ok) {
            entry.finish(undefined, message.result);
        } else {
            entry.finish(new DocumentToolError(
                message.error?.code || DOCUMENT_ERROR_CODES.conversionFailed,
                message.error?.message || '文档转换失败。',
                message.error?.detail ? String(message.error.detail) : undefined,
            ));
        }
    }

    private rejectAll(error: DocumentToolError): void {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) entry.finish(error);
    }

    /**
 * 子进程退出处理。
 *
 * stop() 的 800ms 宽限可能先于 exit 到期（新进程已启动）。旧实现把崩溃计数写在身份判断
 * 之前，旧进程迟到 exit 会白白多记一次，5 次/60s 熔断可能被旧进程的迟到事件提前触发。
 * 这里只在「退出的是当前进程」时计数并清状态；rejectFor 按 child 过滤，仍可拒绝旧进程自己的 pending。
 */
private handleExit(child: ChildProcessWithoutNullStreams, code: number | null): void {
        if (this.child === child) {
            if (!this.stopping) this.restarts.push(Date.now());
            this.child = undefined;
            this.startPromise = undefined;
        }
        this.rejectFor(child, new DocumentToolError(
            DOCUMENT_ERROR_CODES.workerExited,
            `文档 Worker 退出（code=${code ?? 'null'}）。下次调用会自动重启。`,
            this.stderrTail.slice(-2000),
        ));
    }

    /** 只拒绝绑定到指定子进程的请求：重启后新进程的 pending 不能被旧进程的 exit 清掉。 */
    private rejectFor(child: ChildProcessWithoutNullStreams, error: DocumentToolError): void {
        for (const [id, entry] of Array.from(this.pending.entries())) {
            if (entry.child !== child) continue;
            this.pending.delete(id);
            entry.finish(error);
        }
    }
}
