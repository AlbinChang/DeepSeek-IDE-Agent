import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    WorkflowApprovalPause,
    WorkflowCancelledError,
    WorkflowError,
    WorkflowTimeoutError,
} from '@/workflow/errors.js';
import { WorkflowRunner } from '@/workflow/WorkflowRunner.js';
import { WorkflowRunSession } from '@/workflow/WorkflowRunSession.js';
import { WorkflowRunStore } from '@/workflow/WorkflowRunStore.js';
import type {
    WorkflowStepExecutionResult,
    WorkflowStepExecutor,
    WorkflowStepExecutionContext,
} from '@/workflow/WorkflowStepExecutor.js';
import type {
    WorkflowDefinition,
    WorkflowEvent,
    WorkflowRunInfo,
} from '@/workflow/types.js';

class FakeExecutor implements WorkflowStepExecutor {
    public calls: Array<{ kind: string; definition: Record<string, any>; ctx: WorkflowStepExecutionContext }> = [];
    public handler: ((kind: string, definition: Record<string, any>, ctx: WorkflowStepExecutionContext) => Promise<any>) | null = null;

    public async execute(
        kind: string,
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult> {
        this.calls.push({ kind, definition, ctx });
        if (this.handler) return this.handler(kind, definition, ctx);
        if (kind === 'approval') {
            return {
                approval: {
                    stepPath: ctx.stepPath,
                    message: definition.with?.message,
                    requestedAt: Date.now(),
                },
            };
        }
        return { output: `${kind}-output` };
    }
}

const createDefinition = (steps: Record<string, any>[]): WorkflowDefinition => ({
    summary: {
        name: 'demo',
        path: '.workflow/demo.workflow.yaml',
        title: 'Demo',
        inputs: [],
        stepCount: steps.length,
    },
    document: { do: steps },
    steps,
    yaml: '',
    validation: { ok: true, issues: [], validator: 'builtin' },
});

describe('WorkflowRunner', () => {
    let root: string;
    let store: WorkflowRunStore;
    let session: WorkflowRunSession;
    let snapshot: WorkflowRunInfo;
    let events: WorkflowEvent[];

    const createRunner = (
        steps: Record<string, any>[],
        executor: WorkflowStepExecutor,
        inputs: Record<string, unknown> = {},
        options: { abortSignal?: AbortSignal; startIndex?: number; initialContext?: Record<string, unknown> } = {},
    ) => new WorkflowRunner({
        session,
        definition: createDefinition(steps),
        inputs,
        executor,
        abortSignal: options.abortSignal || new AbortController().signal,
        traceId: 'trace-1',
        userId: 'user-1',
        root,
        startIndex: options.startIndex,
        initialContext: options.initialContext,
    });

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'workflow-runner-'));
        store = new WorkflowRunStore(root);
        events = [];
        const runId = store.newRunId();
        snapshot = {
            schemaVersion: 1,
            runId,
            workflow: { name: 'demo', path: '.workflow/demo.workflow.yaml' },
            workflowName: 'demo',
            workflowPath: '.workflow/demo.workflow.yaml',
            userId: 'user-1',
            root,
            status: 'running',
            inputs: {},
            createdAt: Date.now(),
            steps: [],
            lastSeq: 0,
        };
        await store.create(snapshot);
        session = new WorkflowRunSession(store, snapshot, (event) => events.push(event), 4096);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(root, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 50,
        });
    });

    it('runs sequential set + agent steps and resolves expressions lazily', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { prepare: { set: { branch: 'feature', count: 2 } } },
            { plan: { call: 'agent', with: { prompt: 'Plan ${ .context.branch } for ${ .inputs.name }' } } },
        ], executor, { name: 'demo' });

        await runner.run();

        expect(executor.calls).toHaveLength(1);
        expect(executor.calls[0].kind).toBe('agent');
        expect(executor.calls[0].definition.with.prompt).toBe('Plan feature for demo');
        expect(runner.getContextValues()).toEqual({ branch: 'feature', count: 2 });

        const prepare = snapshot.steps.find((step) => step.name === 'prepare');
        const plan = snapshot.steps.find((step) => step.name === 'plan');
        expect(prepare?.status).toBe('succeeded');
        expect(plan?.status).toBe('succeeded');
        expect(plan?.output).toBe('agent-output');
        expect(events.map((event) => event.type)).toEqual(expect.arrayContaining([
            'step.started',
            'step.output',
        ]));
    });

    it('keeps the original step error when a usage write fails afterwards', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (_kind, _definition, ctx) => {
            ctx.recordUsage?.({ inputTokens: 3, outputTokens: 2, totalTokens: 5 });
            throw new Error('step blew up');
        };
        vi.spyOn(session, 'addUsage').mockRejectedValue(new Error('disk full'));
        const runner = createRunner([
            { plan: { call: 'agent', with: { prompt: 'Plan' } } },
        ], executor);

        await expect(runner.run()).rejects.toThrow('step blew up');
    });

    it('passes the raw tool output to later steps while persisting a sanitized preview', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (kind) => kind === 'tool'
            ? { output: { cookies: { JSESSIONID: 'session-secret' }, rows: [1, 2, 3] } }
            : { output: 'ok' };
        const runner = createRunner([
            { login: { call: 'tool', with: { tool: 'playwright__browser_evaluate', args: {} } } },
            { consume: { set: { session: '${.steps.login.output.cookies.JSESSIONID}' } } },
        ], executor);

        await runner.run();

        expect(runner.getContextValues().session).toBe('session-secret');
        const persisted = snapshot.steps.find((step) => step.name === 'login');
        expect(JSON.stringify(persisted?.output)).not.toContain('session-secret');
    });

    it('executes the first matching switch case', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            {
                choose: {
                    switch: [
                        { when: "${ .inputs.mode == 'fast' }", do: [{ fast: { call: 'agent', with: { prompt: 'fast' } } }] },
                        { default: { do: [{ slow: { call: 'agent', with: { prompt: 'slow' } } }] } },
                    ],
                },
            },
        ], executor, { mode: 'fast' });

        await runner.run();

        expect(executor.calls).toHaveLength(1);
        expect(executor.calls[0].definition.with.prompt).toBe('fast');
    });

    it('skips steps whose when condition is false and exposes the skipped status', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            {
                optional: {
                    when: '${ .inputs.enabled == true }',
                    call: 'agent',
                    with: { prompt: 'optional' },
                },
            },
            {
                after: {
                    when: "${ .steps.optional.status == 'skipped' }",
                    set: { skipped: true },
                },
            },
        ], executor, { enabled: false });

        await runner.run();

        expect(executor.calls).toHaveLength(0);
        expect(snapshot.steps.find((step) => step.name === 'optional')).toMatchObject({
            status: 'skipped',
            skipReason: '${ .inputs.enabled == true }',
        });
        expect(runner.getContextValues().skipped).toBe(true);
        expect(events.some((event) => event.type === 'step.skipped')).toBe(true);
    });

    it('continues after a tolerated step failure and lets later steps inspect it', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (kind, _definition, ctx) => {
            if (kind === 'agent' && ctx.stepName === 'collect') {
                throw new WorkflowError('partial data', 'step', ctx.stepPath);
            }
            return { output: `${kind}-output` };
        };
        const runner = createRunner([
            {
                collect: {
                    continueOnError: true,
                    call: 'agent',
                    with: { prompt: 'collect' },
                },
            },
            {
                recover: {
                    when: "${ .steps.collect.status == 'failed' && .steps.collect.tolerated == true }",
                    set: { recovered: true },
                },
            },
            { finish: { call: 'agent', with: { prompt: 'finish' } } },
        ], executor);

        await runner.run();

        expect(executor.calls.map((call) => call.ctx.stepName)).toEqual(['collect', 'finish']);
        expect(snapshot.steps.find((step) => step.name === 'collect')).toMatchObject({
            status: 'failed',
            tolerated: true,
            error: 'partial data',
        });
        expect(snapshot.steps.find((step) => step.name === 'collect')?.output).toMatchObject({
            error: { message: 'partial data', type: 'step' },
        });
        expect(runner.getContextValues().recovered).toBe(true);
        expect(events.some((event) => event.type === 'step.tolerated')).toBe(true);
    });

    it('does not tolerate cancellation even when continueOnError is set', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (_kind, _definition, ctx) => {
            throw new WorkflowCancelledError('cancelled', ctx.stepPath);
        };
        const runner = createRunner([
            { dangerous: { continueOnError: true, call: 'agent', with: { prompt: 'dangerous' } } },
        ], executor);

        await expect(runner.run()).rejects.toBeInstanceOf(WorkflowCancelledError);
        expect(snapshot.steps.find((step) => step.name === 'dangerous')?.tolerated).toBeUndefined();
    });

    it('rejects invalid when expressions instead of treating them as truthy', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { broken: { when: '${ .inputs.value ==', call: 'agent', with: { prompt: 'broken' } } },
        ], executor);

        await expect(runner.run()).rejects.toThrow('when 条件求值失败');
        expect(executor.calls).toHaveLength(0);
        expect(snapshot.steps.find((step) => step.name === 'broken')?.status).toBe('failed');
    });

    it('iterates for-loops with each/at variables', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            {
                loop: {
                    for: { each: 'item', at: 'index', in: '${ .inputs.items }' },
                    do: [
                        { work: { call: 'agent', with: { prompt: 'item ${ item } at ${ index }' } } },
                    ],
                },
            },
        ], executor, { items: ['a', 'b'] });

        await runner.run();

        expect(executor.calls.map((call) => call.definition.with.prompt)).toEqual([
            'item a at 0',
            'item b at 1',
        ]);
        expect(executor.calls.map((call) => call.ctx.stepPath)).toEqual([
            '/do/0/loop/iter-0/do/0/work',
            '/do/0/loop/iter-1/do/0/work',
        ]);
    });

    it('retries try steps and falls back to catch.do', async () => {
        const executor = new FakeExecutor();
        let attempts = 0;
        executor.handler = async (kind) => {
            if (kind === 'agent') {
                attempts++;
                if (attempts < 2) throw new Error('transient');
                return { output: 'ok' };
            }
            return { output: 'fallback' };
        };
        const runner = createRunner([
            {
                guarded: {
                    try: [{ work: { call: 'agent', with: { prompt: 'do' } } }],
                    catch: {
                        retry: { delay: { milliseconds: 1 }, limit: { attempt: { count: 2 } } },
                        do: [{ fallback: { set: { recovered: true } } }],
                    },
                },
            },
        ], executor);

        await runner.run();

        expect(attempts).toBe(2);
        expect(runner.getContextValues().recovered).toBeUndefined();
        expect(events.some((event) => event.type === 'step.retried')).toBe(true);
    });

    it('executes catch.do when retries are exhausted', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (kind) => {
            if (kind === 'agent') throw new Error('always fails');
            return { output: 'fallback' };
        };
        const runner = createRunner([
            {
                guarded: {
                    try: [{ work: { call: 'agent', with: { prompt: 'do' } } }],
                    catch: {
                        retry: { delay: { milliseconds: 1 }, limit: { attempt: { count: 1 } } },
                        do: [{ recover: { set: { recovered: true } } }],
                    },
                },
            },
        ], executor);

        await runner.run();

        expect(runner.getContextValues().recovered).toBe(true);
        const guarded = snapshot.steps.find((step) => step.name === 'guarded');
        expect(guarded?.status).toBe('succeeded');
    });

    it('pauses at top-level approval steps', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { approve: { call: 'approval', with: { message: 'ok?' } } },
            { after: { call: 'agent', with: { prompt: 'after' } } },
        ], executor);

        await expect(runner.run()).rejects.toBeInstanceOf(WorkflowApprovalPause);
        const approve = snapshot.steps.find((step) => step.name === 'approve');
        expect(approve?.status).toBe('waiting_approval');
        expect(executor.calls.some((call) => call.definition.with?.prompt === 'after')).toBe(false);
    });

    it('enforces per-step timeouts', async () => {
        const executor = new FakeExecutor();
        executor.handler = () => new Promise(() => {});
        const runner = createRunner([
            {
                slow: {
                    call: 'agent',
                    with: { prompt: 'slow' },
                    timeout: { after: { milliseconds: 20 } },
                },
            },
        ], executor);

        await expect(runner.run()).rejects.toBeInstanceOf(WorkflowTimeoutError);
        const slow = snapshot.steps.find((step) => step.name === 'slow');
        expect(slow?.status).toBe('failed');
    });

    it('runs fork branches concurrently and merges branch contexts in order', async () => {
        const executor = new FakeExecutor();
        let active = 0;
        let maxActive = 0;
        executor.handler = async (kind, definition) => {
            if (kind !== 'agent') return { output: `${kind}-output` };
            active++;
            maxActive = Math.max(maxActive, active);
            // 等待两个分支都进入运行态再各自结束，避免依赖 30ms 窗口的时序抖动
            const deadline = Date.now() + 2000;
            while (active < 2 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            active--;
            return { output: definition.with?.prompt };
        };
        const runner = createRunner([
            {
                parallel: {
                    fork: {
                        branches: [
                            {
                                do: [
                                    { leftSet: { set: { left: 'L' } } },
                                    { leftWork: { call: 'agent', with: { prompt: 'left' } } },
                                ],
                            },
                            {
                                do: [
                                    { rightSet: { set: { right: 'R' } } },
                                    { rightWork: { call: 'agent', with: { prompt: 'right' } } },
                                ],
                            },
                        ],
                    },
                },
            },
            { combine: { set: { combined: '${ .context.left }-${ .context.right }' } } },
        ], executor);

        await runner.run();

        expect(maxActive).toBe(2);
        expect(runner.getContextValues()).toMatchObject({ left: 'L', right: 'R', combined: 'L-R' });
        const forkStep = snapshot.steps.find((step) => step.name === 'parallel');
        expect(forkStep?.status).toBe('succeeded');
        expect(Array.isArray(forkStep?.output)).toBe(true);
        expect((forkStep?.output as unknown[]).length).toBe(2);
        expect(snapshot.steps.some((step) => step.path.includes('/branch-0/do/'))).toBe(true);
        expect(snapshot.steps.some((step) => step.path.includes('/branch-1/do/'))).toBe(true);
    });

    it('fails the fork when any branch fails', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (kind, definition) => {
            if (definition.with?.prompt === 'boom') throw new Error('branch exploded');
            return { output: 'ok' };
        };
        const runner = createRunner([
            {
                parallel: {
                    fork: {
                        branches: [
                            { do: [{ ok: { call: 'agent', with: { prompt: 'ok' } } }] },
                            { do: [{ bad: { call: 'agent', with: { prompt: 'boom' } } }] },
                        ],
                    },
                },
            },
        ], executor);

        await expect(runner.run()).rejects.toThrow('branch exploded');
        const forkStep = snapshot.steps.find((step) => step.name === 'parallel');
        expect(forkStep?.status).toBe('failed');
        const badStep = snapshot.steps.find((step) => step.name === 'bad');
        expect(badStep?.status).toBe('failed');
    });

    it('runs a subworkflow with its own inputs and nested step paths', async () => {
        const executor = new FakeExecutor();
        const childYaml = [
            'document:',
            '  name: child',
            '  input:',
            '    schema:',
            '      type: object',
            '      properties:',
            '        prefix: { type: string }',
            'do:',
            '  - greet:',
            '      set:',
            '        message: "${ .inputs.prefix }-child"',
            '  - echo:',
            '      call: agent',
            '      with:',
            '        prompt: "${ .context.message }"',
            '      output:',
            '        schema: { type: object }',
        ].join('\n');
        await mkdir(path.join(root, '.workflow'), { recursive: true });
        await writeFile(path.join(root, '.workflow', 'child.workflow.yaml'), childYaml, 'utf8');

        const runner = createRunner([
            {
                sub: {
                    call: 'workflow',
                    with: {
                        name: 'child',
                        inputs: { prefix: 'hello' },
                    },
                },
            },
        ], executor);

        await runner.run();

        expect(executor.calls.some((call) => call.ctx.workflowName === 'child')).toBe(true);
        expect(executor.calls.find((call) => call.ctx.workflowName === 'child')?.definition.with?.prompt).toBe('hello-child');
        expect(snapshot.steps.some((step) => step.path.includes('/subworkflow/do/0/greet'))).toBe(true);
        const subStep = snapshot.steps.find((step) => step.name === 'sub');
        expect(subStep?.status).toBe('succeeded');
    });

    it('runs subworkflows referenced by with.path and run.workflow.path', async () => {
        const executor = new FakeExecutor();
        const childYaml = [
            'document:',
            '  name: child',
            '  input:',
            '    schema:',
            '      type: object',
            '      properties:',
            '        prefix: { type: string }',
            'do:',
            '  - echo:',
            '      call: agent',
            '      with:',
            '        prompt: "${ .inputs.prefix }"',
            '      output:',
            '        schema: { type: object }',
        ].join('\n');
        await mkdir(path.join(root, '.workflow'), { recursive: true });
        await writeFile(path.join(root, '.workflow', 'child.workflow.yaml'), childYaml, 'utf8');

        const runner = createRunner([
            { callChild: { call: 'workflow', with: { path: 'child', inputs: { prefix: 'call' } } } },
            { runChild: { run: { workflow: { path: 'child', inputs: { prefix: 'run' } } } } },
        ], executor);

        await runner.run();

        expect(executor.calls.map((call) => call.definition.with?.prompt)).toEqual(['call', 'run']);
    });

    it('validates subworkflow inputs after resolving path targets', async () => {
        const executor = new FakeExecutor();
        const childYaml = [
            'document:',
            '  name: child',
            '  input:',
            '    schema:',
            '      type: object',
            '      properties:',
            '        count: { type: integer, minimum: 1 }',
            'do:',
            '  - echo:',
            '      call: agent',
            '      with:',
            '        prompt: "${ .inputs.count }"',
            '      output:',
            '        schema: { type: object }',
        ].join('\n');
        await mkdir(path.join(root, '.workflow'), { recursive: true });
        await writeFile(path.join(root, '.workflow', 'child.workflow.yaml'), childYaml, 'utf8');

        const runner = createRunner([
            { sub: { run: { workflow: { path: 'child', inputs: { count: 0 } } } } },
        ], executor);

        await expect(runner.run()).rejects.toThrow(/\/count 不能小于 1/);
        expect(executor.calls).toHaveLength(0);
        expect(snapshot.steps.find((step) => step.name === 'sub')?.status).toBe('failed');
    });

    it('detects cyclic subworkflows', async () => {
        const executor = new FakeExecutor();
        const childYaml = [
            'document:',
            '  name: child',
            'do:',
            '  - loopBack:',
            '      call: workflow',
            '      with:',
            '        name: demo',
        ].join('\n');
        await mkdir(path.join(root, '.workflow'), { recursive: true });
        await writeFile(path.join(root, '.workflow', 'child.workflow.yaml'), childYaml, 'utf8');
        await writeFile(
            path.join(root, '.workflow', 'demo.workflow.yaml'),
            'document:\n  name: demo\ndo:\n  - noop:\n      set:\n        ok: true\n',
            'utf8',
        );

        const runner = createRunner([
            {
                sub: {
                    call: 'workflow',
                    with: { name: 'child' },
                },
            },
        ], executor);

        await expect(runner.run()).rejects.toThrow(/循环子工作流/);
        const subStep = snapshot.steps.find((step) => step.name === 'sub');
        expect(subStep?.status).toBe('failed');
    });

    it('returns the first successful branch when fork.compete is enabled', async () => {
const executor = new FakeExecutor();
        // 让慢分支阻塞在「分支取消信号」上，而不是 100ms 墙钟：
        // fast 一赢就 abort 慢分支，慢分支必然以 cancelled 结束，高负载下也不会误判。
        executor.handler = async (kind, definition, ctx) => {
            if (definition.with?.prompt === 'slow') {
                await new Promise((_resolve, reject) => {
                    if (ctx.abortSignal.aborted) {
                        reject(ctx.abortSignal.reason);
                        return;
                    }
                    ctx.abortSignal.addEventListener('abort', () => reject(ctx.abortSignal.reason), { once: true });
                });
                return { output: 'slow' };
            }
            return { output: 'fast' };
        };
        const runner = createRunner([
            {
                race: {
                    fork: {
                        compete: true,
                        branches: [
                            { do: [{ slow: { call: 'agent', with: { prompt: 'slow' } } }] },
                            { do: [{ fast: { call: 'agent', with: { prompt: 'fast' } } }] },
                        ],
                    },
                },
            },
        ], executor);

        await runner.run();

        const raceStep = snapshot.steps.find((step) => step.name === 'race');
        expect(raceStep?.output).toBe('fast');
        const slowStep = snapshot.steps.find((step) => step.name === 'slow');
        expect(slowStep?.status).toBe('cancelled');
    });

    it('cancels nested steps when a container step times out', async () => {
        const executor = new FakeExecutor();
        executor.handler = () => new Promise(() => {});
        const runner = createRunner([
            {
                container: {
                    switch: [
                        {
                            when: true,
                            do: [{ inner: { call: 'agent', with: { prompt: 'hang' } } }],
                        },
                    ],
                    timeout: { after: { milliseconds: 20 } },
                },
            },
        ], executor);

        await expect(runner.run()).rejects.toBeInstanceOf(WorkflowTimeoutError);
        let inner = snapshot.steps.find((step) => step.name === 'inner');
        for (let attempt = 0; attempt < 100 && inner?.status === 'running'; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            inner = snapshot.steps.find((step) => step.name === 'inner');
        }
        expect(inner?.status).toBe('cancelled');
        expect(snapshot.steps.find((step) => step.name === 'container')?.status).toBe('failed');
    });

    it('routes call: http and run.http to the http executor', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { fetch: { call: 'http', with: { url: 'https://example.com' } } },
            { fetchRun: { run: { http: { url: 'https://example.com', method: 'GET' } } } },
        ], executor);

        await runner.run();

        expect(executor.calls.map((call) => call.kind)).toEqual(['http', 'http']);
        expect(executor.calls[0].definition.with?.url).toBe('https://example.com');
        expect(snapshot.steps.find((step) => step.name === 'fetchRun')?.input).toEqual({
            http: { url: 'https://example.com', method: 'GET' },
        });
    });

    it('does not allow set to pollute the prototype', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { evil: { set: { ['__proto__']: { polluted: true }, safe: 1 } } },
        ], executor);

        await runner.run();

        expect(({} as any).polluted).toBeUndefined();
        expect(runner.getContextValues()).toMatchObject({ safe: 1 });
        expect((runner.getContextValues() as any).polluted).toBeUndefined();
    });

    it('stops after a step with then: exit', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { stop: { set: { done: true }, then: 'exit' } },
            { never: { call: 'agent', with: { prompt: 'never' } } },
        ], executor);

        await runner.run();

        expect(executor.calls).toHaveLength(0);
    });

    it('rejects steps with multiple named entries', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { first: { set: { a: 1 } }, second: { set: { b: 2 } } },
        ], executor);

        await expect(runner.run()).rejects.toThrow(/多个命名条目/);
        expect(executor.calls).toHaveLength(0);
        expect(snapshot.steps).toHaveLength(0);
    });

    it('rejects multiple operation fields instead of choosing one by priority', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { ambiguous: { call: 'agent', set: { silent: true }, with: { prompt: 'never' } } },
        ], executor);

        await expect(runner.run()).rejects.toThrow(/step_multiple_operations/);
        expect(executor.calls).toHaveLength(0);
        expect(runner.getContextValues()).toEqual({});
        expect(snapshot.steps.find((step) => step.name === 'ambiguous')?.status).toBe('failed');
    });

    it('rejects emit/listen steps instead of silently skipping them', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { publish: { emit: { event: { with: { type: 'demo' } } } } },
            { never: { call: 'agent', with: { prompt: 'never' } } },
        ], executor);

        await expect(runner.run()).rejects.toThrow(/emit\/listen/);
        expect(executor.calls).toHaveLength(0);
        expect(snapshot.steps.find((step) => step.name === 'publish')?.status).toBe('failed');
    });

    it('queues fork branches beyond the configured parallelism and still runs them all', async () => {
        const executor = new FakeExecutor();
        let started = 0;
        let active = 0;
        let maxActive = 0;
        executor.handler = async (kind, definition) => {
            if (kind !== 'agent') return { output: `${kind}-output` };
            active++;
            started++;
            maxActive = Math.max(maxActive, active);
            // 等前 4 个分支都进入运行态再结束，避免依赖调度时序
            const deadline = Date.now() + 2000;
            while (started < 4 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            active--;
            return { output: definition.with?.prompt };
        };
        const runner = createRunner([
            {
                wide: {
                    fork: {
                        branches: Array.from({ length: 6 }, (_, index) => ({
                            do: [{ [`work${index}`]: { call: 'agent', with: { prompt: `p${index}` } } }],
                        })),
                    },
                },
            },
        ], executor);

        await runner.run();

        expect(maxActive).toBe(4);
        expect((snapshot.steps.find((step) => step.name === 'wide')?.output as unknown[]).length).toBe(6);
    });

    it('exposes evaluated inputs and outputs from multiple previous steps', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (_kind, definition, ctx) => {
            if (ctx.stepName === 'load') {
                return { output: { received: definition.with.request, nested: { ok: true } } };
            }
            return { output: 'unused' };
        };
        const runner = createRunner([
            {
                prepare: {
                    set: {
                        nested: { value: '${ .inputs.source }', count: 2 },
                    },
                },
            },
            {
                load: {
                    call: 'agent',
                    with: {
                        request: {
                            fromInput: '${ .steps.prepare.input.nested.value }',
                            fromOutput: '${ .steps.prepare.output.nested.value }',
                        },
                    },
                },
            },
            {
                combine: {
                    set: {
                        prepareInput: '${ .steps.prepare.input.nested.count }',
                        loadInput: '${ .steps.load.input.request.fromInput }',
                        loadOutput: '${ .steps.load.output.received.fromOutput }',
                        nested: '${ .steps.load.output.nested }',
                    },
                },
            },
        ], executor, { source: 'resolved-value' });

        await runner.run();

        expect(snapshot.steps.find((step) => step.name === 'prepare')?.input).toEqual({
            nested: { value: 'resolved-value', count: 2 },
        });
        expect(snapshot.steps.find((step) => step.name === 'load')?.input).toEqual({
            request: { fromInput: 'resolved-value', fromOutput: 'resolved-value' },
        });
        expect(runner.getContextValues()).toMatchObject({
            prepareInput: 2,
            loadInput: 'resolved-value',
            loadOutput: 'resolved-value',
            nested: { ok: true },
        });
        expect(JSON.stringify(snapshot.steps)).not.toContain('${');
    });

    it('stores the current loop iteration input for later steps in that iteration', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (_kind, definition) => ({
            output: String(definition.with.payload.item).toUpperCase(),
        });
        const runner = createRunner([
            {
                loop: {
                    for: { each: 'item', at: 'index', in: '${ .inputs.items }' },
                    do: [
                        {
                            work: {
                                call: 'agent',
                                with: { payload: { item: '${ item }', index: '${ index }' } },
                            },
                        },
                        {
                            capture: {
                                set: {
                                    item: '${ .steps.work.input.payload.item }',
                                    index: '${ .steps.work.input.payload.index }',
                                    output: '${ .steps.work.output }',
                                },
                            },
                        },
                    ],
                },
            },
        ], executor, { items: ['first', 'second'] });

        const result = await runner.run();

        expect(result.lastOutput).toEqual([
            { item: 'first', index: 0, output: 'FIRST' },
            { item: 'second', index: 1, output: 'SECOND' },
        ]);
        expect(snapshot.steps.filter((step) => step.name === 'work').map((step) => step.input)).toEqual([
            { payload: { item: 'first', index: 0 } },
            { payload: { item: 'second', index: 1 } },
        ]);
    });

    it('re-evaluates and replaces the input snapshot on retry', async () => {
        const executor = new FakeExecutor();
        let attempts = 0;
        executor.handler = async (_kind, _definition, ctx) => {
            attempts++;
            (ctx.inputs as Record<string, unknown>).suffix = 'after';
            if (attempts === 1) throw new Error('transient');
            return { output: 'ok' };
        };
        const runner = createRunner([
            {
                guarded: {
                    try: [
                        { work: { call: 'agent', with: { prompt: '${ .inputs.suffix }' } } },
                    ],
                    catch: { retry: { delay: 0, limit: { attempt: { count: 1 } } } },
                },
            },
        ], executor, { suffix: 'before' });

        await runner.run();

        expect(executor.calls.map((call) => call.definition.with.prompt)).toEqual(['before', 'after']);
        const work = snapshot.steps.find((step) => step.name === 'work');
        expect(work?.attempts).toBe(2);
        expect(work?.input).toEqual({ prompt: 'after' });
    });

    it('sanitizes secrets and does not retain functions or AbortSignal in input snapshots', async () => {
        const executor = new FakeExecutor();
        const controller = new AbortController();
        const callback = () => 'not persisted';
        const runner = createRunner([
            {
                secure: {
                    call: 'agent',
                    with: {
                        token: '${ .inputs.apiToken }',
                        nested: {
                            password: '${ .inputs.password }',
                            callback: '${ .inputs.callback }',
                            signal: '${ .inputs.signal }',
                            callbacks: ['${ .inputs.callback }'],
                        },
                    },
                },
            },
        ], executor, {
            apiToken: 'sk-1234567890abcdef',
            password: 'plain-password',
            callback,
            signal: controller.signal,
        });

        await runner.run();

        const input = snapshot.steps.find((step) => step.name === 'secure')?.input as any;
        expect(input).toEqual({
            token: '******',
            nested: { password: '******', signal: {}, callbacks: [null] },
        });
        expect(input.nested.signal).not.toBe(controller.signal);
        expect(JSON.stringify(input)).not.toContain('sk-1234567890abcdef');
        expect(JSON.stringify(input)).not.toContain('plain-password');
        // 脱敏仅用于快照，实际 executor 仍收到同一次求值得到的原始输入。
        expect(executor.calls[0].definition.with.nested.callback).toBe(callback);
        expect(executor.calls[0].definition.with.nested.signal).toBe(controller.signal);
    });

    it('resolves previous step inputs during checkpoint resume replay', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (kind, definition, ctx) => {
            if (kind === 'approval') {
                return {
                    approval: {
                        stepPath: ctx.stepPath,
                        message: definition.with?.message,
                        requestedAt: Date.now(),
                    },
                };
            }
            if (ctx.stepName === 'prepare') {
                return { output: { result: 'prepared-output' } };
            }
            return { output: definition.with.payload };
        };
        const steps = [
            {
                guarded: {
                    try: [
                        {
                            prepare: {
                                call: 'agent',
                                with: { query: { text: '${ .inputs.query }' } },
                            },
                        },
                        { approve: { call: 'approval', with: { message: 'continue?' } } },
                        {
                            after: {
                                call: 'agent',
                                with: {
                                    payload: {
                                        input: '${ .steps.prepare.input.query.text }',
                                        output: '${ .steps.prepare.output.result }',
                                    },
                                },
                            },
                        },
                    ],
                },
            },
        ];
        const runner = createRunner(steps, executor, { query: 'persisted-query' });
        await expect(runner.run()).rejects.toBeInstanceOf(WorkflowApprovalPause);
        await session.close();

        const persisted = await store.read(snapshot.runId);
        expect(persisted).not.toBeNull();
        const approved = persisted!.steps.find((step) => step.name === 'approve')!;
        approved.status = 'succeeded';
        approved.output = { approved: true };
        const replayCompletedPaths = persisted!.steps
            .filter((step) => step.status === 'succeeded')
            .map((step) => step.path);
        const resumedSession = new WorkflowRunSession(store, persisted!, (event) => events.push(event), 4096);
        const resumedRunner = new WorkflowRunner({
            session: resumedSession,
            definition: createDefinition(steps),
            inputs: { query: 'persisted-query' },
            executor,
            abortSignal: new AbortController().signal,
            traceId: 'trace-1',
            userId: 'user-1',
            root,
            replayCompletedPaths,
        });

        await resumedRunner.run();
        await resumedSession.close();

        expect(executor.calls.map((call) => call.ctx.stepName)).toEqual(['prepare', 'approve', 'after']);
        expect(executor.calls[2].definition.with.payload).toEqual({
            input: 'persisted-query',
            output: 'prepared-output',
        });
        const finalSnapshot = await store.read(snapshot.runId);
        expect(finalSnapshot?.steps.find((step) => step.name === 'prepare')?.input).toEqual({
            query: { text: 'persisted-query' },
        });
    });

    it('does not replay a tolerated failure after an approval resume', async () => {
        const executor = new FakeExecutor();
        let sensitiveCalls = 0;
        executor.handler = async (kind, definition, ctx) => {
            if (kind === 'approval') {
                return { approval: { stepPath: ctx.stepPath, message: 'continue?', requestedAt: Date.now() } };
            }
            if (ctx.stepName === 'sensitive') {
                sensitiveCalls += 1;
                throw new WorkflowError('tolerated failure', 'step', ctx.stepPath);
            }
            return { output: definition.with?.prompt || 'ok' };
        };
        const steps = [{
            guarded: {
                switch: [{
                    when: 'true',
                    do: [
                        { sensitive: { continueOnError: true, call: 'agent', with: { prompt: 'side-effect' } } },
                        { approve: { call: 'approval', with: { message: 'continue?' } } },
                        { after: { call: 'agent', with: { prompt: 'after' } } },
                    ],
                }],
            },
        }];
        const runner = createRunner(steps, executor);
        await expect(runner.run()).rejects.toBeInstanceOf(WorkflowApprovalPause);
        expect(sensitiveCalls).toBe(1);
        await session.close();

        const persisted = await store.read(snapshot.runId);
        expect(persisted).not.toBeNull();
        const approval = persisted!.steps.find((step) => step.name === 'approve')!;
        approval.status = 'succeeded';
        approval.output = { approved: true };
        const replayCompletedPaths = persisted!.steps
            .filter((step) => step.status === 'succeeded'
                || (step.status === 'failed' && step.tolerated === true))
            .map((step) => step.path);
        const resumedSession = new WorkflowRunSession(store, persisted!, (event) => events.push(event), 4096);
        const resumedRunner = new WorkflowRunner({
            session: resumedSession,
            definition: createDefinition(steps),
            inputs: {},
            executor,
            abortSignal: new AbortController().signal,
            traceId: 'trace-1',
            userId: 'user-1',
            root,
            replayCompletedPaths,
        });

        await resumedRunner.run();
        await resumedSession.close();

        expect(sensitiveCalls).toBe(1);
        expect(executor.calls.filter((call) => call.ctx.stepName === 'after')).toHaveLength(1);
        const finalSnapshot = await store.read(snapshot.runId);
        expect(finalSnapshot?.steps.find((step) => step.name === 'sensitive')).toMatchObject({
            status: 'failed',
            tolerated: true,
        });
    });

    it('resumes inside catch.do instead of re-entering try after an approval', async () => {
        const executor = new FakeExecutor();
        executor.handler = async (kind, definition, ctx) => {
            if (kind === 'approval') {
                return { approval: { stepPath: ctx.stepPath, message: 'continue?', requestedAt: Date.now() } };
            }
            if (ctx.stepName === 'work') {
                throw new WorkflowError('try failed', 'step', ctx.stepPath);
            }
            return { output: definition.with?.prompt || 'ok' };
        };
        const steps = [{
            guarded: {
                try: [{ work: { call: 'agent', with: { prompt: 'try' } } }],
                catch: {
                    do: [
                        { mark: { set: { caught: true } } },
                        { approve: { call: 'approval', with: { message: 'continue?' } } },
                        { afterCatch: { set: { recovered: true } } },
                    ],
                },
            },
        }];
        const runner = createRunner(steps, executor);
        await expect(runner.run()).rejects.toBeInstanceOf(WorkflowApprovalPause);
        expect(executor.calls.filter((call) => call.ctx.stepName === 'work')).toHaveLength(1);
        await session.close();

        const persisted = await store.read(snapshot.runId);
        expect(persisted).not.toBeNull();
        const approval = persisted!.steps.find((step) => step.name === 'approve')!;
        approval.status = 'succeeded';
        approval.output = { approved: true };
        const replayCompletedPaths = persisted!.steps
            .filter((step) => step.status === 'succeeded')
            .map((step) => step.path);
        const resumedSession = new WorkflowRunSession(store, persisted!, (event) => events.push(event), 4096);
        const resumedRunner = new WorkflowRunner({
            session: resumedSession,
            definition: createDefinition(steps),
            inputs: {},
            executor,
            abortSignal: new AbortController().signal,
            traceId: 'trace-1',
            userId: 'user-1',
            root,
            replayCompletedPaths,
        });

        await resumedRunner.run();
        await resumedSession.close();

        expect(executor.calls.filter((call) => call.ctx.stepName === 'work')).toHaveLength(1);
        expect(resumedRunner.getContextValues()).toMatchObject({ caught: true, recovered: true });
        const finalSnapshot = await store.read(snapshot.runId);
        expect(finalSnapshot?.steps.find((step) => step.name === 'afterCatch')?.status).toBe('succeeded');
    });

    it('maintains the expression steps view incrementally with last-write-wins semantics', async () => {
        const executor = new FakeExecutor();
        const runner = createRunner([
            { duplicate: { set: { value: 'first' } } },
            { duplicate: { set: { value: 'second' } } },
            { capture: { set: { value: '${ .steps.duplicate.output.value }' } } },
        ], executor);
        const stepByName = (runner as unknown as { stepByName: Map<string, unknown> }).stepByName;
        const iterate = vi.spyOn(stepByName, Symbol.iterator);

        await runner.run();

        expect(iterate).not.toHaveBeenCalled();
        expect(runner.getContextValues().value).toBe('second');
    });

    it('builds the masked environment once per run and keeps secret masking', async () => {
        const previousVisible = process.env.WORKFLOW_TEST_VISIBLE;
        const previousSecret = process.env.WORKFLOW_TEST_TOKEN;
        process.env.WORKFLOW_TEST_VISIBLE = 'visible-at-start';
        process.env.WORKFLOW_TEST_TOKEN = 'must-not-leak';
        const entries = vi.spyOn(Object, 'entries');
        try {
            const executor = new FakeExecutor();
            executor.handler = async () => {
                process.env.WORKFLOW_TEST_VISIBLE = 'changed-during-run';
                return { output: 'ok' };
            };
            const runner = createRunner([
                { before: { set: { visible: '${ .env.WORKFLOW_TEST_VISIBLE }' } } },
                { change: { call: 'agent', with: { prompt: 'change env' } } },
                {
                    after: {
                        set: {
                            visible: '${ .env.WORKFLOW_TEST_VISIBLE }',
                            secret: '${ .env.WORKFLOW_TEST_TOKEN }',
                        },
                    },
                },
            ], executor);

            await runner.run();

            expect(entries.mock.calls.filter(([value]) => value === process.env)).toHaveLength(1);
            expect(runner.getContextValues()).toMatchObject({
                visible: 'visible-at-start',
                secret: '******',
            });
        } finally {
            if (previousVisible === undefined) delete process.env.WORKFLOW_TEST_VISIBLE;
            else process.env.WORKFLOW_TEST_VISIBLE = previousVisible;
            if (previousSecret === undefined) delete process.env.WORKFLOW_TEST_TOKEN;
            else process.env.WORKFLOW_TEST_TOKEN = previousSecret;
        }
    });
});
