import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { previewOutputValue, WorkflowRunSession } from '@/workflow/WorkflowRunSession.js';
import { WorkflowRunStore } from '@/workflow/WorkflowRunStore.js';
import type { WorkflowRunInfo } from '@/workflow/types.js';

describe('WorkflowRunSession', () => {
    let root: string;
    let store: WorkflowRunStore;
    let run: WorkflowRunInfo;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'workflow-session-'));
        store = new WorkflowRunStore(root);
        run = {
            schemaVersion: 1,
            runId: store.newRunId(),
            workflow: { name: 'test', path: '.workflow/test.workflow.yaml' },
            workflowName: 'test',
            userId: 'user',
            root,
            status: 'running',
            inputs: {},
            createdAt: Date.now(),
            steps: [],
        };
        await store.create(run);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    it('persists and publishes concurrent events in sequence order', async () => {
        const append = store.appendEvent.bind(store);
        vi.spyOn(store, 'appendEvent').mockImplementation(async (runId, event) => {
            if (event.seq % 2 === 1) await new Promise((resolve) => setTimeout(resolve, 5));
            await append(runId, event);
        });
        const published: number[] = [];
        const session = new WorkflowRunSession(store, run, (event) => published.push(event.seq), 4096);
        await Promise.all(Array.from({ length: 10 }, (_, index) => session.emit('step.log', { index })));
        const events = await store.readEvents(run.runId);
        expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        expect(events.map((event) => event.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(published).toEqual(events.map((event) => event.seq));
        await session.close();
    });

    it('commits a patch, step and event as one persisted generation', async () => {
        const save = vi.spyOn(store, 'save');
        const published: number[] = [];
        const session = new WorkflowRunSession(store, run, (event) => published.push(event.seq), 4096);
        const step = {
            path: '/do/0/prepare',
            name: 'prepare',
            status: 'running' as const,
            attempts: 1,
            startedAt: 1,
        };
        await session.commit({
            patch: { currentTask: '/do/0/prepare' },
            steps: [step],
            events: [
                { type: 'step.started', data: { path: step.path } },
                { type: 'step.log', data: { path: step.path, message: 'started' } },
            ],
        });
        expect(save).toHaveBeenCalledTimes(1);
        const persisted = await store.read(run.runId);
        expect(persisted?.currentTask).toBe('/do/0/prepare');
        expect(persisted?.steps).toHaveLength(1);
        expect(persisted?.lastSeq).toBe(2);
        const events = await store.readEvents(run.runId);
        expect(events.map((event) => event.type)).toEqual(['step.started', 'step.log']);
        expect(events.map((event) => event.seq)).toEqual([1, 2]);
        expect(published).toEqual([1, 2]);
        await session.close();
    });

    it('surfaces a persistence failure and allows a later write to retry', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const save = store.save.bind(store);
        vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full')).mockImplementation(save);
        const session = new WorkflowRunSession(store, run, () => {}, 4096);
        await expect(session.patch({ status: 'failed' })).rejects.toThrow('disk full');
        await expect(session.patch({ status: 'interrupted' })).resolves.toBeUndefined();
        expect((await store.read(run.runId))?.status).toBe('interrupted');
    });

    it('coalesces pending snapshots under a slow save and settles every waiter after its generation is saved', async () => {
        let releaseFirst!: () => void;
        const firstSave = new Promise<void>((resolve) => { releaseFirst = resolve; });
        const saved: WorkflowRunInfo[] = [];
        const save = vi.spyOn(store, 'save').mockImplementation(async (snapshot) => {
            saved.push(snapshot);
            if (saved.length === 1) await firstSave;
        });
        const session = new WorkflowRunSession(store, run, () => {}, 4096);

        const first = session.patch({ currentTask: 'first' });
        await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
        let mergedSettled = false;
        const merged = Promise.all([
            session.patch({ currentTask: 'second' }),
            session.patch({ currentTask: 'third' }),
        ]).then(() => { mergedSettled = true; });

        await Promise.resolve();
        expect(save).toHaveBeenCalledTimes(1);
        expect(mergedSettled).toBe(false);
        releaseFirst();
        await first;
        expect(mergedSettled).toBe(false);
        await merged;

        expect(save).toHaveBeenCalledTimes(2);
        expect(saved.map((snapshot) => snapshot.currentTask)).toEqual(['first', 'third']);
        expect(mergedSettled).toBe(true);
        await session.close();
    });

    it('rejects only the failed generation while a pending generation retries with the latest state', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        let failFirst!: (error: Error) => void;
        const firstSave = new Promise<void>((_resolve, reject) => { failFirst = reject; });
        const saved: WorkflowRunInfo[] = [];
        const originalSave = store.save.bind(store);
        const save = vi.spyOn(store, 'save').mockImplementation(async (snapshot) => {
            saved.push(snapshot);
            if (saved.length === 1) await firstSave;
            else await originalSave(snapshot);
        });
        const session = new WorkflowRunSession(store, run, () => {}, 4096);

        const first = session.patch({ currentTask: 'first' });
        await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
        const retry = session.patch({ currentTask: 'retry' });
        failFirst(new Error('disk full'));

        await expect(first).rejects.toThrow('disk full');
        await expect(retry).resolves.toBeUndefined();
        expect(save).toHaveBeenCalledTimes(2);
        expect(saved[1].currentTask).toBe('retry');
        expect((await store.read(run.runId))?.currentTask).toBe('retry');
        await session.close();
    });

    it('enforces the total preview character limit for objects, arrays and strings', () => {
        const objectPreview = previewOutputValue({ nested: { text: 'x'.repeat(200) } }, 40);
        const arrayPreview = previewOutputValue([{ text: 'x'.repeat(200) }], 40);
        const stringPreview = previewOutputValue('x'.repeat(200), 40);

        for (const preview of [objectPreview, arrayPreview, stringPreview]) {
            expect(preview).toHaveLength(40);
            expect(preview.endsWith('…')).toBe(true);
        }
        expect(previewOutputValue({ ok: true }, 40)).toBe('{"ok":true}');
    });

    it('does not consume an event sequence number when appending fails', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const append = store.appendEvent.bind(store);
        vi.spyOn(store, 'appendEvent').mockRejectedValueOnce(new Error('disk full')).mockImplementation(append);
        const session = new WorkflowRunSession(store, run, () => {}, 4096);
        await expect(session.emit('first')).rejects.toThrow('disk full');
        await session.emit('second');
        expect((await store.readEvents(run.runId)).map((event) => event.seq)).toEqual([1]);
        expect((await store.read(run.runId))?.lastSeq).toBe(1);
    });

    it('upserts by path index without scanning existing steps', async () => {
        run.steps = Array.from({ length: 1000 }, (_, index) => ({
            path: `/do/${index}/work`,
            name: `work${index}`,
            status: 'succeeded',
            attempts: 1,
            startedAt: 1,
            finishedAt: 2,
        }));
        const session = new WorkflowRunSession(store, run, () => {}, 4096);
        const findIndex = vi.spyOn(run.steps, 'findIndex');
        vi.spyOn(store, 'save').mockResolvedValue();

        await session.upsertStep({ ...run.steps[500], output: 'updated' });
        await session.upsertStep({
            path: '/do/1000/work', name: 'work1000', status: 'succeeded',
            attempts: 1, startedAt: 1, finishedAt: 2,
        });

        expect(findIndex).not.toHaveBeenCalled();
        expect(run.steps).toHaveLength(1001);
        expect(run.steps[500].output).toBe('updated');
        expect(run.steps[1000].path).toBe('/do/1000/work');
    });

    it('resynchronizes the path index after removal and snapshot replay', async () => {
        run.steps = ['a', 'b', 'c'].map((name, index) => ({
            path: `/do/${index}/${name}`, name, status: 'succeeded' as const,
            attempts: 1, startedAt: 1, finishedAt: 2,
        }));
        const session = new WorkflowRunSession(store, run, () => {}, 4096);
        vi.spyOn(store, 'save').mockResolvedValue();

        run.steps.splice(1, 1);
        await session.upsertStep({ ...run.steps[1], output: 'after-remove' });
        expect(run.steps.map((step) => step.path)).toEqual(['/do/0/a', '/do/2/c']);
        expect(run.steps[1].output).toBe('after-remove');

        run.steps = [{
            path: '/replayed/0/a', name: 'a', status: 'succeeded',
            attempts: 1, startedAt: 3, finishedAt: 4,
        }];
        await session.upsertStep({ ...run.steps[0], output: 'after-replay' });
        expect(run.steps).toHaveLength(1);
        expect(run.steps[0].output).toBe('after-replay');
    });
});
