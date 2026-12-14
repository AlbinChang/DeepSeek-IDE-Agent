import { app, utilityProcess } from 'electron';
import { spawn as spawnProcess } from 'node:child_process';

import type {
    MainToWorkerMessage,
    WorkerToMainMessage,
    WorkflowWorkerHandle,
    WorkflowWorkerMetrics,
    WorkflowWorkerSpawnRequest,
    WorkflowWorkerSpawner,
} from '@/workflow/workerProtocol.js';
import { isWorkerToMainMessage } from '@/workflow/workerProtocol.js';

export interface UtilityProcessWorkflowSpawnerOptions {
    /** workflowWorker.js 的绝对路径 */
    entry: string;
    /** 额外的环境变量；默认继承主进程 */
    env?: NodeJS.ProcessEnv;
    serviceNamePrefix?: string;
    /** 测试可注入的 fork 实现（默认 utilityProcess.fork），与 LikeC4Runtime 的 seam 一致。 */
    fork?: typeof utilityProcess.fork;
}

interface WorkerListeners {
    message: Set<(message: WorkerToMainMessage) => void>;
    exit: Set<(code: number | null) => void>;
}

/**
 * Electron utilityProcess 适配器。
 * 只负责进程生命周期/消息/stdout/stderr，不参与调度逻辑。
 */
export class UtilityProcessWorkflowSpawner implements WorkflowWorkerSpawner {
    /** shutdown 期间禁止再 spawn：否则 2s 等待窗口里新起的进程会随 handles.clear() 失去跟踪。 */
    private shuttingDown = false;
    private readonly entry: string;
    private readonly env: Record<string, string>;
    private readonly serviceNamePrefix: string;
    private readonly fork: typeof utilityProcess.fork;
    private readonly handles = new Set<UtilityProcessWorkerHandle>();

    constructor(options: UtilityProcessWorkflowSpawnerOptions) {
        this.entry = options.entry;
        this.serviceNamePrefix = options.serviceNamePrefix || 'workflow-worker';
        this.fork = options.fork ?? utilityProcess.fork;
        this.env = Object.fromEntries(
            Object.entries(options.env || process.env)
                .filter(([, value]) => typeof value === 'string'),
        ) as Record<string, string>;
    }

    public spawn(request: WorkflowWorkerSpawnRequest): WorkflowWorkerHandle {
        // 已经进入 shutdown 就不再 fork：否则会白白拉起一个马上就要被杀掉的进程。
        if (this.shuttingDown) throw new Error('Workflow worker spawner is shutting down');
        const serviceName = `${this.serviceNamePrefix}-${request.sessionId}-${request.workerId}`;
        const child = this.fork(this.entry, [], {
            serviceName,
            stdio: 'pipe',
            env: {
                ...this.env,
                WORKFLOW_WORKER_ID: request.workerId,
                AGENT_SESSION_ID: request.sessionId,
            },
            execArgv: [`--js-flags=--max-old-space-size=${request.heapMB}`],
        });
        if (this.shuttingDown) {
            try { child.kill(); } catch { /* 已退出 */ }
            throw new Error('Workflow worker spawner is shutting down');
        }
        const handle = new UtilityProcessWorkerHandle(child, serviceName);
        this.handles.add(handle);
        // shutdown 可能在「检查 -> fork -> 建 handle」之间开始，并在那之后已经快照过 handles。
        // 加入后必须再核一次：否则新进程不在 shutdown 的清理列表里，handles.clear() 之后
        // 就彻底失去跟踪，退出 Electron 时留下 workflow worker 进程树。
        if (this.shuttingDown) {
            this.handles.delete(handle);
            handle.kill();
            throw new Error('Workflow worker spawner is shutting down');
        }
        handle.onExit(() => this.handles.delete(handle));
        return handle;
    }

    public async shutdown(): Promise<void> {
        this.shuttingDown = true;
        const handles = Array.from(this.handles);
        for (const handle of handles) handle.kill();
        // kill() 在 Windows 上是异步的 taskkill：不等它落地，before-quit 的 app.quit()
        // 会抢在前面，退出后留下 workflow worker 进程树。
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline && handles.some((handle) => !handle.hasExited)) {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        // 到点还没退的再补一刀并留日志，避免「失去跟踪又没死」的僵尸进程树。
        for (const handle of handles) {
            if (handle.hasExited) continue;
            console.error(`[Workflow] worker did not exit within 2s, killing again (${handle.workerId})`);
            handle.kill();
        }
        this.handles.clear();
    }
}

class UtilityProcessWorkerHandle implements WorkflowWorkerHandle {
    public readonly workerId: string;
    public pid?: number;

    private readonly listeners: WorkerListeners = {
        message: new Set(),
        exit: new Set(),
    };
    private readonly pendingMessages: WorkerToMainMessage[] = [];
    private exitCode: number | null | undefined;
    private stderrTail = '';
    private stdoutTail = '';

    constructor(
        private readonly child: Electron.UtilityProcess,
        private readonly serviceName: string,
    ) {
        this.workerId = serviceName;
        this.pid = child.pid;

        child.on('spawn', () => {
            this.pid = child.pid;
        });

        child.on('message', (message: unknown) => {
            if (!isWorkerToMainMessage(message)) {
                console.warn('[WorkflowWorker] Ignoring invalid message from worker:', this.serviceName);
                return;
            }
            const typed = message;
            if (this.listeners.message.size === 0) {
                // 理论上不会发生：引擎在 spawn 后立即注册；这里只做防御。
                this.pendingMessages.push(typed);
                return;
            }
            for (const listener of this.listeners.message) {
                try {
                    listener(typed);
                } catch (error) {
                    console.warn('[WorkflowWorker] Message listener failed:', error);
                }
            }
        });

        child.on('exit', (code: number) => {
            this.exitCode = code;
            for (const listener of this.listeners.exit) {
                try {
                    listener(code);
                } catch (error) {
                    console.warn('[WorkflowWorker] Exit listener failed:', error);
                }
            }
        });

        child.stdout?.on('data', (chunk: Buffer | string) => {
            this.stdoutTail = `${this.stdoutTail}${String(chunk)}`.slice(-8000);
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
            this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-8000);
        });
    }

    public postMessage(message: MainToWorkerMessage): void {
        this.child.postMessage(message);
    }

    public get hasExited(): boolean {
        return this.exitCode !== undefined;
    }

    public kill(): void {
        if (this.exitCode !== undefined) return;
        if (this.pid && process.platform === 'win32') {
            try {
                // utilityProcess.kill() 不保证杀掉 shell 子进程树；优先让 taskkill 处理整棵树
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
                // taskkill 异常/权限不足时兜底
                const fallback = setTimeout(() => {
                    if (this.exitCode === undefined) {
                        try {
                            this.child.kill();
                        } catch {
                            // ignore
                        }
                    }
                }, 1000);
                fallback.unref?.();
                return;
            } catch {
                // 回退到 child.kill()
            }
        }
        try {
            this.child.kill();
        } catch {
            // 进程可能已退出
        }
    }

    public onMessage(listener: (message: WorkerToMainMessage) => void): () => void {
        this.listeners.message.add(listener);
        if (this.pendingMessages.length > 0) {
            const pending = this.pendingMessages.splice(0, this.pendingMessages.length);
            for (const message of pending) {
                listener(message);
            }
        }
        return () => this.listeners.message.delete(listener);
    }

    public onExit(listener: (code: number | null) => void): () => void {
        this.listeners.exit.add(listener);
        if (this.exitCode !== undefined) {
            queueMicrotask(() => listener(this.exitCode ?? null));
        }
        return () => this.listeners.exit.delete(listener);
    }

    public getMetrics(): WorkflowWorkerMetrics {
        try {
            const metric = app.getAppMetrics().find((entry) => (
                entry.type === 'Utility' && entry.name === this.serviceName
            ));
            if (!metric) return {};
            return {
                memMB: Math.round(metric.memory.workingSetSize / 1024),
                cpu: metric.cpu?.percentCPUUsage,
            };
        } catch {
            return {};
        }
    }

    public getLogTail(): string {
        return [this.stderrTail, this.stdoutTail].filter(Boolean).join('\n').slice(-4000);
    }
}
