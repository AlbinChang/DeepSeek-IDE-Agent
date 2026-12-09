import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ProcessWorkerWorkflowEngine } from '@/workflow/ProcessWorkerWorkflowEngine.js';
import { ProviderRequestRateLimiter } from '@/workflow/providerRateLimiter.js';
import { WorkflowRunStore } from '@/workflow/WorkflowRunStore.js';
import type { WorkflowRunInfo } from '@/workflow/types.js';
import type {
    MainToWorkerMessage,
    WorkerToMainMessage,
    WorkflowWorkerHandle,
    WorkflowWorkerSpawnRequest,
    WorkflowWorkerSpawner,
    WorkflowWorkerRunStartMessage,
} from '@/workflow/workerProtocol.js';
import { WORKFLOW_WORKER_PROTOCOL_VERSION } from '@/workflow/workerProtocol.js';

type StartBehavior = (handle: FakeWorkerHandle, message: WorkflowWorkerRunStartMessage) => void;

class FakeWorkerHandle implements WorkflowWorkerHandle {
    public readonly workerId: string;
    public readonly sessionId: string;
    public readonly pid = Math.floor(Math.random() * 10000) + 1000;
    public readonly messages: MainToWorkerMessage[] = [];
    public killed = false;
    private readonly messageListeners = new Set<(message: WorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();
    private exitCode: number | null | undefined;

    constructor(
        request: WorkflowWorkerSpawnRequest,
        private readonly onStart: StartBehavior,
    ) {
        this.workerId = request.workerId;
        this.sessionId = request.sessionId;
    }

    public postMessage(message: MainToWorkerMessage): void {
        this.messages.push(message);
        if (message.type === 'worker.init') {
            queueMicrotask(() => {
                this.emit({
                    type: 'worker.ready',
                    workerId: this.workerId,
                    pid: this.pid,
                    sessionId: this.sessionId,
                    protocolVersion: WORKFLOW_WORKER_PROTOCOL_VERSION,
                });
            });
        }
        if (message.type === 'run.start') {
            queueMicrotask(() => this.onStart(this, message));
        }
        if (message.type === 'run.cancel') {
            queueMicrotask(() => this.exit(0));
        }
    }

    public emit(message: WorkerToMainMessage): void {
        for (const listener of this.messageListeners) listener(message);
    }

    public exit(code: number): void {
        if (this.exitCode !== undefined) return;
        this.exitCode = code;
        for (const listener of this.exitListeners) listener(code);
    }

    public kill(): void {
        this.killed = true;
        this.exit(0);
    }

    public onMessage(listener: (message: WorkerToMainMessage) => void): () => void {
        this.messageListeners.add(listener);
        return () => this.messageListeners.delete(listener);
    }

    public onExit(listener: (code: number | null) => void): () => void {
        this.exitListeners.add(listener);
        if (this.exitCode !== undefined) queueMicrotask(() => listener(this.exitCode ?? null));
        return () => this.exitListeners.delete(listener);
    }

    public getMetrics(): { memMB?: number; cpu?: number } {
        return { memMB: 123, cpu: 1.5 };
    }

    public getLogTail(): string {
        return 'fake crash';
    }
}

class FakeSpawner implements WorkflowWorkerSpawner {
    public readonly handles: FakeWorkerHandle[] = [];
    private readonly behaviors: StartBehavior[] = [];
    public defaultBehavior: StartBehavior = (handle, message) => {
        this.emitSuccess(handle, message, { ok: true }, message.steps[0]?.path || '/do/0/step');
    };
    public maxConcurrent = 0;
    private active = 0;

    public enqueue(behavior: StartBehavior): void {
        this.behaviors.push(behavior);
    }

    public spawn(request: WorkflowWorkerSpawnRequest): FakeWorkerHandle {
        const handle = new FakeWorkerHandle(request, (worker, message) => {
            // 会话 worker 可复用：行为队列按 run 消费，而不是按进程消费。
            const behavior = this.behaviors.shift() || this.defaultBehavior;
            behavior(worker, message);
        });
        const originalPostMessage = handle.postMessage.bind(handle);
        handle.postMessage = (message) => {
            if (message.type === 'run.start') {
                this.active++;
                this.maxConcurrent = Math.max(this.maxConcurrent, this.active);
            }
            originalPostMessage(message);
            if (message.type === 'run.ack') {
                this.active = Math.max(0, this.active - 1);
            }
        };
        this.handles.push(handle);
        return handle;
    }

    public emitSuccess(
        handle: FakeWorkerHandle,
        message: WorkflowWorkerRunStartMessage,
        output: unknown,
        stepPath: string,
    ): void {
        handle.emit({
            type: 'run.step',
            runId: message.config.runId,
            step: {
                path: stepPath,
                name: stepPath.split('/').pop() || 'step',
                status: 'succeeded',
                attempts: 1,
                output,
                outputPreview: JSON.stringify(output),
            },
        });
        handle.emit({
            type: 'run.event',
            runId: message.config.runId,
            eventType: 'step.output',
            data: { path: stepPath, preview: JSON.stringify(output) },
        });
        handle.emit({
            type: 'run.checkpoint',
            runId: message.config.runId,
            checkpoint: {
                nextStepIndex: 1,
                context: { ok: true },
                completedPaths: [stepPath],
            },
        });
        handle.emit({
            type: 'run.result',
            runId: message.config.runId,
            status: 'succeeded',
            usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        });
    }
}

async function createRoot(): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), 'wf-process-engine-'));
}

async function writeWorkflow(root: string, name: string, body: string): Promise<void> {
    const directory = path.join(root, '.workflow');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, `${name}.workflow.yaml`), body, 'utf8');
}

async function waitForStatus(
    engine: ProcessWorkerWorkflowEngine,
    query: { userId: string; root: string; runId: string },
    status: WorkflowRunInfo['status'],
    timeoutMs = 5000,
): Promise<WorkflowRunInfo> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const run = await engine.getRun(query);
        if (run?.status === status) return run;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const latest = await engine.getRun(query);
    throw new Error(`Timed out waiting for ${status}; latest=${latest?.status}`);
}

const roots: string[] = [];

afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
    })));
});

async function waitForGrant(handle: FakeWorkerHandle, requestId: string, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (handle.messages.some((message) => (
            message.type === 'run.permit.granted' && message.requestId === requestId
        ))) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for permit ${requestId}`);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for condition');
}

async function waitForHandle(spawner: FakeSpawner): Promise<FakeWorkerHandle> {
    await waitFor(() => spawner.handles.length > 0);
    return spawner.handles[0];
}

describe('ProcessWorkerWorkflowEngine', () => {
    it('runs a workflow through a worker and persists events', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'basic', [
            'document:',
            '  name: basic',
            'do:',
            '  - first:',
            '      set:',
            '        value: 1',
        ].join('\n'));

        const spawner = new FakeSpawner();
        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 1 });
        try {
            const result = await engine.startRun({
                userId: 'u1',
                root,
                name: 'basic',
                wait: true,
                timeoutSeconds: 5,
            });
            expect(result.ok).toBe(true);
            expect(result.run?.status).toBe('succeeded');

            const stored = await fs.readFile(
                path.join(root, '.workflow', '.runs', result.runId!, 'run.json'),
                'utf8',
            );
            const run = JSON.parse(stored) as WorkflowRunInfo;
            expect(run.status).toBe('succeeded');
            expect(run.steps[0].status).toBe('succeeded');

            const events = await fs.readFile(
                path.join(root, '.workflow', '.runs', result.runId!, 'events.jsonl'),
                'utf8',
            );
            expect(events).toContain('run.started');
            expect(events).toContain('step.output');
            expect(events).toContain('run.completed');
            expect(spawner.handles[0].messages.some((m) => m.type === 'run.start')).toBe(true);
        } finally {
            await engine.shutdown();
        }
    });

    it('interrupts a run when worker state cannot be persisted', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'disk-error', 'document:\n  name: disk-error\ndo:\n  - first:\n      set:\n        value: 1\n');
        const spawner = new FakeSpawner();
        spawner.defaultBehavior = (handle, message) => {
            const save = WorkflowRunStore.prototype.save;
            vi.spyOn(WorkflowRunStore.prototype, 'save')
                .mockRejectedValueOnce(new Error('disk full'))
                .mockImplementation(save);
            handle.emit({
                type: 'run.step',
                runId: message.config.runId,
                step: { path: '/do/0/first', name: 'first', status: 'succeeded', attempts: 1 },
            });
        };
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 1 });
        try {
            const result = await engine.startRun({
                userId: 'u1', root, name: 'disk-error', wait: true, timeoutSeconds: 5,
            });
            expect(result.run?.status).toBe('interrupted');
            expect(result.run?.error).toContain('持久化失败');
            expect((await new WorkflowRunStore(root).read(result.runId!))?.status).toBe('interrupted');
            expect(engine.getStats().active).toBe(0);
        } finally {
            await engine.shutdown();
        }
    });

    it('runs different workflows in parallel up to maxWorkers', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'one', 'document:\n  name: one\ndo:\n  - a:\n      set:\n        value: 1\n');
        await writeWorkflow(root, 'two', 'document:\n  name: two\ndo:\n  - b:\n      set:\n        value: 2\n');

        const spawner = new FakeSpawner();
        spawner.defaultBehavior = (handle, message) => {
            setTimeout(() => {
                spawner.emitSuccess(handle, message, { done: true }, message.steps[0]?.path || '/do/0/step');
            }, 80);
        };
        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 2 });
        try {
            const [first, second] = await Promise.all([
                engine.startRun({ userId: 'u1', root, sessionId: 'session-a', name: 'one', wait: true, timeoutSeconds: 5 }),
                engine.startRun({ userId: 'u1', root, sessionId: 'session-b', name: 'two', wait: true, timeoutSeconds: 5 }),
            ]);
            expect(first.run?.status).toBe('succeeded');
            expect(second.run?.status).toBe('succeeded');
            expect(spawner.maxConcurrent).toBe(2);
        } finally {
            await engine.shutdown();
        }
    });

    it('reuses one worker per session and isolates run access and disposal', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'session-scope', 'document:\n  name: session-scope\ndo:\n  - a:\n      set:\n        value: 1\n');
        const spawner = new FakeSpawner();
        const engine = new ProcessWorkerWorkflowEngine({
            spawner,
            maxWorkers: 2,
            workerIdleTimeoutMs: 10_000,
        });
        try {
            const first = await engine.startRun({
                userId: 'u1', root, sessionId: 'session-a', name: 'session-scope', wait: true, timeoutSeconds: 5,
            });
            const workerA = spawner.handles[0];
            const second = await engine.startRun({
                userId: 'u1', root, sessionId: 'session-a', name: 'session-scope', wait: true, timeoutSeconds: 5,
            });
            expect(second.run?.status).toBe('succeeded');
            expect(spawner.handles).toHaveLength(1);
            expect(workerA.messages.filter((message) => message.type === 'run.start')).toHaveLength(2);
            expect(workerA.killed).toBe(false);

            expect(await engine.getRun({
                userId: 'u1', root, sessionId: 'session-b', runId: first.runId!,
            })).toBeNull();
            expect(await engine.cancelRun({
                userId: 'u1', root, sessionId: 'session-b', runId: first.runId!,
            })).toBe(false);
            expect(await engine.listRuns({ userId: 'u1', root, sessionId: 'session-b' })).toHaveLength(0);

            const third = await engine.startRun({
                userId: 'u1', root, sessionId: 'session-b', name: 'session-scope', wait: true, timeoutSeconds: 5,
            });
            expect(third.run?.status).toBe('succeeded');
            expect(spawner.handles).toHaveLength(2);
            const workerB = spawner.handles[1];
            expect(workerB.sessionId).toBe('session-b');
            expect(workerB.pid).not.toBe(workerA.pid);

            await engine.disposeSession('session-a');
            expect(workerA.killed).toBe(true);
            expect(workerB.killed).toBe(false);

            const fourth = await engine.startRun({
                userId: 'u1', root, sessionId: 'session-b', name: 'session-scope', wait: true, timeoutSeconds: 5,
            });
            expect(fourth.run?.status).toBe('succeeded');
            expect(spawner.handles).toHaveLength(2);
            expect(workerB.messages.filter((message) => message.type === 'run.start')).toHaveLength(2);
        } finally {
            await engine.shutdown();
        }
    });

    it('does not reconcile another session\'s running workflow as interrupted', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'owned', 'document:\n  name: owned\ndo:\n  - a:\n      set:\n        value: 1\n');
        const spawner = new FakeSpawner();
        spawner.defaultBehavior = () => {};
        const owner = new ProcessWorkerWorkflowEngine({
            spawner, maxWorkers: 1, ownerSessionId: 'session-a',
        });
        const other = new ProcessWorkerWorkflowEngine({
            spawner: new FakeSpawner(), maxWorkers: 1, ownerSessionId: 'session-b',
        });
        const background = new ProcessWorkerWorkflowEngine({
            spawner: new FakeSpawner(), maxWorkers: 1,
        });
        try {
            const started = await owner.startRun({
                userId: 'u1', root, sessionId: 'session-a', name: 'owned',
            });
            await waitForStatus(owner, {
                userId: 'u1', root, sessionId: 'session-a', runId: started.runId!,
            }, 'running');
            const store = new WorkflowRunStore(root);
            await vi.waitFor(async () => {
                expect((await store.read(started.runId!))?.status).toBe('running');
            });
            await other.reconcile(root);
            await background.reconcile(root);
            expect((await new WorkflowRunStore(root).read(started.runId!))?.status).toBe('running');
            expect((await other.getRun({
                userId: 'u1', root, sessionId: 'session-b', runId: started.runId!,
            }))).toBeNull();
        } finally {
            await Promise.all([owner.shutdown(), other.shutdown(), background.shutdown()]);
        }
    });

    it('marks a crashed worker run interrupted and resumes from checkpoint', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'crashy', [
            'document:',
            '  name: crashy',
            'do:',
            '  - first:',
            '      set:',
            '        value: 1',
            '  - second:',
            '      set:',
            '        value: 2',
        ].join('\n'));

        const spawner = new FakeSpawner();
        spawner.enqueue((handle, message) => {
            const stepPath = message.steps[0]?.path || '/do/0/first';
            handle.emit({
                type: 'run.step',
                runId: message.config.runId,
                step: {
                    path: stepPath,
                    name: 'first',
                    status: 'succeeded',
                    attempts: 1,
                    output: { value: 1 },
                },
            });
            handle.emit({
                type: 'run.checkpoint',
                runId: message.config.runId,
                checkpoint: { nextStepIndex: 1, context: { value: 1 }, completedPaths: [stepPath] },
            });
            handle.exit(1);
        });

        let resumeStartIndex: number | undefined;
        spawner.enqueue((handle, message) => {
            resumeStartIndex = message.startIndex;
            spawner.emitSuccess(handle, message, { value: 2 }, message.steps[1]?.path || '/do/1/second');
        });

        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 1 });
        try {
            const result = await engine.startRun({
                userId: 'u1',
                root,
                name: 'crashy',
                wait: true,
                timeoutSeconds: 5,
            });
            expect(result.run?.status).toBe('interrupted');
            expect(result.run?.checkpoint?.nextStepIndex).toBe(1);

            const resumed = await engine.resumeRun({
                userId: 'u1',
                root,
                runId: result.runId!,
            });
            expect(resumed).toBe(true);
            const final = await waitForStatus(engine, {
                userId: 'u1',
                root,
                runId: result.runId!,
            }, 'succeeded');
            expect(resumeStartIndex).toBe(1);
            expect(final.checkpoint).toBeUndefined();
        } finally {
            await engine.shutdown();
        }
    });

    it('pauses for approval and resumes in a fresh worker', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'approval', [
            'document:',
            '  name: approval',
            'do:',
            '  - approve:',
            '      call: approval',
            '      with:',
            '        message: please approve',
            '  - after:',
            '      set:',
            '        value: 2',
        ].join('\n'));

        const spawner = new FakeSpawner();
        spawner.enqueue((handle, message) => {
            const stepPath = message.steps[0]?.path || '/do/0/approve';
            handle.emit({
                type: 'run.step',
                runId: message.config.runId,
                step: {
                    path: stepPath,
                    name: 'approve',
                    status: 'waiting_approval',
                    attempts: 1,
                },
            });
            handle.emit({
                type: 'run.event',
                runId: message.config.runId,
                eventType: 'run.waiting_approval',
                data: { path: stepPath, message: 'please approve' },
            });
            handle.emit({
                type: 'run.result',
                runId: message.config.runId,
                status: 'waiting_approval',
                approval: {
                    stepPath,
                    message: 'please approve',
                    requestedAt: Date.now(),
                },
                checkpoint: { nextStepIndex: 1, context: {}, completedPaths: [stepPath] },
            });
        });
        let resumedStartIndex: number | undefined;
        spawner.enqueue((handle, message) => {
            resumedStartIndex = message.startIndex;
            spawner.emitSuccess(handle, message, { value: 2 }, message.steps[1]?.path || '/do/1/after');
        });

        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 1 });
        try {
            const result = await engine.startRun({
                userId: 'u1',
                root,
                name: 'approval',
                wait: true,
                timeoutSeconds: 5,
            });
            expect(result.run?.status).toBe('waiting_approval');
            expect(result.run?.approval?.stepPath).toContain('/approve');

            expect(await engine.resumeRun({
                userId: 'u1',
                root,
                runId: result.runId!,
                decision: 'approve',
            })).toBe(true);
            await waitForStatus(engine, { userId: 'u1', root, runId: result.runId! }, 'succeeded');
            expect(resumedStartIndex).toBe(1);
        } finally {
            await engine.shutdown();
        }
    });

    it('lets cancellation win over a concurrently arriving approval result', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'approval-race', 'document:\n  name: approval-race\ndo:\n  - approve:\n      call: approval\n');
        const spawner = new FakeSpawner();
        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 1 });
        spawner.defaultBehavior = (handle, message) => {
            void engine.cancelRun({ userId: 'u1', root, runId: message.config.runId });
            handle.emit({
                type: 'run.result', runId: message.config.runId, status: 'waiting_approval',
                approval: { stepPath: '/do/0/approve', requestedAt: Date.now() },
                checkpoint: { nextStepIndex: 1, context: {}, completedPaths: [] },
            });
        };
        try {
            const result = await engine.startRun({
                userId: 'u1', root, name: 'approval-race', wait: true, timeoutSeconds: 5,
            });
            expect(result.run?.status).toBe('cancelled');
            expect((await new WorkflowRunStore(root).read(result.runId!))?.status).toBe('cancelled');
        } finally {
            await engine.shutdown();
        }
    });

    it('serializes approval and cancellation while respecting queue capacity', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'approval-race', 'document:\n  name: approval-race\ndo:\n  - approve:\n      call: approval\n');
        const spawner = new FakeSpawner();
        spawner.enqueue((handle, message) => {
            handle.emit({
                type: 'run.result', runId: message.config.runId, status: 'waiting_approval',
                approval: { stepPath: '/do/0/approve', requestedAt: Date.now() },
                checkpoint: { nextStepIndex: 1, context: {}, completedPaths: [] },
            });
        });
        spawner.defaultBehavior = () => {};
        const engine = new ProcessWorkerWorkflowEngine({
            spawner, maxWorkers: 1, maxQueueSize: 1, maxConcurrentRunsPerWorkflow: 1,
        });
        try {
            const paused = await engine.startRun({
                userId: 'u1', root, name: 'approval-race', wait: true, timeoutSeconds: 5,
            });
            await engine.startRun({ userId: 'u1', root, name: 'approval-race' });
            const attempts = await Promise.all([
                engine.startRun({ userId: 'u1', root, name: 'approval-race' }),
                engine.startRun({ userId: 'u1', root, name: 'approval-race' }),
            ]);
            expect(attempts.filter((result) => result.ok)).toHaveLength(1);
            expect(attempts.find((result) => !result.ok)?.error).toBe('WORKFLOW_QUEUE_FULL');
            const request = { userId: 'u1', root, runId: paused.runId! };
            expect(await engine.resumeRun({ ...request, decision: 'approve' })).toBe(false);
            expect((await engine.getRun(request))?.status).toBe('waiting_approval');
            const [cancelled, resumed] = await Promise.all([
                engine.cancelRun(request),
                engine.resumeRun({ ...request, decision: 'approve' }),
            ]);
            expect([cancelled, resumed]).toEqual([true, false]);
            expect((await engine.getRun(request))?.status).toBe('cancelled');
        } finally {
            await engine.shutdown();
        }
    });

    it('serializes runs in the same concurrency group', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'group-a', 'document:\n  name: group-a\ndo:\n  - a:\n      set:\n        value: 1\n');
        await writeWorkflow(root, 'group-b', 'document:\n  name: group-b\ndo:\n  - b:\n      set:\n        value: 2\n');

        const spawner = new FakeSpawner();
        spawner.defaultBehavior = (handle, message) => {
            setTimeout(() => {
                spawner.emitSuccess(handle, message, { done: true }, message.steps[0]?.path || '/do/0/step');
            }, 60);
        };
        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 2 });
        try {
            const [first, second] = await Promise.all([
                engine.startRun({
                    userId: 'u1',
                    root,
                    name: 'group-a',
                    concurrencyGroup: 'write-workspace',
                    wait: true,
                    timeoutSeconds: 5,
                }),
                engine.startRun({
                    userId: 'u1',
                    root,
                    name: 'group-b',
                    concurrencyGroup: 'write-workspace',
                    wait: true,
                    timeoutSeconds: 5,
                }),
            ]);
            expect(first.run?.status).toBe('succeeded');
            expect(second.run?.status).toBe('succeeded');
            expect(spawner.maxConcurrent).toBe(1);
        } finally {
            await engine.shutdown();
        }
    });

    it('limits agent permits per provider across workers', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'permit-a', 'document:\n  name: permit-a\ndo:\n  - a:\n      set:\n        value: 1\n');
        await writeWorkflow(root, 'permit-b', 'document:\n  name: permit-b\ndo:\n  - b:\n      set:\n        value: 2\n');

        const spawner = new FakeSpawner();
        let permitActive = 0;
        let maxPermitActive = 0;
        spawner.defaultBehavior = (handle, message) => {
            const requestId = `permit-${message.config.runId}`;
            handle.emit({
                type: 'run.permit',
                runId: message.config.runId,
                requestId,
                kind: 'agent',
                provider: 'test-provider',
                model: 'test-model',
            });
            void waitForGrant(handle, requestId).then(() => {
                permitActive++;
                maxPermitActive = Math.max(maxPermitActive, permitActive);
                setTimeout(() => {
                    permitActive--;
                    handle.emit({ type: 'run.permit.release', runId: message.config.runId, requestId });
                    spawner.emitSuccess(handle, message, { done: true }, message.steps[0]?.path || '/do/0/step');
                }, 30);
            });
        };
        const engine = new ProcessWorkerWorkflowEngine({
            spawner,
            maxWorkers: 2,
            agentConcurrencyPerProvider: 1,
        });
        try {
            const [first, second] = await Promise.all([
                engine.startRun({ userId: 'u1', root, sessionId: 'session-a', name: 'permit-a', wait: true, timeoutSeconds: 5 }),
                engine.startRun({ userId: 'u1', root, sessionId: 'session-b', name: 'permit-b', wait: true, timeoutSeconds: 5 }),
            ]);
            expect(first.run?.status).toBe('succeeded');
            expect(second.run?.status).toBe('succeeded');
            expect(maxPermitActive).toBe(1);
        } finally {
            await engine.shutdown();
        }
    });

    it('does not remove another worker’s waiter when request IDs collide', async () => {
        const root = await createRoot();
        roots.push(root);
        for (const name of ['holder', 'waiter', 'cancelled-waiter']) {
            await writeWorkflow(root, name, `document:\n  name: ${name}\ndo:\n  - item:\n      set:\n        value: 1\n`);
        }
        const spawner = new FakeSpawner();
        spawner.defaultBehavior = (handle, message) => {
            handle.emit({
                type: 'run.permit',
                runId: message.config.runId,
                requestId: 'permit-1',
                kind: 'agent',
                provider: 'shared',
                model: 'model',
            });
        };
        const engine = new ProcessWorkerWorkflowEngine({
            spawner, maxWorkers: 3, agentConcurrencyPerProvider: 1,
        });
        const waitForStart = async (index: number) => {
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline) {
                const handle = spawner.handles[index];
                const message = handle?.messages.find((entry) => entry.type === 'run.start');
                if (handle && message?.type === 'run.start') return { handle, message };
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw new Error('Worker did not start');
        };
        try {
            await engine.startRun({ userId: 'u1', root, sessionId: 'session-a', name: 'holder' });
            const holder = await waitForStart(0);
            await waitForGrant(holder.handle, 'permit-1');
            await engine.startRun({ userId: 'u1', root, sessionId: 'session-b', name: 'waiter' });
            const waiter = await waitForStart(1);
            await engine.startRun({ userId: 'u1', root, sessionId: 'session-c', name: 'cancelled-waiter' });
            const cancelled = await waitForStart(2);
            await new Promise((resolve) => setTimeout(resolve, 50));
            cancelled.handle.emit({
                type: 'run.permit.release', runId: cancelled.message.config.runId, requestId: 'permit-1',
            });
            holder.handle.emit({
                type: 'run.permit.release', runId: holder.message.config.runId, requestId: 'permit-1',
            });
            await waitForGrant(waiter.handle, 'permit-1');
            expect(cancelled.handle.messages.some((message) => message.type === 'run.permit.granted')).toBe(false);
        } finally {
            await engine.shutdown();
        }
    });

    it('shares model request rate limits across workers and removes cancelled waiters', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'rate', 'document:\n  name: rate\ndo:\n  - first:\n      set:\n        value: 1\n');
        const spawner = new FakeSpawner();
        const started: Array<{ handle: FakeWorkerHandle; message: WorkflowWorkerRunStartMessage }> = [];
        spawner.defaultBehavior = (handle, message) => {
            started.push({ handle, message });
            handle.emit({
                type: 'run.rate', runId: message.config.runId, requestId: 'rate-1',
                provider: 'OpenAI', model: 'model',
            });
        };
        const engine = new ProcessWorkerWorkflowEngine({
            spawner, maxWorkers: 3, maxConcurrentRunsPerWorkflow: 3,
            agentRequestsPerMinute: 60, agentRequestBurst: 1,
        });
        const waitUntil = async (condition: () => boolean, timeout = 2500) => {
            const deadline = Date.now() + timeout;
            while (!condition()) {
                if (Date.now() >= deadline) throw new Error('Timed out waiting for rate request');
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        };
        const granted = (index: number) => started[index]?.handle.messages.some(
            (message) => message.type === 'run.rate.granted' && message.requestId === 'rate-1',
        );
        try {
            await engine.startRun({ userId: 'u1', root, sessionId: 'session-a', name: 'rate' });
            await waitUntil(() => started.length === 1 && Boolean(granted(0)));
            await engine.startRun({ userId: 'u1', root, sessionId: 'session-b', name: 'rate' });
            await waitUntil(() => started.length === 2);
            await engine.startRun({ userId: 'u1', root, sessionId: 'session-c', name: 'rate' });
            await waitUntil(() => started.length === 3);
            expect(started.every(({ message }) => message.config.requestRateEnabled)).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(granted(1)).toBe(false);
            expect(granted(2)).toBe(false);
            started[1].handle.emit({
                type: 'run.rate.cancel', runId: started[1].message.config.runId, requestId: 'rate-1',
            });
            await waitUntil(() => Boolean(granted(2)));
            expect(granted(1)).toBe(false);
        } finally {
            await engine.shutdown();
        }
    });

    it('drops late rate grants after a result and isolates grant send failures', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'rate-result', 'document:\n  name: rate-result\ndo:\n  - first:\n      set:\n        value: 1\n');
        let releaseAcquire!: () => void;
        let releaseStepSave!: () => void;
        let stepSaveStarted = false;
        const lateAcquire = new Promise<void>((resolve) => { releaseAcquire = resolve; });
        const stepSave = new Promise<void>((resolve) => { releaseStepSave = resolve; });
        vi.spyOn(ProviderRequestRateLimiter.prototype, 'acquire')
            .mockImplementationOnce(() => lateAcquire)
            .mockResolvedValue(undefined);
        const originalSave = WorkflowRunStore.prototype.save;
        vi.spyOn(WorkflowRunStore.prototype, 'save').mockImplementation(async function (this: WorkflowRunStore, snapshot) {
            if (snapshot.steps.some((step) => step.path === '/do/0/first' && step.status === 'succeeded')) {
                stepSaveStarted = true;
                await stepSave;
            }
            await originalSave.call(this, snapshot);
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {});

        let firstGrantAttempts = 0;
        let secondGrantAttempts = 0;
        const spawner = new FakeSpawner();
        spawner.enqueue((handle, message) => {
            const postMessage = handle.postMessage.bind(handle);
            vi.spyOn(handle, 'postMessage').mockImplementation((outbound) => {
                if (outbound.type === 'run.rate.granted') {
                    firstGrantAttempts++;
                    throw new Error('late worker send failed');
                }
                postMessage(outbound);
            });
            handle.emit({
                type: 'run.step', runId: message.config.runId,
                step: { path: '/do/0/first', name: 'first', status: 'succeeded', attempts: 1 },
            });
            handle.emit({
                type: 'run.rate', runId: message.config.runId, requestId: 'late-rate',
                provider: 'OpenAI', model: 'model',
            });
            handle.emit({ type: 'run.result', runId: message.config.runId, status: 'succeeded' });
        });
        spawner.enqueue((handle, message) => {
            const postMessage = handle.postMessage.bind(handle);
            vi.spyOn(handle, 'postMessage').mockImplementation((outbound) => {
                if (outbound.type === 'run.rate.granted') {
                    secondGrantAttempts++;
                    throw new Error('worker send failed');
                }
                postMessage(outbound);
            });
            handle.emit({
                type: 'run.rate', runId: message.config.runId, requestId: 'send-failure',
                provider: 'OpenAI', model: 'model',
            });
        });
        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 1 });
        try {
            const first = await engine.startRun({ userId: 'u1', root, sessionId: 'session-a', name: 'rate-result' });
            await vi.waitFor(() => expect(stepSaveStarted).toBe(true));
            releaseAcquire();
            await Promise.resolve();
            await Promise.resolve();
            expect(firstGrantAttempts).toBe(0);
            expect(spawner.handles[0].messages.some((message) => message.type === 'run.rate.granted')).toBe(false);
            expect((await engine.getRun({ userId: 'u1', root, runId: first.runId! }))?.status).toBe('running');

            releaseStepSave();
            expect((await waitForStatus(engine, {
                userId: 'u1', root, runId: first.runId!,
            }, 'succeeded')).error).toBeUndefined();

            const second = await engine.startRun({ userId: 'u1', root, sessionId: 'session-b', name: 'rate-result' });
            await vi.waitFor(() => expect(secondGrantAttempts).toBe(1));
            expect((await engine.getRun({ userId: 'u1', root, runId: second.runId! }))?.status).toBe('running');
            expect(engine.getStats().active).toBe(1);
            spawner.handles[1].emit({
                type: 'run.result', runId: second.runId!, status: 'succeeded',
            });
            expect((await waitForStatus(engine, {
                userId: 'u1', root, runId: second.runId!,
            }, 'succeeded')).error).toBeUndefined();
        } finally {
            releaseAcquire();
            releaseStepSave();
            await engine.shutdown();
        }
    });

    it('releases permits when a worker crashes', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'permit-crash', 'document:\n  name: permit-crash\ndo:\n  - a:\n      set:\n        value: 1\n');
        await writeWorkflow(root, 'permit-after', 'document:\n  name: permit-after\ndo:\n  - b:\n      set:\n        value: 2\n');

        const spawner = new FakeSpawner();
        spawner.enqueue((handle, message) => {
            const requestId = `permit-${message.config.runId}`;
            handle.emit({
                type: 'run.permit',
                runId: message.config.runId,
                requestId,
                kind: 'agent',
                provider: 'crash-provider',
                model: 'm',
            });
            void waitForGrant(handle, requestId).then(() => handle.exit(1));
        });
        spawner.enqueue((handle, message) => {
            const requestId = `permit-${message.config.runId}`;
            handle.emit({
                type: 'run.permit',
                runId: message.config.runId,
                requestId,
                kind: 'agent',
                provider: 'crash-provider',
                model: 'm',
            });
            void waitForGrant(handle, requestId).then(() => {
                handle.emit({ type: 'run.permit.release', runId: message.config.runId, requestId });
                spawner.emitSuccess(handle, message, { done: true }, message.steps[0]?.path || '/do/0/step');
            });
        });

        const engine = new ProcessWorkerWorkflowEngine({
            spawner,
            maxWorkers: 2,
            agentConcurrencyPerProvider: 1,
        });
        try {
            const crashed = await engine.startRun({
                userId: 'u1',
                root,
                name: 'permit-crash',
                wait: true,
                timeoutSeconds: 5,
            });
            expect(crashed.run?.status).toBe('interrupted');

            const next = await engine.startRun({
                userId: 'u1',
                root,
                name: 'permit-after',
                wait: true,
                timeoutSeconds: 5,
            });
            expect(next.run?.status).toBe('succeeded');
        } finally {
            await engine.shutdown();
        }
    });

    it('cancels an active worker', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'cancel', 'document:\n  name: cancel\ndo:\n  - wait:\n      wait: 5s\n');

        const spawner = new FakeSpawner();
        spawner.defaultBehavior = (handle, message) => {
            // 不主动结束；等待 run.cancel 后由 fake handle 退出，引擎标记 cancelled
            if (message.type === 'run.start') {
                handle.emit({
                    type: 'run.patch',
                    runId: message.config.runId,
                    patch: { currentTask: message.steps[0]?.path },
                });
            }
        };
        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 1, cancelGraceMs: 200 });
        try {
            const result = await engine.startRun({ userId: 'u1', root, name: 'cancel' });
            expect(result.ok).toBe(true);
            expect(await engine.cancelRun({ userId: 'u1', root, runId: result.runId! })).toBe(true);
            const final = await waitForStatus(engine, {
                userId: 'u1',
                root,
                runId: result.runId!,
            }, 'cancelled');
            expect(final.status).toBe('cancelled');
        } finally {
            await engine.shutdown();
        }
    });

    it('marks a silent worker interrupted on heartbeat timeout', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'silent', 'document:\n  name: silent\ndo:\n  - wait:\n      wait: 5s\n');

        const spawner = new FakeSpawner();
        spawner.defaultBehavior = () => {
            // 不发心跳，等待主进程超时回收
        };
        const engine = new ProcessWorkerWorkflowEngine({
            spawner,
            maxWorkers: 1,
            heartbeatIntervalMs: 200,
            heartbeatTimeoutMs: 1100,
            cancelGraceMs: 200,
        });
        try {
            const result = await engine.startRun({
                userId: 'u1',
                root,
                name: 'silent',
                wait: true,
                timeoutSeconds: 5,
            });
            expect(result.run?.status).toBe('interrupted');
            expect(result.run?.error).toContain('心跳超时');
        } finally {
            await engine.shutdown();
        }
    });

    it.each(['succeeded', 'waiting_approval'] as const)('lets a pending %s result finish without a later cancellation overwriting it', async (resultStatus) => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'pending-result', 'document:\n  name: pending-result\ndo:\n  - first:\n      set:\n        value: 1\n');
        let releaseStepSave!: () => void;
        let stepSaveStarted = false;
        const stepSave = new Promise<void>((resolve) => { releaseStepSave = resolve; });
        const originalSave = WorkflowRunStore.prototype.save;
        vi.spyOn(WorkflowRunStore.prototype, 'save').mockImplementation(async function (this: WorkflowRunStore, snapshot) {
            if (snapshot.steps.some((step) => step.path === '/do/0/first' && step.status === 'succeeded')) {
                stepSaveStarted = true;
                await stepSave;
            }
            await originalSave.call(this, snapshot);
        });

        const spawner = new FakeSpawner();
        spawner.defaultBehavior = (handle, message) => {
            handle.emit({
                type: 'run.step',
                runId: message.config.runId,
                step: {
                    path: '/do/0/first', name: 'first', status: 'succeeded', attempts: 1,
                },
            });
            handle.emit({
                type: 'run.permit', runId: message.config.runId, requestId: 'before-result',
                kind: 'agent', provider: 'test', model: 'model',
            });
            handle.emit({
                type: 'run.result', runId: message.config.runId, status: resultStatus,
                approval: resultStatus === 'waiting_approval'
                    ? { stepPath: '/do/0/first', requestedAt: Date.now() }
                    : undefined,
                checkpoint: resultStatus === 'waiting_approval'
                    ? { nextStepIndex: 1, context: {}, completedPaths: [] }
                    : undefined,
            });
            handle.emit({
                type: 'run.permit', runId: message.config.runId, requestId: 'after-result',
                kind: 'agent', provider: 'test', model: 'model',
            });
        };
        const engine = new ProcessWorkerWorkflowEngine({ spawner, maxWorkers: 1 });
        const internal = engine as unknown as {
            active: Map<string, {
                resultPending: boolean;
                resultReceived: boolean;
                lastHeartbeatAt: number;
            }>;
            monitorWorkers: () => void;
        };
        try {
            const started = await engine.startRun({ userId: 'u1', root, name: 'pending-result' });
            await vi.waitFor(() => expect(stepSaveStarted).toBe(true));
            const active = internal.active.get(started.runId!)!;
            expect(active.resultPending).toBe(true);
            expect(active.resultReceived).toBe(false);
            await waitForGrant(spawner.handles[0], 'before-result');
            expect(spawner.handles[0].messages.some((message) => (
                message.type === 'run.permit.granted' && message.requestId === 'after-result'
            ))).toBe(false);

            active.lastHeartbeatAt = 0;
            internal.monitorWorkers();
            expect((await engine.getRun({ userId: 'u1', root, runId: started.runId! }))?.status).toBe('running');
            expect(internal.active.has(started.runId!)).toBe(true);

            let cancelSettled = false;
            const cancelRequest = engine.cancelRun({ userId: 'u1', root, runId: started.runId! })
                .then((cancelled) => {
                    cancelSettled = true;
                    return cancelled;
                });
            await Promise.resolve();
            expect(cancelSettled).toBe(false);

            releaseStepSave();
            const final = await waitForStatus(engine, {
                userId: 'u1', root, runId: started.runId!,
            }, resultStatus);
            expect(await cancelRequest).toBe(false);
            expect(final.status).toBe(resultStatus);
            expect(final.error).toBeUndefined();
            expect(spawner.handles[0].messages.some((message) => message.type === 'run.cancel')).toBe(false);
        } finally {
            releaseStepSave();
            await engine.shutdown();
        }
    });

    it('delegates call:tool to the same-session host executor', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'tool-rpc', 'document:\n  name: tool-rpc\ndo:\n  - read:\n      call: tool\n      with:\n        tool: read_file\n        args: {}\n');
        const spawner = new FakeSpawner();
        let observed: any;
        spawner.defaultBehavior = (handle, message) => {
            handle.emit({
                type: 'run.tool', requestId: 'tool-1', runId: message.config.runId,
                toolName: 'read_file', args: { path: 'a.txt' }, traceId: message.config.traceId,
                userId: message.config.userId, workspaceRoot: message.config.root,
                sessionId: message.config.sessionId, stepPath: '/do/0/read',
            });
        };
        const engine = new ProcessWorkerWorkflowEngine({
            spawner,
            executeTool: async (request) => {
                observed = request;
                return { content: 'agent-result' };
            },
            workerIdleTimeoutMs: 0,
        });
        try {
            const waiting = engine.startRun({
                userId: 'u1', root, sessionId: 'session-a', name: 'tool-rpc', wait: true, timeoutSeconds: 5,
            });
            const handle = await waitForHandle(spawner);
            await waitFor(() => handle.messages.some((message) => message.type === 'run.tool.result'));
            const start = handle.messages.find((message) => message.type === 'run.start') as WorkflowWorkerRunStartMessage;
            spawner.emitSuccess(handle, start, { content: 'agent-result' }, '/do/0/read');
            const final = await waiting;
            expect(final.status).toBe('succeeded');
            expect(observed).toMatchObject({
                sessionId: 'session-a', userId: 'u1', workspaceRoot: root,
                runId: start.config.runId, stepPath: '/do/0/read', toolName: 'read_file',
            });
        } finally {
            await engine.shutdown();
        }
    });

    it('rejects background call:tool before any shared executor is invoked', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'background-tool', 'document:\n  name: background-tool\ndo:\n  - read:\n      call: tool\n      with:\n        tool: read_file\n');
        const spawner = new FakeSpawner();
        const executeTool = vi.fn(async () => ({ forbidden: true }));
        spawner.defaultBehavior = (handle, message) => {
            handle.emit({
                type: 'run.tool', requestId: 'tool-background', runId: message.config.runId,
                toolName: 'read_file', args: {}, traceId: message.config.traceId,
                userId: message.config.userId, workspaceRoot: message.config.root,
                sessionId: message.config.sessionId, stepPath: '/do/0/read',
            });
        };
        const engine = new ProcessWorkerWorkflowEngine({ spawner, executeTool, workerIdleTimeoutMs: 0 });
        try {
            const waiting = engine.startRun({ userId: 'u1', root, name: 'background-tool', wait: true, timeoutSeconds: 5 });
            const handle = await waitForHandle(spawner);
            await waitFor(() => handle.messages.some((message) => message.type === 'run.tool.result'
                && !message.success && message.error?.includes('real Agent session')));
            expect(executeTool).not.toHaveBeenCalled();
            const start = handle.messages.find((message) => message.type === 'run.start') as WorkflowWorkerRunStartMessage;
            handle.emit({
                type: 'run.result', runId: start.config.runId, status: 'failed',
                error: 'background tool rejected',
            });
            const final = await waiting;
            expect(final.status).toBe('failed');
        } finally {
            await engine.shutdown();
        }
    });

    it('aborts the same-session tool delegate when the child cancels the RPC', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'tool-abort', 'document:\n  name: tool-abort\ndo:\n  - read:\n      call: tool\n      with:\n        tool: read_file\n');
        const spawner = new FakeSpawner();
        let toolSignal: AbortSignal | undefined;
        spawner.defaultBehavior = (handle, message) => {
            handle.emit({
                type: 'run.tool', requestId: 'tool-abort-1', runId: message.config.runId,
                toolName: 'read_file', args: {}, traceId: message.config.traceId,
                userId: message.config.userId, workspaceRoot: message.config.root,
                sessionId: message.config.sessionId, stepPath: '/do/0/read',
            });
        };
        const engine = new ProcessWorkerWorkflowEngine({
            spawner,
            executeTool: async (_request, signal) => {
                toolSignal = signal;
                return new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                });
            },
            workerIdleTimeoutMs: 0,
        });
        try {
            const waiting = engine.startRun({
                userId: 'u1', root, sessionId: 'session-a', name: 'tool-abort', wait: true, timeoutSeconds: 5,
            });
            const handle = await waitForHandle(spawner);
            await waitFor(() => Boolean(toolSignal));
            const start = handle.messages.find((message) => message.type === 'run.start') as WorkflowWorkerRunStartMessage;
            handle.emit({ type: 'run.tool.cancel', runId: start.config.runId, requestId: 'tool-abort-1', sessionId: 'session-b' });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(toolSignal?.aborted).toBe(false);
            handle.emit({ type: 'run.tool.cancel', runId: start.config.runId, requestId: 'tool-abort-1', sessionId: 'session-a' });
            await waitFor(() => Boolean(toolSignal?.aborted));
            handle.emit({ type: 'run.result', runId: start.config.runId, status: 'cancelled' });
            await waiting;
            expect(toolSignal?.aborted).toBe(true);
        } finally {
            await engine.shutdown();
        }
    });

    it('rejects when the queue is full', async () => {
        const root = await createRoot();
        roots.push(root);
        await writeWorkflow(root, 'queue', 'document:\n  name: queue\ndo:\n  - wait:\n      wait: 5s\n');

        const spawner = new FakeSpawner();
        spawner.defaultBehavior = () => {};
        const engine = new ProcessWorkerWorkflowEngine({
            spawner,
            maxWorkers: 1,
            maxQueueSize: 1,
        });
        try {
            const first = await engine.startRun({ userId: 'u1', root, name: 'queue' });
            const second = await engine.startRun({ userId: 'u1', root, name: 'queue' });
            const third = await engine.startRun({ userId: 'u1', root, name: 'queue' });
            expect(first.ok).toBe(true);
            expect(second.ok).toBe(true);
            expect(third.ok).toBe(false);
            expect(third.error).toBe('WORKFLOW_QUEUE_FULL');
        } finally {
            await engine.shutdown();
        }
    });
});
