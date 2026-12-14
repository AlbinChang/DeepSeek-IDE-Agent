import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LikeC4Tools } from '@/tools/LikeC4Tools.js';
import { toolOkFromStatus } from '@/tools/toolStatus.js';

const SOURCE = `specification { element system }
model { system api "API" }
views {
  view index { include * }
  view details { title "Details" include * }
}
`;

/** 合规模型：带 description、视图有 title。 */
const COMPLIANT = `specification { element system }
model {
  system api "API" {
    description "接口服务"
  }
}
views {
  view index {
    title "系统上下文"
    include *
  }
}
`;

const ENTERPRISE_RULES = {
  idPattern: '^[a-z][a-z0-9-]*$',
  requireDescription: ['system'],
  requiredViews: [{ idPattern: '^index$', minCount: 1, description: '至少一张上下文图' }],
  requireViewTitle: true,
};

describe('LikeC4Tools', () => {
    let root: string;
    const definitions = LikeC4Tools.getDefinitions();
    const byName = (name: string) => definitions.find((definition) => definition.name === name)!;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(tmpdir(), 'likec4-tools-'));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it('create 返回结构化 status/ok/views，并在有 UI 上下文时请求预览', async () => {
        const emit = vi.fn();
        const result = await byName('create_likec4_model').execute({ name: 'system', content: SOURCE }, {
            workspaceRoot: root,
            sessionId: 'session-a',
            emit,
        } as any) as any;

        expect(result.status).toBe('ok');
        expect(result.ok).toBe(true);
        expect(result.modelPath).toBe('.c4/system.c4');
        expect(result.text).toContain('.c4/system.c4');
        expect(result.views.map((view: any) => view.id)).toContain('index');
        // workflow 侧判据：status 能被统一词表识别
        expect(toolOkFromStatus(result.status)).toBe(true);
        expect(await fs.readFile(path.join(root, '.c4', 'system.c4'), 'utf8')).toContain('API');
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({
            type: 'annotation',
            method: 'likec4/preview',
            params: expect.objectContaining({ root, path: '.c4/system.c4', sessionId: 'session-a' }),
        }));
    });

    it('无 emit（workflow / 无 UI）时如实报告预览不可用，不谎报已打开', async () => {
        const result = await byName('create_likec4_model').execute({ name: 'wf', content: SOURCE }, {
            workspaceRoot: root,
            sessionId: 'workflow-run',
        } as any) as any;

        expect(result.status).toBe('ok');
        expect(result.previewOpened).toBe(false);
        expect(result.text).toContain('不支持弹窗');
        expect(result.text).toContain('export_likec4_svg');
    });

    it('open_likec4_preview：有 UI 时 ok，无 UI 时 status=unavailable', async () => {
        const open = byName('open_likec4_preview');
        const emit = vi.fn();
        const opened = await open.execute({}, { workspaceRoot: root, emit } as any) as any;
        expect(opened.status).toBe('ok');
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({ method: 'likec4/preview' }));

        const unavailable = await open.execute({}, { workspaceRoot: root } as any) as any;
        expect(unavailable.previewOpened).toBe(false);
        expect(unavailable.status).toBe('unavailable');
        // unavailable 属于未定态：workflow 不应因此判定失败
        expect(toolOkFromStatus(unavailable.status)).toBeUndefined();
    });

    it('导出 SVG/PNG 到 likec4-exports 且重复导出跳过未变文件', async () => {
        await byName('create_likec4_model').execute({ name: 'system', content: SOURCE }, { workspaceRoot: root, emit: vi.fn() } as any);

        const svgResult = await byName('export_likec4_svg').execute({}, { workspaceRoot: root } as any) as any;
        expect(svgResult.exportDir).toBe('likec4-exports/svg');
        expect(svgResult.files.map((file: any) => file.path)).toEqual([
            'likec4-exports/svg/index.svg',
            'likec4-exports/svg/details.svg',
        ]);
        const svg = await fs.readFile(path.join(root, 'likec4-exports', 'svg', 'index.svg'), 'utf8');
        expect(svg).toContain('<svg');
        expect(svg).toContain('API');

        const again = await byName('export_likec4_svg').execute({ viewId: 'index' }, { workspaceRoot: root } as any) as any;
        expect(again.files[0].skipped).toBe(true);

        const pngResult = await byName('export_likec4_png').execute({ viewId: 'index' }, { workspaceRoot: root } as any) as any;
        expect(pngResult.files[0].path).toBe('likec4-exports/png/index.png');
        const png = await fs.readFile(path.join(root, 'likec4-exports', 'png', 'index.png'));
        expect(png.subarray(1, 4).toString()).toBe('PNG');
        expect(png.length).toBeGreaterThan(1000);

        const pngAgain = await byName('export_likec4_png').execute({ viewId: 'index' }, { workspaceRoot: root } as any) as any;
        expect(pngAgain.files[0].skipped).toBe(true);

        await byName('update_likec4_model').execute({
            path: 'system',
            content: SOURCE.replace('system api "API"', 'system api "API Updated"').replace('include *', 'title "Updated View" include *'),
        }, { workspaceRoot: root } as any);
        const updatedSvg = await byName('export_likec4_svg').execute({ viewId: 'index' }, { workspaceRoot: root } as any) as any;
        expect(updatedSvg.files[0].skipped).toBeUndefined();
        const updatedContent = await fs.readFile(path.join(root, 'likec4-exports', 'svg', 'index.svg'), 'utf8');
        expect(updatedContent).toContain('API Updated');
    });

    it('拒绝未知视图与非法模型', async () => {
        await byName('create_likec4_model').execute({ name: 'system', content: SOURCE }, { workspaceRoot: root, emit: vi.fn() } as any);
        await expect(byName('export_likec4_svg').execute({ viewId: 'missing' }, { workspaceRoot: root } as any))
            .rejects.toThrow(/视图不存在/);

        await byName('create_likec4_model').execute({ name: 'broken', content: 'invalid model text' }, { workspaceRoot: root, emit: vi.fn() } as any);
        await expect(byName('export_likec4_svg').execute({}, { workspaceRoot: root } as any)).rejects.toThrow(/已停止导出/);
    });

    it('validate 对坏模型返回 status=error（workflow 据此停止）', async () => {
        await byName('create_likec4_model').execute({ name: 'bad', content: 'invalid model text' }, { workspaceRoot: root, emit: vi.fn() } as any);
        const result = await byName('validate_likec4_model').execute({}, { workspaceRoot: root } as any) as any;

        expect(result.status).toBe('error');
        expect(result.ok).toBe(false);
        expect(toolOkFromStatus(result.status)).toBe(false);
        expect(result.text).toContain('error(s)');
        expect(result.errorCount).toBeGreaterThan(0);
    });

    it('check_likec4_rules：无规则时给出骨架而不是报错', async () => {
        await byName('create_likec4_model').execute({ name: 'system', content: COMPLIANT }, { workspaceRoot: root, emit: vi.fn() } as any);
        const result = await byName('check_likec4_rules').execute({}, { workspaceRoot: root } as any) as any;

        expect(result.status).toBe('no-rules');
        expect(result.ok).toBe(true);
        expect(result.sample).toBeTruthy();
        expect(result.text).toContain('尚未配置企业规则');
    });

    it('check_likec4_rules：传 rules+write 落盘，并按规范检出缺失描述', async () => {
        await byName('create_likec4_model').execute({ name: 'system', content: SOURCE }, { workspaceRoot: root, emit: vi.fn() } as any);
        const result = await byName('check_likec4_rules').execute(
            { rules: ENTERPRISE_RULES, write: true },
            { workspaceRoot: root } as any,
        ) as any;

        expect(result.status).toBe('error');
        expect(result.rulesFile).toBe('.c4/likec4.rules.json');
        expect(result.issues.some((issue: any) => issue.rule === 'require-description')).toBe(true);
        expect(toolOkFromStatus(result.status)).toBe(false);
        const saved = JSON.parse(await fs.readFile(path.join(root, '.c4', 'likec4.rules.json'), 'utf8'));
        expect(saved.requireDescription).toEqual(['system']);
    });

    it('check_likec4_rules：合规模型返回 ok，且能读回已落盘规则', async () => {
        await byName('create_likec4_model').execute({ name: 'system', content: COMPLIANT }, { workspaceRoot: root, emit: vi.fn() } as any);
        await byName('check_likec4_rules').execute({ rules: ENTERPRISE_RULES, write: true }, { workspaceRoot: root } as any);

        const reread = await byName('check_likec4_rules').execute({}, { workspaceRoot: root } as any) as any;
        expect(reread.status).toBe('ok');
        expect(reread.errorCount).toBe(0);
        expect(reread.checked.elements).toBeGreaterThan(0);
        expect(reread.text).toContain('符合企业规范');
    });

    it('list_likec4_views 只列清单（与 validate 区分）', async () => {
        await byName('create_likec4_model').execute({ name: 'system', content: SOURCE }, { workspaceRoot: root, emit: vi.fn() } as any);
        const result = await byName('list_likec4_views').execute({}, { workspaceRoot: root } as any) as any;

        expect(result.views.map((view: any) => view.id)).toEqual(['index', 'details']);
        expect(result.text).toContain('2 个视图');
        expect(result.text).not.toContain('error(s)');
    });

    it('list_likec4_templates 能发现企业样例图并带出用途注释', async () => {
        const templatesDir = path.join(root, '.c4', 'templates');
        await fs.mkdir(templatesDir, { recursive: true });
        await fs.writeFile(path.join(templatesDir, 'bank.c4'), `// 用途: 银行核心系统分层样例\n${COMPLIANT}`, 'utf8');

        const result = await byName('list_likec4_templates').execute({}, { workspaceRoot: root } as any) as any;
        expect(result.templates).toHaveLength(1);
        expect(result.templates[0]).toMatchObject({ name: 'bank', relativePath: '.c4/templates/bank.c4' });
        expect(result.templates[0].hint).toContain('银行核心系统');
        expect(result.text).toContain('样例图');
    });
});