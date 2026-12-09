import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitDiffResult } from '@/types/git';
import { GitDiffViewer } from './GitDiffViewer';

const mocks = vi.hoisted(() => ({
  createModel: vi.fn(),
  createDiffEditor: vi.fn(),
  setModelLanguage: vi.fn(),
}));

vi.mock('monaco-editor', () => ({
  editor: {
    createModel: mocks.createModel,
    createDiffEditor: mocks.createDiffEditor,
    setModelLanguage: mocks.setModelLanguage,
  },
}));

function textDiff(path: string, original: string, modified: string, revision = 'r1'): GitDiffResult {
  return {
    scope: 'worktree', path, original: { content: original, truncated: false },
    modified: { content: modified, truncated: false }, binary: false, revision,
  };
}

afterEach(() => cleanup());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createModel.mockImplementation((value: string, language: string) => ({
    value,
    language,
    getValue() { return this.value; },
    setValue: vi.fn(function (this: { value: string }, next: string) { this.value = next; }),
    getLanguageId() { return this.language; },
    dispose: vi.fn(),
  }));
  mocks.createDiffEditor.mockImplementation(() => {
    const modifiedEditor = { revealLineInCenter: vi.fn(), setPosition: vi.fn(), focus: vi.fn() };
    return {
      setModel: vi.fn(), updateOptions: vi.fn(), dispose: vi.fn(),
      getModifiedEditor: () => modifiedEditor,
    };
  });
});

describe('GitDiffViewer Monaco lifecycle', () => {
  it('连续选择和 revision 更新复用一个 DiffEditor 与两个模型，卸载只销毁自有资源', () => {
    const unrelatedFileModel = { dispose: vi.fn() };
    const { rerender, unmount } = render(
      <GitDiffViewer diff={textDiff('a.ts', 'old', 'new')} isLoading={false} error={null} />,
    );
    const editor = mocks.createDiffEditor.mock.results[0].value;
    const firstModel = mocks.createModel.mock.results[0].value;
    const secondModel = mocks.createModel.mock.results[1].value;

    for (let index = 0; index < 20; index += 1) {
      rerender(
        <GitDiffViewer
          diff={textDiff(index % 2 ? 'b.py' : 'a.ts', `old-${index}`, `new-${index}`, `r${index}`)}
          isLoading={index % 3 === 0}
          error={null}
        />,
      );
    }

    expect(mocks.createDiffEditor).toHaveBeenCalledTimes(1);
    expect(mocks.createModel).toHaveBeenCalledTimes(2);
    expect(firstModel.setValue).toHaveBeenCalled();
    expect(secondModel.setValue).toHaveBeenCalled();
    expect(mocks.setModelLanguage).toHaveBeenCalled();
    expect(editor.dispose).not.toHaveBeenCalled();
    expect(firstModel.dispose).not.toHaveBeenCalled();
    expect(secondModel.dispose).not.toHaveBeenCalled();

    unmount();
    expect(editor.setModel).toHaveBeenLastCalledWith(null);
    expect(editor.dispose).toHaveBeenCalledTimes(1);
    expect(firstModel.dispose).toHaveBeenCalledTimes(1);
    expect(secondModel.dispose).toHaveBeenCalledTimes(1);
    expect(unrelatedFileModel.dispose).not.toHaveBeenCalled();
  });

  it('中央完整提交使用只读 patch，并可关闭返回编辑', () => {
    const onClose = vi.fn();
    const diff: GitDiffResult = {
      ...textDiff('整个提交', '', ''),
      scope: 'commit',
      patch: 'diff --git a/a.ts b/a.ts\n+new',
    };
    render(<GitDiffViewer diff={diff} isLoading={false} error={null} central onClose={onClose} />);
    expect(screen.getByTestId('central-commit-diff')).toHaveStyle({ height: '100%' });
    expect(screen.getByLabelText('提交完整补丁')).toHaveTextContent('+new');
    expect(mocks.createDiffEditor).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '关闭提交差异' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('加载新结果时保留旧编辑器并显示提示', () => {
    const { rerender } = render(
      <GitDiffViewer diff={textDiff('a.ts', 'old', 'new')} isLoading error={null} />,
    );
    expect(screen.getByTestId('git-monaco-diff')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('当前仍显示上一版本');
    expect(mocks.createDiffEditor).toHaveBeenCalledTimes(1);

    rerender(<GitDiffViewer diff={textDiff('a.ts', 'old', 'new')} isLoading={false} error="加载失败" />);
    expect(screen.getByTestId('git-monaco-diff')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('加载失败');
    expect(mocks.createDiffEditor).toHaveBeenCalledTimes(1);
  });

  it('使用 Worker 变更块索引导航 Monaco，不在渲染线程计算统计', () => {
    const diff = textDiff('a.ts', 'old', 'new');
    diff.analysis = {
      files: [], conflicts: [], additions: 7, deletions: 3, truncated: false,
      hunks: [
        { id: 'h1', filePath: 'a.ts', header: '', originalStart: 2, originalEnd: 2, modifiedStart: 2, modifiedEnd: 2, originalLines: ['a'], modifiedLines: ['b'] },
        { id: 'h2', filePath: 'a.ts', header: '', originalStart: 9, originalEnd: 9, modifiedStart: 9, modifiedEnd: 9, originalLines: ['c'], modifiedLines: ['d'] },
      ],
    };
    render(<GitDiffViewer diff={diff} isLoading={false} error={null} />);
    expect(screen.getByText('+7 −3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '下一处变更' }));
    const editor = mocks.createDiffEditor.mock.results[0].value;
    expect(editor.getModifiedEditor().revealLineInCenter).toHaveBeenCalledWith(9);
    expect(screen.getByTestId('diff-review-position')).toHaveTextContent('2 / 2');
  });

  it('整提交按 Worker 文件索引导航，并可进入逐块检视', () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const onSelectFile = vi.fn();
    const diff: GitDiffResult = {
      ...textDiff('整个提交', '', ''), scope: 'commit', patch: 'diff --git a/a.ts b/a.ts\n+new',
      analysis: {
        hunks: [], conflicts: [], additions: 2, deletions: 1, truncated: false,
        files: [
          { path: 'a.ts', patch: '+a', additions: 1, deletions: 0, hunks: [] },
          { path: 'b.ts', patch: '-b\n+c', additions: 1, deletions: 1, hunks: [] },
        ],
      },
    };
    render(<GitDiffViewer diff={diff} isLoading={false} error={null} central onSelectFile={onSelectFile} />);
    fireEvent.click(screen.getByRole('button', { name: '下一处变更' }));
    expect(scrollIntoView).toHaveBeenCalled();
    expect(document.querySelector('[data-diff-file="b.ts"]')).toHaveClass('active');
    fireEvent.click(screen.getByRole('button', { name: '逐块检视 b.ts' }));
    expect(onSelectFile).toHaveBeenCalledWith('b.ts');
    expect(mocks.createDiffEditor).not.toHaveBeenCalled();
  });
});
