/**
 * xlsx 解析 Worker：把 SheetJS 的解析与行展开移出主线程。
 * 生产环境大表（数千行以上）解析耗时可达百毫秒级，放在主线程会丢帧。
 */
import { parseXlsxForPreview } from '@/utils/xlsxParse';
import type { XlsxPreviewResult } from '@/utils/officePreview';

export interface OfficeXlsxWorkerRequest {
    id: number;
    buffer: ArrayBuffer;
    maxRows?: number;
    maxColumns?: number;
}

export type OfficeXlsxWorkerResponse =
    | { id: number; result: XlsxPreviewResult }
    | { id: number; error: string };

self.onmessage = (event: MessageEvent<OfficeXlsxWorkerRequest>) => {
    const { id, buffer, maxRows, maxColumns } = event.data;
    try {
        const result = parseXlsxForPreview(buffer, { maxRows, maxColumns });
        const response: OfficeXlsxWorkerResponse = { id, result };
        self.postMessage(response);
    } catch (error) {
        const response: OfficeXlsxWorkerResponse = {
            id,
            error: error instanceof Error ? error.message : String(error),
        };
        self.postMessage(response);
    }
};