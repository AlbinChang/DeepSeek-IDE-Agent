import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { parseMock } = vi.hoisted(() => ({
    parseMock: vi.fn(() => ({ sheets: [], skippedSheets: 0, truncated: false })),
}));
vi.mock('@/utils/xlsxParse', () => ({ parseXlsxForPreview: parseMock }));

import {
    XLSX_FALLBACK_MAX_ROWS,
    XLSX_PARSE_TIMEOUT_MS,
    parseXlsxForPreviewAsync,
    type OfficeXlsxWorkerLike,
} from '@/utils/xlsxPreviewClient';

function createMockWorker() {
    return {
        onmessage: null as ((event: MessageEvent<any>) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        postMessage: vi.fn(),
        terminate: vi.fn(),
    };
}

const buffer = new ArrayBuffer(8);

describe('parseXlsxForPreviewAsync', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        // jsdom 没有 Worker，显式提供构造器让代码走 Worker 分支。
        vi.stubGlobal('Worker', class {});
        parseMock.mockClear();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('Worker 无响应时按超时拒绝并终止 Worker', async () => {
        const worker = createMockWorker();
        const pending = parseXlsxForPreviewAsync(buffer, {}, () => worker as OfficeXlsxWorkerLike);
        const assertion = expect(pending).rejects.toThrow(/解析超时/);

        await vi.advanceTimersByTimeAsync(XLSX_PARSE_TIMEOUT_MS);

        await assertion;
        expect(worker.terminate).toHaveBeenCalled();
    });

    it('取消信号触发时立即终止 Worker 并拒绝', async () => {
        const worker = createMockWorker();
        const controller = new AbortController();
        const pending = parseXlsxForPreviewAsync(buffer, {}, () => worker as OfficeXlsxWorkerLike, controller.signal);
        const assertion = expect(pending).rejects.toThrow('xlsx 预览已取消');

        controller.abort();

        await assertion;
        expect(worker.terminate).toHaveBeenCalled();
    });

    it('Worker 工厂抛错时降级为同步解析并限制行数', async () => {
        const result = await parseXlsxForPreviewAsync(buffer, { maxRows: 5_000 }, () => {
            throw new Error('Worker blocked by CSP');
        });

        expect(result.sheets).toEqual([]);
        expect(parseMock).toHaveBeenCalledWith(buffer, expect.objectContaining({ maxRows: XLSX_FALLBACK_MAX_ROWS }));
    });
});