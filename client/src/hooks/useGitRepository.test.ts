import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGitRepository } from './useGitRepository';
import type { GitStatusSnapshot } from './useGitRepository';
const mocks = vi.hoisted(() => ({ gitStatus: vi.fn(), gitStatusPage: undefined as ReturnType<typeof vi.fn> | undefined,
    gitStage: vi.fn(), gitCommit: vi.fn(), }));
vi.mock('@/services/electron-bridge', () => ({ electronBridge: mocks }));
function deferred<T>() { let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
function snapshot(revision: string, overrides: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot { return {
        repoRoot: '/repo', branch: 'main', headHash: 'abc', revision,
        changes: [], ahead: 0, behind: 0, operation: 'none', ...overrides, };
}
function changed(path: string) {
    return { path, index: ' ', workingTree: 'M', staged: false, unstaged: true, untracked: false, conflicted: false };
}
function paged(snapshotValue: GitStatusSnapshot, hasMore = false) {
    const totalChanges = snapshotValue.totalChanges ?? snapshotValue.changes.length;
    return { snapshot: snapshotValue, page: { offset: 0, limit: 200, totalChanges, hasMore }, };
}
function staleError() { return Object.assign(new Error('仓库已变化'), { code: 'STALE_REVISION' });
}
afterEach(() => { cleanup();
    vi.useRealTimers();
});
beforeEach(() => { vi.clearAllMocks();
    mocks.gitStatus.mockReset();
    mocks.gitStatusPage = undefined;
    mocks.gitStage.mockReset();
    mocks.gitCommit.mockReset();
});
describe('useGitRepository request sequencing', () => { it('旧请求的错误不会覆盖较新的成功状态', async () => {
        const stale = deferred<GitStatusSnapshot>();
        mocks.gitStatus.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(snapshot('new'));
        const { result } = renderHook(() => useGitRepository('/repo', false));
        let refreshed!: Promise<void>;
        await act(async () => { refreshed = result.current.refresh(); });
        expect(mocks.gitStatus).toHaveBeenCalledTimes(1);
        await act(async () => { stale.reject(new Error('过期请求错误'));
            await stale.promise.catch(() => undefined);
            await refreshed;
        });
        await waitFor(() => expect(result.current.status?.revision).toBe('new'));
        expect(result.current.error).toBeNull();
        expect(result.current.status?.revision).toBe('new');
    });
    it('后台静默刷新在请求未完成时合并排队，不并发堆积', async () => { const first = deferred<GitStatusSnapshot>();
        mocks.gitStatus.mockReturnValueOnce(first.promise).mockResolvedValueOnce(snapshot('after'));
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await act(async () => { void result.current.refresh(true);
            void result.current.refresh(true);
        });
        expect(mocks.gitStatus).toHaveBeenCalledTimes(1);
        await act(async () => { first.resolve(snapshot('first'));
            await first.promise;
        });
        await waitFor(() => expect(mocks.gitStatus).toHaveBeenCalledTimes(2));
        expect(result.current.status?.revision).toBe('after');
    });
    it('自动轮询使用 summaryOnly，结构不变时不补完整状态且复用 status 对象', async () => {
        mocks.gitStatus.mockResolvedValue(snapshot('rev-1'));
        const { result } = renderHook(() => useGitRepository('/repo'));
        await waitFor(() => expect(result.current.status?.revision).toBe('rev-1'));
        const initialStatus = result.current.status;
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await waitFor(() => expect(mocks.gitStatus).toHaveBeenCalledTimes(2));
        expect(mocks.gitStatus).toHaveBeenLastCalledWith({ root: '/repo', summaryOnly: true });
        await waitFor(() => expect(result.current.isRefreshing).toBe(false));
        expect(result.current.status).toBe(initialStatus);
        expect(mocks.gitStatus).toHaveBeenCalledTimes(2);
    });
    it('摘要结构变化才补完整 revision，同 revision 仍复用旧对象', async () => { mocks.gitStatus
            .mockResolvedValueOnce(snapshot('rev-1'))
            .mockResolvedValueOnce(snapshot('', { changes: [changed('a.ts')] }))
            .mockResolvedValueOnce(snapshot('rev-1', { changes: [changed('a.ts')] }));
        const { result } = renderHook(() => useGitRepository('/repo'));
        await waitFor(() => expect(result.current.status?.revision).toBe('rev-1'));
        const initialStatus = result.current.status;
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await waitFor(() => expect(mocks.gitStatus).toHaveBeenCalledTimes(3));
        expect(mocks.gitStatus.mock.calls[2][0]).toEqual({ root: '/repo' });
        await waitFor(() => expect(result.current.isRefreshing).toBe(false));
        expect(result.current.status).toBe(initialStatus);
    });
    it('写开始使旧读失效，写期间读只 pending，旧读不能覆盖写后快照', async () => { const oldRead = deferred<GitStatusSnapshot>();
        const write = deferred<GitStatusSnapshot>();
        const latestRead = deferred<GitStatusSnapshot>();
        mocks.gitStatus.mockResolvedValueOnce(snapshot('rev-1'))
            .mockReturnValueOnce(oldRead.promise)
            .mockReturnValueOnce(latestRead.promise);
        mocks.gitStage.mockReturnValue(write.promise);
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status?.revision).toBe('rev-1'));
        let refreshPromise!: Promise<void>;
        await act(async () => { refreshPromise = result.current.refresh(); });
        expect(mocks.gitStatus).toHaveBeenCalledTimes(2);
        let stagePromise!: Promise<GitStatusSnapshot | null>;
        await act(async () => { stagePromise = result.current.stage(['a.ts']); });
        expect(mocks.gitStage).toHaveBeenCalledWith({ root: '/repo', paths: ['a.ts'], expectedRevision: 'rev-1' });
        await act(async () => { void result.current.refresh(true); });
        expect(mocks.gitStatus).toHaveBeenCalledTimes(2);
        await act(async () => { write.resolve(snapshot('rev-write'));
            await stagePromise;
        });
        expect(result.current.status?.revision).toBe('rev-write');
        await act(async () => { oldRead.resolve(snapshot('rev-old'));
            await refreshPromise;
        });
        expect(result.current.status?.revision).toBe('rev-write');
        await waitFor(() => expect(mocks.gitStatus).toHaveBeenCalledTimes(3));
        await act(async () => { latestRead.resolve(snapshot('rev-latest'));
            await latestRead.promise;
        });
        await waitFor(() => expect(result.current.status?.revision).toBe('rev-latest'));
    });
    it('没有其他读时，写期间轮询不发起请求并在写后补一次完整快照', async () => { const write = deferred<GitStatusSnapshot>();
        mocks.gitStatus.mockResolvedValueOnce(snapshot('rev-1')).mockResolvedValueOnce(snapshot('rev-after'));
        mocks.gitStage.mockReturnValue(write.promise);
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status?.revision).toBe('rev-1'));
        let stagePromise!: Promise<GitStatusSnapshot | null>;
        await act(async () => { stagePromise = result.current.stage(['a.ts']); });
        await act(async () => { void result.current.refresh(true); });
        expect(mocks.gitStatus).toHaveBeenCalledTimes(1);
        await act(async () => { write.resolve(snapshot('rev-write'));
            await stagePromise;
        });
        await waitFor(() => expect(mocks.gitStatus).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(result.current.status?.revision).toBe('rev-after'));
        expect(mocks.gitStatus).toHaveBeenLastCalledWith({ root: '/repo' });
    });
});
describe('useGitRepository paged status', () => { it('首页使用分页 full，轮询用同结构 revision 摘要不覆盖强 revision 且复用对象', async () => {
        const initial = snapshot('strong-1', {
            structureRevision: 'structure-1', totalChanges: 1, hasMore: true, changes: [changed('a.ts')], });
        const summary = snapshot('', {
            structureRevision: 'structure-1', totalChanges: 1, hasMore: true, changes: [changed('a.ts')], });
        mocks.gitStatusPage = vi.fn()
            .mockResolvedValueOnce(paged(initial, true))
            .mockResolvedValueOnce(paged(summary, true));
        const { result } = renderHook(() => useGitRepository('/repo'));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        const initialStatus = result.current.status;
        expect(mocks.gitStatusPage).toHaveBeenNthCalledWith(1, {
            root: '/repo', offset: 0, limit: 200, summaryOnly: false, });
        expect(mocks.gitStatus).not.toHaveBeenCalled();
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await waitFor(() => expect(mocks.gitStatusPage).toHaveBeenCalledTimes(2));
        expect(mocks.gitStatusPage).toHaveBeenLastCalledWith({ root: '/repo', offset: 0, limit: 200, summaryOnly: true,
        });
        await waitFor(() => expect(result.current.isRefreshing).toBe(false));
        expect(result.current.status).toBe(initialStatus);
        expect(result.current.status?.revision).toBe('strong-1');
    });
    it('structureRevision 变化即使首页相同也重新读取 full 首页', async () => { mocks.gitStatusPage = vi.fn()
            .mockResolvedValueOnce(paged(snapshot('strong-1', { structureRevision: 's1', changes: [changed('a.ts')] })))
            .mockResolvedValueOnce(paged(snapshot('', { structureRevision: 's2', changes: [changed('a.ts')] })))
            .mockResolvedValueOnce(paged(snapshot('strong-2', { structureRevision: 's2', changes: [changed('b.ts')] })));
        const { result } = renderHook(() => useGitRepository('/repo'));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-2'));
        expect(mocks.gitStatusPage).toHaveBeenCalledTimes(3);
        expect(mocks.gitStatusPage.mock.calls[2][0]).toEqual({ root: '/repo', offset: 0, limit: 200, summaryOnly: false,
        });
        expect(result.current.status?.changes.map(change => change.path)).toEqual(['b.ts']);
    });
    it('loadMore 用摘要请求下一页，追加时保留强 revision 和分组总数', async () => { const initial = snapshot('strong-1', {
            structureRevision: 's1', totalChanges: 3, hasMore: true, changes: [changed('a.ts')],
            groupCounts: { conflicted: 0, staged: 0, unstaged: 3, untracked: 0 }, });
        const next = snapshot('', { structureRevision: 's1', totalChanges: 3, hasMore: false,
            changes: [changed('b.ts'), changed('c.ts')],
            groupCounts: { conflicted: 0, staged: 0, unstaged: 3, untracked: 0 }, });
        mocks.gitStatusPage = vi.fn().mockResolvedValueOnce(paged(initial, true)).mockResolvedValueOnce({
            ...paged(next), page: { offset: 1, limit: 200, totalChanges: 3, hasMore: false }, });
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        await act(async () => { await result.current.loadMore(); });
        expect(mocks.gitStatusPage).toHaveBeenLastCalledWith({ root: '/repo', offset: 1, limit: 200, summaryOnly: true,
        });
        expect(result.current.status?.revision).toBe('strong-1');
        expect(result.current.status?.structureRevision).toBe('s1');
        expect(result.current.status?.changes.map(change => change.path)).toEqual(['a.ts', 'b.ts', 'c.ts']);
        expect(result.current.status?.totalChanges).toBe(3);
        expect(result.current.status?.hasMore).toBe(false);
        expect(result.current.status?.groupCounts?.unstaged).toBe(3);
    });
    it('loadMore 期间防重，错误可重试', async () => {
        const initial = snapshot('strong-1', { structureRevision: 's1', totalChanges: 2, hasMore: true, changes: [changed('a.ts')] });
        const pending = deferred<any>();
        mocks.gitStatusPage = vi.fn().mockResolvedValueOnce(paged(initial, true)).mockReturnValueOnce(pending.promise);
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        let first!: Promise<void>;
        await act(async () => { first = result.current.loadMore();
            void result.current.loadMore();
        });
        expect(mocks.gitStatusPage).toHaveBeenCalledTimes(2);
        await act(async () => { pending.reject(new Error('page failed'));
            await first;
        });
        expect(result.current.loadMoreError).toBe('page failed');
        mocks.gitStatusPage.mockResolvedValueOnce({
            snapshot: snapshot('', { structureRevision: 's1', totalChanges: 2, changes: [changed('b.ts')] }),
            page: { offset: 1, limit: 200, totalChanges: 2, hasMore: false }, });
        await act(async () => { await result.current.loadMore(); });
        expect(result.current.loadMoreError).toBeNull();
        expect(result.current.status?.changes).toHaveLength(2);
    });
    it('下一页结构变化时丢弃响应并重新读取首页', async () => { const nextPage = deferred<any>();
        mocks.gitStatusPage = vi.fn()
            .mockResolvedValueOnce(paged(snapshot('strong-1', { structureRevision: 's1', totalChanges: 2, hasMore: true, changes: [changed('a.ts')] }), true))
            .mockReturnValueOnce(nextPage.promise)
            .mockResolvedValueOnce(paged(snapshot('strong-2', { structureRevision: 's2', changes: [changed('new.ts')] })));
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        let loading!: Promise<void>;
        await act(async () => { loading = result.current.loadMore(); });
        await act(async () => { nextPage.resolve({
                snapshot: snapshot('', { structureRevision: 's2', changes: [changed('stale.ts')] }),
                page: { offset: 1, limit: 200, totalChanges: 2, hasMore: false }, });
            await loading;
        });
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-2'));
        expect(result.current.status?.changes.map(change => change.path)).toEqual(['new.ts']);
        expect(mocks.gitStatusPage).toHaveBeenCalledTimes(3);
    });
    it('写操作使旧下一页失效，并仍发送原强 revision', async () => { const nextPage = deferred<any>();
        const write = deferred<GitStatusSnapshot>();
        mocks.gitStatusPage = vi.fn()
            .mockResolvedValueOnce(paged(snapshot('strong-1', { structureRevision: 's1', totalChanges: 2, hasMore: true, changes: [changed('a.ts')] }), true))
            .mockReturnValueOnce(nextPage.promise);
        mocks.gitStage.mockReturnValue(write.promise);
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        let loading!: Promise<void>;
        let staging!: Promise<GitStatusSnapshot | null>;
        await act(async () => { loading = result.current.loadMore();
            staging = result.current.stage(['a.ts']);
        });
        expect(mocks.gitStage).toHaveBeenCalledWith({ root: '/repo', paths: ['a.ts'], expectedRevision: 'strong-1' });
        await act(async () => { nextPage.resolve({
                snapshot: snapshot('', { structureRevision: 's1', changes: [changed('stale.ts')] }),
                page: { offset: 1, limit: 200, totalChanges: 2, hasMore: false }, });
            write.resolve(snapshot('strong-2', { structureRevision: 's2', changes: [] }));
            await Promise.all([loading, staging]);
        });
        expect(result.current.status?.revision).toBe('strong-2');
        expect(result.current.status?.changes).toEqual([]);
    });
    it('summary 空 revision 不能发起写操作', async () => {
        mocks.gitStatus.mockResolvedValue(snapshot('', { changes: [changed('a.ts')] }));
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status).not.toBeNull());
        let staged!: Promise<GitStatusSnapshot | null>;
        await act(async () => { staged = result.current.stage(['a.ts']); });
        await expect(staged).resolves.toBeNull();
        expect(mocks.gitStage).not.toHaveBeenCalled();
    });
});
describe('useGitRepository polling and stale write hardening', () => {
    it('每 5 秒摘要轮询，30 秒强制 full 以发现 structureRevision 不变的外部内容编辑', async () => { vi.useFakeTimers();
        const initial = snapshot('strong-1', { structureRevision: 's1', changes: [changed('a.ts')] });
        const summary = snapshot('', { structureRevision: 's1', changes: [changed('a.ts')] });
        const externallyEdited = snapshot('strong-2', { structureRevision: 's1', changes: [changed('a.ts')] });
        mocks.gitStatusPage = vi.fn()
            .mockResolvedValueOnce(paged(initial))
            .mockImplementation((params: { summaryOnly: boolean;
        }) => Promise.resolve(paged(params.summaryOnly ? summary : externallyEdited)));
        const { result } = renderHook(() => useGitRepository('/repo'));
        await act(async () => { await Promise.resolve(); });
        expect(result.current.status?.revision).toBe('strong-1');
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        expect(mocks.gitStatusPage).toHaveBeenCalledTimes(2);
        expect(mocks.gitStatusPage.mock.calls[1][0].summaryOnly).toBe(true);
        expect(result.current.status?.revision).toBe('strong-1');
        await act(async () => { await vi.advanceTimersByTimeAsync(25000); });
        expect(mocks.gitStatusPage).toHaveBeenCalledTimes(7);
        expect(mocks.gitStatusPage.mock.calls.slice(1, 6).every(([params]) => params.summaryOnly)).toBe(true);
        expect(mocks.gitStatusPage.mock.calls[6][0]).toEqual({ root: '/repo', offset: 0, limit: 200, summaryOnly: false,
        });
        expect(result.current.status?.revision).toBe('strong-2');
    });
    it('stage stale 时读取 full 首页、应用元数据并用新强 revision 仅重试一次', async () => {
        const initial = snapshot('strong-1', { structureRevision: 's1', changes: [changed('a.ts')] });
        const refreshed = snapshot('strong-2', {
            structureRevision: 's2', totalChanges: 2, hasMore: true, changes: [changed('a.ts')],
            groupCounts: { conflicted: 0, staged: 0, unstaged: 2, untracked: 0 }, });
        const written = snapshot('strong-3', {
            structureRevision: 's3', totalChanges: 2, hasMore: true, changes: [{ ...changed('a.ts'), staged: true }],
            groupCounts: { conflicted: 0, staged: 1, unstaged: 1, untracked: 0 }, });
        mocks.gitStatusPage = vi.fn().mockResolvedValueOnce(paged(initial)).mockResolvedValueOnce(paged(refreshed, true));
        mocks.gitStage.mockRejectedValueOnce(staleError()).mockResolvedValueOnce(written);
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        let staged!: Promise<GitStatusSnapshot | null>;
        await act(async () => { staged = result.current.stage(['a.ts']); });
        await expect(staged).resolves.toBe(written);
        expect(mocks.gitStage).toHaveBeenCalledTimes(2);
        expect(mocks.gitStage.mock.calls.map(([params]) => params.expectedRevision)).toEqual(['strong-1', 'strong-2']);
        expect(mocks.gitStatusPage).toHaveBeenCalledTimes(2);
        expect(mocks.gitStatusPage).toHaveBeenLastCalledWith({ root: '/repo', offset: 0, limit: 200, summaryOnly: false });
        expect(result.current.status).toMatchObject({
            revision: 'strong-3', structureRevision: 's3', totalChanges: 2, hasMore: true,
            groupCounts: { staged: 1, unstaged: 1 }, });
        expect(result.current.error).toBeNull();
    });
    it('commit 遇 stale 不读取 full 也不自动重试', async () => {
        mocks.gitStatusPage = vi.fn().mockResolvedValueOnce(paged(snapshot('strong-1', { structureRevision: 's1' })));
        mocks.gitCommit.mockRejectedValue(staleError());
        const { result } = renderHook(() => useGitRepository('/repo', false));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        let committed!: Promise<unknown>;
        await act(async () => { committed = result.current.commit('feat: no retry'); });
        await expect(committed).resolves.toBeNull();
        expect(mocks.gitCommit).toHaveBeenCalledTimes(1);
        expect(mocks.gitCommit).toHaveBeenCalledWith({ root: '/repo', message: 'feat: no retry', expectedRevision: 'strong-1' });
        expect(mocks.gitStatusPage).toHaveBeenCalledTimes(1);
        expect(result.current.error).toBe('仓库已变化');
    });
    it('stale 重试失败的错误不会被后续 silent 刷新清空或覆盖', async () => { mocks.gitStatusPage = vi.fn()
            .mockResolvedValueOnce(paged(snapshot('strong-1', { structureRevision: 's1', changes: [changed('a.ts')] })))
            .mockResolvedValueOnce(paged(snapshot('strong-2', { structureRevision: 's2', changes: [changed('a.ts')] })));
        mocks.gitStage.mockRejectedValueOnce(staleError()).mockRejectedValueOnce(new Error('第二次写入失败'));
        const { result } = renderHook(() => useGitRepository('/repo'));
        await waitFor(() => expect(result.current.status?.revision).toBe('strong-1'));
        let staged!: Promise<GitStatusSnapshot | null>;
        await act(async () => { staged = result.current.stage(['a.ts']); });
        await expect(staged).resolves.toBeNull();
        expect(mocks.gitStage).toHaveBeenCalledTimes(2);
        expect(result.current.error).toBe('第二次写入失败');
        mocks.gitStatusPage.mockResolvedValueOnce(paged(snapshot('', { structureRevision: 's2', changes: [changed('a.ts')] })));
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await waitFor(() => expect(mocks.gitStatusPage).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(result.current.isRefreshing).toBe(false));
        expect(mocks.gitStatusPage).toHaveBeenLastCalledWith({ root: '/repo', offset: 0, limit: 200, summaryOnly: true });
        expect(result.current.error).toBe('第二次写入失败');
    });
});
