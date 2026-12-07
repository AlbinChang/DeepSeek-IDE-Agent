import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DuckDbProcessClient } from '@/duckdb/DuckDbProcessClient.js';
import { AgentService } from '@/services/AgentService.js';
import type { ToolManager } from '@/services/ToolManager.js';
import { WorkflowRunner } from '@/workflow/WorkflowRunner.js';
import { WorkflowRunSession } from '@/workflow/WorkflowRunSession.js';
import { WorkflowRunStore } from '@/workflow/WorkflowRunStore.js';
import { DefaultWorkflowStepExecutor } from '@/workflow/WorkflowStepExecutor.js';
import type { WorkflowDefinition, WorkflowRunInfo } from '@/workflow/types.js';

const iri = (name: string): string => `https://example.org/workflow/${name}`;
const ontologyIt = process.env.KG_ONTOLOGY_E2E === '1' ? it : it.skip;

/** 真实 ToolManager/AgentService + Runner；Worker 使用已构建的 duckdbWorker.cjs。 */
describe('KG ontology workflow integration', () => {
    let root: string;
    let tools: ToolManager;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'kg-ontology-workflow-e2e-'));
        tools = AgentService.getInstance().getToolManager('kg-ontology-workflow-test');
    });

    afterEach(async () => {
        await DuckDbProcessClient.getInstance().closeWorkspace(root).catch(() => undefined);
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const createRunner = async (steps: Record<string, any>[]): Promise<{
        runner: WorkflowRunner;
        snapshot: WorkflowRunInfo;
    }> => {
        const definition: WorkflowDefinition = {
            summary: {
                name: 'kg-ontology-e2e', path: '.workflow/kg-ontology-e2e.yaml',
                title: 'KG ontology E2E', inputs: [], stepCount: steps.length,
            },
            document: { do: steps }, steps, yaml: '',
            validation: { ok: true, issues: [], validator: 'builtin' },
        };
        const store = new WorkflowRunStore(root);
        const runId = store.newRunId();
        const snapshot: WorkflowRunInfo = {
            schemaVersion: 1, runId,
            workflow: { name: 'kg-ontology-e2e', path: '.workflow/kg-ontology-e2e.yaml' },
            workflowName: 'kg-ontology-e2e', workflowPath: '.workflow/kg-ontology-e2e.yaml',
            userId: 'kg-ontology-workflow-test', root, status: 'running', inputs: {},
            createdAt: Date.now(), steps: [], lastSeq: 0,
        };
        await store.create(snapshot);
        const session = new WorkflowRunSession(store, snapshot, () => undefined, 65536);
        const runner = new WorkflowRunner({
            session, definition, inputs: {},
            executor: new DefaultWorkflowStepExecutor({ agentService: AgentService.getInstance() }),
            abortSignal: new AbortController().signal,
            traceId: 'trace-kg-ontology-e2e', userId: 'kg-ontology-workflow-test', root,
        });
        return { runner, snapshot };
    };

    ontologyIt('flows modelId and buildId through model, compile and reason', async () => {
        await tools.executeTool('kg-ontology-workflow-test', 'kg_upsert', {
            nodes: [{ id: 'company-1', type: iri('Company') }],
        }, 'trace-kg-ontology-seed', { workspaceRoot: root });
        // kg_upsert 的历史返回契约是文本；新库第一次图写入后的 revision 为 1。
        const seededGraphRevision = 1;
        const { runner, snapshot } = await createRunner([
            {
                model: {
                    call: 'tool',
                    with: {
                        tool: 'kg_model',
                        args: {
                            action: 'put', modelId: 'workflow-ontology', confirm: true,
                            document: {
                                ontologyId: iri('ontology'), version: '1',
                                classes: [
                                    { id: iri('Entity') },
                                    { id: iri('Company'), subClassOf: [iri('Entity')] },
                                ],
                                properties: [],
                            },
                        },
                    },
                },
            },
            {
                compile: {
                    call: 'tool',
                    with: {
                        tool: 'kg_compile',
                        args: { modelId: '${ .steps.model.output.modelId }', strict: true },
                    },
                },
            },
            {
                reason: {
                    when: '${ .steps.compile.output.ok == true }',
                    call: 'tool',
                    with: {
                        tool: 'kg_reason',
                        args: {
                            buildId: '${ .steps.compile.output.buildId }',
                            nodeIds: ['company-1'], includeAsserted: false, maxRows: 20,
                        },
                    },
                },
            },
        ]);

        const result = await runner.run();
        const model = snapshot.steps.find((step) => step.name === 'model');
        const compiled = snapshot.steps.find((step) => step.name === 'compile');
        const reasoned = snapshot.steps.find((step) => step.name === 'reason');
        expect(model?.status).toBe('succeeded');
        expect(compiled).toMatchObject({
            status: 'succeeded',
            input: { tool: 'kg_compile', args: { modelId: 'workflow-ontology', strict: true } },
            output: {
                ok: true, modelId: 'workflow-ontology', status: 'compiled',
                graphRevision: seededGraphRevision, errorCount: 0, warningCount: 0,
            },
        });
        expect(reasoned?.input).toEqual({
            tool: 'kg_reason',
            args: {
                buildId: (compiled?.output as { buildId: string }).buildId,
                nodeIds: ['company-1'], includeAsserted: false, maxRows: 20,
            },
        });
        expect(reasoned?.status).toBe('succeeded');
        expect(reasoned?.output).toMatchObject({
            ok: true, buildId: (compiled?.output as { buildId: string }).buildId,
            graphRevision: seededGraphRevision, cacheHit: false,
            stats: { baseTypes: 1, derivedTypes: 1, totalTypes: 2, baseTriples: 0, derivedTriples: 0 },
            types: [{ nodeId: 'company-1', type: iri('Entity'), inferred: true, rule_id: expect.any(String) }],
            triples: [], filtered: { types: 1, triples: 0 },
            truncated: { types: false, triples: false },
        });
        expect(result.lastOutput).toEqual(reasoned?.output);
    }, 120_000);

    ontologyIt('stops on tool argument Schema failure without compiling or reasoning', async () => {
        const { runner, snapshot } = await createRunner([
            {
                model: {
                    call: 'tool',
                    with: { tool: 'kg_model', args: { action: 'put', modelId: 'bad-schema', document: 'not-an-object' } },
                },
            },
            { compile: { call: 'tool', with: { tool: 'kg_compile', args: { modelId: 'bad-schema' } } } },
            { reason: { call: 'tool', with: { tool: 'kg_reason', args: { buildId: 'must-not-run' } } } },
        ]);

        await expect(runner.run()).rejects.toThrow(/INVALID_TOOL_ARGS: kg_model/);
        expect(snapshot.steps.map((step) => step.name)).toEqual(['model']);
        expect(snapshot.steps[0].status).toBe('failed');
    }, 120_000);

    ontologyIt('skips reason when compilation returns a failed build', async () => {
        const { runner, snapshot } = await createRunner([
            {
                model: {
                    call: 'tool',
                    with: {
                        tool: 'kg_model',
                        args: {
                            action: 'put', modelId: 'invalid-ontology',
                            document: {
                                ontologyId: iri('invalid'), version: '1', classes: [],
                                properties: [{ id: iri('invalidChain'), kind: 'object', chain: [iri('invalidChain')] }],
                            },
                        },
                    },
                },
            },
            { compile: { call: 'tool', with: { tool: 'kg_compile', args: { modelId: '${ .steps.model.output.modelId }' } } } },
            {
                reason: {
                    when: '${ .steps.compile.output.ok == true }',
                    call: 'tool',
                    with: { tool: 'kg_reason', args: { buildId: '${ .steps.compile.output.buildId }' } },
                },
            },
        ]);

        await runner.run();
        const compiled = snapshot.steps.find((step) => step.name === 'compile');
        expect(compiled?.status).toBe('succeeded');
        expect(compiled?.output).toMatchObject({
            ok: false, status: 'failed', errorCount: 1,
            diagnostics: [expect.objectContaining({ code: 'INVALID_CHAIN', severity: 'error' })],
        });
        expect(snapshot.steps.find((step) => step.name === 'reason')).toMatchObject({ status: 'skipped' });
    }, 120_000);
});
