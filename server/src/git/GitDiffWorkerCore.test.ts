import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeGitDiff, applyGitDiffHunk, GitDiffStaleError, GitDiffWorkerCore, resolveGitDiffConflict, } from './GitDiffWorkerCore.js';
const tempDirs: string[] = [];
afterEach(() => { for (const dir of tempDirs.splice(0))
        rmSync(dir, { recursive: true, force: true });
});
describe('GitDiffWorkerCore patch analysis', () => {
    it('parses multiple files, rename, hunks, exact counts and navigable empty ranges', () => { const patch = [
            'diff --git a/old.txt b/new.txt', 'similarity index 80%', 'rename from old.txt', 'rename to new.txt',
            '--- a/old.txt', '+++ b/new.txt', '@@ -1,2 +1,2 @@', ' keep', '-old', '+new',
            'diff --git a/created.txt b/created.txt', '--- /dev/null', '+++ b/created.txt', '@@ -0,0 +1,2 @@', '+one', '+two',
        ].join('\n');
        const result = analyzeGitDiff({ path: 'new.txt', original: '', modified: 'keep\nnew\n', patch });
        expect(result.files).toHaveLength(2);
        expect(result.files[0]).toMatchObject({ path: 'new.txt', oldPath: 'old.txt', additions: 1, deletions: 1 });
        expect(result.hunks[0]).toMatchObject({ originalStart: 1, originalEnd: 2, modifiedStart: 1, modifiedEnd: 2 });
        expect(result.hunks[1]).toMatchObject({ originalStart: 1, originalEnd: 0, modifiedStart: 1, modifiedEnd: 2 });
        expect(result).toMatchObject({ additions: 3, deletions: 1 });
        expect(result.hunks[0].modifiedLines).toEqual(['keep', 'new']);
    });
    it('does not crash on combined diff and never counts file headers', () => {
        const patch = 'diff --cc a.txt\n--- a/a.txt\n+++ b/a.txt\n@@@ -1,2 -1,2 +1,2 @@@\n++merged';
        const result = analyzeGitDiff({ path: 'a.txt', original: 'a', modified: 'b', patch });
        expect(result.files).toHaveLength(1);
        expect(result.additions).toBe(0);
        expect(result.deletions).toBe(0);
    });
});
describe('GitDiffWorkerCore line diff and mutations', () => {
    it('handles additions, deletions and modifications without patch', () => {
        const added = analyzeGitDiff({ path: 'a', original: 'a\nc', modified: 'a\nb\nc' });
        expect(added.hunks[0]).toMatchObject({ originalLines: [], modifiedLines: ['b'] });
        expect(added).toMatchObject({ additions: 1, deletions: 0 });
        const deleted = analyzeGitDiff({ path: 'a', original: 'a\nb\nc', modified: 'a\nc' });
        expect(deleted.hunks[0].originalLines).toEqual(['b']);
        expect(deleted).toMatchObject({ additions: 0, deletions: 1 });
        const changed = analyzeGitDiff({ path: 'a', original: 'a\nb\nc', modified: 'a\nx\nc' });
        expect(changed.hunks[0]).toMatchObject({ originalStart: 2, modifiedStart: 2, originalLines: ['b'], modifiedLines: ['x'] });
    });
    it('applies only an exactly matching hunk and rejects stale content', () => {
        const analysis = analyzeGitDiff({ path: 'a', original: 'a\nb\nc\n', modified: 'a\nx\nc\n' });
        const content = applyGitDiffHunk({ original: 'a\nb\nc\n', content: 'a\nx\nc\n', hunk: analysis.hunks[0] });
        expect(content).toBe('a\nb\nc\n');
        expect(() => applyGitDiffHunk({ original: '', content: 'a\nchanged\nc\n', hunk: analysis.hunks[0] })).toThrow(GitDiffStaleError);
        try { applyGitDiffHunk({ original: '', content: '', hunk: analysis.hunks[0] });
        } catch (error) { expect((error as Error & { code: string;
            }).code).toBe('GIT_DIFF_STALE');
        }
    });
    it('preserves CRLF on apply and re-analyzes returned content', async () => { const core = new GitDiffWorkerCore();
        const original = 'a\r\nb\r\n';
        const analysis = analyzeGitDiff({ path: 'a', original, modified: 'a\r\nx\r\n' });
        const result = await core.execute('unused', { type: 'apply-hunk', path: 'a', original,
            content: 'a\r\nx\r\n', hunk: analysis.hunks[0] }) as { content: string;
        };
        expect(result.content).toBe(original);
    });
    it.each(['ours', 'theirs', 'both'] as const)('resolves %s conflict and rejects stale blocks', async (choice) => {
        const conflictText = 'before\n<<<<<<< HEAD\nour\ntoo\n=======\ntheir\n>>>>>>> branch\nafter\n';
        const analysis = analyzeGitDiff({ path: 'a', original: '', modified: conflictText });
        const content = resolveGitDiffConflict({ content: conflictText, conflict: analysis.conflicts[0], choice });
        expect(content).toBe(`before\n${choice === 'ours' ? 'our\ntoo\n' : choice === 'theirs' ? 'their\n' : 'our\ntoo\ntheir\n'}after\n`);
        expect(() => resolveGitDiffConflict({ content: conflictText.replace('our', 'changed'), conflict: analysis.conflicts[0], choice }))
            .toThrow(GitDiffStaleError);
    });
    it('混合行尾只改目标行，不把无关行统一成一种 EOL（第 71 轮 R71-1）', () => { const content = 'a\r\nb\nc\r\n';
        const hunk = { id: 'a:hunk:0', filePath: 'a', originalStart: 2, originalEnd: 2,
            modifiedStart: 2, modifiedEnd: 2, originalLines: ['B'], modifiedLines: ['b'], header: '@@ -2,1 +2,1 @@', };
        // 旧实现按「出现过 CRLF 就全用 CRLF」重排，结果会变成 a\r\nB\r\nc\r\n
        expect(applyGitDiffHunk({ original: 'a\r\nB\nc\r\n', content, hunk })).toBe('a\r\nB\nc\r\n');
    });
    it('删除无行尾的末行、在无行尾末行后追加时保持原语义（第 71 轮 R71-1）', () => { const deleteTail = {
            id: 'a:hunk:0', filePath: 'a', originalStart: 2, originalEnd: 2,
            modifiedStart: 2, modifiedEnd: 1, originalLines: [], modifiedLines: ['b'], header: '@@ -2,1 +1,0 @@', };
        expect(applyGitDiffHunk({ original: '', content: 'a\nb', hunk: deleteTail })).toBe('a');
        const appendTail = { id: 'a:hunk:0', filePath: 'a', originalStart: 2, originalEnd: 1,
            modifiedStart: 3, modifiedEnd: 2, originalLines: ['z'], modifiedLines: [], header: '@@ -2,0 +3,1 @@', };
        expect(applyGitDiffHunk({ original: '', content: 'a\nb', hunk: appendTail })).toBe('a\nb\nz');
    });
    it('analyzes 20k lines in under 2s without recursion', () => {
        const original = Array.from({ length: 20000 }, (_, i) => `line-${i}`).join('\n');
        const modified = original.replace('line-10000', 'changed');
        const started = performance.now();
        const analysis = analyzeGitDiff({ path: 'large', original, modified });
        expect(performance.now() - started).toBeLessThan(2000);
        expect(analysis.hunks).toHaveLength(1);
    });
    it('keeps per-edit hunk granularity for scattered edits in a large file with Myers diff', () => {
        const lines = Array.from({ length: 3000 }, (_, index) => `line-${index}`);
        const edited = [...lines];
        const targets = Array.from({ length: 12 }, (_, offset) => 100 + offset * 220);
        for (const target of targets) edited[target] = `changed-${target}`;
        const started = performance.now();
        const analysis = analyzeGitDiff({ path: 'big', original: lines.join('\n'), modified: edited.join('\n') });
        expect(performance.now() - started).toBeLessThan(1000);
        expect(analysis.hunks).toHaveLength(12);
        expect(analysis).toMatchObject({ additions: 12, deletions: 12 });
        expect(analysis.hunks[0]).toMatchObject({ originalStart: 101, modifiedStart: 101,
            originalLines: ['line-100'], modifiedLines: ['changed-100'], });
        expect(analysis.hunks[11]).toMatchObject({ originalStart: targets[11] + 1,
            originalLines: [`line-${targets[11]}`], modifiedLines: [`changed-${targets[11]}`], });
    });
    it('degrades dense rewrites without an N*M or O(ND) blowup', () => {
        const original = Array.from({ length: 6000 }, (_, index) => `a-${index}`).join('\n');
        const modified = Array.from({ length: 6000 }, (_, index) => `b-${index * 7}`).join('\n');
        const started = performance.now();
        const analysis = analyzeGitDiff({ path: 'dense', original, modified });
        expect(performance.now() - started).toBeLessThan(1000);
        expect(analysis.hunks.length).toBeGreaterThan(0);
        expect(analysis).toMatchObject({ additions: 6000, deletions: 6000 });
    });
});
describe('GitDiffWorkerCore load', () => {
    it('loads a real temporary repository and keeps workspace inputs separate', async () => {
        const root = mkdtempSync(path.join(tmpdir(), 'git-diff-core-'));
        tempDirs.push(root);
        execFileSync('git', ['init', '-q'], { cwd: root });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
        writeFileSync(path.join(root, 'a.txt'), 'one\n');
        execFileSync('git', ['add', 'a.txt'], { cwd: root });
        execFileSync('git', ['commit', '-qm', 'initial'], { cwd: root });
        writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\n');
        const core = new GitDiffWorkerCore();
        const result = await core.execute(root, { type: 'load', path: 'a.txt', scope: 'worktree' }) as any;
        expect(result.modified.content).toBe(readFileSync(path.join(root, 'a.txt'), 'utf8'));
        expect(result.analysis.additions).toBe(1);
        expect(result.analysis.hunks[0].modifiedStart).toBeGreaterThan(0);
        const other = mkdtempSync(path.join(tmpdir(), 'git-diff-other-'));
        tempDirs.push(other);
        const isolated = new GitDiffWorkerCore(async (params) => ({ scope: 'untracked', path: 'a.txt',
            original: { content: '', truncated: false }, modified: { content: params.root, truncated: false },
            binary: false, revision: 'r' }));
        const [first, second] = await Promise.all([
            isolated.execute(root, { type: 'analyze', path: 'a', original: '', modified: 'first' }),
            isolated.execute(other, { type: 'analyze', path: 'a', original: '', modified: 'second' }), ]);
        expect(first).not.toEqual(second);
    });
});
