import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('electronBridge Git contracts', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.restoreAllMocks();
    });

    async function loadBridge(handler: ReturnType<typeof vi.fn>) {
        Object.defineProperty(window, 'electronAPI', {
            configurable: true,
            value: {
                gitStatus: handler,
                gitStatusPage: handler,
                gitDiff: handler,
                gitStage: handler,
                gitCommit: handler,
            },
        });
        return import('./electron-bridge');
    }

    it('unwraps typed Git results and forwards the selected diff scope and commit', async () => {
        const diff = {
            scope: 'commit', path: 'src/a.ts', original: { content: 'old', truncated: false },
            modified: { content: 'new', truncated: false }, binary: false, revision: 'r1',
        };
        const handler = vi.fn().mockResolvedValue({ success: true, data: diff });
        const { electronBridge } = await loadBridge(handler);

        await expect(electronBridge.gitDiff({ root: '/repo', path: 'src/a.ts', scope: 'commit', commitHash: 'abc123', revision: 'r1' }))
            .resolves.toEqual(diff);
        expect(handler).toHaveBeenCalledWith({ root: '/repo', path: 'src/a.ts', scope: 'commit', commitHash: 'abc123', revision: 'r1' });
    });

    it('forwards bounded status pages and preserves summaryOnly semantics', async () => {
        const result = {
            snapshot: {
                repoRoot: '/repo', branch: 'main', headHash: 'abc', revision: '', changes: [],
                ahead: 0, behind: 0, operation: 'none', structureRevision: 's1', totalChanges: 1000,
                hasMore: true, groupCounts: { conflicted: 0, staged: 1000, unstaged: 0, untracked: 0 },
            },
            page: { offset: 200, limit: 200, totalChanges: 1000, hasMore: true },
        };
        const handler = vi.fn().mockResolvedValue({ success: true, data: result });
        const { electronBridge } = await loadBridge(handler);
        await expect(electronBridge.gitStatusPage({ root: '/repo', offset: 200, limit: 200, summaryOnly: true }))
            .resolves.toEqual(result);
        expect(handler).toHaveBeenCalledWith({ root: '/repo', offset: 200, limit: 200, summaryOnly: true });
    });

    it('falls back to legacy gitStatus when preload has no paged API', async () => {
        const snapshot = {
            repoRoot: '/repo', branch: 'main', headHash: 'abc', revision: 'r1',
            changes: [{ path: 'a.ts', index: 'M', workingTree: ' ', staged: true, unstaged: false, untracked: false, conflicted: false }],
            ahead: 0, behind: 0, operation: 'none',
        };
        const handler = vi.fn().mockResolvedValue({ success: true, data: snapshot });
        Object.defineProperty(window, 'electronAPI', {
            configurable: true,
            value: { gitStatus: handler },
        });
        const { electronBridge } = await import('./electron-bridge');
        await expect(electronBridge.gitStatusPage({ root: '/repo', offset: 0, limit: 200, summaryOnly: false }))
            .resolves.toMatchObject({
                snapshot: { revision: 'r1', totalChanges: 1, hasMore: false, groupCounts: { staged: 1 } },
                page: { totalChanges: 1, hasMore: false },
            });
        expect(handler).toHaveBeenCalledWith({ root: '/repo' });
    });

    it('surfaces stable backend errors instead of treating them as empty content', async () => {
        const handler = vi.fn().mockResolvedValue({ success: false, error: '仓库已变化，请刷新', code: 'STALE_REVISION' });
        const { electronBridge } = await loadBridge(handler);

        await expect(electronBridge.gitStage({ root: '/repo', paths: ['a.ts'], expectedRevision: 'old' }))
            .rejects.toMatchObject({ message: '仓库已变化，请刷新', code: 'STALE_REVISION' });
    });

    it('never silently converts a failed commit into success', async () => {
        const handler = vi.fn().mockResolvedValue({ success: false, error: '提交钩子失败', code: 'GIT_OPERATION_FAILED' });
        const { electronBridge } = await loadBridge(handler);

        await expect(electronBridge.gitCommit({ root: '/repo', message: 'feat: test', expectedRevision: 'r1' }))
            .rejects.toThrow('提交钩子失败');
    });
});
