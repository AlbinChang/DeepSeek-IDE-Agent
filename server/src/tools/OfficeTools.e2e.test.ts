import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OfficeTools } from '@/tools/OfficeTools.js';

/**
 * 真实二进制端到端用例（默认跳过）。
 * 本地验证：下载 officecli 后设置 OFFICECLI_PATH=<绝对路径> 再运行本文件；
 * CI 未提供二进制时自动跳过，避免每次测试都下载 33MB。
 */
const binary = process.env.OFFICECLI_PATH ?? '';
const enabled = !!binary && existsSync(binary);

describe.skipIf(!enabled)('office tools end-to-end (real officecli binary)', () => {
    let workspace: string;
    let tools: OfficeTools;

    beforeAll(async () => {
        workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'officecli-e2e-'));
        tools = new OfficeTools(workspace, {
            sessionId: 'office-cli-e2e',
            sessionDir: path.join(workspace, '.office-session'),
        });
    });

    afterAll(async () => {
        if (workspace) {
            await fs.rm(workspace, { recursive: true, force: true }).catch(() => undefined);
        }
    });

    it('pptx：创建 → 批量加页/文本 → 读大纲 → 校验', async () => {
        const edit = await tools.execute('office_edit', {
            file: 'deck.pptx',
            create: true,
            operations: [
                { command: 'add', parent: '/', type: 'slide' },
                { command: 'add', parent: '/slide[1]', type: 'shape', props: { text: '季度总结', x: '1cm', y: '1cm', width: '20cm', height: '3cm' } },
            ],
        });
        expect(edit).toContain('2/2 项成功');

        const outline = await tools.execute('office_read', { file: 'deck.pptx', mode: 'outline' });
        expect(outline).toContain('"totalSlides":1');

        const validate = await tools.execute('office_validate', { file: 'deck.pptx' });
        expect(validate).toContain('[ok] deck.pptx');
        expect(existsSync(path.join(workspace, 'deck.pptx'))).toBe(true);
    }, 120_000);

    it('docx：写入中文段落并回读，问题清单可解析', async () => {
        await tools.execute('office_edit', {
            file: 'report.docx',
            create: true,
            operations: [
                { command: 'add', parent: '/body', type: 'paragraph', props: { text: '季度总结报告', style: 'Heading1' } },
                { command: 'add', parent: '/body', type: 'paragraph', props: { text: '本季度营收同比增长 25%。' } },
            ],
        });

        const text = await tools.execute('office_read', { file: 'report.docx', mode: 'text' });
        expect(text).toContain('季度总结报告');
        expect(text).toContain('同比增长 25%');

        const issues = await tools.execute('office_read', { file: 'report.docx', mode: 'issues' });
        expect(issues).toContain('"count":1');
        expect(issues).toContain('first-line indent');
    }, 120_000);

    it('xlsx：公式引擎写入后可直接读回计算值', async () => {
        await tools.execute('office_edit', {
            file: 'book.xlsx',
            create: true,
            operations: [
                { command: 'set', path: '/Sheet1/A1', props: { value: '区域', bold: true } },
                { command: 'set', path: '/Sheet1/B2', props: { value: 120 } },
                { command: 'set', path: '/Sheet1/B3', props: { value: 90 } },
                { command: 'set', path: '/Sheet1/B4', props: { formula: 'SUM(B2:B3)' } },
            ],
        });

        const cell = await tools.execute('office_read', { file: 'book.xlsx', mode: 'element', path: '/Sheet1/B4' });
        expect(cell).toContain('"computedValue":"210"');
    }, 120_000);

    it('office_render 输出 PNG 到工作区', async () => {
        const rendered = await tools.execute('office_render', {
            file: 'deck.pptx',
            mode: 'screenshot',
            out: 'preview/deck.png',
        });
        expect(rendered).toContain('[ok]');
        expect(existsSync(path.join(workspace, 'preview', 'deck.png'))).toBe(true);
    }, 180_000);

    it('batch 失败时逐项回报并整体回滚', async () => {
        await expect(tools.execute('office_edit', {
            file: 'deck.pptx',
            operations: [
                { command: 'add', parent: '/', type: 'slide' },
                { command: 'set', path: '/slide[9]/shape[1]', props: { text: 'x' } },
            ],
        })).rejects.toThrow(/1\/2 项成功，已整体回滚/);

        const outline = await tools.execute('office_read', { file: 'deck.pptx', mode: 'outline' });
        expect(outline).toContain('"totalSlides":1');
    }, 120_000);

    it('office_help 返回属性参考与内置技能', async () => {
        const help = await tools.execute('office_help', { format: 'pptx', verb: 'set', element: 'shape' });
        expect(help).toContain('[help] officecli pptx set shape');
        expect(help.length).toBeGreaterThan(200);

        const skill = await tools.execute('office_help', { skill: 'pptx' });
        expect(skill).toContain('[skill] officecli:pptx');
        expect(skill).toContain('OfficeCLI');
    }, 120_000);

    it('office_render(html) 输出文件到工作区', async () => {
        const html = await tools.execute('office_render', { file: 'deck.pptx', mode: 'html', out: 'preview/deck.html' });
        expect(html).toContain('[ok]');
        expect(existsSync(path.join(workspace, 'preview', 'deck.html'))).toBe(true);
    }, 180_000);

    it('写入越界路径被工作区隔离拒绝', async () => {
        await expect(tools.execute('office_edit', {
            file: '../escape.docx',
            create: true,
        })).rejects.toThrow(/SECURITY_VIOLATION|工作区/);
    });
});
