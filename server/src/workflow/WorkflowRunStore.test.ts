import { mkdtemp, rm } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkflowRunStore, sanitizeForStore } from '@/workflow/WorkflowRunStore.js';
import type { WorkflowEvent, WorkflowRunInfo } from '@/workflow/types.js';

const createRun = (runId: string, overrides: Partial<WorkflowRunInfo> = {}): WorkflowRunInfo => ({
    schemaVersion: 1,
    runId,
    workflow: { name: 'demo', path: '.workflow/demo.workflow.yaml' },
    workflowName: 'demo',
    workflowPath: '.workflow/demo.workflow.yaml',
    userId: 'user-1',
    root: '/workspace',
    status: 'queued',
    inputs: {},
    createdAt: 1000,
    steps: [],
    lastSeq: 0,
    ...overrides,
});

describe('WorkflowRunStore', () => {
    let root: string;
    let store: WorkflowRunStore;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'workflow-store-'));
        store = new WorkflowRunStore(root);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(root, { recursive: true, force: true });
    });

    it('creates, reads and updates a run atomically', async () => {
        const runId = store.newRunId();
        await store.create(createRun(runId));

        const created = await store.read(runId);
        expect(created?.status).toBe('queued');

        created!.status = 'running';
        created!.startedAt = 2000;
        await store.save(created!);

        const updated = await store.read(runId);
        expect(updated?.status).toBe('running');
        expect(updated?.startedAt).toBe(2000);
    });

    it('preserves the previous snapshot when atomic replacement fails', async () => {
        const runId = store.newRunId();
        const original = createRun(runId);
        await store.create(original);
        vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('access denied'), { code: 'EACCES' }));
        await expect(store.save({ ...original, status: 'running' })).rejects.toThrow('access denied');
        expect((await store.read(runId))?.status).toBe('queued');
        const files = await fs.readdir(store.getRunDirectory(runId));
        expect(files.some((name) => name.startsWith('run.json.tmp-'))).toBe(false);
    });

    it('appends and reads events, keeping the latest limit', async () => {
        const runId = store.newRunId();
        await store.create(createRun(runId));
        const events: WorkflowEvent[] = [
            { runId, seq: 1, type: 'run.started', timestamp: 1 },
            { runId, seq: 2, type: 'step.started', timestamp: 2 },
            { runId, seq: 3, type: 'run.completed', timestamp: 3 },
        ];
        for (const event of events) {
            await store.appendEvent(runId, event);
        }

        expect(await store.readEvents(runId)).toEqual(events);
        expect((await store.readEvents(runId, 2)).map((event) => event.seq)).toEqual([2, 3]);
    });

    it('reads only the tail of a large event log', async () => {
        const runId = store.newRunId();
        await store.create(createRun(runId));
        const total = 5000;
        const raw = Array.from({ length: total }, (_, index) =>
            JSON.stringify({ runId, seq: index + 1, type: 'step.log', timestamp: index + 1 })
        ).join('\n') + '\n';
        await fs.writeFile(path.join(store.getRunDirectory(runId), 'events.jsonl'), raw, 'utf8');
        const fullRead = vi.spyOn(fs, 'readFile');

        const events = await store.readEvents(runId, 3);

        expect(events.map((event) => event.seq)).toEqual([total - 2, total - 1, total]);
        expect(fullRead).not.toHaveBeenCalled();
        fullRead.mockRestore();
    });

    it('lists and filters runs by user and root', async () => {
        const first = store.newRunId();
        const second = store.newRunId();
        await store.create(createRun(first, { createdAt: 1000 }));
        await store.create(createRun(second, { createdAt: 2000, userId: 'user-2' }));

        expect((await store.list()).map((run) => run.runId)).toEqual([second, first]);
        expect((await store.list({ userId: 'user-1' })).map((run) => run.runId)).toEqual([first]);
        expect(await store.list({ root: '/other' })).toEqual([]);
    });

    it('rejects invalid runIds', async () => {
        await expect(store.read('../../etc')).rejects.toThrow('Invalid workflow runId');
        await expect(store.appendEvent('bad', { runId: 'bad', seq: 1, type: 'x', timestamp: 1 }))
            .rejects.toThrow('Invalid workflow runId');
    });

    it('keeps a run that becomes active between listing and deletion', async () => {
        const runId = store.newRunId();
        await store.create(createRun(runId, { status: 'succeeded', createdAt: 1 }));
        const stored = await store.read(runId);
        const readSpy = vi.spyOn(store, 'read').mockResolvedValue(stored ? { ...stored, status: 'running' } : null);

        const removed = await store.prune(0);

        readSpy.mockRestore();
        expect(removed).toBe(0);
        expect(await store.read(runId)).not.toBeNull();
    });

    it('prunes only terminal runs beyond the retention limit', async () => {
        const terminalIds: string[] = [];
        for (let index = 0; index < 3; index++) {
            const runId = store.newRunId();
            terminalIds.push(runId);
            await store.create(createRun(runId, {
                createdAt: 1000 + index,
                status: 'succeeded',
            }));
        }
        const activeId = store.newRunId();
        await store.create(createRun(activeId, { status: 'running', createdAt: 500 }));

        const removed = await store.prune(3);

        expect(removed).toBe(1);
        expect(await store.read(activeId)).not.toBeNull();
        expect(await store.read(terminalIds[0])).toBeNull();
        expect(await store.read(terminalIds[1])).not.toBeNull();
        expect(await store.read(terminalIds[2])).not.toBeNull();
    });

    it('prunes interrupted runs beyond the retention limit but never active ones', async () => {
        const interruptedId = store.newRunId();
        await store.create(createRun(interruptedId, { status: 'interrupted', createdAt: 100 }));
        const waitingId = store.newRunId();
        await store.create(createRun(waitingId, { status: 'waiting_approval', createdAt: 200 }));
        const newestId = store.newRunId();
        await store.create(createRun(newestId, { status: 'failed', createdAt: 300 }));

        const removed = await store.prune(2);

        expect(removed).toBe(1);
        expect(await store.read(interruptedId)).toBeNull();
expect(await store.read(waitingId)).not.toBeNull();
        expect(await store.read(newestId)).not.toBeNull();
    });

    it('keeps exactly the newest 100 runs within the default retention budget', async () => {
        const terminalIds: string[] = [];
        for (let index = 0; index < 101; index += 1) {
            const runId = store.newRunId();
            terminalIds.push(runId);
            await store.create(createRun(runId, { status: 'succeeded', createdAt: 1_000 + index }));
        }
        // 活跃记录必须完整保留，并占用 100 个名额中的一个。
        const activeId = store.newRunId();
        await store.create(createRun(activeId, { status: 'running', createdAt: 10 }));

        const removed = await store.prune(100);

        expect(removed).toBe(2);
        expect(await store.read(activeId)).not.toBeNull();
        expect(await store.read(terminalIds[0])).toBeNull();
        expect(await store.read(terminalIds[1])).toBeNull();
        expect(await store.read(terminalIds[2])).not.toBeNull();
        expect(await store.read(terminalIds[100])).not.toBeNull();
        expect((await store.list()).length).toBe(100);
    });

    it('does not delete anything when the stored runs are within the budget', async () => {
        const runIds: string[] = [];
        for (let index = 0; index < 5; index += 1) {
            const runId = store.newRunId();
            runIds.push(runId);
            await store.create(createRun(runId, { status: 'failed', createdAt: 100 + index }));
        }

        expect(await store.prune(100)).toBe(0);
        expect((await store.list()).length).toBe(5);
        expect(await store.read(runIds[0])).not.toBeNull();
    });

    it('masks secrets and truncates large strings', () => {
        expect(sanitizeForStore({ apiKey: 'sk-abc', text: 'sk-1234567890abcdef' }, 100)).toEqual({
            apiKey: '******',
            text: 'sk-***',
        });
        expect(sanitizeForStore({ accessToken: 'x', usage: { inputTokens: 12, outputTokens: 3 } }, 100)).toEqual({
            accessToken: '******',
            usage: { inputTokens: 12, outputTokens: 3 },
        });
        expect(sanitizeForStore({ headers: { 'set-cookie': 'session=secret' } }, 100)).toEqual({
            headers: { 'set-cookie': '******' },
        });
        const truncated = sanitizeForStore('x'.repeat(20), 5) as string;
        expect(truncated.startsWith('xxxxx')).toBe(true);
        expect(truncated).toContain('truncated 15 chars');

        const polluted = sanitizeForStore(JSON.parse('{"__proto__":{"polluted":true},"safe":1}'), 100) as any;
        expect(polluted.safe).toBe(1);
        expect(({} as any).polluted).toBeUndefined();
    });
});
