/**
 * xlsx 解析的前台入口：优先 Web Worker，环境不支持（单测 jsdom / 受限 CSP）时同步降级。
 * 失败不静默：worker 报错会把原因抛给调用方，由组件展示可读错误。
 */
import type { XlsxPreviewResult } from './officePreview';
import { parseXlsxForPreview, type ParseXlsxOptions } from './xlsxParse';

export interface OfficeXlsxWorkerLike {
    onmessage: ((event: MessageEvent<any>) => void) | null;
    onerror: ((event: ErrorEvent) => void) | null;
    postMessage(message: any): void;
    terminate(): void;
}

export type OfficeXlsxWorkerFactory = () => OfficeXlsxWorkerLike;

const createDefaultWorker = (): OfficeXlsxWorkerLike => new Worker(
    new URL('../workers/officeXlsx.worker.ts', import.meta.url),
    { type: 'module' },
);

let requestId = 0;

/**
 * @param buffer 文档二进制；调用后仍可继续使用（postMessage 走结构化克隆，不转移所有权）。
 */
export function parseXlsxForPreviewAsync(
    buffer: ArrayBuffer,
    options: ParseXlsxOptions = {},
    workerFactory: OfficeXlsxWorkerFactory = createDefaultWorker,
): Promise<XlsxPreviewResult> {
    if (typeof Worker === 'undefined') {
        return Promise.resolve(parseXlsxForPreview(buffer, options));
    }

    return new Promise<XlsxPreviewResult>((resolve, reject) => {
        let worker: OfficeXlsxWorkerLike;
        try {
            worker = workerFactory();
        } catch {
            resolve(parseXlsxForPreview(buffer, options));
            return;
        }

        const currentId = ++requestId;
        const finish = (callback: () => void) => {
            worker.onmessage = null;
            worker.onerror = null;
            try { worker.terminate(); } catch { /* 已终止 */ }
            callback();
        };

        worker.onmessage = (event: MessageEvent<any>) => {
            const data = event.data as { id?: number; result?: XlsxPreviewResult; error?: string };
            if (!data || data.id !== currentId) return;
            if (data.error) {
                finish(() => reject(new Error(data.error)));
                return;
            }
            if (data.result) {
                finish(() => resolve(data.result as XlsxPreviewResult));
            }
        };
        worker.onerror = (event: ErrorEvent) => {
            finish(() => reject(new Error(event.message || 'xlsx 解析 Worker 异常退出')));
        };

        worker.postMessage({
            id: currentId,
            buffer,
            maxRows: options.maxRows,
            maxColumns: options.maxColumns,
        });
    });
}