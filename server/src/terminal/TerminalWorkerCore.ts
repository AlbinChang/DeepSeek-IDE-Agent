/**
 * 终端 Worker 内的 PTY 宿主。
 *
 * 所有 node-pty、PowerShell、输出缓冲和会话定时器都运行在该模块所属进程，
 * 不依赖 Electron，因而可以用假 PTY 做确定性的单元测试。
 */
import { mkdir } from 'node:fs/promises';
import * as os from 'node:os';
import {
    TERMINAL_WORKER_PROTOCOL_VERSION,
    type MainToTerminalWorkerMessage,
    type TerminalCreateParams,
    type TerminalOutputChunk,
    type TerminalWorkerToMainMessage,
} from './terminalWorkerProtocol.js';

export interface TerminalPtyProcess {
    pid?: number;
    onData(listener: (data: string) => void): unknown;
    onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(): void;
}

export interface TerminalPtyModule {
    spawn(file: string, args: string[], options: Record<string, unknown>): TerminalPtyProcess;
}

interface TerminalSession {
    sessionId: string;
    ptyProcess: TerminalPtyProcess;
    userId: string;
    workDir: string;
    createdAt: number;
    lastActivity: number;
    outputBuffer: TerminalOutputChunk[];
    outputBufferChars: number;
    pendingOutput: string;
    flushTimer?: NodeJS.Timeout;
    initialPromptTimer?: NodeJS.Timeout;
    explicitlyDestroyed: boolean;
}

export interface TerminalWorkerCoreOptions {
    send(message: TerminalWorkerToMainMessage): void;
    defaultWorkDir: string;
    loadPty?: () => Promise<TerminalPtyModule>;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    sessionTimeoutMs?: number;
    outputBatchMs?: number;
    maxOutputBufferEntries?: number;
    maxOutputBufferChars?: number;
}

const DEFAULT_SESSION_TIMEOUT = 8 * 60 * 60 * 1000;
const DEFAULT_OUTPUT_BATCH_MS = 4;
const DEFAULT_MAX_BUFFER_ENTRIES = 500;
const DEFAULT_MAX_BUFFER_CHARS = 1024 * 1024;

async function defaultPtyLoader(): Promise<TerminalPtyModule> {
    // 保持为运行时依赖；Electron Worker 入口会注入 createRequire 版本以兼容 asar。
    const moduleName = 'node-pty';
    return await import(moduleName) as TerminalPtyModule;
}

function normalizeDimension(value: number | undefined, fallback: number, min: number): number {
    if (!Number.isFinite(value)) return fallback;
    return Math.min(1000, Math.max(min, Math.floor(value as number)));
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class TerminalWorkerCore {
    private readonly sessions = new Map<string, TerminalSession>();
    private readonly cleanupTimer: NodeJS.Timeout;
    private readonly loadPty: () => Promise<TerminalPtyModule>;
    private readonly env: NodeJS.ProcessEnv;
    private readonly platform: NodeJS.Platform;
    private readonly sessionTimeoutMs: number;
    private readonly outputBatchMs: number;
    private readonly maxOutputBufferEntries: number;
    private readonly maxOutputBufferChars: number;
    private ptyModule?: TerminalPtyModule;
    private disposed = false;
    /** 同一 sessionId 的 create 串行化：并发 create 会让先起的 PTY 失去引用（进程泄漏）。 */
    private readonly createQueues = new Map<string, Promise<void>>();

    constructor(private readonly options: TerminalWorkerCoreOptions) {
        this.loadPty = options.loadPty || defaultPtyLoader;
        this.env = options.env || process.env;
        this.platform = options.platform || process.platform;
        this.sessionTimeoutMs = options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT;
        this.outputBatchMs = options.outputBatchMs ?? DEFAULT_OUTPUT_BATCH_MS;
        this.maxOutputBufferEntries = options.maxOutputBufferEntries ?? DEFAULT_MAX_BUFFER_ENTRIES;
        this.maxOutputBufferChars = options.maxOutputBufferChars ?? DEFAULT_MAX_BUFFER_CHARS;
        this.cleanupTimer = setInterval(() => this.cleanupExpiredSessions(), 60_000);
        this.cleanupTimer.unref?.();
    }

    public async handleMessage(message: MainToTerminalWorkerMessage): Promise<void> {
        if (this.disposed && message.type !== 'terminal.shutdown') return;
        switch (message.type) {
            case 'terminal.create':
                await this.serializeCreate(message.params.sessionId || message.requestId, () => this.create(message.requestId, message.params));
                return;
            case 'terminal.input':
                this.write(message.sessionId, message.data);
                return;
            case 'terminal.resize':
                this.resize(message.sessionId, message.cols, message.rows);
                return;
            case 'terminal.destroy':
                this.destroy(message.sessionId);
                return;
            case 'terminal.snapshot':
                this.snapshot(message.requestId, message.sessionId);
                return;
            case 'terminal.shutdown':
                this.dispose();
                return;
        }
    }

    /**
 * 同一 sessionId 的 create 必须串行。
 *
 * 并发 create（前端超时重试、双击新建）在旧实现里会这样跑：
 * A 先 destroy（此时还没有会话）→ await mkdir → spawn pty1 → 写入 sessions；
 * B 在 A 完成前同样 destroy（看不到 A 的会话）→ spawn pty2 → 覆盖 sessions。
 * pty1 从此没有任何引用，`destroy`/`dispose` 都杀不到它——每个并发重试泄漏一个 shell。
 * 串行后 B 的 destroy 一定能看到 A 写入的会话并 kill 旧 PTY。
 */
private serializeCreate(key: string, task: () => Promise<void>): Promise<void> {
        const previous = this.createQueues.get(key) ?? Promise.resolve();
        const next = previous.then(task);
        const tail = next.then(() => undefined, () => undefined);
        this.createQueues.set(key, tail);
        tail.finally(() => {
            if (this.createQueues.get(key) === tail) this.createQueues.delete(key);
        });
        return next;
    }

    public announceReady(): void {
        this.options.send({
            type: 'worker.ready',
            protocolVersion: TERMINAL_WORKER_PROTOCOL_VERSION,
            pid: process.pid,
        });
    }

    public getSessionCount(): number {
        return this.sessions.size;
    }

    private async create(requestId: string, params: TerminalCreateParams): Promise<void> {
        try {
            const pty = this.ptyModule || (this.ptyModule = await this.loadPty());
            const sessionId = params.sessionId || `term-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const workDir = params.workDir?.trim() || this.options.defaultWorkDir || os.homedir();
            const cols = normalizeDimension(params.cols, 80, 10);
            const rows = normalizeDimension(params.rows, 24, 2);

            // 同 ID 重建必须使旧回调失效，旧 PTY 的退出不能删除或通知新会话。
            this.destroy(sessionId);
            for (const session of Array.from(this.sessions.values())) {
                if (session.userId === params.userId && session.workDir !== workDir) {
                    this.destroy(session.sessionId);
                }
            }

            await mkdir(workDir, { recursive: true });
            const shell = this.platform === 'win32' ? 'powershell.exe' : this.env.SHELL || '/bin/bash';
            const env = Object.fromEntries(
                Object.entries({ ...this.env, TERM: 'xterm-256color' })
                    .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
            );
            const ptyProcess = pty.spawn(shell, [], {
                name: 'xterm-256color',
                cols,
                rows,
                cwd: workDir,
                env,
            });
            const now = Date.now();
            const session: TerminalSession = {
                sessionId,
                ptyProcess,
                userId: params.userId,
                workDir,
                createdAt: now,
                lastActivity: now,
                outputBuffer: [],
                outputBufferChars: 0,
                pendingOutput: '',
                explicitlyDestroyed: false,
            };

            ptyProcess.onData((data) => this.onData(session, data));
            ptyProcess.onExit(({ exitCode }) => this.onExit(session, exitCode));
            this.sessions.set(sessionId, session);

            if (this.platform === 'win32') {
                session.initialPromptTimer = setTimeout(() => {
                    if (this.sessions.get(sessionId) === session) {
                        try { ptyProcess.write('\r'); } catch { /* PTY 已退出 */ }
                    }
                }, 500);
                session.initialPromptTimer.unref?.();
            }

            this.options.send({
                type: 'terminal.create.result',
                requestId,
                result: {
                    success: true,
                    sessionId,
                    cwd: workDir,
                    workerPid: process.pid,
                    shellPid: ptyProcess.pid,
                },
            });
        } catch (error) {
            this.options.send({
                type: 'terminal.create.result',
                requestId,
                result: { success: false, error: errorMessage(error) },
            });
        }
    }

    private onData(session: TerminalSession, data: string): void {
        if (this.sessions.get(session.sessionId) !== session || !data) return;
        session.lastActivity = Date.now();
        this.appendReplay(session, { data, timestamp: session.lastActivity });
        session.pendingOutput += data;

        if (this.outputBatchMs <= 0 || session.pendingOutput.length >= 64 * 1024) {
            this.flushOutput(session);
            return;
        }
        if (!session.flushTimer) {
            session.flushTimer = setTimeout(() => this.flushOutput(session), this.outputBatchMs);
            session.flushTimer.unref?.();
        }
    }

    private appendReplay(session: TerminalSession, chunk: TerminalOutputChunk): void {
        const retained = chunk.data.length > this.maxOutputBufferChars
            ? { ...chunk, data: chunk.data.slice(-this.maxOutputBufferChars) }
            : chunk;
        session.outputBuffer.push(retained);
        session.outputBufferChars += retained.data.length;
        while (
            session.outputBuffer.length > this.maxOutputBufferEntries
            || session.outputBufferChars > this.maxOutputBufferChars
        ) {
            const removed = session.outputBuffer.shift();
            if (!removed) break;
            session.outputBufferChars -= removed.data.length;
        }
    }

    private flushOutput(session: TerminalSession): void {
        if (session.flushTimer) {
            clearTimeout(session.flushTimer);
            session.flushTimer = undefined;
        }
        if (!session.pendingOutput) return;
        const data = session.pendingOutput;
        session.pendingOutput = '';
        this.options.send({ type: 'terminal.output', sessionId: session.sessionId, data });
    }

    private onExit(session: TerminalSession, exitCode: number): void {
        if (session.initialPromptTimer) clearTimeout(session.initialPromptTimer);
        const isCurrent = this.sessions.get(session.sessionId) === session;
        if (isCurrent) {
            this.flushOutput(session);
            this.sessions.delete(session.sessionId);
        }
        if (isCurrent && !session.explicitlyDestroyed) {
            this.options.send({ type: 'terminal.exit', sessionId: session.sessionId, exitCode });
        }
    }

    private write(sessionId: string, data: string): void {
        const session = this.sessions.get(sessionId);
        if (!session) return;
        session.lastActivity = Date.now();
        try {
            session.ptyProcess.write(data);
        } catch (error) {
            this.options.send({ type: 'worker.error', sessionId, message: errorMessage(error) });
        }
    }

    private resize(sessionId: string, cols: number, rows: number): void {
        const session = this.sessions.get(sessionId);
        if (!session) return;
        session.lastActivity = Date.now();
        try {
            session.ptyProcess.resize(normalizeDimension(cols, 80, 10), normalizeDimension(rows, 24, 2));
        } catch (error) {
            this.options.send({ type: 'worker.error', sessionId, message: errorMessage(error) });
        }
    }

    private destroy(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session) return;
        session.explicitlyDestroyed = true;
        if (session.flushTimer) clearTimeout(session.flushTimer);
        // 先 flush 最后一批输出，避免 destroy 丢掉最后 4ms 批窗口内的内容。
        this.flushOutput(session);
        if (session.initialPromptTimer) clearTimeout(session.initialPromptTimer);
        this.sessions.delete(sessionId);
        try { session.ptyProcess.kill(); } catch { /* 已退出 */ }
    }

    private snapshot(requestId: string, sessionId: string): void {
        const session = this.sessions.get(sessionId);
        this.options.send({
            type: 'terminal.snapshot.result',
            requestId,
            result: session
                ? {
                    success: true,
                    sessionId,
                    cwd: session.workDir,
                    outputBuffer: session.outputBuffer.map((chunk) => ({ ...chunk })),
                }
                : { success: false, error: 'Session not found' },
        });
    }

    private cleanupExpiredSessions(): void {
        const now = Date.now();
        for (const session of Array.from(this.sessions.values())) {
            if (now - session.lastActivity > this.sessionTimeoutMs) this.destroy(session.sessionId);
        }
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        clearInterval(this.cleanupTimer);
        for (const session of Array.from(this.sessions.values())) this.destroy(session.sessionId);
    }
}
