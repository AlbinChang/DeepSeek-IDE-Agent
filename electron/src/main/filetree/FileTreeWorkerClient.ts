import { utilityProcess } from 'electron';
import { spawn } from 'node:child_process';
import {
    isFileTreeWorkerToMainMessage,
    type FileTreeComputeRequest,
    type FileTreeComputeResult,
} from '@/filetree/fileTreeWorkerProtocol.js';

interface PendingRequest {
    requestId: string;
    params: FileTreeComputeRequest;
    resolve(result: FileTreeComputeResult): void;
    reject(error: Error): void;
    timer?: NodeJS.Timeout;
}

export interface FileTreeWorkerClientOptions {
    entry: string;
    env?: NodeJS.ProcessEnv;
    startupTimeoutMs?: number;
    requestTimeoutMs?: number;
    maxQueueSize?: number;
    onError?(message: string): void;
    /** 测试注入点；生产默认使用 Electron utilityProcess.fork。 */
    fork?: typeof utilityProcess.fork;
    /** 测试注入点；生产默认使用进程树终止。 */
    kill?: (child: Electron.UtilityProcess) => void;
}

/** 懒启动、串行计算、超时回收的文件树 Worker 监督器。 */
export class FileTreeWorkerClient {
    private child?: Electron.UtilityProcess;
    private starting?: Promise<void>;
    private ready = false;
    private shuttingDown = false;
    private sequence = 0;
    private active?: PendingRequest;
    private readonly queue: PendingRequest[] = [];
    private readonly outputTail: string[] = [];
    private startupReject?: (error: Error) => void;

    constructor(private readonly options: FileTreeWorkerClientOptions) {}

    compute(params: FileTreeComputeRequest): Promise<FileTreeComputeResult> {
        if (this.shuttingDown) return Promise.reject(new Error('File tree worker is shutting down'));
        const maxQueueSize = this.options.maxQueueSize ?? 128;
        if (this.queue.length >= maxQueueSize) {
            return Promise.reject(new Error(`File tree worker queue is full (${maxQueueSize})`));
        }
        return new Promise<FileTreeComputeResult>((resolve, reject) => {
            const pending: PendingRequest = {
                requestId: `filetree-${++this.sequence}`,
                params,
                resolve,
                reject,
            };
            pending.timer = setTimeout(() => this.handleTimeout(pending), this.options.requestTimeoutMs ?? 15_000);
            this.queue.push(pending);
            void this.pump();
        });
    }

    async shutdown(): Promise<void> {
        if (this.shuttingDown) return;
        this.shuttingDown = true;
        this.rejectPending(new Error('File tree worker shut down'));
        const child = this.child;
        if (!child) return;
        if (this.ready) {
            try { child.postMessage({ type: 'filetree.shutdown' }); } catch { /* 已退出 */ }
        }
        await new Promise<void>(resolve => {
            const timer = setTimeout(() => { this.killChild(child); resolve(); }, 2_000);
            timer.unref?.();
            child.once('exit', () => { clearTimeout(timer); resolve(); });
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
            type: 'filetree.compute',
            requestId: next.requestId,
            params: next.params,
        });
    }

    private async ensureWorker(): Promise<void> {
        if (this.shuttingDown) throw new Error('File tree worker is shutting down');
        if (this.child && this.ready) return;
        if (this.starting) return await this.starting;
        this.starting = new Promise<void>((resolve, reject) => {
            this.startupReject = reject;
            const fork = this.options.fork ?? utilityProcess.fork;
            const child = fork(this.options.entry, [], {
                serviceName: `filetree-worker-${process.pid}`,
                stdio: 'pipe',
                env: this.options.env,
            });
            this.child = child;
            this.ready = false;
            this.drainStream(child.stdout);
            this.drainStream(child.stderr);
            const startupTimer = setTimeout(() => {
                const error = new Error(`File tree worker startup timed out. ${this.getLogTail()}`);
                this.startupReject = undefined;
                reject(error);
                this.killChild(child);
            }, this.options.startupTimeoutMs ?? 15_000);
            startupTimer.unref?.();
            child.on('message', (raw: unknown) => {
                if (!isFileTreeWorkerToMainMessage(raw)) {
                    this.options.onError?.('Ignored invalid message from file tree worker');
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
            child.on('exit', code => {
                clearTimeout(startupTimer);
                // 旧代进程退出（超时路径已复位并 kill）不得误 reject 新 worker 的在飞请求。
                if (this.child !== child) return;
                const error = new Error(`File tree worker exited (code=${code ?? 'unknown'}). ${this.getLogTail()}`.trim());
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
            child.on('error', (type: unknown, location?: unknown, report?: unknown) => {
                const detail = type instanceof Error
                    ? type.message
                    : [type, location, report].filter(Boolean).join(': ');
                this.options.onError?.(detail || 'File tree worker error');
            });
        }).finally(() => { this.starting = undefined; });
        return await this.starting;
    }

    private handleMessage(message: Exclude<import('@/filetree/fileTreeWorkerProtocol.js').FileTreeWorkerToMainMessage, { type: 'worker.ready' }>): void {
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
            pending.reject(new Error('File tree compute request timed out'));
            return;
        }
        if (this.active !== pending) return;
        this.active = undefined;
        pending.reject(new Error('File tree compute request timed out'));
        const stuck = this.child;
        // 先复位再杀：taskkill 失败或收不到 exit 事件时不会把已死句柄留在 this.child 上，
        // 否则后续每个请求都 postMessage 给卡死的 worker，只能一路超时到重启应用。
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

    private killChild(child: Electron.UtilityProcess): void {
        if (this.options.kill) {
            this.options.kill(child);
            return;
        }
        // taskkill 非 0 退出、权限不足或收不到 exit 时不会再有任何兜底，这里挂一个 1s 无条件 kill。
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
}
