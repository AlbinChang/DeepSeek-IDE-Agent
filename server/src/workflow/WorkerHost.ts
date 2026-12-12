import { config as globalConfig } from '@/config/index.js';
import {
    WorkflowApprovalPause,
    WorkflowCancelledError,
    WorkflowError,
    WorkflowTimeoutError,
} from '@/workflow/errors.js';
import { buildCheckpoint } from '@/workflow/engineUtils.js';
import { RemoteWorkflowRunSession } from '@/workflow/RemoteWorkflowRunSession.js';
import { WorkflowRunner } from '@/workflow/WorkflowRunner.js';
import {
    DefaultWorkflowStepExecutor,
    type WorkflowStepExecutor,
} from '@/workflow/WorkflowStepExecutor.js';
import type {
    MainToWorkerMessage,
    WorkerToMainMessage,
    WorkflowWorkerRunStartMessage,
    WorkflowToolExecutionRequest,
} from '@/workflow/workerProtocol.js';
import {
    WORKFLOW_WORKER_PROTOCOL_VERSION,
} from '@/workflow/workerProtocol.js';

export interface WorkflowWorkerHostOptions {
    send: (message: WorkerToMainMessage) => void;
    executor?: WorkflowStepExecutor;
    workerId: string;
    pid?: number;
}

interface RunningWorkflow {
    runId: string;
    traceId: string;
    userId: string;
    root: string;
    sessionId: string;
    controller: AbortController;
    session: RemoteWorkflowRunSession;
    requestRateEnabled: boolean;
    heartbeatTimer?: ReturnType<typeof setInterval>;
}

interface PendingPermit {
    resolve: () => void;
    reject: (error: unknown) => void;
}

interface PendingTool {
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
}

/**
 * Worker 侧运行时：只执行 WorkflowRunner，不启动 Fastify/UI。
 * 通过注入 send/executor 可在测试中直接驱动。
 */
export class WorkflowWorkerHost {
    private readonly send: (message: WorkerToMainMessage) => void;
    private readonly executor: WorkflowStepExecutor;
    private readonly workerId: string;
    private readonly pid: number;
    private running: RunningWorkflow | null = null;
    private initialized = false;
    private sessionId: string | null = null;
    private permitSeq = 0;
    private rateSeq = 0;
    private toolSeq = 0;
    private readonly pendingTools = new Map<string, PendingTool>();
    private readonly pendingPermits = new Map<string, PendingPermit>();
    private readonly pendingRates = new Map<string, PendingPermit>();

    constructor(options: WorkflowWorkerHostOptions) {
        this.send = options.send;
        this.executor = options.executor || new DefaultWorkflowStepExecutor({
            acquirePermit: (kind, provider, model, signal) => this.acquirePermit(kind, provider, model, signal),
            acquireRequestToken: (provider, model, signal) => this.acquireRequestToken(provider, model, signal),
            executeTool: (request, signal) => this.executeRemoteTool(request, signal),
        });
        this.workerId = options.workerId;
        this.pid = options.pid ?? process.pid;
    }

    /** 通知主进程 Worker 已就绪；重复调用是幂等的。 */
    public announceReady(): void {
        this.send({
            type: 'worker.ready',
            workerId: this.workerId,
            pid: this.pid,
            sessionId: this.sessionId || 'unbound',
            protocolVersion: WORKFLOW_WORKER_PROTOCOL_VERSION,
        });
    }

    public handleMessage(message: MainToWorkerMessage): void {
        switch (message.type) {
            case 'worker.init':
                if (message.protocolVersion !== WORKFLOW_WORKER_PROTOCOL_VERSION) {
                    this.send({
                        type: 'worker.error',
                        workerId: this.workerId,
                        message: `Unsupported workflow worker protocol: ${String(message.protocolVersion)}`,
                    });
                    return;
                }
                if (!message.sessionId || (this.sessionId && this.sessionId !== message.sessionId)) {
                    this.send({
                        type: 'worker.error',
                        workerId: this.workerId,
                        message: `Worker ${this.workerId} rejected session ${message.sessionId || '(empty)'}`,
                    });
                    return;
                }
                this.sessionId = message.sessionId;
                this.initialized = true;
                this.announceReady();
                return;
case 'run.start':
                void this.startRun(message).catch((error) => {
                    this.send({
                        type: 'worker.error',
                        workerId: this.workerId,
                        message: `run.start 失败：${error instanceof Error ? error.message : String(error)}`,
                    });
                });
                return;
            case 'run.cancel':
                if (!this.sessionId || message.sessionId !== this.sessionId
                    || (this.running && message.sessionId !== this.running.sessionId)) {
                    this.send({
                        type: 'worker.error',
                        workerId: this.workerId,
                        message: `Worker ${this.workerId} rejected cancel for session ${message.sessionId || '(empty)'}`,
                    });
                    return;
                }
                this.cancelRun(message.runId, message.reason);
                return;
            case 'run.ack':
                return;
            case 'run.permit.granted': {
                const pending = this.pendingPermits.get(message.requestId);
                if (pending) pending.resolve();
                return;
            }
            case 'run.rate.granted': {
                const pending = this.pendingRates.get(message.requestId);
                if (pending) pending.resolve();
                return;
            }
            case 'run.tool.result': {
                const pending = this.pendingTools.get(message.requestId);
                if (!pending) return;
                this.pendingTools.delete(message.requestId);
                if (message.success) pending.resolve(message.result);
                else pending.reject(new WorkflowError(message.error || 'Session tool execution failed'));
                return;
            }
            case 'ping':
                this.send({ type: 'pong', seq: message.seq });
                return;
            default:
                return;
        }
    }

    private async startRun(message: WorkflowWorkerRunStartMessage): Promise<void> {
        if (this.running) {
            this.send({
                type: 'worker.error',
                workerId: this.workerId,
                message: `Worker ${this.workerId} is already running ${this.running.runId}`,
            });
            return;
        }
        if (!this.initialized) {
            this.send({
                type: 'worker.error',
                workerId: this.workerId,
                message: 'Worker received run.start before worker.init',
            });
            return;
        }
        if (!this.sessionId || message.config.sessionId !== this.sessionId) {
            this.send({
                type: 'worker.error',
                workerId: this.workerId,
                message: `Worker ${this.workerId} rejected run ${message.config.runId} for another session`,
            });
            return;
        }

        const config = message.config;
        const controller = new AbortController();
        const session = new RemoteWorkflowRunSession({
            config,
            steps: message.steps,
            usage: message.usage,
            maxOutputChars: globalConfig.workflow.maxStepOutputChars,
            send: this.send,
        });
        const heartbeatMs = Math.max(500, config.heartbeatIntervalMs || globalConfig.workflow.heartbeatIntervalMs);

        const running: RunningWorkflow = {
            runId: config.runId,
            traceId: config.traceId,
            userId: config.userId,
            root: config.root,
            sessionId: config.sessionId,
            controller,
            session,
            requestRateEnabled: config.requestRateEnabled === true,
        };
        this.running = running;

        const emitHeartbeat = () => {
            if (this.running !== running) return;
            const memMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
            this.send({
                type: 'run.heartbeat',
                runId: running.runId,
                memMB,
                currentTask: session.snapshot.currentTask,
            });
        };
        emitHeartbeat();
        running.heartbeatTimer = setInterval(emitHeartbeat, heartbeatMs);
        running.heartbeatTimer.unref?.();

        let lastCheckpointIndex = message.startIndex || 0;
        const runner = new WorkflowRunner({
            session,
            definition: message.definition,
            inputs: message.inputs,
            executor: this.executor,
            abortSignal: controller.signal,
            traceId: config.traceId,
            userId: config.userId,
            root: config.root,
            sessionId: config.sessionId,
            provider: config.provider,
            model: config.model,
            reasoningEffort: config.reasoningEffort,
            locale: config.locale,
            maxTokens: config.maxTokens,
            startIndex: message.startIndex,
            initialContext: message.initialContext,
            replayCompletedPaths: message.replayCompletedPaths,
            onCheckpoint: (checkpoint) => {
                lastCheckpointIndex = checkpoint.nextStepIndex;
                session.checkpoint(buildCheckpoint(
                    checkpoint.nextStepIndex,
                    checkpoint.context,
                    session.snapshot.steps,
                    globalConfig.workflow.maxStepOutputChars,
                ));
            },
        });
        try {
            await runner.run();
            if (controller.signal.aborted) {
                throw controller.signal.reason || new WorkflowCancelledError('Workflow cancelled');
            }
            this.send({
                type: 'run.result',
                runId: running.runId,
                status: 'succeeded',
                usage: session.snapshot.usage,
            });
        } catch (error: any) {
            if (error instanceof WorkflowApprovalPause) {
                this.send({
                    type: 'run.result',
                    runId: running.runId,
                    status: 'waiting_approval',
                    approval: error.approval,
                    checkpoint: buildCheckpoint(
                        error.topLevelIndex + (error.replayFromStep ? 0 : 1),
                        error.resumeContext ?? runner.getContextValues(),
                        session.snapshot.steps,
                        globalConfig.workflow.maxStepOutputChars,
                        error.replayFromStep,
                        error.definitionHashes,
                    ),
                    usage: session.snapshot.usage,
                });
            } else {
                const reason = controller.signal.reason;
                const cancelled = error instanceof WorkflowCancelledError
                    || (!(reason instanceof WorkflowTimeoutError) && controller.signal.aborted);
                const timedOut = error instanceof WorkflowTimeoutError || reason instanceof WorkflowTimeoutError;
                const messageText = error?.message || String(error);
                this.send({
                    type: 'run.result',
                    runId: running.runId,
                    status: cancelled ? 'cancelled' : 'failed',
                    error: messageText,
                    timedOut,
                    usage: session.snapshot.usage,
                    checkpoint: buildCheckpoint(
                        lastCheckpointIndex,
                        runner.getContextValues(),
                        session.snapshot.steps,
                        globalConfig.workflow.maxStepOutputChars,
                    ),
                });
            }
        } finally {
            if (running.heartbeatTimer) clearInterval(running.heartbeatTimer);
            this.cancelPendingPermits('Workflow run finished');
            this.cancelPendingRates('Workflow run finished');
            this.cancelPendingTools('Workflow run finished');
            if (this.running === running) this.running = null;
        }
    }

    private executeRemoteTool(request: WorkflowToolExecutionRequest, signal: AbortSignal): Promise<unknown> {
        const running = this.running;
        if (!running) return Promise.reject(new WorkflowCancelledError('Workflow worker is not running'));
        if (signal.aborted) return Promise.reject(this.abortReason(signal));
        if (request.runId !== running.runId || request.traceId !== running.traceId
            || request.userId !== running.userId || request.workspaceRoot !== running.root
            || request.sessionId !== running.sessionId) {
            return Promise.reject(new WorkflowError('Tool request does not match the active workflow session'));
        }
        const requestId = `tool-${++this.toolSeq}`;
        return new Promise<unknown>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                signal.removeEventListener('abort', onAbort);
                this.pendingTools.delete(requestId);
            };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                cleanup();
                try {
                    this.send({
                        type: 'run.tool.cancel',
                        runId: running.runId,
                        requestId,
                        sessionId: running.sessionId,
                    });
                } catch {
                    // Worker may already be disconnected.
                }
                reject(this.abortReason(signal));
            };
            this.pendingTools.set(requestId, {
                resolve: (value) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve(value);
                },
                reject: (error) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(error);
                },
            });
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) {
                onAbort();
                return;
            }
            try {
                this.send({ type: 'run.tool', requestId, ...request });
            } catch (error) {
                this.pendingTools.get(requestId)?.reject(error);
            }
        });
    }

    private acquireRequestToken(provider: string, model: string, signal: AbortSignal): Promise<void> {
        const running = this.running;
        if (!running) return Promise.reject(new WorkflowCancelledError('Workflow worker is not running'));
        if (signal.aborted) return Promise.reject(this.abortReason(signal));
        if (!running.requestRateEnabled) return Promise.resolve();

        const requestId = `rate-${++this.rateSeq}`;
        return new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                signal.removeEventListener('abort', onAbort);
                this.pendingRates.delete(requestId);
            };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                cleanup();
                try {
                    this.send({ type: 'run.rate.cancel', runId: running.runId, requestId });
                } catch (error) {
                    console.warn('[WorkflowWorker] Failed to cancel rate request:', error);
                }
                reject(this.abortReason(signal));
            };
            this.pendingRates.set(requestId, {
                resolve: () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve();
                },
                reject: (error) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(error);
                },
            });
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) {
                onAbort();
                return;
            }
            try {
                this.send({ type: 'run.rate', runId: running.runId, requestId, provider, model });
            } catch (error) {
                this.pendingRates.get(requestId)?.reject(error);
            }
        });
    }

    private acquirePermit(
        kind: 'agent' | 'evaluator',
        provider: string | undefined,
        model: string | undefined,
        signal: AbortSignal,
    ): Promise<() => void> {
        const running = this.running;
        if (!running) {
            return Promise.reject(new WorkflowCancelledError('Workflow worker is not running'));
        }
        if (signal.aborted) {
            return Promise.reject(this.abortReason(signal));
        }

        const requestId = `permit-${++this.permitSeq}`;
        return new Promise<() => void>((resolve, reject) => {
            let settled = false;
            let released = false;
            const cleanup = () => {
                signal.removeEventListener('abort', onAbort);
                this.pendingPermits.delete(requestId);
            };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                cleanup();
                try {
                    this.send({ type: 'run.permit.release', runId: running.runId, requestId });
                } catch {
                    // Worker 可能已经与主进程断开
                }
                reject(this.abortReason(signal));
            };

            this.pendingPermits.set(requestId, {
                resolve: () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve(() => {
                        if (released) return;
                        released = true;
                        try {
                            this.send({ type: 'run.permit.release', runId: running.runId, requestId });
                        } catch {
                            // Worker 可能已经退出
                        }
                    });
                },
                reject: (error) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(error);
                },
            });

            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) {
                onAbort();
                return;
            }
            try {
                this.send({
                    type: 'run.permit',
                    runId: running.runId,
                    requestId,
                    kind,
                    provider,
                    model,
                });
            } catch (error) {
                const pending = this.pendingPermits.get(requestId);
                pending?.reject(error);
            }
        });
    }

    private abortReason(signal: AbortSignal): unknown {
        return signal.reason instanceof WorkflowError
            ? signal.reason
            : new WorkflowCancelledError(
                signal.reason instanceof Error ? signal.reason.message : 'Workflow cancelled',
            );
    }

    private cancelPendingPermits(reason: string): void {
        for (const pending of Array.from(this.pendingPermits.values())) {
            pending.reject(new WorkflowCancelledError(reason));
        }
        this.pendingPermits.clear();
    }

    private cancelPendingRates(reason: string): void {
        for (const [requestId, pending] of this.pendingRates) {
            if (this.running) {
                try {
                    this.send({ type: 'run.rate.cancel', runId: this.running.runId, requestId });
                } catch (error) {
                    console.warn('[WorkflowWorker] Failed to cancel rate request:', error);
                }
            }
            pending.reject(new WorkflowCancelledError(reason));
        }
        this.pendingRates.clear();
    }

    private cancelPendingTools(reason: string): void {
        for (const pending of Array.from(this.pendingTools.values())) {
            pending.reject(new WorkflowCancelledError(reason));
        }
        this.pendingTools.clear();
    }

    private cancelRun(runId: string, reason?: string): void {
        if (!this.running || this.running.runId !== runId) return;
        this.running.controller.abort(new WorkflowCancelledError(reason || 'Workflow cancelled by user'));
    }

    public dispose(): void {
        this.cancelRun(this.running?.runId || '', 'Workflow worker disposed');
        this.cancelPendingPermits('Workflow worker disposed');
        this.cancelPendingRates('Workflow worker disposed');
        this.cancelPendingTools('Workflow worker disposed');
    }

    /** 仅供测试/诊断：Worker 当前是否有 run。 */
    public get isBusy(): boolean {
        return Boolean(this.running);
    }
}
