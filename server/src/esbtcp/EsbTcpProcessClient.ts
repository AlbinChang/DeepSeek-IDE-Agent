/**
 * ESB TCP Worker 客户端（Agent 侧唯一入口）。
 *
 * - 每个 Agent sessionId/sessionDir + 工作区一个 Worker；Worker 内管理该 Agent 的业务 TCP 会话。
 * - 请求/响应走 NDJSON over stdio；进程崩溃或空闲回收后，下次调用自动重启。
 * - 不同会话的请求可并行；同一会话的串行由 Worker 内部保证。
 * - 取消只中断目标会话的 socket，不影响同进程内其他会话。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import {
    ESB_TCP_ERROR_CODES,
    ESB_TCP_PROTOCOL_VERSION,
    EsbTcpError,
    isEsbTcpWorkerMessage,
    type EsbTcpAgentSessionScope,
    type EsbTcpOperation,
} from './esbTcpProtocol.js';
import { ESB_TCP_LIMITS } from './esbTcpCodec.js';
import { formatDuration } from './esbTcpUtil.js';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';

export interface EsbTcpClientOptions {
    /** 单次请求默认超时（未显式指定时使用）。 */
    defaultTimeoutMs?: number;
    /** 空闲多久后回收 Worker 进程。 */
    idleTimeoutMs?: number;
    /** 显式指定 Worker bundle 路径。 */
    entryPath?: string;
    /** 显式指定 Node/Electron 可执行文件。 */
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
}

export interface EsbTcpRunOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

export interface EsbTcpWorkerHandle {
    agentSessionId: string;
    agentSessionDir: string;
    workspaceRoot: string;
    running: boolean;
    pid?: number;
    startedAt?: number;
    lastUsedAt: number;
    pending: number;
}

interface PendingRequest {
    finish: (error?: Error, value?: unknown) => void;
    timer?: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const READY_TIMEOUT_MS = 20_000;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_IN_WINDOW = 5;
const STOP_GRACE_MS = 800;

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
}

function normalizeScope(scope: EsbTcpAgentSessionScope | undefined): EsbTcpAgentSessionScope {
    const sessionId = scope?.sessionId?.trim() ?? '';
    const sessionDir = scope?.sessionDir?.trim() ?? '';
    if (!sessionId || !sessionDir) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.agentSessionRequired,
            'ESB TCP 生产调用必须提供非空 Agent sessionId/sessionDir；业务 TCP sessionId 不能替代 Agent scope。',
        );
    }
    return { sessionId, sessionDir: path.resolve(sessionDir) };
}

function workerKey(scope: EsbTcpAgentSessionScope, workspaceRoot: string): string {
    return JSON.stringify([scope.sessionId, scope.sessionDir, path.resolve(workspaceRoot)]);
}

export class EsbTcpProcessClient {
    private static instance?: EsbTcpProcessClient;

    private readonly workers = new Map<string, WorkspaceWorker>();
    /** 工作区 → 保活计数（长任务期间阻止空闲回收）。 */
    private readonly keepAliveCounts = new Map<string, number>();
    private readonly options: Required<Pick<EsbTcpClientOptions, 'defaultTimeoutMs' | 'idleTimeoutMs'>> &
        Pick<EsbTcpClientOptions, 'entryPath' | 'nodePath' | 'env'>;

    public static getInstance(): EsbTcpProcessClient {
        if (!EsbTcpProcessClient.instance) {
            EsbTcpProcessClient.instance = new EsbTcpProcessClient();
        }
        return EsbTcpProcessClient.instance;
    }

    constructor(options: EsbTcpClientOptions = {}) {
        this.options = {
            defaultTimeoutMs: options.defaultTimeoutMs
                ?? readEnvInt('ESB_TCP_REQUEST_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1_000, ESB_TCP_LIMITS.readTimeoutMaxMs),
            idleTimeoutMs: options.idleTimeoutMs
                ?? readEnvInt('ESB_TCP_IDLE_TIMEOUT_MS', ESB_TCP_LIMITS.sessionIdleTimeoutDefaultMs, 30_000, 3_600_000),
            entryPath: options.entryPath,
            nodePath: options.nodePath,
            env: options.env,
        };
    }

    /** 向工作区 Worker 发一条请求；Worker 不存在或已回收时自动启动。 */
    public async run(
        agentScope: EsbTcpAgentSessionScope,
        workspaceRoot: string,
        op: Exclude<EsbTcpOperation, 'ping'> | 'ping',
        payload: Record<string, unknown> = {},
        options: EsbTcpRunOptions = {},
    ): Promise<unknown> {
        if (process.env.ESB_TCP_DISABLED === '1') {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.workerUnavailable,
                'TCP 会话能力已被 ESB_TCP_DISABLED=1 关闭。',
            );
        }
        const scope = normalizeScope(agentScope);
        const worker = this.getOrCreateWorker(scope, workspaceRoot);
        return await worker.run(
            op,
            payload,
            options.timeoutMs ?? this.options.defaultTimeoutMs,
            options.signal,
        );
    }

    public listWorkers(agentScope: EsbTcpAgentSessionScope, workspaceRoot?: string): EsbTcpWorkerHandle[] {
        const scope = normalizeScope(agentScope);
        const root = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
        return Array.from(this.workers.values())
            .filter((worker) => worker.belongsTo(scope) && (!root || worker.workspaceRoot === root))
            .map((worker) => worker.handle());
    }

    public hasWorker(agentScope: EsbTcpAgentSessionScope, workspaceRoot: string): boolean {
        const scope = normalizeScope(agentScope);
        return Boolean(this.workers.get(workerKey(scope, workspaceRoot))?.isRunning);
    }

    public async closeWorkspace(agentScope: EsbTcpAgentSessionScope, workspaceRoot: string): Promise<void> {
        const scope = normalizeScope(agentScope);
        const key = workerKey(scope, workspaceRoot);
        this.keepAliveCounts.delete(key);
        const worker = this.workers.get(key);
        this.workers.delete(key);
        if (worker) await worker.stop();
    }

    public async closeAgentSession(agentScope: EsbTcpAgentSessionScope): Promise<void> {
        const scope = normalizeScope(agentScope);
        const entries = Array.from(this.workers.entries()).filter(([, worker]) => worker.belongsTo(scope));
        for (const [key] of entries) {
            this.workers.delete(key);
            this.keepAliveCounts.delete(key);
        }
        await Promise.all(entries.map(([, worker]) => worker.stop()));
    }

    public async shutdownAll(): Promise<void> {
        const workers = Array.from(this.workers.values());
        this.workers.clear();
        this.keepAliveCounts.clear();
        await Promise.all(workers.map(async (worker) => await worker.stop()));
    }

    /**
     * 长任务保活：调用期间不回收该工作区的 Worker（否则中途休眠会导致所有会话断链）。
     * 返回释放函数（可重复调用）。
     */
    public acquireKeepAlive(agentScope: EsbTcpAgentSessionScope, workspaceRoot: string): () => void;
    /** @deprecated 仅保留源码兼容；运行时缺少 Agent scope 会明确失败。 */
    public acquireKeepAlive(workspaceRoot: string): () => void;
    public acquireKeepAlive(agentScope: EsbTcpAgentSessionScope | string, workspaceRoot?: string): () => void {
        const scope = normalizeScope(typeof agentScope === 'string' ? undefined : agentScope);
        if (typeof agentScope === 'string' || !workspaceRoot) {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.agentSessionRequired, 'acquireKeepAlive 需要 Agent scope 与 workspaceRoot。');
        }
        const key = workerKey(scope, workspaceRoot);
        this.keepAliveCounts.set(key, (this.keepAliveCounts.get(key) ?? 0) + 1);
        this.workers.get(key)?.notifyPinChanged();
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = Math.max(0, (this.keepAliveCounts.get(key) ?? 1) - 1);
            if (next === 0) this.keepAliveCounts.delete(key);
            else this.keepAliveCounts.set(key, next);
            this.workers.get(key)?.notifyPinChanged();
        };
    }

    public describeIdlePolicy(agentScope: EsbTcpAgentSessionScope, workspaceRoot: string): { idleTimeoutMs: number; keepAlive: number; workers: number } {
        const scope = normalizeScope(agentScope);
        const root = path.resolve(workspaceRoot);
        const key = workerKey(scope, root);
        return {
            idleTimeoutMs: this.options.idleTimeoutMs,
            keepAlive: this.keepAliveCounts.get(key) ?? 0,
            workers: Array.from(this.workers.values())
                .filter((worker) => worker.belongsTo(scope) && worker.workspaceRoot === root).length,
        };
    }

    private getOrCreateWorker(agentScope: EsbTcpAgentSessionScope, workspaceRoot: string): WorkspaceWorker {
        const scope = normalizeScope(agentScope);
        const root = path.resolve(workspaceRoot);
        const key = workerKey(scope, root);
        const existing = this.workers.get(key);
        if (existing) return existing;
        const worker = new WorkspaceWorker(
            scope,
            root,
            this.options,
            () => (this.keepAliveCounts.get(key) ?? 0) > 0,
        );
        this.workers.set(key, worker);
        return worker;
    }
}

class WorkspaceWorker {
    public lastUsedAt = Date.now();

    private child?: ChildProcessWithoutNullStreams;
    private startPromise?: Promise<void>;
    private readonly pending = new Map<number, PendingRequest>();
    private sequence = 0;
    private stderrTail = '';
    private idleTimer?: NodeJS.Timeout;
    private restarts: number[] = [];
    private stopping = false;
    private stopPromise?: Promise<void>;
    private pidValue?: number;
private startedAtValue?: number;
    /** 进程代际：旧 worker 的 exit 回调不得修改新 worker 的状态。 */
    private generation = 0;

    constructor(
        public readonly agentScope: EsbTcpAgentSessionScope,
        public readonly workspaceRoot: string,
        private readonly options: {
            defaultTimeoutMs: number;
            idleTimeoutMs: number;
            entryPath?: string;
            nodePath?: string;
            env?: NodeJS.ProcessEnv;
        },
        /** 长任务保活期间不得回收。 */
        private readonly isPinned: () => boolean = () => false,
    ) {}

    public belongsTo(scope: EsbTcpAgentSessionScope): boolean {
        return this.agentScope.sessionId === scope.sessionId && this.agentScope.sessionDir === scope.sessionDir;
    }

    public get isRunning(): boolean {
        return Boolean(this.child);
    }

    public handle(): EsbTcpWorkerHandle {
        return {
            agentSessionId: this.agentScope.sessionId,
            agentSessionDir: this.agentScope.sessionDir,
            workspaceRoot: this.workspaceRoot,
            running: this.isRunning,
            pid: this.pidValue,
            startedAt: this.startedAtValue,
            lastUsedAt: this.lastUsedAt,
            pending: this.pending.size,
        };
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
        op: string,
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        if (signal?.aborted) {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.interrupted, '请求已被取消。');
        }
        await this.ensureStarted();
        if (signal?.aborted) {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.interrupted, '请求已被取消。');
        }
        try {
            return await this.send(op, payload, timeoutMs, signal);
        } finally {
            this.lastUsedAt = Date.now();
            this.touchIdle();
        }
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
        // 旧进程的 exit 回调失效，避免误清新 worker 的引用。
        this.generation += 1;
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        this.rejectAll(new EsbTcpError(ESB_TCP_ERROR_CODES.workerExited, 'TCP Worker 已关闭。'));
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
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.workerUnavailable,
                `TCP Worker 在 ${RESTART_WINDOW_MS / 1000}s 内崩溃 ${this.restarts.length} 次，已暂停重启。`,
                { detail: this.stderrTail.slice(-2000) },
            );
        }

        const entry = resolveWorkerEntry(this.options.entryPath);
        if (!entry) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.workerUnavailable,
                '未找到 esbTcpWorker 入口。请先运行 `pnpm --filter deepseek-ide-agent-electron run build:esb-tcp-worker`，'
                + '或设置 ESB_TCP_WORKER_ENTRY。',
            );
        }

        const execPath = this.options.nodePath || process.env.ESB_TCP_NODE_PATH || process.execPath;
        const isElectronRuntime = Boolean(process.versions.electron);
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(this.options.env || {}),
            ...(isElectronRuntime ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
            AGENT_SESSION_ID: this.agentScope.sessionId,
            AGENT_SESSION_DIR: this.agentScope.sessionDir,
        };

        const heapMb = readEnvInt('ESB_TCP_WORKER_HEAP_MB', 256, 128, 8192);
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

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string | Buffer) => {
            this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-8000);
        });
        child.on('error', (error) => {
            this.stderrTail = `${this.stderrTail}\nspawn error: ${error.message}`.slice(-8000);
        });

        const ready = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new EsbTcpError(
                    ESB_TCP_ERROR_CODES.workerUnavailable,
                    `TCP Worker 启动超时（${READY_TIMEOUT_MS}ms）。`,
                    { detail: this.stderrTail.slice(-2000) },
                ));
            }, READY_TIMEOUT_MS);
            timer.unref?.();

            const lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
            lineReader.on('line', (line) => {
                const parsed = this.parseMessage(line);
                if (!parsed) return;
                if ('type' in parsed && parsed.type === 'ready') {
                    if (parsed.protocolVersion !== ESB_TCP_PROTOCOL_VERSION) {
                        clearTimeout(timer);
                        reject(new EsbTcpError(
                            ESB_TCP_ERROR_CODES.workerUnavailable,
                            `TCP Worker 协议版本不匹配：${parsed.protocolVersion} != ${ESB_TCP_PROTOCOL_VERSION}。`,
                        ));
                        return;
                    }
                    if (parsed.agentSessionId !== this.agentScope.sessionId
                        || !parsed.agentSessionDir
                        || path.resolve(parsed.agentSessionDir) !== this.agentScope.sessionDir) {
                        clearTimeout(timer);
                        reject(new EsbTcpError(
                            ESB_TCP_ERROR_CODES.agentSessionMismatch,
                            `TCP Worker ready 的 Agent session 不匹配：期望 ${this.agentScope.sessionId}，实际 ${parsed.agentSessionId ?? '(missing)'}。`,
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
                reject(new EsbTcpError(
                    ESB_TCP_ERROR_CODES.workerExited,
                    'TCP Worker 在就绪前退出。',
                    { detail: this.stderrTail.slice(-2000) },
                ));
            });
        });

child.once('exit', (code) => {
            // 旧代进程退出（宽限期后 kill、新 worker 已启动）不得清除新 worker 的状态。
            if (this.generation !== generation || this.child !== child) return;
            // 只有非预期退出才计入崩溃窗口；空闲回收/主动关闭不算。
            if (!this.stopping) this.restarts.push(Date.now());
            this.child = undefined;
            this.startPromise = undefined;
            this.rejectAll(new EsbTcpError(
                ESB_TCP_ERROR_CODES.workerExited,
                `TCP Worker 退出（code=${code ?? 'null'}）。下次调用会自动重启。`,
                { detail: this.stderrTail.slice(-2000) },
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

        console.log(`[EsbTcpWorker] started pid=${child.pid} agent=${this.agentScope.sessionId} workspace=${this.workspaceRoot}`);
    }

    private send(
        op: string,
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const child = this.child;
        if (!child) {
            return Promise.reject(new EsbTcpError(
                ESB_TCP_ERROR_CODES.workerUnavailable,
                'TCP Worker 未运行。',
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
                this.write({ type: 'cancel', id, ...this.agentSessionFields() });
                finish(new EsbTcpError(ESB_TCP_ERROR_CODES.interrupted, '请求已被取消。'));
            };
            const entry: PendingRequest = { finish };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            entry.timer = setTimeout(() => {
                this.write({ type: 'cancel', id, ...this.agentSessionFields() });
                finish(new EsbTcpError(
                    ESB_TCP_ERROR_CODES.readTimeout,
                    `TCP 请求超时（${Math.round(timeoutMs / 1000)}s）：${op}。`,
                    { hint: '必要时调大 timeoutMs/readTimeoutMs，并用 esb_tcp_send 的 dryRun 先核对组包参数。' },
                ));
            }, timeoutMs);
            entry.timer.unref?.();
            this.pending.set(id, entry);

            const written = this.write({ id, op, payload, timeoutMs, ...this.agentSessionFields() });
            if (!written) {
                finish(new EsbTcpError(
                    ESB_TCP_ERROR_CODES.workerExited,
                    'TCP Worker 管道已关闭。',
                    { detail: this.stderrTail.slice(-2000) },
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
            return isEsbTcpWorkerMessage(parsed) ? parsed : null;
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
        entry.finish(new EsbTcpError(
            message.error?.code || ESB_TCP_ERROR_CODES.readTimeout,
            message.error?.message || 'TCP 执行失败。',
            {
                detail: message.error?.detail ? String(message.error.detail) : undefined,
                hint: message.error?.hint,
                traceId: message.error?.traceId,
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
            if (this.pending.size > 0 || this.isPinned()) return;
            console.log(
                `[EsbTcpWorker] 空闲 ${formatDuration(this.options.idleTimeoutMs)}，回收 Worker（工作区 ${this.workspaceRoot}）；`
                + '下次 esb_tcp_* 调用会自动重启，可用 ESB_TCP_IDLE_TIMEOUT_MS 调整。',
            );
            void this.stop();
        }, this.options.idleTimeoutMs);
        this.idleTimer.unref?.();
    }
}

function resolveWorkerEntry(explicit?: string): string | undefined {
    const resourcesRoot = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidates: (string | undefined)[] = [
        explicit,
        process.env.ESB_TCP_WORKER_ENTRY,
        resourcesRoot
            ? path.join(resourcesRoot, 'app.asar', 'dist', 'workers', 'esbTcpWorker.cjs')
            : undefined,
        resourcesRoot
            ? path.join(resourcesRoot, 'workers', 'esbTcpWorker.cjs')
            : undefined,
        path.join(PROJECT_ROOT, 'electron', 'dist', 'workers', 'esbTcpWorker.cjs'),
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
