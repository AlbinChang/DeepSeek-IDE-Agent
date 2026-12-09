import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { ChildProcessWorkflowSpawner } from '@/workflow/ChildProcessWorkflowSpawner.js';
import { ProcessWorkerWorkflowEngine } from '@/workflow/ProcessWorkerWorkflowEngine.js';

const entry = path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'workflowWorker.cjs');
const roots: string[] = [];

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 20,
    })));
});

describe.skipIf(!existsSync(entry))(
    'ChildProcessWorkflowSpawner real Node IPC integration (requires workflowWorker.cjs bundle)',
    () => {
        it('routes call:tool over real Node IPC to the parent delegate', async () => {
            const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-tool-rpc-'));
            roots.push(root);
            await fs.mkdir(path.join(root, '.workflow'), { recursive: true });
            await fs.writeFile(path.join(root, '.workflow', 'tool.workflow.yaml'), [
                'document:',
                '  name: tool',
                'do:',
                '  - read:',
                '      call: tool',
                '      with:',
                '        tool: read_file',
                '        args:',
                '          path: route-test.txt',
                '',
            ].join('\n'), 'utf8');

            const spawner = new ChildProcessWorkflowSpawner({ entry, env: process.env });
            const engine = new ProcessWorkerWorkflowEngine({
                spawner,
                workerIdleTimeoutMs: 0,
                workerReadyTimeoutMs: 10_000,
                executeTool: async (request, signal) => ({
                    routedByParentPid: process.pid,
                    sessionId: request.sessionId,
                    runId: request.runId,
                    stepPath: request.stepPath,
                    args: request.args,
                    aborted: signal.aborted,
                }),
            });
            try {
                const result = await engine.startRun({
                    userId: 'u', root, sessionId: 'session-tool', name: 'tool', wait: true, timeoutSeconds: 10,
                });
                expect(result.run?.status).toBe('succeeded');
                expect(result.run?.steps[0]?.output).toMatchObject({
                    routedByParentPid: process.pid,
                    sessionId: 'session-tool',
                    stepPath: '/do/0/read',
                    args: { path: 'route-test.txt' },
                    aborted: false,
                });
                expect(result.run?.steps[0]?.output).not.toHaveProperty('content');
            } finally {
                await engine.shutdown();
            }
        }, 30_000);

        it('reuses a PID per session and disposes one session without affecting another', async () => {
            const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-node-spawner-'));
            roots.push(root);
            await fs.mkdir(path.join(root, '.workflow'), { recursive: true });
            await fs.writeFile(path.join(root, '.workflow', 'simple.workflow.yaml'), [
                'document:',
                '  name: simple',
                'do:',
                '  - value:',
                '      set:',
                '        value: 1',
                '',
            ].join('\n'), 'utf8');

            const spawner = new ChildProcessWorkflowSpawner({ entry, env: process.env });
            const engine = new ProcessWorkerWorkflowEngine({
                spawner,
                maxWorkers: 2,
                workerIdleTimeoutMs: 30_000,
                workerReadyTimeoutMs: 10_000,
            });
            try {
                const first = await engine.startRun({
                    userId: 'u', root, sessionId: 'session-a', name: 'simple', wait: true, timeoutSeconds: 10,
                });
                const second = await engine.startRun({
                    userId: 'u', root, sessionId: 'session-a', name: 'simple', wait: true, timeoutSeconds: 10,
                });
                expect(first.run?.status).toBe('succeeded');
                expect(second.run?.status).toBe('succeeded');
                const pidA = second.run?.worker?.pid;
                expect(pidA).toBeTypeOf('number');
                expect(second.run?.worker?.pid).toBe(first.run?.worker?.pid);

                const third = await engine.startRun({
                    userId: 'u', root, sessionId: 'session-b', name: 'simple', wait: true, timeoutSeconds: 10,
                });
                expect(third.run?.status).toBe('succeeded');
                const pidB = third.run?.worker?.pid;
                expect(pidB).toBeTypeOf('number');
                expect(pidB).not.toBe(pidA);

                await engine.disposeSession('session-a');
                expect(engine.getStats().workers.some((worker) => worker.pid === pidA)).toBe(false);
                expect(engine.getStats().workers.some((worker) => worker.pid === pidB)).toBe(true);

                const fourth = await engine.startRun({
                    userId: 'u', root, sessionId: 'session-b', name: 'simple', wait: true, timeoutSeconds: 10,
                });
                expect(fourth.run?.status).toBe('succeeded');
                expect(fourth.run?.worker?.pid).toBe(pidB);
            } finally {
                await engine.shutdown();
            }
        }, 30_000);
    },
);
