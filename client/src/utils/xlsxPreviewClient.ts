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

/** Worker 不可用（受限 CSP / 测试环境）时的降级解析行数：避免把整份大表同步砸在主线程。 */
export const XLSX_FALLBACK_MAX_ROWS = 2_000;

/** Worker 解析超时：畸形压缩包或 Worker 被 OOM 杀掉时不能永久停在 loading。 */
export const XLSX_PARSE_TIMEOUT_MS = 20_000;

function fallbackOptions(options: ParseXlsxOptions): ParseXlsxOptions {
    return {
        ...options,
        maxRows: Math.min(options.maxRows ?? XLSX_FALLBACK_MAX_ROWS, XLSX_FALLBACK_MAX_ROWS),
    };
}

/**
 * @param buffer 文档二进制；调用后仍可继续使用（postMessage 走结构化克隆，不转移所有权）。
 * @param signal 取消信号：触发时立即终止 Worker 并以「已取消」拒绝，用于切换文件时释放资源。
 */
export function parseXlsxForPreviewAsync(
    buffer: ArrayBuffer,
    options: ParseXlsxOptions = {},
    workerFactory: OfficeXlsxWorkerFactory = createDefaultWorker,
    signal?: AbortSignal,
): Promise<XlsxPreviewResult> {
    if (signal?.aborted) return Promise.reject(new Error('xlsx 预览已取消'));
    if (typeof Worker === 'undefined') {
        return Promise.resolve(parseXlsxForPreview(buffer, fallbackOptions(options)));
    }

    return new Promise<XlsxPreviewResult>((resolve, reject) => {
        let worker: OfficeXlsxWorkerLike;
        try {
            worker = workerFactory();
        } catch {
            resolve(parseXlsxForPreview(buffer, fallbackOptions(options)));
            return;
        }

        const currentId = ++requestId;
        let settled = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const handleAbort = () => finish(() => reject(new Error('xlsx 预览已取消')));
        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            if (timeout) clearTimeout(timeout);
            worker.onmessage = null;
            worker.onerror = null;
            signal?.removeEventListener('abort', handleAbort);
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
        signal?.addEventListener('abort', handleAbort, { once: true });
        timeout = setTimeout(() => {
            finish(() => reject(new Error(
                `xlsx 预览解析超时（${Math.round(XLSX_PARSE_TIMEOUT_MS / 1000)}s），已终止 Worker`,
            )));
        }, XLSX_PARSE_TIMEOUT_MS);

        worker.postMessage({
            id: currentId,
            buffer,
            maxRows: options.maxRows,
            maxColumns: options.maxColumns,
        });
    });
}