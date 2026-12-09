import { fork, spawn as spawnProcess, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

import type {
    MainToWorkerMessage,
    WorkerToMainMessage,
    WorkflowWorkerHandle,
    WorkflowWorkerSpawnRequest,
    WorkflowWorkerSpawner,
} from '@/workflow/workerProtocol.js';
import { isWorkerToMainMessage } from '@/workflow/workerProtocol.js';

export interface ChildProcessWorkflowSpawnerOptions {
    /** workflowWorker.cjs 的绝对路径；省略时自动定位开发/打包产物。 */
    entry?: string;
    /** 默认继承主进程；request.env 中的值优先。 */
    env?: NodeJS.ProcessEnv;
}

/** 在纯 Node 的开发与 Electron 打包目录布局中定位 Worker bundle。 */
export function resolveWorkflowWorkerEntry(): string | null {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const configuredEntry = process.env.WORKFLOW_WORKER_ENTRY;
    const candidates = [
        configuredEntry,
        // 从 electron、server 或仓库根目录启动的开发环境。
        path.resolve(process.cwd(), 'dist', 'workers', 'workflowWorker.cjs'),
        path.resolve(process.cwd(), 'electron', 'dist', 'workers', 'workflowWorker.cjs'),
        path.resolve(process.cwd(), '..', 'dist', 'workers', 'workflowWorker.cjs'),
        path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'workflowWorker.cjs'),
        // Electron 打包后的 resources 与 asarUnpack 布局。
        resourcesPath ? path.resolve(resourcesPath, 'workers', 'workflowWorker.cjs') : undefined,
        resourcesPath
            ? path.resolve(resourcesPath, 'app.asar.unpacked', 'dist', 'workers', 'workflowWorker.cjs')
            : undefined,
    ].filter((candidate): candidate is string => Boolean(candidate));
    return candidates.find((candidate) => existsSync(candidate)) || null;
}

/**
 * Workflow Worker 的纯 Node child_process 启动器。
 *
 * 供独立 server、本地调试和集成测试使用；Electron 主进程仍可注入
 * utilityProcess 版本。这里只负责 IPC 与进程生命周期，不参与调度。
 */
export class ChildProcessWorkflowSpawner implements WorkflowWorkerSpawner {
    private readonly entry: string;
    private readonly env: NodeJS.ProcessEnv;
    private readonly handles = new Set<ChildProcessWorkflowHandle>();

    constructor(options: ChildProcessWorkflowSpawnerOptions = {}) {
        const entry = options.entry || resolveWorkflowWorkerEntry();
        if (!entry) {
            throw new Error(
                '未找到 Workflow Worker bundle（workflowWorker.cjs）。'
                + '请先执行 `pnpm --filter deepseek-ide-agent-electron run build:workflow-worker`，'
                + '或通过 entry / WORKFLOW_WORKER_ENTRY 指定其绝对路径。',
            );
        }
        this.entry = path.resolve(entry);
        this.env = options.env || process.env;
    }

    public spawn(request: WorkflowWorkerSpawnRequest): WorkflowWorkerHandle {
        const child = fork(this.entry, [], {
            // 必须消费 stdout/stderr，避免日志写满管道后阻塞 Worker。
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            env: {
                ...this.env,
                ...request.env,
                // 该 spawner 会在 Electron utilityProcess 内使用 child_process.fork；
                // 必须让 Electron 可执行文件以 Node 模式启动 workflowWorker.cjs。
                ELECTRON_RUN_AS_NODE: '1',
                WORKFLOW_WORKER_ID: request.workerId,
                AGENT_SESSION_ID: request.sessionId,
            },
            execArgv: [`--max-old-space-size=${request.heapMB}`],
        });
        const handle = new ChildProcessWorkflowHandle(child, request.workerId);
        this.handles.add(handle);
        handle.onExit(() => this.handles.delete(handle));
        return handle;
    }

    public async shutdown(): Promise<void> {
        const handles = Array.from(this.handles);
        this.handles.clear();
        await Promise.all(handles.map(async (handle) => {
            if (handle.hasExited) return;
            const exited = new Promise<void>((resolve) => {
                handle.onExit(() => resolve());
            });
            handle.kill();
            // kill 是尽力而为；进程树终止失败时不能让整个服务关闭永久挂起。
            await Promise.race([
                exited,
                new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, 2000);
                    timer.unref?.();
                }),
            ]);
        }));
    }
}

class ChildProcessWorkflowHandle implements WorkflowWorkerHandle {
    public readonly workerId: string;
    public pid?: number;

    private readonly messageListeners = new Set<(message: WorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();
    private readonly pendingMessages: WorkerToMainMessage[] = [];
    private exitCode: number | null | undefined;
    private stderrTail = '';
    private stdoutTail = '';

    constructor(private readonly child: ChildProcess, workerId: string) {
        this.workerId = workerId;
        this.pid = child.pid ?? undefined;

        child.on('spawn', () => {
            this.pid = child.pid ?? undefined;
        });
        child.on('message', (message: unknown) => {
            if (!isWorkerToMainMessage(message)) {
                console.warn(`[WorkflowWorker ${this.workerId}] Ignoring invalid message from worker`);
                return;
            }
            if (this.messageListeners.size === 0) {
                this.pendingMessages.push(message);
                return;
            }
            this.dispatchMessage(message);
        });
        child.on('exit', (code: number | null) => {
            if (this.exitCode !== undefined) return;
            this.exitCode = code;
            for (const listener of this.exitListeners) {
                try {
                    listener(code);
                } catch (error) {
                    console.warn(`[WorkflowWorker ${this.workerId}] Exit listener failed:`, error);
                }
            }
        });
        child.on('error', (error) => {
            console.warn(`[WorkflowWorker ${this.workerId}] Process error:`, error);
        });
        this.captureOutput(child.stdout, 'stdout');
        this.captureOutput(child.stderr, 'stderr');
    }

    public get hasExited(): boolean {
        return this.exitCode !== undefined;
    }

    public postMessage(message: MainToWorkerMessage): void {
        this.child.send?.(message, (error) => {
            if (error) {
                console.warn(`[WorkflowWorker ${this.workerId}] postMessage failed: ${error.message}`);
            }
        });
    }

    public onMessage(listener: (message: WorkerToMainMessage) => void): () => void {
        this.messageListeners.add(listener);
        if (this.pendingMessages.length > 0) {
            const pending = this.pendingMessages.splice(0, this.pendingMessages.length);
            for (const message of pending) {
                try {
                    listener(message);
                } catch (error) {
                    console.warn(`[WorkflowWorker ${this.workerId}] Message listener failed:`, error);
                }
            }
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
        if (this.hasExited) return;
        if (this.pid && process.platform === 'win32') {
            try {
                // Node kill() 只终止直接子进程；优先由 taskkill 清理整棵树。
                const killer = spawnProcess('taskkill', ['/PID', String(this.pid), '/T', '/F'], {
                    windowsHide: true,
                    stdio: 'ignore',
                });
                killer.on('error', () => this.killDirectly());
                const fallback = setTimeout(() => {
                    if (!this.hasExited) this.killDirectly();
                }, 1000);
                fallback.unref?.();
                return;
            } catch {
                // taskkill 不可用时回退到直接终止。
            }
        }
        this.killDirectly();
    }

    public getLogTail(): string {
        return [this.stderrTail, this.stdoutTail].filter(Boolean).join('\n').slice(-4000);
    }

    private dispatchMessage(message: WorkerToMainMessage): void {
        for (const listener of this.messageListeners) {
            try {
                listener(message);
            } catch (error) {
                console.warn(`[WorkflowWorker ${this.workerId}] Message listener failed:`, error);
            }
        }
    }

    private killDirectly(): void {
        try {
            this.child.kill('SIGKILL');
        } catch {
            // 进程可能已退出。
        }
    }

    private captureOutput(stream: NodeJS.ReadableStream | null, kind: 'stdout' | 'stderr'): void {
        if (!stream) return;
        stream.setEncoding?.('utf8');
        stream.on('data', (chunk: string | Buffer) => {
            const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            if (kind === 'stderr') this.stderrTail = `${this.stderrTail}${text}`.slice(-8000);
            else this.stdoutTail = `${this.stdoutTail}${text}`.slice(-8000);
        });
        stream.on('error', () => {
            // 进程退出时输出流可能随管道关闭而报错。
        });
    }
}
