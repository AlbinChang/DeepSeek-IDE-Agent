/**
 * DuckDB 独立进程客户端（Agent 侧唯一入口）。
 *
 * - 每个 Agent sessionId/sessionDir + 工作区一个 Worker；同一 Worker 只跑一条请求。
 * - 请求/响应走 NDJSON over stdio；进程崩溃自动在下次调用时重启。
 * - 禁止任何调用方直接打开 .duckdb 文件，数据访问只能经此客户端。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import {
    DUCKDB_ERROR_CODES,
    DUCKDB_PROTOCOL_VERSION,
    DuckDbToolError,
    isDuckDbWorkerMessage,
    type DuckDbAgentSessionScope,
    type DuckDbOperation,
} from './duckdbProtocol.js';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';

export interface DuckDbClientOptions {
    /** 每个数据库实例的 DuckDB 内存上限（MB） */
    memoryLimitMb?: number;
    /** DuckDB 查询线程数 */
    threads?: number;
    /** 单次请求默认超时 */
    queryTimeoutMs?: number;
    /** 空闲多久后自动回收 Worker */
    idleTimeoutMs?: number;
    /** starting/running/stopping Worker 的硬上限 */
    maxWorkers?: number;
    /** 每个工作区最多等待执行的请求数（不含 running） */
    maxQueueSize?: number;
    /** 请求在同工作区队列和全局容量等待中的最长总时间 */
    queueTimeoutMs?: number;
    /** stop/close 等待真实 exit 的总 deadline */
    stopTimeoutMs?: number;
    /** 显式指定 Worker bundle 路径 */
    entryPath?: string;
    /** 显式指定 Node/Electron 可执行文件 */
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
}

export interface DuckDbRunOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

interface PendingRequest {
    finish: (error?: Error, value?: unknown) => void;
    timer?: NodeJS.Timeout;
}

interface QueuedRequest {
    op: DuckDbOperation;
    payload: Record<string, unknown>;
    timeoutMs: number;
    signal?: AbortSignal;
    waitController: AbortController;
    waiting: boolean;
    timer?: NodeJS.Timeout;
    onAbort?: () => void;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
}

interface WorkerHandle {
    child: ChildProcessWithoutNullStreams;
    generation: number;
    intentionalStop: boolean;
    exited: boolean;
    exitPromise: Promise<void>;
    resolveExit: () => void;
}

interface CapacityWaiter {
    session: WorkspaceSession;
    signal?: AbortSignal;
    onAbort?: () => void;
    resolve: () => void;
    reject: (error: Error) => void;
}

const DEFAULT_QUERY_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_WORKERS = 3;
const DEFAULT_MAX_QUEUE_SIZE = 100;
const DEFAULT_QUEUE_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const READY_TIMEOUT_MS = 20_000;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_IN_WINDOW = 5;

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
}

function abortReason(signal: AbortSignal | undefined, fallback: Error): Error {
    return signal?.reason instanceof Error ? signal.reason : fallback;
}

function normalizeScope(scope: DuckDbAgentSessionScope | undefined): DuckDbAgentSessionScope {
    const sessionId = scope?.sessionId?.trim() ?? '';
    const sessionDir = scope?.sessionDir?.trim() ?? '';
    if (!sessionId || !sessionDir) {
        throw new DuckDbToolError(
            DUCKDB_ERROR_CODES.sessionRequired,
            'DuckDB 生产调用必须提供非空 Agent sessionId/sessionDir；禁止退化为工作区全局 Worker。',
        );
    }
    return { sessionId, sessionDir: path.resolve(sessionDir) };
}

function sessionKey(scope: DuckDbAgentSessionScope, workspaceRoot: string): string {
    return JSON.stringify([scope.sessionId, scope.sessionDir, path.resolve(workspaceRoot)]);
}

export class DuckDbProcessClient {
    private static instance?: DuckDbProcessClient;

    private readonly sessions = new Map<string, WorkspaceSession>();
    private readonly workerSlots = new Set<WorkspaceSession>();
    private readonly capacityQueue: CapacityWaiter[] = [];
    /** 工作区 → 保活计数（长任务期间阻止空闲回收；即使 Worker 尚未启动也记录，启动后立即生效） */
    private readonly keepAliveCounts = new Map<string, number>();
    private readonly options: Required<Pick<DuckDbClientOptions,
        'memoryLimitMb' | 'threads' | 'queryTimeoutMs' | 'idleTimeoutMs' | 'maxWorkers' | 'maxQueueSize' | 'queueTimeoutMs' | 'stopTimeoutMs'
    >> & Pick<DuckDbClientOptions, 'entryPath' | 'nodePath' | 'env'>;

    public static getInstance(): DuckDbProcessClient {
        if (!DuckDbProcessClient.instance) {
            DuckDbProcessClient.instance = new DuckDbProcessClient();
        }
        return DuckDbProcessClient.instance;
    }

    constructor(options: DuckDbClientOptions = {}) {
        this.options = {
            memoryLimitMb: options.memoryLimitMb ?? readEnvInt('DUCKDB_MEMORY_LIMIT_MB', 2048, 128, 65536),
            threads: options.threads ?? readEnvInt(
                'DUCKDB_THREADS',
                Math.max(1, Math.min(4, (os.availableParallelism?.() || os.cpus().length || 4) - 1)),
                1,
                64,
            ),
            queryTimeoutMs: options.queryTimeoutMs ?? readEnvInt('DUCKDB_QUERY_TIMEOUT_MS', DEFAULT_QUERY_TIMEOUT_MS, 1_000, 600_000),
            idleTimeoutMs: options.idleTimeoutMs ?? readEnvInt('DUCKDB_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 10_000, 3_600_000),
            maxWorkers: options.maxWorkers ?? readEnvInt('DUCKDB_MAX_WORKERS', DEFAULT_MAX_WORKERS, 1, 16),
            maxQueueSize: options.maxQueueSize ?? readEnvInt('DUCKDB_MAX_QUEUE_SIZE', DEFAULT_MAX_QUEUE_SIZE, 0, 100_000),
            queueTimeoutMs: options.queueTimeoutMs ?? readEnvInt('DUCKDB_QUEUE_TIMEOUT_MS', DEFAULT_QUEUE_TIMEOUT_MS, 1, 3_600_000),
            stopTimeoutMs: options.stopTimeoutMs ?? readEnvInt('DUCKDB_STOP_TIMEOUT_MS', DEFAULT_STOP_TIMEOUT_MS, 100, 60_000),
            entryPath: options.entryPath,
            nodePath: options.nodePath,
            env: options.env,
        };
    }

    /** 向指定工作区的 DuckDB Worker 发一条请求。 */
    public async run(
        agentScope: DuckDbAgentSessionScope,
        workspaceRoot: string,
        op: DuckDbOperation,
        payload: Record<string, unknown> = {},
        options: DuckDbRunOptions = {},
    ): Promise<unknown> {
        if (process.env.DUCKDB_DISABLED === '1') {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.workerUnavailable,
                'DuckDB 知识图谱能力已被 DUCKDB_DISABLED=1 关闭。',
            );
        }
        const scope = normalizeScope(agentScope);
        const root = path.resolve(workspaceRoot);
        const session = this.getOrCreateSession(scope, root);
        const timeoutMs = options.timeoutMs ?? this.options.queryTimeoutMs;
        return await session.run(op, payload, timeoutMs, options.signal);
    }

    public async closeWorkspace(agentScope: DuckDbAgentSessionScope, workspaceRoot: string): Promise<void> {
        const scope = normalizeScope(agentScope);
        const root = path.resolve(workspaceRoot);
        const key = sessionKey(scope, root);
        this.keepAliveCounts.delete(key);
        const session = this.sessions.get(key);
        if (!session) return;
        this.sessions.delete(key);
        this.cancelCapacityWait(session, new DuckDbToolError(
            DUCKDB_ERROR_CODES.workerExited,
            'DuckDB Agent 会话已关闭。',
        ));
        await session.close();
        this.pumpCapacityQueue();
    }

    /** 会话淘汰入口：只关闭该 Agent sessionId/sessionDir 的 Worker。 */
    public async closeAgentSession(agentScope: DuckDbAgentSessionScope): Promise<void> {
        const scope = normalizeScope(agentScope);
        const sessions = Array.from(this.sessions.entries())
            .filter(([, session]) => session.belongsTo(scope));
        await Promise.all(sessions.map(async ([key, session]) => {
            this.sessions.delete(key);
            this.keepAliveCounts.delete(key);
            this.cancelCapacityWait(session, new DuckDbToolError(
                DUCKDB_ERROR_CODES.workerExited,
                'DuckDB Agent 会话已关闭。',
            ));
            await session.close();
        }));
        this.pumpCapacityQueue();
    }

    public async shutdownAll(): Promise<void> {
        const sessions = Array.from(this.sessions.values());
        this.sessions.clear();
        this.keepAliveCounts.clear();
        const error = new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB Worker 已关闭。');
        for (const session of sessions) this.cancelCapacityWait(session, error);
        await Promise.all(sessions.map((session) => session.close()));
        this.capacityQueue.splice(0).forEach((waiter) => waiter.reject(error));
        this.pumpCapacityQueue();
    }

    /** 只读诊断：当前存活的工作区 Worker。 */
    public listSessions(
        agentScope: DuckDbAgentSessionScope,
        workspaceRoot?: string,
    ): { agentSessionId: string; agentSessionDir: string; workspaceRoot: string; pid?: number; startedAt?: number; lastUsedAt: number }[] {
        const scope = normalizeScope(agentScope);
        const root = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
        return Array.from(this.sessions.values())
            .filter((session) => session.belongsTo(scope) && (!root || session.workspaceRoot === root))
            .map((session) => ({
                agentSessionId: session.agentSessionId,
                agentSessionDir: session.agentSessionDir,
                workspaceRoot: session.workspaceRoot,
                pid: session.pid,
                startedAt: session.startedAt,
                lastUsedAt: session.lastUsedAt,
            }));
    }

    /** 长任务保活：调用期间不回收 Worker。 */
    public acquireKeepAlive(agentScope: DuckDbAgentSessionScope, workspaceRoot: string): () => void;
    /** @deprecated 仅保留源码兼容；运行时缺少 Agent scope 会明确失败。 */
    public acquireKeepAlive(workspaceRoot: string): () => void;
    public acquireKeepAlive(
        agentScope: DuckDbAgentSessionScope | string,
        workspaceRoot?: string,
    ): () => void {
        const scope = normalizeScope(typeof agentScope === 'string' ? undefined : agentScope);
        if (typeof agentScope === 'string' || !workspaceRoot) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.sessionRequired, 'acquireKeepAlive 需要 Agent scope 与 workspaceRoot。');
        }
        const root = path.resolve(workspaceRoot);
        const key = sessionKey(scope, root);
        this.keepAliveCounts.set(key, (this.keepAliveCounts.get(key) ?? 0) + 1);
        this.sessions.get(key)?.notifyPinChanged();
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = Math.max(0, (this.keepAliveCounts.get(key) ?? 1) - 1);
            if (next === 0) this.keepAliveCounts.delete(key);
            else this.keepAliveCounts.set(key, next);
            this.sessions.get(key)?.notifyPinChanged();
            this.pumpCapacityQueue();
        };
    }

    /** 诊断：空闲回收策略与保活状态。 */
    public describeIdlePolicy(agentScope: DuckDbAgentSessionScope, workspaceRoot: string): {
        idleTimeoutMs: number;
        keepAlive: number;
        running: boolean;
        lastUsedAt?: number;
    } {
        const scope = normalizeScope(agentScope);
        const root = path.resolve(workspaceRoot);
        const key = sessionKey(scope, root);
        const session = this.sessions.get(key);
        return {
            idleTimeoutMs: this.options.idleTimeoutMs,
            keepAlive: this.keepAliveCounts.get(key) ?? 0,
            running: session?.isRunning ?? false,
            lastUsedAt: session?.lastUsedAt,
        };
    }

    private getOrCreateSession(agentScope: DuckDbAgentSessionScope, root: string): WorkspaceSession {
        const scope = normalizeScope(agentScope);
        const key = sessionKey(scope, root);
        const existing = this.sessions.get(key);
        if (existing) return existing;
        const session: WorkspaceSession = new WorkspaceSession(
            scope,
            root,
            this.options,
            () => (this.keepAliveCounts.get(key) ?? 0) > 0,
            (signal) => this.acquireWorkerSlot(session, signal),
            () => this.releaseWorkerSlot(session),
        );
        this.sessions.set(key, session);
        return session;
    }

    private async acquireWorkerSlot(session: WorkspaceSession, signal?: AbortSignal): Promise<void> {
        if (this.workerSlots.has(session)) return;
        if (signal?.aborted) {
            throw abortReason(signal, new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '请求已被取消。'));
        }

        if (this.workerSlots.size < this.options.maxWorkers) {
            this.workerSlots.add(session);
            return;
        }

        await new Promise<void>((resolve, reject) => {
            const waiter: CapacityWaiter = { session, signal, resolve, reject };
            const onAbort = (): void => {
                const index = this.capacityQueue.indexOf(waiter);
                if (index < 0) return; // 已 grant 或由 close 原子移除，不能双结算。
                this.capacityQueue.splice(index, 1);
                signal?.removeEventListener('abort', onAbort);
                reject(abortReason(signal, new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '请求已被取消。')));
            };
            waiter.onAbort = onAbort;
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            this.capacityQueue.push(waiter);
            this.pumpCapacityQueue();
        });
    }

    private releaseWorkerSlot(session: WorkspaceSession): void {
        this.workerSlots.delete(session);
        this.pumpCapacityQueue();
    }

    private cancelCapacityWait(session: WorkspaceSession, error: Error): void {
        for (let index = this.capacityQueue.length - 1; index >= 0; index -= 1) {
            const waiter = this.capacityQueue[index];
            if (waiter.session !== session) continue;
            this.capacityQueue.splice(index, 1);
            if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener('abort', waiter.onAbort);
            waiter.reject(error);
        }
    }

    private pumpCapacityQueue(): void {
        if (this.workerSlots.size >= this.options.maxWorkers && this.capacityQueue.length) {
            const idle = Array.from(this.sessions.values())
                .filter((session) => this.workerSlots.has(session) && session.canEvict)
                .sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
            if (idle) {
                void idle.stop().catch((error) => {
                    console.error(`[DuckDbWorker] eviction did not complete for ${idle.workspaceRoot}: ${(error as Error).message}`);
                });
            }
        }
        while (this.workerSlots.size < this.options.maxWorkers && this.capacityQueue.length) {
            const waiter = this.capacityQueue.shift() as CapacityWaiter;
            if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener('abort', waiter.onAbort);
            if (waiter.signal?.aborted || waiter.session.closed) {
                waiter.reject(abortReason(
                    waiter.signal,
                    new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '请求已被取消。'),
                ));
                continue;
            }
            this.workerSlots.add(waiter.session);
            waiter.resolve();
        }
    }
}

class WorkspaceSession {
    public readonly agentSessionId: string;
    public readonly agentSessionDir: string;
    public pid?: number;
    public startedAt?: number;
    public lastUsedAt = Date.now();
    public closed = false;

    private handle?: WorkerHandle;
    private startPromise?: Promise<void>;
    private readonly pending = new Map<number, PendingRequest>();
    private readonly queue: QueuedRequest[] = [];
    private active?: QueuedRequest;
    private sequence = 0;
    private generation = 0;
    private stderrTail = '';
    private idleTimer?: NodeJS.Timeout;
    private restarts: number[] = [];
    private lastExit?: { code: number | null; at: number };
    private stopPromise?: Promise<void>;

    constructor(
        agentScope: DuckDbAgentSessionScope,
        public readonly workspaceRoot: string,
        private readonly options: {
            memoryLimitMb: number;
            threads: number;
            queryTimeoutMs: number;
            idleTimeoutMs: number;
            maxQueueSize: number;
            queueTimeoutMs: number;
            stopTimeoutMs: number;
            entryPath?: string;
            nodePath?: string;
            env?: NodeJS.ProcessEnv;
        },
        private readonly isPinned: () => boolean = () => false,
        private readonly acquireWorkerSlot: (signal?: AbortSignal) => Promise<void>,
        private readonly releaseWorkerSlot: () => void,
    ) {
        this.agentSessionId = agentScope.sessionId;
        this.agentSessionDir = agentScope.sessionDir;
    }

    public belongsTo(scope: DuckDbAgentSessionScope): boolean {
        return this.agentSessionId === scope.sessionId && this.agentSessionDir === scope.sessionDir;
    }

    public get busy(): boolean {
        return Boolean(this.active || this.queue.length);
    }

    public get canEvict(): boolean {
        return Boolean(this.handle && !this.busy && !this.stopPromise && !this.isPinned());
    }

    public notifyPinChanged(): void {
        if (this.isPinned()) {
            if (this.idleTimer) clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
            return;
        }
        this.touchIdle();
    }

    /** starting/stopping 也视为存活，避免诊断与容量口径不一致。 */
    public get isRunning(): boolean {
        return Boolean(this.handle || this.startPromise || this.stopPromise);
    }

    public async run(
        op: DuckDbOperation,
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        if (this.closed) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB 工作区已关闭。');
        }
        if (signal?.aborted) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '请求已被取消。');
        }
        if ((this.active || this.queue.length > 0) && this.queue.length >= this.options.maxQueueSize) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.limitExceeded,
                `DuckDB 请求队列已满（${this.options.maxQueueSize}）。`,
            );
        }

        return await new Promise<unknown>((resolve, reject) => {
            const request: QueuedRequest = {
                op,
                payload,
                timeoutMs,
                signal,
                waitController: new AbortController(),
                waiting: true,
                resolve,
                reject,
            };
            request.onAbort = () => this.failQueueWait(
                request,
                new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '排队请求已被取消。'),
            );
            if (signal) signal.addEventListener('abort', request.onAbort, { once: true });
            request.timer = setTimeout(() => {
                this.failQueueWait(request, new DuckDbToolError(
                    DUCKDB_ERROR_CODES.workerTimeout,
                    `DuckDB 请求排队超时（含全局容量等待，${this.options.queueTimeoutMs}ms）：${op}。`,
                ));
            }, this.options.queueTimeoutMs);
            request.timer.unref?.();
            this.queue.push(request);
            void this.pumpQueue();
        });
    }

    /** permit 获取后立即结束 queue timeout；运行期改由 query timeout/abort 管理。 */
    private clearQueueWait(request: QueuedRequest): void {
        if (!request.waiting) return;
        request.waiting = false;
        if (request.timer) clearTimeout(request.timer);
        request.timer = undefined;
        if (request.onAbort && request.signal) request.signal.removeEventListener('abort', request.onAbort);
    }

    /** 队列与 CapacityWaiter 共用一个原子结算入口。 */
    private failQueueWait(request: QueuedRequest, error: Error): void {
        if (!request.waiting) return;
        const index = this.queue.indexOf(request);
        this.clearQueueWait(request);
        if (index >= 0) {
            this.queue.splice(index, 1);
            request.reject(error);
            return;
        }
        request.waitController.abort(error);
    }

    private async pumpQueue(): Promise<void> {
        if (this.active || this.closed) return;
        const request = this.queue.shift();
        if (!request) return;
        this.active = request;

        try {
            if (request.signal?.aborted) {
                throw new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '请求已被取消。');
            }
            await this.ensureStarted(request.waitController.signal, () => this.clearQueueWait(request));
            if (this.closed) throw new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB 工作区已关闭。');
            if (request.signal?.aborted) {
                throw new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '请求已被取消。');
            }
            const result = await this.send(request.op, request.payload, request.timeoutMs, request.signal);
            request.resolve(result);
        } catch (error) {
            request.reject(error as Error);
        } finally {
            this.clearQueueWait(request);
            this.active = undefined;
            this.lastUsedAt = Date.now();
            this.touchIdle();
            void this.pumpQueue();
        }
    }

    public async close(): Promise<void> {
        if (this.closed && !this.handle && !this.startPromise && !this.stopPromise) return;
        this.closed = true;
        const error = new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB 工作区已关闭。');
        this.rejectQueued(error);
        await this.stop();
    }

    /** 回收进程但保留排队请求；下一请求会在实际 exit 后继续。 */
    public async stop(): Promise<void> {
        if (this.stopPromise) return await this.stopPromise;
        const promise = this.stopInternal();
        this.stopPromise = promise;
        try {
            await promise;
        } finally {
            if (this.stopPromise === promise) this.stopPromise = undefined;
        }
    }

    private async stopInternal(): Promise<void> {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        this.rejectAll(new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB Worker 已关闭。'));
        const handle = this.handle;
        if (!handle) {
            this.releaseWorkerSlot();
            return;
        }
        handle.intentionalStop = true;
        try {
            handle.child.stdin.end();
        } catch {
            // ignore
        }
        const timeoutMs = this.options.stopTimeoutMs;
        const gracefulMs = Math.min(800, Math.max(1, Math.floor(timeoutMs / 2)));
        let killDetail = '';
        const killTimer = setTimeout(() => {
            if (handle.exited) return;
            try {
                if (!handle.child.kill()) killDetail = 'kill() 返回 false';
            } catch (error) {
                killDetail = `kill() 失败：${(error as Error).message}`;
            }
        }, gracefulMs);
        killTimer.unref?.();
        let deadlineTimer: NodeJS.Timeout | undefined;
        try {
            await new Promise<void>((resolve, reject) => {
                let settled = false;
                const cleanup = (): void => {
                    if (deadlineTimer) clearTimeout(deadlineTimer);
                };
                handle.exitPromise.then(() => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve();
                });
                deadlineTimer = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (handle.exited) {
                        resolve();
                        return;
                    }
                    reject(new DuckDbToolError(
                        DUCKDB_ERROR_CODES.workerUnavailable,
                        `DuckDB Worker 未在停止 deadline（${timeoutMs}ms）内退出；slot 继续保留，禁止启动替代进程。`,
                        killDetail || 'stdin.end 后已升级为 kill()，但未观察到 exit。',
                    ));
                }, timeoutMs);
                deadlineTimer.unref?.();
            });
        } finally {
            clearTimeout(killTimer);
            if (deadlineTimer) clearTimeout(deadlineTimer);
            // 只有真实 exit 才能清空 handle 并释放容量；超时路径保留二者。
            if (handle.exited) {
                if (this.handle === handle) this.handle = undefined;
                this.releaseWorkerSlot();
            }
        }
    }

    private rejectQueued(error: Error): void {
        const queued = this.queue.splice(0);
        for (const request of queued) {
            this.clearQueueWait(request);
            request.reject(error);
        }
    }

    private async ensureStarted(signal: AbortSignal, onPermit: () => void): Promise<void> {
        if (this.stopPromise) await this.stopPromise;
        if (this.closed) throw new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB 工作区已关闭。');
        if (this.handle && this.startPromise) await this.startPromise;
        if (this.handle) onPermit();
        if (!this.handle) {
            const promise = this.start(signal, onPermit);
            this.startPromise = promise;
            try {
                await promise;
            } catch (error) {
                if (this.startPromise === promise) this.startPromise = undefined;
                throw error;
            }
        }
        if (!this.handle || this.handle.exited) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB Worker 已退出。');
        }
    }

    private async start(signal: AbortSignal, onPermit: () => void): Promise<void> {
        await this.acquireWorkerSlot(signal);
        onPermit();
        let acquired = true;
        let handle: WorkerHandle | undefined;
        try {
            if (signal.aborted) throw abortReason(signal, new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '请求已被取消。'));
            if (this.closed) throw new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB 工作区已关闭。');
            const now = Date.now();
            this.restarts = this.restarts.filter((timestamp) => now - timestamp < RESTART_WINDOW_MS);
            if (this.restarts.length >= MAX_RESTARTS_IN_WINDOW) {
                throw new DuckDbToolError(
                    DUCKDB_ERROR_CODES.workerUnavailable,
                    `DuckDB Worker 在 ${RESTART_WINDOW_MS / 1000}s 内崩溃 ${this.restarts.length} 次，已暂停重启。请检查 stderr 日志。`,
                    this.stderrTail.slice(-2000),
                );
            }

            const entry = resolveWorkerEntry(this.options.entryPath);
            if (!entry) {
                throw new DuckDbToolError(
                    DUCKDB_ERROR_CODES.workerUnavailable,
                    '未找到 duckdbWorker 入口。请先运行 `pnpm --filter deepseek-ide-agent-electron run build:duckdb-worker`，或设置 DUCKDB_WORKER_ENTRY。',
                );
            }
            const execPath = this.options.nodePath || process.env.DUCKDB_NODE_PATH || process.execPath;
            const isElectronRuntime = Boolean(process.versions.electron);
            const env: NodeJS.ProcessEnv = {
                ...process.env,
                ...(this.options.env || {}),
                ...(isElectronRuntime ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
                AGENT_SESSION_ID: this.agentSessionId,
                AGENT_SESSION_DIR: this.agentSessionDir,
            };
            const nodePath = buildNodePath(entry);
            if (nodePath) env.NODE_PATH = env.NODE_PATH ? `${nodePath}${path.delimiter}${env.NODE_PATH}` : nodePath;
            const heapMb = readEnvInt('DUCKDB_WORKER_HEAP_MB', 2048, 256, 65536);
            const child = spawn(execPath, [`--max-old-space-size=${heapMb}`, entry], {
                cwd: this.workspaceRoot,
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
            }) as ChildProcessWithoutNullStreams;
            let resolveExit = (): void => undefined;
            const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
            handle = {
                child,
                generation: ++this.generation,
                intentionalStop: false,
                exited: false,
                exitPromise,
                resolveExit,
            };
            this.handle = handle;
            this.startedAt = Date.now();
            this.pid = child.pid;
            this.stderrTail = '';

            child.stderr.setEncoding('utf8');
            child.stderr.on('data', (chunk: string | Buffer) => {
                if (this.handle === handle) this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-8000);
            });
            child.on('error', (error) => {
                if (this.handle === handle) {
                    this.stderrTail = `${this.stderrTail}\nspawn error: ${error.message}`.slice(-8000);
                }
            });

            const ready = new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new DuckDbToolError(
                        DUCKDB_ERROR_CODES.workerUnavailable,
                        `DuckDB Worker 启动超时（${READY_TIMEOUT_MS}ms）。`,
                        this.stderrTail.slice(-2000),
                    ));
                }, READY_TIMEOUT_MS);
                timer.unref?.();
                const lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
                lineReader.on('line', (line) => {
                    const parsed = this.parseMessage(line);
                    if (!parsed) return;
                    if ('type' in parsed && parsed.type === 'ready') {
                        clearTimeout(timer);
                        if (parsed.protocolVersion !== DUCKDB_PROTOCOL_VERSION) {
                            reject(new DuckDbToolError(
                                DUCKDB_ERROR_CODES.workerUnavailable,
                                `DuckDB Worker 协议版本不匹配：${parsed.protocolVersion} != ${DUCKDB_PROTOCOL_VERSION}。`,
                            ));
                        } else if (parsed.agentSessionId !== this.agentSessionId
                            || !parsed.agentSessionDir
                            || path.resolve(parsed.agentSessionDir) !== this.agentSessionDir) {
                            reject(new DuckDbToolError(
                                DUCKDB_ERROR_CODES.sessionMismatch,
                                `DuckDB Worker ready 的 Agent session 不匹配：期望 ${this.agentSessionId}，实际 ${parsed.agentSessionId ?? '(missing)'}。`,
                            ));
                        } else {
                            resolve();
                        }
                        return;
                    }
                    if ('type' in parsed && parsed.type === 'log') {
                        this.stderrTail = `${this.stderrTail}${parsed.message}\n`.slice(-8000);
                        return;
                    }
                    this.handleResponse(parsed, handle as WorkerHandle);
                });
                lineReader.on('close', () => {
                    clearTimeout(timer);
                    reject(new DuckDbToolError(
                        DUCKDB_ERROR_CODES.workerExited,
                        'DuckDB Worker 在就绪前退出。',
                        this.stderrTail.slice(-2000),
                    ));
                });
            });

            child.once('exit', (code) => {
                const current = handle as WorkerHandle;
                current.exited = true;
                current.resolveExit();
                if (this.handle !== current || this.generation !== current.generation) return;
                this.lastExit = { code, at: Date.now() };
                if (!current.intentionalStop) this.restarts.push(Date.now());
                const detail = this.stderrTail.slice(-2000);
                this.handle = undefined;
                this.startPromise = undefined;
                this.rejectAll(new DuckDbToolError(
                    DUCKDB_ERROR_CODES.workerExited,
                    `DuckDB Worker 退出（code=${code ?? 'null'}）。下次调用会自动重启。`,
                    detail,
                ));
                this.releaseWorkerSlot();
            });

            await ready;
            if (this.handle !== handle || handle.exited) {
                throw new DuckDbToolError(DUCKDB_ERROR_CODES.workerExited, 'DuckDB Worker 在启动期间退出。');
            }
            console.log(`[DuckDbWorker] started pid=${child.pid} agent=${this.agentSessionId} workspace=${this.workspaceRoot}`);
            await this.send('open', {
                dbPath: path.join(this.agentSessionDir, '.duckdb', 'kg.duckdb'),
                workspaceRoot: this.workspaceRoot,
                agentSessionDir: this.agentSessionDir,
                tempDir: path.join(this.agentSessionDir, '.duckdb', 'tmp'),
                memoryLimitMb: this.options.memoryLimitMb,
                threads: this.options.threads,
            }, READY_TIMEOUT_MS * 3);
            acquired = false; // 正常运行期间由 stop/exit 释放额度。
        } catch (error) {
            if (handle && !handle.exited) {
                handle.intentionalStop = true;
                try {
                    handle.child.kill();
                } catch {
                    // ignore
                }
                await handle.exitPromise;
            }
            if (this.handle === handle) this.handle = undefined;
            if (acquired) this.releaseWorkerSlot();
            throw error;
        }
    }

    private send(
        op: DuckDbOperation,
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const handle = this.handle;
        if (!handle || handle.exited) {
            return Promise.reject(new DuckDbToolError(DUCKDB_ERROR_CODES.workerUnavailable, 'DuckDB Worker 未运行。'));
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
            const recycle = (error: Error): void => {
                this.write({ type: 'cancel', id, ...this.agentSessionFields() }, handle);
                finish(error);
                if (this.handle === handle && !handle.exited) {
                    void this.stop().catch((stopError) => {
                        console.error(`[DuckDbWorker] recycle did not complete for ${this.workspaceRoot}: ${(stopError as Error).message}`);
                    });
                }
            };
            const onAbort = () => recycle(new DuckDbToolError(DUCKDB_ERROR_CODES.interrupted, '请求已被取消。'));
            const entry: PendingRequest = { finish };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            entry.timer = setTimeout(() => {
                recycle(new DuckDbToolError(
                    DUCKDB_ERROR_CODES.workerTimeout,
                    `DuckDB 请求超时（${Math.round(timeoutMs / 1000)}s）：${op}。可用 kg_analyze iterations / kg_query 更严格的过滤条件降低规模。`,
                ));
            }, timeoutMs);
            entry.timer.unref?.();
            this.pending.set(id, entry);
            const written = this.write({ id, op, payload, timeoutMs, ...this.agentSessionFields() }, handle);
            if (!written) {
                finish(new DuckDbToolError(
                    DUCKDB_ERROR_CODES.workerExited,
                    'DuckDB Worker 管道已关闭。',
                    this.stderrTail.slice(-2000),
                ));
            }
        });
    }

    private agentSessionFields(): { agentSessionId: string; agentSessionDir: string } {
        return { agentSessionId: this.agentSessionId, agentSessionDir: this.agentSessionDir };
    }

    private write(message: Record<string, unknown>, handle = this.handle): boolean {
        if (!handle || handle.exited || handle.child.stdin.destroyed) return false;
        try {
            handle.child.stdin.write(`${JSON.stringify(message)}\n`);
            return true;
        } catch {
            return false;
        }
    }

    private parseMessage(line: string): any {
        const text = line.trim();
        if (!text) return null;
        try {
            const parsed = JSON.parse(text);
            return isDuckDbWorkerMessage(parsed) ? parsed : null;
        } catch {
            this.stderrTail = `${this.stderrTail}${text}\n`.slice(-8000);
            return null;
        }
    }

    private handleResponse(message: any, handle: WorkerHandle): void {
        if (this.handle !== handle || this.generation !== handle.generation) return;
        const entry = this.pending.get(message.id);
        if (!entry) return;
        if (message.ok) entry.finish(undefined, message.result);
        else {
            entry.finish(new DuckDbToolError(
                message.error?.code || DUCKDB_ERROR_CODES.duckdbError,
                message.error?.message || 'DuckDB 执行失败。',
                message.error?.detail,
            ));
        }
    }

    private rejectAll(error: Error): void {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) entry.finish(error);
    }

    private touchIdle(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        if (this.closed || this.isPinned() || !this.handle) return;
        this.idleTimer = setTimeout(() => {
            if (this.busy || this.isPinned()) return;
            const idleMinutes = Math.max(1, Math.round(this.options.idleTimeoutMs / 60_000));
            console.log(
                `[DuckDbWorker] 空闲 ${idleMinutes} 分钟，回收 Worker（${this.workspaceRoot}）；`
                + '下次 kg_* 调用会自动重启（冷启动约 1 秒），可用 DUCKDB_IDLE_TIMEOUT_MS 调整。',
            );
            void this.stop().catch((error) => {
                console.error(`[DuckDbWorker] idle recycle did not complete for ${this.workspaceRoot}: ${(error as Error).message}`);
            });
        }, this.options.idleTimeoutMs);
        this.idleTimer.unref?.();
    }
}

function resolveWorkerEntry(explicit?: string): string | undefined {
    const resourcesRoot = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidates: (string | undefined)[] = [
        explicit,
        process.env.DUCKDB_WORKER_ENTRY,
        resourcesRoot ? path.join(resourcesRoot, 'app.asar', 'dist', 'workers', 'duckdbWorker.cjs') : undefined,
        resourcesRoot ? path.join(resourcesRoot, 'workers', 'duckdbWorker.cjs') : undefined,
        path.join(PROJECT_ROOT, 'electron', 'dist', 'workers', 'duckdbWorker.cjs'),
    ];
    for (const candidate of candidates) {
        if (!candidate) continue;
        try {
            if (fs.existsSync(candidate)) return candidate;
        } catch {
            // ignore
        }
    }
    return undefined;
}

/**
 * 打包后依赖分布在两处：JS 包在 asar 内，原生 .node/.dll 在 asar.unpacked。
 * worker 入口位于 resources/workers（asar 之外），必须同时补上这两条 NODE_PATH，
 * 否则 require('@duckdb/node-api') 在干净的生产机上会 MODULE_NOT_FOUND
 * （开发机因为能向上走到仓库 node_modules 而恰好通过）。
 */
function buildNodePath(entry: string): string | undefined {
    const resourcesRoot = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidates = [
        resourcesRoot ? path.join(resourcesRoot, 'app.asar', 'node_modules') : undefined,
        resourcesRoot ? path.join(resourcesRoot, 'app.asar.unpacked', 'node_modules') : undefined,
        path.join(path.dirname(entry), '..', '..', 'node_modules'),
        path.join(PROJECT_ROOT, 'server', 'node_modules'),
        path.join(PROJECT_ROOT, 'node_modules'),
    ];
    const existing: string[] = [];
    for (const candidate of candidates) {
        if (!candidate) continue;
        try {
            if (fs.existsSync(candidate) && !existing.includes(candidate)) existing.push(candidate);
        } catch {
            // ignore
        }
    }
    return existing.length ? existing.join(path.delimiter) : undefined;
}
