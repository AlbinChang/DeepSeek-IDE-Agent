/**
 * Office 只读预览的公共契约：格式判定、大小限制、base64 解码与结构化数据类型。
 *
 * 设计取舍（见 docs/office-preview.md）：
 * - docx / pptx 交给浏览器端渲染库（docx-preview / pptx-preview），保真优先、无外部进程；
 * - xlsx 用 SheetJS 解析成行数据后走虚拟表格，解析放在 Web Worker，避免主线程卡顿。
 */

export type OfficePreviewKind = 'docx' | 'xlsx' | 'pptx';

/** 超过该体积不进入预览（解析与 DOM 规模都会失控），由编辑器提示用户。 */
export const OFFICE_PREVIEW_MAX_BYTES = 30 * 1024 * 1024;
/** 单个工作簿最多预览的行数（超出部分截断并在界面提示）。 */
export const OFFICE_XLSX_MAX_ROWS = 20_000;
/** 单个工作簿最多预览的列数。 */
export const OFFICE_XLSX_MAX_COLUMNS = 64;

const OFFICE_EXTENSIONS: Record<string, OfficePreviewKind> = {
    docx: 'docx',
    docm: 'docx',
    xlsx: 'xlsx',
    xlsm: 'xlsx',
    pptx: 'pptx',
    pptm: 'pptx',
};

/** 以扩展名判断可预览的 Office 格式；其他文件返回 null。 */
export function resolveOfficePreviewKind(filePath: string): OfficePreviewKind | null {
    const ext = filePath.toLowerCase().split('.').pop() || '';
    return OFFICE_EXTENSIONS[ext] ?? null;
}

export interface XlsxSheetPreview {
    name: string;
    headers: string[];
    rows: string[][];
    totalRows: number;
    totalColumns: number;
    truncated: boolean;
}

export interface XlsxPreviewResult {
    sheets: XlsxSheetPreview[];
    /** 工作簿内被跳过的空工作表数量。 */
    skippedSheets: number;
    truncated: boolean;
}

/** 跨工作表的总单元格预算：防止多张 20000×64 的工作表把结果堆到数百 MB。 */
export const OFFICE_XLSX_MAX_TOTAL_CELLS = 300_000;

/**
 * 在解码前按 base64 长度估算字节数（4 字符 → 3 字节，扣除 padding）。
 * 大文件必须先判断再解码：整份 atob + 逐字节拷贝会在主线程产生数百毫秒阻塞与 3× 内存峰值。
 */
export function estimateBase64Bytes(base64: string): number {
    if (!base64) return 0;
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/** base64 → ArrayBuffer（renderer 只拿到 base64，解析库需要二进制）。 */
export function base64ToArrayBuffer(base64: string): ArrayBuffer {
    // 新版 Chromium/Node 提供原生 base64 解码器，省去整段 JS 逐字节 charCodeAt 拷贝。
    const nativeFromBase64 = (Uint8Array as unknown as {
        fromBase64?: (value: string) => Uint8Array;
    }).fromBase64;
    if (typeof nativeFromBase64 === 'function') {
        const decoded = nativeFromBase64.call(Uint8Array, base64);
        if (decoded.byteOffset === 0 && decoded.byteLength === decoded.buffer.byteLength) {
            return decoded.buffer as ArrayBuffer;
        }
        return decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength) as ArrayBuffer;
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes.buffer;
}

/** 人类可读的体积，用于加载与限制提示。 */
export function formatOfficeBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}