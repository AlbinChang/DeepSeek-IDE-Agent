import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LikeC4Tools } from '@/tools/LikeC4Tools.js';

const SOURCE = `specification { element system }
model { system api "API" }
views {
  view index { include * }
  view details { title "Details" include * }
}
`;

describe('LikeC4Tools', () => {
    let root: string;
    const definitions = LikeC4Tools.getDefinitions();

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(tmpdir(), 'likec4-tools-'));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it('creates .c4 assets and emits the preview request', async () => {
        const create = definitions.find((definition) => definition.name === 'create_likec4_model')!;
        const emit = vi.fn();
        const result = await create.execute({ name: 'system', content: SOURCE }, {
            workspaceRoot: root,
            sessionId: 'session-a',
            emit,
        });

        expect(result).toContain('.c4/system.c4');
        expect(result).toContain('index');
        expect(await fs.readFile(path.join(root, '.c4', 'system.c4'), 'utf8')).toContain('API');
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({
            type: 'annotation',
            method: 'likec4/preview',
            params: expect.objectContaining({ root, path: '.c4/system.c4', sessionId: 'session-a' }),
        }));
    });

    it('open_likec4_preview does not require an existing model', async () => {
        const open = definitions.find((definition) => definition.name === 'open_likec4_preview')!;
        const emit = vi.fn();
        await open.execute({}, { workspaceRoot: root, emit });
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({ method: 'likec4/preview' }));
    });

    it('exports valid SVG and PNG assets, with optional view selection and idempotent overwrite', async () => {
        const create = definitions.find((definition) => definition.name === 'create_likec4_model')!;
        await create.execute({ name: 'system', content: SOURCE }, { workspaceRoot: root, emit: vi.fn() });
        const exportSvg = definitions.find((definition) => definition.name === 'export_likec4_svg')!;
        const exportPng = definitions.find((definition) => definition.name === 'export_likec4_png')!;

        const svgResult = await exportSvg.execute({}, { workspaceRoot: root });
        expect(svgResult).toContain('.c4/exports/svg/index.svg');
        expect(svgResult).toContain('.c4/exports/svg/details.svg');
        const svg = await fs.readFile(path.join(root, '.c4', 'exports', 'svg', 'index.svg'), 'utf8');
        expect(svg).toContain('<svg');
        expect(svg).toContain('API');
        expect(await fs.readFile(path.join(root, '.c4', 'exports', 'svg', 'details.svg'), 'utf8')).toContain('<svg');
        await exportSvg.execute({ viewId: 'index' }, { workspaceRoot: root });

        const pngResult = await exportPng.execute({ viewId: 'index' }, { workspaceRoot: root });
        expect(pngResult).toContain('.c4/exports/png/index.png');
        const png = await fs.readFile(path.join(root, '.c4', 'exports', 'png', 'index.png'));
        expect(png.subarray(1, 4).toString()).toBe('PNG');
        expect(png.length).toBeGreaterThan(1000);
    });

    it('rejects unknown views and refuses to export invalid models', async () => {
        const create = definitions.find((definition) => definition.name === 'create_likec4_model')!;
        const exportSvg = definitions.find((definition) => definition.name === 'export_likec4_svg')!;
        await create.execute({ name: 'system', content: SOURCE }, { workspaceRoot: root, emit: vi.fn() });
        await expect(exportSvg.execute({ viewId: 'missing' }, { workspaceRoot: root }))
            .rejects.toThrow(/视图不存在/);

        await create.execute({ name: 'broken', content: 'invalid model text' }, { workspaceRoot: root, emit: vi.fn() });
        await expect(exportSvg.execute({}, { workspaceRoot: root })).rejects.toThrow(/已停止导出/);
    });

    it('validate_likec4_model reports parser errors', async () => {
        const create = definitions.find((definition) => definition.name === 'create_likec4_model')!;
        await create.execute({ name: 'bad', content: 'invalid model text' }, { workspaceRoot: root, emit: vi.fn() });
        const validate = definitions.find((definition) => definition.name === 'validate_likec4_model')!;
        const result = await validate.execute({}, { workspaceRoot: root });
        expect(result).toContain('error(s)');
    });
});
