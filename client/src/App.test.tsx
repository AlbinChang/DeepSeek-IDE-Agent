import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitDiffResult } from '@/types/git';

const mocks = vi.hoisted(() => ({
  fileEditor: vi.fn((props: any) => (
    <div
      data-testid="file-editor"
      data-path={props.activeFile}
      data-mode={props.mode}
      data-scope={props.diffScope}
      data-commit={props.commitHash || ''}
    />
  )),
  commitViewer: vi.fn((props: any) => (
    <div data-testid="commit-viewer">
      <span>{props.diff.path}</span>
      <button onClick={props.onClose}>关闭提交差异</button>
    </div>
  )),
  fileTree: vi.fn(() => null),
  setWorkspaceRoot: vi.fn(),
  switchWorkspace: vi.fn(),
  clearEditorWorkspaceCaches: vi.fn(),
}));

vi.mock('@/components/FileEditor', () => ({
  FileEditor: mocks.fileEditor,
  clearEditorWorkspaceCaches: mocks.clearEditorWorkspaceCaches,
}));
vi.mock('@/components/GitDiffViewer', () => ({ GitDiffViewer: mocks.commitViewer }));
vi.mock('@/providers/AgentContext', () => ({
  useAgentContext: () => ({ workspaceRoot: '/workspace', setWorkspaceRoot: mocks.setWorkspaceRoot }),
  useProblemContext: () => ({ problems: [] }),
}));
vi.mock('@/services/WorkspaceSwitchService', () => ({ switchWorkspace: mocks.switchWorkspace }));
vi.mock('@/services/electron-bridge', () => ({
  electronBridge: { onSystemEvent: vi.fn(() => vi.fn()), isElectron: false },
}));
vi.mock('@/components/Header', () => ({ Header: () => null }));
vi.mock('@/components/StatusBar', () => ({ StatusBar: () => null }));
vi.mock('@/components/FileTree', () => ({ FileTree: mocks.fileTree }));
vi.mock('@/components/AgentSessionWorkspace', () => ({ AgentSessionWorkspace: () => null }));
vi.mock('@/components/SourceControl', () => ({ SourceControl: () => null }));
vi.mock('@/components/Terminal', () => ({ Terminal: () => null }));
vi.mock('@/components/SearchPanel', () => ({ SearchPanel: () => null }));
vi.mock('@/components/ProblemList', () => ({ ProblemList: () => null }));
vi.mock('@/components/WorkflowPanel', () => ({ WorkflowPanel: () => null }));
vi.mock('@/components/TabOverflowMenu', () => ({ TabOverflowMenu: () => null }));
vi.mock('react-resizable-panels', () => ({
  Panel: ({ children }: any) => <div>{children}</div>,
  Group: ({ children }: any) => <div>{children}</div>,
  Separator: () => null,
}));

import App from './App';

function select(path: string, diffScope: string, commitHash?: string) {
  window.dispatchEvent(new CustomEvent('ui:file:select', {
    detail: { path, mode: 'diff', diffScope, ...(commitHash ? { commitHash } : {}) },
  }));
}

const commitDiff: GitDiffResult = {
  scope: 'commit', path: '整个提交', original: { content: '', truncated: false },
  modified: { content: '', truncated: false }, binary: false, revision: 'r1', patch: '+change',
};

describe('App central Git review', () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('每个 Tab 恢复自己的 editor/diff 模式、scope 和 hash', async () => {
    render(<App />);
    await act(async () => { select('a.ts', 'worktree'); });
    await waitFor(() => expect(screen.getByTestId('file-editor')).toHaveAttribute('data-path', 'a.ts'));
    expect(screen.getByTestId('file-editor')).toHaveAttribute('data-mode', 'diff');
    expect(screen.getByTestId('file-editor')).toHaveAttribute('data-scope', 'worktree');

    await act(async () => { select('b.ts', 'commit', 'abc123'); });
    await waitFor(() => expect(screen.getByTestId('file-editor')).toHaveAttribute('data-path', 'b.ts'));
    expect(screen.getByTestId('file-editor')).toHaveAttribute('data-scope', 'commit');
    expect(screen.getByTestId('file-editor')).toHaveAttribute('data-commit', 'abc123');

    fireEvent.click(screen.getByTitle('a.ts'));
    await waitFor(() => expect(screen.getByTestId('file-editor')).toHaveAttribute('data-path', 'a.ts'));
    expect(screen.getByTestId('file-editor')).toHaveAttribute('data-mode', 'diff');
    expect(screen.getByTestId('file-editor')).toHaveAttribute('data-scope', 'worktree');

    fireEvent.click(screen.getByTitle('b.ts'));
    await waitFor(() => expect(screen.getByTestId('file-editor')).toHaveAttribute('data-path', 'b.ts'));
    expect(screen.getByTestId('file-editor')).toHaveAttribute('data-commit', 'abc123');

    window.dispatchEvent(new CustomEvent('ui:file:select', { detail: { path: 'b.ts', mode: 'editor' } }));
    await waitFor(() => expect(screen.getByTestId('file-editor')).toHaveAttribute('data-mode', 'editor'));
    fireEvent.click(screen.getByTitle('a.ts'));
    fireEvent.click(screen.getByTitle('b.ts'));
    await waitFor(() => expect(screen.getByTestId('file-editor')).toHaveAttribute('data-mode', 'editor'));
  });

  it('完整提交 patch 在中央只读显示，关闭后回到当前编辑 Tab', async () => {
    render(<App />);
    await act(async () => { select('current.ts', 'staged'); });
    await waitFor(() => expect(screen.getByTestId('file-editor')).toBeInTheDocument());
    await act(async () => {
      window.dispatchEvent(new CustomEvent('ui:git:commit-review', {
        detail: { diff: commitDiff, selection: { scope: 'commit', commitHash: 'abc123' } },
      }));
    });
    expect(await screen.findByTestId('commit-viewer')).toHaveTextContent('整个提交');
    expect(screen.queryByTestId('file-editor')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭提交差异' }));
    expect(await screen.findByTestId('file-editor')).toHaveAttribute('data-path', 'current.ts');
    expect(screen.getByTestId('file-editor')).toHaveAttribute('data-scope', 'staged');
  });
});

describe('App workspace switch dialog', () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  async function openWorkspaceInput() {
    fireEvent.click(screen.getByTestId('switch-workspace-btn'));
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    return await screen.findByPlaceholderText('例如: D:\\my-project');
  }

  it('isolates dialog typing from heavy panels', async () => {
    render(<App />);
    const initialFileTreeCalls = mocks.fileTree.mock.calls.length;
    expect(initialFileTreeCalls).toBeGreaterThan(0);

    const input = await openWorkspaceInput();
    const callsAfterOpen = mocks.fileTree.mock.calls.length;
    fireEvent.change(input, { target: { value: 'D:\\new-workspace' } });
    fireEvent.change(input, { target: { value: 'D:\\new-workspace\\sub' } });

    expect(input).toHaveValue('D:\\new-workspace\\sub');
    expect(mocks.fileTree.mock.calls.length).toBe(callsAfterOpen);
  });

  it('resets caches on success and keeps the input with error text on failure', async () => {
    mocks.switchWorkspace.mockResolvedValueOnce({ status: 'success', workspaceRoot: 'D:\\next' });
    render(<App />);

    const firstInput = await openWorkspaceInput();
    fireEvent.change(firstInput, { target: { value: 'D:\\next' } });
    fireEvent.keyDown(firstInput, { key: 'Enter' });

    await waitFor(() => expect(mocks.switchWorkspace).toHaveBeenCalledWith('D:\\next', '/workspace'));
    await waitFor(() => expect(screen.queryByPlaceholderText('例如: D:\\my-project')).not.toBeInTheDocument());
    expect(mocks.clearEditorWorkspaceCaches).toHaveBeenCalledTimes(1);
    expect(mocks.setWorkspaceRoot).toHaveBeenCalledWith('D:\\next');

    mocks.switchWorkspace.mockRejectedValueOnce(new Error('boom'));
    const secondInput = await openWorkspaceInput();
    fireEvent.change(secondInput, { target: { value: 'D:\\bad' } });
    fireEvent.keyDown(secondInput, { key: 'Enter' });

    expect(await screen.findByText('切换失败: boom')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('例如: D:\\my-project')).toHaveValue('D:\\bad');
    expect(mocks.setWorkspaceRoot).toHaveBeenCalledTimes(1);
  });
});
