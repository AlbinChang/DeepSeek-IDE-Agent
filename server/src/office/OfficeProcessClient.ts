/** 会话级 Office Worker 调度客户端：只负责队列、IPC、超时与生命周期。 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import {
    OFFICE_ERROR_CODES,
    OFFICE_MAX_MESSAGE_BYTES,
    OfficeToolError,
    isOfficeWorkerMessage,
    type OfficeExecutePayload,
    type OfficeSessionScope,
    type OfficeWorkerMessage,
} from './officeProtocol.js';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';

export interface OfficeProcessClientOptions extends Partial<OfficeSessionScope> {
    entryPath?: string;
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
    executeTimeoutMs?: number;
    idleTimeoutMs?: number;
    maxQueueSize?: number;
}
export interface OfficeExecuteOptions { timeoutMs?: number; signal?: AbortSignal }
interface PendingRequest { finish: (error?: Error, value?: unknown) => void; timer?: NodeJS.Timeout }

const DEFAULT_EXECUTE_TIMEOUT_MS = 300_000;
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

export function resolveOfficeWorkerEntry(explicit?: string): string | null {
    const candidates: string[] = [];
    if (explicit) candidates.push(explicit);
    if (process.env.OFFICE_WORKER_ENTRY) candidates.push(process.env.OFFICE_WORKER_ENTRY);
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'workers', 'officeWorker.cjs'));
    const roots = [process.env.ELECTRON_PROJECT_ROOT, PROJECT_ROOT, process.cwd()]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
    for (const root of roots) {
        candidates.push(
            path.join(root, 'electron', 'dist', 'workers', 'officeWorker.cjs'),
            path.join(root, 'dist', 'workers', 'officeWorker.cjs'),
            path.join(root, 'resources', 'workers', 'officeWorker.cjs'),
        );
    }
    return candidates.find((candidate) => {
        try { return Boolean(candidate && fs.existsSync(candidate)); } catch { return false; }
    }) || null;
}

export class OfficeProcessClient {
    private static instance?: OfficeProcessClient;
    private readonly options: Required<Pick<OfficeProcessClientOptions, 'executeTimeoutMs' | 'idleTimeoutMs' | 'maxQueueSize'>> &
        Pick<OfficeProcessClientOptions, 'entryPath' | 'nodePath' | 'env' | 'sessionId' | 'sessionDir'>;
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

    public static getInstance(scope?: OfficeSessionScope): OfficeProcessClient {
        if (!OfficeProcessClient.instance) OfficeProcessClient.instance = new OfficeProcessClient(scope);
        if (scope) OfficeProcessClient.instance.assertScope(scope);
        return OfficeProcessClient.instance;
    }

    constructor(options: OfficeProcessClientOptions = {}) {
        this.options = {
            executeTimeoutMs: options.executeTimeoutMs
                ?? readEnvInt('OFFICE_WORKER_EXECUTE_TIMEOUT_MS', DEFAULT_EXECUTE_TIMEOUT_MS, 1_000, 3_600_000),
            idleTimeoutMs: options.idleTimeoutMs
                ?? readEnvInt('OFFICE_WORKER_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0, 3_600_000),
            maxQueueSize: options.maxQueueSize
                ?? readEnvInt('OFFICE_WORKER_MAX_QUEUE', 16, 1, 128),
            entryPath: options.entryPath,
            nodePath: options.nodePath,
            env: options.env,
            sessionId: options.sessionId,
            sessionDir: options.sessionDir,
        };
    }

    private assertScope(scope: OfficeSessionScope): void {
        if (!scope.sessionId?.trim() || !scope.sessionDir?.trim()
            || this.options.sessionId !== scope.sessionId
            || !this.options.sessionDir
            || path.resolve(this.options.sessionDir) !== path.resolve(scope.sessionDir)) {
            throw new OfficeToolError(OFFICE_ERROR_CODES.sessionMismatch, 'office worker 客户端已绑定其它会话或会话上下文不完整。');
        }
    }

    public async execute(payload: OfficeExecutePayload, options: OfficeExecuteOptions = {}): Promise<string> {
        this.assertScope(payload);
        if (this.queuedRequests >= this.options.maxQueueSize) {
            throw new OfficeToolError(OFFICE_ERROR_CODES.queueFull, 'Office 工具队列已满，请稍后重试。');
        }
        this.queuedRequests += 1;
        const run = this.queue.then(() => this.executeLocked(payload, options))
            .finally(() => { this.queuedRequests -= 1; });
        this.queue = run.catch(() => undefined);
        return run;
    }

    private async executeLocked(payload: OfficeExecutePayload, options: OfficeExecuteOptions): Promise<string> {
        this.cancelIdleTimer();
        if (options.signal?.aborted) {
            throw new OfficeToolError(OFFICE_ERROR_CODES.cancelled, 'Office 工具调用已取消。');
        }
        try {
            await this.ensureStarted();
            if (options.signal?.aborted) {
                throw new OfficeToolError(OFFICE_ERROR_CODES.cancelled, 'Office 工具调用已取消。');
            }
            return await this.send('execute', payload as unknown as Record<string, unknown>,
                options.timeoutMs ?? this.options.executeTimeoutMs, options.signal) as string;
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
            throw new OfficeToolError(OFFICE_ERROR_CODES.workerUnavailable, 'Office Worker 崩溃过于频繁，已暂停重启。', this.stderrTail);
        }
        const entry = resolveOfficeWorkerEntry(this.options.entryPath);
        if (!entry) {
            throw new OfficeToolError(
                OFFICE_ERROR_CODES.workerUnavailable,
                '未找到 officeWorker 入口。请运行 `pnpm --dir electron run build:office-worker`，或设置 OFFICE_WORKER_ENTRY。',
            );
        }
        const execPath = this.options.nodePath || process.env.OFFICE_WORKER_NODE_PATH || process.execPath;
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
            const timer = setTimeout(() => reject(new OfficeToolError(
                OFFICE_ERROR_CODES.workerUnavailable,
                `Office Worker 启动超时（${READY_TIMEOUT_MS}ms）。`,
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
                        reject(new OfficeToolError(OFFICE_ERROR_CODES.sessionMismatch, 'Office Worker 握手 sessionId 不匹配。'));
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
                reject(new OfficeToolError(OFFICE_ERROR_CODES.workerExited, 'Office Worker 在就绪前退出。', this.stderrTail.slice(-2000)));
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
        // 主动停止时立刻拒绝本进程的 pending：宽限期后可能没有 exit，迟到 exit 又会被身份守卫丢弃，
        // 否则调用方要一直等到自己的请求超时（最长 300s）。
        this.rejectAll(new OfficeToolError(
            OFFICE_ERROR_CODES.workerExited,
            'Office Worker 已停止（下次调用会自动重启）。',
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
            // 与 Image/Document/Blender 同口径（第 77 轮）：宽限到期仍无 exit 时立即脱钩，
            // 否则 ensureStarted() 会把垂死的旧进程当成就绪进程复用，请求要挂到自身超时（300s）。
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
        op: 'ping' | 'execute',
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const child = this.child;
        if (!child) return Promise.reject(new OfficeToolError(OFFICE_ERROR_CODES.workerUnavailable, 'Office Worker 未运行。'));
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
                finish(new OfficeToolError(OFFICE_ERROR_CODES.cancelled, 'Office 工具调用已取消。'));
                void this.stop();
            };
            const entry: PendingRequest = { finish };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            entry.timer = setTimeout(() => {
                this.write({ type: 'cancel', id, ...this.requestScope() });
                finish(new OfficeToolError(OFFICE_ERROR_CODES.workerTimeout, `Office 工具调用超时（${Math.round(timeoutMs / 1000)}s）。`));
                void this.stop();
            }, timeoutMs);
            entry.timer.unref?.();
            this.pending.set(id, entry);
            if (!this.write({ id, op, payload, timeoutMs, ...this.requestScope() })) {
                finish(new OfficeToolError(OFFICE_ERROR_CODES.workerExited, 'Office Worker 管道已关闭。', this.stderrTail.slice(-2000)));
            }
        });
    }

    private requestScope(): OfficeSessionScope {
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

    private parseMessage(line: string): OfficeWorkerMessage | null {
        const text = line.trim();
        if (!text) return null;
        if (Buffer.byteLength(line, 'utf8') > OFFICE_MAX_MESSAGE_BYTES) {
            this.stderrTail = `${this.stderrTail}office worker returned oversized message\n`.slice(-8000);
            return null;
        }
        try {
            const parsed = JSON.parse(text);
            return isOfficeWorkerMessage(parsed) ? parsed : null;
        } catch {
            this.stderrTail = `${this.stderrTail}${text}\n`.slice(-8000);
            return null;
        }
    }

    private handleResponse(message: OfficeWorkerMessage): void {
        if ('type' in message) return;
        const entry = this.pending.get(message.id);
        if (!entry) return;
        if (message.ok) {
            entry.finish(undefined, message.result);
        } else {
            entry.finish(new OfficeToolError(
                message.error?.code || OFFICE_ERROR_CODES.executionFailed,
                message.error?.message || 'Office 工具执行失败。',
                message.error?.detail ? String(message.error.detail) : undefined,
            ));
        }
    }

    /**
 * 处理子进程退出。
 *
 * 必须校验 `child` 身份：`stop()` 最多等 `STOP_GRACE_MS` 就放行，旧进程的 exit 事件
 * 可能在新进程已经 spawn 并进入就绪流程之后才到达。旧实现无条件把 this.child 置空、
 * 并 rejectAll 新进程的 pending，表现为"新进程刚起来就被判定退出"、登录/转换任务随机失败。
 */
private handleExit(child: ChildProcessWithoutNullStreams, code: number | null): void {
        if (this.child !== child) return;
        if (!this.stopping) this.restarts.push(Date.now());
        this.child = undefined;
        this.startPromise = undefined;
        this.rejectAll(new OfficeToolError(
            OFFICE_ERROR_CODES.workerExited,
            `Office Worker 退出（code=${code ?? 'null'}）。下次调用会自动重启。`,
            this.stderrTail.slice(-2000),
        ));
    }

    private rejectAll(error: OfficeToolError): void {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) entry.finish(error);
    }
}
