import React, { Suspense, lazy, useState, useEffect, useRef, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import { Search, ChevronUp, ChevronDown, X } from 'lucide-react';
import { LazySyntaxHighlighter } from './LazySyntaxHighlighter';
import { electronBridge } from '@/services/electron-bridge';
import { resolveMarkdownLinkCandidates } from '@/utils/markdownLinks';
import { estimateBase64Bytes } from '@/utils/officePreview';
import { estimateMarkdownChunkHeight, splitMarkdownIntoChunks } from '@/utils/markdownChunks';

const Mermaid = lazy(() => import('@/components/Mermaid').then((mod) => ({ default: mod.Mermaid })));

const previewVisibilityTargets = new Map<Element, () => void>();
let previewVisibilityObserver: IntersectionObserver | null = null;

function observePreviewTarget(target: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') return () => {};

  if (!previewVisibilityObserver) {
    previewVisibilityObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;

        const reveal = previewVisibilityTargets.get(entry.target);
        if (!reveal) continue;

        previewVisibilityTargets.delete(entry.target);
        previewVisibilityObserver?.unobserve(entry.target);
        reveal();
      }

      if (previewVisibilityTargets.size === 0) {
        previewVisibilityObserver?.disconnect();
        previewVisibilityObserver = null;
      }
    }, { rootMargin: '700px 0px' });
  }

  previewVisibilityTargets.set(target, onVisible);
  previewVisibilityObserver.observe(target);

  return () => {
    previewVisibilityTargets.delete(target);
    previewVisibilityObserver?.unobserve(target);
    if (previewVisibilityTargets.size === 0) {
      previewVisibilityObserver?.disconnect();
      previewVisibilityObserver = null;
    }
  };
}

interface MarkdownPreviewProps {
  content: string;
  /** 当前 Markdown 文件的路径（用于解析相对路径图片） */
  filePath?: string;
  /** 工作区根目录（用于解析相对路径图片） */
  workspaceRoot?: string | null;
}

const PreviewMermaid: React.FC<{ chart: string }> = ({ chart }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(
    () => typeof IntersectionObserver === 'undefined'
  );

  useEffect(() => {
    if (isNearViewport) return;
    const target = containerRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    return observePreviewTarget(target, () => setIsNearViewport(true));
  }, [isNearViewport]);

  return (
    <div ref={containerRef}>
      {isNearViewport ? (
        <Suspense fallback={<div className="my-4 p-4 border border-white/10 bg-black/30 text-[9px] text-white/50 font-mono">Loading Mermaid...</div>}>
          <Mermaid chart={chart} />
        </Suspense>
      ) : (
        <div className="my-6 flex min-h-[120px] items-center justify-center border border-white/5 bg-[#050505] text-[9px] text-white/40 font-mono">
          Mermaid 图表滚动到附近时加载
        </div>
      )}
    </div>
  );
};

const MarkdownDocument = React.memo(({ content, filePath, workspaceRoot }: MarkdownPreviewProps) => (
  <ReactMarkdown
    remarkPlugins={[remarkGfm]}
    rehypePlugins={[rehypeRaw]}
    components={{
      code({ inline, className, children, ...props }: any) {
        const match = /language-(\w+)/.exec(className || '');
        const language = match ? match[1] : '';

        if (!inline && language === 'mermaid') {
          return <PreviewMermaid chart={String(children).replace(/\n$/, '')} />;
        }

        return !inline && language ? (
          <LazySyntaxHighlighter
            language={language}
            PreTag="div"
            className="rounded-sm border border-white/5 !bg-[#0f0f0f] !m-0 !mb-6 !p-4"
            deferUntilVisible
            {...props}
          >
            {String(children).replace(/\n$/, '')}
          </LazySyntaxHighlighter>
        ) : (
          <code className="bg-white/10 px-1.5 py-0.5 rounded-sm text-[0.85em] font-mono text-white/90" {...props}>
            {children}
          </code>
        );
      },
      h1: ({ children }) => <h1 className="text-xl font-black text-white border-b border-white/10 pb-3 mt-10 mb-6 uppercase tracking-[0.2em]">{children}</h1>,
      h2: ({ children }) => <h2 className="text-lg font-bold text-white/90 border-b border-white/5 pb-2 mt-8 mb-4 tracking-wider">{children}</h2>,
      h3: ({ children }) => <h3 className="text-md font-bold text-white/80 mt-6 mb-3 tracking-wide">{children}</h3>,
      table: ({ children }) => (
        <div className="overflow-x-auto mb-8 border border-white/10 rounded-sm">
          <table className="min-w-full border-collapse text-xs">
            {children}
          </table>
        </div>
      ),
      th: ({ children }) => <th className="border-b border-white/10 px-4 py-3 bg-white/5 font-bold text-left text-white/60 uppercase tracking-tighter">{children}</th>,
      td: ({ children }) => <td className="border-b border-white/5 px-4 py-3 text-white/80 font-mono italic">{children}</td>,
      a: ({ href, children }) => (
        <MarkdownLink href={href} filePath={filePath} workspaceRoot={workspaceRoot}>
          {children}
        </MarkdownLink>
      ),
      img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} filePath={filePath} workspaceRoot={workspaceRoot} />,
      blockquote: ({ children }) => (
        <blockquote className="border-l border-white/30 pl-6 py-2 my-6 bg-white/[0.02] text-white/50 italic font-serif">
          {children}
        </blockquote>
      ),
      li: ({ children }) => <li className="mb-2 text-white/80 list-disc ml-4">{children}</li>
    }}
  >
    {content}
  </ReactMarkdown>
));

interface ChunkedMarkdownDocumentProps extends Omit<MarkdownPreviewProps, 'content'> {
  chunks: string[];
  forceRenderAll: boolean;
}

/**
 * 大 Markdown 渐进渲染：首帧只解析首个分块，其余分块在空闲时段逐块挂载。
 * 每块使用 content-visibility:auto 跳过屏外布局/绘制；打开查找时立即全量挂载，
 * 保证 Ctrl+F 仍能命中整篇文档。
 */
const ChunkedMarkdownDocument: React.FC<ChunkedMarkdownDocumentProps> = React.memo(({
  chunks,
  filePath,
  workspaceRoot,
  forceRenderAll,
}) => {
  const [renderedCount, setRenderedCount] = useState(1);
  const [sourceChunks, setSourceChunks] = useState(chunks);
  const total = chunks.length;

  if (sourceChunks !== chunks) {
    setSourceChunks(chunks);
    setRenderedCount(1);
  }

  useEffect(() => {
    if (forceRenderAll) {
      if (renderedCount !== total) setRenderedCount(total);
      return;
    }
    if (renderedCount >= total) return;

    let cancelled = false;
    let idleId: number | null = null;
    let timeoutId: number | null = null;
    const renderNext = () => {
      idleId = null;
      timeoutId = null;
      if (cancelled) return;
      setRenderedCount(count => (count >= total ? count : Math.min(total, count + 1)));
    };
    const windowWithIdle = window as Window & {
      requestIdleCallback?: (callback: IdleRequestCallback, options?: IdleRequestOptions) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof windowWithIdle.requestIdleCallback === 'function') {
      idleId = windowWithIdle.requestIdleCallback(renderNext, { timeout: 120 });
    } else {
      timeoutId = window.setTimeout(renderNext, 0);
    }
    return () => {
      cancelled = true;
      if (idleId !== null) windowWithIdle.cancelIdleCallback?.(idleId);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [chunks, renderedCount, total, forceRenderAll]);

  const effectiveRenderedCount = forceRenderAll ? total : Math.min(renderedCount, total);
  const remainingHeight = React.useMemo(
    () => chunks
      .slice(effectiveRenderedCount)
      .reduce((sum, chunk) => sum + estimateMarkdownChunkHeight(chunk), 0),
    [chunks, effectiveRenderedCount],
  );

  return (
    <>
      {chunks.slice(0, effectiveRenderedCount).map((chunk, index) => (
        <div key={index} className="markdown-chunk" data-markdown-chunk-index={index}>
          <MarkdownDocument content={chunk} filePath={filePath} workspaceRoot={workspaceRoot} />
        </div>
      ))}
      {remainingHeight > 0 && (
        <div
          className="markdown-chunk-placeholder"
          data-testid="markdown-chunk-placeholder"
          style={{ height: `${remainingHeight}px` }}
          aria-hidden="true"
        />
      )}
    </>
  );
});

const MARKDOWN_PREVIEW_CHAR_LIMIT = 200_000;

// ── 阅读位置跨生命周期缓存（与 FileEditor 的 editorViewStateCache 同模式）──
// 背景：MarkdownPreview 在 FileEditor 中是「条件挂载」的（viewMode === 'preview' 才存在）。
// 用户切换到编辑视图 / 其他文件 / 其他预览类型时，整个子树被 React 卸载，滚动位置
// （scrollTop）作为纯 DOM 状态随之销毁；切回预览时重新挂载，scrollTop 归零 → 阅读位置丢失。
// 修复：
// 1. 以文件路径为键缓存 scrollTop；
// 2. 监听容器 onScroll 事件实时更新缓存，防止 unmount cleanup 时因 DOM 脱离文档而读出 0 覆盖正确缓存；
// 3. 用户切换文件或重新挂载时，先清空或恢复目标 scrollTop，避免未滚动的文档继承上一个文档的滚动偏移；
// 4. 内容高度随图片/Mermaid 异步加载而增长，用 ResizeObserver 持续校正 scrollTop 直至高度稳定。
const markdownPreviewScrollCache = new Map<string, number>();
// 内容稳定判定：ResizeObserver 观察期内 scrollHeight 连续 N 次不变，视为图片/Mermaid 已加载完成
const SCROLL_STABLE_COUNT = 2;
// 校正安全超时：超过该时长强制结束校正（兜底防泄漏）
const SCROLL_RESTORE_TIMEOUT_MS = 2500;

/**
 * 清除容器内所有查找高亮标签并恢复合并原始文本节点
 */
// ── 文本查找 Range 收集与高亮管理（基于 CSS Custom Highlight API，零 DOM 侵入，绝对不破坏 React DOM 树） ──

function clearHighlights() {
  if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
    try {
      (CSS as any).highlights.delete('md-search-match');
      (CSS as any).highlights.delete('md-search-current');
    } catch {
      // 忽略清理异常
    }
  }
}

/** 限制创建并交给浏览器绘制的 Range 数量；完整匹配位置以紧凑索引保留。 */
const FIND_HIGHLIGHT_PAINT_LIMIT = 5000;

interface SearchMatchIndex {
  textNodes: Text[];
  positions: Uint32Array;
  count: number;
  paintedRanges: Range[];
}

const EMPTY_SEARCH_MATCH_INDEX: SearchMatchIndex = {
  textNodes: [],
  positions: new Uint32Array(0),
  count: 0,
  paintedRanges: [],
};

function createSearchMatchRange(matches: SearchMatchIndex, index: number): Range | undefined {
  if (index < 0 || index >= matches.count) return undefined;

  const position = index * 3;
  const textNode = matches.textNodes[matches.positions[position]];
  if (!textNode) return undefined;

  const start = matches.positions[position + 1];
  const end = matches.positions[position + 2];
  if (start >= end || end > textNode.length) return undefined;

  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  return range;
}

function getSearchMatchRange(matches: SearchMatchIndex, index: number): Range | undefined {
  if (index < matches.paintedRanges.length) return matches.paintedRanges[index];
  return createSearchMatchRange(matches, index);
}

function findMatchRanges(
  container: HTMLElement | null,
  query: string,
  options: { caseSensitive: boolean; wholeWord: boolean; isRegex: boolean }
): { matches: SearchMatchIndex; error: string | null } {
  if (!container || !query) {
    clearHighlights();
    return { matches: EMPTY_SEARCH_MATCH_INDEX, error: null };
  }

  let regex: RegExp;
  try {
    const flags = options.caseSensitive ? 'g' : 'gi';
    if (options.isRegex) {
      regex = new RegExp(query, flags);
    } else {
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = options.wholeWord ? `\\b${escaped}\\b` : escaped;
      regex = new RegExp(pattern, flags);
    }
  } catch (err: any) {
    clearHighlights();
    return { matches: EMPTY_SEARCH_MATCH_INDEX, error: err?.message || '无效的正则表达式' };
  }

  // 匹配偏移使用紧凑整数存储，避免为每一个结果长期保留一个 Range 对象。
  const textNodes: Text[] = [];
  let positions = new Uint32Array(3 * 256);
  let matchCount = 0;
  const appendMatch = (nodeIndex: number, start: number, end: number) => {
    const position = matchCount * 3;
    if (position + 2 >= positions.length) {
      const nextPositions = new Uint32Array(Math.max(positions.length * 2, 3 * 256));
      nextPositions.set(positions);
      positions = nextPositions;
    }
    positions[position] = nodeIndex;
    positions[position + 1] = start;
    positions[position + 2] = end;
    matchCount += 1;
  };

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (
        parent.closest('.markdown-find-widget') ||
        parent.tagName === 'STYLE' ||
        parent.tagName === 'SCRIPT'
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue || node.nodeValue.length === 0) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let currentTextNode = walker.nextNode();
  while (currentTextNode) {
    const textNode = currentTextNode as Text;
    const text = textNode.nodeValue;
    if (!text) {
      currentTextNode = walker.nextNode();
      continue;
    }

    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    let nodeIndex = -1;

    while ((match = regex.exec(text)) !== null) {
      const matchText = match[0];
      // 防死循环（如 ^, $ 等零宽匹配）
      if (matchText.length === 0) {
        regex.lastIndex++;
        if (regex.lastIndex > text.length) break;
        continue;
      }

      if (nodeIndex < 0) {
        nodeIndex = textNodes.push(textNode) - 1;
      }
      appendMatch(nodeIndex, match.index, match.index + matchText.length);
    }

    currentTextNode = walker.nextNode();
  }

  if (matchCount === 0) {
    return { matches: EMPTY_SEARCH_MATCH_INDEX, error: null };
  }

  const matches: SearchMatchIndex = {
    textNodes,
    positions,
    count: matchCount,
    paintedRanges: [],
  };
  const paintCount = Math.min(matchCount, FIND_HIGHLIGHT_PAINT_LIMIT);
  for (let index = 0; index < paintCount; index += 1) {
    const range = createSearchMatchRange(matches, index);
    if (range) matches.paintedRanges[index] = range;
  }
  return { matches, error: null };
}

/**
 * 判断 Range 是否仍挂接在文档中。
 * React 重挂载 / 懒加载组件（图片、Mermaid、代码高亮）替换文本节点后，
 * 旧 Range 会「失活」：CSS Custom Highlight 不再绘制，getBoundingClientRect 归零。
 */
function isRangeConnected(range: Range | undefined): boolean {
  if (!range) return false;
  try {
    return !!range.startContainer.isConnected && !!range.endContainer.isConnected;
  } catch {
    return false;
  }
}

function getRangeScrollTarget(range: Range): HTMLElement | null {
  const parent = range.startContainer.parentElement;
  return parent?.closest<HTMLElement>('.markdown-body > *') || parent;
}

/**
 * 注册 / 更新 CSS.highlights 集合（限制绘制数量，并保证当前项永远可见）
 */
function updateHighlights(matches: SearchMatchIndex, activeIndex: number) {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof (globalThis as any).Highlight === 'undefined') {
    return;
  }

  try {
    const HighlightConstructor = (globalThis as any).Highlight;
    const paint = matches.paintedRanges.filter((range): range is Range => Boolean(range));
    const currentRange = activeIndex >= 0 && activeIndex < matches.count
      ? getSearchMatchRange(matches, activeIndex)
      : undefined;

    if (activeIndex >= FIND_HIGHLIGHT_PAINT_LIMIT && currentRange) {
      paint.push(currentRange);
    }

    if (paint.length > 0) {
      const allHighlight = new HighlightConstructor(...paint);
      (CSS as any).highlights.set('md-search-match', allHighlight);
    } else {
      (CSS as any).highlights.delete('md-search-match');
    }

    if (currentRange && isRangeConnected(currentRange)) {
      const currentHighlight = new HighlightConstructor(currentRange);
      (CSS as any).highlights.set('md-search-current', currentHighlight);
    } else {
      (CSS as any).highlights.delete('md-search-current');
    }
  } catch (err) {
    console.warn('[MarkdownPreview] CSS Highlight error:', err);
  }
}

/**
 * 判断匹配项当前是否已经在滚动容器的可视范围内
 */
function isRangeInViewport(range: Range | undefined, scrollContainer: HTMLElement | null): boolean {
  if (!range || !scrollContainer) return false;
  try {
    const rangeRect = range.getBoundingClientRect();
    const containerRect = scrollContainer.getBoundingClientRect();
    if (rangeRect.height === 0 && rangeRect.width === 0) {
      const target = getRangeScrollTarget(range);
      if (!target) return false;
      const targetRect = target.getBoundingClientRect();
      return targetRect.bottom >= containerRect.top + 40 && targetRect.top <= containerRect.bottom - 40;
    }
    return rangeRect.bottom >= containerRect.top + 40 && rangeRect.top <= containerRect.bottom - 40;
  } catch {
    return false;
  }
}

/**
 * 精准滚动至匹配项并居中对齐（支持瞬时对齐或平滑滚动）
 */
function scrollToMatch(
  range: Range | undefined,
  scrollContainer: HTMLElement | null,
  smooth: boolean = true,
  retryCount: number = 0
) {
  if (!range || !scrollContainer) return;
  // Range 失活（节点已被 React 替换脱离文档）时 rect 全为 0，
  // 直接滚动会跳到错误位置（乱跳），必须先做连通性校验。
  if (!isRangeConnected(range)) return;

  try {
    const rangeRect = range.getBoundingClientRect();
    const containerRect = scrollContainer.getBoundingClientRect();

    if (rangeRect.height > 0 || rangeRect.width > 0) {
      const absoluteTop = scrollContainer.scrollTop + (rangeRect.top - containerRect.top);
      const targetScrollTop = Math.max(0, absoluteTop - containerRect.height / 2 + rangeRect.height / 2);
      scrollContainer.scrollTo({
        top: targetScrollTop,
        behavior: smooth ? 'smooth' : 'auto',
      });
    } else {
      const target = getRangeScrollTarget(range);
      if (!target) return;

      target.scrollIntoView({
        block: 'center',
        behavior: smooth ? 'smooth' : 'auto',
      });

      if (retryCount === 0) {
        const retry = () => scrollToMatch(range, scrollContainer, false, 1);
        if (smooth) {
          window.setTimeout(retry, 250);
        } else {
          requestAnimationFrame(() => requestAnimationFrame(retry));
        }
      }
    }
  } catch (err) {
    console.warn('[MarkdownPreview] scrollToMatch error:', err);
  }
}

/**
 * 对应技术规范：Markdown 预览增强系统 (极简黑白版 + Ctrl+F 查找增强)
 * 移除所有彩色标题，锁定为黑白灰色调，仅通过字重和边框区分。
 */
export const MarkdownPreview: React.FC<MarkdownPreviewProps> = ({ content, filePath, workspaceRoot }) => {
  const previewContent = React.useMemo(() => {
    if (content.length <= MARKDOWN_PREVIEW_CHAR_LIMIT) return content;
    return `${content.slice(0, MARKDOWN_PREVIEW_CHAR_LIMIT)}\n\n> Markdown 预览内容过长，已截断渲染以避免页面内存溢出；原始字符数：${content.length.toLocaleString('zh-CN')}`;
  }, [content]);
  const markdownChunks = React.useMemo(
    () => splitMarkdownIntoChunks(previewContent),
    [previewContent],
  );

  // ── 阅读位置保持（scroll 恢复）──
  // 卸载前保存、重挂载后恢复；因图片懒加载 / Mermaid 异步渲染导致内容高度持续增长，
  // 用 ResizeObserver 在内容稳定前反复校正 scrollTop，避免恢复到错误位置。
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const restoreTargetRef = useRef<number | null>(null);
  const restoreStableCountRef = useRef(0);
  const restoreRafRef = useRef<number | null>(null);
  const restoreObserverRef = useRef<ResizeObserver | null>(null);
  const restoreTimeoutRef = useRef<number | null>(null);
  const userInteractedRef = useRef(false);

  // ── 文本查找状态管理 (Ctrl+F) ──
  const contentContainerRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const matchesRef = useRef<SearchMatchIndex>(EMPTY_SEARCH_MATCH_INDEX);
  const currentIndexRef = useRef<number>(-1);

  // 供 MutationObserver / 全局键盘监听等异步回调安全读取的最新状态快照
  const queryRef = useRef<string>('');
  const caseRef = useRef<boolean>(false);
  const wholeWordRef = useRef<boolean>(false);
  const regexRef = useRef<boolean>(false);
  const isFindOpenRef = useRef<boolean>(false);

  const [isFindOpen, setIsFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [isRegex, setIsRegex] = useState(false);
  const [totalMatches, setTotalMatches] = useState(0);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [findError, setFindError] = useState<string | null>(null);

  // 每次渲染后同步状态到 ref，保证异步回调（观察器/事件监听器）永远读取到最新值
  useEffect(() => {
    queryRef.current = findQuery;
    caseRef.current = caseSensitive;
    wholeWordRef.current = wholeWord;
    regexRef.current = isRegex;
    isFindOpenRef.current = isFindOpen;
  });

  // 容器实时滚动监听：用户主动滚动时立即更新缓存
  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    // 若正处于自动恢复校正期间且用户未主动介入，不将中间瞬态写入缓存
    if (restoreTargetRef.current !== null && !userInteractedRef.current) return;
    const target = e.currentTarget;
    const key = filePath || '';
    if (key) {
      markdownPreviewScrollCache.set(key, target.scrollTop);
    }
  };

  // 监听用户主动交互（滚轮、拖动滚动条、触摸滑动），一旦用户主动操作立即停止自动恢复并记录位置
  const handleUserInteraction = () => {
    userInteractedRef.current = true;
    restoreTargetRef.current = null;
    if (restoreObserverRef.current) {
      restoreObserverRef.current.disconnect();
      restoreObserverRef.current = null;
    }
    if (restoreRafRef.current !== null) {
      cancelAnimationFrame(restoreRafRef.current);
      restoreRafRef.current = null;
    }
    const container = scrollContainerRef.current;
    const key = filePath || '';
    if (key && container) {
      markdownPreviewScrollCache.set(key, container.scrollTop);
    }
  };

  // 计算「当前视口最接近」的匹配项索引。
  // 对海量匹配（如正则 "."）做有上限的扫描，避免逐项 getBoundingClientRect 造成打字卡顿。
  const bestViewportIndex = useCallback((matches: SearchMatchIndex, scrollContainer: HTMLElement | null): number => {
    if (!scrollContainer || matches.count === 0) return 0;
    const containerTop = scrollContainer.getBoundingClientRect().top;
    const scanLimit = Math.min(matches.count, 400);
    for (let i = 0; i < scanLimit; i++) {
      try {
        const range = getSearchMatchRange(matches, i);
        if (!range) continue;
        const rRect = range.getBoundingClientRect();
        const matchTop = rRect.height > 0 || rRect.width > 0
          ? rRect.top
          : getRangeScrollTarget(range)?.getBoundingClientRect().top;
        if (matchTop !== undefined && matchTop >= containerTop - 10) return i;
      } catch {
        // ignore
      }
    }
    return 0;
  }, []);

  // 刷新搜索结果：
  // - preserveIndex=true（DOM 变化后的静默刷新）沿用当前索引，绝不滚动，用户阅读位置零扰动；
  // - preserveIndex=false（搜索条件变化）重新定位，仅在目标离开视口时做瞬时对齐（auto，无动画）。
  const refreshSearch = useCallback((preserveIndex: boolean, shouldScroll: boolean) => {
    const container = contentContainerRef.current;
    const query = queryRef.current.trim();
    if (!container || !query) {
      clearHighlights();
      matchesRef.current = EMPTY_SEARCH_MATCH_INDEX;
      currentIndexRef.current = -1;
      setTotalMatches(0);
      setCurrentIndex(-1);
      setFindError(null);
      return;
    }

    const { matches, error } = findMatchRanges(container, query, {
      caseSensitive: caseRef.current,
      wholeWord: wholeWordRef.current,
      isRegex: regexRef.current,
    });
    matchesRef.current = matches;
    setFindError(error);
    setTotalMatches(matches.count);

    if (error || matches.count === 0) {
      currentIndexRef.current = -1;
      setCurrentIndex(-1);
      updateHighlights(EMPTY_SEARCH_MATCH_INDEX, -1);
      return;
    }

    let idx = currentIndexRef.current;
    if (!preserveIndex || idx < 0 || idx >= matches.count) {
      idx = bestViewportIndex(matches, scrollContainerRef.current);
    }
    currentIndexRef.current = idx;
    setCurrentIndex(idx);
    updateHighlights(matches, idx);

    const currentRange = getSearchMatchRange(matches, idx);
    if (shouldScroll && !isRangeInViewport(currentRange, scrollContainerRef.current)) {
      scrollToMatch(currentRange, scrollContainerRef.current, false);
    }
  }, [bestViewportIndex]);

  // 校验索引首尾文本节点仍挂接在文档中；异步图片、Mermaid 或代码高亮替换 DOM 后需重算。
  const ensureFreshMatches = useCallback((): SearchMatchIndex => {
    const matches = matchesRef.current;
    if (matches.count > 0) {
      const firstTextNode = matches.textNodes[0];
      const lastTextNode = matches.textNodes[matches.textNodes.length - 1];
      if (firstTextNode?.isConnected && lastTextNode?.isConnected) {
        return matches;
      }
    }

    const container = contentContainerRef.current;
    const query = queryRef.current.trim();
    if (!container || !query) return EMPTY_SEARCH_MATCH_INDEX;

    const result = findMatchRanges(container, query, {
      caseSensitive: caseRef.current,
      wholeWord: wholeWordRef.current,
      isRegex: regexRef.current,
    });
    matchesRef.current = result.matches;
    setFindError(result.error);
    setTotalMatches(result.matches.count);
    if (result.error || result.matches.count === 0) {
      currentIndexRef.current = -1;
      setCurrentIndex(-1);
      updateHighlights(EMPTY_SEARCH_MATCH_INDEX, -1);
      return EMPTY_SEARCH_MATCH_INDEX;
    }
    return result.matches;
  }, []);

  // 导航至下一个匹配项 (Enter / ArrowDown / F3 / 下一步按钮)
  const goToNextMatch = useCallback(() => {
    const matches = ensureFreshMatches();
    if (matches.count === 0) return;
    const cur = currentIndexRef.current;
    const next = cur < 0 ? 0 : (cur + 1) % matches.count;
    currentIndexRef.current = next;
    setCurrentIndex(next);
    updateHighlights(matches, next);
    const nextRange = getSearchMatchRange(matches, next);
    if (isRangeConnected(nextRange)) {
      scrollToMatch(nextRange, scrollContainerRef.current, true);
    }
  }, [ensureFreshMatches]);

  // 导航至上一个匹配项 (Shift+Enter / ArrowUp / Shift+F3 / 上一步按钮)
  const goToPrevMatch = useCallback(() => {
    const matches = ensureFreshMatches();
    if (matches.count === 0) return;
    const cur = currentIndexRef.current;
    const prev = cur <= 0 ? matches.count - 1 : cur - 1;
    currentIndexRef.current = prev;
    setCurrentIndex(prev);
    updateHighlights(matches, prev);
    const prevRange = getSearchMatchRange(matches, prev);
    if (isRangeConnected(prevRange)) {
      scrollToMatch(prevRange, scrollContainerRef.current, true);
    }
  }, [ensureFreshMatches]);

  // 关闭查找栏并清理所有高亮
  const closeFind = useCallback(() => {
    setIsFindOpen(false);
    clearHighlights();
    matchesRef.current = EMPTY_SEARCH_MATCH_INDEX;
    currentIndexRef.current = -1;
    setTotalMatches(0);
    setCurrentIndex(-1);
    setFindError(null);
  }, []);

  // 打开查找栏（支持带入选中文本）
  const openFind = useCallback((initialQuery?: string) => {
    setIsFindOpen(true);
    if (initialQuery !== undefined && initialQuery.length > 0) {
      setFindQuery(initialQuery);
    }
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  // 当搜索条件改变或文档重新渲染时触发搜索 (40ms 防抖，保障高频打字流畅)
  useEffect(() => {
    if (!isFindOpen) {
      clearHighlights();
      matchesRef.current = EMPTY_SEARCH_MATCH_INDEX;
      currentIndexRef.current = -1;
      return;
    }

    const timer = window.setTimeout(() => {
      refreshSearch(false, true);
    }, 40);

    return () => {
      window.clearTimeout(timer);
    };
  }, [isFindOpen, findQuery, caseSensitive, wholeWord, isRegex, refreshSearch, previewContent]);

  // DOM 变更守卫（修复「高亮一会儿就消失」）：
  // 预览内容由 React 异步渲染——图片懒加载、Mermaid 图表、代码高亮 Suspense 解析
  // 以及 ReactMarkdown 重挂载都会替换文本节点，导致 CSS Custom Highlight 的 Range
  // 失活、绘制消失。用 MutationObserver 监听内容树变化，静默重算并沿用当前索引，
  // 用户正在阅读的位置与高亮始终存活。
  useEffect(() => {
    const container = contentContainerRef.current;
    if (!container || typeof MutationObserver === 'undefined') return;

    let timer: number | null = null;
    const observer = new MutationObserver(() => {
      if (!isFindOpenRef.current) return;
      if (!queryRef.current.trim()) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (!isFindOpenRef.current || !queryRef.current.trim()) return;
        refreshSearch(true, false); // 沿用当前索引、绝不滚动
      }, 120);
    });
    observer.observe(container, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [refreshSearch]);

  // 组件卸载时彻底清除 DOM 高亮标签
  useEffect(() => {
    return () => {
      clearHighlights();
    };
  }, []);

  // 快捷键支持：Ctrl+F 唤起；Enter / Shift+Enter / ↑ / ↓ / F3 / Shift+F3 导航；Escape 关闭。
  // 关键设计：导航键同时挂在 window（捕获阶段）上。查找栏打开期间，焦点经常落在
  // 预览文档区（body）而非输入框（用户点击文档查看内容后焦点丢失），
  // 此时输入框自身 onKeyDown 收不到按键，必须由全局监听兜底，保证导航永不失灵。
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isCtrlF = (e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F');
      const isF3 = e.key === 'F3';
      const isEscape = e.key === 'Escape';

      const activeEl = document.activeElement as HTMLElement | null;
      const isFindWidget = !!activeEl?.closest('.markdown-find-widget');
      const isOtherInput = !!(
        activeEl &&
        !isFindWidget &&
        (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement || activeEl.isContentEditable)
      );

      if (isCtrlF) {
        const isInsidePreview = !!(scrollContainerRef.current && (scrollContainerRef.current.contains(activeEl) || activeEl === document.body));

        if (!isOtherInput || isInsidePreview || isFindWidget) {
          e.preventDefault();
          e.stopPropagation();
          const selectedText = window.getSelection()?.toString()?.trim() || '';
          openFind(selectedText && selectedText.length < 200 ? selectedText : undefined);
        }
        return;
      }

      // 查找栏打开期间的全局导航兜底：
      // - 焦点在查找输入框内 → 交给 handleFindInputKeyDown 处理（避免双触发）；
      // - 焦点在其他输入框（如 Agent 聊天框）→ 完全不干预；
      // - 焦点在文档区 / body / 其他位置 → 全局接管导航，修复「上下键失灵」。
      if (isFindOpen && !isOtherInput) {
        if (e.key === 'Enter') {
          if (isFindWidget) return;
          e.preventDefault();
          if (e.shiftKey) goToPrevMatch(); else goToNextMatch();
          return;
        }
        if (e.key === 'ArrowDown') {
          if (isFindWidget) return;
          e.preventDefault();
          goToNextMatch();
          return;
        }
        if (e.key === 'ArrowUp') {
          if (isFindWidget) return;
          e.preventDefault();
          goToPrevMatch();
          return;
        }
        if (isF3) {
          e.preventDefault();
          if (e.shiftKey) goToPrevMatch(); else goToNextMatch();
          return;
        }
      }

      if (isEscape) {
        // 仅当焦点不在其他输入框时才关闭查找栏，避免干扰其他面板的 Escape 语义
        if (isFindOpen && !isOtherInput) {
          e.preventDefault();
          closeFind();
        }
      }
    };

    // 监听 UI 事件（如点击 Header 的 FIND 按钮）
    const handleFindEvent = () => {
      const selectedText = window.getSelection()?.toString()?.trim() || '';
      openFind(selectedText && selectedText.length < 200 ? selectedText : undefined);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('ui:markdown:find', handleFindEvent);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('ui:markdown:find', handleFindEvent);
    };
  }, [isFindOpen, openFind, closeFind, goToNextMatch, goToPrevMatch]);

  // 处理查找输入框内部键盘事件
  const handleFindInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) {
        goToPrevMatch();
      } else {
        goToNextMatch();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      goToNextMatch();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      goToPrevMatch();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFind();
    } else if (e.altKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      setCaseSensitive((prev) => !prev);
    } else if (e.altKey && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      setWholeWord((prev) => !prev);
    } else if (e.altKey && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      setIsRegex((prev) => !prev);
    }
  };

  // 卸载时保存当前阅读位置（key 为文件路径，React 先移除 DOM 节点后再执行 cleanup，
  // 此时需检查 container 仍在文档中且 scrollTop > 0，避免脱离文档返回 0 冲刷缓存）
  useEffect(() => {
    return () => {
      const key = filePath || '';
      const container = scrollContainerRef.current;
      if (key && container && container.isConnected && container.scrollTop > 0) {
        markdownPreviewScrollCache.set(key, container.scrollTop);
      }
    };
  }, [filePath]);

  // 挂载或 filePath/content 变化后恢复上次阅读位置，并在内容高度稳定前持续校正
  useEffect(() => {
    const container = scrollContainerRef.current;
    const key = filePath || '';
    const saved = key ? (markdownPreviewScrollCache.get(key) ?? 0) : 0;

    userInteractedRef.current = false;

    // 清理之前的观察器与定时器
    if (restoreObserverRef.current) {
      restoreObserverRef.current.disconnect();
      restoreObserverRef.current = null;
    }
    if (restoreRafRef.current !== null) {
      cancelAnimationFrame(restoreRafRef.current);
      restoreRafRef.current = null;
    }
    if (restoreTimeoutRef.current !== null) {
      window.clearTimeout(restoreTimeoutRef.current);
      restoreTimeoutRef.current = null;
    }

    if (!container) return;

    if (saved <= 0) {
      // 未曾记录滚动位置的新文件/未滚动文件：重置到顶部，避免残留上一个文件的滚动偏移
      container.scrollTop = 0;
      restoreTargetRef.current = null;
      return;
    }

    restoreTargetRef.current = saved;
    restoreStableCountRef.current = 0;
    container.scrollTop = saved;

    let lastHeight = container.scrollHeight;
    const applyRestore = () => {
      if (restoreTargetRef.current == null || !scrollContainerRef.current) return;
      scrollContainerRef.current.scrollTop = restoreTargetRef.current;
    };
    const scheduleApply = () => {
      if (restoreRafRef.current !== null) return;
      restoreRafRef.current = requestAnimationFrame(() => {
        restoreRafRef.current = null;
        applyRestore();
      });
    };

    // 内容高度随图片/Mermaid 异步加载而增长，直接设置 scrollTop 会被后续布局覆盖。
    // 监听高度变化：变化则重置稳定计数并重新校正；连续两次观察高度不变 → 内容已稳定 → 结束校正。
    const observer = new ResizeObserver(() => {
      if (restoreTargetRef.current == null) {
        observer.disconnect();
        restoreObserverRef.current = null;
        return;
      }

      const h = container.scrollHeight;
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);

      if (h !== lastHeight) {
        lastHeight = h;
        restoreStableCountRef.current = 0;
        scheduleApply();
      } else {
        if (maxScroll >= restoreTargetRef.current || h > 0) {
          restoreStableCountRef.current++;
        }
        if (restoreStableCountRef.current >= SCROLL_STABLE_COUNT) {
          restoreTargetRef.current = null;
          observer.disconnect();
          restoreObserverRef.current = null;
          return;
        }
        scheduleApply();
      }
    });
    restoreObserverRef.current = observer;
    observer.observe(container);

    // 安全兜底：无论高度是否稳定，超时后强制结束校正（防止观察器长期残留）
    restoreTimeoutRef.current = window.setTimeout(() => {
      if (restoreTargetRef.current !== null && scrollContainerRef.current) {
        applyRestore();
        restoreTargetRef.current = null;
      }
      if (restoreObserverRef.current) {
        restoreObserverRef.current.disconnect();
        restoreObserverRef.current = null;
      }
      restoreTimeoutRef.current = null;
    }, SCROLL_RESTORE_TIMEOUT_MS);

    return () => {
      if (restoreObserverRef.current) {
        restoreObserverRef.current.disconnect();
        restoreObserverRef.current = null;
      }
      if (restoreRafRef.current !== null) {
        cancelAnimationFrame(restoreRafRef.current);
        restoreRafRef.current = null;
      }
      if (restoreTimeoutRef.current !== null) {
        window.clearTimeout(restoreTimeoutRef.current);
        restoreTimeoutRef.current = null;
      }
    };
  }, [filePath, content]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#0a0a0a]">
      {/* 浮动查找栏 (Ctrl+F) */}
      {isFindOpen && (
        <div
          className="markdown-find-widget absolute top-3 right-6 z-30 flex items-center gap-1 rounded-md border border-white/15 bg-[#141416]/95 p-1 shadow-2xl backdrop-blur-md select-none"
          role="search"
          aria-label="在 Markdown 预览中查找"
        >
          {/* 搜索输入与状态计数 */}
          <div
            className={`flex items-center gap-1.5 rounded bg-black/60 px-2 py-1 border transition-colors ${
              findError ? 'border-red-500/80' : 'border-white/10 focus-within:border-white/40'
            }`}
          >
            <Search className="h-3.5 w-3.5 text-white/40 shrink-0" />
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={handleFindInputKeyDown}
              placeholder="查找文本... (Enter 下一个)"
              className="w-36 bg-transparent text-xs text-white placeholder-white/30 outline-none font-sans"
              spellCheck={false}
            />
            <span
              className={`text-[10px] font-mono shrink-0 pl-1 ${
                findError
                  ? 'text-red-400 font-medium'
                  : findQuery && totalMatches === 0
                  ? 'text-amber-400 font-medium'
                  : 'text-white/45'
              }`}
            >
              {findError
                ? '正则错误'
                : !findQuery
                ? ''
                : totalMatches === 0
                ? '无结果'
                : `${currentIndex + 1}/${totalMatches}`}
            </span>
          </div>

          {/* 选项：区分大小写 Aa */}
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setCaseSensitive((prev) => !prev)}
            title="区分大小写 (Alt+C)"
            className={`flex h-6 w-6 items-center justify-center rounded text-[10px] font-mono font-bold transition-all ${
              caseSensitive
                ? 'bg-amber-500/25 text-amber-300 border border-amber-500/50'
                : 'text-white/40 hover:bg-white/10 hover:text-white border border-transparent'
            }`}
          >
            Aa
          </button>

          {/* 选项：全字匹配 \b */}
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setWholeWord((prev) => !prev)}
            title="全字匹配 (Alt+W)"
            className={`flex h-6 w-6 items-center justify-center rounded text-[10px] font-mono font-bold transition-all ${
              wholeWord
                ? 'bg-amber-500/25 text-amber-300 border border-amber-500/50'
                : 'text-white/40 hover:bg-white/10 hover:text-white border border-transparent'
            }`}
          >
            \b
          </button>

          {/* 选项：正则表达式 .* */}
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setIsRegex((prev) => !prev)}
            title="正则表达式 (Alt+R)"
            className={`flex h-6 w-6 items-center justify-center rounded text-[10px] font-mono font-bold transition-all ${
              isRegex
                ? 'bg-amber-500/25 text-amber-300 border border-amber-500/50'
                : 'text-white/40 hover:bg-white/10 hover:text-white border border-transparent'
            }`}
          >
            .*
          </button>

          <div className="h-4 w-[1px] bg-white/10 mx-0.5" />

          {/* 上一个匹配项 */}
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={goToPrevMatch}
            disabled={totalMatches === 0}
            title="上一个匹配项 (Shift+Enter / Shift+F3 / ↑)"
            className="flex h-6 w-6 items-center justify-center rounded text-white/60 hover:bg-white/10 hover:text-white disabled:opacity-25 disabled:pointer-events-none transition-all"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>

          {/* 下一个匹配项 */}
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={goToNextMatch}
            disabled={totalMatches === 0}
            title="下一个匹配项 (Enter / F3 / ↓)"
            className="flex h-6 w-6 items-center justify-center rounded text-white/60 hover:bg-white/10 hover:text-white disabled:opacity-25 disabled:pointer-events-none transition-all"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>

          {/* 关闭查找栏 */}
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={closeFind}
            title="关闭 (Escape)"
            className="flex h-6 w-6 items-center justify-center rounded text-white/40 hover:bg-white/10 hover:text-white transition-all ml-0.5"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 可滚动预览内容容器 */}
      <div 
        ref={scrollContainerRef} 
        onScroll={handleScroll}
        onWheel={handleUserInteraction}
        onTouchMove={handleUserInteraction}
        onPointerDown={handleUserInteraction}
        className="h-full w-full overflow-auto px-8 pb-8 pt-px font-sans scrollbar-thin scrollbar-thumb-white/10 scrollbar-track-transparent"
      >
        <div ref={contentContainerRef} className="markdown-body max-w-4xl mx-auto" data-markdown-mode={markdownChunks.length > 1 ? 'chunked' : 'single'}>
          {markdownChunks.length > 1 ? (
            <ChunkedMarkdownDocument
              chunks={markdownChunks}
              filePath={filePath}
              workspaceRoot={workspaceRoot}
              forceRenderAll={isFindOpen}
            />
          ) : (
            <MarkdownDocument content={previewContent} filePath={filePath} workspaceRoot={workspaceRoot} />
          )}
        </div>
      </div>

      <style>{`
        .markdown-body {
          color: rgba(255, 255, 255, 0.7);
          font-size: 9pt;
          line-height: 1.8;
          font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }
        
        .markdown-body p {
          margin-bottom: 20px;
        }

        .markdown-body > * {
          content-visibility: auto;
          contain-intrinsic-size: auto 120px;
        }

        .markdown-body > .markdown-chunk {
          content-visibility: auto;
          contain-intrinsic-size: auto 600px;
        }

        .markdown-body > .markdown-chunk-placeholder {
          content-visibility: auto;
        }

        .markdown-body > .markdown-chunk:first-child > :first-child {
          margin-top: 0 !important;
        }

        .markdown-body strong {
          color: #fff;
          font-weight: 800;
        }

        /* 修复预览首屏顶部留白：首个元素不应再叠加标题 mt-* */
        .markdown-body > :first-child {
          margin-top: 0 !important;
        }

        /* 移除 Mermaid 本身可能自带的背景色，强制透明 */
        .mermaid {
          background: transparent !important;
        }

        /* CSS Custom Highlight API 高亮样式（原生渲染层绘制，零 DOM 侵入，完全避免破坏 React Virtual DOM 树） */
        ::highlight(md-search-match) {
          background-color: rgba(234, 179, 8, 0.45);
          color: #ffffff;
        }

        ::highlight(md-search-current) {
          background-color: #f59e0b;
          color: #000000;
        }
      `}</style>
    </div>
  );
};

// ── 链接渲染组件（区分外部 URL / 工作区相对链接 / 锚点） ──
// 2026.08 修复：preview 视图中点击工作区内的文件链接（如 docs/user/guide/python-sdk.md）时，
// 之前在 target=_blank 下新开窗口（裸相对路径甚至退化为 href="#"），
// 现改为解析为「相对于 workspaceRoot 的相对路径」，并通过 ui:file:select
// 事件在当前窗口的文件编辑器中打开；仅 http/https/mailto/tel 外部链接保持新窗口。

interface MarkdownLinkProps {
  href?: string;
  children?: React.ReactNode;
  filePath?: string;
  workspaceRoot?: string | null;
}

const MarkdownLink: React.FC<MarkdownLinkProps> = ({ href, children, filePath, workspaceRoot }) => {
  const raw = String(href || '').trim();
  const isExternal = /^(https?:|mailto:|tel:)/i.test(raw);

  const handleClick = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!raw || raw === '#') return;

    // 锚点：在当前预览内滚动定位（不再新开窗口）
    if (raw.startsWith('#')) {
      e.preventDefault();
      const id = raw.slice(1);
      if (id) {
        const target = document.getElementById(id);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }

    // 工作区相对链接：解析路径 → 在当前窗口的编辑器中打开
    if (!isExternal) {
      e.preventDefault();
      // 候选路径：标准 Markdown（MD 目录相对）优先，工作区根相对兜底；
      // 按存在性校验选取第一个真实存在的文件
      const candidates = resolveMarkdownLinkCandidates(raw, filePath);
      if (candidates.length === 0) return;
      let resolved = candidates[0];
      try {
        for (const candidate of candidates) {
          const res = await electronBridge.fileExists({
            filePath: candidate,
            root: workspaceRoot || undefined,
          });
          if (res?.success && res.exists) {
            resolved = candidate;
            break;
          }
        }
      } catch {
        // 存在性检查失败：退回首选候选
      }
      if (resolved) {
        console.log(`[MarkdownPreview] Opening workspace file from link: ${resolved}`);
        window.dispatchEvent(new CustomEvent('ui:file:select', { detail: resolved }));
      }
      return;
    }
    // 外部链接：保持默认行为（新窗口）
  };

  return (
    <a
      href={isExternal ? raw : raw.startsWith('#') ? raw : '#'}
      target={isExternal ? '_blank' : undefined}
      rel="noopener noreferrer nofollow"
      onClick={handleClick}
      className="text-white underline decoration-white/20 hover:decoration-white/60 transition-all"
    >
      {children}
    </a>
  );
};

// ── 图片渲染组件（处理加载失败、外部链接、暗色主题） ──

interface MarkdownImageProps {
  src?: string;
  alt?: string;
  filePath?: string;
  workspaceRoot?: string | null;
}

const MarkdownImage: React.FC<MarkdownImageProps> = ({ src, alt, filePath, workspaceRoot }) => {
  const rawSrc = String(src || '').trim();
  const isExternal = /^https?:\/\//i.test(rawSrc);
  const isDataUri = rawSrc.startsWith('data:');
  const isLocalRelative = Boolean(rawSrc) && !isExternal && !isDataUri;
  const [error, setError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(
    () => !isLocalRelative || !workspaceRoot || typeof IntersectionObserver === 'undefined'
  );
  const imageContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isLocalRelative || isNearViewport) return;
    const target = imageContainerRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    return observePreviewTarget(target, () => setIsNearViewport(true));
  }, [isLocalRelative, isNearViewport]);

  // 本地相对路径解析 effect
  useEffect(() => {
    if (!isLocalRelative || !isNearViewport || !workspaceRoot) return;

    let cancelled = false;

    const resolveAndLoad = async () => {
      // 候选路径：标准 Markdown（MD 目录相对）优先，工作区根相对兜底，
      // 与编辑器 Ctrl+点击链接的解析逻辑保持一致
      const candidates = resolveMarkdownLinkCandidates(rawSrc, filePath);
      if (candidates.length === 0) {
        if (!cancelled) setError(true);
        return;
      }

      for (const candidate of candidates) {
        try {
          const result = await electronBridge.readFileBinary({
            filePath: candidate,
            root: workspaceRoot,
          });

          if (cancelled) return;

          if (result?.success && result.base64) {
            // 单图上限 30MB：整文件 base64 会同时驻留字符串与 DOM，大图文档可占数百 MB。
            if (estimateBase64Bytes(result.base64) > 30 * 1024 * 1024) {
              if (!cancelled) setError(true);
              return;
            }
            const mime = result.mimeType || guessMimeFromExt(candidate);
            setResolvedSrc(`data:${mime};base64,${result.base64}`);
            return;
          }
          // 该候选不存在/读取失败：继续尝试下一个候选
        } catch {
          // 该候选读取异常：继续尝试下一个候选
        }
      }

      if (!cancelled) setError(true);
    };

    resolveAndLoad();
    return () => { cancelled = true; };
  }, [isLocalRelative, isNearViewport, rawSrc, filePath, workspaceRoot]);

  if (!rawSrc) {
    return <ImagePlaceholder reason="无图片来源" />;
  }

  if (isLocalRelative && !isNearViewport) {
    return (
      <div ref={imageContainerRef} className="my-4 flex min-h-[56px] items-center gap-2 rounded-sm border border-white/5 bg-white/[0.02] px-4 py-3">
        <div className="h-3 w-3 rounded-full bg-white/10" />
        <span className="text-[8pt] text-white/30">图片滚动到附近时加载: {rawSrc}</span>
      </div>
    );
  }

  // 本地图片解析失败
  if (isLocalRelative && (!workspaceRoot || error)) {
    return <ImagePlaceholder reason={`图片未找到: ${alt || rawSrc}`} />;
  }

  if (isLocalRelative && !resolvedSrc) {
    return (
      <div ref={imageContainerRef} className="my-4 flex items-center gap-2 rounded-sm border border-white/5 bg-white/[0.02] px-4 py-3">
        <div className="h-3 w-3 animate-pulse rounded-full bg-white/10" />
        <span className="text-[8pt] text-white/30">读取本地图片: {rawSrc}</span>
      </div>
    );
  }

  // 最终使用的 src
  const finalSrc = resolvedSrc || rawSrc;

  // 图片加载失败（外部 URL）
  if (error && !isLocalRelative) {
    return <ImagePlaceholder reason={alt || '图片加载失败'} />;
  }

  return (
    <span ref={imageContainerRef} className="my-4 block">
      {!loaded && (
        <div className="mb-2 flex items-center gap-2 rounded-sm border border-white/5 bg-white/[0.02] px-4 py-3">
          <div className="h-3 w-3 animate-pulse rounded-full bg-white/10" />
          <span className="text-[8pt] text-white/30">加载图片中...</span>
        </div>
      )}
      {/*
        图片渲染修复说明：
        - 不能使用 loading="lazy" + 初始 display:none（hidden）的组合：
          Chromium 对懒加载图片的加载决策依赖元素布局与视口接近度，
          display:none 状态下懒加载图片不会发起网络请求，
          而解除 hidden 又依赖 onLoad 事件 → 形成死锁，图片永远无法渲染。
        - 改为始终渲染在布局流中，用 opacity 过渡展示，避免死锁。
        - referrerPolicy="no-referrer"：Electron 页面源为 file:// 或 localhost，
          默认 Referer 可能触发目标站点防盗链，禁用 Referer 提升兼容性。
      */}
      <img
        src={finalSrc}
        alt={alt || ''}
        loading={isExternal ? 'lazy' : 'eager'}
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => setError(true)}
        referrerPolicy="no-referrer"
        className={`max-w-full rounded-sm transition-opacity duration-300 ${loaded ? 'opacity-100' : 'opacity-0'}`}
        style={{ maxHeight: '400px', objectFit: 'contain' }}
      />
    </span>
  );
};

const ImagePlaceholder: React.FC<{ reason: string }> = ({ reason }) => (
  <div className="my-4 flex items-center gap-3 rounded-sm border border-white/10 bg-white/[0.02] px-4 py-3">
    <svg className="h-5 w-5 shrink-0 text-white/25" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 15.75l5.159-5.159a2.25 2.25 0 013.182 0l5.159 5.159m-1.5-1.5l1.409-1.409a2.25 2.25 0 013.182 0l2.909 2.909M3.75 21h16.5A2.25 2.25 0 0022.5 18.75V5.25A2.25 2.25 0 0020.25 3H3.75A2.25 2.25 0 001.5 5.25v13.5A2.25 2.25 0 003.75 21z" />
    </svg>
    <span className="text-[9pt] text-white/35">{reason}</span>
  </div>
);

/** 根据文件扩展名猜测 MIME 类型（供本地图片 base64 内联使用） */
function guessMimeFromExt(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const mimeMap: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    tiff: 'image/tiff',
    tif: 'image/tiff',
  };
  return mimeMap[ext] || 'image/png';
}
