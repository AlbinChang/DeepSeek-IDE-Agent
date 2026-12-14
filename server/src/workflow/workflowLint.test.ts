import { describe, expect, it } from 'vitest';

import { lintWorkflowDocument } from '@/workflow/workflowLint.js';

const doc = (steps: unknown[], extra: Record<string, unknown> = {}) => ({
    document: {
        dsl: '1.0.0',
        name: 'demo',
        input: {
            schema: {
                type: 'object',
                properties: { requirement: { type: 'string' } },
            },
        },
    },
    do: steps,
    ...extra,
});

const codes = (result: Awaited<ReturnType<typeof lintWorkflowDocument>>) =>
    result.diagnostics.map((item) => item.code);
const agentOutput = { schema: { type: 'object', properties: { text: { type: 'string' } } } };

describe('workflow lint (compile check)', () => {
    it('passes a well-formed workflow and keeps info out of diagnostics', async () => {
        const result = await lintWorkflowDocument(doc([
            { plan: { call: 'agent', with: { prompt: 'Plan ${ .inputs.requirement }' }, output: agentOutput } },
            { done: { set: { ok: true } } },
        ]));
        expect(result.ok).toBe(true);
        expect(result.diagnostics).toEqual([]);
        expect(result.stepCount).toBe(2);
    });

    it('reports declaration info separately', async () => {
        const result = await lintWorkflowDocument(doc([
            { done: { set: { ok: true } } },
        ]));
        expect(result.ok).toBe(true);
        expect(result.diagnostics).toEqual([]);
        expect(result.infos.map((item) => item.code)).toEqual(['input_unused']);
        expect(result.infoCount).toBe(1);
    });

    it('detects expression syntax errors in when and templates', async () => {
        const result = await lintWorkflowDocument(doc([
            { bad: { when: '${ .inputs.a == }', set: { x: 1 } } },
            { worse: { call: 'agent', with: { prompt: 'x ${ .inputs.a + }' }, output: agentOutput } },
            { unclosed: { when: '${ .inputs.a', set: { x: 1 } } },
        ]));
        expect(result.ok).toBe(false);
        expect(codes(result)).toEqual(['expr_syntax', 'expr_syntax', 'expr_syntax']);
        expect(result.errorCount).toBe(3);
    });

    it('detects unknown and forward step references and undeclared inputs', async () => {
        const result = await lintWorkflowDocument(doc([
            {
                first: {
                    set: { a: '${steps.missing.output}' },
                },
            },
            {
                second: {
                    set: { b: '${steps.third.output} ${inputs.ghost}' },
                },
            },
            { third: { set: { c: true } } },
        ]));
        const found = codes(result);
        expect(found).toContain('steps_ref_unknown');
        expect(found).toContain('steps_ref_forward');
        expect(found).toContain('inputs_ref_undeclared');
        expect(result.ok).toBe(false);
    });

    it('detects duplicate step names, unsupported then and steps after exit', async () => {
        const result = await lintWorkflowDocument(doc([
            { build: { set: { a: 1 }, then: 'stop' } },
            { build: { set: { a: 2 } } },
            { stop: { set: { done: true }, then: 'exit' } },
            { skipped: { set: { never: true } } },
        ]));
        const found = codes(result);
        expect(found).toContain('duplicate_step_name');
        expect(found).toContain('then_unknown');
        expect(found).toContain('step_after_exit');
        expect(result.ok).toBe(false);
    });

    it('rejects multiple operation fields on the same step', async () => {
        const result = await lintWorkflowDocument(doc([
            { ambiguous: { call: 'agent', set: { silent: true }, with: { prompt: 'hi' }, output: agentOutput } },
        ]));

        expect(result.ok).toBe(false);
        expect(codes(result)).toContain('step_multiple_operations');
        expect(result.diagnostics.find((item) => item.code === 'step_multiple_operations')).toMatchObject({
            severity: 'error',
            path: '/do/0/ambiguous',
        });
    });

    it('accepts with.path and run.workflow.path as subworkflow targets', async () => {
        const result = await lintWorkflowDocument(doc([
            { callChild: { call: 'workflow', with: { path: 'child.yaml' } } },
            { runChild: { run: { workflow: { path: 'child.yaml' } } } },
        ]), { deep: true, knownWorkflows: ['child.yaml'] });

        expect(result.ok).toBe(true);
        expect(codes(result)).not.toContain('with_missing_workflow');
        expect(codes(result)).not.toContain('subworkflow_unknown');
    });

    it('validates step kinds and required with-fields', async () => {
        const result = await lintWorkflowDocument(doc([
            { a: { call: 'bogus' } },
            { b: { run: { script: 'x.py' } } },
            { c: { when: true } },
            { d: { call: 'agent', with: { prompt: '   ' }, output: agentOutput } },
            { e: { call: 'tool', with: {} } },
            { f: { call: 'shell', with: {} } },
            { g: { call: 'http', with: {} } },
            { h: { call: 'evaluator', with: {} } },
            { i: { call: 'workflow', with: {} } },
            { j: { emit: { topic: 'x' } } },
            { k: { for: { each: 'item' }, do: [{ n: { set: { x: 1 } } }] } },
        ]));
        const found = codes(result);
        expect(found).toContain('call_unknown');
        expect(found).toContain('run_unknown');
        expect(found).toContain('step_no_operation');
        expect(found).toContain('with_missing_prompt');
        expect(found).toContain('with_missing_tool');
        expect(found).toContain('with_missing_command');
        expect(found).toContain('with_missing_url');
        expect(found).toContain('with_missing_target');
        expect(found).toContain('with_missing_workflow');
        expect(found).toContain('step_event_unsupported');
        expect(found).toContain('for_in_missing');
        expect(result.ok).toBe(false);
    });

    it('applies tool policy checks to with.tools', async () => {
        const result = await lintWorkflowDocument(doc([
            {
                agent: {
                    call: 'agent',
                    with: {
                        prompt: 'hi',
                        tools: ['read_file', 'run_workflow', 'write_file', 'not_a_tool'],
                    },
                    output: agentOutput,
                },
            },
            {
                evaluator: {
                    call: 'evaluator',
                    with: { target: 'out.md', tools: ['read_file', 'write_file'] },
                },
            },
        ]), { knownTools: ['read_file', 'list_files', 'write_file'] });
        const byCode = result.diagnostics.map((item) => `${item.code}:${item.path}`);
        expect(byCode.some((entry) => entry.startsWith('tool_forbidden'))).toBe(true);
        expect(byCode.some((entry) => entry.startsWith('tool_unknown'))).toBe(true);
        expect(byCode.some((entry) => entry.startsWith('tool_readonly'))).toBe(true);
        expect(result.ok).toBe(false); // agent 非空 tools 是设计期错误

        const invalid = await lintWorkflowDocument(doc([
            { agent: { call: 'agent', with: { prompt: 'hi', tools: 'read_file' }, output: agentOutput } },
        ]));
        expect(codes(invalid)).toContain('tools_invalid');
        expect(invalid.ok).toBe(false);
    });

    it('flags legacy 宾+动 tool names without blocking execution', async () => {
        const result = await lintWorkflowDocument(doc([
            {
                agent: {
                    call: 'agent',
                    with: { prompt: 'hi', tools: ['read_file', 'file_write'] },
                    output: agentOutput,
                },
            },
            { step: { call: 'tool', with: { tool: 'kg_attr_list' } } },
        ]), { knownTools: ['read_file', 'write_file', 'kg_list_attrs'] });

        const byCode = result.diagnostics.map((item) => item.code);
        expect(byCode).toContain('tool_deprecated');
        expect(byCode).not.toContain('tool_unknown');
        expect(result.ok).toBe(false); // agent 非空 tools 会阻止执行
        const message = result.diagnostics
            .filter((item) => item.code === 'tool_deprecated')
            .map((item) => item.message)
            .join(' ');
        expect(message).toContain('write_file');
        expect(message).toContain('kg_list_attrs');
    });

    it('validates output schema, secrets and duration configs', async () => {
        const result = await lintWorkflowDocument(doc([
            {
                extract: {
                    call: 'agent',
                    with: {
                        prompt: 'hi',
                        apiKey: 'sk-live-1234567890',
                    },
                    output: {
                        schema: {
                            type: 'str',
                            required: [1],
                            properties: 'nope',
                            anyOf: [],
                        },
                    },
                },
            },
            { waitTooLong: { wait: 'soon' } },
            {
                retry: {
                    try: [{ t: { set: { x: 1 } } }],
                    catch: { retry: { limit: -1, delay: 'later' }, do: [{ c: { set: { x: 2 } } }] },
                },
            },
            { timeout: { set: { x: 1 }, timeout: { after: 'never' } } },
        ]));
        const found = codes(result);
        expect(found).toContain('secret_literal');
        expect(found).toContain('output_schema_invalid');
        expect(found).toContain('wait_invalid');
        expect(found).toContain('retry_invalid');
        expect(found.filter((code) => code === 'output_schema_invalid').length).toBeGreaterThanOrEqual(3);
        expect(result.ok).toBe(false);
    });

    it('requires agent root-object output schema and rejects every non-empty tools declaration', async () => {
        const result = await lintWorkflowDocument(doc([
            { missing: { call: 'agent', with: { prompt: 'hi' } } },
            { scalar: { call: 'agent', with: { prompt: 'hi', tools: [] }, output: { schema: { type: 'string' } } } },
            { tools: { call: 'agent', with: { prompt: 'hi', tools: ['read_file'] }, output: agentOutput } },
            { valid: { call: 'agent', with: { prompt: 'hi', tools: [] }, output: agentOutput } },
        ]));
        expect(codes(result)).toContain('agent_output_schema_required');
        expect(codes(result)).toContain('agent_output_schema_root');
        expect(codes(result)).toContain('agent_tools_forbidden');
        expect(result.diagnostics.filter((item) => item.path.startsWith('/do/3/valid'))).toEqual([]);
    });

    it('deduplicates deep checks and resolves large step-reference graphs', async () => {
        const steps: Record<string, any>[] = [];
        for (let index = 0; index < 200; index += 1) {
            steps.push({
                [`step${index}`]: {
                    set: {
                        value: index === 0 ? 'seed' : `\${steps.step${index - 1}.output}`,
                    },
                },
            });
        }
        steps.push(
            { childA: { call: 'workflow', with: { name: 'child' } } },
            { childB: { call: 'workflow', with: { name: 'child' } } },
            { assetA: { call: 'shell', with: { command: 'pwsh -File .workflow/tools/shared.ps1' } } },
            { assetB: { call: 'shell', with: { command: 'pwsh -File .workflow/tools/shared.ps1' } } },
        );
        let subworkflowCalls = 0;
        let assetCalls = 0;
        const result = await lintWorkflowDocument(doc(steps), {
            deep: true,
            subworkflowExists: async (target) => {
                subworkflowCalls += 1;
                return target === 'child';
            },
            fileExists: async () => {
                assetCalls += 1;
                return true;
            },
        });
        expect(result.ok).toBe(true);
        expect(codes(result)).not.toContain('steps_ref_unknown');
        expect(subworkflowCalls).toBe(1);
        expect(assetCalls).toBe(1);
        expect(result.stepCount).toBe(204);
    });

    it('checks referenced .workflow assets in deep mode', async () => {
        const workflow = doc([
            {
                run: {
                    call: 'shell',
                    with: { command: 'pwsh -File .workflow/tools/missing.ps1' },
                },
            },
        ]);
        const shallow = await lintWorkflowDocument(workflow);
        expect(codes(shallow)).not.toContain('asset_missing');

        const deep = await lintWorkflowDocument(workflow, {
            deep: true,
            fileExists: async (relative) => relative === '.workflow/tools/missing.ps1' ? false : true,
        });
        expect(codes(deep)).toContain('asset_missing');
        expect(deep.ok).toBe(false);
    });

    it('supports code filtering and issue limits', async () => {
        const result = await lintWorkflowDocument(doc([
            { a: { call: 'bogus' } },
            { b: { call: 'agent', with: {}, output: agentOutput } },
        ]), { codes: ['with_missing_prompt'], maxIssues: 1 });
        expect(codes(result)).toEqual(['with_missing_prompt']);
    });
});
