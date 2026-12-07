import { describe, expect, it, vi } from 'vitest';

import { RemoteWorkflowRunSession } from '@/workflow/RemoteWorkflowRunSession.js';
import type { WorkflowStepInfo } from '@/workflow/types.js';
import type { WorkerToMainMessage } from '@/workflow/workerProtocol.js';

function step(path: string, name: string): WorkflowStepInfo {
    return {
        path,
        name,
        status: 'succeeded',
        attempts: 1,
        startedAt: 1,
        finishedAt: 2,
    };
}

describe('RemoteWorkflowRunSession', () => {
    it('upserts by path index and resynchronizes after removal without changing messages', async () => {
        const steps = ['/do/0/a', '/do/1/b', '/do/2/c'].map((path, index) => step(path, String(index)));
        const sent: WorkerToMainMessage[] = [];
        const session = new RemoteWorkflowRunSession({
            config: {
                runId: 'remote-run', traceId: 'trace', userId: 'user', root: 'C:/workspace',
                workflowName: 'demo', heartbeatIntervalMs: 1000,
            },
            steps,
            maxOutputChars: 4096,
            send: (message) => sent.push(message),
        });
        const findIndex = vi.spyOn(steps, 'findIndex');

        await session.upsertStep({ ...steps[1], output: 'updated' });
        await session.upsertStep(step('/do/3/d', '3'));
        steps.splice(0, 1);
        await session.upsertStep({ ...steps[1], output: 'after-remove' });

        expect(findIndex).not.toHaveBeenCalled();
        expect(steps.map((entry) => entry.path)).toEqual(['/do/1/b', '/do/2/c', '/do/3/d']);
        expect(steps[0].output).toBe('updated');
        expect(steps[1].output).toBe('after-remove');

        session.snapshot.steps = [step('/replayed/0/a', 'a')];
        await session.upsertStep({ ...session.snapshot.steps[0], output: 'after-replay' });
        expect(session.snapshot.steps).toHaveLength(1);
        expect(session.snapshot.steps[0].output).toBe('after-replay');
        expect(sent.filter((message) => message.type === 'run.step')).toHaveLength(4);
    });
});
