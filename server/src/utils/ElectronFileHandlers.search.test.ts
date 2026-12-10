import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { IpcMain } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('../../../electron/src/main/index.js', () => ({ PROJECT_ROOT: process.cwd() }));

import { registerFileIpc } from '../../../electron/src/main/ipc/file-handlers.js';
import { resolveRipgrepBinary } from '@/utils/RipgrepSearch.js';

const binaryAvailable = resolveRipgrepBinary() !== null;
const previousDisableFlag = process.env.DUMATE_RIPGREP_DISABLE;

beforeAll(() => {
    delete process.env.DUMATE_RIPGREP_DISABLE;
});
afterAll(() => {
    if (previousDisableFlag === undefined) delete process.env.DUMATE_RIPGREP_DISABLE;
    else process.env.DUMATE_RIPGREP_DISABLE = previousDisableFlag;
});

type IpcHandler = (event: unknown, params: any) => Promise<any>;

describe.skipIf(!binaryAvailable)('file:search —— 搜索面板底层走 ripgrep', () => {
    let workspaceRoot: string;
    let handlers: Map<string, IpcHandler>;

    const search = (params: Record<string, unknown>) => {
        const handler = handlers.get('file:search');
        expect(handler).toBeDefined();
        return handler!({}, params);
    };

    const seed = async (relative: string, content: string | Buffer) => {
        const absolute = path.join(workspaceRoot, relative);
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, content);
    };

    beforeEach(async () => {
        workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'file-search-ipc-'));
        handlers = new Map();
        const ipcMain = {
            handle(channel: string, handler: IpcHandler) {
                handlers.set(channel, handler);
            },
        } as unknown as IpcMain;
        registerFileIpc(ipcMain);
        delete process.env.DUMATE_RIPGREP_DISABLE;
    });

    afterEach(async () => {
        delete process.env.DUMATE_RIPGREP_DISABLE;
        await fs.rm(workspaceRoot, { recursive: true, force: true });
    });

    it('文件名命中优先：line=0 且内容带 [文件名匹配] 前缀、返回绝对路径', async () => {
        await seed('src/report-generator.ts', 'export const x = 1;\n');
        await seed('src/other.ts', 'no hit\n');

        const result = await search({ pattern: 'report-generator', root: workspaceRoot });

        expect(result.success).toBe(true);
        const hit = result.results.find((entry: any) => entry.path.endsWith('report-generator.ts'));
        expect(hit).toBeDefined();
        expect(hit.line).toBe(0);
        expect(hit.content).toBe('[文件名匹配] report-generator.ts');
        expect(path.isAbsolute(hit.path)).toBe(true);
    });

    it('内容命中：返回 1-based 行号与该行去空格后的前 200 字', async () => {
        await seed('docs/notes.md', 'alpha\n   需求关键字：检索面板   \nomega\n');
        await seed('docs/more.md', '需求关键字 也在这一行\n');

        const result = await search({ pattern: '需求关键字', root: workspaceRoot });

        expect(result.success).toBe(true);
        const notes = result.results.find((entry: any) => entry.path.endsWith('notes.md'));
        expect(notes).toBeDefined();
        expect(notes.line).toBe(2);
        expect(notes.content).toBe('需求关键字：检索面板');
        // 每个文件只记首个命中行
        expect(result.results.filter((entry: any) => entry.path.endsWith('more.md')).length).toBe(1);
    });

    it('跳过依赖/构建/锁文件，但保留 .workflow 等任务目录', async () => {
        for (const relative of [
            'node_modules/pkg/index.js',
            'dist/out/app.js',
            'pnpm-lock.yaml',
            'package-lock.json',
            'src/app.ts',
            '.workflow/demo/flow.yaml',
        ]) {
            await seed(relative, 'PANEL_TOKEN here\n');
        }

        const result = await search({ pattern: 'PANEL_TOKEN', root: workspaceRoot, maxResults: 50 });
        const suffixes = result.results.map((entry: any) => path.relative(workspaceRoot, entry.path).replace(/\\/g, '/'));

        expect(result.success).toBe(true);
        expect(suffixes).toContain('src/app.ts');
        expect(suffixes).toContain('.workflow/demo/flow.yaml');
        for (const blocked of ['node_modules/pkg/index.js', 'dist/out/app.js', 'pnpm-lock.yaml', 'package-lock.json']) {
            expect(suffixes).not.toContain(blocked);
        }
    });

    it('maxResults 上限与单字符查询（只做文件名匹配）行为保持', async () => {
        await seed('a/sheep-a.txt', 'SHEEP_SIGNAL\n');
        await seed('b/sheep-b.txt', 'SHEEP_SIGNAL\n');

        const capped = await search({ pattern: 'SHEEP_SIGNAL', root: workspaceRoot, maxResults: 1 });
        expect(capped.success).toBe(true);
        expect(capped.results.length).toBe(1);

        const singleChar = await search({ pattern: 'a', root: workspaceRoot, maxResults: 20 });
        expect(singleChar.success).toBe(true);
        for (const entry of singleChar.results) {
            expect(entry.line === 0 || typeof entry.line === 'number').toBe(true);
            expect(path.basename(entry.path).toLowerCase().includes('a')).toBe(true);
        }
    });

    it('二进制/NUL 文件不出现在内容命中里', async () => {
        await seed('binary.dat', Buffer.concat([Buffer.from('PANEL_TOKEN\0', 'binary'), Buffer.from([0, 2])]));
        await seed('src/plain.ts', 'PANEL_TOKEN ok\n');

        const result = await search({ pattern: 'PANEL_TOKEN', root: workspaceRoot });
        const suffixes = result.results.map((entry: any) => path.relative(workspaceRoot, entry.path).replace(/\\/g, '/'));

        expect(suffixes).toContain('src/plain.ts');
        expect(suffixes).not.toContain('binary.dat');
    });

    it('ripgrep 通道与 JS 回退通道结果一致（仅顺序可能不同）', async () => {
        for (const relative of [
            'src/alpha.ts',
            'src/beta.ts',
            'docs/gamma.md',
            '.workflow/x/flow.yaml',
            'node_modules/pkg/index.js',
            'dist/bundle.js',
        ]) {
            await seed(relative, 'PARITY_TOKEN for panel\n');
        }

        delete process.env.DUMATE_RIPGREP_DISABLE;
        const viaRipgrep = await search({ pattern: 'PARITY_TOKEN', root: workspaceRoot, maxResults: 50 });
        process.env.DUMATE_RIPGREP_DISABLE = '1';
        const viaJs = await search({ pattern: 'PARITY_TOKEN', root: workspaceRoot, maxResults: 50 });
        delete process.env.DUMATE_RIPGREP_DISABLE;

        const normalize = (payload: any) => payload.results
            .map((entry: any) => `${path.relative(workspaceRoot, entry.path).replace(/\\/g, '/')}:${entry.line}:${entry.content}`)
            .sort();

        expect(viaRipgrep.success).toBe(true);
        expect(viaJs.success).toBe(true);
        expect(normalize(viaRipgrep)).toEqual(normalize(viaJs));
    });

    it('空 pattern 直接返回空结果，不启动扫描', async () => {
        await seed('src/app.ts', 'anything\n');
        const result = await search({ pattern: '   ', root: workspaceRoot });
        expect(result).toEqual({ success: true, results: [] });
    });
});