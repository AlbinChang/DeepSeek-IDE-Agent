import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import iconv from 'iconv-lite';

import { config as globalConfig } from '@/config/index.js';
import { FileTools, buildNearestMatchHint, normalizeReadFileArgs } from '@/tools/FileTools.js';
import { hasLoneSurrogate } from '@/utils/UnicodeUtils.js';

describe('FileTools.readFile', () => {
    const tempDirs: string[] = [];

    const createWorkspace = async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-read-file-'));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(async () => {
        await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    it('uses the configured default max line count when no lineCount is provided', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'large.txt');
        const totalLines = globalConfig.readFile.maxLines + 25;
        const content = Array.from({ length: totalLines }, (_, index) => `line-${index + 1}`).join('\n');
        await fs.writeFile(filePath, content, 'utf8');

        const result = await FileTools.readFile(workspaceRoot, 'large.txt', 1);

        expect(result.startLine).toBe(1);
        expect(result.endLine).toBe(globalConfig.readFile.maxLines);
        expect(result.totalLines).toBe(totalLines);
        expect(result.hasMore).toBe(true);
    });

    it('auto-detects short/mixed GBK files and honors an explicit encoding override', async () => {
        const workspaceRoot = await createWorkspace();
        const text = '中文编码测试：GBK 短文档';
        await fs.writeFile(path.join(workspaceRoot, 'short-gbk.md'), iconv.encode(text, 'gbk'));

        const auto = await FileTools.readFile(workspaceRoot, 'short-gbk.md');
        expect(auto.content).toContain(text);
        expect(String(auto.encoding).toUpperCase()).toMatch(/GB/);

        const forced = await FileTools.readFile(workspaceRoot, 'short-gbk.md', 1, undefined, true, 'gbk');
        expect(forced.content).toContain(text);
        expect(forced.encoding).toBe('gbk');
    });

    it('clamps an oversized explicit lineCount to the 1000-line hard cap', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'huge.txt');
        const totalLines = 1200;
        const content = Array.from({ length: totalLines }, (_, index) => `line-${index + 1}`).join('\n');
        await fs.writeFile(filePath, content, 'utf8');

        const result = await FileTools.readFile(workspaceRoot, 'huge.txt', 1, 5000);

        expect(globalConfig.readFile.maxLines).toBe(1000);
        expect(result.startLine).toBe(1);
        expect(result.endLine).toBe(1000);
        expect(result.hasMore).toBe(true);
    });

    it('rejects oversized whole-file reads above the configured 200KB limit', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'oversized.txt');
        const oversizedContent = 'a'.repeat(globalConfig.readFile.maxFileSizeBytes + 128);
        await fs.writeFile(filePath, oversizedContent, 'utf8');

        const result = await FileTools.readFile(workspaceRoot, 'oversized.txt', 1);

        expect(result.status).toBe('error');
        expect(result.error).toBe('FILE_TOO_LARGE');
    });

    it('allows segmented reads even when the file exceeds the whole-file size guard', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'segmented.txt');
        const oversizedContent = Array.from({ length: 4000 }, (_, index) => `line-${index + 1}-${'x'.repeat(60)}`).join('\n');
        await fs.writeFile(filePath, oversizedContent, 'utf8');

        const result = await FileTools.readFile(workspaceRoot, 'segmented.txt', 200, 20);

        expect(result.status).toBeUndefined();
        expect(result.startLine).toBe(200);
        expect(result.endLine).toBe(219);
        expect(result.content).toContain('200: line-200-');
    });

    it('collapses an identical repeated read into a digest unless force is set', async () => {
        const workspaceRoot = await createWorkspace();
        await fs.writeFile(path.join(workspaceRoot, 'repeat.txt'), 'alpha\nbeta\ngamma', 'utf8');

        const first = await FileTools.readFile(workspaceRoot, 'repeat.txt', 1, 3);
        expect(first.content).toContain('1: alpha');
        expect(first.deduplicated).toBeUndefined();

        const second = await FileTools.readFile(workspaceRoot, 'repeat.txt', 1, 3);
        expect(second.deduplicated).toBe(true);
        expect(second.content).not.toContain('1: alpha');
        expect(second.content).toContain('force:true');
        expect(second.totalLines).toBe(3);

        const forced = await FileTools.readFile(workspaceRoot, 'repeat.txt', 1, 3, true);
        expect(forced.deduplicated).toBeUndefined();
        expect(forced.content).toContain('1: alpha');
    });

    it('returns fresh content when a repeat read sees changed text', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'changing.txt');
        await fs.writeFile(filePath, 'one\ntwo', 'utf8');
        await FileTools.readFile(workspaceRoot, 'changing.txt', 1, 2);

        await fs.writeFile(filePath, 'one\nchanged', 'utf8');
        const result = await FileTools.readFile(workspaceRoot, 'changing.txt', 1, 2);

        expect(result.deduplicated).toBeUndefined();
        expect(result.content).toContain('2: changed');
    });

    it('collapses an unchanged range even when another part of the file changed', async () => {
        // 真实日志：正文被改了 50 次，但每次都重读整篇，其中大量区段根本没动
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'partial-edit.txt');
        await fs.writeFile(filePath, 'head-a\nhead-b\ntail', 'utf8');
        await FileTools.readFile(workspaceRoot, 'partial-edit.txt', 1, 2);

        await fs.writeFile(filePath, 'head-a\nhead-b\ntail-updated', 'utf8');
        const result = await FileTools.readFile(workspaceRoot, 'partial-edit.txt', 1, 2);

        expect(result.deduplicated).toBe(true);
        expect(result.content).toContain('其他位置已更新');
        expect(result.content).toContain('force:true');
        expect(result.totalLines).toBe(3);
    });

    it('exposes workspace skill directories in the system prompt directory tree', async () => {
        const workspaceRoot = await createWorkspace();
        const skillPaths = [
            '.claude/skills/api-conventions/SKILL.md',
            '.github/skills/react-best-practices/SKILL.md',
            '.agents/skills/team-workflow/SKILL.md',
            '.skills/legacy-workflow/SKILL.md',
        ];

        for (const skillPath of skillPaths) {
            const absoluteSkillPath = path.join(workspaceRoot, ...skillPath.split('/'));
            await fs.mkdir(path.dirname(absoluteSkillPath), { recursive: true });
            await fs.writeFile(absoluteSkillPath, '---\nname: test\ndescription: test\n---\n', 'utf8');
        }

        const tree = await FileTools.getDirectoryTree(workspaceRoot, 1);

        expect(tree).toContain('📁 .claude/');
        expect(tree).toContain('📁 .github/');
        expect(tree).toContain('📁 .agents/');
        expect(tree).toContain('📁 .skills/');
        expect(tree).toContain('📁 api-conventions/');
        expect(tree).toContain('📁 react-best-practices/');
        expect(tree).toContain('📁 team-workflow/');
        expect(tree).toContain('📁 legacy-workflow/');
        expect(tree).toContain('📄 SKILL.md');
    });
});

describe('FileTools.writeFile hard limits', () => {
    it('rejects content above the 5M-character limit and asks for chunked writes', async () => {
        const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-write-file-'));
        try {
            const oversized = 'a'.repeat(5 * 1024 * 1024 + 1);
            const result = await FileTools.writeFile(workspaceRoot, 'oversized.txt', oversized);
            expect(result.status).toBe('error');
            expect(result.error).toBe('CONTENT_TOO_LARGE');
            expect(result.message).toContain('5M');
            expect(result.message).toContain('拆分');
        } finally {
            await fs.rm(workspaceRoot, { recursive: true, force: true });
        }
    });
});

describe('FileTools.editFileByReplace & EOL Normalization', () => {
    const tempDirs: string[] = [];

    const createWorkspace = async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-edit-file-'));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(async () => {
        await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    it('matches CRLF file content when LLM provides LF oldText, preserving CRLF EOL style', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'crlf_sample.js');
        // CRLF file content
        const crlfContent = 'function hello() {\r\n    console.log("hello");\r\n    return true;\r\n}';
        await fs.writeFile(filePath, crlfContent, 'utf8');

        // LLM inputs oldText using LF \n
        const lfOldText = 'function hello() {\n    console.log("hello");\n    return true;\n}';
        const lfNewText = 'function helloWorld() {\n    console.log("hello world");\n    return false;\n}';

        const result = await FileTools.editFileByReplace(
            workspaceRoot,
            'crlf_sample.js',
            lfOldText,
            lfNewText
        );

        expect(result.status).toBe('success');

        const fileAfter = await fs.readFile(filePath, 'utf8');
        // File content should be updated with new text formatted in CRLF
        expect(fileAfter).toBe('function helloWorld() {\r\n    console.log("hello world");\r\n    return false;\r\n}');
    });

    it('matches LF file content when LLM provides CRLF oldText, preserving LF EOL style', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'lf_sample.js');
        // LF file content
        const lfContent = 'const a = 1;\nconst b = 2;\nconst c = 3;';
        await fs.writeFile(filePath, lfContent, 'utf8');

        // LLM inputs oldText using CRLF \r\n
        const crlfOldText = 'const b = 2;\r\nconst c = 3;';
        const crlfNewText = 'const b = 200;\r\nconst c = 300;';

        const result = await FileTools.editFileByReplace(
            workspaceRoot,
            'lf_sample.js',
            crlfOldText,
            crlfNewText
        );

        expect(result.status).toBe('success');

        const fileAfter = await fs.readFile(filePath, 'utf8');
        expect(fileAfter).toBe('const a = 1;\nconst b = 200;\nconst c = 300;');
    });

    it('returns a bounded preview instead of echoing the whole replacement', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'large_edit.txt');
        const originalLines = Array.from({ length: 120 }, (_, index) => `line-${index + 1}`);
        await fs.writeFile(filePath, originalLines.join('\n'), 'utf8');

        const oldText = originalLines.slice(19, 80).join('\n');
        const newText = Array.from({ length: 60 }, (_, index) => `replacement-${index + 1}-${'x'.repeat(40)}`).join('\n');

        const result = await FileTools.editFileByReplace(
            workspaceRoot,
            'large_edit.txt',
            oldText,
            newText
        ) as any;

        expect(result.status).toBe('success');
        expect(result.contextSnapshot).toBeUndefined();
        expect(result.changedRange).toBe('20-79');
        expect(result.preview.length).toBeLessThanOrEqual(520);
        expect(result.preview.split('\n').length).toBeLessThan(10);

        const fileAfter = await fs.readFile(filePath, 'utf8');
        expect(fileAfter).toContain('replacement-60-');
    });

    it('replaceAllInFile handles CRLF/LF normalization across all occurrences', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'global_sample.txt');
        const crlfContent = 'item 1:\r\n  status: active\r\n\r\nitem 2:\r\n  status: active';
        await fs.writeFile(filePath, crlfContent, 'utf8');

        const lfOldText = 'status: active';
        const lfNewText = 'status: disabled';

        const result = await FileTools.replaceAllInFile(
            workspaceRoot,
            'global_sample.txt',
            lfOldText,
            lfNewText
        );

        expect(result.status).toBe('success');
        expect(result.occurrences).toBe(2);

        const fileAfter = await fs.readFile(filePath, 'utf8');
        expect(fileAfter).toBe('item 1:\r\n  status: disabled\r\n\r\nitem 2:\r\n  status: disabled');
    });

    it('replaceAllInFile replaces multiple hits per line, adapts inserted newlines to CRLF and keeps $ literals', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'multi_hit.txt');
        await fs.writeFile(filePath, 'a=TOKEN; b=TOKEN\r\nnext TOKEN\r\nlast=TOKEN', 'utf8');

        const result: any = await FileTools.replaceAllInFile(
            workspaceRoot,
            'multi_hit.txt',
            'TOKEN',
            '$&X\nY'
        );

        expect(result.status).toBe('success');
        expect(result.occurrences).toBe(4);
        expect(result.replacedLines).toEqual([1, 1, 2, 3]);
        expect(result.newTotalLines).toBe(7);

        const fileAfter = await fs.readFile(filePath, 'utf8');
        expect(fileAfter).toBe(
            'a=$&X\r\nY; b=$&X\r\nY\r\nnext $&X\r\nY\r\nlast=$&X\r\nY'
        );
    });

    it('replaceAllInFile handles adjacent matches without trailing newline', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'adjacent.txt');
        await fs.writeFile(filePath, 'XX\nXX\r\nXX', 'utf8');

        const result: any = await FileTools.replaceAllInFile(workspaceRoot, 'adjacent.txt', 'X', 'YY');

        expect(result.status).toBe('success');
        expect(result.occurrences).toBe(6);
        expect(result.replacedLines).toEqual([1, 1, 2, 2, 3, 3]);
        expect(await fs.readFile(filePath, 'utf8')).toBe('YYYY\nYYYY\r\nYYYY');
    });
});

describe('FileTools 孤立代理码元修复', () => {
    const tempDirs: string[] = [];

    const createWorkspace = async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-unicode-'));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(async () => {
        await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    it('insert_in_file 落盘内容与 preview 均不含孤立代理码元', async () => {
        const workspaceRoot = await createWorkspace();
        const filePath = path.join(workspaceRoot, 'Demo.java');
        await fs.writeFile(filePath, 'class Demo {\n}\n', 'utf8');
        const loneHigh = '\uD83D';

        const result = await FileTools.editFileByInsert(
            workspaceRoot,
            'Demo.java',
            2,
            `    // broken ${loneHigh}\n    void t() {}`,
        ) as any;

        expect(result.status).toBe('success');
        expect(hasLoneSurrogate(result.preview)).toBe(false);
        expect(result.preview).toContain('\uFFFD');

        const fileAfter = await fs.readFile(filePath, 'utf8');
        expect(hasLoneSurrogate(fileAfter)).toBe(false);
        expect(fileAfter).toContain('\uFFFD');
    });

    it('write_file 在落盘前修复孤立代理码元', async () => {
        const workspaceRoot = await createWorkspace();

        const result = await FileTools.writeFile(workspaceRoot, 'unicode.txt', `a\uDE00b`);

        expect(result.status).toBe('success');
        const fileAfter = await fs.readFile(path.join(workspaceRoot, 'unicode.txt'), 'utf8');
        expect(fileAfter).toBe('a\uFFFDb');
    });
});

describe('replace_in_file nearest-match hint', () => {
    it('points at the closest line when oldText is not found', () => {
        const content = [
            'def collect_universe(run_dir):',
            '    rows = fetch_quote()',
            '    return rows',
        ].join('\n');
        const hint = buildNearestMatchHint(content, '    rows = fetch_quote(pages=3)\n    return rows');
        expect(hint).toContain('最相近的行');
        expect(hint).toContain('2: rows = fetch_quote()');
    });

    it('falls back to the read_file guidance when nothing matches', () => {
        const hint = buildNearestMatchHint('alpha\nbeta', 'zzzz_unknown_token_value');
        expect(hint).toContain('read_file');
    });
});

describe('FileTools.searchInFiles', () => {
    const tempDirs: string[] = [];

    const createWorkspace = async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-search-'));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(async () => {
        await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    it('finds literal matches with line numbers, skips dependencies and binaries', async () => {
        const workspaceRoot = await createWorkspace();
        await fs.mkdir(path.join(workspaceRoot, 'docs'), { recursive: true });
        await fs.mkdir(path.join(workspaceRoot, 'node_modules', 'pkg'), { recursive: true });
        await fs.writeFile(path.join(workspaceRoot, 'docs', 'guide.md'), 'intro\n冒泡排序 只做两件事\noutro', 'utf8');
        await fs.writeFile(path.join(workspaceRoot, 'node_modules', 'pkg', 'index.js'), '冒泡排序', 'utf8');
        await fs.writeFile(path.join(workspaceRoot, 'cover.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

        const result = await FileTools.searchInFiles(workspaceRoot, { query: '冒泡排序' });

        expect(result.status).toBe('success');
        expect(result.matchedFiles).toBe(1);
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({ path: 'docs/guide.md', line: 2, isMatch: true });
    });

    it('honors glob, regex and contextLines', async () => {
        const workspaceRoot = await createWorkspace();
        await fs.writeFile(path.join(workspaceRoot, 'a.ts'), 'const total = 42;\nconsole.log(total);', 'utf8');
        await fs.writeFile(path.join(workspaceRoot, 'b.md'), 'total = 42', 'utf8');

        const globbed = await FileTools.searchInFiles(workspaceRoot, { query: 'total', glob: '*.ts', contextLines: 1 });
        expect(globbed.matchedFiles).toBe(1);
        expect(globbed.matches.map((m: any) => `${m.line}${m.isMatch ? 'M' : 'C'}`)).toEqual(['1M', '2C']);

        const regex = await FileTools.searchInFiles(workspaceRoot, { query: 'total\\s*=\\s*4\\d', regex: true });
        expect(regex.matchedFiles).toBe(2);
    });

    it('rejects invalid regex and reports missing paths', async () => {
        const workspaceRoot = await createWorkspace();
        const bad = await FileTools.searchInFiles(workspaceRoot, { query: '([', regex: true });
        expect(bad.status).toBe('error');
        expect(bad.error).toBe('INVALID_REGEX');

        const missing = await FileTools.searchInFiles(workspaceRoot, { query: 'x', path: 'nope' });
        expect(missing.status).toBe('error');
        expect(missing.error).toBe('PATH_NOT_FOUND');
    });

    it('searches GBK files without mojibake', async () => {
        const workspaceRoot = await createWorkspace();
        await fs.writeFile(path.join(workspaceRoot, 'gbk.md'), iconv.encode('第一行\n冒泡排序说明', 'gbk'));

        const result = await FileTools.searchInFiles(workspaceRoot, { query: '冒泡排序' });

        expect(result.matches).toHaveLength(1);
        expect(result.matches[0].line).toBe(2);
    });
});

describe('FileTools 工作区点目录检索', () => {
    const tempDirs: string[] = [];
    const visibleDirs = ['.workflow', '.rules', '.command', '.evaluate', '.skills', '.temp'] as const;

    const createWorkspace = async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-dot-dirs-'));
        tempDirs.push(dir);
        return dir;
    };

    const seed = async (workspaceRoot: string, relativePath: string, content: string) => {
        const absolutePath = path.join(workspaceRoot, ...relativePath.split('/'));
        await fs.mkdir(path.dirname(absolutePath), { recursive: true });
        await fs.writeFile(absolutePath, content, 'utf8');
    };

    afterEach(async () => {
        await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    it('list_files 能看到六个任务目录，但仍隐藏 .memory / .llm-request', async () => {
        const workspaceRoot = await createWorkspace();
        await seed(workspaceRoot, '.workflow/demo.workflow.yaml', 'name: demo');
        await seed(workspaceRoot, '.rules/rule.md', '# rule');
        await seed(workspaceRoot, '.command/output.txt', 'full output');
        await seed(workspaceRoot, '.evaluate/evl_result.md', '# report');
        await seed(workspaceRoot, '.skills/demo/SKILL.md', '---\nname: demo\n---');
        await seed(workspaceRoot, '.temp/run/manifest.json', '{}');
        await seed(workspaceRoot, '.memory/never.json', '{}');
        await seed(workspaceRoot, '.llm-request/log.json', '{}');

        const result: any = await FileTools.listFiles(workspaceRoot, '.', 2);

        expect(result.status).toBe('success');
        for (const dir of visibleDirs) {
            expect(result.tree, dir).toContain(`${dir}/`);
        }
        expect(result.tree).toContain('.evaluate/evl_result.md');
        expect(result.tree).not.toContain('.memory');
        expect(result.tree).not.toContain('.llm-request');

        const direct: any = await FileTools.listFiles(workspaceRoot, '.evaluate', 1);
        expect(direct.status).toBe('success');
        expect(direct.tree).toContain('evl_result.md');

        const read: any = await FileTools.readFile(workspaceRoot, '.evaluate/evl_result.md');
        expect(read.content).toContain('# report');
    });

    it('search_in_files 能命中六个任务目录，但不命中 Agent 内部目录', async () => {
        const workspaceRoot = await createWorkspace();
        const token = 'DOT_DIR_TOKEN_42';
        await seed(workspaceRoot, '.workflow/demo.workflow.yaml', `name: ${token}`);
        await seed(workspaceRoot, '.rules/rule.md', token);
        await seed(workspaceRoot, '.command/output.txt', token);
        await seed(workspaceRoot, '.evaluate/evl_result.md', token);
        await seed(workspaceRoot, '.skills/demo/SKILL.md', token);
        await seed(workspaceRoot, '.temp/run/manifest.json', token);
        await seed(workspaceRoot, '.memory/never.json', token);
        await seed(workspaceRoot, '.llm-request/log.json', token);

        const result: any = await FileTools.searchInFiles(workspaceRoot, { query: token, maxResults: 50 });
        const matched = new Set(result.matches.map((match: any) => match.path));

        expect(result.status).toBe('success');
        for (const dir of visibleDirs) {
            expect([...matched].some((file) => String(file).startsWith(`${dir}/`)), dir).toBe(true);
        }
        expect([...matched].some((file) => String(file).startsWith('.memory/'))).toBe(false);
        expect([...matched].some((file) => String(file).startsWith('.llm-request/'))).toBe(false);
    });

    it('系统提示目录树展示六个任务目录及其关键文件', async () => {
        const workspaceRoot = await createWorkspace();
        await seed(workspaceRoot, '.workflow/demo.workflow.yaml', 'name: demo');
        await seed(workspaceRoot, '.rules/rule.md', '# rule');
        await seed(workspaceRoot, '.command/output.txt', 'full output');
        await seed(workspaceRoot, '.evaluate/evl_result.md', '# report');
        await seed(workspaceRoot, '.skills/demo/SKILL.md', '---\nname: demo\n---');
        await seed(workspaceRoot, '.temp/run/manifest.json', '{}');
        await seed(workspaceRoot, '.memory/never.json', '{}');
        await seed(workspaceRoot, '.llm-request/log.json', '{}');

        const tree = await FileTools.getDirectoryTree(workspaceRoot, 2);

        for (const dir of visibleDirs) {
            expect(tree, dir).toContain(`📁 ${dir}/`);
        }
        expect(tree).toContain('📄 demo.workflow.yaml');
        expect(tree).toContain('📄 output.txt');
        expect(tree).toContain('📄 evl_result.md');
        expect(tree).toContain('📄 rule.md');
        expect(tree).toContain('📄 SKILL.md');
        expect(tree).not.toContain('.memory');
        expect(tree).not.toContain('.llm-request');
    });
});

describe('normalizeReadFileArgs', () => {
    it('keeps canonical parameters untouched', () => {
        expect(normalizeReadFileArgs({ path: 'a.md', startLine: 10, lineCount: 5 }))
            .toEqual({ startLine: 10, lineCount: 5, aliases: [] });
    });

    it('maps the aliases the model actually sends', () => {
        // 真实日志：{count:25, path:.workflow/README.md, startLine:1068}
        expect(normalizeReadFileArgs({ path: 'a.md', startLine: 1068, count: 25 }))
            .toEqual({ startLine: 1068, lineCount: 25, aliases: ['count→lineCount'] });

        expect(normalizeReadFileArgs({ path: 'a.md', offset: 40, limit: 12 }))
            .toEqual({ startLine: 40, lineCount: 12, aliases: ['offset→startLine', 'limit→lineCount'] });
    });

    it('lets the canonical name win over an alias', () => {
        expect(normalizeReadFileArgs({ startLine: 3, lineCount: 7, count: 99 }))
            .toEqual({ startLine: 3, lineCount: 7, aliases: [] });
    });

    it('ignores unusable alias values instead of producing NaN ranges', () => {
        expect(normalizeReadFileArgs({ count: 'abc', offset: 0 }).lineCount).toBeUndefined();
        expect(normalizeReadFileArgs({ count: 'abc', offset: 0 }).startLine).toBeUndefined();
    });

    it('alias 归一后只返回请求的行数（旧实现会一路读到文件末尾）', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-read-alias-'));
        try {
            const file = path.join(dir, 'big.txt');
            await fs.writeFile(file, Array.from({ length: 200 }, (_, i) => `line-${i + 1}`).join('\n'), 'utf8');

            const args = normalizeReadFileArgs({ path: 'big.txt', startLine: 10, count: 25 });
            const result: any = await FileTools.readFile(dir, 'big.txt', args.startLine, args.lineCount);

            expect(result.startLine).toBe(10);
            expect(result.endLine).toBe(34);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
});

describe('read_file 内容上限按 UTF-8 字节计', () => {
    it('中文内容的实际返回体积不再被放大到字符数上限', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-read-bytes-'));
        const original = globalConfig.readFile.maxContentBytes;
        globalConfig.readFile.maxContentBytes = 3 * 1024;
        try {
            const file = path.join(dir, 'cjk.md');
            await fs.writeFile(file, Array.from({ length: 200 }, () => '中文内容占三字节'.repeat(5)).join('\n'), 'utf8');

            const result: any = await FileTools.readFile(dir, 'cjk.md');

            expect(result.truncated).toBe(true);
            expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThan(3 * 1024 + 400);
        } finally {
            globalConfig.readFile.maxContentBytes = original;
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    it('readFile 在 encodingOverride 变化时不命中旧编码的去重缓存', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-read-enc-'));
        try {
            const file = path.join(dir, 'sample.txt');
            await fs.writeFile(file, iconv.encode('第一行中文测试\n第二行中文测试', 'gbk'));

            const first: any = await FileTools.readFile(dir, 'sample.txt', 1, 10, false, 'utf-8');
            const second: any = await FileTools.readFile(dir, 'sample.txt', 1, 10, false, 'gbk');

            expect(second.deduplicated).toBeUndefined();
            expect(second.content).toContain('第一行中文测试');
            expect(first.encoding).toBe('utf-8');
            expect(second.encoding).toBe('gbk');
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    it('replaceAllInFile 对多行文本批量替换准确返回行号（二分查找路径）', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-replace-all-lines-'));
        try {
            const file = path.join(dir, 'lines.txt');
            const content = Array.from({ length: 500 }, (_, i) => (i % 100 === 9 ? 'TARGET_TOKEN' : `row-${i + 1}`)).join('\n');
            await fs.writeFile(file, content, 'utf8');

            const result: any = await FileTools.replaceAllInFile(dir, 'lines.txt', 'TARGET_TOKEN', 'REPLACED_TOKEN');

            expect(result.status).toBe('success');
            expect(result.occurrences).toBe(5);
            expect(result.replacedLines).toEqual([10, 110, 210, 310, 410]);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    it('readFile 的去重缓存按读取者隔离，另一会话首次读取不会被省略', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-read-reader-'));
        try {
            await fs.writeFile(path.join(dir, 'shared.txt'), 'alpha\nbeta\ngamma', 'utf8');

            const sessionA: any = await FileTools.readFile(dir, 'shared.txt', 1, 3, false, undefined, 'session-a');
            expect(sessionA.content).toContain('1: alpha');

            const sessionB: any = await FileTools.readFile(dir, 'shared.txt', 1, 3, false, undefined, 'session-b');
            expect(sessionB.deduplicated).toBeUndefined();
            expect(sessionB.content).toContain('1: alpha');

            const sessionAAgain: any = await FileTools.readFile(dir, 'shared.txt', 1, 3, false, undefined, 'session-a');
            expect(sessionAAgain.deduplicated).toBe(true);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    it('readFileByByte 对非法 offset/length 返回结构化错误而不是抛异常或返回空内容', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-ide-agent-read-byte-range-'));
        try {
            await fs.writeFile(path.join(dir, 'bytes.txt'), 'abcdef', 'utf8');

            const negativeOffset: any = await FileTools.readFileByByte(dir, 'bytes.txt', -1, 10);
            expect(negativeOffset.status).toBe('error');
            expect(negativeOffset.error).toBe('RANGE_INVALID');

            const zeroLength: any = await FileTools.readFileByByte(dir, 'bytes.txt', 0, 0);
            expect(zeroLength.status).toBe('error');
            expect(zeroLength.error).toBe('RANGE_INVALID');

            const missing: any = await FileTools.readFileByByte(dir, 'nope.txt', 0, 10);
            expect(missing.status).toBe('error');
            expect(missing.error).toBe('FILE_NOT_FOUND');

            const ok: any = await FileTools.readFileByByte(dir, 'bytes.txt', 2, 3);
            expect(ok.content).toBe('cde');
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
});