import { describe, expect, it, vi } from 'vitest';
import { createCsvWorkerMessageHandler } from './csvParserProtocol';
import type { CsvPage, CsvWorkerRequest, CsvWorkerResponse } from './csvParserClient';
function createHarness() { const postMessage = vi.fn<(message: CsvWorkerResponse) => void>();
    const handler = createCsvWorkerMessageHandler(postMessage);
    const send = (request: CsvWorkerRequest) => { handler({ data: request } as MessageEvent<CsvWorkerRequest>);
        return postMessage.mock.calls.at(-1)![0];
    };
    return { postMessage, send };
}
function expectPage(response: CsvWorkerResponse): CsvPage { if (!('result' in response) || !response.result)
        throw new Error('Expected a CSV page');
    return response.result;
}
describe('CSV worker 分页协议', () => { it('5万行1000列输入的首条及后续消息均限制为500行50列', () => { const { send } = createHarness();
        const headers = Array.from({ length: 1000 }, (_, index) => `header-${index + 1}`);
        const wideRow = Array.from({ length: 1000 }, (_, index) => `value-${index + 1}`);
        const records = [headers.join(','), wideRow.join(',')];
        for (let row = 1; row < 50000; row++)
            records.push(String(row));
        const initial = expectPage(send({ type: 'parse', requestId: 1, content: records.join('\n'), isTsv: false, }));
        expect(initial).toMatchObject({ totalRows: 50000, totalColumns: 1000, rowOffset: 0, columnOffset: 0 });
        expect(initial.headers).toHaveLength(50);
        expect(initial.rows).toHaveLength(500);
        expect(initial.rows.every((row) => row.length <= 50)).toBe(true);
        expect(initial.rows[0]).toEqual(wideRow.slice(0, 50));
        expect(initial.rows[1][0]).toBe('1');
        const middle = expectPage(send({
            type: 'page', requestId: 2, sessionId: initial.sessionId, rowOffset: 500, columnOffset: 950, }));
        expect(middle.headers).toHaveLength(50);
        expect(middle.rows).toHaveLength(500);
        expect(middle.rows.every((row) => row.length <= 50)).toBe(true);
        const last = expectPage(send({
            type: 'page', requestId: 3, sessionId: initial.sessionId, rowOffset: 49999, columnOffset: 999, }));
        expect(last).toMatchObject({ rowOffset: 49999, columnOffset: 999 });
        expect(last.headers).toEqual(['header-1000']);
        expect(last.rows).toHaveLength(1);
        expect(last.rows.every((row) => row.length <= 50)).toBe(true);
        const firstWideLastColumn = expectPage(send({
            type: 'page', requestId: 4, sessionId: initial.sessionId, rowOffset: 0, columnOffset: 999, }));
        expect(firstWideLastColumn.rows[0]).toEqual(['value-1000']);
    });
    it('空内容返回 null；新内容使旧 session 立即失效', () => { const { send } = createHarness();
        const first = expectPage(send({ type: 'parse', requestId: 1, content: 'a\n1', isTsv: false }));
        const empty = send({ type: 'parse', requestId: 2, content: '', isTsv: false });
        expect(empty).toEqual({ requestId: 2, result: null });
        expect(send({ type: 'page', requestId: 3, sessionId: first.sessionId, rowOffset: 0, columnOffset: 0,
        })).toEqual({ requestId: 3, error: 'CSV dataset session is stale' });
        const next = expectPage(send({ type: 'parse', requestId: 4, content: 'b\n2', isTsv: false }));
        expect(next.sessionId).not.toBe(first.sessionId);
        expect(next.headers).toEqual(['b']);
    });
    it('page 支持任意偏移并钳制边界，最后一页和空数据页不补齐矩形', () => { const { send } = createHarness();
        const initial = expectPage(send({ type: 'parse', requestId: 1, content: 'a,b,c\n1,2\n3,4,5', isTsv: false, }));
        const page = expectPage(send({
            type: 'page', requestId: 2, sessionId: initial.sessionId, rowOffset: 1, columnOffset: 1, }));
        expect(page).toMatchObject({ totalRows: 2, totalColumns: 3, rowOffset: 1, columnOffset: 1 });
        expect(page.headers).toEqual(['b', 'c']);
        expect(page.rows).toEqual([['4', '5']]);
        const beyondEnd = expectPage(send({
            type: 'page', requestId: 3, sessionId: initial.sessionId, rowOffset: 999, columnOffset: 999, }));
        expect(beyondEnd).toMatchObject({ rowOffset: 2, columnOffset: 3, headers: [], rows: [] });
    });
});
