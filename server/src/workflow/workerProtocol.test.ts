import { describe, expect, it } from 'vitest';

import {
    isMainToWorkerMessage,
    isWorkerToMainMessage,
    WORKFLOW_WORKER_PROTOCOL_VERSION,
} from '@/workflow/workerProtocol.js';

describe('workflow worker protocol', () => {
    it('accepts valid init/run messages and rejects wrong protocol versions', () => {
        expect(isMainToWorkerMessage({
            type: 'worker.init',
            protocolVersion: WORKFLOW_WORKER_PROTOCOL_VERSION,
            workerId: 'w1',
            sessionId: 'session-a',
        })).toBe(true);
        expect(isMainToWorkerMessage({
            type: 'worker.init',
            protocolVersion: 99,
            workerId: 'w1',
            sessionId: 'session-a',
        })).toBe(false);
        expect(isMainToWorkerMessage({
            type: 'run.start',
            config: {
                runId: 'wf-1',
                root: 'D:/ws',
                sessionId: 'session-a',
                workflowName: 'demo',
                traceId: 't',
                userId: 'u',
                heartbeatIntervalMs: 1000,
            },
            definition: { summary: { name: 'demo', path: '.workflow/demo.workflow.yaml', inputs: [], stepCount: 1 }, steps: [] },
            inputs: {},
            steps: [],
        })).toBe(true);
        expect(isMainToWorkerMessage({ type: 'run.cancel' })).toBe(false);
        expect(isMainToWorkerMessage({ type: 'run.cancel', runId: 'wf-1', sessionId: 'session-a' })).toBe(true);
        expect(isMainToWorkerMessage({ type: 'run.cancel', runId: 'wf-1' })).toBe(false);
        expect(isWorkerToMainMessage({
            type: 'run.tool.cancel', runId: 'wf-1', requestId: 'tool-1', sessionId: 'session-a',
        })).toBe(true);
        expect(isWorkerToMainMessage({
            type: 'run.tool.cancel', runId: 'wf-1', requestId: 'tool-1',
        })).toBe(false);
        expect(isMainToWorkerMessage({
            type: 'worker.init',
            protocolVersion: WORKFLOW_WORKER_PROTOCOL_VERSION,
            workerId: 'w1',
        })).toBe(false);
    });

    it('guards worker result/step messages', () => {
        expect(isWorkerToMainMessage({
            type: 'run.result',
            runId: 'wf-1',
            status: 'succeeded',
        })).toBe(true);
        expect(isWorkerToMainMessage({
            type: 'run.result',
            runId: 'wf-1',
            status: 'unknown',
        })).toBe(false);
        expect(isWorkerToMainMessage({
            type: 'run.step',
            runId: 'wf-1',
            step: { path: '/do/0/a', name: 'a', status: 'succeeded', attempts: 1 },
        })).toBe(true);
        expect(isWorkerToMainMessage({
            type: 'run.step',
            runId: 'wf-1',
            step: { name: 'a' },
        })).toBe(false);
    });

    it('validates request rate grant, request and cancellation messages', () => {
        expect(isMainToWorkerMessage({ type: 'run.rate.granted', requestId: 'rate-1' })).toBe(true);
        expect(isMainToWorkerMessage({ type: 'run.rate.granted' })).toBe(false);
        expect(isWorkerToMainMessage({
            type: 'run.rate', runId: 'wf-1', requestId: 'rate-1', provider: 'p', model: 'm',
        })).toBe(true);
        expect(isWorkerToMainMessage({
            type: 'run.rate', runId: 'wf-1', requestId: 'rate-1', provider: 'p',
        })).toBe(false);
        expect(isWorkerToMainMessage({ type: 'run.rate.cancel', runId: 'wf-1', requestId: 'rate-1' })).toBe(true);
    });
});
