import React from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitStatusSnapshot } from '@/hooks/useGitRepository';
import type { GitDiffResult } from '@/types/git';
import { SourceControl } from './SourceControl';

const mocks = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitStatusPage: undefined as ReturnType<typeof vi.fn> | undefined,
  gitDiff: vi.fn(),
  gitStage: vi.fn(),
  gitUnstage: vi.fn(),
  gitDiscard: vi.fn(),
  gitCommit: vi.fn(),
  gitGenerateCommitMessage: vi.fn(),
  gitBranches: vi.fn(),
  gitMerge: vi.fn(),
  gitAbortMerge: vi.fn(),
  gitResolveConflict: vi.fn(),
  gitLog: vi.fn(),
  gitFileHistory: vi.fn(),
}));

vi.mock('@/services/electron-bridge', () => ({ electronBridge: mocks }));
vi.mock('react-virtuoso', () => ({
  Virtuoso: ({ data, itemContent, computeItemKey, initialItemCount, ...props }: any) => (
    <div data-testid={props['data-testid']} data-row-count={data.length}>
      {data.slice(0, initialItemCount).map((row: any, index: number) => (
        <React.Fragment key={computeItemKey(index, row)}>{itemContent(index, row)}</React.Fragment>
      ))}
    </div>
  ),
}));
vi.mock('@/providers/AgentContext', () => ({
  useAgentContext: () => ({ workspaceRoot: '/repo', provider: 'deepseek', model: 'deepseek-reasoner' }),
}));

const baseChanges = [
  { path: 'both.ts', oldPath: undefined, index: 'M', workingTree: 'M', staged: true, unstaged: true, untracked: false, conflicted: false },
  { path: 'new.ts', oldPath: undefined, index: '?', workingTree: '?', staged: false, unstaged: true, untracked: true, conflicted: false },
  { path: 'conflict.ts', oldPath: undefined, index: 'U', workingTree: 'U', staged: false, unstaged: true, untracked: false, conflicted: true },
];

function snapshot(overrides: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot {
  return {
    repoRoot: '/repo',
    branch: 'main',
    headHash: 'abcdef1234567890',
    revision: 'rev-1',
    changes: baseChanges,
    ahead: 1,
    behind: 2,
    operation: 'none',
    ...overrides,
  };
}

function diff(path: string, scope: GitDiffResult['scope']): GitDiffResult {
  return {
    original: { content: `old ${path}`, truncated: false },
    modified: { content: `new ${path}`, truncated: false },
    binary: false,
    scope,
    path,
    revision: 'rev-1',
    patch: '-old\n+new',
  };
}

function eventsOfType(dispatch: ReturnType<typeof vi.spyOn>, type: string): CustomEvent[] {
  return dispatch.mock.calls
    .map(([event]: [Event]) => event)
    .filter((event: Event): event is CustomEvent => event.type === type);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.gitStatusPage = undefined;
  mocks.gitStatus.mockResolvedValue(snapshot());
  mocks.gitDiff.mockImplementation(({ path, scope }) => Promise.resolve(diff(path || '整个提交', scope)));
  mocks.gitStage.mockResolvedValue(snapshot({ revision: 'rev-stage' }));
  mocks.gitUnstage.mockResolvedValue(snapshot({ revision: 'rev-unstage' }));
  mocks.gitDiscard.mockResolvedValue(snapshot({ revision: 'rev-discard' }));
  mocks.gitCommit.mockImplementation(() => Promise.resolve({
    commit: 'fedcba', status: snapshot({ revision: 'rev-commit', changes: [] }),
  }));
  mocks.gitGenerateCommitMessage.mockResolvedValue({
    message: 'feat: AI 提交信息', truncated: true, excludedFiles: ['large.bin'], revision: 'rev-1',
  });
  mocks.gitBranches.mockResolvedValue({ all: ['main', 'feature/review'], current: 'main' });
  mocks.gitMerge.mockResolvedValue(snapshot({ revision: 'rev-merge', operation: 'merge' }));
  mocks.gitAbortMerge.mockResolvedValue(snapshot({ revision: 'rev-abort', operation: 'none', changes: [] }));
  mocks.gitResolveConflict.mockResolvedValue(snapshot({ revision: 'rev-resolve' }));
  mocks.gitLog.mockResolvedValue({ success: true, all: [] });
  mocks.gitFileHistory.mockResolvedValue({ success: true, all: [] });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

describe('SourceControl', () => {
  it('按非空四类分区，文件选择只发送中央 Diff 事件并保留 selection 高亮', async () => {
    const user = userEvent.setup();
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    const { container } = render(<SourceControl />);

    const staged = await screen.findByRole('region', { name: '已暂存，1 个文件' });
    expect(screen.getByRole('region', { name: '工作区修改，1 个文件' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '未跟踪，1 个文件' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '合并冲突，1 个文件' })).toBeInTheDocument();
    expect(screen.getAllByText('双重修改')).toHaveLength(2);
    expect(container.querySelectorAll('.sc-view-tabs svg, .sc-merge-details svg')).toHaveLength(0);
    expect(container.querySelector('.git-diff-viewer, .git-monaco-diff')).not.toBeInTheDocument();

    await user.click(within(staged).getByRole('button', { name: /已暂存/ }));
    expect(screen.queryByRole('button', { name: '查看 both.ts 的已暂存差异' })).not.toBeInTheDocument();
    await user.click(within(staged).getByRole('button', { name: /已暂存/ }));

    const stagedButton = screen.getByRole('button', { name: '查看 both.ts 的已暂存差异' });
    await user.click(stagedButton);
    expect(stagedButton.closest('.sc-file-row')).toHaveClass('selected');
    await user.click(screen.getByRole('button', { name: '查看 both.ts 的工作区修改差异' }));
    await user.click(screen.getByRole('button', { name: '查看 new.ts 的未跟踪差异' }));

    expect(mocks.gitDiff).not.toHaveBeenCalled();
    expect(eventsOfType(dispatch, 'ui:file:select').map(event => event.detail)).toEqual([
      { path: 'both.ts', mode: 'diff', diffScope: 'staged' },
      { path: 'both.ts', mode: 'diff', diffScope: 'worktree' },
      { path: 'new.ts', mode: 'diff', diffScope: 'untracked' },
    ]);
  });

  it('响应编辑器跨文件导航，只在相同 root/scope 的变更组内循环', async () => {
    const user = userEvent.setup();
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    mocks.gitStatus.mockResolvedValue(snapshot({ changes: [
      { path: 'first.ts', index: ' ', workingTree: 'M', staged: false, unstaged: true, untracked: false, conflicted: false },
      { path: 'second.ts', index: ' ', workingTree: 'M', staged: false, unstaged: true, untracked: false, conflicted: false },
    ] }));
    render(<SourceControl />);
    await user.click(await screen.findByRole('button', { name: '查看 first.ts 的工作区修改差异' }));
    act(() => {
      window.dispatchEvent(new CustomEvent('ui:git:navigate-file', {
        detail: { root: '/repo', path: 'first.ts', scope: 'worktree', direction: 'next' },
      }));
    });
    expect(eventsOfType(dispatch, 'ui:file:select').at(-1)?.detail).toEqual({
      path: 'second.ts', mode: 'diff', diffScope: 'worktree', commitHash: undefined,
    });
    act(() => {
      window.dispatchEvent(new CustomEvent('ui:git:navigate-file', {
        detail: { root: '/other', path: 'second.ts', scope: 'worktree', direction: 'next' },
      }));
    });
    expect(eventsOfType(dispatch, 'ui:file:select').at(-1)?.detail.path).toBe('second.ts');
  });

  it('没有文件的分组不渲染，全部为空时只显示干净状态', async () => {
    mocks.gitStatus.mockResolvedValue(snapshot({
      changes: [{ path: 'only.ts', index: 'M', workingTree: ' ', staged: true, unstaged: false, untracked: false, conflicted: false }],
    }));
    const { unmount } = render(<SourceControl />);
    expect(await screen.findByRole('region', { name: '已暂存，1 个文件' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /0 个文件/ })).not.toBeInTheDocument();
    unmount();

    mocks.gitStatus.mockResolvedValue(snapshot({ changes: [] }));
    render(<SourceControl />);
    expect(await screen.findByText('工作区干净，没有待提交的修改')).toBeInTheDocument();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'AI 生成' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '提交已暂存更改' })).toBeDisabled();
  });

  it('逐文件暂存、取消暂存，并在撤销前解释影响且尊重取消', async () => {
    const user = userEvent.setup();
    render(<SourceControl />);
    await screen.findByRole('region', { name: '已暂存，1 个文件' });

    const unstagedItem = screen.getByRole('button', { name: '查看 both.ts 的工作区修改差异' }).closest('.sc-file-item') as HTMLElement;
    await user.click(within(unstagedItem).getByRole('button', { name: '暂存' }));
    expect(mocks.gitStage).toHaveBeenCalledWith({ root: '/repo', paths: ['both.ts'], expectedRevision: 'rev-1' });
    await user.click(screen.getByRole('button', { name: '取消暂存' }));
    expect(mocks.gitUnstage).toHaveBeenCalledWith({ root: '/repo', paths: ['both.ts'], expectedRevision: 'rev-stage' });

    const discardButtons = screen.getAllByRole('button', { name: '撤销' });
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await user.click(discardButtons[0]);
    expect(mocks.gitDiscard).not.toHaveBeenCalled();
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('已跟踪文件'));
    await user.click(discardButtons[0]);
    expect(mocks.gitDiscard).toHaveBeenCalledWith({ root: '/repo', paths: ['both.ts'], expectedRevision: 'rev-unstage' });

    await user.click(screen.getAllByRole('button', { name: '撤销' })[1]);
    expect(window.confirm).toHaveBeenLastCalledWith(expect.stringContaining('备份目录'));
  });

  it('AI 基于暂存差异生成且可编辑，展示提醒并提交编辑后的信息', async () => {
    const user = userEvent.setup();
    render(<SourceControl />);
    await screen.findByRole('region', { name: '已暂存，1 个文件' });

    await user.click(screen.getByRole('button', { name: 'AI 生成' }));
    expect(mocks.gitGenerateCommitMessage).toHaveBeenCalledWith({
      root: '/repo', userId: expect.any(String), provider: 'deepseek', model: 'deepseek-reasoner', expectedRevision: 'rev-1',
    });
    const input = screen.getByRole('textbox', { name: '提交信息' });
    expect(input).toHaveValue('feat: AI 提交信息');
    expect(input).toHaveClass('has-content');
    expect(screen.getByText(/AI 使用了截断后的内容/)).toBeInTheDocument();
    expect(screen.getByText(/large.bin/)).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, 'fix: 人工确认后的提交');
    await user.click(screen.getByRole('button', { name: /提交已暂存更改/ }));
    expect(mocks.gitCommit).toHaveBeenCalledWith({ root: '/repo', message: 'fix: 人工确认后的提交', expectedRevision: 'rev-1' });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(input).not.toHaveClass('has-content');
  });

  it('合并来源默认折叠，merge 需确认，危险中止与冲突 resolution 均保持可用', async () => {
    const user = userEvent.setup();
    const { container } = render(<SourceControl />);
    await screen.findByRole('region', { name: '合并冲突，1 个文件' });
    await screen.findByRole('option', { name: 'feature/review' });

    const mergeDetails = container.querySelector('.sc-merge-details');
    expect(mergeDetails).not.toHaveAttribute('open');
    await user.click(screen.getByText('合并来源'));
    expect(mergeDetails).toHaveAttribute('open');
    await user.selectOptions(screen.getByRole('combobox', { name: '选择要合并的分支' }), 'feature/review');
    await user.click(screen.getByRole('button', { name: '合并' }));
    expect(mocks.gitMerge).toHaveBeenCalledWith({ root: '/repo', branch: 'feature/review', expectedRevision: 'rev-1' });
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('feature/review'));

    mocks.gitStatus.mockResolvedValueOnce(snapshot({ revision: 'rev-merge', operation: 'merge' }));
    await user.click(screen.getByRole('button', { name: '采用当前版本' }));
    await waitFor(() => expect(mocks.gitResolveConflict).toHaveBeenCalledWith({ root: '/repo', path: 'conflict.ts', resolution: 'ours', expectedRevision: 'rev-merge' }));
    mocks.gitStatus.mockResolvedValueOnce(snapshot({ revision: 'rev-resolve', operation: 'merge' }));
    await user.click(screen.getByRole('button', { name: '采用传入版本' }));
    await waitFor(() => expect(mocks.gitResolveConflict).toHaveBeenLastCalledWith({ root: '/repo', path: 'conflict.ts', resolution: 'theirs', expectedRevision: 'rev-resolve' }));
    mocks.gitStatus.mockResolvedValueOnce(snapshot({ revision: 'rev-resolve', operation: 'merge' }));
    await user.click(screen.getByRole('button', { name: '保留工作区并标记解决' }));
    await waitFor(() => expect(mocks.gitResolveConflict).toHaveBeenLastCalledWith({ root: '/repo', path: 'conflict.ts', resolution: 'worktree', expectedRevision: 'rev-resolve' }));

    expect(screen.getByRole('group', { name: '危险合并操作' })).toHaveClass('sc-merge-danger');
    await user.click(screen.getByRole('button', { name: '中止合并' }));
    expect(mocks.gitAbortMerge).toHaveBeenCalledWith({ root: '/repo' });
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('中止本次合并'));
  });

  it('仓库历史发送已加载的整提交 patch、selection、revision 和请求序号', async () => {
    const user = userEvent.setup();
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    mocks.gitLog.mockResolvedValue({
      success: true,
      all: [{ hash: '1234567890abcdef', shortHash: '12345678', author: 'Reviewer', date: '2026-12-05', message: 'feat: review' }],
    });
    render(<SourceControl />);
    await user.click(screen.getByRole('tab', { name: '历史' }));
    expect(screen.queryByRole('button', { name: '返回仓库历史' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /feat: review/ }));
    await waitFor(() => expect(eventsOfType(dispatch, 'ui:git:commit-review')).toHaveLength(1));
    expect(mocks.gitDiff).toHaveBeenCalledWith({
      root: '/repo', scope: 'commit', commitHash: '1234567890abcdef', revision: 'rev-1',
    });
    const event = eventsOfType(dispatch, 'ui:git:commit-review')[0];
    expect(event.detail).toMatchObject({
      diff: diff('整个提交', 'commit'),
      selection: { scope: 'commit', commitHash: '1234567890abcdef' },
      revision: 'rev-1',
      requestId: expect.any(Number),
    });
  });

  it('文件历史仅在此视图显示返回按钮，并发送带 commitHash 的中央文件事件', async () => {
    const user = userEvent.setup();
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    mocks.gitFileHistory.mockResolvedValue({
      success: true,
      all: [{ hash: '1234567890abcdef', shortHash: '12345678', author: 'Reviewer', date: '2026-12-05', message: 'fix: file history' }],
    });
    render(<SourceControl />);
    await screen.findByRole('region', { name: '已暂存，1 个文件' });
    const stagedFile = screen.getByRole('button', { name: '查看 both.ts 的已暂存差异' }).closest('.sc-file-item') as HTMLElement;
    await user.click(within(stagedFile).getByRole('button', { name: '历史' }));
    expect(await screen.findByRole('button', { name: '返回仓库历史' })).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /fix: file history/ }));
    expect(mocks.gitDiff).not.toHaveBeenCalled();
    const events = eventsOfType(dispatch, 'ui:file:select');
    expect(events.at(-1)?.detail).toEqual({
      path: 'both.ts', mode: 'diff', diffScope: 'commit', commitHash: '1234567890abcdef',
    });
    await user.click(screen.getByRole('button', { name: '返回仓库历史' }));
    expect(screen.queryByRole('button', { name: '返回仓库历史' })).not.toBeInTheDocument();
  });

  it('相同提交不重复请求，旧提交响应不能发送乱序中央事件', async () => {
    const user = userEvent.setup();
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    let resolveFirst!: (value: GitDiffResult) => void;
    let resolveSecond!: (value: GitDiffResult) => void;
    mocks.gitDiff.mockImplementationOnce(() => new Promise<GitDiffResult>(resolve => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<GitDiffResult>(resolve => { resolveSecond = resolve; }));
    mocks.gitLog.mockResolvedValue({ success: true, all: [
      { hash: 'first', shortHash: 'first', author: 'A', date: '2026-12-05', message: 'first commit' },
      { hash: 'second', shortHash: 'second', author: 'B', date: '2026-12-06', message: 'second commit' },
    ] });
    render(<SourceControl />);
    await user.click(screen.getByRole('tab', { name: '历史' }));
    const first = await screen.findByRole('button', { name: /first commit/ });
    await user.click(first);
    await user.click(first);
    expect(mocks.gitDiff).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: /second commit/ }));
    resolveSecond(diff('第二个提交', 'commit'));
    await waitFor(() => expect(eventsOfType(dispatch, 'ui:git:commit-review')).toHaveLength(1));
    expect(eventsOfType(dispatch, 'ui:git:commit-review')[0].detail.selection.commitHash).toBe('second');
    resolveFirst(diff('第一个提交', 'commit'));
    await Promise.resolve();
    expect(eventsOfType(dispatch, 'ui:git:commit-review')).toHaveLength(1);
  });

  it('分组使用后端总数，加载更多防重且失败后可重试', async () => {
    const user = userEvent.setup();
    const firstChange = { path: 'first.ts', index: ' ', workingTree: 'M', staged: false, unstaged: true, untracked: false, conflicted: false };
    let rejectNext!: (reason: Error) => void;
    mocks.gitStatusPage = vi.fn()
      .mockResolvedValueOnce({
        snapshot: snapshot({
          structureRevision: 's1', totalChanges: 3, hasMore: true, changes: [firstChange],
          groupCounts: { conflicted: 0, staged: 7, unstaged: 3, untracked: 0 },
        }),
        page: { offset: 0, limit: 200, totalChanges: 3, hasMore: true },
      })
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectNext = reject; }));
    render(<SourceControl />);
    expect(await screen.findByRole('region', { name: '已暂存，7 个文件' })).toBeInTheDocument();
    expect(screen.getByText('已加载 1 / 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'AI 生成' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '提交已暂存更改 (7)' })).toBeInTheDocument();

    const loadMore = screen.getByRole('button', { name: '加载更多' });
    await user.click(loadMore);
    await user.click(loadMore);
    expect(mocks.gitStatusPage).toHaveBeenCalledTimes(2);
    rejectNext(new Error('下一页读取失败'));
    expect(await screen.findByRole('alert')).toHaveTextContent('下一页读取失败');

    mocks.gitStatusPage.mockResolvedValueOnce({
      snapshot: snapshot({
        revision: '', structureRevision: 's1', totalChanges: 3, hasMore: true,
        changes: [{ ...firstChange, path: 'second.ts' }],
        groupCounts: { conflicted: 0, staged: 7, unstaged: 3, untracked: 0 },
      }),
      page: { offset: 1, limit: 200, totalChanges: 3, hasMore: true },
    });
    await user.click(screen.getByRole('button', { name: '重试加载更多' }));
    expect(await screen.findByText('已加载 2 / 3')).toBeInTheDocument();
    expect(mocks.gitStatusPage).toHaveBeenLastCalledWith({ root: '/repo', offset: 1, limit: 200, summaryOnly: true });
    expect(mocks.gitStatus).not.toHaveBeenCalled();
  });

  it('合成大页只保留本页数据并虚拟化 DOM，总数可达千万', async () => {
    const changes = Array.from({ length: 200 }, (_, index) => ({
      path: `src/page-${index}.ts`, index: 'M', workingTree: ' ', staged: true,
      unstaged: false, untracked: false, conflicted: false,
    }));
    mocks.gitStatusPage = vi.fn().mockResolvedValue({
      snapshot: snapshot({
        structureRevision: 'large-s1', totalChanges: 10_000_000, hasMore: true, changes,
        groupCounts: { conflicted: 0, staged: 10_000_000, unstaged: 0, untracked: 0 },
      }),
      page: { offset: 0, limit: 200, totalChanges: 10_000_000, hasMore: true },
    });
    const { container } = render(<SourceControl />);
    expect(await screen.findByRole('region', { name: '已暂存，10000000 个文件' })).toBeInTheDocument();
    expect(screen.getByTestId('sc-change-list')).toHaveAttribute('data-row-count', '202');
    expect(container.querySelectorAll('.sc-file-item').length).toBeLessThanOrEqual(50);
    expect(mocks.gitStatusPage).toHaveBeenCalledWith({ root: '/repo', offset: 0, limit: 200, summaryOnly: false });
  });

  it('文件事件突发只触发一次尾随静默刷新', async () => {
    vi.useFakeTimers();
    try {
      render(<SourceControl />);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const before = mocks.gitStatus.mock.calls.length;
      act(() => {
        window.dispatchEvent(new CustomEvent('ui:gateway:message', { detail: { type: 'fs:changed' } }));
        vi.advanceTimersByTime(100);
        window.dispatchEvent(new CustomEvent('ui:gateway:message', { detail: { type: 'fs:changed' } }));
        vi.advanceTimersByTime(100);
        window.dispatchEvent(new CustomEvent('ui:gateway:message', { detail: { type: 'fs:change' } }));
        vi.advanceTimersByTime(100);
      });
      expect(mocks.gitStatus).toHaveBeenCalledTimes(before);
      await act(async () => { vi.advanceTimersByTime(250); await Promise.resolve(); });
      expect(mocks.gitStatus).toHaveBeenCalledTimes(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('强 revision 为空时禁用所有变更写操作', async () => {
    mocks.gitStatus.mockResolvedValue(snapshot({ revision: '' }));
    render(<SourceControl />);
    await screen.findByRole('region', { name: '已暂存，1 个文件' });
    expect(screen.getByRole('button', { name: 'AI 生成' })).toBeDisabled();
    expect(screen.getAllByRole('button', { name: '暂存' })[0]).toBeDisabled();
    expect(screen.getByRole('button', { name: '取消暂存' })).toBeDisabled();
    expect(screen.getAllByRole('button', { name: '撤销' })[0]).toBeDisabled();
    expect(screen.getByRole('button', { name: '采用当前版本' })).toBeDisabled();
    expect(mocks.gitStage).not.toHaveBeenCalled();
  });

  it('5000 个变更只挂载有界文件行且不为空分组创建行', async () => {
    const changes = Array.from({ length: 5000 }, (_, index) => ({
      path: `src/file-${index}.ts`, index: 'M', workingTree: 'M', staged: true,
      unstaged: false, untracked: false, conflicted: false,
    }));
    mocks.gitStatus.mockResolvedValue(snapshot({ changes }));
    const { container } = render(<SourceControl />);
    await screen.findByRole('region', { name: '已暂存，5000 个文件' });
    expect(screen.getByTestId('sc-change-list')).toHaveAttribute('data-row-count', '5002');
    expect(container.querySelectorAll('.sc-file-item').length).toBeLessThanOrEqual(50);
    expect(container.querySelectorAll('.sc-file-item').length).toBeGreaterThan(0);
  });
});
