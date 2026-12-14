/**
 * Playwright Worker 的 child_process 启动器（非 Electron 环境的兜底实现）。
 *
 * Electron 主进程会注入 utilityProcess 版本；纯 Node（本地调试、集成测试、
 * 或将来把 server 拆成独立进程时）用 fork 即可获得同样的隔离与自愈能力。
 */

import { fork, spawn as spawnProcess, type ChildProcess } from 'node:child_process';

import type {
    MainToWorkerMessage,
    PlaywrightWorkerHandle,
    PlaywrightWorkerSpawner,
    PlaywrightWorkerSpawnRequest,
    WorkerToMainMessage,
} from '@/services/playwrightWorkerProtocol.js';
import {
    buildPlaywrightWorkerEnv,
    isWorkerToMainMessage,
    playwrightWorkerServiceName,
} from '@/services/playwrightWorkerProtocol.js';

export interface ChildProcessPlaywrightSpawnerOptions {
    /** playwrightMcpWorker.cjs 的绝对路径 */
    entry: string;
    env?: NodeJS.ProcessEnv;
    serviceNamePrefix?: string;
}

export class ChildProcessPlaywrightSpawner implements PlaywrightWorkerSpawner {
    private readonly entry: string;
    private readonly serviceNamePrefix: string;
    private readonly env: NodeJS.ProcessEnv;

    constructor(options: ChildProcessPlaywrightSpawnerOptions) {
        this.entry = options.entry;
        this.serviceNamePrefix = options.serviceNamePrefix || 'playwright-mcp-worker';
        this.env = options.env || process.env;
    }

    public spawn(request: PlaywrightWorkerSpawnRequest): PlaywrightWorkerHandle {
        const serviceName = playwrightWorkerServiceName(this.serviceNamePrefix, request.sessionId);
        const child = fork(this.entry, [], {
            // stdout/stderr 必须被消费：Worker 里 Chrome 的日志量很大，
            // 若用 'pipe' 却不读取，管道缓冲区（~64KB）写满后子进程会被
            // 阻塞在写系统调用上，表现为「工具调用永久无响应」。
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            env: buildPlaywrightWorkerEnv(request, this.env),
        });
        return new ChildProcessPlaywrightHandle(child, serviceName, request.sessionId, request.sessionDir);
    }
}

class ChildProcessPlaywrightHandle implements PlaywrightWorkerHandle {
    public pid?: number;

    private readonly messageListeners = new Set<(message: WorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();
    private readonly pending: WorkerToMainMessage[] = [];
    private readonly stderrTail: string[] = [];
    private exitCode: number | null | undefined;

    constructor(
        private readonly child: ChildProcess,
        private readonly serviceName: string,
        private readonly sessionId: string,
        private readonly sessionDir?: string,
    ) {
        this.pid = child.pid ?? undefined;
        drainToRingBuffer(child.stdout, this.stderrTail);
        drainToRingBuffer(child.stderr, this.stderrTail);
        child.on('message', (rawMessage: unknown) => {
            // 旧 worker 的 ready 尚未带 sessionId；child_process 传输层按本 handle 的
            // 固定 spawn scope 补全。若新 worker 已上报，则绝不接受异 session ready。
            let message = rawMessage;
            if (rawMessage && typeof rawMessage === 'object'
                && (rawMessage as Record<string, unknown>).type === 'worker.ready') {
                const ready = rawMessage as Record<string, unknown>;
                if (ready.sessionId !== undefined && ready.sessionId !== this.sessionId) {
                    console.error(`[PlaywrightWorker] ready session 不匹配（期望 ${this.sessionId}，实际 ${String(ready.sessionId)}），终止 Worker`);
                    this.kill();
                    return;
                }
                if (ready.sessionDir !== undefined && ready.sessionDir !== this.sessionDir) {
                    console.error(`[PlaywrightWorker] ready sessionDir 不匹配（${this.serviceName}），终止 Worker`);
                    this.kill();
                    return;
                }
                message = {
                    ...ready,
                    sessionId: this.sessionId,
                    ...(this.sessionDir ? { sessionDir: this.sessionDir } : {}),
                };
            }
            if (!isWorkerToMainMessage(message)) return;
            if (this.messageListeners.size === 0) {
                this.pending.push(message);
                return;
            }
            for (const listener of this.messageListeners) {
                try {
                    listener(message);
                } catch (error) {
                    console.warn('[PlaywrightWorker] Message listener failed:', error);
                }
            }
        });
        child.on('exit', (code: number | null) => {
            this.exitCode = code;
            if (code !== 0 && code !== null && this.stderrTail.length > 0) {
                console.warn(
                    `[PlaywrightWorker] ${this.serviceName} exited with code ${code}. Recent output:\n`
                    + this.stderrTail.join('\n'),
                );
            }
            this.stderrTail.length = 0;
            for (const listener of this.exitListeners) {
                try {
                    listener(code);
                } catch (error) {
                    console.warn('[PlaywrightWorker] Exit listener failed:', error);
                }
            }
        });
    }

    public postMessage(message: MainToWorkerMessage): void {
        this.child.send?.(message, (error) => {
            if (error) {
                console.warn(`[PlaywrightWorker] postMessage failed: ${error.message}`);
            }
        });
    }

    public onMessage(listener: (message: WorkerToMainMessage) => void): () => void {
        this.messageListeners.add(listener);
        if (this.pending.length > 0) {
            const queued = this.pending.splice(0, this.pending.length);
            for (const message of queued) listener(message);
        }
        return () => this.messageListeners.delete(listener);
    }

    public onExit(listener: (code: number | null) => void): () => void {
        this.exitListeners.add(listener);
        if (this.exitCode !== undefined) {
            queueMicrotask(() => listener(this.exitCode ?? null));
        }
        return () => this.exitListeners.delete(listener);
    }

    public kill(): void {
        if (this.exitCode !== undefined) return;
        if (this.pid && process.platform === 'win32') {
            try {
                const killer = spawnProcess('taskkill', ['/PID', String(this.pid), '/T', '/F'], {
                    windowsHide: true,
                    stdio: 'ignore',
                });
                killer.on('error', () => {
                    try {
                        this.child.kill();
                    } catch {
                        // ignore
                    }
                });
                return;
            } catch {
                // 回退
            }
        }
        try {
            this.child.kill('SIGKILL');
        } catch {
            // 可能已退出
        }
    }
}

/** 持续消费子进程输出，只保留末尾若干行用于事后诊断 */
function drainToRingBuffer(
    stream: NodeJS.ReadableStream | null | undefined,
    tail: string[],
    maxLines = 20,
): void {
    if (!stream) return;
    stream.setEncoding?.('utf8');
    let buffer = '';
    stream.on('data', (chunk: string | Buffer) => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        // 只在出现完整换行时切分；Chrome 日志 chunk 可能很多且无换行，逐块 split 会持续制造短命数组
        const newline = buffer.lastIndexOf('\n');
        if (newline < 0) {
            if (buffer.length > 64 * 1024) buffer = buffer.slice(-16 * 1024);
            return;
        }
        const complete = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const lines = complete.split('\n');
        for (let index = 0; index < lines.length; index += 1) {
            let line = lines[index];
            if (line.endsWith('\r')) line = line.slice(0, -1);
            if (!line.trim()) continue;
            tail.push(line);
            if (tail.length > maxLines) tail.shift();
        }
    });
    stream.on('error', () => {
        // 进程退出时流关闭会报错，忽略
    });
}
