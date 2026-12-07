import { describe, expect, it } from 'vitest';
import { rollbackCommittedAttempt, rollbackPendingAttempt } from '@/hooks/agentAttemptRollback';

describe('agentAttemptRollback', () => {
    it('rolls back pending and committed output for one attempt only', () => {
        const pending = [
            { kind: 'text', content: '旧回答', turn: 1 },
            { kind: 'reasoning', content: '坏推理', turn: 2 },
            { kind: 'text', content: '坏正文', turn: 2 },
            { kind: 'annotation', content: '工具注释' },
        ];
        expect(rollbackPendingAttempt(pending, 2)).toEqual([
            { kind: 'text', content: '旧回答', turn: 1 },
            { kind: 'annotation', content: '工具注释' },
        ]);

        const message = {
            content: '保留旧回答坏正文',
            parts: [
                { type: 'text', content: '保留', turn: 1 },
                { type: 'reasoning', content: '坏推理', turn: 2 },
                { type: 'annotation', content: '工具注释' },
                { type: 'text', content: '旧回答', turn: 1 },
                { type: 'text', content: '坏正文', turn: 2 },
            ],
        };
        expect(rollbackCommittedAttempt(message, 2)).toMatchObject({
            content: '保留旧回答',
            parts: [
                { type: 'text', content: '保留', turn: 1 },
                { type: 'annotation', content: '工具注释' },
                { type: 'text', content: '旧回答', turn: 1 },
            ],
        });
    });

    it('distinguishes a repeated phrase in one attempt from legitimate cross-attempt text', () => {
        const message = {
            content: '执行凭证核实搜索。执行凭证核实搜索。',
            parts: [
                { type: 'text', content: '执行凭证核实搜索。', turn: 10 },
                { type: 'text', content: '执行凭证核实搜索。', turn: 11 },
            ],
        };
        expect(rollbackCommittedAttempt(message, 10)).toMatchObject({
            content: '执行凭证核实搜索。',
            parts: [{ type: 'text', content: '执行凭证核实搜索。', turn: 11 }],
        });
    });

    it('is idempotent and leaves unrelated messages unchanged', () => {
        const message = { content: '正常', parts: [{ type: 'text', content: '正常', turn: 1 }] };
        expect(rollbackCommittedAttempt(message, 99)).toBe(message);
    });
});
