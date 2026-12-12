import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { parseXlsxForPreview } from '@/utils/xlsxParse';

function buildWorkbook(): ArrayBuffer {
    const book = XLSX.utils.book_new();
    const detail = XLSX.utils.aoa_to_sheet([
        ['月份', '收入', '同比'],
        ['10月', 420, '12%'],
        ['11月', 436, '17%'],
        ['', '', ''],
    ]);
    XLSX.utils.book_append_sheet(book, detail, '明细');
    const empty = XLSX.utils.aoa_to_sheet([]);
    XLSX.utils.book_append_sheet(book, empty, '空表');
    return XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

function buildLargeWorkbook(rows: number, columns: number): ArrayBuffer {
    const book = XLSX.utils.book_new();
    const matrix: (string | number)[][] = [Array.from({ length: columns }, (_, index) => `列${index + 1}`)];
    for (let row = 1; row <= rows; row += 1) {
        matrix.push(Array.from({ length: columns }, (_, column) => row * 10 + column));
    }
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(matrix), '明细');
    return XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

describe('parseXlsxForPreview', () => {
    it('解析表头与数据行，跳过空工作表并过滤全空行', () => {
        const result = parseXlsxForPreview(buildWorkbook());

        expect(result.sheets.map((sheet) => sheet.name)).toEqual(['明细']);
        expect(result.skippedSheets).toBe(1);
        expect(result.truncated).toBe(false);

        const [sheet] = result.sheets;
        expect(sheet.headers).toEqual(['月份', '收入', '同比']);
        expect(sheet.totalRows).toBe(2);
        expect(sheet.rows).toEqual([['10月', '420', '12%'], ['11月', '436', '17%']]);
    });

    it('按 maxRows/maxColumns 截断并标记，避免大表撑爆内存', () => {
        const result = parseXlsxForPreview(buildWorkbook(), { maxRows: 1, maxColumns: 2 });

        const [sheet] = result.sheets;
        expect(result.truncated).toBe(true);
        expect(sheet.truncated).toBe(true);
        expect(sheet.headers).toEqual(['月份', '收入']);
        expect(sheet.rows).toHaveLength(1);
        expect(sheet.totalColumns).toBe(2);
    });

    it('跨工作表共用 maxCells 预算，超限时整体标记截断', () => {
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
            ['a', 'b', 'c'],
            ['1', '2', '3'],
            ['4', '5', '6'],
        ]), '一');
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
            ['d', 'e', 'f'],
            ['7', '8', '9'],
        ]), '二');
        const buffer = XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

        const result = parseXlsxForPreview(buffer, { maxCells: 8 });

        expect(result.truncated).toBe(true);
        expect(result.sheets.length).toBeLessThanOrEqual(2);
    });

    it('5000 行 × 8 列解析在预算内完成（性能基线）', () => {
        const buffer = buildLargeWorkbook(5000, 8);
        const started = performance.now();
        const result = parseXlsxForPreview(buffer);
        const elapsed = performance.now() - started;
        console.log(`[xlsx parse perf] bytes=${buffer.byteLength} rows=${result.sheets[0].totalRows} elapsed=${elapsed.toFixed(1)}ms`);

        expect(result.sheets[0].totalRows).toBe(5000);
        expect(result.sheets[0].headers[0]).toBe('列1');
        // 开发机实测 ~100ms；阈值留足 CI 抖动余量。
        expect(elapsed).toBeLessThan(2000);
    });
});