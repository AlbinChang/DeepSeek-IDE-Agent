import React, { useRef, useEffect, useLayoutEffect, useState, useMemo, useCallback, lazy, Suspense } from 'react';
import { Editor, DiffEditor, loader } from '@monaco-editor/react';
import type { OnMount } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';

// 配置内部 Monaco 加载器使用本地实例
loader.config({ monaco });
(window as any).monaco = monaco;

import { Lock, FileCode, Eye, Code, ChevronRight, Search, Undo2 } from 'lucide-react';
import { useEditorDiagnostics } from '@/hooks/useEditorDiagnostics';
import { useInlineCompletions } from '@/hooks/useInlineCompletions';
import { GATEWAY_EVENT } from '@/config';
import { useAgentContext } from '@/providers/AgentContext';
import { MarkdownPreview } from '@/components/MarkdownPreview';
import { DiffReviewControls } from '@/components/DiffReviewControls';
import { buildSvgPreview } from '@/services/svgPreview';
import { electronBridge } from '@/services/electron-bridge';
import { isSameFilePath } from '@/utils/path';
import { getMonacoModelFilePath, normalizeEditorCacheKey } from '@/utils/editorFileCache';

import { resolveMarkdownLinkCandidates } from '@/utils/markdownLinks';
import { CsvParseWorkerClient, StaleCsvParseError } from '@/utils/csvParserClient';
import type { CsvPage } from '@/utils/csvParserClient';
import { readContentAfterModelChange, isModelDirtyAtSavedVersion, readSelectionSnapshot } from '@/utils/monacoContent';
import { CsvTableView } from '@/components/CsvTableView';
import { OFFICE_PREVIEW_MAX_BYTES, estimateBase64Bytes, resolveOfficePreviewKind } from '@/utils/officePreview';
import {
  analyzeTextFileMetrics,
  createEditorPerformanceProfile,
  isLargeDiffContent,
  type TextFileMetrics,
} from '@/utils/editorLargeFile';
import type { GitDiffAnalysis, GitDiffResult, GitDiffScope } from '@/types/git';


// PDF 预览组件按需懒加载（避免为所有用户增加 ~200KB bundle）
const PdfPreview = lazy(() => import('@/components/PdfPreview'));
// Office 只读预览按需懒加载：docx-preview / pptx-preview / xlsx 仅打开对应文件时加载
const OfficePreview = lazy(() => import('@/components/OfficePreview'));
// 3D 预览按需懒加载：three.js 体积较大，只有打开模型/场景文件时才加载
const Model3DPreview = lazy(() => import('@/components/Model3DPreview'));

/**
 * 编辑器视图状态缓存（跨组件生命周期持久化光标/滚动位置）
 * Key: 文件相对路径, Value: Monaco ICodeEditorViewState
 * 解决用户二次打开同一文件时无法恢复到上次关闭位置的问题
 */
const editorViewStateCache = new Map<string, monaco.editor.IEditorViewState | null>();

/**
 * 文件内容内存缓存（跨 Tab 切换无感秒切，避免重复读取与重新渲染闪烁）
 * Key: 文件相对路径, Value: 文件文本内容
 */
const fileContentCache = new Map<string, string>();

/**
 * 文件已保存物理内容缓存（记录最后一次从磁盘读取或保存成功时的内容，用于准确计算 isDirty）
 */
const fileSavedContentCache = new Map<string, string>();

/** Monaco alternative version at the last clean load/save point. */
const fileSavedVersionCache = new Map<string, number>();

/** 文件规模指标缓存（全文加载/刷新时扫描一次，后续热路径复用，避免反复 getValue）。 */
const fileTextMetricsCache = new Map<string, TextFileMetrics>();

/**
 * 判断打开的 Monaco 模型相对「最后一次保存/加载点」是否有未保存修改。
 * 版本号优先（支持撤销回到保存点），没有版本记录时回退到内容比较。
 */
const isMonacoModelDirtyAgainstSaved = (
  modelPath: string,
  model: monaco.editor.ITextModel,
  effectiveRoot: string,
): boolean => {
  const cacheKey = normalizeEditorCacheKey(modelPath, effectiveRoot);
  const savedVersion = fileSavedVersionCache.get(cacheKey);
  if (savedVersion !== undefined) {
    return isModelDirtyAtSavedVersion(model.getAlternativeVersionId(), savedVersion);
  }
  const savedSnapshot = fileSavedContentCache.get(cacheKey);
  return savedSnapshot !== undefined && savedSnapshot !== model.getValue();
};

/**
 * 文件编码缓存

 */
const fileEncodingCache = new Map<string, string>();

/**
 * 文件视图模式缓存（跨文件切换保持各自的查看模式：如 md 的 preview、csv 的 table）
 * Key: 文件相对路径, Value: 'editor' | 'preview' | 'table' | 'pdf' | 'image' | 'diff' | '3d' | 'svg' | 'office'
 */
const fileViewModeCache = new Map<string, 'editor' | 'preview' | 'table' | 'pdf' | 'image' | 'diff' | '3d' | 'svg' | 'office'>();

/**
 * Workspace switch must drop all path-keyed caches: keys are workspace-relative,
 * so keeping them would let workspace B open workspace A's content for the same path.
 */
export function clearEditorWorkspaceCaches(): void {
  editorViewStateCache.clear();
  fileContentCache.clear();
  fileSavedContentCache.clear();
  fileSavedVersionCache.clear();
  fileTextMetricsCache.clear();
  fileEncodingCache.clear();
  fileViewModeCache.clear();
  for (const model of monaco.editor.getModels()) {
    const scheme = model.uri?.scheme;
    if (scheme === 'file' || scheme === 'git-original' || scheme === 'git-modified') {
      try { model.dispose(); } catch { /* ignore */ }
    }
  }
}

function cacheTextMetrics(cacheKey: string, content: string): TextFileMetrics {
  const metrics = analyzeTextFileMetrics(content);
  fileTextMetricsCache.set(cacheKey, metrics);
  return metrics;
}

/**
 * 读取模型规模指标：真实 Monaco 模型提供 O(1) 的 getValueLength/getLineCount，
 * 不需要调用 getValue() 复制全文；测试/降级模型才回退完整读取。
 */
function readModelTextMetrics(model: monaco.editor.ITextModel, cacheKey: string): TextFileMetrics {
  const cached = fileTextMetricsCache.get(cacheKey);
  const source = model as unknown as {
    getValueLength?: () => number;
    getLineCount?: () => number;
  };
  if (typeof source.getValueLength === 'function' && typeof source.getLineCount === 'function') {
    const chars = source.getValueLength();
    const lines = Math.max(1, source.getLineCount());
    if (cached && cached.chars === chars && cached.lines === lines) return cached;
    return { chars, lines };
  }
  // 测试/降级模型没有 O(1) 规模接口：已有缓存时直接复用，避免普通按键触发全文读取。
  if (cached) return cached;
  return cacheTextMetrics(cacheKey, model.getValue());
}

const MODEL_3D_EXTENSIONS = new Set(['glb', 'gltf', 'obj', 'stl']);

const DIFF_SCOPE_LABELS: Record<GitDiffScope, string> = {
  worktree: '工作区',
  staged: '已暂存',
  untracked: '未跟踪',
  conflict: '合并冲突',
  commit: '历史提交',
};

const DIFF_EDITOR_OPTIONS: monaco.editor.IDiffEditorConstructionOptions = {
  minimap: { enabled: false },
  fontSize: 12,
  scrollBeyondLastLine: false,
  automaticLayout: true,
  readOnly: true,
  renderSideBySide: true,
  // Monaco 0.52's hunk gutter can retain stale line ranges after a large deletion.
  // The editor already provides line numbers and diff coloring; this menu is optional.
  renderGutterMenu: false,
  wordWrap: 'on',
  wrappingStrategy: 'advanced',
  wrappingIndent: 'same',
  originalEditable: false,
  padding: { top: 8, bottom: 8 },
};

function is3dFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.scene3d.json') || MODEL_3D_EXTENSIONS.has(lower.split('.').pop() || '');
}

/** 文本型 3D 文件支持切回编辑器；二进制模型只能预览 */
function is3dTextEditable(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.scene3d.json') || lower.endsWith('.gltf') || lower.endsWith('.obj');
}

function isGitDiffAnalysis(value: unknown): value is GitDiffAnalysis {
  if (!value || typeof value !== 'object') return false;
  const analysis = value as Partial<GitDiffAnalysis>;
  return Array.isArray(analysis.files) && Array.isArray(analysis.hunks) && Array.isArray(analysis.conflicts)
    && typeof analysis.additions === 'number' && typeof analysis.deletions === 'number';
}

export function resolveTargetViewMode(
  filePath: string,
  externalMode: 'editor' | 'diff' = 'editor'
): 'editor' | 'diff' | 'preview' | 'pdf' | 'image' | 'table' | '3d' | 'svg' | 'office' {
  if (!filePath) return 'editor';
  if (externalMode === 'diff') return 'diff';

  const lower = filePath.toLowerCase();
  const ext = lower.split('.').pop() || '';

  if (lower.endsWith('.pdf')) return 'pdf';
  // Office 文档是二进制且只读：始终进入预览，不提供文本编辑视图。
  if (resolveOfficePreviewKind(filePath)) return 'office';

  const cached = fileViewModeCache.get(filePath);

  // SVG 同时是图形资产与 XML 文本：默认渲染，用户切到文本后按缓存保持。
  if (ext === 'svg') {
    if (cached === 'editor') return 'editor';
    return 'svg';
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tiff', 'tif', 'avif'].includes(ext)) return 'image';

  if (is3dFilePath(filePath)) {
    if (is3dTextEditable(filePath) && cached === 'editor') return 'editor';
    return '3d';
  }

  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    if (cached === 'preview' || cached === 'editor') return cached;
    return 'editor';
  }

  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
    if (cached === 'table' || cached === 'editor') return cached;
    return 'table';
  }

  return 'editor';
}

/**
 * 生成固定 URI（全局静态函数）
 */
function getFixedUri(path: string, type: 'file' | 'git-original' | 'git-modified') {
  const clean = path.replace(/\\/g, '/');
  const normalizedPath = clean.startsWith('/') ? clean : `/${clean}`;
  return monaco.Uri.parse(`${type}://${normalizedPath}`);
}

interface FileEditorProps {
  activeFile: string;
  isLocked: boolean;
  mode?: 'editor' | 'diff';
  diffScope?: GitDiffScope;
  commitHash?: string;
  onClose?: () => void;
}

/**
 * 对应技术规范 3.1 & 26.0 节：前端文件编辑器组件
 * 封装 Monaco Editor，包含补全、Shadow Editor 与物理写入感知
 */
export const FileEditor: React.FC<FileEditorProps> = ({
  activeFile,
  isLocked,
  mode = 'editor',
  diffScope = 'worktree',
  commitHash,
}) => {
  const { workspaceRoot } = useAgentContext();
  const { scheduleDiagnostics, cancelFileDiagnostics } = useEditorDiagnostics(workspaceRoot);
  const LOCKED_PROVIDER = 'deepseek';
  const LOCKED_MODEL = 'deepseek-reasoner';
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const [editorReady, setEditorReady] = useState(false);
  const activeFileRef = useRef(activeFile);
  const workspaceRootRef = useRef(workspaceRoot);
  workspaceRootRef.current = workspaceRoot;
  /** layout effect 刚同步过的模型全文快照，避免随后的 passive effect 再 getValue 一次。 */
  const syncedFullContentRef = useRef<{ filePath: string; content: string } | null>(null);
  const fileChangeRequestRef = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    // 在被动 effect 启动前更新路径，避免旧文件的异步读取在切换后通过过期检查。
    activeFileRef.current = activeFile;
  }, [activeFile]);
  const [prevActiveFile, setPrevActiveFile] = useState(activeFile);
  const [fileContent, setFileContent] = useState<string>(() => {
    if (!activeFile) return '';
    const cacheKey = normalizeEditorCacheKey(activeFile, workspaceRoot);
    const cachedContent = fileContentCache.get(cacheKey);
    const mainUri = getFixedUri(activeFile, 'file');
    const existingModel = monaco.editor.getModel(mainUri);
    const initialViewMode = resolveTargetViewMode(activeFile, mode);
    // 编辑模式由 Monaco 模型直接展示内容；复用已有模型时无需 getValue() 复制全文。
    if (existingModel) {
      return initialViewMode === 'editor' ? (cachedContent ?? '') : existingModel.getValue();
    }
    return cachedContent ?? '';
  });
  const [editorLargeMode, setEditorLargeMode] = useState<boolean>(() => {
    if (!activeFile) return false;
    const cacheKey = normalizeEditorCacheKey(activeFile, workspaceRoot);
    const existingModel = monaco.editor.getModel(getFixedUri(activeFile, 'file'));
    if (existingModel) {
      return createEditorPerformanceProfile(readModelTextMetrics(existingModel, cacheKey)).isLargeFile;
    }
    const cachedContent = fileContentCache.get(cacheKey);
    const metrics = fileTextMetricsCache.get(cacheKey)
      ?? (cachedContent !== undefined ? analyzeTextFileMetrics(cachedContent) : null);
    return metrics ? createEditorPerformanceProfile(metrics).isLargeFile : false;
  });
  const [savedContent, setSavedContent] = useState<string>(() => {
    if (!activeFile) return '';
    return fileSavedContentCache.get(normalizeEditorCacheKey(activeFile, workspaceRoot)) || '';

  });
  const [fileEncoding, setFileEncoding] = useState<string>(() => {
    if (!activeFile) return 'utf8';
    return fileEncodingCache.get(normalizeEditorCacheKey(activeFile, workspaceRoot)) || 'utf8';
  });
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  /**
   * 磁盘内容已更新、但本地缓冲区有未保存修改时暂存的新内容。
   * 旧实现直接 setValue 覆盖模型，用户正在输入的内容会被静默丢弃。
   */
  const [pendingDiskUpdate, setPendingDiskUpdate] = useState<{ filePath: string; content: string; encoding: string } | null>(null);
  const [originalContent, setOriginalContent] = useState<string>('');
  const [readonlyDiffContent, setReadonlyDiffContent] = useState<string>('');
  const [diffBinary, setDiffBinary] = useState(false);
  const [diffTruncated, setDiffTruncated] = useState(false);
  const [diffAnalysis, setDiffAnalysis] = useState<GitDiffAnalysis | null>(null);
  const [activeChangeIndex, setActiveChangeIndex] = useState(0);
  const [diffActionPending, setDiffActionPending] = useState(false);
  const [diffActionError, setDiffActionError] = useState<string | null>(null);
  const [diffModelReady, setDiffModelReady] = useState(false);
  const [diffRefreshToken, setDiffRefreshToken] = useState(0);
  const latestGitRevisionRef = useRef<string | undefined>(undefined);
  const diffRequestSequenceRef = useRef(0);
  const diffAnalysisSequenceRef = useRef(0);
  const diffAnalysisRef = useRef<GitDiffAnalysis | null>(null);
  diffAnalysisRef.current = diffAnalysis;
  const [viewMode, setViewMode] = useState<'editor' | 'diff' | 'preview' | 'pdf' | 'image' | 'table' | '3d' | 'svg' | 'office'>(() =>
    resolveTargetViewMode(activeFile, mode)
  );

  // 关键：当 activeFile 切换时，在 render 阶段立即同步目标文件状态与 viewMode，
  // 彻底消除跨 Tab 切换时的 1 帧陈旧数据传递（解决 md 预览切回其他文件时的内容错乱）
  if (activeFile !== prevActiveFile) {
    setPrevActiveFile(activeFile);
    // 切换到其他文件后，当前文件不再适用「磁盘已更新」提示。
    setPendingDiskUpdate(null);
    const targetViewMode = resolveTargetViewMode(activeFile, mode);
    setViewMode(targetViewMode);

    if (!activeFile) {
      setFileContent('');
      setSavedContent('');
      setFileEncoding('utf8');
      setIsDirty(false);
      setEditorLargeMode(false);
      setOriginalContent('');
    } else {
      const cacheKey = normalizeEditorCacheKey(activeFile, workspaceRoot);
      const mainUri = getFixedUri(activeFile, 'file');
      const existingModel = monaco.editor.getModel(mainUri);
      const cachedFromCache = fileContentCache.get(cacheKey);
      const cachedSaved = fileSavedContentCache.get(cacheKey);
      const cachedEncoding = fileEncodingCache.get(cacheKey) || 'utf8';
      const needsContent = targetViewMode !== 'editor';
      const savedVersion = fileSavedVersionCache.get(cacheKey);

      if (existingModel) {
        // 有模型时 Model 是权威数据源；编辑模式无需为了切换 Tab 调用 getValue() 复制整份全文，
        // 只有 Markdown/CSV/3D/Diff 等全文消费者才读取模型内容。
        const contentForUi = needsContent
          ? existingModel.getValue()
          : (cachedFromCache ?? '');
        const metrics = needsContent
          ? cacheTextMetrics(cacheKey, contentForUi)
          : readModelTextMetrics(existingModel, cacheKey);
        const nextLarge = createEditorPerformanceProfile(metrics).isLargeFile;
        if (nextLarge !== editorLargeMode) setEditorLargeMode(nextLarge);

        setFileContent(contentForUi);
        const saved = cachedSaved ?? (needsContent ? contentForUi : '');
        setSavedContent(saved);
        setFileEncoding(cachedEncoding);
        if (savedVersion !== undefined) {
          setIsDirty(existingModel.getAlternativeVersionId() !== savedVersion);
        } else if (cachedSaved !== undefined) {
          setIsDirty(cachedFromCache === undefined || cachedFromCache !== cachedSaved);
        } else {
          setIsDirty(false);
        }
      } else if (cachedFromCache !== undefined) {
        const metrics = fileTextMetricsCache.get(cacheKey) ?? cacheTextMetrics(cacheKey, cachedFromCache);
        const nextLarge = createEditorPerformanceProfile(metrics).isLargeFile;
        if (nextLarge !== editorLargeMode) setEditorLargeMode(nextLarge);
        setFileContent(cachedFromCache);
        const saved = cachedSaved ?? cachedFromCache;
        setSavedContent(saved);
        setFileEncoding(cachedEncoding);
        setIsDirty(cachedFromCache !== saved);
      } else {
        const initialFileName = activeFile.split(/[/\\]/).pop() || activeFile;
        const loadingPlaceholder = `/** \n * [LOADING] ${initialFileName}...\n * SYSTEM: 正在从服务器提取物理内容\n */`;
        setFileContent(loadingPlaceholder);
        setSavedContent('');
        setIsDirty(false);
      }
    }
  }

  const diffEditorRef = useRef<any>(null);
  const savedContentRef = useRef('');
  const modelBindRafRef = useRef<number | null>(null);
  /** 最近一次成功绑定到 DiffEditor 的「文件+模式+范围」，用于避免重复置灰导航按钮。 */
  const diffBindingKeyRef = useRef<string | null>(null);

  const fileName = useMemo(() => activeFile.split(/[/\\]/).pop() || activeFile, [activeFile]);
  const pathSegments = useMemo(() => {
    if (!activeFile) return [];
    return activeFile.replace(/\\/g, '/').split('/').filter(Boolean);
  }, [activeFile]);
  const isMarkdown = useMemo(() => activeFile.toLowerCase().endsWith('.md'), [activeFile]);
  const isPdf = useMemo(() => activeFile.toLowerCase().endsWith('.pdf'), [activeFile]);
  const isOffice = useMemo(() => resolveOfficePreviewKind(activeFile) !== null, [activeFile]);
  const is3d = useMemo(() => is3dFilePath(activeFile), [activeFile]);
  const is3dText = useMemo(() => is3dTextEditable(activeFile), [activeFile]);
  const is3dBinary = is3d && !is3dText;
  const isCsv = useMemo(() => {
    const lower = activeFile.toLowerCase();
    return lower.endsWith('.csv') || lower.endsWith('.tsv');
  }, [activeFile]);
  // isImage 仍含 svg：svg 的二进制读取保留给「文本读不出来（超大/编码异常）」时的降级预览。
  const isImage = useMemo(() => {
    const ext = activeFile.toLowerCase().split('.').pop();
    return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'tiff', 'tif', 'avif'].includes(ext || '');
  }, [activeFile]);
  // SVG 是双形态：渲染（默认）与 XML 文本编辑；只有栅格图才完全禁止编辑。
  const isSvg = useMemo(() => activeFile.toLowerCase().endsWith('.svg'), [activeFile]);
  const isRasterImage = isImage && !isSvg;
  const svgPreview = useMemo(
    () => (isSvg && viewMode === 'svg' ? buildSvgPreview(fileContent) : null),
    [isSvg, viewMode, fileContent],
  );

  // JAR/ZIP 归档文件内部条目检测
  const isJarEntry = useMemo(() => activeFile.includes('::'), [activeFile]);
  const jarEntryInfo = useMemo(() => {
    if (!isJarEntry) return null;
    const idx = activeFile.indexOf('::');
    const jarPath = activeFile.substring(0, idx);
    let entryPath = activeFile.substring(idx + 2);
    if (entryPath.endsWith('/')) entryPath = entryPath.slice(0, -1);
    return { jarPath, entryPath };
  }, [activeFile, isJarEntry]);

  const isWorkspaceDiff = diffScope === 'worktree' || diffScope === 'untracked' || diffScope === 'conflict';
  // Worktree edits use the complete file model, not the possibly truncated Git snapshot.
  // Historical/staged snapshots remain immutable; binary and locked files are never writable.
  const isDiffReadOnly = !isWorkspaceDiff || isLocked || isJarEntry || diffBinary;
  const isDiffSaveBlocked = viewMode === 'diff' && isDiffReadOnly;

  // JAR 内部文件为只读（无法直接保存回归档）
  const isEffectivelyReadOnly = isLocked || isJarEntry;
  const editorOptions = useMemo<monaco.editor.IStandaloneEditorConstructionOptions>(() => ({
    minimap: { enabled: false },
    fontSize: 12,
    lineNumbers: 'on',
    lineDecorationsWidth: 4,
    lineNumbersMinChars: 3,
    automaticLayout: true,
    readOnly: isEffectivelyReadOnly,
    renderLineHighlight: editorLargeMode ? 'none' : 'all',
    inlineSuggest: editorLargeMode
      ? { enabled: false, showToolbar: 'never' }
      : { enabled: true, showToolbar: 'always' },
    quickSuggestions: editorLargeMode ? false : { other: true, comments: true, strings: true },
    wordBasedSuggestions: editorLargeMode ? 'off' : 'currentDocument',
    'semanticHighlighting.enabled': !editorLargeMode,
    cursorSmoothCaretAnimation: editorLargeMode ? 'off' : 'on',
    scrollBeyondLastLine: false,
    wordWrap: editorLargeMode ? 'off' : 'on',
    wrappingStrategy: editorLargeMode ? 'simple' : 'advanced',
    wrappingIndent: 'same',
    padding: { top: 8, bottom: 8 },
    find: {
      addExtraSpaceOnTop: false,
      autoFindInSelection: 'multiline',
      seedSearchStringFromSelection: 'selection',
    },
    fixedOverflowWidgets: true,
    glyphMargin: false,
    folding: !editorLargeMode,
    links: !editorLargeMode,
    occurrencesHighlight: editorLargeMode ? 'off' : 'singleFile',
    selectionHighlight: !editorLargeMode,
    colorDecorators: !editorLargeMode,
    codeLens: !editorLargeMode,
    largeFileOptimizations: true,
    maxTokenizationLineLength: editorLargeMode ? 1000 : 20000,
    bracketPairColorization: { enabled: !editorLargeMode },
    guides: editorLargeMode
      ? { bracketPairs: false, indentation: false, highlightActiveIndentation: false }
      : { bracketPairs: true, indentation: true, highlightActiveIndentation: true },
  }), [isEffectivelyReadOnly, editorLargeMode]);
  const isLargeDiff = isLargeDiffContent(
    originalContent.length,
    Math.max(readonlyDiffContent.length, fileContent.length),
  );
  const diffEditorOptions = useMemo<monaco.editor.IDiffEditorConstructionOptions>(() => ({
    ...DIFF_EDITOR_OPTIONS,
    readOnly: isDiffReadOnly,
    originalEditable: false,
    ...(isLargeDiff ? {
      wordWrap: 'off' as const,
      wrappingStrategy: 'simple' as const,
      folding: false,
      largeFileOptimizations: true,
      maxTokenizationLineLength: 1000,
      occurrencesHighlight: 'off' as const,
      selectionHighlight: false,
      renderLineHighlight: 'none' as const,
      codeLens: false,
      'semanticHighlighting.enabled': false,
    } : {}),
  }), [isDiffReadOnly, isLargeDiff]);


  // PDF 预览状态
  const [pdfBase64, setPdfBase64] = useState<string | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [officeBase64, setOfficeBase64] = useState<string | null>(null);
  const [officeLoading, setOfficeLoading] = useState(false);
  const [officeError, setOfficeError] = useState<string | null>(null);

  // 图片预览状态
  const [imageBase64, setImageBase64] = useState<string | null>(null);
  const [imageLoading, setImageLoading] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [imageMimeType, setImageMimeType] = useState<string>('');
  // 大图 base64 拼接 data URI 会完整复制一份字符串；仅在数据变化时构造一次。
  const imageDataUrl = useMemo(
    () => (imageBase64 ? `data:${imageMimeType || 'image/png'};base64,${imageBase64}` : null),
    [imageBase64, imageMimeType],
  );
  const svgBinaryDataUrl = useMemo(
    () => (imageBase64 ? `data:image/svg+xml;base64,${imageBase64}` : null),
    [imageBase64],
  );

  // ── CSV Worker 解析：仅保留最新文件/内容任务，避免旧结果覆盖新结果 ──
  const csvParserRef = useRef<CsvParseWorkerClient | null>(null);
  const csvSessionRef = useRef<number | null>(null);
  const [csvData, setCsvData] = useState<CsvPage | null>(null);
  const [csvLoading, setCsvLoading] = useState(false);
  const [csvError, setCsvError] = useState<string | null>(null);

  useEffect(() => {
    const canParse = viewMode === 'table' && isCsv && !!fileContent &&
      !fileContent.includes('[LOADING]') && !fileContent.includes('[CRITICAL_ERROR]');
    if (!canParse) {
      csvSessionRef.current = null;
      setCsvData(null);
      setCsvLoading(false);
      setCsvError(null);
      return;
    }

    let active = true;
    const client = csvParserRef.current ?? new CsvParseWorkerClient();
    csvParserRef.current = client;
    csvSessionRef.current = null;
    setCsvData(null);
    setCsvLoading(true);
    setCsvError(null);

    void client.parse(fileContent, activeFile.toLowerCase().endsWith('.tsv'))
      .then((result) => {
        if (!active) return;
        csvSessionRef.current = result?.sessionId ?? null;
        setCsvData(result);
        if (!result) setCsvError('文件中没有可显示的 CSV 记录');
      })
      .catch((error: unknown) => {
        if (!active || error instanceof StaleCsvParseError) return;
        csvSessionRef.current = null;
        setCsvData(null);
        setCsvError(error instanceof Error ? error.message : 'CSV 解析失败');
      })
      .finally(() => {
        if (active) setCsvLoading(false);
      });

    return () => {
      active = false;
      csvSessionRef.current = null;
      client.cancel();
    };
  }, [viewMode, isCsv, fileContent, activeFile]);

  useEffect(() => () => {
    csvParserRef.current?.dispose();
    csvParserRef.current = null;
  }, []);

  const handleCsvPageChange = (rowOffset: number, columnOffset: number): Promise<CsvPage> => {
    const client = csvParserRef.current;
    const sessionId = csvSessionRef.current;
    if (!client || sessionId === null) return Promise.reject(new StaleCsvParseError());
    return client.getPage(sessionId, rowOffset, columnOffset);
  };

  // 方案七：利用 Ref 维护原子性操作锁，强力干预 Monaco 内部异步 Canceled 链路

  const modelLockRef = useRef<boolean>(false);
  
  // 方案八：引入 AbortController，强制中止过期的网络请求，防止多路更新竞态
  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  const saveFileRef = useRef<() => Promise<void>>(async () => {});

  // 方案十五：编辑器实例自愈（保证 Ctrl+F / 编辑 / 补全始终可用）
  // @monaco-editor/react 4.7 + React 19（含 StrictMode 双挂载 / HMR 时序）存在
  // "编辑器被销毁后不再重建" 的缺陷，会留下一个没有模型/视图的空壳编辑器
  // （症状：内容空白、Ctrl+F 无反应）。通过健康自检检测残废实例，并更换 key
  // 强制重挂载 <Editor> 组件，重建完整实例。
  const [editorInstanceKey, setEditorInstanceKey] = useState(0);
  // 重挂载次数上限：防止根因未消时无限重挂载导致的 React 渲染循环
  const editorRemountCountRef = useRef(0);
  const editorHealthTimerRef = useRef<number | null>(null);
  // Markdown 文件链接提供器（Ctrl+悬停手势 / Ctrl+点击打开文件的注册句柄）
  const markdownLinkProviderRef = useRef<monaco.IDisposable | null>(null);

  // 方案十二：模式切换护栏，记录上一次模式，防止在同模式下错误地执行 setModel(null) 触发 wordHighlighter 销毁
  const lastModeRef = useRef<'editor' | 'diff' | 'preview' | 'pdf' | 'image' | 'table' | '3d' | 'svg' | 'office'>(mode);

  const getCurrentEditorContent = () => {
    const liveModel = monaco.editor.getModel(getFixedUri(activeFile, 'file'));
    if (liveModel) return liveModel.getValue();
    if (viewMode === 'diff' && diffEditorRef.current?.getModifiedEditor) {
      return diffEditorRef.current.getModifiedEditor().getValue();
    }
    return fileContent;
  };

  const isEditorTextFocused = () => {
    const editorFocused = !!editorRef.current?.hasTextFocus?.();
    const diffFocused = !!diffEditorRef.current?.getModifiedEditor?.()?.hasTextFocus?.();
    return editorFocused || diffFocused;
  };

  const isEditorAreaFocused = () => {
    if (isEditorTextFocused()) return true;
    const activeEl = document.activeElement as HTMLElement | null;
    return !!(activeEl && editorContainerRef.current?.contains(activeEl));
  };

  const handleSaveFile = async () => {
    const filePath = activeFile;
    if (!filePath || isLocked || isJarEntry || isDiffSaveBlocked || viewMode === 'preview' || viewMode === 'pdf' || viewMode === 'image' || viewMode === 'table' || viewMode === '3d' || viewMode === 'office' || isPdf || isRasterImage || isSaving) return;

    const cacheKey = normalizeEditorCacheKey(filePath, workspaceRoot);
    const modelAtSave = monaco.editor.getModel(getFixedUri(filePath, 'file'));
    const versionAtSave = modelAtSave?.getAlternativeVersionId();
    const savedVersion = fileSavedVersionCache.get(cacheKey);
    // 保存点版本未变化时无需 getValue() 复制并比较整份大文件内容。
    if (modelAtSave && savedVersion !== undefined && versionAtSave === savedVersion) {
      setIsDirty(false);
      return;
    }

    const contentToSave = getCurrentEditorContent();
    if (contentToSave === savedContent) {
      if (versionAtSave !== undefined) fileSavedVersionCache.set(normalizeEditorCacheKey(filePath, workspaceRoot), versionAtSave);
      setIsDirty(false);
      return;
    }


    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    if (!effectiveRoot) {
      console.warn('[Editor] Save skipped: workspace root missing');
      return;
    }

    setIsSaving(true);
    try {
      // Electron IPC 直写文件系统（零网络开销）
      const result = await electronBridge.writeFile({
        filePath,
        content: contentToSave,
        encoding: fileEncoding,
        root: effectiveRoot,
      });
      if (!result.success) throw new Error(result.error || 'File write failed');

      if (!isMountedRef.current) return;
      fileSavedContentCache.set(normalizeEditorCacheKey(filePath, workspaceRoot), contentToSave);
      if (versionAtSave !== undefined) fileSavedVersionCache.set(normalizeEditorCacheKey(filePath, workspaceRoot), versionAtSave);
      // Do not write the save snapshot back into the cache/state: the user may
      // have continued typing while the asynchronous file write was in flight.
      if (activeFileRef.current === filePath) {
        setSavedContent(contentToSave);
        // 用户已保存自己的版本：磁盘上的旧外部内容不再是待处理项。
        setPendingDiskUpdate(null);
        setIsDirty(modelAtSave && versionAtSave !== undefined
          ? isModelDirtyAtSavedVersion(modelAtSave.getAlternativeVersionId(), versionAtSave)
          : getCurrentEditorContent() !== contentToSave);
        if (viewMode === 'diff') setDiffRefreshToken((token) => token + 1);
      }

    } catch (err: any) {
      console.error('[Editor] Save failed:', err?.response?.data || err?.message || err);
    } finally {
      if (isMountedRef.current) {
        setIsSaving(false);
      }
    }
  };

  useEffect(() => {
    saveFileRef.current = handleSaveFile;
  });

  /** 接受磁盘上的新内容（丢弃本地未保存修改）。 */
  const reloadPendingDiskUpdate = () => {
    const pending = pendingDiskUpdate;
    if (!pending) return;
    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    if (!effectiveRoot) return;
    const cacheKey = normalizeEditorCacheKey(pending.filePath, effectiveRoot);
    const model = monaco.editor.getModels().find(candidate => candidate.uri.scheme === 'file'
      && isSameFilePath(getMonacoModelFilePath(candidate.uri), pending.filePath, effectiveRoot));
    if (model && model.getValue() !== pending.content) model.setValue(pending.content);
    if (model) fileSavedVersionCache.set(cacheKey, model.getAlternativeVersionId());
    fileContentCache.set(cacheKey, pending.content);
    fileSavedContentCache.set(cacheKey, pending.content);
    fileEncodingCache.set(normalizeEditorCacheKey(pending.filePath, workspaceRoot), pending.encoding);
    const nextMetrics = cacheTextMetrics(cacheKey, pending.content);
    const nextLarge = createEditorPerformanceProfile(nextMetrics).isLargeFile;
    setEditorLargeMode(previous => previous === nextLarge ? previous : nextLarge);
    setFileContent(pending.content);
    setSavedContent(pending.content);
    setFileEncoding(pending.encoding);
    setIsDirty(false);
    setPendingDiskUpdate(null);
    if (viewMode === 'diff') setDiffRefreshToken(token => token + 1);
  };

  // 0. 语言运行态感知
  const languageId = useMemo(() => {
    if (!activeFile) return 'plaintext';
    // 基于扩展名探测语言类型
    const ext = activeFile.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'java': return 'java';
      case 'ts': case 'tsx': return 'typescript';
      case 'js': case 'jsx': return 'javascript';
      case 'py': return 'python';
      case 'yml': case 'yaml': return 'yaml';
      case 'json': return 'json';
      case 'html': return 'html';
      case 'css': return 'css';
      case 'xml': case 'pom': case 'svg': return 'xml';
      case 'md': case 'markdown': return 'markdown';
      case 'csv': case 'tsv': return 'plaintext';
      case 'pdf': return 'pdf';
      default: return 'plaintext';
    }
  }, [activeFile]);

  // 同步外部 mode 与当前文件对应的 viewMode
  useEffect(() => {
    const targetMode = resolveTargetViewMode(activeFile, mode);
    if (targetMode !== viewMode) {
      console.log(`[Editor] Switching mode for ${activeFile} from ${viewMode} to ${targetMode}`);
      setViewMode(targetMode);
    }
  }, [activeFile, mode, viewMode]);

  // Git loading, patch parsing and review indexes are computed by gitDiffWorker.
  // A sequence guard prevents an older scope/file response from replacing the current selection.
  useEffect(() => {
    if (!activeFile || viewMode !== 'diff') return;
    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    if (!effectiveRoot) return;
    const sequence = ++diffRequestSequenceRef.current;
    diffAnalysisSequenceRef.current += 1;
    const requestedFile = activeFile;
    setOriginalContent('');
    setReadonlyDiffContent('');
    setDiffBinary(false);
    setDiffTruncated(false);
    setDiffAnalysis(null);
    setActiveChangeIndex(0);
    setDiffActionError(null);
    void electronBridge.gitDiff({
      root: effectiveRoot,
      path: requestedFile,
      scope: diffScope,
      ...(diffScope === 'commit' && commitHash ? { commitHash } : {}),
      ...(latestGitRevisionRef.current ? { revision: latestGitRevisionRef.current } : {}),
    }).then((result: GitDiffResult) => {
      if (sequence !== diffRequestSequenceRef.current || activeFileRef.current !== requestedFile) return;
      setOriginalContent(result.original?.content || '');
      setReadonlyDiffContent(result.modified?.content || '');
      setDiffBinary(Boolean(result.binary));
      setDiffTruncated(Boolean(result.original?.truncated || result.modified?.truncated));
      setDiffAnalysis(result.analysis || null);
      setActiveChangeIndex(0);
    }).catch((error: unknown) => {
      if (sequence !== diffRequestSequenceRef.current || activeFileRef.current !== requestedFile) return;
      console.warn('[Editor] Git diff load failed:', error);
      setOriginalContent('');
      setReadonlyDiffContent('');
      setDiffAnalysis(null);
      setDiffActionError(error instanceof Error ? error.message : 'Git Diff 加载失败');
    });
    return () => {
      if (sequence === diffRequestSequenceRef.current) diffRequestSequenceRef.current += 1;
    };
  }, [activeFile, viewMode, diffScope, commitHash, workspaceRoot, diffRefreshToken]);

  // While the user edits, only the Worker recomputes the navigation index.
  // Monaco still owns its own visual diff Web Worker; no line-diff algorithm runs in React.
  useEffect(() => {
    if (!activeFile || viewMode !== 'diff' || !isWorkspaceDiff || diffBinary || diffActionPending || !diffAnalysisRef.current) return;
    if (fileContent.includes('[LOADING]') || fileContent.includes('[CRITICAL_ERROR]')) return;
    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    if (!effectiveRoot) return;
    const requestedFile = activeFile;
    const sequence = ++diffAnalysisSequenceRef.current;
    const timer = window.setTimeout(() => {
      void electronBridge.gitDiffCompute({
        workspaceRoot: effectiveRoot,
        operation: {
          type: 'analyze', path: requestedFile, original: originalContent,
          modified: fileContent, truncated: diffTruncated,
        },
      }).then((analysis: GitDiffAnalysis) => {
        if (sequence !== diffAnalysisSequenceRef.current || activeFileRef.current !== requestedFile) return;
        if (!isGitDiffAnalysis(analysis)) throw new Error('Git Diff Worker 返回了无效分析结果');
        setDiffAnalysis(analysis);
        setActiveChangeIndex(current => {
          const count = diffScope === 'conflict' && analysis.conflicts.length > 0
            ? analysis.conflicts.length : analysis.hunks.length;
          return Math.min(current, Math.max(0, count - 1));
        });
      }).catch((error: unknown) => {
        if (sequence !== diffAnalysisSequenceRef.current || activeFileRef.current !== requestedFile) return;
        setDiffActionError(error instanceof Error ? error.message : 'Git Diff 分析失败');
      });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [activeFile, viewMode, isWorkspaceDiff, diffBinary, diffActionPending, diffTruncated, fileContent, originalContent, workspaceRoot, diffScope]);

  const navigationItems = diffScope === 'conflict' && (diffAnalysis?.conflicts.length || 0) > 0
    ? diffAnalysis?.conflicts || []
    : diffAnalysis?.hunks || [];
  const activeHunk = diffScope !== 'conflict'
    ? diffAnalysis?.hunks[Math.min(activeChangeIndex, Math.max(0, diffAnalysis.hunks.length - 1))]
    : undefined;
  const activeConflict = diffScope === 'conflict'
    ? diffAnalysis?.conflicts[Math.min(activeChangeIndex, Math.max(0, diffAnalysis.conflicts.length - 1))]
    : undefined;

  const navigateChange = useCallback((direction: 'previous' | 'next') => {
    if (navigationItems.length === 0) return;
    const delta = direction === 'previous' ? -1 : 1;
    const nextIndex = (activeChangeIndex + delta + navigationItems.length) % navigationItems.length;
    const item = navigationItems[nextIndex];
    const line = Math.max(1, 'modifiedStart' in item ? item.modifiedStart : item.startLine);
    setActiveChangeIndex(nextIndex);
    const editor = diffEditorRef.current?.getModifiedEditor?.();
    editor?.revealLineInCenter?.(line);
    editor?.setPosition?.({ lineNumber: line, column: 1 });
    editor?.focus?.();
  }, [activeChangeIndex, navigationItems]);

  const navigateFile = useCallback((direction: 'previous' | 'next') => {
    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    if (!effectiveRoot || !activeFile) return;
    window.dispatchEvent(new CustomEvent('ui:git:navigate-file', {
      detail: { root: effectiveRoot, path: activeFile, scope: diffScope, direction, commitHash },
    }));
  }, [activeFile, commitHash, diffScope, workspaceRoot]);

  useEffect(() => {
    if (viewMode !== 'diff') return;
    const handleDiffNavigation = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.altKey || event.shiftKey || event.metaKey) return;
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        navigateChange(event.key === 'ArrowUp' ? 'previous' : 'next');
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        navigateFile(event.key === 'ArrowLeft' ? 'previous' : 'next');
      }
    };
    window.addEventListener('keydown', handleDiffNavigation, true);
    return () => window.removeEventListener('keydown', handleDiffNavigation, true);
  }, [navigateChange, navigateFile, viewMode]);

  const runDiffComputation = async (
    operation: (content: string) => Record<string, unknown>,
  ) => {
    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    const requestedFile = activeFile;
    const editor = diffEditorRef.current?.getModifiedEditor?.();
    const model = editor?.getModel?.();
    if (!effectiveRoot || !requestedFile || !editor || !model || isDiffReadOnly || !diffModelReady) return;
    const content = model.getValue();
    const sourceVersion = model.getAlternativeVersionId();
    // A manual mutation supersedes any debounced background analysis already in flight.
    diffAnalysisSequenceRef.current += 1;
    setDiffActionPending(true);
    setDiffActionError(null);
    try {
      const result = await electronBridge.gitDiffCompute({
        workspaceRoot: effectiveRoot,
        operation: operation(content),
      });
      if (activeFileRef.current !== requestedFile) return;
      if (model.getAlternativeVersionId() !== sourceVersion || model.getValue() !== content) {
        throw new Error('编辑内容已变化，请重新定位变更后再操作');
      }
      if (typeof result?.content !== 'string') throw new Error('Git Diff Worker 未返回合并内容');
      if (result.content !== content) {
        editor.pushUndoStop?.();
        editor.executeEdits('git-diff-worker', [{
          range: model.getFullModelRange(), text: result.content, forceMoveMarkers: true,
        }]);
        editor.pushUndoStop?.();
      }
      if (!isGitDiffAnalysis(result.analysis)) throw new Error('Git Diff Worker 未返回有效合并分析');
      setDiffAnalysis(result.analysis);
      setActiveChangeIndex(0);
    } catch (error) {
      if (activeFileRef.current === requestedFile) {
        setDiffActionError(error instanceof Error ? error.message : '变更合并失败');
      }
    } finally {
      if (isMountedRef.current) setDiffActionPending(false);
    }
  };

  useEffect(() => {
    const handleRevision = (event: Event) => {
      const detail = (event as CustomEvent).detail || {};
      if (detail.path && activeFileRef.current && !isSameFilePath(detail.path, activeFileRef.current, workspaceRoot)) return;
      if (typeof detail.revision === 'string') latestGitRevisionRef.current = detail.revision;
      if (viewMode === 'diff') setDiffRefreshToken((token) => token + 1);
    };
    window.addEventListener('ui:git:revision', handleRevision);
    return () => window.removeEventListener('ui:git:revision', handleRevision);
  }, [viewMode, workspaceRoot]);

  // Ordinary edits only invalidate the cache. Read the live model once when a
  // full-text consumer becomes visible; useLayoutEffect prevents a stale preview frame.
  useLayoutEffect(() => {
    if (!activeFile || !['preview', 'table', '3d', 'diff', 'svg'].includes(viewMode)) return;
    const model = monaco.editor.getModel(getFixedUri(activeFile, 'file'));
    if (!model) return;
    const latestContent = model.getValue();
    fileContentCache.set(normalizeEditorCacheKey(activeFile, workspaceRoot), latestContent);
    syncedFullContentRef.current = { filePath: activeFile, content: latestContent };
    setFileContent((current) => current === latestContent ? current : latestContent);
  }, [activeFile, viewMode]);

  useLayoutEffect(() => {
    // @monaco-editor/react disposes the view when the conditional layer unmounts.
    // Clear stale refs before passive file-loading effects run; TextModels stay alive.
    if (viewMode !== 'editor' && editorRef.current) {
      try {
        const state = editorRef.current.saveViewState();
        if (state && activeFileRef.current) editorViewStateCache.set(activeFileRef.current, state);
      } catch { /* the view may already be disposed */ }
      editorRef.current = null;
    }
    if (viewMode !== 'diff') diffEditorRef.current = null;
  }, [viewMode]);

  const handleToggleMarkdownView = () => {

    const nextMode = viewMode === 'preview' ? 'editor' : 'preview';
    if (activeFile) {
      fileViewModeCache.set(activeFile, nextMode);
    }
    setViewMode(nextMode);
  };

  const handleToggleCsvView = () => {
    const nextMode = viewMode === 'table' ? 'editor' : 'table';
    if (activeFile) {
      fileViewModeCache.set(activeFile, nextMode);
    }
    setViewMode(nextMode);
  };

  const handleToggle3dView = () => {
    const nextMode = viewMode === '3d' ? 'editor' : '3d';
    if (activeFile) {
      fileViewModeCache.set(activeFile, nextMode);
    }
    setViewMode(nextMode);
  };

  const handleToggleSvgView = () => {
    const nextMode = viewMode === 'svg' ? 'editor' : 'svg';
    if (activeFile) {
      fileViewModeCache.set(activeFile, nextMode);
    }
    setViewMode(nextMode);
  };

  // PDF 文件：加载二进制内容
  useEffect(() => {
    if (!activeFile || !isPdf) {
      setPdfBase64(null);
      setPdfError(null);
      return;
    }

    let cancelled = false;

    setPdfLoading(true);
    setPdfBase64(null);
    setPdfError(null);

    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    if (!effectiveRoot) {
      setPdfLoading(false);
      setPdfError('工作区根目录缺失，无法读取 PDF');
      return;
    }

    electronBridge.readFileBinary({ filePath: activeFile, root: effectiveRoot })
      .then((result: any) => {
        if (cancelled) return;
        if (result?.success && result.base64) {
          if (estimateBase64Bytes(result.base64) > OFFICE_PREVIEW_MAX_BYTES) {
            setPdfError(`PDF 超过 ${Math.round(OFFICE_PREVIEW_MAX_BYTES / 1024 / 1024)}MB 预览上限，已停止加载以避免主线程阻塞。`);
            return;
          }
          setPdfBase64(result.base64);
        } else {
          const message = result?.error || 'PDF 文件读取失败';
          setPdfError(message);
          console.error('[Editor] PDF read failed:', message);
        }
      })
      .catch((err: any) => {
        if (cancelled) return;
        const message = err?.message || String(err) || 'PDF 文件读取失败';
        setPdfError(message);
        console.error('[Editor] PDF read error:', err);
      })
      .finally(() => {
        if (!cancelled) setPdfLoading(false);
      });

    return () => { cancelled = true; };
  }, [activeFile, isPdf, workspaceRoot]);

  // Office 文档（docx/xlsx/pptx）：只读预览，按需读取二进制
  useEffect(() => {
    if (!activeFile || !isOffice) {
      setOfficeBase64(null);
      setOfficeError(null);
      setOfficeLoading(false);
      return;
    }

    let cancelled = false;
    setOfficeLoading(true);
    setOfficeBase64(null);
    setOfficeError(null);

    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    if (!effectiveRoot) {
      setOfficeLoading(false);
      setOfficeError('工作区根目录缺失，无法读取 Office 文档');
      return;
    }

    electronBridge.readFileBinary({ filePath: activeFile, root: effectiveRoot })
      .then((result: any) => {
        if (cancelled) return;
        if (result?.success && result.base64) {
          setOfficeBase64(result.base64);
        } else {
          const message = result?.error || 'Office 文档读取失败';
          setOfficeError(message);
          console.error('[Editor] Office read failed:', message);
        }
      })
      .catch((err: any) => {
        if (cancelled) return;
        const message = err?.message || String(err) || 'Office 文档读取失败';
        setOfficeError(message);
        console.error('[Editor] Office read error:', err);
      })
      .finally(() => {
        if (!cancelled) setOfficeLoading(false);
      });

    return () => { cancelled = true; };
  }, [activeFile, isOffice, workspaceRoot]);

  // 图片文件：加载二进制内容
  useEffect(() => {
    if (!activeFile || !isImage) {
      setImageBase64(null);
      setImageError(null);
      setImageMimeType('');
      return;
    }

    let cancelled = false;

    setImageLoading(true);
    setImageBase64(null);
    setImageError(null);

    const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
    if (!effectiveRoot) {
      setImageLoading(false);
      setImageError('工作区根目录缺失，无法读取图片');
      return;
    }

    electronBridge.readFileBinary({ filePath: activeFile, root: effectiveRoot })
      .then((result: any) => {
        if (cancelled) return;
        if (result?.success && result.base64) {
          if (estimateBase64Bytes(result.base64) > OFFICE_PREVIEW_MAX_BYTES) {
            setImageError(`图片超过 ${Math.round(OFFICE_PREVIEW_MAX_BYTES / 1024 / 1024)}MB 预览上限，已停止加载以避免主线程阻塞。`);
            return;
          }
          setImageBase64(result.base64);
          setImageMimeType(result.mimeType || '');
        } else {
          const message = result?.error || '图片文件读取失败';
          setImageError(message);
          console.error('[Editor] Image read failed:', message);
        }
      })
      .catch((err: any) => {
        if (cancelled) return;
        const message = err?.message || String(err) || '图片文件读取失败';
        setImageError(message);
        console.error('[Editor] Image read error:', err);
      })
      .finally(() => {
        if (!cancelled) setImageLoading(false);
      });

    return () => { cancelled = true; };
  }, [activeFile, isImage, workspaceRoot]);

  // 方案六：行业级“无感切换”架构 (Global Model + Fixed Editor Instance)
  // 此方案模拟 VS Code 内部逻辑：
  // 1. 编辑器组件 Key 固定，防止 React 卸载 DOM 导致 InstantiationService 销毁。
  // 2. 移除所有自动管理的 Props (path, value, original, modified)，改用 100% 手动 setModel。
  // 3. 模型托管在 Ref 中，异步清理，防止同步销毁引发的断言错误。

  const detachEditorModels = () => {
    if (editorRef.current) {
      const currentModel = editorRef.current.getModel();
      if (currentModel && activeFileRef.current) {
        const state = editorRef.current.saveViewState();
        if (state) {
          editorViewStateCache.set(activeFileRef.current, state);
        }
      }
      try { editorRef.current.setModel(null); } catch (e) { /* silent skip */ }
    }
    if (diffEditorRef.current) {
      try { diffEditorRef.current.setModel(null); } catch (e) { /* silent skip */ }
    }
  };

  const disposeModelsForPath = (targetPath: string) => {
    if (!targetPath) return;
    // Alternative version ids are scoped to a model instance, not a file path.
    fileSavedVersionCache.delete(normalizeEditorCacheKey(targetPath, workspaceRoot));
    fileTextMetricsCache.delete(normalizeEditorCacheKey(targetPath, workspaceRoot));
    monaco.editor.getModel(getFixedUri(targetPath, 'file'))?.dispose();
    monaco.editor.getModel(getFixedUri(targetPath, 'git-original'))?.dispose();
    monaco.editor.getModel(getFixedUri(targetPath, 'git-modified'))?.dispose();
  };

  const disposeAllEditorModels = () => {
    fileSavedVersionCache.clear();
    for (const model of monaco.editor.getModels()) {

      try { model.dispose(); } catch (e) { /* silent skip */ }
    }
  };

  // 方案九：收缴所有物理 Widget 的直接控制权，合并进 setupModels 闭包，不再通过 fileContent 触发副作用
  /* 
    2026.03 重构：已删除原来的 L262 附近的“兜底同步 Hook”：
    useEffect(() => { ... editor.setValue(fileContent) ... }, [editorReady, fileContent]);
    现在所有内容同步操作都通过 model.setValue 完全托管在 setupModels 的锁定周期内。
  */

  // 1. 内容初始化与同步 (对齐 4.1 节已写入物理感知的原则)
  useEffect(() => {
    if (!activeFile) {
        setFileContent('');
        setSavedContent('');
        return;
    }

    if (abortControllerRef.current) abortControllerRef.current.abort();

    if (isPdf || isRasterImage || is3dBinary || isOffice) {
      setFileContent('');
      setSavedContent('');
      setOriginalContent('');
      setIsDirty(false);
      return;
    }

    // 在切换目标文件前，保存前一个文件的光标/滚动位置（根据当前 Model 真实路径精准缓存）
    const previousFile = activeFileRef.current;
    if (previousFile && previousFile !== activeFile && editorRef.current) {
      const curModel = editorRef.current.getModel();
      const curModelPath = curModel?.uri.scheme === 'file' ? getMonacoModelFilePath(curModel.uri) : previousFile;

      const state = editorRef.current.saveViewState();
      if (state && curModelPath) {
        editorViewStateCache.set(curModelPath, state);
      }
    }
    const mainUri = getFixedUri(activeFile, 'file');
    const existingModel = monaco.editor.getModel(mainUri);
    const cacheKey = normalizeEditorCacheKey(activeFile, workspaceRoot);
    const cachedFromCache = fileContentCache.get(cacheKey);

    // ── 内存缓存快速恢复（0ms 无感秒切）──
    // 当文件此前已打开过（Model 或 Cache 存在），直接复用内存状态，绝不设置 [LOADING] 占位符，
    // 避免重复从磁盘拉取导致的白屏/黑屏闪烁，同时完整保留未保存的编辑内容与光标/撤销栈。
    // 编辑模式下已有 Model 是权威来源，无需 getValue() 复制大文件全文；
    // 只有预览/表格/Diff 等全文消费者才读取模型内容。
    if (existingModel) {
      const needsContent = viewMode !== 'editor';
      const synced = syncedFullContentRef.current;
      const syncedContent = needsContent && synced?.filePath === activeFile ? synced.content : null;
      const contentForUi = syncedContent
        ?? (needsContent ? existingModel.getValue() : (cachedFromCache ?? ''));
      const metrics = needsContent
        ? cacheTextMetrics(cacheKey, contentForUi)
        : readModelTextMetrics(existingModel, cacheKey);
      const nextLarge = createEditorPerformanceProfile(metrics).isLargeFile;
      setEditorLargeMode(previous => previous === nextLarge ? previous : nextLarge);

      const saved = fileSavedContentCache.get(cacheKey);
      const encoding = fileEncodingCache.get(cacheKey) || 'utf8';
      const savedVersion = fileSavedVersionCache.get(cacheKey);
      if (!needsContent && saved !== undefined && cachedFromCache !== undefined && cachedFromCache === saved && savedVersion === undefined) {
        fileSavedVersionCache.set(cacheKey, existingModel.getAlternativeVersionId());
      }
      setFileEncoding(encoding);
      setSavedContent(saved ?? (needsContent ? contentForUi : ''));
      setFileContent(contentForUi);
      if (savedVersion !== undefined) {
        setIsDirty(existingModel.getAlternativeVersionId() !== savedVersion);
      } else if (saved !== undefined) {
        setIsDirty(needsContent ? contentForUi !== saved : (cachedFromCache === undefined || cachedFromCache !== saved));
      } else {
        setIsDirty(false);
      }
      return;
    }

    if (cachedFromCache !== undefined) {
      const metrics = fileTextMetricsCache.get(cacheKey) ?? cacheTextMetrics(cacheKey, cachedFromCache);
      const nextLarge = createEditorPerformanceProfile(metrics).isLargeFile;
      setEditorLargeMode(previous => previous === nextLarge ? previous : nextLarge);
      const saved = fileSavedContentCache.get(cacheKey);
      const encoding = fileEncodingCache.get(cacheKey) || 'utf8';
      const isAtSavedContent = saved !== undefined && cachedFromCache === saved;
      setFileEncoding(encoding);
      setSavedContent(saved ?? '');
      setFileContent(cachedFromCache);
      setIsDirty(!isAtSavedContent);
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    const signal = controller.signal;

    const loadingPlaceholder = `/** \n * [LOADING] ${fileName}...\n * SYSTEM: 正在从服务器提取物理内容\n */`;
    setFileContent(loadingPlaceholder);

    const fetchContent = async () => {
      try {
          console.log(`[Editor] Fetching content for: ${activeFile}, mode: ${viewMode}`);
          
          const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
          if (!effectiveRoot) return;

          // ── JAR 内部文件：通过 readJarEntry 读取 ──
          if (isJarEntry && jarEntryInfo) {
            const jarResult = await electronBridge.readJarEntry({
              jarPath: jarEntryInfo.jarPath,
              entryPath: jarEntryInfo.entryPath,
              root: effectiveRoot,
            });

            if (signal.aborted || activeFileRef.current !== activeFile) {
              console.log(`[Editor] JAR fetch aborted or stale for ${activeFile}`);
              return;
            }

            if (!jarResult || !jarResult.success) {
              throw new Error(`[IO_FAILURE] JAR 条目读取失败: ${jarResult?.error || '无内容'}`);
            }

            console.log(`[Editor] JAR entry fetched for ${activeFile}, length: ${jarResult.content?.length || 0}`);
            const content = jarResult.content || '';
            const encoding = jarResult.encoding || 'utf8';
            const jarCacheKey = normalizeEditorCacheKey(activeFile, workspaceRoot);
            fileContentCache.set(jarCacheKey, content);
            fileSavedContentCache.set(jarCacheKey, content);
            fileEncodingCache.set(jarCacheKey, encoding);
            const jarMetrics = cacheTextMetrics(jarCacheKey, content);

            // 精准同步/创建对应 activeFile 的 Model
            const targetUri = getFixedUri(activeFile, 'file');
            let model = monaco.editor.getModel(targetUri);
            if (!model) {
              fileSavedVersionCache.delete(normalizeEditorCacheKey(activeFile, workspaceRoot));
              model = monaco.editor.createModel(content, languageId, targetUri);
            } else if (model.getValue() !== content) {

              model.setValue(content);
            }
            fileSavedVersionCache.set(normalizeEditorCacheKey(activeFile, workspaceRoot), model.getAlternativeVersionId());

            if (activeFileRef.current === activeFile) {

              setFileEncoding(encoding);
              setSavedContent(content);
              setIsDirty(false);
              setFileContent(content);
              const nextLarge = createEditorPerformanceProfile(jarMetrics).isLargeFile;
              setEditorLargeMode(previous => previous === nextLarge ? previous : nextLarge);
              if (editorRef.current && model && editorRef.current.getModel() !== model) {
                editorRef.current.setModel(model);
              }
            }
            return;
          }

          // 通过 IPC 直接读取本地文件
          const result = await electronBridge.readFile({
            filePath: activeFile,
            root: effectiveRoot,
          });

          if (signal.aborted || activeFileRef.current !== activeFile) {
            console.log(`[Editor] Fetching aborted or stale for ${activeFile}`);
            return;
          }

          // 空文件也属于合法内容（新建文件场景），仅当 success=false 或 content 非字符串时才视为失败
          if (!result || result.success === false || typeof result.content !== 'string') {
            throw new Error(`[IO_FAILURE] 文件读取失败 (IPC): ${result?.error || '无内容'}`);
          }

          console.log(`[Editor] Content fetched (IPC) for ${activeFile}, length: ${result.content.length}`);
          const content = result.content;
          const encoding = result.encoding || 'utf8';
          const fetchCacheKey = normalizeEditorCacheKey(activeFile, workspaceRoot);
          fileContentCache.set(fetchCacheKey, content);
          fileSavedContentCache.set(fetchCacheKey, content);
          fileEncodingCache.set(fetchCacheKey, encoding);
          const fetchMetrics = cacheTextMetrics(fetchCacheKey, content);

          // 精准同步/创建对应 activeFile 的 Model
          const targetUri = getFixedUri(activeFile, 'file');
          let model = monaco.editor.getModel(targetUri);
          if (!model) {
            fileSavedVersionCache.delete(normalizeEditorCacheKey(activeFile, workspaceRoot));
            model = monaco.editor.createModel(content, languageId, targetUri);
          } else if (model.getValue() !== content) {
            model.setValue(content);
          }
          fileSavedVersionCache.set(normalizeEditorCacheKey(activeFile, workspaceRoot), model.getAlternativeVersionId());

          if (activeFileRef.current === activeFile) {
            setFileEncoding(encoding);
            setSavedContent(content);
            setIsDirty(false);
            setFileContent(content);
            const nextLarge = createEditorPerformanceProfile(fetchMetrics).isLargeFile;
            setEditorLargeMode(previous => previous === nextLarge ? previous : nextLarge);
            if (editorRef.current && model && editorRef.current.getModel() !== model) {
              editorRef.current.setModel(model);
            }
          }

          // Diff original/modified snapshots are loaded by the scoped Git effect above.

      } catch (err: any) {
          console.error('[Editor] Initial load failed:', err);
          if (activeFileRef.current !== activeFile) return;

          const detail = String(err.message || '未知连接错误');
          const isDeleted = /STATUS:\s*404|File not found|ENOENT/i.test(detail);
          
          const errorDisplay = isDeleted ? `/** [DELETED_FILE] ${activeFile} */` : `/** [CRITICAL_ERROR] ${activeFile} \n DETAIL: ${detail} */`;
          setSavedContent(errorDisplay);
          setIsDirty(false);
          setFileContent(errorDisplay);
      }
    };

    fetchContent();

    return () => {
      controller.abort();
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    };
  }, [activeFile, fileName, isPdf, isRasterImage, is3dBinary, viewMode, workspaceRoot, languageId]);

  // 监听 Tab 关闭事件，释放被关闭文件的模型与缓存（防内存泄漏）
  useEffect(() => {
    const handleFileClosed = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      const closedPath = detail?.filePath;
      if (!closedPath) return;
      disposeModelsForPath(closedPath);
      cancelFileDiagnostics(closedPath);
      editorViewStateCache.delete(closedPath);
      fileContentCache.delete(normalizeEditorCacheKey(closedPath, workspaceRoot));
      fileSavedContentCache.delete(normalizeEditorCacheKey(closedPath, workspaceRoot));
      fileSavedVersionCache.delete(normalizeEditorCacheKey(closedPath, workspaceRoot));
      fileTextMetricsCache.delete(normalizeEditorCacheKey(closedPath, workspaceRoot));
      fileEncodingCache.delete(normalizeEditorCacheKey(closedPath, workspaceRoot));

      fileViewModeCache.delete(closedPath);
    };
    window.addEventListener('ui:file:close', handleFileClosed);
    return () => window.removeEventListener('ui:file:close', handleFileClosed);
  }, [cancelFileDiagnostics]);

  // 3. 语义热键与配置同步 (对齐 20.0 节)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
        // 全局调用链快捷键 (Section 3.1 & 38.3)
        if (e.ctrlKey && e.key === 'h') {
            e.preventDefault();
            const pos = editorRef.current?.getPosition();
            if (pos) {
                console.log(`[Action] Call hierarchy at ${activeFileRef.current}:${pos.lineNumber}`);
            }
        }

        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && isEditorTextFocused()) {
          e.preventDefault();
          handleSaveFile();
        }

        // Markdown 预览模式下快捷键 Ctrl+F 转发至预览查找组件
        if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F') && viewMode === 'preview') {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent('ui:markdown:find'));
        }

        if (
          e.key === 'Backspace' &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          isEditorAreaFocused()
        ) {
          const target = e.target as HTMLElement | null;
          const isNativeEditable = !!target && (
            target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement ||
            target.isContentEditable
          );

          // 规避浏览器 Backspace 默认回退导致的焦点丢失；若当前不在可编辑文本节点，强制回焦 Monaco。
          if (!isNativeEditable) {
            e.preventDefault();
            if (viewMode === 'diff') {
              diffEditorRef.current?.getModifiedEditor?.()?.focus?.();
            } else {
              editorRef.current?.focus?.();
            }
          }
        }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [handleSaveFile, isLocked, savedContent, viewMode, isSaving, fileContent, activeFile, workspaceRoot, fileEncoding]);

  // 4. 实时补全集成 (对齐 4.5 节)
  useInlineCompletions({
    editor: editorRef.current,
    debounce: 400,
    providerId: LOCKED_PROVIDER,
    modelId: LOCKED_MODEL
  });

  // 手动控制内容同步与模型绑定
  useEffect(() => {
    if (!activeFile || !editorReady) return;
    const targetFile = activeFile;
    // 绑定身份（文件 + 模式 + diff 范围）没变时不要重置 ready：
    // 内容刷新会重复触发本 effect，旧实现每次都先置 false，
    // 导致「还原此块 / 上一处变更 / 下一处变更」在每帧内短暂变灰、点击无效。
    const bindingKey = `${targetFile}\u0000${viewMode}\u0000${diffScope}`;
    if (diffBindingKeyRef.current !== bindingKey) {
      setDiffModelReady(false);
    }

    const mainUri = getFixedUri(targetFile, 'file');
    const originalUri = getFixedUri(targetFile, 'git-original');
    const modifiedUri = getFixedUri(targetFile, 'git-modified');

    const setupModels = () => {
      if (modelLockRef.current) return;
      modelLockRef.current = true;

      // 1. 获取或创建属于当前 targetFile 的 mainModel
      const cachedContent = fileContentCache.get(normalizeEditorCacheKey(targetFile, workspaceRoot));
      const initialText = cachedContent !== undefined ? cachedContent : fileContent;
      let mainModel = monaco.editor.getModel(mainUri);
      if (!mainModel) {
        mainModel = monaco.editor.createModel(initialText, languageId, mainUri);
      }

      // 差异模型会复制整份文件内容，仅在 diff 模式创建，避免普通预览额外占用内存。
      let originalModel = viewMode === 'diff' ? monaco.editor.getModel(originalUri) : null;
      let modifiedModel = viewMode === 'diff' ? monaco.editor.getModel(modifiedUri) : null;
      if (viewMode === 'diff') {
        if (!originalModel) {
          originalModel = monaco.editor.createModel(originalContent, languageId, originalUri);
        } else if (originalModel.getValue() !== originalContent) {
          originalModel.setValue(originalContent);
        }

        if (isWorkspaceDiff) {
          // Worktree/untracked/conflict edit the real file model, preserving undo and dirty state.
          if (modifiedModel && modifiedModel !== mainModel) {
            modifiedModel.dispose();
          }
          modifiedModel = mainModel;
        } else {
          // Staged/commit snapshots are immutable copies and never replace the workspace model.
          const modContent = readonlyDiffContent;
          if (!modifiedModel || modifiedModel === mainModel) {
            modifiedModel = monaco.editor.createModel(modContent, languageId, modifiedUri);
          } else if (modifiedModel.getValue() !== modContent) {
            modifiedModel.setValue(modContent);
          }
        }
      }

      // 3. 方案十三：帧对齐绑定 + 绝对应对隔离
      // 使用 requestAnimationFrame 将 setModel 彻底推入下一帧，
      // 确保 React VDOM 所有的物理切换（Editor/Diff 显示隐藏）已在硬件层面渲染完成。
      if (modelBindRafRef.current) {
        cancelAnimationFrame(modelBindRafRef.current);
      }

      modelBindRafRef.current = requestAnimationFrame(() => {
        modelBindRafRef.current = null;
        // 增加 Final Guard: 如果在等待帧的过程中 activeFile 已经变了，放弃本次绑定
        if (!isMountedRef.current || activeFileRef.current !== targetFile) {
          modelLockRef.current = false;
          return;
        }

        try {
          if (viewMode !== 'diff') {
            diffBindingKeyRef.current = null;
            if (diffEditorRef.current?.getModel()) {
              diffEditorRef.current.setModel(null);
            }
            monaco.editor.getModel(originalUri)?.dispose();
            monaco.editor.getModel(modifiedUri)?.dispose();
          }

          if (viewMode === 'editor' && editorRef.current && mainModel) {
            if (editorRef.current.getModel() !== mainModel) {
              editorRef.current.setModel(mainModel);
            }
            // 恢复上次关闭/切换前的光标和滚动位置
            const savedState = editorViewStateCache.get(targetFile);
            if (savedState && editorRef.current) {
              try {
                editorRef.current.restoreViewState(savedState as monaco.editor.ICodeEditorViewState);
                editorRef.current.focus();
              } catch (e) {
                // 如果内容发生了根本变化（如行数大幅增减），恢复可能失败，清除过期缓存
                editorViewStateCache.delete(targetFile);
              }
            }
          } else if (viewMode === 'diff' && diffEditorRef.current && originalModel && modifiedModel) {
            // 从 editor 切到 diff 模式前保存当前光标位置
            if (viewMode !== lastModeRef.current && editorRef.current) {
               const editorState = editorRef.current.saveViewState();
               if (editorState) editorViewStateCache.set(targetFile, editorState);
            }
            diffEditorRef.current.setModel({ original: originalModel, modified: modifiedModel });
            setDiffModelReady(true);
            diffBindingKeyRef.current = bindingKey;
          } else {
            // 进入非编辑模式（preview/pdf/image/table 等）前保存当前光标位置
            if (viewMode !== lastModeRef.current && editorRef.current && editorRef.current.getModel()) {
               const editorState = editorRef.current.saveViewState();
               if (editorState) {
                 const curModel = editorRef.current.getModel();
                 const curPath = curModel?.uri.scheme === 'file' ? curModel.uri.path.replace(/^\/+/, '') : targetFile;
                 if (curPath) editorViewStateCache.set(curPath, editorState);
               }
            }
          }
          lastModeRef.current = viewMode;
          if (mainModel && (viewMode === 'editor' || isWorkspaceDiff)) {
            scheduleDiagnostics(mainModel, targetFile);
          }
        } catch (err: any) {
          // 彻底对冲 Canceled 报错，这是常规的 Monaco 任务取消信号
          const isCancel = err?.message?.includes('Canceled') || err?.name === 'Canceled';
          if (!isCancel) {
            console.error('[Editor] Fatal setModel Error:', err);
          }
        } finally {
          modelLockRef.current = false;
        }
      });
    };

    setupModels();

    return () => {
      if (modelBindRafRef.current) {
        cancelAnimationFrame(modelBindRafRef.current);
        modelBindRafRef.current = null;
        modelLockRef.current = false;
      }
    };
  }, [activeFile, viewMode, originalContent, readonlyDiffContent, diffScope, editorReady, languageId, editorInstanceKey, scheduleDiagnostics]);

  // 1. 内容初始化与同步 (对齐 4.1 节已写入物理感知的原则)
  useEffect(() => {
    const handleWsMessage = async (e: any) => {
        const { type } = e.detail || {};
        if (type === 'editor:lock') {
            // ... 处理锁定
        }
    };

    window.addEventListener(GATEWAY_EVENT, handleWsMessage);
    
    return () => {
        window.removeEventListener(GATEWAY_EVENT, handleWsMessage);
    };
  }, [isLocked]);

  // Agent 文件写入后自动刷新编辑器内容（全量模型与缓存同步）
  useEffect(() => {
    const handleFileChanged = async (e: Event) => {
      const detail = (e as CustomEvent).detail;
      // 兼容相对 path 与绝对 absolutePath（服务端 tool/result 注解同时携带两者）
      if (!detail?.path && !detail?.absolutePath) return;
      const effectiveRoot = workspaceRoot || new URLSearchParams(window.location.search).get('root');
      if (!effectiveRoot) return;

      const targetPath = String(detail.absolutePath || detail.path || '');
      if (!targetPath) return;

      // 同一文件连续变更时，只允许最新一次读取结果落地；切换工作区后旧请求也不得写入。
      const requestSeq = (fileChangeRequestRef.current.get(targetPath) || 0) + 1;
      fileChangeRequestRef.current.set(targetPath, requestSeq);
      const requestWorkspaceRoot = effectiveRoot;

      console.log(`[Editor] File changed by agent: ${targetPath}, reloading content...`);
      try {
        const result = await electronBridge.readFile({
          filePath: targetPath,
          root: effectiveRoot,
        });
        if (
          workspaceRootRef.current !== requestWorkspaceRoot
          || fileChangeRequestRef.current.get(targetPath) !== requestSeq
        ) return;

        // 处理文件被物理删除场景
        if (!result || result.success === false) {
          const errMsg = String(result?.error || '');
          if (/File not found|ENOENT/i.test(errMsg)) {
            // 清理缓存
            for (const key of Array.from(fileContentCache.keys())) {
              if (isSameFilePath(key, targetPath, effectiveRoot)) {
                fileContentCache.delete(key);
                fileSavedContentCache.delete(key);
                fileSavedVersionCache.delete(key);
                fileEncodingCache.delete(normalizeEditorCacheKey(key, effectiveRoot));

                editorViewStateCache.delete(key);
              }
            }
            // 同步已存在的模型（有未保存修改的缓冲区保留用户输入，不能覆盖成删除标记）
            const activeModel = editorRef.current?.getModel() ?? null;
            let activeBufferDirty = false;
            for (const model of monaco.editor.getModels()) {
              if (model.uri.scheme !== 'file') continue;
              const modelPath = getMonacoModelFilePath(model.uri);
              if (!isSameFilePath(modelPath, targetPath, effectiveRoot)) continue;
              if (isMonacoModelDirtyAgainstSaved(modelPath, model, effectiveRoot)) {
                if (model === activeModel) activeBufferDirty = true;
                continue;
              }
              model.setValue(`/** [DELETED_FILE] ${targetPath} */`);
            }
            if (!activeBufferDirty && isSameFilePath(activeFileRef.current || '', targetPath, effectiveRoot)) {
              setFileContent(`/** [DELETED_FILE] ${targetPath} */`);
              setSavedContent(`/** [DELETED_FILE] ${targetPath} */`);
              setIsDirty(false);
            }
          }
          return;
        }

        if (typeof result.content !== 'string') return;
        const newContent = result.content;
        const encoding = result.encoding || 'utf8';

        // 0. 先判定哪些打开中的缓冲区有未保存修改。这些模型的缓存在下面全部跳过：
        //    否则切换 Tab / 计算 dirty 时会读到磁盘内容，用户输入仍然会被间接丢弃。
        const matchingModels: Array<{ modelPath: string; model: monaco.editor.ITextModel }> = [];
        const dirtyPaths: string[] = [];
        for (const model of monaco.editor.getModels()) {
          if (model.uri.scheme !== 'file') continue;
          const modelPath = getMonacoModelFilePath(model.uri);
          if (!isSameFilePath(modelPath, targetPath, effectiveRoot)) continue;
          matchingModels.push({ modelPath, model });
          if (isMonacoModelDirtyAgainstSaved(modelPath, model, effectiveRoot)) dirtyPaths.push(modelPath);
        }
        const isDirtyPath = (candidate: string) => dirtyPaths.some(path => isSameFilePath(path, candidate, effectiveRoot));

        // 1. 同步更新所有匹配的内存缓存项（无论是相对路径、绝对路径还是不同斜杠格式）
        for (const key of Array.from(fileContentCache.keys())) {
          if (isSameFilePath(key, targetPath, effectiveRoot) && !isDirtyPath(key)) {
            fileContentCache.set(key, newContent);
            fileSavedContentCache.set(key, newContent);
            fileEncodingCache.set(normalizeEditorCacheKey(key, effectiveRoot), encoding);
          }
        }
        if (detail.path && !isDirtyPath(String(detail.path))) {
          fileContentCache.set(normalizeEditorCacheKey(detail.path, effectiveRoot), newContent);
          fileSavedContentCache.set(normalizeEditorCacheKey(detail.path, effectiveRoot), newContent);
          fileEncodingCache.set(normalizeEditorCacheKey(String(detail.path), effectiveRoot), encoding);
        }
        if (detail.absolutePath && !isDirtyPath(String(detail.absolutePath))) {
          fileContentCache.set(normalizeEditorCacheKey(detail.absolutePath, effectiveRoot), newContent);
          fileSavedContentCache.set(normalizeEditorCacheKey(detail.absolutePath, effectiveRoot), newContent);
          fileEncodingCache.set(normalizeEditorCacheKey(String(detail.absolutePath), effectiveRoot), encoding);
        }
        if (activeFileRef.current && isSameFilePath(activeFileRef.current, targetPath, effectiveRoot) && !isDirtyPath(activeFileRef.current)) {
          fileContentCache.set(normalizeEditorCacheKey(activeFileRef.current, effectiveRoot), newContent);
          fileSavedContentCache.set(normalizeEditorCacheKey(activeFileRef.current, effectiveRoot), newContent);
          fileEncodingCache.set(normalizeEditorCacheKey(activeFileRef.current, effectiveRoot), encoding);
        }

        // 2. 同步更新所有已存在的 Monaco 模型（覆盖当前激活和后台已打开的 Tab）
        //    有未保存修改的缓冲区必须保留用户输入：磁盘内容暂存为「待重新加载」，
        //    否则用户的编辑会被 Agent/外部进程的写入静默覆盖（数据丢失）。
        const dirtyPending: { filePath: string; content: string; encoding: string }[] = [];
        for (const { modelPath, model } of matchingModels) {
          if (isDirtyPath(modelPath)) {
            dirtyPending.push({ filePath: modelPath, content: newContent, encoding });
            continue;
          }
          if (model.getValue() !== newContent) {
            model.setValue(newContent);
          }
          fileSavedVersionCache.set(normalizeEditorCacheKey(modelPath, effectiveRoot), model.getAlternativeVersionId());
        }

        // 3. 若变更的文件为当前正处于激活状态的文件，立即更新 React 状态与视图
        const currentActive = activeFileRef.current || '';
        const activeIsDirty = dirtyPending.some(item => isSameFilePath(item.filePath, currentActive, effectiveRoot));
        if (activeIsDirty) {
          setPendingDiskUpdate(dirtyPending.find(item => isSameFilePath(item.filePath, currentActive, effectiveRoot)) || null);
          return;
        }
        if (isSameFilePath(currentActive, targetPath, effectiveRoot)) {
          // 确保当前编辑器绑定的模型内容最新
          const currentEditorModel = editorRef.current?.getModel();
          if (currentEditorModel && currentEditorModel.getValue() !== newContent) {
            currentEditorModel.setValue(newContent);
          }
          if (currentEditorModel) {
            fileSavedVersionCache.set(normalizeEditorCacheKey(currentActive, effectiveRoot), currentEditorModel.getAlternativeVersionId());
          }

          setFileEncoding(encoding);

          setSavedContent(newContent);
          setIsDirty(false);
          setFileContent(newContent);
          const activeMetrics = cacheTextMetrics(normalizeEditorCacheKey(currentActive, effectiveRoot), newContent);
          const nextLarge = createEditorPerformanceProfile(activeMetrics).isLargeFile;
          setEditorLargeMode(previous => previous === nextLarge ? previous : nextLarge);
          setPendingDiskUpdate(null);

          if (viewMode === 'diff') setDiffRefreshToken((token) => token + 1);
        }
      } catch (err) {
        console.warn('[Editor] Failed to reload file after agent change:', err);
      }
    };

    window.addEventListener('ui:file:changed', handleFileChanged);
    return () => window.removeEventListener('ui:file:changed', handleFileChanged);
  }, [workspaceRoot, viewMode]);

  // 监听 Problems 面板的行跳转请求
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!detail?.line || !editorRef.current) return;
      const targetFile = detail.filePath?.replace(/\\/g, '/');
      const currentFile = activeFileRef.current?.replace(/\\/g, '/');
      if (targetFile !== currentFile) return;
      try {
        const line = Math.max(1, Number(detail.line) || 1);
        const column = Math.max(1, Number(detail.column) || 1);
        editorRef.current.revealLineInCenter(line);
        editorRef.current.setPosition({ lineNumber: line, column });
        editorRef.current.focus();
      } catch {
        // 编辑器可能尚未就绪，静默忽略
      }
    };
    window.addEventListener('ui:file:open', handler);
    return () => window.removeEventListener('ui:file:open', handler);
  }, []);

  const handleMainModelContentChange = (
    event: { isFlush: boolean },
    model: monaco.editor.ITextModel,
  ) => {
    const modelUriPath = getMonacoModelFilePath(model.uri);
    if (!modelUriPath) return;
    scheduleDiagnostics(model, modelUriPath);
    const cacheKey = normalizeEditorCacheKey(modelUriPath, workspaceRoot);
    const savedVersion = fileSavedVersionCache.get(cacheKey);
    const current = readContentAfterModelChange(
      event,
      savedVersion !== undefined,
      () => model.getValue(),
    );
    if (current === undefined) fileContentCache.delete(cacheKey);
    else fileContentCache.set(cacheKey, current);

    if (isSameFilePath(modelUriPath, activeFileRef.current, workspaceRoot)) {
      // 普通按键不读取全文；真实 Monaco 模型用 O(1) 的长度/行数接口维护大文件分级。
      const metrics = current !== undefined
        ? cacheTextMetrics(cacheKey, current)
        : readModelTextMetrics(model, cacheKey);
      const nextLarge = createEditorPerformanceProfile(metrics).isLargeFile;
      setEditorLargeMode(previous => previous === nextLarge ? previous : nextLarge);
      if (current !== undefined) setFileContent(current);
      if (savedVersion !== undefined) {
        setIsDirty(isModelDirtyAtSavedVersion(model.getAlternativeVersionId(), savedVersion));
      } else {
        const saved = fileSavedContentCache.get(cacheKey);
        setIsDirty(saved === undefined || current !== saved);
      }
    }
  };

  const handleDiffEditorDidMount = (diffEditor: monaco.editor.IStandaloneDiffEditor) => {
    diffEditorRef.current = diffEditor;
    const modifiedEditor = diffEditor.getModifiedEditor();
    modifiedEditor.onDidChangeModelContent((event) => {
      const model = modifiedEditor.getModel();
      if (model?.uri.scheme === 'file') handleMainModelContentChange(event, model);
    });
    modifiedEditor.onDidChangeCursorSelection?.((event) => {
      const line = event.selection.positionLineNumber;
      const analysis = diffAnalysisRef.current;
      if (!analysis) return;
      const items = diffScope === 'conflict' && analysis.conflicts.length > 0
        ? analysis.conflicts : analysis.hunks;
      const index = items.findIndex(item => {
        const start = 'modifiedStart' in item ? item.modifiedStart : item.startLine;
        const end = 'modifiedEnd' in item ? item.modifiedEnd : item.endLine;
        return line >= Math.max(1, start) && line <= Math.max(start, end);
      });
      if (index >= 0) setActiveChangeIndex(index);
    });
    modifiedEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      void saveFileRef.current();
    });
    setEditorReady(true);
  };

  const handleEditorDidMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    setEditorReady(true);
    (window as any).monaco = monaco;
    (window as any).editor = editor;
    console.log('[Editor] onMount: monaco & editor attached to window for debugging');

    // 关键补齐：拦截 Monaco 的跳转逻辑，实现跨文件导航 (对齐 3.1 节集成)
    const editorService = (editor as any)._codeEditorService;
    if (editorService) {
        console.log('[Editor] found _codeEditorService, overriding openCodeEditor');
        const originalOpenCodeEditor = editorService.openCodeEditor.bind(editorService);
        editorService.openCodeEditor = async (input: any, source: any, sideBySide: any) => {
            console.log('[Navigation Intercepted] Monaco openCodeEditor parameters:', { 
                resource: input.resource?.toString(),
                selection: input.options?.selection,
                path: input.resource?.path
            });
            
            if (input.resource && input.resource.path) {
                // uri.path 是 URL 编码形式（如 /d%3A/ws/a.ts），不解码会在 Windows 打开错误路径。
                let rawPath = decodeURIComponent(input.resource.path);
                let normalizedPath = rawPath.replace(/\\/g, '/');
                
                // 工业级修复：处理各种路径格式 (对齐 33.1 & 30.0 节)
                let cleanPath = '';
                if (normalizedPath.startsWith('/workspace/')) {
                    cleanPath = normalizedPath.substring(11);
                    console.log(`[Navigation] Recognized /workspace/ prefix, stripped to: ${cleanPath}`);
                } else if (normalizedPath.includes('test-project-java-nav')) {
                    // 处理可能出现的 host 绝对路径 (回退机制)
                    const marker = 'test-project-java-nav/';
                    const index = normalizedPath.indexOf(marker);
                    cleanPath = normalizedPath.substring(index + marker.length);
                    console.log(`[Navigation] Recognized project root marker in host path, stripped to: ${cleanPath}`);
                } else {
                    // 默认移除领先的斜杠并尝试作为相对路径
                    cleanPath = normalizedPath.startsWith('/') ? normalizedPath.substring(1) : normalizedPath;
                    console.log(`[Navigation] Fallback mapping, stripped leading slash: ${cleanPath}`);
                }
                
                console.log(`[Navigation] Final mapped relative path: ${cleanPath}, dispatching ui:file:select`);
                window.dispatchEvent(new CustomEvent('ui:file:select', { detail: cleanPath }));
                return editor; 
            }
            return originalOpenCodeEditor(input, source, sideBySide);
        };
    } else {
        console.error('[Editor] _codeEditorService not found on editor instance');
    }

    // ── Markdown 文件链接提供器（2026.08：编辑模式下 Ctrl+悬停显示超链接手势、Ctrl+点击打开文件） ──
    // Monaco 默认仅检测 http(s)/mailto 等 URL；对于 `[text](docs/user/guide/python-sdk.md)` 这类
    // 工作区相对链接，需要自定义 LinkProvider 提供 range + file:// URI 才能被识别。
    // 完整链路：检测到链接（下划线）→ Ctrl/Cmd+悬停显示手型光标（isEnabled 检查 hasTriggerModifier）
    // → Ctrl/Cmd+点击 → LinkDetector.openLinkOccurrence → openerService.open(file://uri)
    // → EditorOpener → _codeEditorService.openCodeEditor（上方已重写）→ ui:file:select → 打开文件。
    if (markdownLinkProviderRef.current) {
        markdownLinkProviderRef.current.dispose();
        markdownLinkProviderRef.current = null;
    }
    try {
        markdownLinkProviderRef.current = monaco.languages.registerLinkProvider('markdown', {
            provideLinks: (model) => {
                const content = model.getValue();
                // 从模型 URI 推导当前 MD 文件的工作区相对路径（用于解析 ./ 与 ../）
                const rawUriPath = model.uri?.scheme === 'file'
                    ? String(model.uri.path || '').replace(/^\/+/, '')
                    : '';
                // 归一化：若模型 URI 携带工作区绝对前缀（如 D:/web-ide-agent/docs/x.md），
                // 裁剪为工作区相对路径，保证候选路径均为工作区相对形态
                const rootNorm = String(workspaceRoot || '')
                    .replace(/\\/g, '/')
                    .replace(/\/+$/, '')
                    .toLowerCase();
                const uriNorm = rawUriPath.replace(/\\/g, '/');
                const sourceFilePath =
                    rootNorm && uriNorm.toLowerCase().startsWith(rootNorm + '/')
                        ? uriNorm.slice(rootNorm.length + 1)
                        : uriNorm;
                const links: monaco.languages.ILink[] = [];
                // 匹配 [text](url) 与 ![alt](url)（URL 不含空格/换行；忽略 title 语法）
                const linkRegex = /\[([^\]]*)\]\(([^)\s]+)\)/g;
                let m: RegExpExecArray | null;
                while ((m = linkRegex.exec(content)) !== null) {
                    const rawUrl = (m[2] || '').trim();
                    if (!rawUrl || rawUrl.startsWith('#')) continue; // 空链接 / 锚点
                    if (/^(https?:|mailto:|tel:)/i.test(rawUrl)) continue; // 外部协议走默认行为
                    // URL 在内容中的偏移：'[' + text + '](' 之后
                    const urlStart = m.index + (m[1]?.length || 0) + 3;
                    const urlEnd = urlStart + rawUrl.length;
                    // 候选路径：标准 Markdown（MD 目录相对）优先，工作区根相对兜底
                    const candidates = resolveMarkdownLinkCandidates(rawUrl, sourceFilePath);
                    if (candidates.length === 0) continue;
                    const start = model.getPositionAt(urlStart);
                    const end = model.getPositionAt(urlEnd);
                    // ILink 没有 resolve 字段，Monaco 只在 link.url 为空时调用 provider.resolveLink。
                    // 通过私有扩展字段把候选路径挂在 link 对象上，点击时做存在性校验（无共享 Map 竞态）
                    const link = {
                        range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column),
                        // 不提供 url：由 resolveLink 在校验后生成 file:// URI
                        tooltip: `打开文件: ${candidates[0]}`,
                        _mdLinkCandidates: candidates,
                    } as monaco.languages.ILink & { _mdLinkCandidates?: string[] };
                    links.push(link);
                }
                return { links };
            },
            resolveLink: async (link) => {
                const candidates = (link as monaco.languages.ILink & { _mdLinkCandidates?: string[] })
                    ._mdLinkCandidates || [];
                const fallbackPath = String(link.tooltip || '').replace(/^打开文件:\s*/, '');
                const toFileUri = (p: string) =>
                    monaco.Uri.parse(`file:///${p.replace(/\\/g, '/')}`);
                if (candidates.length === 0) {
                    return { ...link, url: toFileUri(fallbackPath) };
                }
                // 点击时按候选顺序做存在性校验：优先标准 Markdown 语义，
                // 不存在时回退工作区根相对路径，修复「图片相对链接无法跳转」问题
                let chosen = candidates[0];
                try {
                    for (const candidate of candidates) {
                        const res = await electronBridge.fileExists({
                            filePath: candidate,
                            root: workspaceRoot || undefined,
                        });
                        if (res?.success && res.exists) {
                            chosen = candidate;
                            break;
                        }
                    }
                } catch (err) {
                    console.warn('[Editor] markdown link existence check failed:', err);
                }
                return { ...link, url: toFileUri(chosen) };
            },
        });
        console.log('[Editor] markdown link provider registered (Ctrl+hover → hand cursor, Ctrl+click → open file)');
    } catch (err) {
        console.warn('[Editor] markdown link provider registration failed:', err);
    }

    // 监听选择变更
    editor.onDidChangeCursorSelection((e) => {

      // 判断是否有实际的文本选中（非零宽光标）
      const sel = e.selection;
      const hasSelection = sel.startLineNumber !== sel.endLineNumber || sel.startColumn !== sel.endColumn;
      const MAX_SELECTION_CHARS = 5000;
      const snapshot = hasSelection
        ? readSelectionSnapshot(
            editor.getModel(),
            sel,
            MAX_SELECTION_CHARS,
            (startLineNumber, startColumn, endLineNumber, endColumn) =>
              new monaco.Range(startLineNumber, startColumn, endLineNumber, endColumn),
          )
        : { text: '', totalChars: 0, truncated: false };
      const selectedText = snapshot.truncated
          ? snapshot.text + `\n...(选中内容过长，已截断前 ${MAX_SELECTION_CHARS} 字符，原始共 ${snapshot.totalChars} 字符)`
          : snapshot.text;

      window.dispatchEvent(new CustomEvent('ui:cursor:update', {
        detail: {
            line: sel.positionLineNumber,
            column: sel.positionColumn,
            totalLines: editor.getModel()?.getLineCount() || 0,
            selection: snapshot.totalChars,
            // 选中行列区间与文本内容（用于附加到用户指令）
            hasSelection,
            startLine: sel.startLineNumber,
            startColumn: sel.startColumn,
            endLine: sel.endLineNumber,
            endColumn: sel.endColumn,
            selectedText,
        }
      }));
    });

    editor.onDidFocusEditorText(() => {
      // 编辑器聚焦（桌面应用模式无需推送上下文）
    });

    editor.onDidChangeModelContent((event) => {
      const model = editor.getModel();
      if (model) handleMainModelContentChange(event, model);
    });


    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      void saveFileRef.current();
    });

    // 显式绑定 Ctrl+F / Cmd+F → 打开查找组件（2026.08 修复：Ctrl+F 查找失效）
    // 兜底：即使 Monaco 默认键位因环境 / 其他插件被覆盖或丢失，也保证查找可用。
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyF, () => {
      const findAction = editor.getAction('actions.find');
      if (findAction) {
        void findAction.run();
      }
    });

    // 自愈重挂载 / 编辑器实例重建后，立即把当前文件模型绑定到新实例，
    // 保证内容显示与 Ctrl+F 立即可用（不依赖 setupModels 的 RAF 时序，
    // 修复 2026.08 发现的"重挂载后模型未绑定、编辑器空白"问题）。
    try {
      const bindPath = activeFileRef.current;
      if (bindPath) {
        const bindUri = getFixedUri(bindPath, 'file');
        const cached = fileContentCache.get(normalizeEditorCacheKey(bindPath, workspaceRoot));
        let bindModel = monaco.editor.getModel(bindUri);
        if (!bindModel && cached && !cached.includes('[LOADING]') && !cached.includes('[CRITICAL_ERROR]')) {
          bindModel = monaco.editor.createModel(cached, languageId, bindUri);
        }
        if (bindModel && editor.getModel() !== bindModel) {
          editor.setModel(bindModel);
        }
      }
    } catch (err) {
      // 首帧内容未就绪等情况：跳过，后续由 setupModels 统一绑定
      console.warn('[Editor] onMount direct model bind skipped:', err);
    }
  };

  // 方案十五：编辑器健康自检（保证 Ctrl+F / 编辑始终可用）
  // 挂载完成且处于 editor 模式、文件内容就绪后，短暂延迟检查主编辑器是否处于
  // "已创建但已残废"（getDomNode 为空 = 无视图/无模型）状态；若残废则更换 key
  // 强制重挂载 <Editor>，重建完整实例。此检查仅在 editor 模式且内容已加载时
  // 生效，避免在 diff / preview / 模式切换过渡期误触发。
  const isEditorHealthy = () => {
    const ed = editorRef.current;
    try {
      return !!ed && typeof ed.getDomNode === 'function' && !!ed.getDomNode();
    } catch {
      return false;
    }
  };

  useEffect(() => {
    if (!editorReady) return;
    if (viewMode !== 'editor') return;
    if (!activeFile || fileContent.includes('[LOADING]') || fileContent.includes('[CRITICAL_ERROR]')) return;
    if (editorRemountCountRef.current >= 3) return; // 重挂载上限，防止死循环

    if (editorHealthTimerRef.current) {
      window.clearTimeout(editorHealthTimerRef.current);
    }
    editorHealthTimerRef.current = window.setTimeout(() => {
      editorHealthTimerRef.current = null;
      if (!isMountedRef.current) return;
      if (isEditorHealthy()) return;
      // 编辑器残废 → 强制重挂载（新的 key 会让 React 重建 <Editor> 组件，
      // 重置 @monaco-editor/react 内部的 "already created" 守卫）
      console.warn('[Editor] Detected unhealthy editor instance, force remount to restore editing / Ctrl+F');
      editorRemountCountRef.current += 1;
      setEditorInstanceKey(k => k + 1);
    }, 150);

    return () => {
      if (editorHealthTimerRef.current) {
        window.clearTimeout(editorHealthTimerRef.current);
        editorHealthTimerRef.current = null;
      }
    };
  }, [editorReady, editorInstanceKey, viewMode, activeFile, fileContent]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      // 组件卸载前保存当前文件的光标/滚动位置（如关闭所有 Tab 导致 FileEditor 被移除）
      const currentPath = activeFileRef.current;
      if (currentPath && editorRef.current) {
        const state = editorRef.current.saveViewState();
        if (state) {
          editorViewStateCache.set(currentPath, state);
        }
      }

      isMountedRef.current = false;
      if (modelBindRafRef.current) {
        cancelAnimationFrame(modelBindRafRef.current);
        modelBindRafRef.current = null;
      }
      // 清理编辑器健康自检定时器
      if (editorHealthTimerRef.current) {
        window.clearTimeout(editorHealthTimerRef.current);
        editorHealthTimerRef.current = null;
      }
      // 注销 Markdown 链接提供器
      if (markdownLinkProviderRef.current) {
        try {
          markdownLinkProviderRef.current.dispose();
        } catch {
          /* silent */
        }
        markdownLinkProviderRef.current = null;
      }
      detachEditorModels();
      disposeAllEditorModels();
      disposeModelsForPath(activeFileRef.current);
    };
  }, []);

  useEffect(() => {
    savedContentRef.current = savedContent;
  }, [savedContent]);


  return (
    <div ref={editorContainerRef} className="flex-1 flex flex-col min-w-0 relative" data-testid="file-editor-container">
      {/* 编辑器面包屑与操作栏 (Breadcrumb & Action Bar) */}
      <div className="h-6.5 bg-[#050505] flex items-center px-3 border-b border-white/10 justify-between shrink-0 select-none" data-testid="editor-action-bar">
          <div className="flex min-w-0 items-center gap-1 text-[9.5px] text-white/40 overflow-hidden" data-testid="editor-breadcrumb">
            <FileCode size={11} className="shrink-0 text-white/60 mr-0.5" />
            {pathSegments.map((seg, idx) => {
              const isLast = idx === pathSegments.length - 1;
              return (
                <React.Fragment key={idx}>
                  {idx > 0 && <ChevronRight size={9} className="shrink-0 text-white/20" />}
                  <span
                    className={`truncate ${
                      isLast ? 'text-white/80 font-medium' : 'text-white/35 hover:text-white/50'
                    }`}
                    title={activeFile}
                  >
                    {seg}
                  </span>
                </React.Fragment>
              );
            })}
            {isDirty && (
              <span
                data-testid="editor-unsaved-indicator"
                className="ml-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                title="当前文件有未保存修改"
              />
            )}
            {pendingDiskUpdate && (
              <span
                data-testid="editor-disk-change-notice"
                role="status"
                className="ml-2 flex shrink-0 items-center gap-1.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[8px] text-amber-200"
                title="磁盘上的文件已被外部修改。为保护你未保存的编辑，编辑器保留了本地内容。"
              >
                磁盘内容已更新
                <button
                  type="button"
                  onClick={reloadPendingDiskUpdate}
                  className="rounded bg-amber-500/20 px-1 py-0.5 text-[8px] text-amber-100 hover:bg-amber-500/30"
                >
                  放弃本地并重新加载
                </button>
              </span>
            )}
            {viewMode === 'diff' && (
              <>
                <span className="ml-2 shrink-0 rounded bg-sky-500/15 px-1.5 py-0.5 text-[8px] text-sky-200" data-testid="diff-scope-label">
                  {DIFF_SCOPE_LABELS[diffScope]}{diffScope === 'commit' && commitHash ? ` · ${commitHash.slice(0, 8)}` : ''}
                </span>
                <span className={`shrink-0 text-[8px] ${isDiffReadOnly ? 'text-white/45' : 'text-emerald-300'}`} data-testid="diff-editable-status">
                  {diffBinary ? '二进制 · 禁止保存' : diffTruncated && !isWorkspaceDiff ? '内容截断 · 禁止保存' : isDiffReadOnly ? '只读' : diffTruncated ? 'Diff 快照截断 · 完整工作区可编辑' : '可编辑 · Ctrl+S 保存'}
                </span>
                {diffActionError && <span className="max-w-[280px] truncate text-[8px] text-red-300" role="alert" title={diffActionError}>{diffActionError}</span>}
              </>
            )}
            {isEffectivelyReadOnly && (
              <span title={isJarEntry ? '归档文件内部条目（只读）' : '文件已被 Agent 锁定'}>
                <Lock size={9} className={`ml-1 shrink-0 ${isLocked ? 'animate-pulse' : ''} text-white/70`} />
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0 ml-2">
              {viewMode === 'diff' && (
                <>
                  <DiffReviewControls
                    index={activeChangeIndex}
                    total={diffModelReady ? navigationItems.length : 0}
                    onNavigate={navigateChange}
                    onNavigateFile={navigateFile}
                  />
                  {activeHunk && isWorkspaceDiff && diffScope !== 'conflict' && !isDiffReadOnly && (
                    <button
                      type="button"
                      disabled={diffActionPending || !diffModelReady}
                      onClick={() => void runDiffComputation(content => ({
                        type: 'apply-hunk', path: activeFile, original: originalContent,
                        content, hunk: activeHunk,
                      }))}
                      className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[8px] text-white/60 hover:text-white hover:bg-white/5 disabled:opacity-40"
                      aria-label="还原当前变更块"
                      title="将当前变更块还原为原版本；可用 Monaco 撤销，Ctrl+S 后写入磁盘"
                    ><Undo2 size={9} />还原此块</button>
                  )}
                  {activeConflict && !isDiffReadOnly && (
                    <div className="flex items-center gap-1" role="group" aria-label="当前冲突块合并">
                      <button type="button" disabled={diffActionPending || !diffModelReady} onClick={() => void runDiffComputation(content => ({ type: 'resolve-conflict', path: activeFile, original: originalContent, content, conflict: activeConflict, choice: 'ours' }))} aria-label="冲突块采用当前分支" className="px-1.5 py-0.5 rounded text-[8px] text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-40">当前</button>
                      <button type="button" disabled={diffActionPending || !diffModelReady} onClick={() => void runDiffComputation(content => ({ type: 'resolve-conflict', path: activeFile, original: originalContent, content, conflict: activeConflict, choice: 'theirs' }))} aria-label="冲突块采用传入分支" className="px-1.5 py-0.5 rounded text-[8px] text-sky-300 hover:bg-sky-500/10 disabled:opacity-40">传入</button>
                      <button type="button" disabled={diffActionPending || !diffModelReady} onClick={() => void runDiffComputation(content => ({ type: 'resolve-conflict', path: activeFile, original: originalContent, content, conflict: activeConflict, choice: 'both' }))} aria-label="冲突块保留双方" className="px-1.5 py-0.5 rounded text-[8px] text-white/60 hover:bg-white/5 disabled:opacity-40">两者</button>
                    </div>
                  )}
                </>
              )}
              {isMarkdown && (
                <button 
                  onClick={handleToggleMarkdownView}
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[8px] font-bold tracking-wider transition-all ${
                    viewMode === 'preview' 
                      ? 'bg-white/20 text-white border border-white/20' 
                      : 'text-white/40 hover:text-white hover:bg-white/5 border border-transparent'
                  }`}
                >
                  {viewMode === 'preview' ? <Code size={9} /> : <Eye size={9} />}
                  {viewMode === 'preview' ? 'EDIT' : 'PREVIEW'}
                </button>
              )}
              {isMarkdown && viewMode === 'preview' && (
                <button 
                  onClick={() => window.dispatchEvent(new CustomEvent('ui:markdown:find'))}
                  title="在文档中查找文本 (Ctrl+F)"
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[8px] font-bold tracking-wider text-white/50 hover:text-white hover:bg-white/10 border border-transparent hover:border-white/10 transition-all"
                >
                  <Search size={9} />
                  FIND
                </button>
              )}
              {isCsv && (
                <button 
                  onClick={handleToggleCsvView}
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[8px] font-bold tracking-wider transition-all ${
                    viewMode === 'table' 
                      ? 'bg-white/20 text-white border border-white/20' 
                      : 'text-white/40 hover:text-white hover:bg-white/5 border border-transparent'
                  }`}
                >
                  {viewMode === 'table' ? <Code size={9} /> : <Eye size={9} />}
                  {viewMode === 'table' ? 'EDIT' : 'TABLE'}
                </button>
              )}
              {is3dText && (
                <button 
                  onClick={handleToggle3dView}
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[8px] font-bold tracking-wider transition-all ${
                    viewMode === '3d' 
                      ? 'bg-white/20 text-white border border-white/20' 
                      : 'text-white/40 hover:text-white hover:bg-white/5 border border-transparent'
                  }`}
                >
                  {viewMode === '3d' ? <Code size={9} /> : <Eye size={9} />}
                  {viewMode === '3d' ? 'EDIT' : '3D'}
                </button>
              )}
              {isSvg && (
                <button
                  type="button"
                  data-testid="svg-mode-toggle"
                  onClick={handleToggleSvgView}
                  disabled={!fileContent && viewMode === 'svg'}
                  title={!fileContent && viewMode === 'svg'
                    ? '文本内容不可读（文件过大或编码异常），当前只能预览'
                    : '在 SVG 渲染与 XML 文本编辑之间切换'}
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[8px] font-bold tracking-wider transition-all disabled:opacity-40 ${
                    viewMode === 'svg'
                      ? 'bg-white/20 text-white border border-white/20'
                      : 'text-white/40 hover:text-white hover:bg-white/5 border border-transparent'
                  }`}
                >
                  {viewMode === 'svg' ? <Code size={9} /> : <Eye size={9} />}
                  {viewMode === 'svg' ? 'EDIT' : 'IMAGE'}
                </button>
              )}
              <div className="h-3 w-[1px] bg-white/10 mx-0.5" />
              <div 
                  data-testid="language-status-badge" 
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[8px] font-mono font-bold tracking-wider bg-white/10 text-white/80"
              >
                  {languageId.toUpperCase()}
              </div>
          </div>
      </div>
      
      <div className="flex-1 min-h-0 relative bg-[#000000]">
        {/* Monaco 视图只在实际编辑时挂载；TextModel 与未保存内容独立保留。
            隐藏视图仍会对大型 CSV/超长行执行 word-wrap 测量，不能仅靠 display:none。 */}

        {/* 1. 普通编辑层 (Editor Layer) */}
        {viewMode === 'editor' && (
          <div className="absolute inset-0">
            <Editor
              key={`fixed-editor-instance-${editorInstanceKey}`}
              height="100%"
              theme="vs-dark"
              path={undefined}
              value={undefined}
              defaultValue={undefined}
              onMount={handleEditorDidMount}
              options={editorOptions}
            />
          </div>
        )}

        {/* 2. 差异对比层只在 diff 模式创建，避免普通编辑支付隐藏实例成本。 */}
        {viewMode === 'diff' && (
          <div className="absolute inset-0">
            <DiffEditor
              height="100%"
              theme="vs-dark"
              /* 同上，通过 useEffect 接管 setModel */
              original={undefined}
              modified={undefined}
              originalModelPath={undefined}
              modifiedModelPath={undefined}
              onMount={handleDiffEditorDidMount}
              options={diffEditorOptions}
            />
          </div>
        )}

        {/* 3. Markdown 预览层 (Preview Layer) */}
        {viewMode === 'preview' && isMarkdown && (
          <div className="absolute inset-0 z-20 bg-[#0d1117]">
            <MarkdownPreview content={fileContent} filePath={activeFile} workspaceRoot={workspaceRoot} />
          </div>
        )}

        {/* 4. PDF 预览层 */}
        {viewMode === 'pdf' && isPdf && (
          <div className="absolute inset-0 z-20">
            <Suspense fallback={
              <div className="flex items-center justify-center h-full bg-[#eef0f3] text-slate-500 text-[9pt]">
                加载 PDF 查看器...
              </div>
            }>
              {pdfBase64 ? (
                <PdfPreview key={activeFile || 'pdf'} base64={pdfBase64} />
              ) : pdfLoading ? (
                <div className="flex items-center justify-center h-full bg-[#eef0f3] text-slate-500 text-[9pt]">
                  正在读取 PDF 文件...
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center h-full gap-1 bg-[#eef0f3] px-6 text-center text-[9pt] text-red-500/80">
                  <span>PDF 文件读取失败</span>
                  {pdfError && <span className="max-w-[520px] break-words text-[8pt] text-slate-500">{pdfError}</span>}
                </div>
              )}
            </Suspense>
          </div>
        )}

        {/* 4.4 Office 只读预览层（docx / xlsx / pptx），不提供编辑入口 */}
        {viewMode === 'office' && isOffice && (
          <div className="absolute inset-0 z-20" data-testid="office-preview-layer">
            <Suspense fallback={
              <div className="flex items-center justify-center h-full bg-[#eef0f3] text-slate-500 text-[9pt]">
                加载 Office 预览...
              </div>
            }>
              <OfficePreview
                key={activeFile || 'office'}
                filePath={activeFile}
                base64={officeBase64}
                loading={officeLoading}
                error={officeError}
              />
            </Suspense>
          </div>
        )}

        {/* 4.5 SVG 渲染层：默认形态。源码 -> data URI 交给 <img>，不注入 DOM。 */}
        {viewMode === 'svg' && isSvg && (
          <div className="absolute inset-0 z-20 flex flex-col bg-[#0a0a0a]" data-testid="svg-preview-layer">
            <div className="flex flex-1 items-center justify-center overflow-auto p-6">
              {svgPreview?.error ? (
                <div className="flex max-w-[560px] flex-col items-center gap-2 px-6 text-center">
                  <span className="text-[10pt] font-bold text-red-400/80">SVG 无法渲染</span>
                  <span className="break-words text-[8pt] text-white/40">{svgPreview.error}</span>
                  <button
                    type="button"
                    data-testid="svg-preview-edit-fallback"
                    onClick={handleToggleSvgView}
                    className="mt-1 rounded border border-white/15 bg-white/5 px-2 py-1 text-[8pt] text-white/70 hover:bg-white/10"
                  >切换到文本编辑</button>
                </div>
              ) : svgPreview?.dataUri ? (
                <img
                  src={svgPreview.dataUri}
                  alt={fileName}
                  data-testid="svg-preview-image"
                  className="max-h-full max-w-full object-contain"
                  style={{ imageRendering: 'auto' }}
                />
              ) : svgBinaryDataUrl ? (
                // 文本读不出来（超大/非 UTF-8）时退回二进制渲染，保证至少「能看」。
                <img
                  src={svgBinaryDataUrl}
                  alt={fileName}
                  data-testid="svg-preview-image-binary"
                  className="max-h-full max-w-full object-contain"
                  decoding="async"
                />
              ) : imageLoading ? (
                <div className="flex flex-col items-center gap-2 text-[9pt] text-white/40">
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-white/20 border-t-white/60" />
                  <span>正在读取 SVG...</span>
                </div>
              ) : imageError ? (
                // 文本与二进制都拿不到时把真实原因显示出来，否则只剩一句「内容为空」无法排查。
                <div className="max-w-[560px] break-words px-6 text-center text-[8pt] text-red-400/80">{imageError}</div>
              ) : (
                <div className="text-[9pt] text-white/40">SVG 内容为空</div>
              )}
            </div>
          </div>
        )}

        {/* 5. 图片预览层 */}
        {viewMode === 'image' && isRasterImage && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#0a0a0a]">
            {imageLoading ? (
              <div className="flex flex-col items-center gap-2 text-white/40 text-[9pt]">
                <div className="h-4 w-4 animate-spin rounded-full border-2 border-white/20 border-t-white/60" />
                <span>正在读取图片...</span>
              </div>
            ) : imageError ? (
              <div className="flex flex-col items-center gap-1 px-6 text-center text-[9pt] text-red-400/80">
                <span className="text-[10pt] font-bold">图片加载失败</span>
                <span className="max-w-[520px] break-words text-[8pt] text-white/30">{imageError}</span>
              </div>
            ) : imageDataUrl ? (
              <img
                src={imageDataUrl}
                alt={fileName}
                className="max-h-full max-w-full object-contain"
                style={{ imageRendering: 'auto' }}
                decoding="async"
              />
            ) : null}
          </div>
        )}

        {/* 6. CSV 表格预览层 */}
        {viewMode === 'table' && isCsv && (
          <div className="absolute inset-0 z-20 flex flex-col bg-[#0d1117] overflow-hidden">
            {csvLoading || fileContent.includes('[LOADING]') ? (
              <div className="flex items-center justify-center h-full text-white/40 text-[9pt]" role="status">
                <div className="flex flex-col items-center gap-2">
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-white/20 border-t-white/60" />
                  <span>{fileContent.includes('[LOADING]') ? '正在读取 CSV...' : '正在解析 CSV...'}</span>
                </div>
              </div>
            ) : csvData ? (
              <CsvTableView csvData={csvData} fileName={fileName} onLoadPage={handleCsvPageChange} />
            ) : (
              <div className="flex flex-col items-center justify-center h-full gap-1 px-6 text-center text-[9pt] text-white/30" role="alert">
                <span>{csvError || (fileContent.includes('[CRITICAL_ERROR]') ? 'CSV 文件读取失败' : '无法解析 CSV 内容')}</span>
                <span className="text-[8pt]">请切换到编辑视图查看原始内容</span>
              </div>
            )}

          </div>
        )}

        {/* 7. 3D 预览层 */}
        {viewMode === '3d' && is3d && (
          <div className="absolute inset-0 z-20">
            <Suspense fallback={
              <div className="flex items-center justify-center h-full bg-[#0a0a0a] text-white/40 text-[9pt]">
                正在加载 3D 查看器...
              </div>
            }>
              <Model3DPreview filePath={activeFile} content={fileContent} workspaceRoot={workspaceRoot} />
            </Suspense>
          </div>
        )}
      </div>
    </div>
  );
};
