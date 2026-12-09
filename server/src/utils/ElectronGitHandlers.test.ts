import { execFile } from 'node:child_process';
import type { IpcMain } from 'electron';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('../../../electron/src/main/index.js', () => ({ PROJECT_ROOT: process.cwd() }));
const diffWorker = vi.hoisted(() => ({ load: vi.fn(), request: vi.fn() }));
vi.mock('../../../electron/src/main/git/git-diff-runtime.js', () => ({
    getGitDiffWorkerClient: () => diffWorker,
}));

import { registerGitIpc } from '../../../electron/src/main/ipc/git-handlers.js';

const execFileAsync = promisify(execFile);
type IpcHandler = (event: unknown, params: any) => Promise<any>;

describe('Electron git status page IPC', () => {
    const roots: string[] = [];
    afterEach(async () => {
        vi.clearAllMocks();
        await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
    });

    it('exposes git:statusPage with typed page data and service errors', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'electron-git-page-'));
        roots.push(root);
        await execFileAsync('git', ['init', '-b', 'main', root]);
        await fs.writeFile(path.join(root, 'a.txt'), 'a\n');
        await fs.writeFile(path.join(root, 'b.txt'), 'b\n');
        const handlers = new Map<string, IpcHandler>();
        registerGitIpc({ handle: (channel: string, handler: IpcHandler) => handlers.set(channel, handler) } as unknown as IpcMain);
        const invoke = handlers.get('git:statusPage');
        expect(invoke).toBeDefined();

        const result = await invoke!({}, { root, offset: 1, limit: 1, summaryOnly: true });
        expect(result.success).toBe(true);
        expect(result.data.page).toEqual({ offset: 1, limit: 1, totalChanges: 2, hasMore: false });
        expect(result.data.snapshot.changes).toHaveLength(1);
        expect(result.data.snapshot.revision).toBe('');
        expect(result.data.snapshot.structureRevision).toMatch(/^[a-f0-9]{64}$/);

        const nonRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'electron-git-page-error-'));
        roots.push(nonRepo);
        expect(await invoke!({}, { root: nonRepo })).toMatchObject({ success: false, code: 128 });
    });

    it('routes diff loading and merge computation through the dedicated worker with workspace/session keys', async () => {
        diffWorker.load.mockResolvedValue({ scope: 'worktree', path: 'a.txt', analysis: { hunks: [] } });
        diffWorker.request.mockResolvedValue({ content: 'merged', analysis: { hunks: [] } });
        const handlers = new Map<string, IpcHandler>();
        registerGitIpc({ handle: (channel: string, handler: IpcHandler) => handlers.set(channel, handler) } as unknown as IpcMain);

        const loaded = await handlers.get('git:diff')!({}, {
            root: 'D:/repo-a', path: 'a.txt', scope: 'worktree', revision: 'r1', sessionId: 'session-a',
        });
        expect(loaded).toMatchObject({ success: true, data: { analysis: { hunks: [] } } });
        expect(diffWorker.load).toHaveBeenCalledWith(path.resolve('D:/repo-a'), {
            type: 'load', path: 'a.txt', scope: 'worktree', revision: 'r1',
        }, 'session-a');

        const operation = { type: 'analyze', path: 'a.txt', original: 'old', modified: 'new' };
        const computed = await handlers.get('git:diffCompute')!({}, {
            workspaceRoot: 'D:/repo-b', sessionId: 'session-b', operation,
        });
        expect(computed).toMatchObject({ success: true, data: { content: 'merged' } });
        expect(diffWorker.request).toHaveBeenCalledWith(path.resolve('D:/repo-b'), operation, 'session-b');
    });
});
