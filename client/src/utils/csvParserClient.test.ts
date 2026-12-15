import { describe, expect, it, vi } from 'vitest';
import { CsvParseWorkerClient, StaleCsvParseError } from './csvParserClient';
import type { CsvPage, CsvWorkerRequest, CsvWorkerResponse, CsvWorkerLike } from './csvParserClient';
function csvPage(sessionId = 1, overrides: Partial<CsvPage> = {}): CsvPage { return { sessionId, delimiter: ',',
        totalRows: 1, totalColumns: 1, rowOffset: 0, columnOffset: 0, headers: ['a'], rows: [['1']], ...overrides, };
}
class MockCsvWorker implements CsvWorkerLike {
    onmessage: ((event: MessageEvent<CsvWorkerResponse>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: ((event: MessageEvent) => void) | null = null;
    readonly requests: CsvWorkerRequest[] = [];
    readonly terminate = vi.fn();
    postMessage(message: CsvWorkerRequest): void { this.requests.push(message);
    }
    respond(response: CsvWorkerResponse): void {
        this.onmessage?.({ data: response } as MessageEvent<CsvWorkerResponse>);
    }
    fail(message = 'worker failed'): void { this.onerror?.({ message } as ErrorEvent);
    }
    failMessage(): void { this.onmessageerror?.({} as MessageEvent);
    }
}
describe('CsvParseWorkerClient', () => { it('parse 建立 session 并只发送内容，返回首页', async () => {
        const worker = new MockCsvWorker();
        const client = new CsvParseWorkerClient(() => worker);
        const result = csvPage(7, { delimiter: '\t', headers: ['a'], rows: [['1']] });
        const parsing = client.parse('a\n1', true);
        expect(worker.requests).toEqual([{ type: 'parse', requestId: 1, content: 'a\n1', isTsv: true }]);
        worker.respond({ requestId: 1, result });
        await expect(parsing).resolves.toEqual({ ...result, sessionId: 1 });
    });
    it('getPage 复用正常 worker，旧页被新页取代且迟到响应安全', async () => { const worker = new MockCsvWorker();
        const client = new CsvParseWorkerClient(() => worker);
        const parsing = client.parse('content', false);
        worker.respond({ requestId: 1, result: csvPage(4) });
        const initial = await parsing;
        const sessionId = initial!.sessionId;
        const firstPage = client.getPage(sessionId, 500, 0);
        const secondPage = client.getPage(sessionId, 500, 50);
        expect(firstPage).toBeDefined();
        expect(worker.terminate).not.toHaveBeenCalled();
        expect(worker.requests.slice(1)).toEqual([
            { type: 'page', requestId: 2, sessionId: 4, rowOffset: 500, columnOffset: 0 },
            { type: 'page', requestId: 3, sessionId: 4, rowOffset: 500, columnOffset: 50 }, ]);
        await expect(firstPage).rejects.toBeInstanceOf(StaleCsvParseError);
        expect(() => worker.respond({ requestId: 2, result: csvPage(4, { rowOffset: 500 }) })).not.toThrow();
        const latest = csvPage(4, { rowOffset: 500, columnOffset: 50, headers: ['column-51'] });
        worker.respond({ requestId: 3, result: latest });
        await expect(secondPage).resolves.toEqual({ ...latest, sessionId });
    });
    it('新内容使 pending page 与旧 session 失效，并在新 worker 上立即解析', async () => { const firstWorker = new MockCsvWorker();
        const secondWorker = new MockCsvWorker();
        const workers = [firstWorker, secondWorker];
        const client = new CsvParseWorkerClient(() => workers.shift()!);
        const initial = client.parse('old', false);
        firstWorker.respond({ requestId: 1, result: csvPage(1) });
        await initial;
        const oldPage = client.getPage(1, 500, 0);
        const replacement = client.parse('new', false);
        await expect(oldPage).rejects.toBeInstanceOf(StaleCsvParseError);
        expect(firstWorker.terminate).toHaveBeenCalledOnce();
        expect(secondWorker.requests).toEqual([{ type: 'parse', requestId: 3, content: 'new', isTsv: false },]);
        secondWorker.respond({ requestId: 3, result: csvPage(1, { headers: ['new'] }) });
        await expect(replacement).resolves.toMatchObject({ headers: ['new'], sessionId: 2 });
        await expect(client.getPage(1, 0, 0)).rejects.toBeInstanceOf(StaleCsvParseError);
    });
    it('旧 parse 仍在执行时，新 parse 终止旧 worker 并隔离迟到响应', async () => { const firstWorker = new MockCsvWorker();
        const secondWorker = new MockCsvWorker();
        const workers = [firstWorker, secondWorker];
        const client = new CsvParseWorkerClient(() => workers.shift()!);
        const first = client.parse('old', false);
        const second = client.parse('new', false);
        expect(firstWorker.terminate).toHaveBeenCalledOnce();
        await expect(first).rejects.toBeInstanceOf(StaleCsvParseError);
        expect(() => firstWorker.respond({ requestId: 1, result: csvPage(1) })).not.toThrow();
        secondWorker.respond({ requestId: 2, result: csvPage(1, { headers: ['new'] }) });
        await expect(second).resolves.toMatchObject({ headers: ['new'] });
    });
    it('cancel 拒绝 pending、终止 worker、清空 session，并隔离迟到事件', async () => { const firstWorker = new MockCsvWorker();
        const secondWorker = new MockCsvWorker();
        const workers = [firstWorker, secondWorker];
        const client = new CsvParseWorkerClient(() => workers.shift()!);
        const parsing = client.parse('old', false);
        client.cancel();
        await expect(parsing).rejects.toBeInstanceOf(StaleCsvParseError);
        expect(firstWorker.terminate).toHaveBeenCalledOnce();
        expect(() => firstWorker.fail('late failure')).not.toThrow();
        expect(() => firstWorker.respond({ requestId: 1, result: csvPage(1) })).not.toThrow();
        const next = client.parse('next', false);
        expect(secondWorker.requests).toEqual([{ type: 'parse', requestId: 3, content: 'next', isTsv: false },]);
        secondWorker.respond({ requestId: 3, result: null });
        await expect(next).resolves.toBeNull();
    });
    it('传播 worker 错误，page 错误不会终止健康 worker', async () => { const worker = new MockCsvWorker();
        const client = new CsvParseWorkerClient(() => worker);
        const parsing = client.parse('broken', false);
        worker.respond({ requestId: 1, error: 'parse failed' });
        await expect(parsing).rejects.toThrow('parse failed');
        const retry = client.parse('valid', false);
        worker.respond({ requestId: 2, result: csvPage(1) });
        await retry;
        worker.terminate.mockClear(); // Clear the intentional worker replacement on parse.
        const page = client.getPage(1, 500, 0);
        worker.respond({ requestId: 3, error: 'page failed' });
        await expect(page).rejects.toThrow('page failed');
        expect(worker.terminate).not.toHaveBeenCalled();
    });
    it.each(['error', 'messageerror'] as const)('%s 后终止损坏实例并清空 session，可在新 worker 重试', async (failure) => {
        const firstWorker = new MockCsvWorker();
        const secondWorker = new MockCsvWorker();
        const workers = [firstWorker, secondWorker];
        const client = new CsvParseWorkerClient(() => workers.shift()!);
        const failed = client.parse('first', false);
        if (failure === 'error')
            firstWorker.fail('first worker crashed'); else
            firstWorker.failMessage();
        await expect(failed).rejects.toThrow(failure === 'error' ? 'first worker crashed' : 'unreadable');
        expect(firstWorker.terminate).toHaveBeenCalledOnce();
        const retried = client.parse('second', false);
        expect(secondWorker.requests).toHaveLength(1);
        secondWorker.respond({ requestId: 3, result: csvPage(2, { headers: ['retry'] }) });
        await expect(retried).resolves.toMatchObject({ headers: ['retry'] });
        expect(secondWorker.terminate).not.toHaveBeenCalled();
    });
    it('dispose 取消未完成任务、终止 worker，且重复调用幂等', async () => { const worker = new MockCsvWorker();
        const client = new CsvParseWorkerClient(() => worker);
        const parsing = client.parse('content', false);
        client.dispose();
        client.dispose();
        await expect(parsing).rejects.toBeInstanceOf(StaleCsvParseError);
        expect(worker.terminate).toHaveBeenCalledOnce();
        await expect(client.parse('later', false)).rejects.toThrow('disposed');
        await expect(client.getPage(1, 0, 0)).rejects.toThrow('disposed');
    });
});
