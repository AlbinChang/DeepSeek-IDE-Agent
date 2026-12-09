import { describe, expect, it } from 'vitest';
import {
    assertOfficeFile,
    buildOfficeReadArgs,
    buildOfficeSystemPrompt,
    extractInstructionText,
    formatOfficeEditResult,
    formatOfficeSchemaErrors,
    mentionsOfficeTask,
    normalizeOfficeOperations,
} from '@/tools/OfficeTools.js';

describe('office 文件类型守卫', () => {
    it('只接受 docx/xlsx/pptx', () => {
        expect(assertOfficeFile('reports/q4.pptx')).toBe('reports/q4.pptx');
        expect(assertOfficeFile('a.DOCX')).toBe('a.DOCX');
        expect(() => assertOfficeFile('a.doc')).toThrow(/只处理/);
        expect(() => assertOfficeFile('a.txt')).toThrow(/只处理/);
        expect(() => assertOfficeFile('')).toThrow(/缺少 file/);
    });
});

describe('office_read 参数构造', () => {
    it('text 模式带上范围与列过滤，且不解析 JSON', () => {
        const built = buildOfficeReadArgs({
            file: 'book.xlsx',
            mode: 'text',
            range: 'Sheet1!A1:C3',
            start: 2,
            end: 10,
            maxLines: 50,
            columns: 'A,B',
        });
        expect(built.json).toBe(false);
        expect(built.args).toEqual([
            'view', 'book.xlsx', 'text',
            '--range', 'Sheet1!A1:C3',
            '--start', '2',
            '--end', '10',
            '--max-lines', '50',
            '--cols', 'A,B',
        ]);
    });

    it('element / query / issues / dump 各自映射到正确的子命令', () => {
        expect(buildOfficeReadArgs({ file: 'd.pptx', mode: 'element', path: '/slide[1]/shape[2]', depth: 2 }).args)
            .toEqual(['get', 'd.pptx', '/slide[1]/shape[2]', '--json', '--depth', '2']);
        expect(buildOfficeReadArgs({ file: 'a.docx', mode: 'query', selector: 'paragraph:has(text="预算")' }).args)
            .toEqual(['query', 'a.docx', 'paragraph:has(text="预算")', '--json']);
        expect(buildOfficeReadArgs({ file: 'a.docx', mode: 'issues', issueType: 'format', limit: 5 }).args)
            .toEqual(['view', 'a.docx', 'issues', '--json', '--type', 'format', '--limit', '5']);
        expect(buildOfficeReadArgs({ file: 'd.pptx', mode: 'dump', path: '/slide[1]' }).args)
            .toEqual(['dump', 'd.pptx', '/slide[1]', '--json']);
    });

    it('默认模式为 outline，缺失必填参数时明确报错', () => {
        expect(buildOfficeReadArgs({ file: 'd.pptx' }).args).toEqual(['view', 'd.pptx', 'outline', '--json']);
        expect(() => buildOfficeReadArgs({ file: 'd.pptx', mode: 'element' })).toThrow(/需要 path/);
        expect(() => buildOfficeReadArgs({ file: 'd.pptx', mode: 'query' })).toThrow(/需要 selector/);
        expect(() => buildOfficeReadArgs({ file: 'd.pptx', mode: 'nope' })).toThrow(/未知 mode/);
    });

    it('分页别名归一：offset/count 在 text 模式下不再被静默忽略', () => {
        const built = buildOfficeReadArgs({ file: 'a.docx', mode: 'text', offset: 40, count: 12 });
        expect(built.args).toEqual(['view', 'a.docx', 'text', '--start', '40', '--max-lines', '12']);
        expect(built.aliases).toEqual(['offset→start', 'count→maxLines']);
    });

    it('分页别名归一：maxLines/count 在 issues 模式下映射到 limit', () => {
        expect(buildOfficeReadArgs({ file: 'a.docx', mode: 'issues', maxLines: 7 }).args)
            .toEqual(['view', 'a.docx', 'issues', '--json', '--limit', '7']);
        expect(buildOfficeReadArgs({ file: 'a.docx', mode: 'issues', count: 9 }).args)
            .toEqual(['view', 'a.docx', 'issues', '--json', '--limit', '9']);
    });

    it('规范参数优先于别名，且不产生额外 alias 标记', () => {
        const built = buildOfficeReadArgs({ file: 'a.docx', mode: 'text', start: 3, offset: 99, limit: 5, maxLines: 8 });
        expect(built.args).toEqual(['view', 'a.docx', 'text', '--start', '3', '--max-lines', '8']);
        expect(built.aliases).toEqual([]);
    });
});

describe('office_edit batch 归一化', () => {
    it('接受 op 别名并统一为 command', () => {
        const ops = normalizeOfficeOperations([
            { op: 'Add', parent: '/', type: 'slide' },
            { command: 'set', path: '/slide[1]/shape[1]', props: { bold: true, text: '标题' } },
        ]);
        expect(ops[0]).toEqual({ command: 'add', parent: '/', type: 'slide' });
        expect(ops[1]).toMatchObject({ command: 'set', path: '/slide[1]/shape[1]' });
    });

    it('布尔属性转字符串，数字保持原样，剔除 op 字段', () => {
        const [op] = normalizeOfficeOperations([
            { op: 'set', path: '/Sheet1/B2', props: { value: 120, bold: false, note: null } },
        ]);
        expect(op.command).toBe('set');
        expect(op.op).toBeUndefined();
        expect(op.props).toEqual({ value: 120, bold: 'false', note: '' });
    });

    it('拒绝空数组与非法命令', () => {
        expect(() => normalizeOfficeOperations([])).toThrow(/非空数组/);
        expect(() => normalizeOfficeOperations([{ command: 'delete' }])).toThrow(/command 必须是/);
        expect(() => normalizeOfficeOperations(['add'])).toThrow(/必须是对象/);
    });
});

describe('batch 结果渲染', () => {
    it('汇总逐项结果与 warnings', () => {
        const text = formatOfficeEditResult({
            ok: true,
            exitCode: 0,
            durationMs: 123,
            data: {
                results: [
                    { index: 0, success: true, output: 'Added shape at /slide[1]/shape[@id=1]', warnings: [{ message: 'font fallback' }] },
                    { index: 1, success: false, error: 'invalid_value' },
                ],
                summary: { total: 2, succeeded: 1, failed: 1, skipped: 0 },
            },
        }, 'deck.pptx');
        expect(text).toContain('1/2 项成功');
        expect(text).toContain('#0 ✓ Added shape');
        expect(text).toContain('⚠ font fallback');
        expect(text).toContain('#1 ✗ invalid_value');
    });

    it('失败批次标注整体回滚并附错误码', () => {
        const text = formatOfficeEditResult({
            ok: false,
            exitCode: 1,
            durationMs: 88,
            data: {
                results: [
                    { index: 0, success: true, output: 'Added slide at /slide[1]' },
                    { index: 1, success: false, error: 'Slide 9 not found (total: 1)', code: 'not_found' },
                ],
                summary: { total: 2, succeeded: 1, failed: 1, skipped: 0, atomicRolledBack: true },
            },
            error: { code: 'not_found', message: 'Slide 9 not found (total: 1)' },
        }, 'deck.pptx');
        expect(text).toContain('[fail] deck.pptx');
        expect(text).toContain('已整体回滚');
        expect(text).toContain('[not_found] Slide 9 not found');
    });
});

describe('office_validate schema 错误渲染', () => {
    it('透出类型、原因、节点路径和 part，并按 limit 截断', () => {
        const lines = formatOfficeSchemaErrors({
            ok: false,
            exitCode: 1,
            durationMs: 10,
            data: {
                errorCount: 2,
                errors: [
                    {
                        type: 'Schema',
                        description: 'unexpected child element',
                        path: '/w:styles[1]/w:style[36]',
                        part: '/word/styles.xml',
                    },
                    { type: 'Schema', description: 'second error', path: '/w:styles[2]' },
                ],
            },
            error: { code: 'officecli_error', message: 'Validation failed' },
        }, 1);
        expect(lines[0]).toBe('Schema 错误 2 项（展示前 1 项）');
        expect(lines[1]).toContain('[Schema] unexpected child element');
        expect(lines[1]).toContain('path=/w:styles[1]/w:style[36]');
        expect(lines[1]).toContain('part=/word/styles.xml');
        expect(lines).toHaveLength(2);
    });

    it('成功结果或无 errors 的旧版 CLI 不产生空错误段', () => {
        expect(formatOfficeSchemaErrors({ ok: true, exitCode: 0, durationMs: 1, data: 'ok' })).toEqual([]);
        expect(formatOfficeSchemaErrors({ ok: false, exitCode: 1, durationMs: 1, data: {} })).toEqual([]);
    });
});

describe('Office 任务识别与提示词', () => {
    it('多模态指令提取纯文本', () => {
        expect(extractInstructionText('生成 pptx')).toBe('生成 pptx');
        expect(extractInstructionText([{ type: 'text', text: '做一份表格' }, '补充说明'])).toBe('做一份表格\n补充说明');
    });

    it('只对强信号预热下载', () => {
        expect(mentionsOfficeTask('把这个 docx 改一下')).toBe(true);
        expect(mentionsOfficeTask('导出一份 Excel 报表')).toBe(true);
        expect(mentionsOfficeTask('做几页幻灯片')).toBe(true);
        expect(mentionsOfficeTask('写一篇 Markdown 技术文档')).toBe(false);
        expect(mentionsOfficeTask('重构 AgentService')).toBe(false);
    });

    it('系统提示词包含工具、禁令与路径规范', () => {
        const prompt = buildOfficeSystemPrompt();
        expect(prompt).toContain('office_read');
        expect(prompt).toContain('禁止 `read_file`');
        expect(prompt).toContain('/Sheet1/A1');
        expect(prompt).toContain('office_validate');
    });
});
