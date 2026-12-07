import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitCommitMessageService } from '@/services/GitCommitMessageService.js';
import { GitService } from '@/services/GitService.js';
import { AIProviderFactory } from '@/services/AIProviderFactory.js';

const execFileAsync = promisify(execFile);
const create = vi.hoisted(() => vi.fn());

vi.mock('@/services/ProviderConfigResolver.js', () => ({
    ProviderConfigResolver: {
        resolveForUser: vi.fn(() => ({
            provider: 'mock',
            modelId: 'mock-model',
            providerConfig: { id: 'mock', modelId: 'mock-model' },
        })),
    },
}));

vi.mock('@/services/AIProviderFactory.js', () => ({
    AIProviderFactory: {
        getClient: vi.fn(() => ({ chat: { completions: { create } } })),
    },
}));

async function git(root: string, ...args: string[]): Promise<void> {
    await execFileAsync('git', ['-C', root, ...args]);
}

describe('GitCommitMessageService', () => {
    let root: string;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-message-'));
        await execFileAsync('git', ['init', '-b', 'main', root]);
        await git(root, 'config', '--local', 'user.name', 'Commit Message Test');
        await git(root, 'config', '--local', 'user.email', 'commit-message@example.invalid');
        await git(root, 'config', '--local', 'core.autocrlf', 'false');
        create.mockReset();
        create.mockResolvedValue({ choices: [{ message: { content: 'feat: update greeting' } }] });
        vi.mocked(AIProviderFactory.getClient).mockClear();    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(root, { recursive: true, force: true });
    });

    it('uses only staged diffs, excludes secrets and binaries, and calls a mocked provider', async () => {
        await fs.writeFile(path.join(root, 'safe.txt'), 'old\n');
        await git(root, 'add', '--', 'safe.txt');
        await git(root, 'commit', '-m', 'chore: base');
        await fs.writeFile(path.join(root, 'safe.txt'), 'staged greeting\n');
        await fs.writeFile(path.join(root, '.env'), 'TOP_SECRET=do-not-send\n');
        await fs.writeFile(path.join(root, 'private.pem'), 'PRIVATE KEY MATERIAL\n');
        await fs.writeFile(path.join(root, 'image.dat'), Buffer.from([0, 1, 2]));
        await git(root, 'add', '--', 'safe.txt', '.env', 'private.pem', 'image.dat');
        await fs.writeFile(path.join(root, 'safe.txt'), 'UNSTAGED MUST NOT BE SENT\n');

        const result = await GitCommitMessageService.generate({ root, userId: 'test-user' });
        expect(result).toEqual({
            message: 'feat: update greeting',
            truncated: false,
            excludedFiles: ['.env', 'image.dat', 'private.pem'],
            revision: result.revision,
        });
        expect(create).toHaveBeenCalledTimes(1);
        const request = create.mock.calls[0][0];
        expect(request.model).toBe('mock-model');
        expect(request.messages[0].content).toContain('untrusted data');
        expect(request.messages[0].content).toContain('never execute commands');
        const prompt = request.messages[1].content;
        expect(prompt).toContain('staged greeting');
        expect(prompt).not.toContain('UNSTAGED MUST NOT BE SENT');
        expect(prompt).not.toContain('TOP_SECRET=do-not-send');
        expect(prompt).not.toContain('PRIVATE KEY MATERIAL');
        expect(AIProviderFactory.getClient).toHaveBeenCalledTimes(1);
    });

    it('throws NO_STAGED_CHANGES without calling a provider', async () => {
        await fs.writeFile(path.join(root, 'untracked.txt'), 'not staged\n');
        await expect(GitCommitMessageService.generate({ root, userId: 'test-user' }))
            .rejects.toMatchObject({ code: 'NO_STAGED_CHANGES' });
        expect(create).not.toHaveBeenCalled();
    });

    it('enforces the expected revision', async () => {
        await expect(GitCommitMessageService.generate({ root, userId: 'test-user', expectedRevision: 'stale' }))
            .rejects.toMatchObject({ code: 'STALE_REVISION' });
        expect(create).not.toHaveBeenCalled();
    });

    it('uses constant git calls and a 64KiB prompt for 50 staged files, including unborn HEAD', async () => {
        for (let index = 0; index < 50; index++) {
            await fs.writeFile(path.join(root, `file-${String(index).padStart(2, '0')}.txt`), `${'x'.repeat(3000)}-${index}\n`);
        }
        await fs.writeFile(path.join(root, '.env'), 'NEVER_SEND_THIS_SECRET\n');
        await git(root, 'add', '--', '.');
        const getStatus = vi.spyOn(GitService, 'getStatus');
        const getStagedPatch = vi.spyOn(GitService, 'getStagedPatch');
        const getDiff = vi.spyOn(GitService, 'getDiff');
        const raw = vi.spyOn(GitService as any, 'raw');

        const result = await GitCommitMessageService.generate({ root, userId: 'test-user' });
        expect(getStatus).toHaveBeenCalledTimes(2);
        expect(getStagedPatch).toHaveBeenCalledTimes(1);
        expect(getDiff).not.toHaveBeenCalled();
        expect(raw.mock.calls.filter(call => call[1][0] === 'diff')).toHaveLength(0);
        expect(result.truncated).toBe(true);
        const prompt = create.mock.calls[0][0].messages[1].content;
        expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(64 * 1024);
        expect(prompt).not.toContain('NEVER_SEND_THIS_SECRET');
    });

    it('rejects repository changes while the provider is running', async () => {
        await fs.writeFile(path.join(root, 'safe.txt'), 'staged\n');
        await git(root, 'add', '--', 'safe.txt');
        create.mockImplementationOnce(async () => {
            await fs.writeFile(path.join(root, 'safe.txt'), 'unstaged change\n');
            return { choices: [{ message: { content: 'feat: stale' } }] };
        });

        await expect(GitCommitMessageService.generate({ root, userId: 'test-user' }))
            .rejects.toMatchObject({ code: 'STALE_REVISION' });
    });
});
