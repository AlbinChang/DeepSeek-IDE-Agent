/**
 * xlsx 预览解析（纯函数，Worker 与主线程共用）。
 *
 * 性能要点：
 * - 只按 range 读取「前 N 行 × 前 M 列」的单元格，大表不做整表 JSON 化；
 * - 关闭样式/公式/主题等与只读预览无关的解析，降低内存与耗时；
 * - 逐单元格取 `w`（格式化文本）优先，保证百分比/金额等显示与 Excel 一致。
 */
import * as XLSX from 'xlsx';
import {
    OFFICE_XLSX_MAX_COLUMNS,
    OFFICE_XLSX_MAX_ROWS,
    type XlsxPreviewResult,
    type XlsxSheetPreview,
} from './officePreview';

export interface ParseXlsxOptions {
    maxRows?: number;
    maxColumns?: number;
}

function formatCellValue(cell: XLSX.CellObject | undefined): string {
    if (!cell) return '';
    if (typeof cell.w === 'string' && cell.w.length > 0) return cell.w;
    const value = cell.v;
    if (value === undefined || value === null) return '';
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return String(value);
}

export function parseXlsxForPreview(buffer: ArrayBuffer, options: ParseXlsxOptions = {}): XlsxPreviewResult {
    const maxRows = Math.max(1, options.maxRows ?? OFFICE_XLSX_MAX_ROWS);
    const maxColumns = Math.max(1, options.maxColumns ?? OFFICE_XLSX_MAX_COLUMNS);

    const workbook = XLSX.read(buffer, {
        type: 'array',
        cellDates: true,
        cellStyles: false,
        cellFormula: false,
        cellNF: false,
        bookVBA: false,
        dense: false,
    });

    const sheets: XlsxSheetPreview[] = [];
    let skippedSheets = 0;
    let truncated = false;

    for (const name of workbook.SheetNames) {
        const sheet = workbook.Sheets[name];
        const reference = sheet?.['!ref'];
        if (!sheet || typeof reference !== 'string' || reference.length === 0) {
            skippedSheets += 1;
            continue;
        }

        const range = XLSX.utils.decode_range(reference);
        const sourceRows = range.e.r - range.s.r + 1;
        const sourceColumns = range.e.c - range.s.c + 1;
        const rowsToRead = Math.min(sourceRows, maxRows + 1);
        const columnsToRead = Math.min(sourceColumns, maxColumns);

        const matrix: string[][] = [];
        for (let rowIndex = 0; rowIndex < rowsToRead; rowIndex += 1) {
            const row: string[] = [];
            for (let columnIndex = 0; columnIndex < columnsToRead; columnIndex += 1) {
                const address = XLSX.utils.encode_cell({
                    r: range.s.r + rowIndex,
                    c: range.s.c + columnIndex,
                });
                row.push(formatCellValue(sheet[address]));
            }
            matrix.push(row);
        }

        const headerCells = matrix[0] ?? [];
        const headers = headerCells.map((value, index) => (value.length > 0 ? value : `列${index + 1}`));
        const body = matrix.slice(1).filter((row) => row.some((value) => value.length > 0));
        const sheetTruncated = sourceRows > rowsToRead || sourceColumns > columnsToRead;
        if (sheetTruncated) truncated = true;

        sheets.push({
            name,
            headers,
            rows: body,
            totalRows: body.length,
            totalColumns: columnsToRead,
            truncated: sheetTruncated,
        });
    }

    return { sheets, skippedSheets, truncated };
}