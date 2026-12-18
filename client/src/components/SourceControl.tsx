import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso } from 'react-virtuoso';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { useAgentContext } from '@/providers/AgentContext';
import { GATEWAY_EVENT, USER_ID } from '@/config';
import { electronBridge } from '@/services/electron-bridge';
import {
  gitRepositoryBridge,
  useGitRepository,
} from '@/hooks/useGitRepository';
import type {
  GitChange,
  GitDiffResult,
  GitDiffScope,
} from '@/hooks/useGitRepository';
import './SourceControl.css';


interface GitCommitRecord {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  message: string;
}

interface HistoryResult {
  all?: GitCommitRecord[];
}

interface HistoryBridge {
  gitLog(params: { root: string; maxCount: number }): Promise<HistoryResult>;
  gitFileHistory(params: { root: string; filePath: string }): Promise<HistoryResult>;
}

const historyBridge = electronBridge as unknown as HistoryBridge;
const HISTORY_LIMIT = 40;

type GroupKey = 'conflicted' | 'staged' | 'unstaged' | 'untracked';
type SelectedDiff = { path?: string; scope: GitDiffScope; commitHash?: string };
type ChangeListRow =
  | { type: 'group'; key: `group:${GroupKey}`; group: GroupKey }
  | { type: 'file'; key: `file:${GroupKey}:${string}`; group: GroupKey; change: GitChange }
  | { type: 'pagination'; key: 'pagination' }
  | { type: 'empty'; key: 'empty' };

const GROUP_ORDER: GroupKey[] = ['conflicted', 'staged', 'unstaged', 'untracked'];
const INITIAL_RENDERED_ROWS = 44;

const GROUP_LABELS: Record<GroupKey, string> = {
  conflicted: '合并冲突',
  staged: '已暂存',
  unstaged: '工作区修改',
  untracked: '未跟踪',
};

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function FileName({ change }: { change: GitChange }) {
  return (
    <>
      <span className="sc-file-name">{change.path.split(/[/\\]/).pop()}</span>
      <span className="sc-file-path">{change.oldPath ? `${change.oldPath} → ` : ''}{change.path}</span>
    </>
  );
}

export const SourceControl: React.FC = () => {
  const { workspaceRoot, provider, model } = useAgentContext();
  const repository = useGitRepository(workspaceRoot);
  const { status, operation, error } = repository;
  const [activeView, setActiveView] = useState<'changes' | 'history'>('changes');
  const [expanded, setExpanded] = useState<Record<GroupKey, boolean>>({
    conflicted: true,
    staged: true,
    unstaged: true,
    untracked: true,
  });
  const [selectedDiff, setSelectedDiff] = useState<SelectedDiff | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const diffSequenceRef = useRef(0);
  const lastDiffRequestRef = useRef<string | null>(null);
  const revisionRef = useRef(status?.revision);
  revisionRef.current = status?.revision;
  const workspaceRootRef = useRef(workspaceRoot);
  workspaceRootRef.current = workspaceRoot;

  const [message, setMessage] = useState('');
  const [aiNotice, setAiNotice] = useState<{ truncated: boolean; excludedFiles: string[] } | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [selectedBranch, setSelectedBranch] = useState('');
  const [branchError, setBranchError] = useState<string | null>(null);

  const [repoHistory, setRepoHistory] = useState<GitCommitRecord[]>([]);
  const [fileHistory, setFileHistory] = useState<GitCommitRecord[]>([]);
  const [selectedHistoryFile, setSelectedHistoryFile] = useState<string | null>(null);
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historySequenceRef = useRef(0);

  const groupedChanges = useMemo(() => {
    const changes = status?.changes || [];
    return {
      conflicted: changes.filter((change) => change.conflicted),
      staged: changes.filter((change) => change.staged && !change.conflicted),
      unstaged: changes.filter((change) => change.unstaged && !change.untracked && !change.conflicted),
      untracked: changes.filter((change) => change.untracked && !change.conflicted),
    };
  }, [status]);

  const groupTotals = useMemo(() => ({
    conflicted: status?.groupCounts?.conflicted ?? groupedChanges.conflicted.length,
    staged: status?.groupCounts?.staged ?? groupedChanges.staged.length,
    unstaged: status?.groupCounts?.unstaged ?? groupedChanges.unstaged.length,
    untracked: status?.groupCounts?.untracked ?? groupedChanges.untracked.length,
  }), [groupedChanges, status?.groupCounts]);

  const totalChanges = status?.totalChanges ?? status?.changes.length ?? 0;
  const hasStrongRevision = Boolean(status?.revision);
  const changeRows = useMemo<ChangeListRow[]>(() => {
    const rows: ChangeListRow[] = [];
    for (const group of GROUP_ORDER) {
      if (groupTotals[group] === 0) continue;
      rows.push({ type: 'group', key: `group:${group}`, group });
      if (!expanded[group]) continue;
      for (const change of groupedChanges[group]) {
        rows.push({ type: 'file', key: `file:${group}:${change.path}`, group, change });
      }
    }
    if (totalChanges === 0) rows.push({ type: 'empty', key: 'empty' });
    else if (status) rows.push({ type: 'pagination', key: 'pagination' });
    return rows;
  }, [expanded, groupTotals, groupedChanges, status, totalChanges]);

  const stagedCount = groupTotals.staged;
  const hasStagedChanges = stagedCount > 0;

  const invalidateCommitReview = useCallback(() => {
    diffSequenceRef.current += 1;
    lastDiffRequestRef.current = null;
    setReviewLoading(false);
  }, []);

  const loadCommitReview = useCallback(async (selection: SelectedDiff) => {
    const revision = status?.revision;
    if (!workspaceRoot || !revision || selection.path || !selection.commitHash) return;
    const requestKey = JSON.stringify([workspaceRoot, selection.commitHash, revision]);
    if (lastDiffRequestRef.current === requestKey) return;
    lastDiffRequestRef.current = requestKey;
    const requestId = ++diffSequenceRef.current;
    setReviewLoading(true);
    setHistoryError(null);
    try {
      const loadedDiff: GitDiffResult = await gitRepositoryBridge.gitDiff({
        root: workspaceRoot,
        scope: 'commit',
        commitHash: selection.commitHash,
        revision,
      });
      if (requestId !== diffSequenceRef.current || revisionRef.current !== revision || workspaceRootRef.current !== workspaceRoot) return;
      window.dispatchEvent(new CustomEvent('ui:git:commit-review', {
        detail: { diff: loadedDiff, selection, revision, requestId },
      }));
    } catch (cause) {
      if (requestId !== diffSequenceRef.current || workspaceRootRef.current !== workspaceRoot) return;
      lastDiffRequestRef.current = null;
      setHistoryError(getErrorMessage(cause, '无法加载提交差异'));
    } finally {
      if (requestId === diffSequenceRef.current) setReviewLoading(false);
    }
  }, [workspaceRoot, status?.revision]);

  useEffect(() => () => {
    diffSequenceRef.current += 1;
    historySequenceRef.current += 1;
  }, []);

  useEffect(() => {
    if (!workspaceRoot || !status?.revision) return;
    window.dispatchEvent(new CustomEvent('ui:git:revision', {
      detail: { root: workspaceRoot, revision: status.revision },
    }));
  }, [workspaceRoot, status?.revision]);

  const selectFile = useCallback((path: string, scope: GitDiffScope, commitHash?: string) => {
    invalidateCommitReview();
    if (!commitHash) setSelectedCommitHash(null);
    setSelectedDiff({ path, scope, ...(commitHash ? { commitHash } : {}) });
    window.dispatchEvent(new CustomEvent('ui:file:select', {
      detail: { path, mode: 'diff', diffScope: scope, commitHash },
    }));
  }, [invalidateCommitReview]);

  useEffect(() => {
    const navigateFile = (event: Event) => {
      const detail = (event as CustomEvent<{
        root?: string;
        path?: string;
        scope?: GitDiffScope;
        direction?: 'previous' | 'next';
      }>).detail;
      if (!detail || detail.root !== workspaceRoot || !detail.path) return;
      const group: GroupKey | null = detail.scope === 'staged' ? 'staged'
        : detail.scope === 'untracked' ? 'untracked'
          : detail.scope === 'conflict' ? 'conflicted'
            : detail.scope === 'worktree' ? 'unstaged' : null;
      if (!group) return;
      const changes = groupedChanges[group];
      if (changes.length === 0) return;
      const currentIndex = changes.findIndex(change => change.path === detail.path);
      const delta = detail.direction === 'previous' ? -1 : 1;
      const nextIndex = currentIndex < 0
        ? (delta > 0 ? 0 : changes.length - 1)
        : (currentIndex + delta + changes.length) % changes.length;
      selectFile(changes[nextIndex].path, detail.scope as GitDiffScope);
    };
    window.addEventListener('ui:git:navigate-file', navigateFile);
    return () => window.removeEventListener('ui:git:navigate-file', navigateFile);
  }, [groupedChanges, selectFile, workspaceRoot]);

  const fetchHistory = useCallback(async (filePath: string | null) => {
    if (!workspaceRoot) return;
    const sequence = ++historySequenceRef.current;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const result = filePath
        ? await historyBridge.gitFileHistory({ root: workspaceRoot, filePath })
        : await historyBridge.gitLog({ root: workspaceRoot, maxCount: HISTORY_LIMIT });
      if (sequence !== historySequenceRef.current) return;
      if (filePath) setFileHistory(Array.isArray(result.all) ? result.all : []);
      else setRepoHistory(Array.isArray(result.all) ? result.all : []);
    } catch (cause) {
      if (sequence !== historySequenceRef.current) return;
      setHistoryError(getErrorMessage(cause, '无法获取 Git 提交历史'));
      if (filePath) setFileHistory([]);
      else setRepoHistory([]);
    } finally {
      if (sequence === historySequenceRef.current) setHistoryLoading(false);
    }
  }, [workspaceRoot]);

  useEffect(() => {
    if (activeView === 'history') void fetchHistory(selectedHistoryFile);
  }, [activeView, selectedHistoryFile, fetchHistory]);

  useEffect(() => {
    if (!workspaceRoot) return;
    let active = true;
    setBranchError(null);
    void gitRepositoryBridge.gitBranches({ root: workspaceRoot }).then((result) => {
      if (!active) return;
      setBranches(result.all);
      setSelectedBranch((current) => result.all.includes(current) ? current : result.current);
    }).catch((cause: unknown) => {
      if (active) setBranchError(getErrorMessage(cause, '无法读取分支列表'));
    });
    return () => { active = false; };
  }, [workspaceRoot, status?.headHash]);

  useEffect(() => {
    let debounceTimer: number | null = null;
    let maxWaitTimer: number | null = null;
    const flushSilentRefresh = () => {
      if (debounceTimer !== null) { window.clearTimeout(debounceTimer); debounceTimer = null; }
      if (maxWaitTimer !== null) { window.clearTimeout(maxWaitTimer); maxWaitTimer = null; }
      void repository.refresh(true);
    };
    const scheduleSilentRefresh = () => {
      // Collapse bursts of file events into one trailing refresh, capped at 1s.
      if (maxWaitTimer === null) maxWaitTimer = window.setTimeout(flushSilentRefresh, 1000);
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(flushSilentRefresh, 250);
    };
    const onFsChange = (event: Event) => {
      const type = (event as CustomEvent<{ type?: string }>).detail?.type;
      if (type === 'fs:changed' || type === 'fs:change') scheduleSilentRefresh();
    };
    const onRefresh = () => scheduleSilentRefresh();
    window.addEventListener(GATEWAY_EVENT, onFsChange);
    window.addEventListener('ui:file-tree:refresh', onRefresh);
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (maxWaitTimer !== null) window.clearTimeout(maxWaitTimer);
      window.removeEventListener(GATEWAY_EVENT, onFsChange);
      window.removeEventListener('ui:file-tree:refresh', onRefresh);
    };
  }, [repository.refresh]);

  const openFileHistory = (path: string) => {
    invalidateCommitReview();
    setActiveView('history');
    setSelectedHistoryFile(path);
    setSelectedCommitHash(null);
    setSelectedDiff(null);
    setHistoryError(null);
  };

  const showRepositoryHistory = () => {
    invalidateCommitReview();
    setSelectedHistoryFile(null);
    setSelectedCommitHash(null);
    setSelectedDiff(null);
    setHistoryError(null);
  };

  const selectCommit = (hash: string) => {
    setSelectedCommitHash(hash);
    if (selectedHistoryFile) {
      selectFile(selectedHistoryFile, 'commit', hash);
      return;
    }
    const selection: SelectedDiff = { scope: 'commit', commitHash: hash };
    setSelectedDiff(selection);
    void loadCommitReview(selection);
  };

  const discard = async (change: GitChange) => {
    const explanation = change.untracked
      ? `“${change.path}”是未跟踪文件。撤销后会移动到仓库 .git/ai-agent-backups 备份目录，可从备份恢复。`
      : `“${change.path}”是已跟踪文件。撤销会将工作区恢复到暂存区版本，未暂存修改将被覆盖，暂存内容保持不变。`;
    if (!window.confirm(`${explanation}\n\n确定继续吗？`)) return;
    await repository.discard([change.path]);
  };

  const merge = async () => {
    if (!selectedBranch || selectedBranch === status?.branch) return;
    if (!window.confirm(`确定将分支“${selectedBranch}”合并到当前分支“${status?.branch}”吗？\n合并可能产生冲突，需要随后手动解决。`)) return;
    await repository.merge(selectedBranch);
  };

  const resolveConflict = async (change: GitChange, resolution: 'ours' | 'theirs' | 'worktree') => {
    const descriptions = {
      ours: '保留当前分支（ours）版本，丢弃对方分支在该文件中的版本。',
      theirs: '采用对方分支（theirs）版本，覆盖当前分支在该文件中的版本。',
      worktree: '将当前工作区内容标记为已解决；请确认文件中的冲突标记已清理。',
    };
    if (!window.confirm(`${descriptions[resolution]}\n\n确定处理“${change.path}”吗？`)) return;
    // Saving in the central diff changes the worktree fingerprint. Refresh first so
    // the optimistic lock never reuses the pre-save revision on the first click.
    await repository.refresh(true);
    await repository.resolveConflict(change.path, resolution);
  };

  const abortMerge = async () => {
    if (!window.confirm('确定中止本次合并吗？Git 会尝试恢复到合并前状态，未提交的独立修改可能阻止此操作。')) return;
    await repository.abortMerge();
  };

  const generateMessage = async () => {
    const result = await repository.generateCommitMessage(USER_ID, provider, model);
    if (!result) return;
    setMessage(result.message);
    setAiNotice({ truncated: result.truncated, excludedFiles: result.excludedFiles });
  };

  const commit = async () => {
    if (!hasStagedChanges || !message.trim()) return;
    const result = await repository.commit(message.trim());
    if (result) {
      setMessage('');
      setAiNotice(null);
      setSelectedDiff(null);
      setSelectedCommitHash(null);
      invalidateCommitReview();
    }
  };

  const renderFile = (change: GitChange, group: GroupKey) => {
    const scope: GitDiffScope = group === 'staged'
      ? 'staged'
      : group === 'untracked'
        ? 'untracked'
        : group === 'conflicted'
          ? 'conflict'
          : 'worktree';
    const selected = activeView === 'changes' && selectedDiff?.path === change.path && selectedDiff.scope === scope;
    const statusCode = group === 'staged' ? change.index : group === 'untracked' ? '?' : change.workingTree;
    return (
      <div className={`sc-file-row ${selected ? 'selected' : ''}`} key={`${group}:${change.path}`}>
        <span className={`sc-status-code sc-status-${group}`} aria-label={`状态 ${statusCode}`}>{statusCode}</span>
        <button
          type="button"
          className="sc-file-select"
          onClick={() => selectFile(change.path, scope)}
          aria-label={`查看 ${change.path} 的${GROUP_LABELS[group]}差异`}
        >
          <FileName change={change} />
        </button>
        {change.staged && change.unstaged && <span className="sc-dual-state" title="该文件同时包含已暂存和未暂存修改">双重修改</span>}
        <div className="sc-file-actions">
          {group === 'staged' && (
            <button type="button" disabled={Boolean(operation) || !hasStrongRevision} onClick={() => void repository.unstage([change.path])}>取消暂存</button>
          )}
          {(group === 'unstaged' || group === 'untracked') && (
            <button type="button" disabled={Boolean(operation) || !hasStrongRevision} onClick={() => void repository.stage([change.path])}>暂存</button>
          )}
          {(group === 'unstaged' || group === 'untracked') && (
            <button type="button" className="sc-danger" disabled={Boolean(operation) || !hasStrongRevision} onClick={() => void discard(change)}>撤销</button>
          )}
          {!change.untracked && (
            <button type="button" onClick={() => openFileHistory(change.path)}>历史</button>
          )}
        </div>
      </div>
    );
  };

  const renderGroupHeading = (group: GroupKey) => {
    return (
      <section className="sc-file-group" aria-label={`${GROUP_LABELS[group]}，${groupTotals[group]} 个文件`}>
        <button
          type="button"
          className={`sc-section-heading ${group === 'conflicted' ? 'sc-conflict-heading' : ''}`}
          onClick={() => setExpanded((current) => ({ ...current, [group]: !current[group] }))}
          aria-expanded={expanded[group]}
        >
          {expanded[group] ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {GROUP_LABELS[group]}
          <span className="sc-count">{groupTotals[group]}</span>
        </button>
      </section>
    );
  };

  const renderGroupItem = (group: GroupKey, change: GitChange) => {
    return (
      <div className="sc-file-item" data-group={group} data-path={change.path}>
        {renderFile(change, group)}
        {group === 'conflicted' && (
          <div className="sc-conflict-actions" aria-label={`解决 ${change.path} 的冲突`}>
            <button type="button" disabled={Boolean(operation) || !hasStrongRevision} onClick={() => void resolveConflict(change, 'ours')}>采用当前版本</button>
            <button type="button" disabled={Boolean(operation) || !hasStrongRevision} onClick={() => void resolveConflict(change, 'theirs')}>采用传入版本</button>
            <button type="button" disabled={Boolean(operation) || !hasStrongRevision} onClick={() => void resolveConflict(change, 'worktree')}>保留工作区并标记解决</button>
          </div>
        )}
      </div>
    );
  };

  if (!workspaceRoot) {
    return <div className="sc-workspace-locked">请先打开工作区以使用源代码管理</div>;
  }

  const historyRecords = selectedHistoryFile ? fileHistory : repoHistory;
  const mergeInProgress = Boolean(status?.operation?.toLowerCase().includes('merge')) || groupTotals.conflicted > 0;

  return (
    <div className="source-control">
      <div className="sc-toolbar">
        <div className="sc-view-tabs" role="tablist" aria-label="源代码管理视图">
          <button type="button" role="tab" aria-selected={activeView === 'changes'} className={`sc-view-button ${activeView === 'changes' ? 'active' : ''}`} onClick={() => { invalidateCommitReview(); setActiveView('changes'); }}>变更</button>
          <button type="button" role="tab" aria-selected={activeView === 'history'} className={`sc-view-button ${activeView === 'history' ? 'active' : ''}`} onClick={() => setActiveView('history')}>历史</button>
        </div>
        <button
          type="button"
          className="sc-refresh"
          title="刷新"
          aria-label="刷新源代码管理"
          disabled={repository.isLoading || repository.isRefreshing || Boolean(operation)}
          onClick={() => activeView === 'history' ? void fetchHistory(selectedHistoryFile) : void repository.refresh()}
        >
          <RefreshCw size={13} className={repository.isRefreshing ? 'sc-spin' : ''} />
        </button>
      </div>

      <details className="sc-merge-details">
        <summary>合并来源</summary>
        <div className="sc-branch-row">
          <label htmlFor="sc-merge-source">将所选分支合并到 {status?.branch || '当前 HEAD'}</label>
          <div className="sc-merge-controls">
            <select id="sc-merge-source" aria-label="选择要合并的分支" value={selectedBranch} onChange={(event) => setSelectedBranch(event.target.value)} disabled={Boolean(operation) || branches.length === 0}>
              {branches.length === 0 && <option value="">{status?.branch || '读取分支中…'}</option>}
              {branches.map((branch) => <option key={branch} value={branch}>{branch}{branch === status?.branch ? '（当前）' : ''}</option>)}
            </select>
            <button type="button" onClick={() => void merge()} disabled={Boolean(operation) || !hasStrongRevision || !selectedBranch || selectedBranch === status?.branch}>合并</button>
          </div>
        </div>
      </details>
      {mergeInProgress && (
        <div className="sc-merge-danger" role="group" aria-label="危险合并操作">
          <span>合并尚未完成</span>
          <button type="button" className="sc-danger" disabled={Boolean(operation) || !hasStrongRevision} onClick={() => void abortMerge()}>中止合并</button>
        </div>
      )}
      {status && (
        <div className="sc-sync-status" aria-label={`当前分支 ${status.branch || 'HEAD'}，领先 ${status.ahead}，落后 ${status.behind}`}>
          <span className="sc-sync-branch">{status.branch || 'HEAD'}</span>
          <span>{status.headHash?.slice(0, 8) || '尚无提交'}</span>
          <span>领先 {status.ahead} · 落后 {status.behind}</span>
          {status.operation && status.operation !== 'none' && <span>{status.operation}</span>}
        </div>
      )}
      {branchError && <div className="sc-error" role="alert">{branchError}</div>}

      {activeView === 'changes' && (
        <div className="sc-commit-box">
          <textarea className={message ? 'has-content' : ''} aria-label="提交信息" placeholder="提交信息（仅提交已暂存内容）" value={message} onChange={(event) => setMessage(event.target.value)} disabled={operation === '提交更改'} rows={1} />
          <div className="sc-commit-actions">
            <button type="button" onClick={() => void generateMessage()} disabled={!hasStagedChanges || !hasStrongRevision || Boolean(operation)} title={hasStagedChanges ? '根据实际已暂存差异生成提交信息' : '请先暂存文件'}><Sparkles size={12} /> AI 生成</button>
            <button type="button" className="sc-primary-button" onClick={() => void commit()} disabled={!hasStagedChanges || !hasStrongRevision || !message.trim() || Boolean(operation)}>提交已暂存更改{stagedCount ? ` (${stagedCount})` : ''}</button>
          </div>
          {aiNotice && (aiNotice.truncated || aiNotice.excludedFiles.length > 0) && (
            <div className="sc-ai-notice" role="status">
              {aiNotice.truncated && <div>已暂存差异过大，AI 使用了截断后的内容。</div>}
              {aiNotice.excludedFiles.length > 0 && <div>未纳入生成：{aiNotice.excludedFiles.join('、')}</div>}
            </div>
          )}
        </div>
      )}

      {operation && <div className="sc-operation" role="status"><Loader2 size={12} className="sc-spin" /> {operation}中…</div>}
      {error && <div className="sc-error" role="alert"><AlertCircle size={12} /> {error}<button type="button" onClick={() => void repository.refresh()}>重试</button></div>}

      {activeView === 'changes' ? (
        <div className="sc-changes-layout">
          <div className="sc-file-groups">
            {repository.isLoading && !status ? (
              <div className="sc-loading" role="status"><Loader2 size={17} className="sc-spin" /> 正在读取仓库状态…</div>
            ) : (
              <Virtuoso<ChangeListRow>
                className="sc-change-virtuoso custom-scrollbar"
                data-testid="sc-change-list"
                data={changeRows}
                initialItemCount={Math.min(changeRows.length, INITIAL_RENDERED_ROWS)}
                increaseViewportBy={120}
                computeItemKey={(_, row) => row.key}
                itemContent={(_, row) => {
                  if (row.type === 'group') return renderGroupHeading(row.group);
                  if (row.type === 'file') return renderGroupItem(row.group, row.change);
                  if (row.type === 'pagination') return (
                    <div className="sc-pagination">
                      <span>已加载 {status?.changes.length || 0} / {totalChanges}</span>
                      {status?.hasMore && (
                        <button
                          type="button"
                          disabled={repository.isLoadingMore || Boolean(operation) || repository.isRefreshing}
                          onClick={() => void repository.loadMore()}
                        >
                          {repository.isLoadingMore ? '正在加载…' : repository.loadMoreError ? '重试加载更多' : '加载更多'}
                        </button>
                      )}
                      {repository.loadMoreError && <div className="sc-pagination-error" role="alert">{repository.loadMoreError}</div>}
                    </div>
                  );
                  return <div className="sc-empty">工作区干净，没有待提交的修改</div>;
                }}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="sc-history-layout">
          {selectedHistoryFile && (
            <div className="sc-history-actions">
              <button type="button" onClick={showRepositoryHistory}>返回仓库历史</button>
              <span className="sc-file-path" title={selectedHistoryFile}>{selectedHistoryFile}</span>
            </div>
          )}
          {historyError && <div className="sc-error" role="alert">{historyError}</div>}
          {reviewLoading && <div className="sc-review-loading" role="status">正在加载提交差异…</div>}
          <div className="sc-history-list custom-scrollbar" aria-busy={historyLoading || reviewLoading}>
            {historyLoading ? <div className="sc-loading" role="status">正在加载提交历史…</div> : historyRecords.map((commitRecord) => (
              <button
                type="button"
                key={commitRecord.hash}
                className={`sc-history-commit ${selectedCommitHash === commitRecord.hash ? 'selected' : ''}`}
                onClick={() => selectCommit(commitRecord.hash)}
              >
                <div className="sc-history-message">{commitRecord.message}</div>
                <div className="sc-history-meta">
                  <span className="sc-history-hash">{commitRecord.shortHash || commitRecord.hash.slice(0, 8)}</span>
                  <span className="sc-history-author">{commitRecord.author}</span>
                  <span className="sc-history-date">{commitRecord.date}</span>
                </div>
              </button>
            ))}
            {!historyLoading && historyRecords.length === 0 && <div className="sc-empty">暂无提交历史</div>}
          </div>
        </div>
      )}
    </div>
  );
};
