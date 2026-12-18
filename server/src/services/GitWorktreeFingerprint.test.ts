import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorktreeFingerprint } from './GitWorktreeFingerprint.js';
const roots: string[] = [];
async function tempRoot(): Promise<string> { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-worktree-fp-'));
    roots.push(root);
    return root;
}
function sha256(text: string): string { return createHash('sha256').update(text).digest('hex');
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
describe('GitWorktreeFingerprint', () => {
    it('reuses cached tokens by stat key and re-hashes only changed files through one batch', async () => {
        const root = await tempRoot();
        await fs.writeFile(path.join(root, 'a.txt'), 'alpha\n');
        await fs.writeFile(path.join(root, 'b.txt'), 'beta\n');
        const calls: string[][] = [];
        const provider = new GitWorktreeFingerprint(root, async (repoRoot, paths) => { calls.push([...paths]);
            return Promise.all(paths.map(async filePath => sha256(await fs.readFile(path.join(repoRoot, filePath), 'utf8'))));
        });
        const first = await provider.fingerprint(['a.txt', 'missing.txt', 'b.txt']);
        expect(first[0]).toMatch(/^blob:[0-7]+:/);
        expect(first[0]).toContain(sha256('alpha\n'));
        expect(first[1]).toBe('missing');
        expect(first[2]).toContain(sha256('beta\n'));
        expect(calls).toEqual([['a.txt', 'b.txt']]);
        const second = await provider.fingerprint(['a.txt', 'missing.txt', 'b.txt']);
        expect(second).toEqual(first);
        expect(calls).toHaveLength(1);
        await fs.writeFile(path.join(root, 'a.txt'), 'changed\n');
        const third = await provider.fingerprint(['a.txt', 'missing.txt', 'b.txt']);
        expect(calls).toEqual([['a.txt', 'b.txt'], ['a.txt']]);
        expect(third[0]).not.toBe(first[0]);
        expect(third[2]).toBe(first[2]);
    });
    it('falls back to node content hashing when the git batch fails', async () => {
        const root = await tempRoot();
        await fs.writeFile(path.join(root, 'a.txt'), 'alpha\n');
        await fs.writeFile(path.join(root, 'b.txt'), 'beta\n');
        const provider = new GitWorktreeFingerprint(root, async () => { throw new Error('simulated git failure');
        });
        const tokens = await provider.fingerprint(['a.txt', 'b.txt']);
        expect(tokens).toEqual([sha256('alpha\n'), sha256('beta\n')]);
    });
    it('tracks gitlink directories by their checked-out commit', async () => {
        const root = await tempRoot();
        const nested = path.join(root, 'sub');
        await fs.mkdir(nested);
        execFileSync('git', ['init', '-q', '-b', 'main', nested]);
        execFileSync('git', ['-C', nested, 'config', 'user.name', 'Test']);
        execFileSync('git', ['-C', nested, 'config', 'user.email', 'test@example.invalid']);
        await fs.writeFile(path.join(nested, 'f.txt'), 'one\n');
        execFileSync('git', ['-C', nested, 'add', '--', 'f.txt']);
        execFileSync('git', ['-C', nested, 'commit', '-qm', 'one']);
        const provider = new GitWorktreeFingerprint(root, async () => { throw new Error('unexpected git batch');
        });
        const first = await provider.fingerprint(['sub']);
        expect(first[0]).toMatch(/^gitlink:[0-9a-f]{40}$/);
        await fs.writeFile(path.join(nested, 'f.txt'), 'two\n');
        execFileSync('git', ['-C', nested, 'commit', '-qam', 'two']);
        const second = await provider.fingerprint(['sub']);
        expect(second[0]).not.toBe(first[0]);
    });
    it('classifies directories, symlinks and newline paths without sending them to git stdin', async () => {
        const root = await tempRoot();
        await fs.mkdir(path.join(root, 'dir'));
        const newlineName = 'line\nbreak.txt';
        let newlineCreated = true;
        try { await fs.writeFile(path.join(root, newlineName), 'x\n');
        } catch { newlineCreated = false;
        }
        if (process.platform !== 'win32')
            await fs.symlink('dir', path.join(root, 'link'));
        const calls: string[][] = [];
        const provider = new GitWorktreeFingerprint(root, async (_root, paths) => { calls.push([...paths]);
            return paths.map(() => 'oid');
        });
        const names = ['dir', ...(newlineCreated ? [newlineName] : []), ...(process.platform !== 'win32' ? ['link'] : [])];
        const tokens = await provider.fingerprint([...names, 'gone.txt']);
        expect(tokens[0]).toBe('directory');
        if (newlineCreated)
            expect(tokens[1]).toBe(sha256('x\n'));
        if (process.platform !== 'win32')
            expect(tokens[tokens.length - 2]).toBe('symlink:dir');
        expect(tokens[tokens.length - 1]).toBe('missing');
        expect(calls).toHaveLength(0);
    });
});
