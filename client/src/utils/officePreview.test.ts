import { describe, expect, it } from 'vitest';
import {
    OFFICE_PREVIEW_MAX_BYTES,
    OFFICE_XLSX_MAX_COLUMNS,
    OFFICE_XLSX_MAX_ROWS,
    base64ToArrayBuffer,
    formatOfficeBytes,
    resolveOfficePreviewKind,
} from '@/utils/officePreview';

describe('officePreview 公共契约', () => {
    it('按扩展名识别可只读预览的 Office 格式（含宏格式与大小写）', () => {
        expect(resolveOfficePreviewKind('docs/quarter.docx')).toBe('docx');
        expect(resolveOfficePreviewKind('C:\\work\\report.DOCM')).toBe('docx');
        expect(resolveOfficePreviewKind('data/book.xlsx')).toBe('xlsx');
        expect(resolveOfficePreviewKind('Book.XLSM')).toBe('xlsx');
        expect(resolveOfficePreviewKind('deck.pptx')).toBe('pptx');
        expect(resolveOfficePreviewKind('deck.PPTM')).toBe('pptx');
        expect(resolveOfficePreviewKind('readme.md')).toBeNull();
        expect(resolveOfficePreviewKind('legacy.doc')).toBeNull();
        expect(resolveOfficePreviewKind('legacy.xls')).toBeNull();
        expect(resolveOfficePreviewKind('no-extension')).toBeNull();
    });

    it('把 IPC 返回的 base64 还原成二进制，并保留 UTF-8 字节', () => {
        const buffer = base64ToArrayBuffer('QUJD');
        expect(Array.from(new Uint8Array(buffer))).toEqual([65, 66, 67]);

        const encoded = new TextEncoder().encode('经营报告');
        const utf8Base64 = btoa(String.fromCharCode(...encoded));
        const decoded = new Uint8Array(base64ToArrayBuffer(utf8Base64));
        expect(new TextDecoder().decode(decoded)).toBe('经营报告');
    });

    it('体积格式与上限常量保持稳定', () => {
        expect(formatOfficeBytes(512)).toBe('512B');
        expect(formatOfficeBytes(2048)).toBe('2.0KB');
        expect(formatOfficeBytes(5 * 1024 * 1024)).toBe('5.0MB');
        expect(OFFICE_PREVIEW_MAX_BYTES).toBe(30 * 1024 * 1024);
        expect(OFFICE_XLSX_MAX_ROWS).toBeGreaterThanOrEqual(10_000);
        expect(OFFICE_XLSX_MAX_COLUMNS).toBeGreaterThanOrEqual(32);
    });
});