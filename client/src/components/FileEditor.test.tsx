import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const state = {
    models: new Map<string, any>(),
    contentListener: null as null | ((event: { isFlush: boolean }) => void),
    editorMounts: 0,
    diffMounts: 0,
    editorOptions: [] as any[],
    diffSetModel: vi.fn(),
    diffOptions: [] as any[],
    modifiedContentListener: null as null | ((event: { isFlush: boolean }) => void),
    modifiedCommands: [] as Array<() => void>,
    editorCommands: [] as Array<{ key: number; command: () => void }>,
    diagnosticsSchedule: vi.fn(),
    diagnosticsCancel: vi.fn(),
  };
  return state;
});

vi.mock('@monaco-editor/react', () => ({
  loader: { config: vi.fn() },
  Editor: (props: any) => {
    harness.editorOptions.push(props.options);
    useEffect(() => {
      harness.editorMounts++;
      props.onMount(fakeEditor, monacoMock);
    }, []);
    return <div data-testid="monaco-editor" />;
  },
  DiffEditor: (props: any) => {
    harness.diffOptions.push(props.options);
    useEffect(() => {
      harness.diffMounts++;
      props.onMount({
        setModel: harness.diffSetModel,
        getModel: vi.fn(() => null),
        getModifiedEditor: () => fakeDiffModifiedEditor,
      }, monacoMock);
    }, []);
    return <div data-testid="monaco-diff-editor" />;
  },
}));

vi.mock('@/providers/AgentContext', () => ({
  useAgentContext: () => ({ workspaceRoot: '/workspace' }),
}));
vi.mock('@/hooks/useInlineCompletions', () => ({ useInlineCompletions: vi.fn() }));
vi.mock('@/hooks/useEditorDiagnostics', () => ({
  useEditorDiagnostics: () => ({
    scheduleDiagnostics: harness.diagnosticsSchedule,
    cancelFileDiagnostics: harness.diagnosticsCancel,
  }),
}));
vi.mock('@/components/MarkdownPreview', () => ({ MarkdownPreview: () => null }));
vi.mock('@/components/CsvTableView', () => ({ CsvTableView: () => null }));
vi.mock('@/services/electron-bridge', () => ({
  electronBridge: {
    readFile: vi.fn(async () => ({ success: true, content: 'saved', encoding: 'utf8' })),
    writeFile: vi.fn(async () => ({ success: true })),
    readFileBinary: vi.fn(async () => ({ success: false, error: 'not needed in svg tests' })),
    gitDiff: vi.fn(async () => ({ original: { content: 'original' } })),
    gitDiffCompute: vi.fn(async () => ({})),
    fileExists: vi.fn(async () => ({ success: true, exists: false })),
  },
}));

function createUri(value: string) {
  const url = new URL(value);
  const path = decodeURIComponent(url.pathname);
  return { scheme: url.protocol.replace(':', ''), path, fsPath: path.replace(/^\/+/, '') };
}

function createModel(content: string, uri: any) {
  let value = content;
  let version = 1;
  return {
    uri,
    getValue: vi.fn(() => value),
    setValue: vi.fn((next: string) => { value = next; version++; }),
    getAlternativeVersionId: vi.fn(() => version),
    setVersionForTest(next: number) { version = next; },
    dispose: vi.fn(() => harness.models.delete(uri.toString())),
  };
}

const monacoMock = {
  editor: {
    getModel: (uri: any) => harness.models.get(uri.toString()) ?? null,
    getModels: () => [...harness.models.values()],
    createModel: (content: string, _language: string, uri: any) => {
      const model = createModel(content, uri);
      harness.models.set(uri.toString(), model);
      return model;
    },
  },
  Uri: { parse: (value: string) => {
    const uri = createUri(value);
    return { ...uri, toString: () => value };
  } },
  languages: { registerLinkProvider: vi.fn(() => ({ dispose: vi.fn() })) },
  KeyMod: { CtrlCmd: 1 },
  KeyCode: { KeyS: 2, KeyF: 3 },
  Range: class Range {},
};

vi.mock('monaco-editor', () => ({
  editor: {
    getModel: (uri: any) => harness.models.get(uri.toString()) ?? null,
    getModels: () => [...harness.models.values()],
    createModel: (content: string, _language: string, uri: any) => {
      let value = content;
      let version = 1;
      const model = {
        uri,
        getValue: vi.fn(() => value),
        setValue: vi.fn((next: string) => { value = next; version++; }),
        getAlternativeVersionId: vi.fn(() => version),
        getFullModelRange: vi.fn(() => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })),
        setVersionForTest(next: number) { version = next; },
        dispose: vi.fn(() => harness.models.delete(uri.toString())),
      };
      harness.models.set(uri.toString(), model);
      return model;
    },
  },
  Uri: { parse: (value: string) => {
    const url = new URL(value);
    const path = decodeURIComponent(url.pathname);
    return {
      scheme: url.protocol.replace(':', ''),
      path,
      fsPath: path.replace(/^\/+/, ''),
      toString: () => value,
    };
  } },
  languages: { registerLinkProvider: vi.fn(() => ({ dispose: vi.fn() })) },
  KeyMod: { CtrlCmd: 1 },
  KeyCode: { KeyS: 2, KeyF: 3 },
  Range: class Range {},
}));

const fakeEditor = {
  getModel: vi.fn(() => null),
  setModel: vi.fn((model: any) => fakeEditor.getModel.mockReturnValue(model)),
  getValue: vi.fn(() => ''),
  addCommand: vi.fn((key: number, command: () => void) => { harness.editorCommands.push({ key, command }); }),
  onDidChangeModelContent: vi.fn((listener: (event: { isFlush: boolean }) => void) => {
    harness.contentListener = listener;
  }),
  onDidChangeCursorSelection: vi.fn(),
  onDidFocusEditorText: vi.fn(),
  saveViewState: vi.fn(() => null),
  restoreViewState: vi.fn(),
  focus: vi.fn(),
  hasTextFocus: vi.fn(() => false),
  getDomNode: vi.fn(() => document.createElement('div')),
};

const fakeDiffModifiedEditor = {
  getModel: vi.fn(() => null as any),
  getValue: vi.fn(() => ''),
  addCommand: vi.fn((_key: number, command: () => void) => { harness.modifiedCommands.push(command); }),
  onDidChangeModelContent: vi.fn((listener: (event: { isFlush: boolean }) => void) => {
    harness.modifiedContentListener = listener;
  }),
  onDidChangeCursorSelection: vi.fn(),
  hasTextFocus: vi.fn(() => false),
  revealLineInCenter: vi.fn(),
  setPosition: vi.fn(),
  pushUndoStop: vi.fn(),
  executeEdits: vi.fn((_source: string, edits: Array<{ text: string }>) => {
    fakeDiffModifiedEditor.getModel()?.setValue(edits[0].text);
  }),
  focus: vi.fn(),
};

import { FileEditor, clearEditorWorkspaceCaches, resolveTargetViewMode } from './FileEditor';
import { electronBridge } from '@/services/electron-bridge';

describe('FileEditor performance regressions', () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    vi.clearAllMocks();
    // 路径缓存是模块级共享状态：不清空会让用例互相污染（顺序一变就出现假失败）。
    clearEditorWorkspaceCaches();
    harness.models.clear();
    harness.contentListener = null;
    harness.editorMounts = 0;
    harness.diffMounts = 0;
    harness.editorOptions.length = 0;
    harness.diffSetModel.mockClear();
    harness.diffSetModel.mockImplementation((binding: any) => {
      fakeDiffModifiedEditor.getModel.mockReturnValue(binding?.modified || null);
    });
    harness.diffOptions.length = 0;
    harness.modifiedContentListener = null;
    harness.modifiedCommands.length = 0;
    harness.editorCommands.length = 0;
    harness.diagnosticsSchedule.mockClear();
    harness.diagnosticsCancel.mockClear();
    fakeEditor.getModel.mockReturnValue(null);
    fakeDiffModifiedEditor.getModel.mockReturnValue(null);
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content: 'saved', encoding: 'utf8' } as any);
    vi.mocked(electronBridge.writeFile).mockResolvedValue({ success: true } as any);
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope: 'worktree', path: 'file.txt', original: { content: 'original', truncated: false },
      modified: { content: 'saved', truncated: false }, binary: false, revision: 'r1',
    });
  });

  it('SVG 默认渲染为图片，可切到 XML 文本编辑再切回', async () => {
    const svgSource = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8" fill="#0f0"/></svg>';
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content: svgSource, encoding: 'utf8' } as any);

    render(<FileEditor activeFile="logo.svg" isLocked={false} />);

    const image = await screen.findByTestId('svg-preview-image');
    expect(image.getAttribute('src')!.startsWith('data:image/svg+xml;base64,')).toBe(true);
    // 渲染态不挂 Monaco，也不该出现栅格图片层
    expect(screen.queryByTestId('monaco-editor')).toBeNull();

    fireEvent.click(screen.getByTestId('svg-mode-toggle'));
    await waitFor(() => expect(screen.getByTestId('monaco-editor')).toBeInTheDocument());
    expect(screen.getByTestId('svg-mode-toggle').textContent).toContain('IMAGE');
    // 文本可读 => 允许编辑（不再被 isImage 一刀切拦死）
    expect((screen.getByTestId('svg-mode-toggle') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('svg-mode-toggle'));
    await waitFor(() => expect(screen.getByTestId('svg-preview-image')).toBeInTheDocument());
    expect(screen.queryByTestId('monaco-editor')).toBeNull();
  });

  it('无效 SVG 渲染失败时给出错误并一键切到文本编辑', async () => {
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content: 'not an svg at all', encoding: 'utf8' } as any);

    render(<FileEditor activeFile="broken.svg" isLocked={false} />);

    await waitFor(() => expect(screen.getByText('SVG 无法渲染')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('svg-preview-edit-fallback'));
    await waitFor(() => expect(screen.getByTestId('monaco-editor')).toBeInTheDocument());
  });

  it('外部写入不会丢弃未保存的编辑，改为提示磁盘内容已更新', async () => {
    render(<FileEditor activeFile="dirty.txt" isLocked={false} />);
    await waitFor(() => expect(harness.contentListener).not.toBeNull());
    const model = await waitFor(() => {
      const found = harness.models.get('file:///dirty.txt');
      expect(found).toBeDefined();
      expect(found.getValue()).toBe('saved');
      return found;
    });

    // 用户输入后缓冲区变为未保存状态
    act(() => {
      model.setValue('user typing');
      harness.contentListener!({ isFlush: true });
    });
    expect(screen.getByTestId('editor-unsaved-indicator')).toBeInTheDocument();

    // Agent（或外部进程）写入同一文件：不能覆盖用户正在编辑的缓冲区
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content: 'agent version', encoding: 'utf8' } as any);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('ui:file:changed', { detail: { path: 'dirty.txt' } }));
    });

    await waitFor(() => expect(screen.getByTestId('editor-disk-change-notice')).toBeInTheDocument());
    expect(model.getValue()).toBe('user typing');
    expect(screen.getByTestId('editor-unsaved-indicator')).toBeInTheDocument();

    // 用户主动接受磁盘内容后才覆盖本地编辑
    act(() => { fireEvent.click(screen.getByText('放弃本地并重新加载')); });
    await waitFor(() => expect(model.getValue()).toBe('agent version'));
    expect(screen.queryByTestId('editor-disk-change-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('editor-unsaved-indicator')).not.toBeInTheDocument();
  });

  it('大文件自动启用 Monaco 大文件优化：关闭折行/折叠/富交互与长行分词', async () => {
    const largeContent = Array.from(
      { length: 13_000 },
      (_, index) => `const line${index} = "${'x'.repeat(30)}";`,
    ).join('\n');
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content: largeContent, encoding: 'utf8' } as any);

    render(<FileEditor activeFile="large.ts" isLocked={false} />);

    await waitFor(() => expect(harness.editorOptions.at(-1)?.wordWrap).toBe('off'));
    expect(harness.editorOptions.at(-1)).toMatchObject({
      wordWrap: 'off',
      wrappingStrategy: 'simple',
      folding: false,
      links: false,
      occurrencesHighlight: 'off',
      selectionHighlight: false,
      colorDecorators: false,
      codeLens: false,
      quickSuggestions: false,
      inlineSuggest: { enabled: false, showToolbar: 'never' },
      largeFileOptimizations: true,
      maxTokenizationLineLength: 1000,
      bracketPairColorization: { enabled: false },
    });
  });

  it('长单行文件（minified）即使体积不大也关闭 advanced wrapping', async () => {
    const longLine = `const payload = "${'a'.repeat(4_500)}";`;
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content: longLine, encoding: 'utf8' } as any);

    render(<FileEditor activeFile="minified.js" isLocked={false} />);

    await waitFor(() => expect(harness.editorOptions.at(-1)?.wordWrap).toBe('off'));
    expect(harness.editorOptions.at(-1)?.wrappingStrategy).toBe('simple');
  });

  it('大 diff 自动关闭 diff wordWrap/折叠并使用简单分词', async () => {
    const largeOriginal = 'old line\n'.repeat(35_000);
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope: 'staged',
      path: 'large-diff.ts',
      original: { content: largeOriginal, truncated: false },
      modified: { content: `${largeOriginal}new`, truncated: false },
      binary: false,
      revision: 'r1',
    });

    render(<FileEditor activeFile="large-diff.ts" isLocked={false} mode="diff" diffScope="staged" />);

    await waitFor(() => expect(harness.diffOptions.at(-1)?.wordWrap).toBe('off'));
    expect(harness.diffOptions.at(-1)).toMatchObject({
      readOnly: true,
      wordWrap: 'off',
      wrappingStrategy: 'simple',
      folding: false,
      largeFileOptimizations: true,
      maxTokenizationLineLength: 1000,
      occurrencesHighlight: 'off',
      selectionHighlight: false,
      codeLens: false,
    });
  });

  it('未修改的大文件按 Ctrl+S 不读取全文也不重复写盘', async () => {
    const largeContent = 'saved content';
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content: largeContent, encoding: 'utf8' } as any);
    render(<FileEditor activeFile="clean-save.txt" isLocked={false} />);

    await waitFor(() => expect(harness.editorCommands.length).toBeGreaterThan(0));
    const model = await waitFor(() => {
      const found = harness.models.get('file:///clean-save.txt');
      expect(found).toBeDefined();
      return found;
    });
    const readsBeforeSave = model.getValue.mock.calls.length;

    const saveCommand = harness.editorCommands.find(entry => entry.key === (monacoMock.KeyMod.CtrlCmd | monacoMock.KeyCode.KeyS));
    expect(saveCommand).toBeDefined();
    await act(async () => {
      saveCommand!.command();
      await Promise.resolve();
    });

    expect(model.getValue).toHaveBeenCalledTimes(readsBeforeSave);
    expect(electronBridge.writeFile).not.toHaveBeenCalled();
  });

  it('普通输入不读取全文、不创建隐藏 DiffEditor，无关 render 复用 options', async () => {
    render(<FileEditor activeFile="ordinary.txt" isLocked={false} />);

    await waitFor(() => expect(harness.contentListener).not.toBeNull());
    const model = await waitFor(() => {
      const found = harness.models.get('file:///ordinary.txt');
      expect(found).toBeDefined();
      expect(found.getValue()).toBe('saved');
      return found;
    });
    expect(harness.diffMounts).toBe(0);
    const optionsBeforeEdit = harness.editorOptions.at(-1);
    const readsBeforeEdit = model.getValue.mock.calls.length;

    act(() => {
      model.setVersionForTest(100);
      harness.contentListener!({ isFlush: false });
    });

    expect(model.getValue).toHaveBeenCalledTimes(readsBeforeEdit);
    expect(screen.getByTestId('editor-unsaved-indicator')).toBeInTheDocument();
    expect(harness.editorOptions.at(-1)).toBe(optionsBeforeEdit);
    expect(harness.diffMounts).toBe(0);
  });

  it('首次进入 diff 时挂载 DiffEditor 并绑定 original/modified 模型', async () => {
    render(<FileEditor activeFile="first-diff.txt" isLocked={false} mode="diff" />);

    await waitFor(() => expect(harness.diffMounts).toBe(1));
    await waitFor(() => expect(harness.diffSetModel).toHaveBeenCalled());
    const binding = harness.diffSetModel.mock.calls.at(-1)?.[0];
    expect(binding.original.getValue()).toBe('original');
    expect(binding.modified.getValue()).toBe('saved');
    expect(screen.getByTestId('monaco-diff-editor')).toBeInTheDocument();
  });

  it('commit diff 传递 scope/hash/revision，使用只读副本且禁止保存', async () => {
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope: 'commit', path: 'history.ts', original: { content: 'parent', truncated: false },
      modified: { content: 'committed', truncated: false }, binary: false, revision: 'rev-7',
    });
    render(<FileEditor activeFile="history.ts" isLocked={false} mode="diff" diffScope="commit" commitHash="abc123def" />);
    act(() => {
      window.dispatchEvent(new CustomEvent('ui:git:revision', { detail: { revision: 'rev-7' } }));
    });

    await waitFor(() => expect(electronBridge.gitDiff).toHaveBeenLastCalledWith({
      root: '/workspace', path: 'history.ts', scope: 'commit', commitHash: 'abc123def', revision: 'rev-7',
    }));
    await waitFor(() => expect(harness.diffSetModel.mock.calls.at(-1)?.[0].modified.getValue()).toBe('committed'));
    const binding = harness.diffSetModel.mock.calls.at(-1)?.[0];
    expect(binding.original.getValue()).toBe('parent');
    expect(binding.modified.uri.scheme).toBe('git-modified');
    expect(binding.modified).not.toBe(harness.models.get('file:///history.ts'));
    expect(harness.diffOptions.at(-1).readOnly).toBe(true);
    expect(screen.getByTestId('diff-editable-status')).toHaveTextContent('只读');
    await waitFor(() => expect(harness.modifiedCommands.length).toBeGreaterThan(0));
    await act(async () => { harness.modifiedCommands[0](); });
    expect(electronBridge.writeFile).not.toHaveBeenCalled();
  });

  it.each(['worktree', 'untracked', 'conflict'] as const)('%s modified 绑定 mainModel，可编辑、撤销并保存', async (scope) => {
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope, path: `${scope}.ts`, original: { content: scope === 'conflict' ? 'ours' : 'original', truncated: false },
      modified: { content: 'disk-copy-must-not-win', truncated: false }, binary: false, revision: 'r1',
    });
    render(<FileEditor activeFile={`${scope}.ts`} isLocked={false} mode="diff" diffScope={scope} />);
    await waitFor(() => expect(harness.modifiedCommands.length).toBeGreaterThan(0));
    await waitFor(() => expect(harness.diffSetModel).toHaveBeenCalled());
    const binding = harness.diffSetModel.mock.calls.at(-1)?.[0];
    const mainModel = harness.models.get(`file:///${scope}.ts`);
    expect(binding.modified).toBe(mainModel);
    const savedVersion = mainModel.getAlternativeVersionId();
    expect(binding.original.getValue()).toBe(scope === 'conflict' ? 'ours' : 'original');
    expect(harness.diffOptions.at(-1).readOnly).toBe(false);

    act(() => {
      mainModel.setValue('manual resolution');
      harness.modifiedContentListener!({ isFlush: false });
    });
    expect(screen.getByTestId('editor-unsaved-indicator')).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new CustomEvent('ui:git:revision', { detail: { revision: 'r2' } }));
    });
    await waitFor(() => expect(electronBridge.gitDiff).toHaveBeenCalledTimes(2));
    expect(mainModel.getValue()).toBe('manual resolution');

    act(() => {
      mainModel.setVersionForTest(savedVersion);
      harness.modifiedContentListener!({ isFlush: false });
    });
    expect(screen.queryByTestId('editor-unsaved-indicator')).not.toBeInTheDocument();
    act(() => {
      mainModel.setValue('resolved and saved');
      harness.modifiedContentListener!({ isFlush: false });
    });
    await act(async () => { harness.modifiedCommands[0](); });
    expect(electronBridge.writeFile).toHaveBeenCalledWith(expect.objectContaining({
      filePath: `${scope}.ts`, content: 'resolved and saved',
    }));
    await waitFor(() => expect(electronBridge.gitDiff).toHaveBeenCalledTimes(3));
  });

  it.each([
    { scope: 'staged' as const, binary: false, truncated: true },
    { scope: 'worktree' as const, binary: true, truncated: false },
  ])('binary/truncated/staged 规则禁止保存 ($scope)', async ({ scope, binary, truncated }) => {
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope, path: `blocked-${scope}.ts`, original: { content: 'old', truncated },
      modified: { content: 'snapshot', truncated }, binary, revision: 'r1',
    });
    render(<FileEditor activeFile={`blocked-${scope}.ts`} isLocked={false} mode="diff" diffScope={scope} />);
    await waitFor(() => expect(harness.modifiedCommands.length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getByTestId('diff-editable-status')).toHaveTextContent('禁止保存'));
    await act(async () => { harness.modifiedCommands[0](); });
    expect(electronBridge.writeFile).not.toHaveBeenCalled();
    expect(harness.diffOptions.at(-1).readOnly).toBe(true);
  });

  it('旧文件/scope 请求不会覆盖新选择', async () => {
    const pending = new Map<string, (result: any) => void>();
    vi.mocked(electronBridge.gitDiff).mockImplementation(({ path }: any) => new Promise((resolve) => {
      pending.set(path, resolve);
    }));
    const { rerender } = render(<FileEditor activeFile="old.ts" isLocked={false} mode="diff" diffScope="worktree" />);
    await waitFor(() => expect(pending.has('old.ts')).toBe(true));
    rerender(<FileEditor activeFile="new.ts" isLocked={false} mode="diff" diffScope="staged" />);
    await waitFor(() => expect(pending.has('new.ts')).toBe(true));

    await act(async () => {
      pending.get('new.ts')!({
        scope: 'staged', path: 'new.ts', original: { content: 'new-original', truncated: false },
        modified: { content: 'new-snapshot', truncated: false }, binary: false, revision: 'r2',
      });
    });
    await waitFor(() => expect(harness.diffSetModel.mock.calls.at(-1)?.[0].original.getValue()).toBe('new-original'));
    await act(async () => {
      pending.get('old.ts')!({
        scope: 'worktree', path: 'old.ts', original: { content: 'stale-original', truncated: false },
        modified: { content: 'stale', truncated: false }, binary: false, revision: 'r1',
      });
    });
    expect(harness.diffSetModel.mock.calls.at(-1)?.[0].original.getValue()).toBe('new-original');
  });

  it('截断工作区仍可编辑，Worker hunks 驱动按钮与 Ctrl+Alt 快捷键导航', async () => {
    const analysis = {
      files: [], conflicts: [], additions: 2, deletions: 2, truncated: true,
      hunks: [
        { id: 'h1', filePath: 'review.ts', header: '@@ -2 +2 @@', originalStart: 2, originalEnd: 2, modifiedStart: 2, modifiedEnd: 2, originalLines: ['a'], modifiedLines: ['b'] },
        { id: 'h2', filePath: 'review.ts', header: '@@ -8 +8 @@', originalStart: 8, originalEnd: 8, modifiedStart: 8, modifiedEnd: 8, originalLines: ['c'], modifiedLines: ['d'] },
      ],
    };
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope: 'worktree', path: 'review.ts', original: { content: 'old', truncated: true },
      modified: { content: 'saved', truncated: true }, binary: false, revision: 'r1', analysis,
    });
    vi.mocked(electronBridge.gitDiffCompute).mockResolvedValue(analysis);
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    render(<FileEditor activeFile="review.ts" isLocked={false} mode="diff" diffScope="worktree" />);

    await waitFor(() => expect(screen.getByRole('button', { name: '下一处变更' })).toBeEnabled());
    expect(harness.diffOptions.at(-1).readOnly).toBe(false);
    expect(screen.getByTestId('diff-editable-status')).toHaveTextContent('完整工作区可编辑');
    fireEvent.click(screen.getByRole('button', { name: '下一处变更' }));
    expect(fakeDiffModifiedEditor.revealLineInCenter).toHaveBeenLastCalledWith(8);
    fireEvent.keyDown(window, { key: 'ArrowDown', ctrlKey: true, altKey: true });
    expect(fakeDiffModifiedEditor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 2, column: 1 });
    fireEvent.keyDown(window, { key: 'ArrowRight', ctrlKey: true, altKey: true });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ui:git:navigate-file',
      detail: expect.objectContaining({ root: '/workspace', path: 'review.ts', scope: 'worktree', direction: 'next' }),
    }));
  });

  it('逐块还原由 Worker 计算并写入 Monaco 撤销栈，不自动写磁盘', async () => {
    const hunk = { id: 'h1', filePath: 'apply.ts', header: '', originalStart: 2, originalEnd: 2, modifiedStart: 2, modifiedEnd: 2, originalLines: ['b'], modifiedLines: ['x'] };
    const analysis = { files: [], hunks: [hunk], conflicts: [], additions: 1, deletions: 1, truncated: false };
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content: 'a\nx\nc\n', encoding: 'utf8' } as any);
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope: 'worktree', path: 'apply.ts', original: { content: 'a\nb\nc\n', truncated: false },
      modified: { content: 'a\nx\nc\n', truncated: false }, binary: false, revision: 'r1', analysis,
    });
    vi.mocked(electronBridge.gitDiffCompute).mockImplementation(({ operation }: any) => Promise.resolve(
      operation.type === 'analyze' ? analysis : {
        content: 'a\nb\nc\n', analysis: { ...analysis, hunks: [], additions: 0, deletions: 0 },
      },
    ));
    render(<FileEditor activeFile="apply.ts" isLocked={false} mode="diff" diffScope="worktree" />);
    await waitFor(() => expect(screen.getByRole('button', { name: '还原当前变更块' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '还原当前变更块' }));

    await waitFor(() => expect(fakeDiffModifiedEditor.executeEdits).toHaveBeenCalled());
    expect(electronBridge.gitDiffCompute).toHaveBeenCalledWith(expect.objectContaining({
      workspaceRoot: '/workspace', operation: expect.objectContaining({ type: 'apply-hunk', hunk }),
    }));
    expect(fakeDiffModifiedEditor.executeEdits.mock.calls[0][1][0].text).toBe('a\nb\nc\n');
    expect(fakeDiffModifiedEditor.pushUndoStop).toHaveBeenCalledTimes(2);
    expect(electronBridge.writeFile).not.toHaveBeenCalled();
  });

  it('冲突块合并使用 Worker choice，并保持为可撤销的未保存编辑', async () => {
    const conflict = { id: 'c1', startLine: 2, endLine: 6, ours: ['our'], theirs: ['their'] };
    const content = 'before\n<<<<<<< HEAD\nour\n=======\ntheir\n>>>>>>> branch\nafter\n';
    const analysis = { files: [], hunks: [], conflicts: [conflict], additions: 0, deletions: 0, truncated: false };
    vi.mocked(electronBridge.readFile).mockResolvedValue({ success: true, content, encoding: 'utf8' } as any);
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope: 'conflict', path: 'merge.ts', original: { content: 'our', truncated: false },
      modified: { content, truncated: false }, binary: false, revision: 'r1', analysis,
    });
    vi.mocked(electronBridge.gitDiffCompute).mockImplementation(({ operation }: any) => Promise.resolve(
      operation.type === 'analyze' ? analysis : { content: 'before\nour\nafter\n', analysis: { ...analysis, conflicts: [] } },
    ));
    render(<FileEditor activeFile="merge.ts" isLocked={false} mode="diff" diffScope="conflict" />);
    await waitFor(() => expect(screen.getByRole('button', { name: '冲突块采用当前分支' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '冲突块采用当前分支' }));

    await waitFor(() => expect(fakeDiffModifiedEditor.executeEdits).toHaveBeenCalled());
    expect(electronBridge.gitDiffCompute).toHaveBeenCalledWith(expect.objectContaining({
      operation: expect.objectContaining({ type: 'resolve-conflict', choice: 'ours', conflict }),
    }));
    expect(fakeDiffModifiedEditor.executeEdits.mock.calls[0][1][0].text).toBe('before\nour\nafter\n');
    expect(electronBridge.writeFile).not.toHaveBeenCalled();
  });

  it('Worker 计算期间模型版本变化时拒绝覆盖新输入', async () => {
    const hunk = { id: 'h1', filePath: 'stale.ts', header: '', originalStart: 1, originalEnd: 1, modifiedStart: 1, modifiedEnd: 1, originalLines: ['old'], modifiedLines: ['saved'] };
    const analysis = { files: [], hunks: [hunk], conflicts: [], additions: 1, deletions: 1, truncated: false };
    let resolveCompute!: (value: any) => void;
    vi.mocked(electronBridge.gitDiff).mockResolvedValue({
      scope: 'worktree', path: 'stale.ts', original: { content: 'old', truncated: false },
      modified: { content: 'saved', truncated: false }, binary: false, revision: 'r1', analysis,
    });
    vi.mocked(electronBridge.gitDiffCompute).mockImplementation(({ operation }: any) => operation.type === 'analyze'
      ? Promise.resolve(analysis)
      : new Promise(resolve => { resolveCompute = resolve; }));
    render(<FileEditor activeFile="stale.ts" isLocked={false} mode="diff" diffScope="worktree" />);
    await waitFor(() => expect(screen.getByRole('button', { name: '还原当前变更块' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '还原当前变更块' }));
    await waitFor(() => {
      expect(vi.mocked(electronBridge.gitDiffCompute).mock.calls.some(([params]) => params.operation.type === 'apply-hunk')).toBe(true);
      expect(resolveCompute).toBeTypeOf('function');
    });
    const model = harness.models.get('file:///stale.ts');
    act(() => { model.setValue('new typing'); });
    await act(async () => { resolveCompute({ content: 'old', analysis }); });

    expect(fakeDiffModifiedEditor.executeEdits).not.toHaveBeenCalled();
    expect(model.getValue()).toBe('new typing');
    expect(await screen.findByRole('alert')).toHaveTextContent('编辑内容已变化');
  });
});

describe('resolveTargetViewMode office 分派', () => {
  beforeEach(() => clearEditorWorkspaceCaches());

  it('docx/xlsx/pptx 直接进入只读预览，pdf 与文本文件行为不变', () => {
    expect(resolveTargetViewMode('reports/quarter.docx')).toBe('office');
    expect(resolveTargetViewMode('data/book.xlsx')).toBe('office');
    expect(resolveTargetViewMode('deck.pptx')).toBe('office');
    expect(resolveTargetViewMode('C:\\work\\manual.docm')).toBe('office');
    expect(resolveTargetViewMode('legacy.doc')).toBe('editor');
    expect(resolveTargetViewMode('manual.pdf')).toBe('pdf');
    expect(resolveTargetViewMode('notes.md')).toBe('editor');
    expect(resolveTargetViewMode('main.ts')).toBe('editor');
    // 二进制文档无法做行级 diff：外部 diff 模式优先级最高，行为保持不变。
    expect(resolveTargetViewMode('quarter.docx', 'diff')).toBe('diff');
  });
});
