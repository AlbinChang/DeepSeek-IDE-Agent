/** 主进程中的诊断 Worker 监督器；不加载任何语言解析器。 */
import { utilityProcess } from 'electron';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import {
    isDiagnosticsWorkerToMainMessage,
    type DiagnosticsAnalyzeParams,
    type DiagnosticsResult,
    type DiagnosticsWorkerToMainMessage,
} from '@/diagnostics/diagnosticsWorkerProtocol.js';

interface PendingRequest {
    requestId: string;
    params: DiagnosticsAnalyzeParams;
    resolve(result: DiagnosticsResult): void;
    reject(error: Error): void;
    timer?: NodeJS.Timeout;
}

export interface DiagnosticsWorkerClientOptions {
    entry: string;
    env?: NodeJS.ProcessEnv;
    startupTimeoutMs?: number;
    requestTimeoutMs?: number;
    maxQueueSize?: number;
    onError?(message: string): void;
}

export class DiagnosticsWorkerClient {
    private child?: Electron.UtilityProcess;
    private starting?: Promise<void>;
    private ready = false;
    private shuttingDown = false;
    private sequence = 0;
    private active?: PendingRequest;
    private readonly queue: PendingRequest[] = [];
    private readonly outputTail: string[] = [];
    private startupReject?: (error: Error) => void;
    private readonly startupTimeoutMs: number;
    private readonly requestTimeoutMs: number;
    private readonly maxQueueSize: number;

    constructor(private readonly options: DiagnosticsWorkerClientOptions) {
        this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
        this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
        this.maxQueueSize = options.maxQueueSize ?? 64;
    }

    analyze(params: DiagnosticsAnalyzeParams): Promise<DiagnosticsResult> {
        if (this.shuttingDown) return Promise.reject(new Error('Diagnostics worker is shutting down'));
        const key = path.normalize(params.filePath);
        const supersededIndex = this.queue.findIndex((item) => path.normalize(item.params.filePath) === key);
        if (supersededIndex >= 0) {
            const [superseded] = this.queue.splice(supersededIndex, 1);
            clearTimeout(superseded.timer);
            superseded.resolve(this.supersededResult(superseded.params));
        }
        if (this.queue.length >= this.maxQueueSize) {
            return Promise.reject(new Error(`Diagnostics worker queue is full (${this.maxQueueSize})`));
        }

        return new Promise<DiagnosticsResult>((resolve, reject) => {
            const pending: PendingRequest = {
                requestId: `diagnostics-${++this.sequence}`,
                params,
                resolve,
                reject,
            };
            pending.timer = setTimeout(() => this.handleTimeout(pending), this.requestTimeoutMs);
            this.queue.push(pending);
            void this.pump();
        });
    }

    async shutdown(): Promise<void> {
        if (this.shuttingDown) return;
        this.shuttingDown = true;
        this.rejectPending(new Error('Diagnostics worker shut down'));
        const child = this.child;
        if (!child) return;
        if (this.ready) {
            try { child.postMessage({ type: 'diagnostics.shutdown' }); } catch { /* 已退出 */ }
        }
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                this.killChild(child);
                resolve();
            }, 2_000);
            timer.unref?.();
            child.once('exit', () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    private async pump(): Promise<void> {
        if (this.active || this.shuttingDown || this.queue.length === 0) return;
        try {
            await this.ensureWorker();
        } catch (error) {
            this.rejectPending(error instanceof Error ? error : new Error(String(error)));
            return;
        }
        if (this.shuttingDown || this.active || this.queue.length === 0 || !this.child) return;
        const next = this.queue.shift();
        if (!next) return;
        this.active = next;
        this.child.postMessage({
            type: 'diagnostics.analyze',
            requestId: next.requestId,
            params: next.params,
        });
    }

    private async ensureWorker(): Promise<void> {
        if (this.shuttingDown) throw new Error('Diagnostics worker is shutting down');
        if (this.child && this.ready) return;
        if (this.starting) return await this.starting;
        this.starting = new Promise<void>((resolve, reject) => {
            this.startupReject = reject;
            const child = utilityProcess.fork(this.options.entry, [], {
                serviceName: `diagnostics-worker-${process.pid}`,
                stdio: 'pipe',
                env: this.options.env,
            });
            this.child = child;
            this.ready = false;
            this.drainStream(child.stdout);
            this.drainStream(child.stderr);
            const startupTimer = setTimeout(() => {
                const error = new Error(`Diagnostics worker startup timed out. ${this.getLogTail()}`);
                this.startupReject = undefined;
                reject(error);
                this.killChild(child);
            }, this.startupTimeoutMs);
            startupTimer.unref?.();

            child.on('message', (raw: unknown) => {
                if (!isDiagnosticsWorkerToMainMessage(raw)) {
                    this.options.onError?.('Ignored invalid message from diagnostics worker');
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
                // 旧代进程退出（超时路径已复位并 kill）不得误 reject 新 worker 的在飞请求。
                if (this.child !== child) return;
                const error = new Error(`Diagnostics worker exited (code=${code ?? 'unknown'}). ${this.getLogTail()}`.trim());
                if (!this.ready) {
                    this.startupReject = undefined;
                    reject(error);
                }
                if (this.child === child) {
                    this.child = undefined;
                    this.ready = false;
                }
                this.startupReject?.(error);
                this.startupReject = undefined;
                this.rejectPending(error);
            });
            child.on('error', (error) => this.options.onError?.(this.errorMessage(error)));
        }).finally(() => {
            this.starting = undefined;
        });
        return await this.starting;
    }

    private handleMessage(message: Exclude<DiagnosticsWorkerToMainMessage, { type: 'worker.ready' }>): void {
        if (message.type === 'worker.error' && !message.requestId) {
            this.options.onError?.(message.message);
            return;
        }
        const active = this.active;
        if (!active || active.requestId !== message.requestId) return;
        clearTimeout(active.timer);
        this.active = undefined;
        if (message.type === 'worker.error') active.reject(new Error(message.message));
        else active.resolve(message.result);
        setImmediate(() => { void this.pump(); });
    }

    private handleTimeout(pending: PendingRequest): void {
        const queuedIndex = this.queue.indexOf(pending);
        if (queuedIndex >= 0) {
            this.queue.splice(queuedIndex, 1);
            pending.reject(new Error(`Diagnostics request timed out: ${pending.params.filePath}`));
            return;
        }
        if (this.active !== pending) return;
        this.active = undefined;
        pending.reject(new Error(`Diagnostics request timed out: ${pending.params.filePath}`));
        const stuck = this.child;
        // 先复位再杀（与 FileTreeWorkerClient 同一修法）：taskkill 失败或收不到 exit 时，
        // 死句柄会留在 this.child 上且 ready 仍为 true，之后每个诊断请求都排到 15s 超时。
        this.child = undefined;
        this.ready = false;
        if (stuck) this.killChild(stuck);
        // 杀掉卡死 worker 后立即派发队列，避免整批排队请求各自等到超时。
        setImmediate(() => { void this.pump(); });
    }

    private rejectPending(error: Error): void {
        if (this.active) {
            clearTimeout(this.active.timer);
            this.active.reject(error);
            this.active = undefined;
        }
        for (const pending of this.queue.splice(0)) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
    }

    private supersededResult(params: DiagnosticsAnalyzeParams): DiagnosticsResult {
        return {
            success: true,
            filePath: params.filePath,
            extension: path.extname(params.filePath).toLowerCase(),
            checker: 'superseded',
            passed: true,
            summary: '已被同文件的更新诊断请求替代。',
            diagnostics: [],
            durationMs: 0,
        };
    }

    private killChild(child: Electron.UtilityProcess): void {
        // taskkill 非 0 退出/权限不足时不会再有兜底，这里挂一个 1s 无条件 kill。
        const fallback = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } }, 1_000);
        fallback.unref?.();
        const pid = child.pid;
        if (pid && process.platform === 'win32') {
            try {
                const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                killer.on('error', () => { try { child.kill(); } catch { /* 已退出 */ } });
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
