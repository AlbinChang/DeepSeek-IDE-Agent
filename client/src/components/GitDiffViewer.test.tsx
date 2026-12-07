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
  mocks.createDiffEditor.mockImplementation(() => ({
    setModel: vi.fn(),
    updateOptions: vi.fn(),
    dispose: vi.fn(),
  }));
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
});
