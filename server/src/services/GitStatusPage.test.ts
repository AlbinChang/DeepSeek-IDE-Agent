import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitService } from '@/services/GitService.js';
import { GitSpawn, porcelainStatusRecords, streamGitStatusPage } from '@/services/GitStatusPage.js';
const execFileAsync = promisify(execFile);
const roots: string[] = [];
async function git(root: string, ...args: string[]): Promise<string> {
    return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}
async function makeRepo(): Promise<string> { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-status-page-'));
    roots.push(root);
    await execFileAsync('git', ['init', '-b', 'main', root]);
    await git(root, 'config', '--local', 'user.name', 'Git Status Page Test');
    await git(root, 'config', '--local', 'user.email', 'git-status-page@example.invalid');
    await git(root, 'config', '--local', 'core.autocrlf', 'false');
    return root;
}
async function write(root: string, relativePath: string, content: string): Promise<void> {
    const target = path.join(root, ...relativePath.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
}
function fakeSpawn(outputFor: (args: string[]) => { stdout: Buffer | string;
    stderr?: Buffer | string;
    code?: number;
}): GitSpawn { return ((_command: string, args: readonly string[]) => { const output = outputFor([...args]);
        const child = Object.assign(new EventEmitter(), { stdout: Readable.from([output.stdout]),
            stderr: Readable.from([output.stderr || '']), });
        setImmediate(() => child.emit('close', output.code ?? 0));
        return child;
    }) as unknown as GitSpawn;
}
beforeEach(() => { roots.length = 0; });
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
describe('GitService.getStatusPage real repositories', () => {
    it('returns unique first/next pages, counts mixed in both groups, and shares full revisions', async () => {
        const root = await makeRepo();
        await write(root, 'mixed.txt', 'base\n');
        await git(root, 'add', '--', 'mixed.txt');
        await git(root, 'commit', '-m', 'chore: base');
        await write(root, 'mixed.txt', 'staged\n');
        await git(root, 'add', '--', 'mixed.txt');
        await write(root, 'mixed.txt', 'disk\n');
        await write(root, 'new-a.txt', 'a\n');
        await write(root, 'new-b.txt', 'b\n');
        const first = await GitService.getStatusPage({ root, limit: 2 });
        const next = await GitService.getStatusPage({ root, offset: 2, limit: 2 });
        expect(first.page).toEqual({ offset: 0, limit: 2, totalChanges: 3, hasMore: true });
        expect(next.page).toEqual({ offset: 2, limit: 2, totalChanges: 3, hasMore: false });
        expect(first.snapshot.changes.map(change => change.path)).toEqual(['mixed.txt', 'new-a.txt']);
        expect(next.snapshot.changes.map(change => change.path)).toEqual(['new-b.txt']);
        expect(first.snapshot.changes[0]).toMatchObject({ staged: true, unstaged: true });
        expect(first.snapshot.groupCounts).toEqual({ conflicted: 0, staged: 1, unstaged: 1, untracked: 2 });
        expect(first.snapshot.totalChanges).toBe(3);
        expect(next.snapshot.revision).toBe(first.snapshot.revision);
        expect(next.snapshot.structureRevision).toBe(first.snapshot.structureRevision);
        expect((await GitService.getStatus(root)).revision).toBe(first.snapshot.revision);
    });
    it('keeps summary structure stable for content edits, detects structural edits, and accepts page revision for stage', async () => {
        const root = await makeRepo();
        await write(root, 'a.txt', 'a\n');
        const before = await GitService.getStatusPage({ root, summaryOnly: true });
        const full = await GitService.getStatusPage({ root });
        expect(before.snapshot.revision).toBe('');
        expect(before.snapshot.structureRevision).toBe(full.snapshot.structureRevision);
        await write(root, 'a.txt', 'changed bytes\n');
        const contentChanged = await GitService.getStatusPage({ root, summaryOnly: true });
        const changedFull = await GitService.getStatusPage({ root });
        expect(contentChanged.snapshot.structureRevision).toBe(before.snapshot.structureRevision);
        expect(changedFull.snapshot.revision).not.toBe(full.snapshot.revision);
        await write(root, 'b.txt', 'new\n');
        expect((await GitService.getStatusPage({ root, summaryOnly: true })).snapshot.structureRevision)
            .not.toBe(before.snapshot.structureRevision);
        const currentFull = await GitService.getStatusPage({ root, offset: 0, limit: 1 });
        const staged = await GitService.stage({ root, paths: ['a.txt'], expectedRevision: currentFull.snapshot.revision });
        expect(staged.changes.find(change => change.path === 'a.txt')?.staged).toBe(true);
        await expect(GitService.stage({ root, paths: ['b.txt'], expectedRevision: currentFull.snapshot.revision }))
            .rejects.toMatchObject({ code: 'STALE_REVISION' });
    });
    it('detects tracked and staged content changes that keep the status structure identical', async () => {
        const root = await makeRepo();
        await write(root, 'a.txt', 'base\n');
        await git(root, 'add', '--', 'a.txt');
        await git(root, 'commit', '-m', 'chore: base');
        await write(root, 'a.txt', 'first\n');
        const worktreeBefore = await GitService.getStatusPage({ root });
        await write(root, 'a.txt', 'other\n');
        const worktreeAfter = await GitService.getStatusPage({ root });
        expect(worktreeAfter.snapshot.structureRevision).toBe(worktreeBefore.snapshot.structureRevision);
        expect(worktreeAfter.snapshot.revision).not.toBe(worktreeBefore.snapshot.revision);
        await git(root, 'add', '--', 'a.txt');
        const stagedBefore = await GitService.getStatusPage({ root });
        await write(root, 'a.txt', 'third\n');
        await git(root, 'add', '--', 'a.txt');
        const stagedAfter = await GitService.getStatusPage({ root });
        expect(stagedAfter.snapshot.structureRevision).toBe(stagedBefore.snapshot.structureRevision);
        expect(stagedAfter.snapshot.revision).not.toBe(stagedBefore.snapshot.revision);
    });
    it('passes page metadata through legacy status and limits post-write snapshots to 200 changes', async () => {
        const root = await makeRepo();
        for (let index = 0; index < 201; index++)
            await write(root, `file-${String(index).padStart(3, '0')}.txt`, `${index}\n`);
        const legacy = await GitService.getStatus(root);
        expect(legacy).toMatchObject({ totalChanges: 201, hasMore: false, groupCounts: { untracked: 201 } });
        expect(legacy.structureRevision).toMatch(/^[a-f0-9]{64}$/);
        expect(legacy.changes).toHaveLength(201);
        const staged = await GitService.stage({ root, paths: ['file-000.txt'], expectedRevision: legacy.revision });
        expect(staged.changes).toHaveLength(200);
        expect(staged).toMatchObject({ totalChanges: 201, hasMore: true,
            groupCounts: { conflicted: 0, staged: 1, unstaged: 0, untracked: 200 }, });
        const page = await GitService.getStatusPage({ root, limit: 1 });
        expect(staged.revision).toBe(page.snapshot.revision);
        expect(staged.structureRevision).toBe(page.snapshot.structureRevision);
    });
    it('handles empty repositories and rejects non-repositories', async () => { const root = await makeRepo();
        const result = await GitService.getStatusPage({ root });
        expect(result.snapshot).toMatchObject({
            branch: 'main', headHash: null, changes: [], totalChanges: 0, hasMore: false,
            groupCounts: { conflicted: 0, staged: 0, unstaged: 0, untracked: 0 }, });
        expect(result.snapshot.revision).toMatch(/^[a-f0-9]{64}$/);
        const nonRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'git-status-page-nonrepo-'));
        roots.push(nonRepo);
        await expect(GitService.getStatusPage({ root: nonRepo })).rejects.toThrow();
    });
});
describe('streaming status protocol', () => {
    it('normalizes page bounds and incrementally decodes split UTF-8 records', async () => {
        const encoded = Buffer.from('## No commits yet on main\0?? 中文-😀.txt\0', 'utf8');
        const split = encoded.indexOf(Buffer.from('😀')) + 1;
        const records: string[] = [];
        for await (const record of porcelainStatusRecords(Readable.from([
            encoded.subarray(0, split), encoded.subarray(split), ])))
            records.push(record);
        expect(records[1]).toBe('?? 中文-😀.txt');
        const result = await streamGitStatusPage({
            repoRoot: '/synthetic', headHash: null, operation: 'none', offset: -4, limit: 5000,
            spawnGit: fakeSpawn(args => ({ stdout: args.includes('status') ? encoded : '' })),
            hashUntrackedBatch: async (_root, paths) => paths.map(() => 'hash'), });
        expect(result.page).toEqual({ offset: 0, limit: 1000, totalChanges: 1, hasMore: false });
    });
    it('hashes untracked paths in deterministic batches of 100 while retaining only the requested page', async () => {
        const output = `## main\0${Array.from({ length: 205 }, (_, index) => `?? file-${index}.txt\0`).join('')}`;
        const batchSizes: number[] = [];
        const scan = () => streamGitStatusPage({
            repoRoot: '/synthetic', headHash: null, operation: 'none', offset: 203, limit: 2,
            spawnGit: fakeSpawn(args => ({ stdout: args.includes('status') ? output : '' })),
            hashUntrackedBatch: async (_root, paths) => { batchSizes.push(paths.length);
                return paths.map(filePath => `hash:${filePath}`);
            }, });
        const first = await scan();
        const second = await scan();
        expect(batchSizes).toEqual([100, 100, 5, 100, 100, 5]);
        expect(first.snapshot.changes.map(change => change.path)).toEqual(['file-203.txt', 'file-204.txt']);
        expect(first.snapshot.groupCounts.untracked).toBe(205);
        expect(second.snapshot.revision).toBe(first.snapshot.revision);
    });
    it('retries one changed structure with fresh context and rejects a second change explicitly', async () => {
        const changingOnce = ['## main\0 M first.txt\0', '## main\0 M changed.txt\0', '## main\0 M stable.txt\0', '## main\0 M stable.txt\0'];
        let reloads = 0;
        const result = await streamGitStatusPage({ repoRoot: '/synthetic', headHash: null, operation: 'none',
            spawnGit: fakeSpawn(args => ({ stdout: args.includes('status') ? changingOnce.shift() || '' : '' })),
            reloadContext: async () => { reloads++;
                return { headHash: null, operation: 'none' as const };
            }, });
        expect(result.snapshot.changes[0].path).toBe('stable.txt');
        expect(reloads).toBe(2);
        const alwaysChanging = ['## main\0 M a.txt\0', '## main\0 M b.txt\0', '## main\0 M c.txt\0', '## main\0 M d.txt\0'];
        await expect(streamGitStatusPage({ repoRoot: '/synthetic', headHash: null, operation: 'none',
            spawnGit: fakeSpawn(args => ({ stdout: args.includes('status') ? alwaysChanging.shift() || '' : '' })),
            reloadContext: async () => ({ headHash: null, operation: 'none' as const }),
        })).rejects.toMatchObject({ code: 'GIT_STATUS_CHANGED' });
        expect(alwaysChanging).toHaveLength(0);
    });
    it('re-reads HEAD and retries with the new head instead of returning a mixed revision', async () => {
        const heads = ['b'.repeat(40), 'b'.repeat(40)];
        const result = await streamGitStatusPage({ repoRoot: '/synthetic', headHash: 'a'.repeat(40), operation: 'none',
            spawnGit: fakeSpawn(args => ({ stdout: args.includes('status') ? '## main\0' : '' })),
            reloadContext: async () => ({ headHash: heads.shift()!, operation: 'none' as const }), });
        expect(result.snapshot.headHash).toBe('b'.repeat(40));
        expect(heads).toHaveLength(0);
    });
    it('kills a live child on stdout iteration errors and does not settle completion twice', async () => {
        const streamError = new Error('synthetic stdout failure');
        const kill = vi.fn();
        const child = Object.assign(new EventEmitter(), {
            stdout: new Readable({ read() { this.destroy(streamError); } }), stderr: Readable.from(['']), killed: false,
            kill, });
        setImmediate(() => { child.emit('error', streamError);
            child.emit('close', 0);
        });
        await expect(streamGitStatusPage({ repoRoot: '/synthetic', headHash: null, operation: 'none',
            spawnGit: (() => child) as unknown as GitSpawn, })).rejects.toThrow('synthetic stdout failure');
        expect(kill).toHaveBeenCalledTimes(1);
    });
    it('propagates failed commands with bounded stderr', async () => { const noisy = 'x'.repeat(80 * 1024);
        await expect(streamGitStatusPage({ repoRoot: '/synthetic', headHash: null, operation: 'none',
            spawnGit: fakeSpawn(args => args.includes('status')
                ? { stdout: '', stderr: noisy, code: 128 }
                : { stdout: '' }), })).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' });
        await expect(streamGitStatusPage({ repoRoot: '/synthetic', headHash: null, operation: 'none',
            spawnGit: fakeSpawn(args => args.includes('status')
                ? { stdout: '', stderr: noisy, code: 128 }
                : { stdout: '' }), })).rejects.toThrow('[stderr truncated to 64 KiB]');
    });
    it('builds full revisions from compact staged raw state and worktree fingerprints without binary patches', async () => {
        const statusOutput = ['## main\0', 'MM tracked.txt\0', ' M modified.txt\0', ' D deleted.txt\0',
            'R  renamed.txt\0old-name.txt\0', '?? untracked.txt\0'].join('');
        const commands: string[][] = [];
        const seenPaths: string[][] = [];
        const spawnSpy: GitSpawn = ((_command: string, args: readonly string[]) => { const commandArgs = [...args];
            commands.push(commandArgs);
            const stdout = commandArgs.includes('status') ? Readable.from([statusOutput]) : Readable.from(['raw-index-state']);
            const child = Object.assign(new EventEmitter(), { stdout, stderr: Readable.from(['']), });
            setImmediate(() => child.emit('close', 0));
            return child;
        }) as unknown as GitSpawn;
        const result = await streamGitStatusPage({ repoRoot: '/synthetic', headHash: 'a'.repeat(40), operation: 'none',
            spawnGit: spawnSpy,
            fingerprintWorktree: async (_root, paths) => { seenPaths.push([...paths]);
                return paths.map(filePath => `token:${filePath}`);
            },
            reloadContext: async () => ({ headHash: 'a'.repeat(40), operation: 'none' as const }), });
        expect(commands.some(args => args.includes('--binary'))).toBe(false);
        expect(commands.some(args => args.includes('diff') && args.includes('--cached') && args.includes('--raw'))).toBe(true);
        expect(commands.filter(args => args.includes('status'))).toHaveLength(2);
        expect(seenPaths).toEqual([['tracked.txt', 'modified.txt', 'untracked.txt']]);
        expect(result.snapshot.changes.find(change => change.path === 'renamed.txt')?.oldPath).toBe('old-name.txt');
        expect(result.snapshot.revision).toMatch(/^[a-f0-9]{64}$/);
        const changedFingerprint = await streamGitStatusPage({ repoRoot: '/synthetic', headHash: 'a'.repeat(40), operation: 'none',
            spawnGit: spawnSpy, fingerprintWorktree: async (_root, paths) => paths.map(filePath => `other:${filePath}`),
            reloadContext: async () => ({ headHash: 'a'.repeat(40), operation: 'none' as const }), });
        expect(changedFingerprint.snapshot.revision).not.toBe(result.snapshot.revision);
    });
    it('does not compute worktree fingerprints for summaryOnly reads', async () => {
        const seen: string[][] = [];
        const result = await streamGitStatusPage({ repoRoot: '/synthetic', headHash: null, operation: 'none', summaryOnly: true,
            spawnGit: fakeSpawn(args => ({ stdout: args.includes('status') ? '## main\0 M a.txt\0?? b.txt\0' : '' })),
            fingerprintWorktree: async (_root, paths) => { seen.push([...paths]);
                return paths.map(() => 'h');
            }, });
        expect(seen).toEqual([]);
        expect(result.snapshot.revision).toBe('');
        expect(result.page.totalChanges).toBe(2);
    });
});
