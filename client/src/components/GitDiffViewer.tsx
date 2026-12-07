import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import { Columns2, Rows3, X } from 'lucide-react';
import type { GitDiffResult } from '@/hooks/useGitRepository';

interface ManagedDiffEditorProps {
  language: string;
  original: string;
  modified: string;
  sideBySide: boolean;
}

/** Own exactly two Git-only models and one editor for the component lifetime. */
const ManagedDiffEditor: React.FC<ManagedDiffEditorProps> = ({
  language,
  original,
  modified,
  sideBySide,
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
    const editor = monaco.editor.createDiffEditor(containerRef.current, {
      readOnly: true,
      originalEditable: false,
      renderSideBySide: sideBySide,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      fontSize: 12,
      padding: { top: 8, bottom: 8 },
    });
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
    diffEditorRef.current?.updateOptions({ renderSideBySide: sideBySide });
  }, [sideBySide]);

  return <div ref={containerRef} className="git-monaco-diff" data-testid="git-monaco-diff" />;
};

interface GitDiffViewerProps {
  diff: GitDiffResult | null;
  isLoading: boolean;
  error: string | null;
  onClose?: () => void;
  /** Central commit review fills the editor pane instead of the narrow Git sidebar. */
  central?: boolean;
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

function changeStats(diff: GitDiffResult): { additions: number; deletions: number } {
  if (diff.patch) {
    let additions = 0;
    let deletions = 0;
    for (const line of diff.patch.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) additions += 1;
      if (line.startsWith('-')) deletions += 1;
    }
    return { additions, deletions };
  }

  const original = diff.original.content.split('\n');
  const modified = diff.modified.content.split('\n');
  let prefix = 0;
  while (prefix < original.length && prefix < modified.length && original[prefix] === modified[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < original.length - prefix &&
    suffix < modified.length - prefix &&
    original[original.length - 1 - suffix] === modified[modified.length - 1 - suffix]
  ) suffix += 1;
  return {
    additions: Math.max(0, modified.length - prefix - suffix),
    deletions: Math.max(0, original.length - prefix - suffix),
  };
}

export const GitDiffViewer: React.FC<GitDiffViewerProps> = ({ diff, isLoading, error, onClose, central = false }) => {
  const [sideBySide, setSideBySide] = useState(true);
  const stats = useMemo(() => diff ? changeStats(diff) : null, [diff]);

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
        ) : diff.scope === 'commit' && diff.path === '整个提交' && diff.patch ? (
          <pre className="git-diff-patch" aria-label="提交完整补丁">{diff.patch}</pre>
        ) : (
          <ManagedDiffEditor
            language={languageForPath(diff.path)}
            original={diff.original.content}
            modified={diff.modified.content}
            sideBySide={sideBySide}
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

      {diff && (diff.original.truncated || diff.modified.truncated) && (
        <div className="git-diff-warning" role="status">
          差异内容过大，{[
            diff.original.truncated ? '原版本' : '',
            diff.modified.truncated ? '新版本' : '',
          ].filter(Boolean).join('和')}已被截断，统计可能不完整。
        </div>
      )}
    </section>
  );
};
