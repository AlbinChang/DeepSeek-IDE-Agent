import { useCallback, useEffect, useRef, useState } from 'react';
import { electronBridge } from '@/services/electron-bridge';
import type { GitChange, GitCommitMessageResult, GitDiffResult, GitDiffScope, GitStatusPageResult, GitStatusSnapshot, } from '@/types/git';
export type { GitChange, GitDiffResult, GitDiffScope, GitStatusSnapshot } from '@/types/git';
export type ConflictResolution = 'ours' | 'theirs' | 'worktree';
export interface GitCommitResult {
    commit: string;
    status: GitStatusSnapshot;
}
export type GeneratedCommitMessage = GitCommitMessageResult;
interface GitRepositoryBridge {
    gitStatus(params: { root: string;
        summaryOnly?: boolean;
    }): Promise<GitStatusSnapshot>;
    gitStatusPage?(params: { root: string;
        offset: number;
        limit: number;
        summaryOnly: boolean;
    }): Promise<GitStatusPageResult>;
    gitDiff(params: { root: string;
        path?: string;
        scope: GitDiffScope;
        commitHash?: string;
        revision?: string;
    }): Promise<GitDiffResult>;
    gitStage(params: { root: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<GitStatusSnapshot>;
    gitUnstage(params: { root: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<GitStatusSnapshot>;
    gitDiscard(params: { root: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<GitStatusSnapshot>;
    gitCommit(params: { root: string;
        message: string;
        expectedRevision: string;
    }): Promise<GitCommitResult>;
    gitGenerateCommitMessage(params: { root: string;
        userId: string;
        provider: string;
        model: string;
        expectedRevision: string;
    }): Promise<GeneratedCommitMessage>;
    gitBranches(params: { root: string;
    }): Promise<{ all: string[];
        current: string;
    }>;
    gitMerge(params: { root: string;
        branch: string;
        expectedRevision: string;
    }): Promise<GitStatusSnapshot>;
    gitAbortMerge(params: { root: string;
    }): Promise<GitStatusSnapshot>;
    gitResolveConflict(params: { root: string;
        path: string;
        resolution: ConflictResolution;
        expectedRevision: string;
    }): Promise<GitStatusSnapshot>;
}
export const gitRepositoryBridge = electronBridge as unknown as GitRepositoryBridge;
export const GIT_STATUS_PAGE_LIMIT = 200;
export const GIT_STATUS_POLL_INTERVAL = 5000;
export const GIT_STATUS_FULL_REFRESH_INTERVAL = 30000;
function errorMessage(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
}
function isStaleRevision(error: unknown): boolean { return typeof error === 'object' && error !== null
        && (error as { code?: unknown;
        }).code === 'STALE_REVISION';
}
async function readStatusSnapshot(root: string, summaryOnly: boolean): Promise<GitStatusSnapshot> {
    if (gitRepositoryBridge.gitStatusPage) { const result = await gitRepositoryBridge.gitStatusPage({ root, offset: 0,
            limit: GIT_STATUS_PAGE_LIMIT, summaryOnly, });
        return { ...result.snapshot,
            totalChanges: result.page.totalChanges ?? result.snapshot.totalChanges ?? result.snapshot.changes.length,
            hasMore: result.page.hasMore ?? result.snapshot.hasMore ?? false, };
    }
    return gitRepositoryBridge.gitStatus({ root, ...(summaryOnly ? { summaryOnly: true } : {}), });
}
function comparableChange(change: GitChange) {
    return [change.path, change.oldPath || '', change.index, change.workingTree,
        change.staged, change.unstaged, change.conflicted] as const;
}
/**
 * summaryOnly intentionally does not hash file contents. Compare only the
 * structure it can observe, including collapsed untracked directories.
 */
function hasSameStructure(current: GitStatusSnapshot, summary: GitStatusSnapshot): boolean {
    if (current.branch !== summary.branch || current.ahead !== summary.ahead || current.behind !== summary.behind) {
        return false;
    }
    const currentTracked = current.changes.filter(change => !change.untracked).map(comparableChange);
    const summaryTracked = summary.changes.filter(change => !change.untracked).map(comparableChange);
    if (JSON.stringify(currentTracked) !== JSON.stringify(summaryTracked))
        return false;
    const currentUntracked = current.changes.filter(change => change.untracked).map(change => change.path);
    const summaryUntracked = summary.changes.filter(change => change.untracked).map(change => change.path);
    const coveredBySummary = (path: string) => summaryUntracked.some(summaryPath => path === summaryPath || (summaryPath.endsWith('/') && path.startsWith(summaryPath)));
    const presentInCurrent = (summaryPath: string) => currentUntracked.some(path => path === summaryPath || (summaryPath.endsWith('/') && path.startsWith(summaryPath)));
    return currentUntracked.every(coveredBySummary) && summaryUntracked.every(presentInCurrent);
}
interface PendingRead {
    root: string;
    generation: number;
    summaryOnly: boolean;
    silent: boolean;
    waiters: Array<() => void>;
}
export function useGitRepository(root: string | null, pollingEnabled = true) {
    const [status, setStatus] = useState<GitStatusSnapshot | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
    const [operation, setOperation] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const mountedRef = useRef(true);
    const rootRef = useRef(root);
    const statusRef = useRef<GitStatusSnapshot | null>(null);
    const generationRef = useRef(0);
    const operationRef = useRef(false);
    const activeReadRef = useRef<Promise<void> | null>(null);
    const pendingReadRef = useRef<PendingRead | null>(null);
    const activeLoadMoreRef = useRef<number | null>(null);
    const loadMoreSequenceRef = useRef(0);
    const lastFullRefreshAtRef = useRef(0);
    const preserveOperationErrorRef = useRef(false);
    const pumpReadsRef = useRef<() => void>(() => undefined);
    rootRef.current = root;
    const applySnapshot = useCallback((snapshot: GitStatusSnapshot) => { const previous = statusRef.current;
        const next = previous?.revision === snapshot.revision ? previous : snapshot;
        statusRef.current = next;
        if (next !== previous)
            setStatus(next);
    }, []);
    const enqueueRead = useCallback((requestedRoot: string | null, summaryOnly: boolean, silent: boolean): Promise<void> => {
        if (!requestedRoot)
            return Promise.resolve();
        const generation = generationRef.current;
        return new Promise<void>((resolve) => { const pending = pendingReadRef.current;
            if (pending && pending.root === requestedRoot && pending.generation === generation) {
                // A full read satisfies every queued summary read; keep only one pending request.
                pending.summaryOnly = pending.summaryOnly && summaryOnly;
                pending.silent = pending.silent && silent;
                pending.waiters.push(resolve);
            } else { pending?.waiters.forEach(waiter => waiter());
                pendingReadRef.current = { root: requestedRoot, generation, summaryOnly, silent, waiters: [resolve], };
            }
            pumpReadsRef.current();
        });
    }, []);
    const pumpReads = useCallback(() => { if (activeReadRef.current || operationRef.current || !mountedRef.current)
            return;
        const pending = pendingReadRef.current;
        if (!pending)
            return;
        pendingReadRef.current = null;
        if (pending.root !== rootRef.current || pending.generation !== generationRef.current) {
            pending.waiters.forEach(waiter => waiter());
            pumpReadsRef.current();
            return;
        }
        const { root: readRoot, generation, summaryOnly, silent, waiters } = pending;
        if (!summaryOnly)
            lastFullRefreshAtRef.current = Date.now();
        if (silent)
            setIsRefreshing(true); else { preserveOperationErrorRef.current = false;
            setIsLoading(true);
        }
        const request = (async () => { try { const snapshot = await readStatusSnapshot(readRoot, summaryOnly);
                if (!mountedRef.current || generation !== generationRef.current || readRoot !== rootRef.current)
                    return;
                if (!silent || !preserveOperationErrorRef.current)
                    setError(null);
                if (summaryOnly) { const current = statusRef.current;
                    const sameStructure = current
                        ? current.structureRevision && snapshot.structureRevision
                            ? current.structureRevision === snapshot.structureRevision
                            : hasSameStructure(current, snapshot)
                        : false;
                    if (!sameStructure)
                        void enqueueRead(readRoot, false, true);
                } else { setLoadMoreError(null);
                    applySnapshot(snapshot);
                }
            } catch (cause) {
                if (!mountedRef.current || generation !== generationRef.current || readRoot !== rootRef.current)
                    return;
                if (!silent || !preserveOperationErrorRef.current)
                    setError(errorMessage(cause, '无法获取 Git 状态'));
            } finally { waiters.forEach(waiter => waiter());
                if (mountedRef.current) { setIsLoading(false);
                    setIsRefreshing(false);
                }
                activeReadRef.current = null;
                pumpReadsRef.current();
            }
        })();
        activeReadRef.current = request;
    }, [applySnapshot, enqueueRead]);
    pumpReadsRef.current = pumpReads;
    useEffect(() => { mountedRef.current = true;
        return () => { mountedRef.current = false;
            generationRef.current += 1;
            pendingReadRef.current?.waiters.forEach(waiter => waiter());
            pendingReadRef.current = null;
        };
    }, []);
    const refresh = useCallback((silent = false) => enqueueRead(root, false, silent), [enqueueRead, root]);
    useEffect(() => { generationRef.current += 1;
        statusRef.current = null;
        pendingReadRef.current?.waiters.forEach(waiter => waiter());
        pendingReadRef.current = null;
        setStatus(null);
        setError(null);
        preserveOperationErrorRef.current = false;
        lastFullRefreshAtRef.current = Date.now();
        setIsLoading(false);
        setIsRefreshing(false);
        loadMoreSequenceRef.current += 1;
        activeLoadMoreRef.current = null;
        setIsLoadingMore(false);
        setLoadMoreError(null);
        void enqueueRead(root, false, false);
        if (!root || !pollingEnabled)
            return;
        const poll = () => {
            const forceFull = Date.now() - lastFullRefreshAtRef.current >= GIT_STATUS_FULL_REFRESH_INTERVAL;
            void enqueueRead(root, !forceFull, true);
        };
        const timer = window.setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden')
                return;
            poll();
        }, GIT_STATUS_POLL_INTERVAL);
        const onVisibilityChange = () => { if (document.visibilityState === 'visible')
                poll();
        };
        if (typeof document !== 'undefined') { document.addEventListener('visibilitychange', onVisibilityChange);
        }
        return () => { window.clearInterval(timer);
            if (typeof document !== 'undefined') { document.removeEventListener('visibilitychange', onVisibilityChange);
            }
        };
    }, [root, pollingEnabled, enqueueRead]);
    const loadMore = useCallback(async (): Promise<void> => { const actionRoot = rootRef.current;
        const current = statusRef.current;
        if (!actionRoot || !current?.revision || !current.hasMore || !gitRepositoryBridge.gitStatusPage
            || operationRef.current || activeLoadMoreRef.current !== null)
            return;
        const generation = generationRef.current;
        const revision = current.revision;
        const structureRevision = current.structureRevision;
        const offset = current.changes.length;
        const requestId = ++loadMoreSequenceRef.current;
        activeLoadMoreRef.current = requestId;
        setIsLoadingMore(true);
        setLoadMoreError(null);
        try { const result = await gitRepositoryBridge.gitStatusPage({ root: actionRoot, offset,
                limit: GIT_STATUS_PAGE_LIMIT, summaryOnly: true, });
            if (!mountedRef.current || generation !== generationRef.current || actionRoot !== rootRef.current
                || statusRef.current?.revision !== revision || statusRef.current.structureRevision !== structureRevision)
                return;
            if (structureRevision && result.snapshot.structureRevision !== structureRevision) {
                // 摘要 revision 永远不能替代强 revision；结构已变时整页丢弃并重新读首页。
                void enqueueRead(actionRoot, false, true);
                return;
            }
            const latest = statusRef.current;
            if (!latest)
                return;
            const next: GitStatusSnapshot = { ...latest, changes: [...latest.changes, ...result.snapshot.changes],
                totalChanges: result.page.totalChanges ?? result.snapshot.totalChanges ?? latest.totalChanges,
                hasMore: result.page.hasMore ?? result.snapshot.hasMore ?? false,
                groupCounts: result.snapshot.groupCounts || latest.groupCounts, };
            statusRef.current = next;
            setStatus(next);
        } catch (cause) {
            if (mountedRef.current && generation === generationRef.current && actionRoot === rootRef.current
                && statusRef.current?.revision === revision) { setLoadMoreError(errorMessage(cause, '无法加载更多 Git 变更'));
            }
        } finally { if (activeLoadMoreRef.current === requestId) { activeLoadMoreRef.current = null;
                if (mountedRef.current)
                    setIsLoadingMore(false);
            }
        }
    }, [enqueueRead]);
    const beginOperation = useCallback((label: string): number | null => { if (!rootRef.current || operationRef.current)
            return null;
        operationRef.current = true;
        // Any read/page append already in flight now belongs to the pre-write repository.
        const generation = ++generationRef.current;
        loadMoreSequenceRef.current += 1;
        activeLoadMoreRef.current = null;
        setIsLoadingMore(false);
        setLoadMoreError(null);
        setOperation(label);
        preserveOperationErrorRef.current = false;
        setError(null);
        return generation;
    }, []);
    const finishOperation = useCallback(() => { operationRef.current = false;
        if (mountedRef.current)
            setOperation(null);
        pumpReadsRef.current();
    }, []);
    const runSnapshotAction = useCallback(async (label: string, action: (root: string, expectedRevision: string) => Promise<GitStatusSnapshot>, options: {
        retryOnStale?: boolean;
    } = {}): Promise<GitStatusSnapshot | null> => { const actionRoot = rootRef.current;
        const current = statusRef.current;
        if (!actionRoot || !current?.revision)
            return null;
        const generation = beginOperation(label);
        if (generation === null)
            return null;
        try { const execute = async (): Promise<GitStatusSnapshot> => { try {
                    return await action(actionRoot, current.revision);
                } catch (cause) { if (!options.retryOnStale || !isStaleRevision(cause))
                        throw cause;
                    if (!mountedRef.current || generation !== generationRef.current || actionRoot !== rootRef.current)
                        throw cause;
                    const refreshed = await readStatusSnapshot(actionRoot, false);
                    if (!mountedRef.current || generation !== generationRef.current || actionRoot !== rootRef.current)
                        throw cause;
                    lastFullRefreshAtRef.current = Date.now();
                    applySnapshot(refreshed);
                    if (!refreshed.revision || refreshed.revision === current.revision)
                        throw cause;
                    return action(actionRoot, refreshed.revision);
                }
            };
            const snapshot = await execute();
            if (mountedRef.current && generation === generationRef.current && actionRoot === rootRef.current) {
                applySnapshot(snapshot);
            }
            return snapshot;
        } catch (cause) { if (mountedRef.current && generation === generationRef.current) {
                preserveOperationErrorRef.current = true;
                setError(errorMessage(cause, `${label}失败`));
            }
            return null;
        } finally { finishOperation();
        }
    }, [applySnapshot, beginOperation, finishOperation]);
    const stage = useCallback((paths: string[]) => runSnapshotAction('暂存文件', (root, expectedRevision) => gitRepositoryBridge.gitStage({ root, paths, expectedRevision }), { retryOnStale: true }), [runSnapshotAction]);
    const unstage = useCallback((paths: string[]) => runSnapshotAction('取消暂存', (root, expectedRevision) => gitRepositoryBridge.gitUnstage({ root, paths, expectedRevision }), { retryOnStale: true }), [runSnapshotAction]);
    const discard = useCallback((paths: string[]) => runSnapshotAction('撤销修改', (root, expectedRevision) => gitRepositoryBridge.gitDiscard({ root, paths, expectedRevision })), [runSnapshotAction]);
    const merge = useCallback((branch: string) => runSnapshotAction('合并分支', (root, expectedRevision) => gitRepositoryBridge.gitMerge({ root, branch, expectedRevision })), [runSnapshotAction]);
    const resolveConflict = useCallback((path: string, resolution: ConflictResolution) => runSnapshotAction('解决冲突', (root, expectedRevision) => gitRepositoryBridge.gitResolveConflict({ root, path, resolution, expectedRevision })), [runSnapshotAction]);
    const abortMerge = useCallback(async (): Promise<GitStatusSnapshot | null> => { const actionRoot = rootRef.current;
        if (!actionRoot || !statusRef.current?.revision)
            return null;
        const generation = beginOperation('中止合并');
        if (generation === null)
            return null;
        try { const snapshot = await gitRepositoryBridge.gitAbortMerge({ root: actionRoot });
            if (mountedRef.current && generation === generationRef.current && actionRoot === rootRef.current) {
                applySnapshot(snapshot);
            }
            return snapshot;
        } catch (cause) { if (mountedRef.current && generation === generationRef.current) {
                preserveOperationErrorRef.current = true;
                setError(errorMessage(cause, '中止合并失败'));
            }
            return null;
        } finally { finishOperation();
        }
    }, [applySnapshot, beginOperation, finishOperation]);
    const commit = useCallback(async (message: string): Promise<GitCommitResult | null> => {
        const actionRoot = rootRef.current;
        const current = statusRef.current;
        if (!actionRoot || !current?.revision)
            return null;
        const generation = beginOperation('提交更改');
        if (generation === null)
            return null;
        try { const result = await gitRepositoryBridge.gitCommit({ root: actionRoot, message,
                expectedRevision: current.revision, });
            if (mountedRef.current && generation === generationRef.current && actionRoot === rootRef.current) {
                applySnapshot(result.status);
            }
            return result;
        } catch (cause) { if (mountedRef.current && generation === generationRef.current) {
                preserveOperationErrorRef.current = true;
                setError(errorMessage(cause, '提交失败'));
            }
            return null;
        } finally { finishOperation();
        }
    }, [applySnapshot, beginOperation, finishOperation]);
    const generateCommitMessage = useCallback(async (userId: string, provider: string, model: string): Promise<GeneratedCommitMessage | null> => {
        const actionRoot = rootRef.current;
        const current = statusRef.current;
        if (!actionRoot || !current?.revision)
            return null;
        const generation = beginOperation('AI 生成提交信息');
        if (generation === null)
            return null;
        try { return await gitRepositoryBridge.gitGenerateCommitMessage({
                root: actionRoot, userId, provider, model, expectedRevision: current.revision, });
        } catch (cause) { if (mountedRef.current && generation === generationRef.current) {
                preserveOperationErrorRef.current = true;
                setError(errorMessage(cause, 'AI 生成提交信息失败'));
            }
            return null;
        } finally { finishOperation();
        }
    }, [beginOperation, finishOperation]);
    return { status, isLoading, isRefreshing, isLoadingMore, loadMoreError, operation, error, refresh, loadMore, stage,
        unstage, discard, commit, generateCommitMessage, merge, abortMerge, resolveConflict, };
}
