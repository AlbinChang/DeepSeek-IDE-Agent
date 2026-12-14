import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { FileTools } from '@/tools/FileTools.js';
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

/** 同一调用分别走 ripgrep 通道与 JS 回退通道，用于逐字段对拍。 */
async function runBoth(workspaceRoot: string, options: Parameters<typeof FileTools.searchInFiles>[1]) {
    delete process.env.DUMATE_RIPGREP_DISABLE;
    const viaRipgrep: any = await FileTools.searchInFiles(workspaceRoot, options);
    process.env.DUMATE_RIPGREP_DISABLE = '1';
    const viaJs: any = await FileTools.searchInFiles(workspaceRoot, options);
    delete process.env.DUMATE_RIPGREP_DISABLE;
    return { viaRipgrep, viaJs };
}

describe.skipIf(!binaryAvailable)('FileTools.searchInFiles —— ripgrep 与 JS 通道等价性', () => {
    const tempDirs: string[] = [];

    const createWorkspace = async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-parity-'));
        tempDirs.push(dir);
        return dir;
    };

    const seed = async (root: string, relative: string, content: string | Buffer) => {
        const absolute = path.join(root, relative);
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, content);
    };

    const buildWorkspace = async (): Promise<string> => {
        const root = await createWorkspace();
        await seed(root, 'src/app.ts', 'line-1\nconst TOKEN_ALPHA = 1;\nline-3\nconst TOKEN_ALPHA = 2;\n');
        await seed(root, 'src/util.ts', 'no match here\n');
        await seed(root, 'docs/guide.md', '第一行\n冒泡排序 只做两件事\nTOKEN_ALPHA 说明\n');
        await seed(root, 'sub/nested/deep.ts', 'const TOKEN_ALPHA = 3;\n');
        await seed(root, 'node_modules/pkg/index.js', 'TOKEN_ALPHA in deps\n');
        await seed(root, 'dist/bundle.js', 'TOKEN_ALPHA in build\n');
        await seed(root, 'coverage/report.txt', 'TOKEN_ALPHA in coverage\n');
        await seed(root, '.workflow/demo/flow.yaml', 'name: TOKEN_ALPHA\n');
        await seed(root, '.rules/rule.md', 'TOKEN_ALPHA rule\n');
        await seed(root, '.memory/session.json', '{"token":"TOKEN_ALPHA"}\n');
        await seed(root, '.llm-request/log.json', '{"token":"TOKEN_ALPHA"}\n');
        await seed(root, 'crlf.txt', 'alpha\r\nTOKEN_ALPHA tail\r\nomega\r\n');
        await seed(root, 'binary.dat', Buffer.concat([Buffer.from('TOKEN_ALPHA\0', 'binary'), Buffer.from([0, 1])]));
        await seed(root, 'gbk.txt', Buffer.from('\xd5\xd2\xb5\xbd\xc4\xda\xc8\xdd TOKEN_ALPHA\n', 'binary'));
        await seed(root, 'utf8-cn.txt', '找到内容 TOKEN_ALPHA\n');
        await seed(root, 'empty.txt', '');
        return root;
    };

    afterEach(async () => {
        delete process.env.DUMATE_RIPGREP_DISABLE;
        await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    it('字面检索：命中集合、行号、上下文与截断完全一致', async () => {
        const root = await buildWorkspace();
        for (const options of [
            { query: 'TOKEN_ALPHA' },
            { query: 'TOKEN_ALPHA', contextLines: 1 },
            { query: 'TOKEN_ALPHA', contextLines: 2, maxResults: 6 },
            { query: 'TOKEN_ALPHA', maxResults: 2 },
            { query: 'TOKEN_ALPHA', caseSensitive: true },
            { query: 'token_alpha', caseSensitive: true },
            { query: 'TOKEN_ALPHA', glob: '*.ts' },
            { query: 'TOKEN_ALPHA', path: 'sub' },
            { query: 'TOKEN_ALPHA', path: 'src/app.ts' },
        ] satisfies Array<Parameters<typeof FileTools.searchInFiles>[1]>) {
            const { viaRipgrep, viaJs } = await runBoth(root, options);
            expect(viaRipgrep.status, JSON.stringify(options)).toBe('success');
            expect(viaRipgrep.matches, JSON.stringify(options)).toEqual(viaJs.matches);
            expect(viaRipgrep.matchedFiles, JSON.stringify(options)).toBe(viaJs.matchedFiles);
            expect(viaRipgrep.truncated, JSON.stringify(options)).toBe(viaJs.truncated);
        }
    });

    it('正则检索：lookahead 与 CRLF 行尾锚点与 JS 语义一致', async () => {
        const root = await buildWorkspace();
        for (const options of [
            { query: 'TOKEN_ALPHA\\s*=\\s*[0-9]', regex: true },
            { query: 'TOKEN_ALPHA(?=")', regex: true },
            { query: 'TOKEN_ALPHA tail$', regex: true },
            { query: 'token_alpha', regex: true },
        ] satisfies Array<Parameters<typeof FileTools.searchInFiles>[1]>) {
            const { viaRipgrep, viaJs } = await runBoth(root, options);
            expect(viaRipgrep.status, JSON.stringify(options)).toBe('success');
            expect(viaRipgrep.matches, JSON.stringify(options)).toEqual(viaJs.matches);
            expect(viaRipgrep.matchedFiles, JSON.stringify(options)).toBe(viaJs.matchedFiles);
        }
    });

    it('中文与 GBK 编码：UTF-8 与 GBK 文件的命中与解码文本一致', async () => {
        const root = await buildWorkspace();
        for (const query of ['找到内容', '冒泡排序']) {
            const { viaRipgrep, viaJs } = await runBoth(root, { query });
            expect(viaRipgrep.status, query).toBe('success');
            expect(viaRipgrep.matches, query).toEqual(viaJs.matches);
            expect(viaRipgrep.matchedFiles, query).toBe(viaJs.matchedFiles);
        }
    });

    it('忽略与二进制语义：依赖/内部目录/二进制扩展/NUL 文件行为一致', async () => {
        const root = await buildWorkspace();
        const { viaRipgrep, viaJs } = await runBoth(root, { query: 'TOKEN_ALPHA', maxResults: 400 });
        const paths = viaRipgrep.matches.map((match: any) => match.path);
        expect(paths).toEqual(viaJs.matches.map((match: any) => match.path));

        expect(paths.some((entry: string) => entry.startsWith('.workflow/'))).toBe(true);
        expect(paths.some((entry: string) => entry.startsWith('.rules/'))).toBe(true);
        for (const blocked of ['node_modules/', 'dist/', 'coverage/', '.memory/', '.llm-request/', 'binary.dat']) {
            expect(paths.some((entry: string) => entry.startsWith(blocked)), blocked).toBe(false);
        }
    });

    it('错误码与校验语义保持一致', async () => {
        const root = await buildWorkspace();
        for (const options of [
            { query: '' },
            { query: 'x', path: 'nope-missing' },
            { query: '([', regex: true },
            { query: 'x', glob: '[' },
        ] satisfies Array<Parameters<typeof FileTools.searchInFiles>[1]>) {
            const { viaRipgrep, viaJs } = await runBoth(root, options);
            // scannedFiles 是诊断计数：rg 通道报告「实际检索过的文件数」，可能大于旧实现
            // 「读过的文件数」，因此只对功能字段做严格相等。
            expect(viaRipgrep.status, JSON.stringify(options)).toBe(viaJs.status);
            expect(viaRipgrep.matches, JSON.stringify(options)).toEqual(viaJs.matches);
            expect(viaRipgrep.matchedFiles, JSON.stringify(options)).toBe(viaJs.matchedFiles);
            expect(viaRipgrep.truncated, JSON.stringify(options)).toBe(viaJs.truncated);
            if (viaJs.status === 'error') expect(viaRipgrep).toEqual(viaJs);
        }
    });

    it('大量文件时 ripgrep 通道更快且结果一致', async () => {
        const root = await createWorkspace();
        // 贴近真实仓库：文件多、命中稀疏。旧实现要读全部文件，rg 只需复核命中文件。
        const files = 3000;
        for (let index = 0; index < files; index += 1) {
            const hit = index % 25 === 0;
            const payload = Array.from({ length: 30 }, (_, lineNo) => {
                if (hit && lineNo === 7) return `const TOKEN_BULK_${index} = ${lineNo};`;
                return `filler line ${lineNo} of file ${index}`;
            }).join('\n');
            await seed(root, `bulk/dir-${index % 12}/file-${index}.ts`, `${payload}\n`);
        }

        // 第 73 轮：全量并行负载下 rg 子进程冷启动会被其它 worker 抢占，单次计时
        // 会假失败（第 73 轮全量首跑复现，单跑 6/6 通过）。各测两轮取较小值，判据仍是
        // 「rg 通道不快于 JS 通道就失败」，绝对上限只防病态回归，不作为负载预算。
        const measure = async (useRipgrep: boolean) => {
            if (useRipgrep) delete process.env.DUMATE_RIPGREP_DISABLE;
            else process.env.DUMATE_RIPGREP_DISABLE = '1';
            const started = Date.now();
            const result: any = await FileTools.searchInFiles(root, { query: 'TOKEN_BULK_', maxResults: 400 });
            return { ms: Date.now() - started, result };
        };
        const rgRuns = [await measure(true), await measure(true)];
        const jsRuns = [await measure(false), await measure(false)];
        delete process.env.DUMATE_RIPGREP_DISABLE;

        const viaRipgrep = rgRuns[rgRuns.length - 1].result;
        const viaJs = jsRuns[jsRuns.length - 1].result;
        const ripgrepMs = Math.min(...rgRuns.map((run) => run.ms));
        const jsMs = Math.min(...jsRuns.map((run) => run.ms));

        expect(viaRipgrep.matches).toEqual(viaJs.matches);
        expect(viaRipgrep.matchedFiles).toBe(viaJs.matchedFiles);
        expect(viaRipgrep.matchedFiles).toBeGreaterThan(0);
        expect(ripgrepMs).toBeLessThan(jsMs);
        expect(ripgrepMs).toBeLessThan(8_000);
    }, 120_000);
});