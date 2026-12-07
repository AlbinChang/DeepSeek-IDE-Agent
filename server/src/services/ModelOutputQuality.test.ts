import { describe, expect, it } from 'vitest';
import {
    detectNaturalLanguageRepetition,
    ModelOutputQualityError,
} from '@/services/ModelOutputQuality.js';

describe('ModelOutputQuality', () => {
    it('detects the screenshot-style tail loop across whitespace and punctuation variants', () => {
        const input = {
            content: '',
            reasoning: '先检查请求参数。\n'
                + '执行凭证核实搜索。'.repeat(3)
                + '执行凭证 核实搜索，执行凭证\n核实搜索！'.repeat(4),
        };
        const diagnostic = detectNaturalLanguageRepetition(input);
        expect(diagnostic).toMatchObject({
            kind: 'natural_language_repetition',
            channel: 'reasoning',
            unitLength: 8,
            tail: true,
        });
        expect(diagnostic!.repetitions).toBeGreaterThanOrEqual(4);
        expect(diagnostic!.coverage).toBeGreaterThanOrEqual(0.65);
        expect(new ModelOutputQualityError(diagnostic!)).toMatchObject({
            name: 'ModelOutputQualityError',
            code: 'MODEL_OUTPUT_QUALITY_DEGENERATE',
        });
    });

    it('detects content tail loops but leaves short answers alone', () => {
        expect(detectNaturalLanguageRepetition({
            content: '正在读取配置并核对结果。'.repeat(6),
            reasoning: '',
        })?.channel).toBe('content');
        expect(detectNaturalLanguageRepetition({
            content: '好的，好的，马上处理。',
            reasoning: '',
        })).toBeNull();
    });

    it('does not flag normal Chinese lists, tables, or code blocks', () => {
        expect(detectNaturalLanguageRepetition({
            content: [
                '处理步骤如下：',
                '1. 读取配置并检查字段。',
                '2. 查询数据库并核对记录。',
                '3. 更新缓存并验证结果。',
                '4. 汇总变更并报告风险。',
                '',
                '| 项目 | 状态 |',
                '| --- | --- |',
                '| 检查 | 完成 |',
                '',
                '```ts',
                'const text = "执行凭证核实搜索。".repeat(20);',
                'console.log(text);',
                '```',
            ].join('\n'),
            reasoning: '',
        })).toBeNull();
    });

    it('accepts valid structured JSON and repeated-status lists', () => {
        const json = JSON.stringify({
            items: Array.from({ length: 6 }, () => ({ name: 'example', value: 1 })),
        });
        expect(detectNaturalLanguageRepetition({ content: json, reasoning: '' })).toBeNull();
        expect(detectNaturalLanguageRepetition({
            content: Array.from({ length: 6 }, () => '- 状态：待确认。').join('\n'),
            reasoning: '',
        })).toBeNull();
    });

    it('bounds scanning work for long non-repetitive output', () => {
        const long = Array.from({ length: 20_000 }, (_, index) => `第${index}项内容不同。`).join('\n');
        expect(detectNaturalLanguageRepetition({ content: long, reasoning: '' })).toBeNull();
    });
});
