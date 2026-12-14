import React, { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import { Columns2, FileDiff, Rows3, X } from 'lucide-react';
import { DiffReviewControls } from '@/components/DiffReviewControls';
import type { GitDiffResult } from '@/hooks/useGitRepository';
import { isLargeDiffContent } from '@/utils/editorLargeFile';
import './GitDiffViewer.css';

interface ManagedDiffEditorProps {
  language: string;
  original: string;
  modified: string;
  sideBySide: boolean;
  largeFile: boolean;
  targetChange?: { id: string; line: number };
}

function buildManagedDiffOptions(sideBySide: boolean, largeFile: boolean) {
  return {
    readOnly: true,
    originalEditable: false,
    renderSideBySide: sideBySide,
    automaticLayout: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    wordWrap: (largeFile ? 'off' : 'on') as 'off' | 'on',
    wrappingStrategy: (largeFile ? 'simple' : 'advanced') as 'simple' | 'advanced',
    fontSize: 12,
    padding: { top: 8, bottom: 8 },
    largeFileOptimizations: true,
    maxTokenizationLineLength: largeFile ? 1000 : 20000,
    ...(largeFile ? {
      folding: false,
      occurrencesHighlight: 'off' as const,
      selectionHighlight: false,
      renderLineHighlight: 'none' as const,
      codeLens: false,
      'semanticHighlighting.enabled': false,
    } : {}),
  };
}

/** Own exactly two Git-only models and one editor for the component lifetime. */
const ManagedDiffEditor: React.FC<ManagedDiffEditorProps> = ({
  language,
  original,
  modified,
  sideBySide,
  largeFile,
  targetChange,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const modelsRef = useRef<{
    original: monaco.editor.ITextModel;
    modified: monaco.editor.ITextModel;
  } | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;
    const originalModel = monaco.editor.createModel(original, language);
    const modifiedModel = monaco.editor.createModel(modified, language);
    const editor = monaco.editor.createDiffEditor(
      containerRef.current,
      buildManagedDiffOptions(sideBySide, largeFile),
    );
    editor.setModel({ original: originalModel, modified: modifiedModel });
    diffEditorRef.current = editor;
    modelsRef.current = { original: originalModel, modified: modifiedModel };

    return () => {
      diffEditorRef.current = null;
      modelsRef.current = null;
      try { editor.setModel(null); } catch { /* already disposed */ }
      editor.dispose();
      originalModel.dispose();
      modifiedModel.dispose();
    };
    // The editor and its two models are deliberately created only once.
    // Content, language and layout are updated in place by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const models = modelsRef.current;
    if (!models) return;
    if (models.original.getValue() !== original) models.original.setValue(original);
    if (models.modified.getValue() !== modified) models.modified.setValue(modified);
    if (models.original.getLanguageId() !== language) monaco.editor.setModelLanguage(models.original, language);
    if (models.modified.getLanguageId() !== language) monaco.editor.setModelLanguage(models.modified, language);
  }, [language, original, modified]);

  useEffect(() => {
    diffEditorRef.current?.updateOptions(buildManagedDiffOptions(sideBySide, largeFile));
  }, [sideBySide, largeFile]);

  useEffect(() => {
    if (!targetChange) return;
    const editor = diffEditorRef.current?.getModifiedEditor();
    const line = Math.max(1, targetChange.line);
    editor?.revealLineInCenter(line);
    editor?.setPosition({ lineNumber: line, column: 1 });
    editor?.focus();
  }, [targetChange]);

  return <div ref={containerRef} className="git-monaco-diff" data-testid="git-monaco-diff" />;
};

interface GitDiffViewerProps {
  diff: GitDiffResult | null;
  isLoading: boolean;
  error: string | null;
  onClose?: () => void;
  /** Central commit review fills the editor pane instead of the narrow Git sidebar. */
  central?: boolean;
  /** Open one Worker-indexed commit file in the regular per-file diff editor. */
  onSelectFile?: (path: string) => void;
}

function languageForPath(path: string): string {
  const extension = (path || '').split('.').pop()?.toLowerCase();
  const languages: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
    json: 'json', css: 'css', html: 'html', md: 'markdown', markdown: 'markdown',
    py: 'python', java: 'java', xml: 'xml', yml: 'yaml', yaml: 'yaml',
  };
  return languages[extension || ''] || 'plaintext';
}

export const GitDiffViewer: React.FC<GitDiffViewerProps> = ({
  diff,
  isLoading,
  error,
  onClose,
  central = false,
  onSelectFile,
}) => {
  const [sideBySide, setSideBySide] = useState(true);
  const [activeChangeIndex, setActiveChangeIndex] = useState(0);
  const [activeFileIndex, setActiveFileIndex] = useState(0);
  const [targetChange, setTargetChange] = useState<{ id: string; line: number }>();
  const fileRefs = useRef(new Map<string, HTMLElement>());
  const wholeCommit = diff?.scope === 'commit' && diff.path === '整个提交' && Boolean(diff.patch);
  const files = wholeCommit ? diff.analysis?.files || [] : [];
  const hunks = !wholeCommit ? diff?.analysis?.hunks || [] : [];
  const stats = diff?.analysis;

  useEffect(() => {
    setActiveChangeIndex(0);
    setActiveFileIndex(0);
    setTargetChange(undefined);
  }, [diff?.path, diff?.revision, diff?.analysis]);

  const navigate = (direction: 'previous' | 'next') => {
    const delta = direction === 'previous' ? -1 : 1;
    if (wholeCommit) {
      if (files.length === 0) return;
      const nextIndex = (activeFileIndex + delta + files.length) % files.length;
      const file = files[nextIndex];
      setActiveFileIndex(nextIndex);
      fileRefs.current.get(file.path)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
    if (hunks.length === 0) return;
    const nextIndex = (activeChangeIndex + delta + hunks.length) % hunks.length;
    const hunk = hunks[nextIndex];
    setActiveChangeIndex(nextIndex);
    setTargetChange({ id: `${hunk.id}:${nextIndex}`, line: hunk.modifiedStart });
  };

  return (
    <section
      className="git-diff-viewer"
      aria-label="代码差异"
      data-testid={central ? 'central-commit-diff' : undefined}
      style={central ? { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', flex: 1 } : undefined}
    >
      <header className="git-diff-toolbar">
        <div className="git-diff-title">
          <strong>{diff?.path || '选择文件查看差异'}</strong>
          {stats && <span className="git-diff-stats">+{stats.additions} −{stats.deletions}</span>}
        </div>
        {diff && (wholeCommit || hunks.length > 0) && (
          <DiffReviewControls
            index={wholeCommit ? activeFileIndex : activeChangeIndex}
            total={wholeCommit ? files.length : hunks.length}
            onNavigate={navigate}
          />
        )}
        <div className="git-diff-modes" aria-label="差异布局">
          <button
            type="button"
            className={sideBySide ? 'active' : ''}
            onClick={() => setSideBySide(true)}
            aria-pressed={sideBySide}
            title="并排差异"
          ><Columns2 size={12} />并排</button>
          <button
            type="button"
            className={!sideBySide ? 'active' : ''}
            onClick={() => setSideBySide(false)}
            aria-pressed={!sideBySide}
            title="内联差异"
          ><Rows3 size={12} />内联</button>
        </div>
        {onClose && (
          <button type="button" onClick={onClose} aria-label="关闭提交差异" title="关闭并返回编辑">
            <X size={13} />返回编辑
          </button>
        )}
      </header>

      {diff && !diff.binary && (
        <div className="git-diff-labels" aria-label="差异版本">
          <span>原版本 · {diff.scope === 'commit' ? '父提交' : diff.scope === 'staged' ? 'HEAD' : diff.scope === 'conflict' ? '当前分支（ours）' : diff.scope === 'untracked' ? '空文件' : '暂存区'}</span>
          <span>新版本 · {diff.scope === 'commit' ? '所选提交' : diff.scope === 'staged' ? '暂存区' : diff.scope === 'conflict' ? '传入分支（theirs）' : '工作区'}</span>
        </div>
      )}

      <div className="git-diff-content" style={central ? { flex: 1, minHeight: 0, overflow: 'auto' } : undefined}>
        {!diff ? (
          isLoading ? (
            <div className="git-diff-placeholder" role="status">正在加载差异…</div>
          ) : error ? (
            <div className="git-diff-placeholder git-error" role="alert">{error}</div>
          ) : (
            <div className="git-diff-placeholder">选择左侧文件或提交以检视代码变化</div>
          )
        ) : diff.binary ? (
          <div className="git-diff-placeholder">二进制文件无法显示文本差异</div>
        ) : wholeCommit && files.length > 0 ? (
          <div className="git-commit-files" aria-label="提交完整补丁">
            {files.map((file, index) => (
              <section
                key={file.path}
                ref={element => {
                  if (element) fileRefs.current.set(file.path, element);
                  else fileRefs.current.delete(file.path);
                }}
                className={`git-commit-file ${index === activeFileIndex ? 'active' : ''}`}
                data-diff-file={file.path}
              >
                <header>
                  <strong title={file.path}>{file.oldPath ? `${file.oldPath} → ` : ''}{file.path}</strong>
                  <span>+{file.additions} −{file.deletions} · {file.hunks.length} 块</span>
                  {onSelectFile && (
                    <button type="button" onClick={() => onSelectFile(file.path)} aria-label={`逐块检视 ${file.path}`}>
                      <FileDiff size={12} />逐块检视
                    </button>
                  )}
                </header>
                <pre className="git-diff-patch">{file.patch}</pre>
              </section>
            ))}
          </div>
        ) : wholeCommit ? (
          <pre className="git-diff-patch" aria-label="提交完整补丁">{diff.patch}</pre>
        ) : (
          <ManagedDiffEditor
            language={languageForPath(diff.path)}
            original={diff.original.content}
            modified={diff.modified.content}
            sideBySide={sideBySide}
            largeFile={isLargeDiffContent(diff.original.content.length, diff.modified.content.length)}
            targetChange={targetChange}
          />
        )}

        {diff && (isLoading || error) && (
          <div
            className={`git-diff-loading-overlay ${error ? 'git-error' : ''}`}
            role={error ? 'alert' : 'status'}
          >
            {error || '正在加载新差异，当前仍显示上一版本…'}
          </div>
        )}
      </div>

      {diff && (diff.original.truncated || diff.modified.truncated || diff.analysis?.truncated) && (
        <div className="git-diff-warning" role="status">
          差异内容过大，{[
            diff.original.truncated ? '原版本' : '',
            diff.modified.truncated ? '新版本' : '',
          ].filter(Boolean).join('和') || '补丁'}已被截断，仅显示可确认的变更块。
        </div>
      )}
    </section>
  );
};
