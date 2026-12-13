/**
 * 主进程中的终端 Worker 监督器。
 * 只负责 utilityProcess 生命周期和请求/事件转发，不加载 node-pty、不执行 shell。
 */
import { utilityProcess } from 'electron';
import { spawn } from 'node:child_process';
import {
    isTerminalWorkerToMainMessage,
    type MainToTerminalWorkerMessage,
    type TerminalCreateParams,
    type TerminalCreateResult,
    type TerminalSnapshotResult,
    type TerminalWorkerToMainMessage,
} from '@/terminal/terminalWorkerProtocol.js';

export type TerminalClientEvent = Extract<
    TerminalWorkerToMainMessage,
    { type: 'terminal.output' | 'terminal.exit' }
>;

interface PendingRequest {
    resolve(message: TerminalWorkerToMainMessage): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
}

export interface TerminalWorkerClientOptions {
    entry: string;
    env?: NodeJS.ProcessEnv;
    defaultWorkDir: string;
    requireBase: string;
    onEvent(event: TerminalClientEvent): void;
    onError?(message: string): void;
    startupTimeoutMs?: number;
    requestTimeoutMs?: number;
}

export class TerminalWorkerClient {
    private child?: Electron.UtilityProcess;
    private starting?: Promise<void>;
    private ready = false;
    private exited = false;
    private sequence = 0;
    private readonly pending = new Map<string, PendingRequest>();
    private readonly activeSessions = new Set<string>();
    /** 已通知过 UI 的失效会话，避免每次按键都重复报 exit。 */
    private readonly lostSessions = new Set<string>();
    private readonly outputTail: string[] = [];
    private readonly startupTimeoutMs: number;
    private readonly requestTimeoutMs: number;
    private shuttingDown = false;
    private startupReject?: (error: Error) => void;

    constructor(private readonly options: TerminalWorkerClientOptions) {
        this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
        this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    }

    public async create(params: TerminalCreateParams): Promise<TerminalCreateResult> {
        try {
            const requestId = this.nextRequestId();
            const response = await this.request({ type: 'terminal.create', requestId, params });
            return response.type === 'terminal.create.result'
                ? response.result
                : { success: false, error: 'Unexpected terminal worker response' };
        } catch (error) {
            return { success: false, error: this.errorMessage(error) };
        }
    }

    public input(sessionId: string, data: string): void {
        if (!this.ensureSessionAlive(sessionId)) return;
        this.send({ type: 'terminal.input', sessionId, data });
    }

    public resize(sessionId: string, cols: number, rows: number): void {
        if (!this.ensureSessionAlive(sessionId)) return;
        this.send({ type: 'terminal.resize', sessionId, cols, rows });
    }

    /**
     * worker 重启后旧会话已不存在：不能再把按键静默丢进空 worker。
     * 首次发现时通知 UI 一次（复用 terminal.exit 事件），由前端重建会话。
     */
    private ensureSessionAlive(sessionId: string): boolean {
        if (this.activeSessions.has(sessionId)) {
            this.lostSessions.delete(sessionId);
            return true;
        }
        if (!this.lostSessions.has(sessionId)) {
            this.lostSessions.add(sessionId);
            this.options.onEvent({ type: 'terminal.exit', sessionId, exitCode: 1 });
        }
        return false;
    }

    public destroy(sessionId: string): void {
        this.activeSessions.delete(sessionId);
        this.send({ type: 'terminal.destroy', sessionId });
    }

    public async snapshot(sessionId: string): Promise<TerminalSnapshotResult> {
        try {
            const requestId = this.nextRequestId();
            const response = await this.request({ type: 'terminal.snapshot', requestId, sessionId });
            return response.type === 'terminal.snapshot.result'
                ? response.result
                : { success: false, error: 'Unexpected terminal worker response' };
        } catch (error) {
            return { success: false, error: this.errorMessage(error) };
        }
    }

    public async shutdown(): Promise<void> {
        this.shuttingDown = true;
        const child = this.child;
        if (!child || this.exited) {
            this.rejectPending(new Error('Terminal worker stopped'));
            return;
        }
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        try { child.postMessage({ type: 'terminal.shutdown' }); } catch { /* 已退出 */ }
        await Promise.race([
            exited,
            new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 2000);
                timer.unref?.();
            }),
        ]);
        if (!this.exited) this.killChild(child);
        this.child = undefined;
        this.rejectPending(new Error('Terminal worker stopped'));
    }

    private nextRequestId(): string {
        this.sequence += 1;
        return `terminal-${process.pid}-${this.sequence}`;
    }

    private async request(message: MainToTerminalWorkerMessage): Promise<TerminalWorkerToMainMessage> {
        await this.ensureWorker();
        const requestId = 'requestId' in message ? message.requestId : '';
        return await new Promise<TerminalWorkerToMainMessage>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`Terminal worker request timed out: ${message.type}`));
            }, this.requestTimeoutMs);
            timer.unref?.();
            this.pending.set(requestId, { resolve, reject, timer });
            try {
                this.child?.postMessage(message);
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(requestId);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    private send(message: MainToTerminalWorkerMessage): void {
        void this.ensureWorker().then(() => {
            this.child?.postMessage(message);
        }).catch((error) => this.options.onError?.(this.errorMessage(error)));
    }

    private async ensureWorker(): Promise<void> {
        if (this.shuttingDown) throw new Error('Terminal worker is shutting down');
        if (this.child && this.ready && !this.exited) return;
        if (this.starting) return await this.starting;

        this.starting = new Promise<void>((resolve, reject) => {
            this.startupReject = reject;
            this.ready = false;
            this.exited = false;
            const child = utilityProcess.fork(this.options.entry, [], {
                serviceName: `terminal-worker-${process.pid}`,
                stdio: 'pipe',
                env: {
                    ...this.options.env,
                    TERMINAL_DEFAULT_CWD: this.options.defaultWorkDir,
                    TERMINAL_REQUIRE_BASE: this.options.requireBase,
                },
            });
            this.child = child;
            this.drainStream(child.stdout);
            this.drainStream(child.stderr);

            const startupTimer = setTimeout(() => {
                const error = new Error(`Terminal worker startup timed out. ${this.getLogTail()}`);
                this.startupReject = undefined;
                reject(error);
                this.killChild(child);
            }, this.startupTimeoutMs);
            startupTimer.unref?.();

            child.on('message', (raw: unknown) => {
                if (!isTerminalWorkerToMainMessage(raw)) {
                    this.options.onError?.('Ignored invalid message from terminal worker');
                    return;
                }
                if (raw.type === 'worker.ready') {
                    this.ready = true;
                    this.startupReject = undefined;
                    clearTimeout(startupTimer);
                    resolve();
                    return;
                }
                this.handleMessage(raw);
            });
            child.on('exit', (code) => {
                clearTimeout(startupTimer);
                const error = new Error(`Terminal worker exited (code=${code ?? 'unknown'}). ${this.getLogTail()}`.trim());
                if (!this.ready) {
                    this.startupReject = undefined;
                    reject(error);
                }
                this.handleExit(child, error);
            });
            child.on('error', (error) => {
                this.options.onError?.(this.errorMessage(error));
            });
        }).finally(() => {
            this.starting = undefined;
        });
        return await this.starting;
    }

    private handleMessage(message: TerminalWorkerToMainMessage): void {
        if (message.type === 'terminal.output' || message.type === 'terminal.exit') {
            if (message.type === 'terminal.exit') this.activeSessions.delete(message.sessionId);
            this.options.onEvent(message);
            return;
        }
        if (message.type === 'worker.error') {
            this.options.onError?.(message.message);
            return;
        }
        if (message.type === 'worker.ready') return;
        const pending = this.pending.get(message.requestId);
        if (!pending) {
            // create 请求已超时、结果迟到：立即销毁该会话，避免 worker 内留下无人管理的 pty。
            if (message.type === 'terminal.create.result' && message.result.success) {
                this.send({ type: 'terminal.destroy', sessionId: message.result.sessionId });
            }
            return;
        }
        clearTimeout(pending.timer);
        this.pending.delete(message.requestId);
        if (message.type === 'terminal.create.result' && message.result.success) {
            this.activeSessions.add(message.result.sessionId);
        }
        pending.resolve(message);
    }

    private handleExit(child: Electron.UtilityProcess, error: Error): void {
        if (this.child === child) {
            this.child = undefined;
            this.ready = false;
            this.exited = true;
        }
        this.startupReject?.(error);
        this.startupReject = undefined;
        this.rejectPending(error);
        if (!this.shuttingDown) {
            for (const sessionId of this.activeSessions) {
                this.options.onEvent({ type: 'terminal.exit', sessionId, exitCode: 1 });
            }
        }
        this.activeSessions.clear();
        // 新 worker 上任后允许重新通知失效会话。
        this.lostSessions.clear();
    }

    private rejectPending(error: Error): void {
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
    }

    private killChild(child: Electron.UtilityProcess): void {
        const pid = child.pid;
        if (pid && process.platform === 'win32') {
            try {
                const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
                    windowsHide: true,
                    stdio: 'ignore',
                });
                killer.on('error', () => { try { child.kill(); } catch { /* 已退出 */ } });
                const fallback = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } }, 1000);
                fallback.unref?.();
                return;
            } catch { /* 使用 Electron kill 兜底 */ }
        }
        try { child.kill(); } catch { /* 已退出 */ }
    }

    private drainStream(stream: NodeJS.ReadableStream | null): void {
        if (!stream) return;
        stream.setEncoding?.('utf8');
        let remainder = '';
        stream.on('data', (chunk: string | Buffer) => {
            remainder += String(chunk);
            const lines = remainder.split(/\r?\n/);
            remainder = lines.pop() || '';
            for (const line of lines) {
                if (!line.trim()) continue;
                this.outputTail.push(line);
                if (this.outputTail.length > 20) this.outputTail.shift();
            }
        });
        stream.on('error', () => { /* 进程退出时流关闭 */ });
    }

    private getLogTail(): string {
        return this.outputTail.slice(-8).join('\n');
    }

    private errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
