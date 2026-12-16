import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
    ToolExecutionScheduler,
    extractToolParallelFlag,
    isToolParallelEligible,
    resolveToolResourceKeys,
    stripToolParallelFlag,
    withToolParallelParameter,
} from './ToolExecutionScheduler.js';

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: any) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('parallel tool flag extraction', () => {
    it('defaults to false and keeps args untouched when the flag is absent', () => {
        const args = { path: 'a.txt' };
        const result = extractToolParallelFlag(args);
        expect(result).toMatchObject({ parallel: false, hasParallel: false });
        expect(result.args).toBe(args);
        expect(stripToolParallelFlag(args)).toBe(args);
    });
    it('recognizes true / "true" and strips the control flag without mutating input', () => {
        const args = { path: 'a.txt', parallel: true };
        const result = extractToolParallelFlag(args);
        expect(result).toMatchObject({ parallel: true, hasParallel: true });
        expect(result.args).toEqual({ path: 'a.txt' });
        expect(args).toHaveProperty('parallel', true);
        expect(extractToolParallelFlag({ path: 'a.txt', parallel: ' TRUE ' })).toMatchObject({
            parallel: true, hasParallel: true, args: { path: 'a.txt' } });
    });
    it('treats false / "false" / missing as serial and tolerates non-object args', () => {
        for (const parallel of [false, 'false', 0, null, undefined]) {
            const result = extractToolParallelFlag({ path: 'a.txt', parallel });
            expect(result.parallel).toBe(false);
            expect(result.args).toEqual({ path: 'a.txt' });
        }
        expect(extractToolParallelFlag(null)).toEqual({ args: null, parallel: false, hasParallel: false });
        expect(extractToolParallelFlag(['a'])).toEqual({ args: ['a'], parallel: false, hasParallel: false });
    });
});

describe('parallel parameter schema decoration', () => {
    it('adds an optional boolean parallel property without mutating the original schema', () => {
        const original = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'],
            additionalProperties: false };
        const decorated = withToolParallelParameter(original);
        expect(decorated).not.toBe(original);
        expect(original.properties).not.toHaveProperty('parallel');
        expect(decorated.required).toEqual(['path']);
        expect(decorated.additionalProperties).toBe(false);
        expect(decorated.properties.parallel).toMatchObject({ type: 'boolean', default: false });
        expect(decorated.properties.parallel.description).toContain('默认 false');
        expect(withToolParallelParameter(original)).toBe(decorated);
    });
    it('keeps schemas that already declare parallel and tolerates missing properties', () => {
        const existing = { type: 'object', properties: { parallel: { type: 'boolean' } } };
        expect(withToolParallelParameter(existing)).toBe(existing);
        const noProperties = withToolParallelParameter({ type: 'object' });
        expect(noProperties.properties.parallel.type).toBe('boolean');
        expect(withToolParallelParameter(null)).toBeNull();
    });
});

describe('parallel eligibility and resource locks', () => {
    it('forces stateful/shared-session tools to stay serial', () => {
        for (const name of ['activate_tool_group', 'view_image', 'run_powershell_command', 'run_cmd_command',
            'run_workflow', 'resume_workflow', 'cancel_workflow', 'append_todo', 'update_todo', 'list_todos']) {
            expect(isToolParallelEligible(name), name).toBe(false);
        }
        for (const name of ['read_file', 'search_in_files', 'calculate', 'office_read', 'kg_query']) {
            expect(isToolParallelEligible(name), name).toBe(true);
        }
    });
    it('uses path-level locks for file tools and shared group locks for external session workers', () => {
        const root = path.resolve('workspace-parallel-test-root');
        const absoluteFile = path.join(root, 'a.txt');
        const relative = resolveToolResourceKeys('write_file', { path: 'a.txt' }, root);
        const absolute = resolveToolResourceKeys('read_file', { path: absoluteFile }, root);
        expect(relative).toEqual(absolute);
        expect(relative).toHaveLength(1);
        expect(resolveToolResourceKeys('read_file', { path: './a.txt' }, root)).toEqual(relative);
        expect(resolveToolResourceKeys('read_file', { path: 'b.txt' }, root)).not.toEqual(relative);
        expect(resolveToolResourceKeys('file_write', { path: 'a.txt' }, root)).toEqual(relative);
        expect(resolveToolResourceKeys('office_read', { file: 'doc.docx' }, root)).toEqual(['office']);
        expect(resolveToolResourceKeys('document_to_markdown', { file: 'a.docx' }, root)).toEqual(['document']);
        expect(resolveToolResourceKeys('playwright__browser_click', {}, root)).toEqual(['browser:playwright']);
        expect(resolveToolResourceKeys('browser_click', {}, root)).toEqual(['browser']);
        expect(resolveToolResourceKeys('desktop__click', {}, root)).toEqual(['desktop']);
        expect(resolveToolResourceKeys('github__search', {}, root)).toEqual(['mcp:github']);
        expect(resolveToolResourceKeys('kg_query', {}, root)).toEqual(['kg']);
        expect(resolveToolResourceKeys('render_3d_preview', {}, root)).toEqual(['scene3d']);
        expect(resolveToolResourceKeys('validate_workflow', {}, root)).toEqual(['workflow']);
    });
});

describe('ToolExecutionScheduler', () => {
    it('bounds concurrency, preserves result order, and captures thrown errors', async () => {
        const scheduler = new ToolExecutionScheduler({ maxConcurrency: 2 });
        expect(scheduler.concurrency).toBe(2);
        const gates = [deferred<number>(), deferred<number>(), deferred<number>(), deferred<number>()];
        const started: number[] = [];
        const runAll = scheduler.runAll([0, 1, 2, 3].map((index) => ({ id: String(index),
            run: async () => { started.push(index);
                if (index === 3)
                    throw new Error('task-3-failed');
                return gates[index].promise;
            }, })));
        await flush();
        expect(started).toEqual([0, 1]);
        gates[1].resolve(10);
        await flush();
        expect(started).toEqual([0, 1, 2]);
        gates[0].resolve(20);
        gates[2].resolve(30);
        await flush();
        expect(started).toEqual([0, 1, 2, 3]);
        gates[3].resolve(40);
        const outcomes = await runAll;
        expect(outcomes).toEqual([{ status: 'fulfilled', value: 20 }, { status: 'fulfilled', value: 10 },
            { status: 'fulfilled', value: 30 }, { status: 'rejected', reason: expect.any(Error) },]);
    });
    it('serializes tasks sharing a resource key while letting unrelated tasks bypass', async () => {
        const scheduler = new ToolExecutionScheduler({ maxConcurrency: 3 });
        const firstGate = deferred<string>();
        const started: string[] = [];
        const runAll = scheduler.runAll([
            { id: 'a', resourceKeys: ['fs:x'], run: async () => { started.push('a'); return firstGate.promise; } },
            { id: 'b', resourceKeys: ['fs:x'], run: async () => { started.push('b'); return 'b'; } },
            { id: 'c', resourceKeys: [], run: async () => { started.push('c'); return 'c'; } },
        ]);
        await flush();
        expect(started).toEqual(['a', 'c']);
        firstGate.resolve('a');
        await expect(runAll).resolves.toEqual([{ status: 'fulfilled', value: 'a' },
            { status: 'fulfilled', value: 'b' }, { status: 'fulfilled', value: 'c' }]);
        expect(started).toEqual(['a', 'c', 'b']);
    });
    it('aborts queued work with AbortError while in-flight work settles', async () => {
        const scheduler = new ToolExecutionScheduler({ maxConcurrency: 1 });
        const controller = new AbortController();
        const gate = deferred<string>();
        const second = vi.fn(async () => 'second');
        const runAll = scheduler.runAll([
            { id: 'first', run: async () => gate.promise },
            { id: 'second', run: second },
        ], controller.signal);
        await flush();
        controller.abort();
        gate.resolve('first');
        const outcomes = await runAll;
        expect(outcomes[0]).toEqual({ status: 'fulfilled', value: 'first' });
        expect(outcomes[1]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ name: 'AbortError' }) });
        expect(second).not.toHaveBeenCalled();
    });
    it('rejects all tasks immediately when invoked with an already-aborted signal', async () => {
        const controller = new AbortController();
        controller.abort();
        const run = vi.fn(async () => 'never');
        const outcomes = await new ToolExecutionScheduler().runAll([{ run }, { run }], controller.signal);
        expect(outcomes).toHaveLength(2);
        expect(outcomes.every((outcome) => outcome.status === 'rejected' && outcome.reason?.name === 'AbortError')).toBe(true);
        expect(run).not.toHaveBeenCalled();
    });
});
