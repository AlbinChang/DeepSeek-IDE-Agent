import { createIndexedCsvDataset, sliceIndexedCsvPage } from './csvParser';
import type { CsvData, IndexedCsvDataset } from './csvParser';
import type { CsvWorkerRequest, CsvWorkerResponse, CsvPage } from './csvParserClient';

export const CSV_ROW_PAGE_SIZE = 500;
export const CSV_COLUMN_PAGE_SIZE = 50;

interface CsvDataset {
  sessionId: number;
  data: IndexedCsvDataset;
}

/** Slice only the requested window; the complete dataset never leaves the worker. */
export function sliceCsvPage(
  data: CsvData,
  sessionId: number,
  rowOffset: number,
  columnOffset: number,
): CsvPage {
  const totalRows = data.rows.length;
  const totalColumns = data.headers.length;
  const safeRowOffset = Math.min(totalRows, Math.max(0, Math.trunc(rowOffset)));
  const safeColumnOffset = Math.min(totalColumns, Math.max(0, Math.trunc(columnOffset)));

  return {
    sessionId,
    delimiter: data.delimiter,
    totalRows,
    totalColumns,
    rowOffset: safeRowOffset,
    columnOffset: safeColumnOffset,
    headers: data.headers.slice(safeColumnOffset, safeColumnOffset + CSV_COLUMN_PAGE_SIZE),
    rows: data.rows
      .slice(safeRowOffset, safeRowOffset + CSV_ROW_PAGE_SIZE)
      .map((row) => row.slice(safeColumnOffset, safeColumnOffset + CSV_COLUMN_PAGE_SIZE)),
  };
}

/**
 * Current-dataset protocol used by the dedicated worker. A new parse invalidates
 * the previous session before parsing, including when the new parse later fails.
 */
export function createCsvWorkerMessageHandler(
  postMessage: (message: CsvWorkerResponse) => void,
): (event: MessageEvent<CsvWorkerRequest>) => void {
  let currentDataset: CsvDataset | null = null;
  let nextSessionId = 0;

  return ({ data: request }) => {
    try {
      if (request.type === 'parse') {
        currentDataset = null;
        const sessionId = ++nextSessionId;
        const data = createIndexedCsvDataset(request.content, request.isTsv);
        if (!data) {
          postMessage({ requestId: request.requestId, result: null });
          return;
        }
        currentDataset = { sessionId, data };
        postMessage({
          requestId: request.requestId,
          result: sliceIndexedCsvPage(
            data,
            sessionId,
            0,
            0,
            CSV_ROW_PAGE_SIZE,
            CSV_COLUMN_PAGE_SIZE,
          ),
        });
        return;
      }

      if (!currentDataset || currentDataset.sessionId !== request.sessionId) {
        throw new Error('CSV dataset session is stale');
      }
      postMessage({
        requestId: request.requestId,
        result: sliceIndexedCsvPage(
          currentDataset.data,
          currentDataset.sessionId,
          request.rowOffset,
          request.columnOffset,
          CSV_ROW_PAGE_SIZE,
          CSV_COLUMN_PAGE_SIZE,
        ),
      });
    } catch (error) {
      postMessage({
        requestId: request.requestId,
        error: error instanceof Error ? error.message : 'CSV parsing failed',
      });
    }
  };
}
