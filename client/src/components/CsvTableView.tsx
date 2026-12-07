import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { TableVirtuoso } from 'react-virtuoso';
import type { TableComponents, TableVirtuosoHandle } from 'react-virtuoso';
import { StaleCsvParseError } from '@/utils/csvParserClient';
import type { CsvPage } from '@/utils/csvParserClient';
import { CSV_COLUMN_PAGE_SIZE, CSV_ROW_PAGE_SIZE } from '@/utils/csvParserProtocol';

interface SelectedCell {
  rowIndex: number;
  columnIndex: number;
  value: string;
}

export interface CsvTableViewProps {
  csvData: CsvPage;
  fileName: string;
  onLoadPage: (rowOffset: number, columnOffset: number) => Promise<CsvPage>;
}

const tableComponents: TableComponents<string[]> = {
  Table: ({ children, style }) => (
    <table
      className="border-collapse text-[9pt] font-mono"
      style={{ ...style, minWidth: '100%', width: 'max-content' }}
    >
      {children}
    </table>
  ),
};

async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }

  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  if (!copied) throw new Error('Copy command failed');
}

const formatRange = (offset: number, length: number): string =>
  length === 0 ? '0-0' : `${offset + 1}-${offset + length}`;

export const CsvTableView: React.FC<CsvTableViewProps> = ({ csvData, fileName, onLoadPage }) => {
  const [page, setPage] = useState(csvData);
  const [pageLoading, setPageLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const pageRequestRef = useRef(0);
  const virtuosoRef = useRef<TableVirtuosoHandle>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const dialogTitleId = useId();

  useEffect(() => {
    pageRequestRef.current++;
    setPage(csvData);
    setPageLoading(false);
    setPageError(null);
    setSelectedCell(null);
    requestAnimationFrame(() => virtuosoRef.current?.scrollToIndex({ index: 0, align: 'start' }));
  }, [csvData]);

  const loadPage = async (rowOffset: number, columnOffset: number) => {
    const requestId = ++pageRequestRef.current;
    setPageLoading(true);
    setPageError(null);
    setSelectedCell(null);
    try {
      const nextPage = await onLoadPage(rowOffset, columnOffset);
      if (pageRequestRef.current === requestId) {
        setPage(nextPage);
        if (nextPage.rowOffset !== page.rowOffset) {
          requestAnimationFrame(() => virtuosoRef.current?.scrollToIndex({ index: 0, align: 'start' }));
        }
      }
    } catch (error) {
      if (pageRequestRef.current !== requestId || error instanceof StaleCsvParseError) return;
      setPageError(error instanceof Error ? error.message : 'CSV 分页加载失败');
    } finally {
      if (pageRequestRef.current === requestId) setPageLoading(false);
    }
  };

  const openCell = (cell: SelectedCell, trigger: HTMLButtonElement) => {
    triggerRef.current = trigger;
    setCopyState('idle');
    setSelectedCell(cell);
  };

  const closeCell = useCallback(() => {
    setSelectedCell(null);
    const trigger = triggerRef.current;
    requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus();
    });
  }, []);

  useEffect(() => {
    if (!selectedCell) return;
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeCell();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [selectedCell, closeCell]);

  const handleCopy = async () => {
    if (!selectedCell) return;
    try {
      await copyText(selectedCell.value);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  const hasPreviousRows = page.rowOffset > 0;
  const hasNextRows = page.rowOffset + page.rows.length < page.totalRows;
  const hasPreviousColumns = page.columnOffset > 0;
  const hasNextColumns = page.columnOffset + page.headers.length < page.totalColumns;

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#161b22] px-3 py-1.5">
        <span className="text-[9pt] text-white/50">
          {fileName} — {page.totalRows} 行 × {page.totalColumns} 列
          （当前行 {formatRange(page.rowOffset, page.rows.length)}，列 {formatRange(page.columnOffset, page.headers.length)}）
        </span>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[8pt] text-white/30">点击单元格查看完整值</span>
          {(page.totalRows > CSV_ROW_PAGE_SIZE || page.rows.length === 0) && (
            <nav className="flex items-center gap-1" aria-label="表格行分页">
              <button
                type="button"
                aria-label="上一页行"
                disabled={!hasPreviousRows || pageLoading}
                className="rounded px-2 py-0.5 text-[8pt] text-white/60 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-30"
                onClick={() => void loadPage(Math.max(0, page.rowOffset - CSV_ROW_PAGE_SIZE), page.columnOffset)}
              >
                上一页
              </button>
              <span className="text-[8pt] text-white/40" aria-live="polite">
                行 {formatRange(page.rowOffset, page.rows.length)} / {page.totalRows}
              </span>
              <button
                type="button"
                aria-label="下一页行"
                disabled={!hasNextRows || pageLoading}
                className="rounded px-2 py-0.5 text-[8pt] text-white/60 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-30"
                onClick={() => void loadPage(page.rowOffset + CSV_ROW_PAGE_SIZE, page.columnOffset)}
              >
                下一页
              </button>
            </nav>
          )}
          {(page.totalColumns > CSV_COLUMN_PAGE_SIZE || page.headers.length === 0) && (
            <nav className="flex items-center gap-1" aria-label="表格列分页">
              <button
                type="button"
                aria-label="上一页列"
                disabled={!hasPreviousColumns || pageLoading}
                className="rounded px-2 py-0.5 text-[8pt] text-white/60 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-30"
                onClick={() => void loadPage(page.rowOffset, Math.max(0, page.columnOffset - CSV_COLUMN_PAGE_SIZE))}
              >
                上一页
              </button>
              <span className="text-[8pt] text-white/40" aria-live="polite">
                列 {formatRange(page.columnOffset, page.headers.length)} / {page.totalColumns}
              </span>
              <button
                type="button"
                aria-label="下一页列"
                disabled={!hasNextColumns || pageLoading}
                className="rounded px-2 py-0.5 text-[8pt] text-white/60 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-30"
                onClick={() => void loadPage(page.rowOffset, page.columnOffset + CSV_COLUMN_PAGE_SIZE)}
              >
                下一页
              </button>
            </nav>
          )}
          {pageLoading && <span role="status" className="text-[8pt] text-white/40">正在加载分页...</span>}
          {pageError && <span role="alert" className="text-[8pt] text-red-400">{pageError}</span>}
        </div>
      </div>

      <div className="min-h-0 flex-1" data-testid="csv-virtualized-table">
        <TableVirtuoso
          ref={virtuosoRef}
          data={page.rows}
          style={{ height: '100%' }}
          fixedItemHeight={32}
          defaultItemHeight={32}
          initialItemCount={Math.min(30, page.rows.length)}
          increaseViewportBy={160}
          components={tableComponents}
          fixedHeaderContent={() => (
            <tr className="bg-[#21262d]">
              <th className="sticky left-0 z-20 whitespace-nowrap border-b border-r border-white/10 bg-[#21262d] px-3 py-1.5 text-left text-[8pt] font-bold text-white/40 select-none">
                #
              </th>
              {page.headers.map((header, visibleColumnIndex) => {
                const columnIndex = page.columnOffset + visibleColumnIndex;
                return (
                  <th
                    key={columnIndex}
                    className="whitespace-nowrap border-b border-white/10 bg-[#21262d] px-3 py-1.5 text-left text-[8pt] font-bold text-white/70"
                    title={header}
                  >
                    {header || `Col ${columnIndex + 1}`}
                  </th>
                );
              })}
            </tr>
          )}
          itemContent={(visibleRowIndex) => {
            const row = page.rows[visibleRowIndex];
            // Virtuoso may briefly call itemContent with an old index while the
            // data shrinks from a full page to a short final page.
            if (!row) return null;
            const rowIndex = page.rowOffset + visibleRowIndex;
            return (
              <>
                <td className="sticky left-0 z-10 whitespace-nowrap border-r border-white/5 bg-[#0d1117] px-3 py-1 text-[8pt] text-white/25 select-none">
                  {rowIndex + 1}
                </td>
                {page.headers.map((_, visibleColumnIndex) => {
                  const columnIndex = page.columnOffset + visibleColumnIndex;
                  const cell = row[visibleColumnIndex] ?? '';
                  return (
                    <td key={columnIndex} className="max-w-[360px] border-b border-white/5 px-1 py-0.5 text-white/80">
                      <button
                        type="button"
                        className="block w-full max-w-[340px] truncate rounded px-2 py-0.5 text-left whitespace-nowrap outline-none hover:bg-white/10 focus-visible:ring-1 focus-visible:ring-white/50"
                        aria-label={`查看第 ${rowIndex + 1} 行第 ${columnIndex + 1} 列的完整值`}
                        onClick={(event) => openCell({ rowIndex, columnIndex, value: cell }, event.currentTarget)}
                      >
                        {cell}
                      </button>
                    </td>
                  );
                })}
              </>
            );
          }}
        />
      </div>

      {selectedCell && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeCell();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={dialogTitleId}
            className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-md border border-white/15 bg-[#161b22] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
              <h2 id={dialogTitleId} className="text-[10pt] font-medium text-white/80">
                第 {selectedCell.rowIndex + 1} 行，第 {selectedCell.columnIndex + 1} 列
              </h2>
              <button
                ref={closeButtonRef}
                type="button"
                className="rounded px-2 py-1 text-[9pt] text-white/50 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/50"
                onClick={closeCell}
              >
                关闭
              </button>
            </div>
            <pre className="custom-scrollbar min-h-24 flex-1 overflow-auto px-4 py-3 text-[9pt] break-words whitespace-pre-wrap text-white/85">
              {selectedCell.value}
            </pre>
            <div className="flex items-center gap-3 border-t border-white/10 px-4 py-3">
              <button
                type="button"
                className="rounded bg-white/10 px-2 py-1.5 text-[9pt] text-white/80 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/50"
                onClick={handleCopy}
              >
                复制完整值
              </button>
              {copyState === 'copied' && <span role="status" className="text-[8pt] text-emerald-400">已复制</span>}
              {copyState === 'failed' && <span role="status" className="text-[8pt] text-red-400">复制失败</span>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
