/**
 * PostgreSQL 连接会话管理器（Agent 侧唯一入口）。
 *
 * - 每个 Agent sessionId/sessionDir + connectionId 一个 Worker；Worker 内只维持一个 pg.Client。
 * - 请求/响应走 NDJSON over stdio；进程崩溃或空闲回收后，下次调用自动重启并重连。
 * - 会话生命周期：open → connected → idle → (query…) → closed；长时间空闲自动回收。
 * - 禁止任何调用方绕过此客户端直连数据库。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import {
    PG_ERROR_CODES,
    PG_PROTOCOL_VERSION,
    PgToolError,
    isPgWorkerMessage,
    type PgAgentSessionScope,
    type PgOperation,
} from './pgProtocol.js';
import { PG_LIMITS } from './pgSqlGuard.js';
import type { PgConnectionConfig } from './pgConfig.js';
import { redactSecrets } from './pgConfig.js';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';

export interface PgClientOptions {
    /** 单次请求默认超时（实际使用语句超时 + 余量）。 */
    queryTimeoutMs?: number;
    /** 空闲多久后自动回收 Worker。 */
    idleTimeoutMs?: number;
    /** 同时存活的会话（Worker）上限。 */
    maxSessions?: number;
    /** 显式指定 Worker bundle 路径。 */
    entryPath?: string;
    /** 显式指定 Node/Electron 可执行文件。 */
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
}

export interface PgRunOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

export interface PgSessionHandle {
    agentSessionId: string;
    agentSessionDir: string;
    connectionId: string;
    workspaceRoot: string;
    running: boolean;
    busy: boolean;
    pid?: number;
    startedAt?: number;
    lastUsedAt: number;
}

interface PendingRequest {
    finish: (error?: Error, value?: unknown) => void;
    timer?: NodeJS.Timeout;
}

const DEFAULT_QUERY_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = PG_LIMITS.sessionIdleTimeoutDefaultMs;
const DEFAULT_MAX_SESSIONS = PG_LIMITS.sessionsMax;
const READY_TIMEOUT_MS = 20_000;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_IN_WINDOW = 5;
const STOP_GRACE_MS = 800;

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
}

function normalizeScope(scope: PgAgentSessionScope | undefined): PgAgentSessionScope {
    const sessionId = scope?.sessionId?.trim() ?? '';
    const sessionDir = scope?.sessionDir?.trim() ?? '';
    if (!sessionId || !sessionDir) {
        throw new PgToolError(
            PG_ERROR_CODES.sessionRequired,
            'PostgreSQL 生产调用必须提供非空 Agent sessionId/sessionDir；connectionId 不能替代 Agent scope。',
        );
    }
    return { sessionId, sessionDir: path.resolve(sessionDir) };
}

function agentRootKey(scope: PgAgentSessionScope, workspaceRoot: string): string {
    return JSON.stringify([scope.sessionId, scope.sessionDir, path.resolve(workspaceRoot)]);
}

export class PgProcessClient {
    private static instance?: PgProcessClient;

    private readonly sessions = new Map<string, PgSession>();
    /** 工作区 → 保活计数（长任务期间阻止空闲回收）。 */
    private readonly keepAliveCounts = new Map<string, number>();
    private readonly options: Required<Pick<PgClientOptions, 'queryTimeoutMs' | 'idleTimeoutMs' | 'maxSessions'>> &
        Pick<PgClientOptions, 'entryPath' | 'nodePath' | 'env'>;

    public static getInstance(): PgProcessClient {
        if (!PgProcessClient.instance) {
            PgProcessClient.instance = new PgProcessClient();
        }
        return PgProcessClient.instance;
    }

    constructor(options: PgClientOptions = {}) {
        this.options = {
            queryTimeoutMs: options.queryTimeoutMs
                ?? readEnvInt('PG_QUERY_TIMEOUT_MS', DEFAULT_QUERY_TIMEOUT_MS, 1_000, PG_LIMITS.statementTimeoutMaxMs),
            idleTimeoutMs: options.idleTimeoutMs
                ?? readEnvInt('PG_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 10_000, 3_600_000),
            maxSessions: options.maxSessions ?? readEnvInt('PG_MAX_SESSIONS', DEFAULT_MAX_SESSIONS, 1, 16),
            entryPath: options.entryPath,
            nodePath: options.nodePath,
            env: options.env,
        };
    }

    /** 打开（或复用）一条连接的会话；force=true 时先断开重建。 */
    public async openSession(
        agentScope: PgAgentSessionScope,
        workspaceRoot: string,
        connection: PgConnectionConfig,
        options: { force?: boolean } & PgRunOptions = {},
    ): Promise<unknown> {
        const scope = normalizeScope(agentScope);
        const session = this.getOrCreateSession(scope, workspaceRoot, connection);
        return await session.run(
            'connect',
            { connection, force: options.force === true },
            options.timeoutMs ?? Math.max(this.options.queryTimeoutMs, connection.connectTimeoutMs ?? 0),
            options.signal,
        );
    }

    /** 向会话发一条请求；会话不存在或已回收时自动重连。 */
    public async run(
        agentScope: PgAgentSessionScope,
        workspaceRoot: string,
        connection: PgConnectionConfig,
        op: Exclude<PgOperation, 'connect'>,
        payload: Record<string, unknown> = {},
        options: PgRunOptions = {},
    ): Promise<unknown> {
        if (process.env.PG_DISABLED === '1') {
            throw new PgToolError(
                PG_ERROR_CODES.workerUnavailable,
                'PostgreSQL 访问能力已被 PG_DISABLED=1 关闭。',
            );
        }
        const scope = normalizeScope(agentScope);
        const session = this.getOrCreateSession(scope, workspaceRoot, connection);
        return await session.run(op, payload, options.timeoutMs ?? this.options.queryTimeoutMs, options.signal);
    }

    /** 向已存在的会话发一条请求（不改变连接配置；用于状态查询）。 */
    public async runExisting(
        agentScope: PgAgentSessionScope,
        workspaceRoot: string,
        connectionId: string,
        op: Exclude<PgOperation, 'connect'>,
        payload: Record<string, unknown> = {},
        options: PgRunOptions = {},
    ): Promise<unknown> {
        const scope = normalizeScope(agentScope);
        const session = this.sessions.get(sessionKey(scope, workspaceRoot, connectionId));
        if (!session) {
            throw new PgToolError(
                PG_ERROR_CODES.notConnected,
                `会话 ${connectionId} 不存在，请先调用 pg_open_session。`,
            );
        }
        return await session.run(op, payload, options.timeoutMs ?? this.options.queryTimeoutMs, options.signal);
    }

    public async closeSession(
        agentScope: PgAgentSessionScope,
        workspaceRoot: string,
        connectionId?: string,
    ): Promise<string[]> {
        const scope = normalizeScope(agentScope);
        const root = path.resolve(workspaceRoot);
        const closed: string[] = [];
        for (const [key, session] of Array.from(this.sessions.entries())) {
            if (!session.belongsTo(scope) || session.workspaceRoot !== root) continue;
            if (connectionId && session.connectionId !== connectionId) continue;
            this.sessions.delete(key);
            this.keepAliveCounts.delete(agentRootKey(scope, root));
            await session.close();
            closed.push(session.connectionId);
        }
        return closed;
    }

    public async closeWorkspace(agentScope: PgAgentSessionScope, workspaceRoot: string): Promise<void> {
        await this.closeSession(agentScope, workspaceRoot);
    }

    /** 精确清理一个 Agent 会话，不影响同 user/workspace/connectionId 的其它会话。 */
    public async closeAgentSession(agentScope: PgAgentSessionScope): Promise<void> {
        const scope = normalizeScope(agentScope);
        const entries = Array.from(this.sessions.entries()).filter(([, session]) => session.belongsTo(scope));
        for (const [key] of entries) this.sessions.delete(key);
        for (const key of Array.from(this.keepAliveCounts.keys())) {
            const parsed = JSON.parse(key) as [string, string, string];
            if (parsed[0] === scope.sessionId && parsed[1] === scope.sessionDir) this.keepAliveCounts.delete(key);
        }
        await Promise.all(entries.map(([, session]) => session.close()));
    }

    public async shutdownAll(): Promise<void> {
        const sessions = Array.from(this.sessions.values());
        this.sessions.clear();
        this.keepAliveCounts.clear();
        await Promise.all(sessions.map((session) => session.close()));
    }

    /** 只读诊断：当前存活/曾打开的会话。 */
    public listSessions(agentScope: PgAgentSessionScope, workspaceRoot?: string): PgSessionHandle[] {
        const scope = normalizeScope(agentScope);
        const root = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
        return Array.from(this.sessions.values())
            .filter((session) => session.belongsTo(scope) && (!root || session.workspaceRoot === root))
            .map((session) => session.handle());
    }

    public hasSession(agentScope: PgAgentSessionScope, workspaceRoot: string, connectionId: string): boolean {
        const scope = normalizeScope(agentScope);
        const session = this.sessions.get(sessionKey(scope, workspaceRoot, connectionId));
        return Boolean(session?.isRunning);
    }

    /**
     * 长任务保活：调用期间不回收该工作区的 PG 会话。
     * 返回释放函数（可重复调用）。
     */
    public acquireKeepAlive(agentScope: PgAgentSessionScope, workspaceRoot: string): () => void;
    /** @deprecated 仅保留源码兼容；运行时缺少 Agent scope 会明确失败。 */
    public acquireKeepAlive(workspaceRoot: string): () => void;
    public acquireKeepAlive(agentScope: PgAgentSessionScope | string, workspaceRoot?: string): () => void {
        const scope = normalizeScope(typeof agentScope === 'string' ? undefined : agentScope);
        if (typeof agentScope === 'string' || !workspaceRoot) {
            throw new PgToolError(PG_ERROR_CODES.sessionRequired, 'acquireKeepAlive 需要 Agent scope 与 workspaceRoot。');
        }
        const key = agentRootKey(scope, workspaceRoot);
        this.keepAliveCounts.set(key, (this.keepAliveCounts.get(key) ?? 0) + 1);
        for (const session of this.sessions.values()) {
            if (session.belongsTo(scope) && key === agentRootKey(scope, session.workspaceRoot)) session.notifyPinChanged();
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = Math.max(0, (this.keepAliveCounts.get(key) ?? 1) - 1);
            if (next === 0) this.keepAliveCounts.delete(key);
            else this.keepAliveCounts.set(key, next);
            for (const session of this.sessions.values()) {
                if (session.belongsTo(scope) && key === agentRootKey(scope, session.workspaceRoot)) session.notifyPinChanged();
            }
        };
    }

    public describeIdlePolicy(agentScope: PgAgentSessionScope, workspaceRoot: string): {
        idleTimeoutMs: number;
        keepAlive: number;
        sessions: number;
    } {
        const scope = normalizeScope(agentScope);
        const root = path.resolve(workspaceRoot);
        const key = agentRootKey(scope, root);
        return {
            idleTimeoutMs: this.options.idleTimeoutMs,
            keepAlive: this.keepAliveCounts.get(key) ?? 0,
            sessions: Array.from(this.sessions.values())
                .filter((session) => session.belongsTo(scope) && session.workspaceRoot === root).length,
        };
    }

    private getOrCreateSession(
        agentScope: PgAgentSessionScope,
        workspaceRoot: string,
        connection: PgConnectionConfig,
    ): PgSession {
        const scope = normalizeScope(agentScope);
        const root = path.resolve(workspaceRoot);
        const key = sessionKey(scope, root, connection.id);
        const existing = this.sessions.get(key);
        if (existing) {
            existing.updateConnection(connection);
            return existing;
        }

        if (this.sessions.size >= this.options.maxSessions) {
            const idle = Array.from(this.sessions.entries())
                .filter(([, session]) => !session.busy)
                .sort((left, right) => left[1].lastUsedAt - right[1].lastUsedAt)[0];
            if (idle) {
                this.sessions.delete(idle[0]);
void idle[1].close();
                console.log(`[PgWorker] evicted idle session ${idle[1].connectionId}`);
            }
        }

        const session = new PgSession(
            scope,
            root,
            connection,
            this.options,
            () => (this.keepAliveCounts.get(agentRootKey(scope, root)) ?? 0) > 0,
        );
        this.sessions.set(key, session);
        return session;
    }
}

function sessionKey(scope: PgAgentSessionScope, workspaceRoot: string, connectionId: string): string {
    return JSON.stringify([scope.sessionId, scope.sessionDir, path.resolve(workspaceRoot), connectionId]);
}

function formatIdleWindow(ms: number): string {
    return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.round(ms / 60_000)}m`;
}

class PgSession {
    public lastUsedAt = Date.now();
    public busy = false;

    private connection: PgConnectionConfig;
    private child?: ChildProcessWithoutNullStreams;
    private startPromise?: Promise<void>;
    private readonly pending = new Map<number, PendingRequest>();
    private queue: Promise<unknown> = Promise.resolve();
    private sequence = 0;
    private stderrTail = '';
    private idleTimer?: NodeJS.Timeout;
    private restarts: number[] = [];
    private stopping = false;
    private stopPromise?: Promise<void>;
    private pidValue?: number;
private startedAtValue?: number;
    private connected = false;
    /** 进程代际：旧 worker 的 exit 回调不得修改新 worker 的状态。 */
    private generation = 0;
    /** 会话是否已关闭；关闭后排队中的请求不再自动重连。 */
    private closed = false;

    constructor(
        public readonly agentScope: PgAgentSessionScope,
        public readonly workspaceRoot: string,
        connection: PgConnectionConfig,
        private readonly options: {
            queryTimeoutMs: number;
            idleTimeoutMs: number;
            entryPath?: string;
            nodePath?: string;
            env?: NodeJS.ProcessEnv;
        },
        /** 长任务保活期间不得回收。 */
        private readonly isPinned: () => boolean = () => false,
    ) {
        this.connection = connection;
    }

    public belongsTo(scope: PgAgentSessionScope): boolean {
        return this.agentScope.sessionId === scope.sessionId && this.agentScope.sessionDir === scope.sessionDir;
    }

    public get connectionId(): string {
        return this.connection.id;
    }

    public get isRunning(): boolean {
        return Boolean(this.child);
    }

    public handle(): PgSessionHandle {
        return {
            agentSessionId: this.agentScope.sessionId,
            agentSessionDir: this.agentScope.sessionDir,
            connectionId: this.connection.id,
            workspaceRoot: this.workspaceRoot,
            running: this.isRunning,
            busy: this.busy,
            pid: this.pidValue,
            startedAt: this.startedAtValue,
            lastUsedAt: this.lastUsedAt,
        };
    }

    public updateConnection(connection: PgConnectionConfig): void {
        this.connection = connection;
    }

    public notifyPinChanged(): void {
        if (this.isPinned()) {
            if (this.idleTimer) clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
            return;
        }
        this.touchIdle();
    }

    public async run(
        op: PgOperation,
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        if (signal?.aborted) {
            throw new PgToolError(PG_ERROR_CODES.interrupted, '请求已被取消。');
        }
const task = async () => {
            if (this.closed) {
                throw new PgToolError(PG_ERROR_CODES.workerExited, 'PostgreSQL 会话已关闭，请重新打开连接。');
            }
            this.busy = true;
            try {
                await this.ensureStarted();
                if (signal?.aborted) {
                    throw new PgToolError(PG_ERROR_CODES.interrupted, '请求已被取消。');
                }
                if (op !== 'connect' && op !== 'ping' && !this.connected) {
                    await this.connectLocked();
                }
                const result = await this.send(op, payload, timeoutMs, signal);
                if (op === 'connect') {
                    this.connected = Boolean((result as { connected?: boolean } | undefined)?.connected);
                }
                return result;
            } finally {
                this.busy = false;
                this.lastUsedAt = Date.now();
                this.touchIdle();
            }
        };
        const result = this.queue.then(task, task);
        this.queue = result.then(() => undefined, () => undefined);
        return await result;
    }

/** 关闭会话：置 closed 后停止 worker，排队中的请求不会再触发重连。 */
    public async close(): Promise<void> {
        this.closed = true;
        await this.stop();
    }

    public async stop(): Promise<void> {
        if (this.stopPromise) return await this.stopPromise;
        this.stopPromise = this.stopInternal();
        try {
            await this.stopPromise;
        } finally {
            this.stopPromise = undefined;
        }
    }

private async stopInternal(): Promise<void> {
        this.stopping = true;
        // 使旧进程的 exit 回调失效：宽限期后 kill 的进程可能晚于新 worker 启动才真正退出。
        this.generation += 1;
        this.connected = false;
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        this.rejectAll(new PgToolError(PG_ERROR_CODES.workerExited, 'PostgreSQL Worker 已关闭。'));
        const child = this.child;
        this.child = undefined;
        this.startPromise = undefined;
        if (!child) return;
        try {
            child.stdin.end();
        } catch {
            // ignore
        }
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                try {
                    child.kill();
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
    }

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
        const generation = ++this.generation;
        const now = Date.now();
        this.restarts = this.restarts.filter((timestamp) => now - timestamp < RESTART_WINDOW_MS);
        if (this.restarts.length >= MAX_RESTARTS_IN_WINDOW) {
            throw new PgToolError(
                PG_ERROR_CODES.workerUnavailable,
                `PostgreSQL Worker 在 ${RESTART_WINDOW_MS / 1000}s 内崩溃 ${this.restarts.length} 次，已暂停重启。`,
                { detail: redactSecrets(this.stderrTail, [this.connection.password]).slice(-2000) },
            );
        }

        const entry = resolveWorkerEntry(this.options.entryPath);
        if (!entry) {
            throw new PgToolError(
                PG_ERROR_CODES.workerUnavailable,
                '未找到 pgWorker 入口。请先运行 `pnpm --filter deepseek-ide-agent-electron run build:pg-worker`，'
                + '或设置 PG_WORKER_ENTRY。',
            );
        }

        const execPath = this.options.nodePath || process.env.PG_NODE_PATH || process.execPath;
        const isElectronRuntime = Boolean(process.versions.electron);
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(this.options.env || {}),
                ...(isElectronRuntime ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
                AGENT_SESSION_ID: this.agentScope.sessionId,
                AGENT_SESSION_DIR: this.agentScope.sessionDir,
            };
        const nodePath = buildNodePath(entry);
        if (nodePath) {
            env.NODE_PATH = env.NODE_PATH ? `${nodePath}${path.delimiter}${env.NODE_PATH}` : nodePath;
        }

        const heapMb = readEnvInt('PG_WORKER_HEAP_MB', 512, 128, 8192);
        const child = spawn(execPath, [`--max-old-space-size=${heapMb}`, entry], {
            cwd: this.workspaceRoot,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        }) as ChildProcessWithoutNullStreams;
        this.child = child;
        this.startedAtValue = Date.now();
        this.pidValue = child.pid;
        this.stderrTail = '';
        this.connected = false;

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string | Buffer) => {
            this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-8000);
        });
        child.on('error', (error) => {
            this.stderrTail = `${this.stderrTail}\nspawn error: ${error.message}`.slice(-8000);
        });

        const ready = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new PgToolError(
                    PG_ERROR_CODES.workerUnavailable,
                    `PostgreSQL Worker 启动超时（${READY_TIMEOUT_MS}ms）。`,
                    { detail: redactSecrets(this.stderrTail, [this.connection.password]).slice(-2000) },
                ));
            }, READY_TIMEOUT_MS);
            timer.unref?.();

            const lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
            lineReader.on('line', (line) => {
                const parsed = this.parseMessage(line);
                if (!parsed) return;
                if ('type' in parsed && parsed.type === 'ready') {
                    if (parsed.protocolVersion !== PG_PROTOCOL_VERSION) {
                        clearTimeout(timer);
                        reject(new PgToolError(
                            PG_ERROR_CODES.workerUnavailable,
                            `PostgreSQL Worker 协议版本不匹配：${parsed.protocolVersion} != ${PG_PROTOCOL_VERSION}。`,
                        ));
                        return;
                    }
                    if (parsed.agentSessionId !== this.agentScope.sessionId
                        || !parsed.agentSessionDir
                        || path.resolve(parsed.agentSessionDir) !== this.agentScope.sessionDir) {
                        clearTimeout(timer);
                        reject(new PgToolError(
                            PG_ERROR_CODES.sessionMismatch,
                            `PostgreSQL Worker ready 的 Agent session 不匹配：期望 ${this.agentScope.sessionId}，实际 ${parsed.agentSessionId ?? '(missing)'}。`,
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
                reject(new PgToolError(
                    PG_ERROR_CODES.workerExited,
                    'PostgreSQL Worker 在就绪前退出。',
                    { detail: redactSecrets(this.stderrTail, [this.connection.password]).slice(-2000) },
                ));
            });
        });

child.once('exit', (code) => {
            // 旧代进程退出（宽限期后 kill、新 worker 已启动）不得清除新 worker 的状态。
            if (this.generation !== generation || this.child !== child) return;
            // 只有非预期退出才计入崩溃窗口；空闲回收/主动关闭不算。
            if (!this.stopping) this.restarts.push(Date.now());
            const detail = redactSecrets(this.stderrTail, [this.connection.password]).slice(-2000);
            this.child = undefined;
            this.startPromise = undefined;
            this.connected = false;
            this.rejectAll(new PgToolError(
                PG_ERROR_CODES.workerExited,
                `PostgreSQL Worker 退出（code=${code ?? 'null'}）。下次调用会自动重启。`,
                { detail },
            ));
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

        console.log(`[PgWorker] started pid=${child.pid} agent=${this.agentScope.sessionId} connection=${this.connection.id}`);
    }

    /** 在队列内部调用；不要在 run 之外直接调用。 */
    private async connectLocked(): Promise<void> {
        const result = await this.send('connect', { connection: this.connection }, this.options.queryTimeoutMs);
        if (result && typeof result === 'object' && (result as { connected?: boolean }).connected) {
            this.connected = true;
        }
    }

    private send(
        op: PgOperation,
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const child = this.child;
        if (!child) {
            return Promise.reject(new PgToolError(
                PG_ERROR_CODES.workerUnavailable,
                'PostgreSQL Worker 未运行。',
            ));
        }
        const id = ++this.sequence;
        return new Promise<unknown>((resolve, reject) => {
            const finish = (error?: Error, value?: unknown) => {
                if (entry.timer) clearTimeout(entry.timer);
                this.pending.delete(id);
                if (signal) signal.removeEventListener('abort', onAbort);
                if (error) {
                    if (op !== 'connect' && isConnectionLoss(error)) this.connected = false;
                    reject(error);
                } else {
                    resolve(value);
                }
            };
            const onAbort = () => {
                this.write({ type: 'cancel', id, ...this.agentSessionFields() });
                finish(new PgToolError(PG_ERROR_CODES.interrupted, '请求已被取消。'));
                this.connected = false;
                void this.stop();
            };
            const entry: PendingRequest = { finish };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            entry.timer = setTimeout(() => {
                this.write({ type: 'cancel', id, ...this.agentSessionFields() });
                finish(new PgToolError(
                    PG_ERROR_CODES.workerTimeout,
                    `PostgreSQL 请求超时（${Math.round(timeoutMs / 1000)}s）：${op}。`,
                    { hint: '可加 WHERE / LIMIT 缩小范围，或在配置中调整 statementTimeoutMs。' },
                ));
                // 客户端已放弃等待，Worker 里可能还有未结束的事务；直接回收进程，下次调用重连。
                this.connected = false;
                void this.stop();
            }, timeoutMs);
            entry.timer.unref?.();
            this.pending.set(id, entry);

            const written = this.write({ id, op, payload, timeoutMs, ...this.agentSessionFields() });
            if (!written) {
                finish(new PgToolError(
                    PG_ERROR_CODES.workerExited,
                    'PostgreSQL Worker 管道已关闭。',
                    { detail: redactSecrets(this.stderrTail, [this.connection.password]).slice(-2000) },
                ));
            }
        });
    }

    private agentSessionFields(): { agentSessionId: string; agentSessionDir: string } {
        return { agentSessionId: this.agentScope.sessionId, agentSessionDir: this.agentScope.sessionDir };
    }

    private write(message: Record<string, unknown>): boolean {
        const child = this.child;
        if (!child || child.stdin.destroyed) return false;
        try {
            child.stdin.write(`${JSON.stringify(message)}\n`);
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
            return isPgWorkerMessage(parsed) ? parsed : null;
        } catch {
            this.stderrTail = `${this.stderrTail}${text}\n`.slice(-8000);
            return null;
        }
    }

    private handleResponse(message: any): void {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.ok) {
            entry.finish(undefined, message.result);
            return;
        }
        const code = message.error?.code || PG_ERROR_CODES.pgError;
        entry.finish(new PgToolError(
            code,
            redactSecrets(message.error?.message || 'PostgreSQL 执行失败。', [this.connection.password]),
            {
                detail: message.error?.detail
                    ? redactSecrets(String(message.error.detail), [this.connection.password])
                    : undefined,
                hint: message.error?.hint,
                pgCode: message.error?.pgCode,
            },
        ));
    }

    private rejectAll(error: Error): void {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) {
            entry.finish(error);
        }
    }

    private touchIdle(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        if (this.stopping) return;
        if (this.isPinned()) return;
        this.idleTimer = setTimeout(() => {
            if (this.busy || this.isPinned()) return;
            console.log(
                `[PgWorker] 空闲 ${formatIdleWindow(this.options.idleTimeoutMs)}，回收会话 ${this.connection.id}；`
                + '下次 pg_* 调用会自动重连，可用 PG_IDLE_TIMEOUT_MS 调整。',
            );
            void this.stop();
        }, this.options.idleTimeoutMs);
        this.idleTimer.unref?.();
    }
}

function isConnectionLoss(error: Error): boolean {
    if (error instanceof PgToolError) {
        return error.code === PG_ERROR_CODES.connectFailed
            || error.code === PG_ERROR_CODES.workerExited
            || error.code === PG_ERROR_CODES.workerTimeout
            || error.code === PG_ERROR_CODES.interrupted;
    }
    return true;
}

function resolveWorkerEntry(explicit?: string): string | undefined {
    const resourcesRoot = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidates: (string | undefined)[] = [
        explicit,
        process.env.PG_WORKER_ENTRY,
        resourcesRoot
            ? path.join(resourcesRoot, 'app.asar', 'dist', 'workers', 'pgWorker.cjs')
            : undefined,
        resourcesRoot
            ? path.join(resourcesRoot, 'workers', 'pgWorker.cjs')
            : undefined,
        path.join(PROJECT_ROOT, 'electron', 'dist', 'workers', 'pgWorker.cjs'),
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

/** 打包后若把 pg 作为外部依赖，补一条 NODE_PATH 兜底。 */
function buildNodePath(entry: string): string | undefined {
    const resourcesRoot = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidates = [
        resourcesRoot
            ? path.join(resourcesRoot, 'app.asar.unpacked', 'node_modules')
            : undefined,
        path.join(path.dirname(entry), '..', '..', 'node_modules'),
        path.join(PROJECT_ROOT, 'server', 'node_modules'),
        path.join(PROJECT_ROOT, 'node_modules'),
    ];
    const existing: string[] = [];
    for (const candidate of candidates) {
        if (!candidate) continue;
        try {
            if (fs.existsSync(candidate) && !existing.includes(candidate)) {
                existing.push(candidate);
            }
        } catch {
            // ignore
        }
    }
    return existing.length ? existing.join(path.delimiter) : undefined;
}
