import { describe, expect, it } from 'vitest';

import { buildCheckpoint, prepareWorkflowInputs } from '@/workflow/engineUtils.js';
import type { WorkflowDefinition } from '@/workflow/types.js';

const createDefinition = (): WorkflowDefinition => ({
    summary: {
        name: 'demo',
        path: '.workflow/demo.workflow.yaml',
        inputs: [
            { name: 'mode', default: 'fast' },
            { name: 'name', required: true },
        ],
        stepCount: 1,
    },
    document: {
        document: {
            input: {
                schema: {
                    type: 'object',
                    required: ['name'],
                    additionalProperties: false,
                    properties: {
                        name: { type: 'string', minLength: 2 },
                        count: { type: 'integer', minimum: 1 },
                        mode: { enum: ['fast', 'safe'] },
                    },
                },
            },
        },
    },
    steps: [{ done: { set: { ok: true } } }],
    yaml: '',
    validation: { ok: true, issues: [], validator: 'builtin' },
});

describe('prepareWorkflowInputs', () => {
    it('applies defaults before validating the complete input schema', () => {
        expect(prepareWorkflowInputs(createDefinition(), { name: 'Ada', count: 2 })).toEqual({
            ok: true,
            inputs: { name: 'Ada', count: 2, mode: 'fast' },
        });
    });

    it('returns schema validation issues in the existing result style', () => {
        const invalidType = prepareWorkflowInputs(createDefinition(), { name: 'Ada', count: 0 });
        expect(invalidType).toEqual({
            ok: false,
            error: 'Workflow inputs do not match document.input.schema: /count 不能小于 1',
        });

        const additional = prepareWorkflowInputs(createDefinition(), { name: 'Ada', extra: true });
        expect(additional.ok).toBe(false);
        if (!additional.ok) expect(additional.error).toContain('/extra 不允许的额外字段');
    });

    it('preserves the existing required-input error', () => {
        expect(prepareWorkflowInputs(createDefinition(), {})).toEqual({
            ok: false,
            error: 'Missing required input: name',
        });
    });
});

describe('buildCheckpoint', () => {
    it('marks sanitized context unsafe for every resume path, not only nested replay', () => {
        const checkpoint = buildCheckpoint(1, { password: 'plain-password' }, [], 4096);
        expect(checkpoint.resumeError).toContain('无法安全恢复');
        expect(buildCheckpoint(1, { count: 1 }, [], 4096).resumeError).toBeUndefined();
    });

    it('treats tolerated failures as completed so resume cannot repeat side effects', () => {
        const checkpoint = buildCheckpoint(2, {}, [
            { path: '/do/0/sensitive', name: 'sensitive', status: 'failed', attempts: 1, tolerated: true },
            { path: '/do/1/done', name: 'done', status: 'succeeded', attempts: 1 },
            { path: '/do/2/pending', name: 'pending', status: 'pending', attempts: 0 },
        ], 4096);
        expect(checkpoint.completedPaths).toEqual(['/do/0/sensitive', '/do/1/done']);
    });
});
