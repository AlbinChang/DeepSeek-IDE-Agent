import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitService } from '@/services/GitService.js';
const execFileAsync = promisify(execFile);
const roots: string[] = [];
async function git(root: string, ...args: string[]): Promise<string> {
    const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
    return result.stdout;
}
async function makeRepo(): Promise<string> { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-service-'));
    roots.push(root);
    await execFileAsync('git', ['init', '-b', 'main', root]);
    await git(root, 'config', '--local', 'user.name', 'Git Service Test');
    await git(root, 'config', '--local', 'user.email', 'git-service@example.invalid');
    await git(root, 'config', '--local', 'core.autocrlf', 'false');
    return root;
}
async function write(root: string, relativePath: string, content: string | Buffer): Promise<void> {
    const target = path.join(root, ...relativePath.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
}
async function commitAll(root: string, message: string): Promise<string> { await git(root, 'add', '--', '.');
    await git(root, 'commit', '-m', message);
    return (await git(root, 'rev-parse', 'HEAD')).trim();
}
async function mergeFixture(root: string): Promise<string> { await write(root, 'conflict.txt', 'base\n');
    await commitAll(root, 'chore: base');
    await git(root, 'checkout', '-b', 'feature');
    await write(root, 'conflict.txt', 'theirs\n');
    await commitAll(root, 'feat: theirs');
    await git(root, 'checkout', 'main');
    await write(root, 'conflict.txt', 'ours\n');
    await commitAll(root, 'fix: ours');
    const status = await GitService.getStatus(root);
    await expect(GitService.merge({ root, branch: 'feature', expectedRevision: status.revision })).rejects.toThrow();
    return (await GitService.getStatus(root)).revision;
}
beforeEach(() => { roots.length = 0;
});
/** Windows 上 git 子进程/杀软可能短暂占用目录，删除失败时按短退避重试。 */
async function removeRootWithRetry(root: string): Promise<void> { for (let attempt = 0;; attempt++) { try {
            await fs.rm(root, { recursive: true, force: true });
            return;
        } catch (error: any) { const retryable = ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(String(error?.code));
            if (!retryable || attempt >= 5)
                throw error;
            await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
        }
    }
}
afterEach(async () => { vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map(removeRootWithRetry));
});
describe('GitService real repositories', () => {
    it('partitions staged, unstaged, untracked and conflicted states', async () => { const root = await makeRepo();
        await write(root, 'mixed.txt', 'base\n');
        await commitAll(root, 'chore: base');
        await write(root, 'mixed.txt', 'staged\n');
        await git(root, 'add', '--', 'mixed.txt');
        await write(root, 'mixed.txt', 'disk\n');
        await write(root, 'new-中文.txt', '你好\n');
        const status = await GitService.getStatus(root);
        const mixed = status.changes.find(change => change.path === 'mixed.txt');
        expect(mixed).toMatchObject({ staged: true, unstaged: true, untracked: false, conflicted: false });
        expect(status.changes.find(change => change.path === 'new-中文.txt')).toMatchObject({
            staged: false, unstaged: false, untracked: true, });
        expect(status.operation).toBe('none');
        expect(status.revision).toMatch(/^[a-f0-9]{64}$/);
    });
    it('reads worktree, staged, unborn, untracked and commit diffs with UTF-8', async () => {
        const root = await makeRepo();
        await write(root, 'unborn.txt', '暂存内容\n');
        await git(root, 'add', '--', 'unborn.txt');
        const unborn = await GitService.getDiff({ root, path: 'unborn.txt', scope: 'staged' });
        expect(unborn.original.content).toBe('');
        expect(unborn.modified.content).toBe('暂存内容\n');
        await write(root, 'file.txt', '旧内容\n');
        const baseHash = await commitAll(root, 'chore: base');
        await write(root, 'file.txt', '索引内容\n');
        await git(root, 'add', '--', 'file.txt');
        await write(root, 'file.txt', '磁盘内容\n');
        await write(root, 'untracked.txt', '新文件\n');
        const worktree = await GitService.getDiff({ root, path: 'file.txt', scope: 'worktree' });
        expect(worktree.original.content).toBe('索引内容\n');
        expect(worktree.modified.content).toBe('磁盘内容\n');
        const staged = await GitService.getDiff({ root, path: 'file.txt', scope: 'staged' });
        expect(staged.original.content).toBe('旧内容\n');
        expect(staged.modified.content).toBe('索引内容\n');
        const untracked = await GitService.getDiff({ root, path: 'untracked.txt', scope: 'untracked' });
        expect(untracked.original.content).toBe('');
        expect(untracked.modified.content).toBe('新文件\n');
        await git(root, 'add', '--', 'file.txt');
        await git(root, 'commit', '-m', 'feat: update');
        const commitHash = (await git(root, 'rev-parse', 'HEAD')).trim();
        const committed = await GitService.getDiff({ root, path: 'file.txt', scope: 'commit', commitHash });
        expect(committed.original.content).toBe('旧内容\n');
        expect(committed.modified.content).toBe('磁盘内容\n');
        expect(commitHash).not.toBe(baseHash);
    }, 60000);
    it('handles root-commit additions and worktree, staged and commit deletions', async () => {
        const root = await makeRepo();
        await write(root, 'delete.txt', 'delete me\n');
        const rootCommit = await commitAll(root, 'chore: root');
        const added = await GitService.getDiff({ root, path: 'delete.txt', scope: 'commit', commitHash: rootCommit });
        expect(added.original.content).toBe('');
        expect(added.modified.content).toBe('delete me\n');
        await fs.rm(path.join(root, 'delete.txt'));
        const worktree = await GitService.getDiff({ root, path: 'delete.txt', scope: 'worktree' });
        expect(worktree.original.content).toBe('delete me\n');
        expect(worktree.modified.content).toBe('');
        await git(root, 'add', '--', 'delete.txt');
        const staged = await GitService.getDiff({ root, path: 'delete.txt', scope: 'staged' });
        expect(staged.original.content).toBe('delete me\n');
        expect(staged.modified.content).toBe('');
        await git(root, 'commit', '-m', 'chore: delete');
        const deletedHash = (await git(root, 'rev-parse', 'HEAD')).trim();
        const deleted = await GitService.getDiff({ root, path: 'delete.txt', scope: 'commit', commitHash: deletedHash });
        expect(deleted.original.content).toBe('delete me\n');
        expect(deleted.modified.content).toBe('');
    }, 60000);
    it('marks binary diffs and truncates text at a byte boundary', async () => { const root = await makeRepo();
        await write(root, 'binary.dat', Buffer.from([0, 1, 2, 255]));
        const binary = await GitService.getDiff({ root, path: 'binary.dat', scope: 'untracked' });
        expect(binary.binary).toBe(true);
        expect(binary.modified.content).toBe('');
        expect(binary.modified.truncated).toBe(true);
        await write(root, 'large.txt', 'x'.repeat(257 * 1024));
        const large = await GitService.getDiff({ root, path: 'large.txt', scope: 'untracked' });
        expect(large.modified.truncated).toBe(true);
        expect(Buffer.byteLength(large.modified.content)).toBe(256 * 1024);
    });
    it('stages and unstages only requested paths and rejects option-like or escaping paths', async () => {
        const root = await makeRepo();
        await write(root, 'a.txt', 'a\n');
        await write(root, 'b.txt', 'b\n');
        const initial = await GitService.getStatus(root);
        const staged = await GitService.stage({ root, paths: ['a.txt'], expectedRevision: initial.revision });
        expect(staged.changes.find(change => change.path === 'a.txt')?.staged).toBe(true);
        expect(staged.changes.find(change => change.path === 'b.txt')?.untracked).toBe(true);
        const unstaged = await GitService.unstage({ root, paths: ['a.txt'], expectedRevision: staged.revision });
        expect(unstaged.changes.find(change => change.path === 'a.txt')?.untracked).toBe(true);
        await expect(GitService.stage({ root, paths: ['../outside'], expectedRevision: unstaged.revision }))
            .rejects.toMatchObject({ code: 'INVALID_PATH' });
        await expect(GitService.stage({ root, paths: ['.git/config'], expectedRevision: unstaged.revision }))
            .rejects.toMatchObject({ code: 'INVALID_PATH' });
        await expect(GitService.stage({ root, paths: [path.resolve(root, 'a.txt')], expectedRevision: unstaged.revision }))
            .rejects.toMatchObject({ code: 'INVALID_PATH' });
    }, 60000);
    it('discards tracked worktree changes to the index and backs up untracked files recoverably', async () => {
        const root = await makeRepo();
        await write(root, 'tracked.txt', 'base\n');
        await commitAll(root, 'chore: base');
        await write(root, 'tracked.txt', 'staged\n');
        await git(root, 'add', '--', 'tracked.txt');
        await write(root, 'tracked.txt', 'disk\n');
        await write(root, 'folder/untracked.txt', 'keep me\n');
        const before = await GitService.getStatus(root);
        const result = await GitService.discard({
            root, paths: ['tracked.txt', 'folder/untracked.txt'], expectedRevision: before.revision, });
        expect(await fs.readFile(path.join(root, 'tracked.txt'), 'utf8')).toBe('staged\n');
        expect(result.changes.find(change => change.path === 'tracked.txt')).toMatchObject({ staged: true, unstaged: false });
        expect(result.changes.some(change => change.path === 'folder/untracked.txt')).toBe(false);
        expect(result.backups).toHaveLength(1);
        const backup = result.backups![0];
        expect(backup.backupPath).toContain(path.join('.git', 'ai-agent-backups'));
        expect(await fs.readFile(backup.backupPath, 'utf8')).toBe('keep me\n');
        await expect(fs.access(path.join(root, 'folder', 'untracked.txt'))).rejects.toThrow();
    });
    it('rolls back already moved untracked files when a later backup rename fails', async () => {
        const root = await makeRepo();
        await write(root, 'first.txt', 'first\n');
        await write(root, 'second.txt', 'second\n');
        const before = await GitService.getStatus(root);
        const originalRename = fs.rename.bind(fs);
        let calls = 0;
        const rename = vi.spyOn(fs, 'rename').mockImplementation(async (source: any, destination: any) => { calls += 1;
            if (calls === 2)
                throw Object.assign(new Error('simulated EPERM'), { code: 'EPERM' });
            return originalRename(source, destination);
        });
        try { await expect(GitService.discard({
                root, paths: ['first.txt', 'second.txt'], expectedRevision: before.revision,
            })).rejects.toMatchObject({ code: 'EPERM' });
            expect(await fs.readFile(path.join(root, 'first.txt'), 'utf8')).toBe('first\n');
            expect(await fs.readFile(path.join(root, 'second.txt'), 'utf8')).toBe('second\n');
        } finally { rename.mockRestore();
        }
    });
    it('rejects stale writes before changing the repository', async () => { const root = await makeRepo();
        await write(root, 'a.txt', 'a\n');
        const stale = (await GitService.getStatus(root)).revision;
        await write(root, 'a.txt', 'changed\n');
        await expect(GitService.stage({ root, paths: ['a.txt'], expectedRevision: stale }))
            .rejects.toMatchObject({ code: 'STALE_REVISION' });
        expect((await GitService.getStatus(root)).changes[0].untracked).toBe(true);
    });
    it('commits only staged content, preserves unstaged edits and rejects empty messages', async () => {
        const root = await makeRepo();
        await write(root, 'a.txt', 'base\n');
        await commitAll(root, 'chore: base');
        await write(root, 'a.txt', 'committed\n');
        await git(root, 'add', '--', 'a.txt');
        await write(root, 'a.txt', 'not committed\n');
        const status = await GitService.getStatus(root);
        const result = await GitService.commit({ root, message: 'feat: staged only', expectedRevision: status.revision });
        expect(await git(root, 'show', 'HEAD:a.txt')).toBe('committed\n');
        expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('not committed\n');
        expect(result.changes.find(change => change.path === 'a.txt')).toMatchObject({ staged: false, unstaged: true });
        await expect(GitService.commit({ root, message: '  ', expectedRevision: result.revision }))
            .rejects.toMatchObject({ code: 'EMPTY_COMMIT_MESSAGE' });
    }, 60000);
    it.each(['ours', 'theirs'] as const)('resolves merge conflicts with %s and stages the result', async (resolution) => {
        const root = await makeRepo();
        const revision = await mergeFixture(root);
        const conflicted = await GitService.getStatus(root);
        expect(conflicted.operation).toBe('merge');
        expect(conflicted.changes.find(change => change.path === 'conflict.txt')?.conflicted).toBe(true);
        const conflictDiff = await GitService.getDiff({ root, path: 'conflict.txt', scope: 'conflict' });
        expect(conflictDiff.original.content).toBe('ours\n');
        expect(conflictDiff.modified.content).toBe(await fs.readFile(path.join(root, 'conflict.txt'), 'utf8'));
        expect(conflictDiff.modified.content).toContain('<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature');
        const resolved = await GitService.resolveConflict({ root, path: 'conflict.txt', resolution, expectedRevision: revision });
        expect(await fs.readFile(path.join(root, 'conflict.txt'), 'utf8')).toBe(`${resolution}\n`);
        expect(resolved.changes.some(change => change.path === 'conflict.txt' && change.conflicted)).toBe(false);
    }, 60000);
    it('reads the current conflicted worktree with bounded truncation and path validation', async () => {
        const root = await makeRepo();
        await mergeFixture(root);
        await write(root, 'conflict.txt', `<<<<<<< HEAD\nours\n=======\n${'edited\n'.repeat(40000)}>>>>>>> feature\n`);
        const diff = await GitService.getDiff({ root, path: 'conflict.txt', scope: 'conflict' });
        expect(diff.original.content).toBe('ours\n');
        expect(diff.modified.content).toContain('<<<<<<< HEAD');
        expect(diff.modified.content).not.toContain('theirs\n>>>>>>> feature');
        expect(diff.modified.truncated).toBe(true);
        expect(Buffer.byteLength(diff.modified.content)).toBe(256 * 1024);
        await expect(GitService.getDiff({ root, path: '../outside.txt', scope: 'conflict' }))
            .rejects.toMatchObject({ code: 'INVALID_PATH' });
        await expect(GitService.getDiff({ root, path: '.git/MERGE_HEAD', scope: 'conflict' }))
            .rejects.toMatchObject({ code: 'INVALID_PATH' });
    }, 60000);
    it('resolves a conflict from the edited worktree and aborts only an active merge', async () => {
        const root = await makeRepo();
        await mergeFixture(root);
        await write(root, 'conflict.txt', 'manual result\n');
        const editedRevision = (await GitService.getStatus(root)).revision;
        await GitService.resolveConflict({ root, path: 'conflict.txt', resolution: 'worktree', expectedRevision: editedRevision });
        expect(await fs.readFile(path.join(root, 'conflict.txt'), 'utf8')).toBe('manual result\n');
        const aborted = await GitService.abortMerge(root);
        expect(aborted.operation).toBe('none');
        expect(aborted.changes).toHaveLength(0);
        expect(await fs.readFile(path.join(root, 'conflict.txt'), 'utf8')).toBe('ours\n');
        await expect(GitService.abortMerge(root)).rejects.toMatchObject({ code: 'NO_MERGE_IN_PROGRESS' });
    }, 60000);
    it('lists local branches', async () => { const root = await makeRepo();
        await write(root, 'a.txt', 'a\n');
        await commitAll(root, 'chore: base');
        await git(root, 'branch', 'feature');
        expect(await GitService.getBranches(root)).toEqual([{ name: 'feature', current: false, ahead: 0, behind: 0 },
            { name: 'main', current: true, ahead: 0, behind: 0 },]);
    });
    it('normalizes Windows drive-letter case for status and write queue keys', async () => {
        expect((GitService as any).repositoryKey('c:\\Repo\\Project'))
            .toBe((GitService as any).repositoryKey('C:\\Repo\\Project'));
        if (process.platform === 'win32') { const root = await makeRepo();
            await write(root, 'a.txt', 'a\n');
            const variant = root.replace(/^([A-Za-z]):/, (_match, drive: string) => `${drive.toLowerCase()}:`);
            const status = vi.spyOn(GitService as any, 'status');
            await Promise.all([GitService.getStatus(root), GitService.getStatus(variant)]);
            expect(status).toHaveBeenCalledTimes(1);
        }
    });
    it('coalesces concurrent full and summary status reads independently', async () => { const root = await makeRepo();
        await write(root, 'a.txt', 'a\n');
        const full = vi.spyOn(GitService as any, 'status');
        const summary = vi.spyOn(GitService as any, 'statusSummary');
        const fullResults = await Promise.all(Array.from({ length: 8 }, () => GitService.getStatus(root)));
        const summaryResults = await Promise.all(Array.from({ length: 8 }, () => GitService.getStatus(root, { summaryOnly: true })));
        expect(full).toHaveBeenCalledTimes(1);
        expect(summary).toHaveBeenCalledTimes(1);
        expect(fullResults.every(result => result.revision === fullResults[0].revision)).toBe(true);
        expect(summaryResults.every(result => result.revision === '')).toBe(true);
        await GitService.getStatus(root);
        expect(full).toHaveBeenCalledTimes(2);
    });
    it('uses streaming diffs instead of per-change ls-files batches for full revisions', async () => {
        const root = await makeRepo();
        await write(root, 'tracked.txt', 'base\n');
        await commitAll(root, 'chore: base');
        await write(root, 'tracked.txt', 'changed\n');
        const raw = vi.spyOn(GitService as any, 'raw');
        const before = await GitService.getStatus(root);
        expect(raw.mock.calls.map(call => call[1] as string[]).filter(args => args[0] === 'ls-files')).toHaveLength(0);
        await write(root, 'tracked.txt', 'changed again\n');
        const after = await GitService.getStatus(root);
        expect(after.revision).not.toBe(before.revision);
    });
    it('reads only the diff prefix from disk instead of loading the whole file', async () => {
        const root = await makeRepo();
        const target = path.join(root, 'large.txt');
        await write(root, 'large.txt', 'x'.repeat(600 * 1024));
        const readFile = vi.spyOn(fs, 'readFile');
        const diff = await GitService.getDiff({ root, path: 'large.txt', scope: 'untracked' });
        expect(diff.modified.truncated).toBe(true);
        expect(Buffer.byteLength(diff.modified.content)).toBe(256 * 1024);
        expect(readFile.mock.calls.some(call => path.resolve(String(call[0])) === path.resolve(target))).toBe(false);
    });
    it('returns empty buffers only for missing objects, not other git or maxBuffer failures', async () => {
        const root = await makeRepo();
        await write(root, 'large.txt', 'x'.repeat(33 * 1024 * 1024));
        await commitAll(root, 'chore: large');
        await expect((GitService as any).rawBuffer(root, ['show', 'HEAD:missing.txt'], true)).resolves.toHaveLength(0);
        await expect((GitService as any).rawBuffer(root, ['show', '--not-a-valid-option'], true)).rejects.toThrow();
        await expect((GitService as any).rawBuffer(root, ['show', 'HEAD:large.txt'], true)).rejects.toMatchObject({
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', });
    });
    it('loads a diff without recomputing repository status when revision is omitted', async () => {
        const root = await makeRepo();
        await write(root, 'a.txt', 'one\n');
        await commitAll(root, 'chore: base');
        await write(root, 'a.txt', 'two\n');
        const status = vi.spyOn(GitService as any, 'status');
        const diff = await GitService.getDiff({ root, path: 'a.txt', scope: 'worktree' });
        expect(status).not.toHaveBeenCalled();
        expect(diff.modified.content).toBe('two\n');
        expect(diff.revision).toMatch(/^[a-f0-9]{64}$/);
        const echoed = await GitService.getDiff({ root, path: 'a.txt', scope: 'worktree', revision: 'rev-explicit' });
        expect(echoed.revision).toBe('rev-explicit');
    });
    it('caches diff loads by file/index stat and invalidates on content, index and HEAD changes', async () => {
        const root = await makeRepo();
        await write(root, 'a.txt', 'one\n');
        await commitAll(root, 'chore: base');
        await write(root, 'a.txt', 'two\n');
        const loadDiff = vi.spyOn(GitService as any, 'loadDiff');
        const first = await GitService.getDiff({ root, path: 'a.txt', scope: 'worktree', revision: 'r1' });
        const cached = await GitService.getDiff({ root, path: 'a.txt', scope: 'worktree', revision: 'r2' });
        expect(loadDiff).toHaveBeenCalledTimes(1);
        expect(first.modified.content).toBe('two\n');
        expect(cached).toMatchObject({ revision: 'r2', modified: { content: 'two\n' } });
        await write(root, 'a.txt', 'six\n');
        const changed = await GitService.getDiff({ root, path: 'a.txt', scope: 'worktree', revision: 'r3' });
        expect(loadDiff).toHaveBeenCalledTimes(2);
        expect(changed.modified.content).toBe('six\n');
        await git(root, 'add', '--', 'a.txt');
        await GitService.getDiff({ root, path: 'a.txt', scope: 'staged', revision: 'r4' });
        await GitService.getDiff({ root, path: 'a.txt', scope: 'staged', revision: 'r5' });
        expect(loadDiff).toHaveBeenCalledTimes(3);
        await git(root, 'commit', '-m', 'chore: commit');
        await GitService.getDiff({ root, path: 'a.txt', scope: 'staged', revision: 'r6' });
        expect(loadDiff).toHaveBeenCalledTimes(4);
    });
    it('coalesces concurrent identical diff loads and caches immutable commit diffs', async () => {
        const root = await makeRepo();
        await write(root, 'a.txt', 'one\n');
        const commit = await commitAll(root, 'chore: base');
        await write(root, 'a.txt', 'two\n');
        const loadDiff = vi.spyOn(GitService as any, 'loadDiff');
        const [left, right] = await Promise.all([
            GitService.getDiff({ root, path: 'a.txt', scope: 'worktree', revision: 'r1' }),
            GitService.getDiff({ root, path: 'a.txt', scope: 'worktree', revision: 'r1' }), ]);
        expect(loadDiff).toHaveBeenCalledTimes(1);
        expect(left.modified.content).toBe('two\n');
        expect(right.modified.content).toBe('two\n');
        await GitService.getDiff({ root, path: 'a.txt', scope: 'commit', commitHash: commit, revision: 'c1' });
        await write(root, 'a.txt', 'three\n');
        await GitService.getDiff({ root, path: 'a.txt', scope: 'commit', commitHash: commit, revision: 'c2' });
        expect(loadDiff).toHaveBeenCalledTimes(2);
    });
    it('lists branches with one for-each-ref call and resolves packed/detached HEAD without rev-parse', async () => {
        const root = await makeRepo();
        await write(root, 'a.txt', 'a\n');
        await commitAll(root, 'chore: base');
        await git(root, 'branch', 'feature');
        await git(root, 'pack-refs', '--all', '--prune');
        const expectedHead = (await git(root, 'rev-parse', 'HEAD')).trim();
        const status = await GitService.getStatus(root);
        expect(status.headHash).toBe(expectedHead);
        const raw = vi.spyOn(GitService as any, 'raw');
        const branches = await GitService.getBranches(root);
        expect(branches).toEqual([{ name: 'feature', current: false, ahead: 0, behind: 0 },
            { name: 'main', current: true, ahead: 0, behind: 0 }]);
        expect(raw).toHaveBeenCalledTimes(1);
        expect(raw.mock.calls[0][1]).toEqual(['for-each-ref',
            '--format=%(HEAD)%00%(refname:short)%00%(upstream:short)%00%(upstream:track)', 'refs/heads']);
        await git(root, 'checkout', '--detach', '-q');
        const detached = await GitService.getStatus(root);
        expect(detached.headHash).toBe((await git(root, 'rev-parse', 'HEAD')).trim());
    });
    it('bounds worktree patch reads for very large modified files', async () => {
        const root = await makeRepo();
        await write(root, 'big.txt', 'a\n'.repeat(1000));
        await commitAll(root, 'chore: big');
        await write(root, 'big.txt', 'b\n'.repeat(200000));
        const diff = await GitService.getDiff({ root, path: 'big.txt', scope: 'worktree' });
        expect(diff.modified.truncated).toBe(true);
        expect(Buffer.byteLength(diff.modified.content)).toBe(256 * 1024);
        expect(Buffer.byteLength(diff.patch || '', 'utf8')).toBeLessThanOrEqual(256 * 1024);
        expect(diff.patch || '').toContain('@@');
    });
});
