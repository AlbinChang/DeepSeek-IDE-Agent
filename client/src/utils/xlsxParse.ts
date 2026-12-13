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
    OFFICE_XLSX_MAX_TOTAL_CELLS,
    type XlsxPreviewResult,
    type XlsxSheetPreview,
} from './officePreview';

export interface ParseXlsxOptions {
    maxRows?: number;
    maxColumns?: number;
    /** 跨工作表共享的总单元格预算（默认 300000）。 */
    maxCells?: number;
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
        // 让 SheetJS 在解析阶段就停在前 N 行，避免为预览整份工作表做 XML 解析。
        sheetRows: maxRows + 1,
    });

    const sheets: XlsxSheetPreview[] = [];
    const maxCells = Math.max(1, options.maxCells ?? OFFICE_XLSX_MAX_TOTAL_CELLS);
    let consumedCells = 0;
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
        // sheetRows 截断时 SheetJS 把完整范围写到 !fullref，!ref 只剩前 N 行；
        // 不读 fullref 会让真实行数丢失，截断提示永远不出现。
        const fullReference = sheet['!fullref'];
        const fullRange = typeof fullReference === 'string' && fullReference.length > 0
            ? XLSX.utils.decode_range(fullReference)
            : range;
        const sourceRows = fullRange.e.r - fullRange.s.r + 1;
        const sourceColumns = range.e.c - range.s.c + 1;
        const columnsToRead = Math.min(sourceColumns, maxColumns);

        // 跨工作表共享单元格预算：预算耗尽后停止解析后续工作表并标记截断。
        const remainingCells = maxCells - consumedCells;
        if (remainingCells <= 0) {
            truncated = true;
            break;
        }
        const rowsBudget = Math.max(1, Math.floor(remainingCells / columnsToRead));
        const rowsToRead = Math.min(sourceRows, maxRows + 1, rowsBudget);
        consumedCells += rowsToRead * columnsToRead;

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