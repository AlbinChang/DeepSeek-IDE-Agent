import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    buildSkipGlobs,
    compareSearchPaths,
    isRipgrepDisabled,
    listFilesWithRipgrep,
    normalizeLineNumbers,
    resetRipgrepBinaryCache,
    resolveRipgrepBinary,
    searchContentsWithRipgrep,
} from '@/utils/RipgrepSearch.js';
import { SEARCH_SKIP_DIRS } from '@/utils/IgnorePaths.js';

const binary = resolveRipgrepBinary();
const binaryAvailable = binary !== null;

type Fixture = {
    root: string;
    cleanup: () => Promise<void>;
};

async function createFixture(): Promise<Fixture> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ripgrep-engine-'));
    const write = async (relative: string, content: string | Buffer) => {
        const absolute = path.join(root, relative);
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, content);
    };

    await write('src/app.ts', 'const token = "SEARCH_TOKEN";\nexport default token;\n');
    await write('src/other.ts', 'nothing here\n');
    await write('docs/guide.md', 'intro\nSEARCH_TOKEN 说明\noutro\n');
    await write('node_modules/pkg/index.js', 'SEARCH_TOKEN in deps\n');
    await write('dist/bundle.js', 'SEARCH_TOKEN in build output\n');
    await write('.workflow/demo/flow.yaml', 'name: SEARCH_TOKEN\n');
    await write('.memory/session.json', '{"token":"SEARCH_TOKEN"}\n');
    await write('binary.dat', Buffer.concat([Buffer.from('SEARCH_TOKEN\0', 'binary'), Buffer.from([0x00, 0x01])]));
    await write('gbk.txt', Buffer.from('\xd5\xd2\xb5\xbd\xc4\xda\xc8\xdd SEARCH_TOKEN\n', 'binary'));
    await write('crlf.txt', 'line one\r\nSEARCH_TOKEN tail\r\nline three\r\n');

    return {
        root,
        cleanup: async () => {
            await fs.rm(root, { recursive: true, force: true });
        },
    };
}

const skipGlobs = () => buildSkipGlobs(SEARCH_SKIP_DIRS);

describe.skipIf(!binaryAvailable)('RipgrepSearch engine', () => {
    const fixtures: Fixture[] = [];

    const fixture = async () => {
        const created = await createFixture();
        fixtures.push(created);
        return created;
    };

    afterEach(async () => {
        await Promise.all(fixtures.splice(0).map((item) => item.cleanup()));
    });

    it('resolves a real ripgrep executable instead of a shell wrapper', () => {
        const info = resolveRipgrepBinary();
        expect(info).not.toBeNull();
        expect(info!.path.toLowerCase()).toMatch(/rg(\.exe)?$/);
        expect(['env', 'packaged', 'repo', 'node_modules', 'path']).toContain(info!.source);
    });

    it('skips dependency/build dirs but keeps workspace dot dirs', async () => {
        const { root } = await fixture();
        const outcome = await searchContentsWithRipgrep({
            root,
            query: 'SEARCH_TOKEN',
            regex: false,
            caseSensitive: false,
            negativeGlobs: skipGlobs(),
        });

        expect(outcome).not.toBeNull();
        const files = [...outcome!.files.keys()].map((file) => path.relative(root, file).replace(/\\/g, '/')).sort();
        expect(files).toContain('src/app.ts');
        expect(files).toContain('docs/guide.md');
        expect(files).toContain('.workflow/demo/flow.yaml');
        expect(files).toContain('gbk.txt');
        expect(files).not.toContain('node_modules/pkg/index.js');
        expect(files).not.toContain('dist/bundle.js');
        expect(files).not.toContain('.memory/session.json');
    });

    it('honors case sensitivity, per-file limit and regex dialect', async () => {
        const { root } = await fixture();
        const sensitive = await searchContentsWithRipgrep({
            root,
            query: 'search_token',
            regex: false,
            caseSensitive: true,
            negativeGlobs: skipGlobs(),
        });
        expect(sensitive?.files.size ?? 0).toBe(0);

        const perFile = await searchContentsWithRipgrep({
            root,
            query: 'SEARCH_TOKEN',
            regex: false,
            caseSensitive: true,
            perFileLimit: 1,
            negativeGlobs: skipGlobs(),
        });
        const appTs = path.join(root, 'src', 'app.ts');
        expect(perFile?.files.get(appTs)).toEqual([1]);

        const lookahead = await searchContentsWithRipgrep({
            root,
            query: 'SEARCH_TOKEN(?=")',
            regex: true,
            caseSensitive: true,
            negativeGlobs: skipGlobs(),
        });
        expect([...(lookahead?.files.keys() ?? [])]).toContain(appTs);

        const anchor = await searchContentsWithRipgrep({
            root,
            query: 'SEARCH_TOKEN tail$',
            regex: true,
            caseSensitive: true,
            negativeGlobs: skipGlobs(),
        });
        expect([...(anchor?.files.keys() ?? [])]).toContain(path.join(root, 'crlf.txt'));
    });

    it('matches CJK text inside GBK files through the gb18030 pass', async () => {
        const { root } = await fixture();
        const outcome = await searchContentsWithRipgrep({
            root,
            query: '找到内容',
            regex: false,
            caseSensitive: false,
            negativeGlobs: skipGlobs(),
        });
        expect([...(outcome?.files.keys() ?? [])].map((file) => path.basename(file))).toContain('gbk.txt');
    });

    it('reports scanned files and stops when the matched-file budget is hit', async () => {
        const { root } = await fixture();
        const limited = await searchContentsWithRipgrep({
            root,
            query: 'SEARCH_TOKEN',
            regex: false,
            caseSensitive: false,
            maxMatchedFiles: 2,
            negativeGlobs: skipGlobs(),
        });
        expect(limited).not.toBeNull();
        expect(limited!.files.size).toBeLessThanOrEqual(2);
        expect(limited!.truncated).toBe(true);
    });

    it('supports aborting an in-flight search and listing files cheaply', async () => {
        const { root } = await fixture();
        const aborted = await searchContentsWithRipgrep({
            root,
            query: 'SEARCH_TOKEN',
            regex: false,
            caseSensitive: false,
            negativeGlobs: skipGlobs(),
            abort: () => true,
        });
        expect(aborted).not.toBeNull();

        const listing = await listFilesWithRipgrep({ root, negativeGlobs: skipGlobs() });
        expect(listing).not.toBeNull();
        const files = listing!.files.map((file) => path.relative(root, file).replace(/\\/g, '/'));
        expect(files).toContain('src/app.ts');
        expect(files).toContain('.workflow/demo/flow.yaml');
        expect(files).not.toContain('node_modules/pkg/index.js');

        const capped = await listFilesWithRipgrep({ root, negativeGlobs: skipGlobs(), maxFiles: 2 });
        expect(capped!.files.length).toBeLessThanOrEqual(2);
        expect(capped!.truncated).toBe(true);
    });

    it('maps skip sets to rg globs and keeps directory-first ordering', () => {
        expect(buildSkipGlobs(['node_modules', '.git'], ['.png', '.map'])).toEqual([
            '!node_modules/',
            '!.git/',
            '!*.png',
            '!*.map',
        ]);
        expect(compareSearchPaths('a/b.txt', 'a.txt')).toBeLessThan(0);
        expect(compareSearchPaths('a/2.txt', 'a/10.txt')).toBeLessThan(0);
        expect(normalizeLineNumbers('3\n1\n2')).toEqual([1, 2, 3]);
    });

    it('respects the kill switch used by parity tests and degraded environments', () => {
        const previous = process.env.DUMATE_RIPGREP_DISABLE;
        process.env.DUMATE_RIPGREP_DISABLE = '1';
        try {
            expect(isRipgrepDisabled()).toBe(true);
        } finally {
            if (previous === undefined) delete process.env.DUMATE_RIPGREP_DISABLE;
            else process.env.DUMATE_RIPGREP_DISABLE = previous;
        }
        resetRipgrepBinaryCache();
        expect(isRipgrepDisabled()).toBe(false);
    });
});