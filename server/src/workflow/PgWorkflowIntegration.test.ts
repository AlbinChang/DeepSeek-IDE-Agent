import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentService } from '@/services/AgentService.js';
import { WorkflowRunner } from '@/workflow/WorkflowRunner.js';
import { WorkflowRunSession } from '@/workflow/WorkflowRunSession.js';
import { WorkflowRunStore } from '@/workflow/WorkflowRunStore.js';
import { DefaultWorkflowStepExecutor } from '@/workflow/WorkflowStepExecutor.js';
import type { WorkflowDefinition, WorkflowRunInfo } from '@/workflow/types.js';

/** 通过真实 Runner + ToolManager 验证 PG 驱动业务测试的结构化数据流。 */
describe('PG workflow integration', () => {
    let root: string;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'pg-workflow-e2e-'));
        const agent = AgentService.getInstance();
        const tools = agent.getToolManager('pg-workflow-test');
        tools.registerTool({
            name: 'pg_query', description: 'test double', parameters: { type: 'object', properties: {} },
            execute: async (args) => {
                if (args.sql.includes('test_cases')) {
                    return { columns: ['id', 'billTp'], rows: [[1, 'AC01'], [2, 'AC02']], rowCount: 2, truncated: false };
                }
                return { columns: ['matched'], rows: [[args.params[0] > 0]], rowCount: 1, truncated: false };
            },
        });
        tools.registerTool({
            name: 'fake_business_call', description: 'test double', parameters: { type: 'object', properties: {} },
            execute: async (args) => ({ caseId: args.testCase[0], billTp: args.testCase[1], accepted: true }),
        });
        tools.registerTool({
            name: 'pg_export_csv', description: 'test double', parameters: { type: 'object', properties: {} },
            execute: async (args) => {
                await mkdir(path.dirname(path.join(root, args.path)), { recursive: true });
                await writeFile(path.join(root, args.path), 'id,billTp\r\n1,AC01\r\n2,AC02\r\n', 'utf8');
                return { path: args.path, rowCount: 2, bytes: 38, batches: 1, readOnly: true };
            },
        });
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    it('flows SQL rows through business calls and DB assertions into a CSV artifact', async () => {
        const steps = [
            { loadCases: { call: 'tool', with: { tool: 'pg_query', args: { sql: 'SELECT id, billTp FROM test_cases', resultFormat: 'json' } } } },
            {
                runCases: {
                    for: { each: 'testCase', at: 'caseIndex', in: '${ .steps.loadCases.output.rows }' },
                    do: [
                        { invoke: { call: 'tool', with: { tool: 'fake_business_call', args: { testCase: '${ testCase }' } } } },
                        { verifyDb: { call: 'tool', with: { tool: 'pg_query', args: { sql: 'SELECT id FROM business_result WHERE id = $1', params: ['${ testCase[0] }'], resultFormat: 'json' } } } },
                    ],
                },
            },
            { exportEvidence: { call: 'tool', with: { tool: 'pg_export_csv', args: { sql: 'SELECT id, billTp FROM business_result', path: 'evidence/results.csv', batchSize: 1000 } } } },
            { summary: { set: { artifact: '${ .steps.exportEvidence.output.path }', rows: '${ .steps.exportEvidence.output.rowCount }' } } },
        ];
        const definition: WorkflowDefinition = {
            summary: { name: 'pg-e2e', path: '.workflow/pg-e2e.yaml', title: 'PG E2E', inputs: [], stepCount: steps.length },
            document: { do: steps }, steps, yaml: '', validation: { ok: true, issues: [], validator: 'builtin' },
        };
        const store = new WorkflowRunStore(root);
        const runId = store.newRunId();
        const snapshot: WorkflowRunInfo = {
            schemaVersion: 1, runId, workflow: { name: 'pg-e2e', path: '.workflow/pg-e2e.yaml' },
            workflowName: 'pg-e2e', workflowPath: '.workflow/pg-e2e.yaml', userId: 'test', root,
            status: 'running', inputs: {}, createdAt: Date.now(), steps: [], lastSeq: 0,
        };
        await store.create(snapshot);
        const session = new WorkflowRunSession(store, snapshot, () => undefined, 65536);
        const executor = new DefaultWorkflowStepExecutor({ agentService: AgentService.getInstance() });
        const runner = new WorkflowRunner({
            session, definition, inputs: {}, executor, abortSignal: new AbortController().signal,
            traceId: 'trace-pg-e2e', userId: 'test', root,
            sessionId: 'pg-workflow-test-session',
            sessionDir: path.join(root, '.agent-session'),
        });

        const result = await runner.run();
        expect(result.lastOutput).toEqual({ artifact: 'evidence/results.csv', rows: 2 });
        expect(snapshot.steps.filter((step) => step.name === 'invoke' && step.status === 'succeeded')).toHaveLength(2);
        expect(snapshot.steps.filter((step) => step.name === 'verifyDb' && step.status === 'succeeded')).toHaveLength(2);
        expect(runner.getContextValues()).toMatchObject({ artifact: 'evidence/results.csv', rows: 2 });
    });
});
