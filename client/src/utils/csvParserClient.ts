export interface CsvPage {
    sessionId: number;
    delimiter: string;
    totalRows: number;
    totalColumns: number;
    rowOffset: number;
    columnOffset: number;
    headers: string[];
    rows: string[][];
}
export type CsvWorkerRequest = {
    type: 'parse';
    requestId: number;
    content: string;
    isTsv: boolean;
} | { type: 'page';
    requestId: number;
    sessionId: number;
    rowOffset: number;
    columnOffset: number;
};
export type CsvWorkerResponse = {
    requestId: number;
    result: CsvPage | null;
} | { requestId: number;
    error: string;
};
export interface CsvWorkerLike {
    onmessage: ((event: MessageEvent<CsvWorkerResponse>) => void) | null;
    onerror: ((event: ErrorEvent) => void) | null;
    onmessageerror: ((event: MessageEvent) => void) | null;
    postMessage(message: CsvWorkerRequest): void;
    terminate(): void;
}
export class StaleCsvParseError extends Error {
    constructor() { super('CSV parse or page superseded or cancelled');
        this.name = 'StaleCsvParseError';
    }
}
interface PendingOperation {
    kind: 'parse' | 'page';
    sessionId?: number;
    workerSessionId?: number;
    resolve: (result: CsvPage | null) => void;
    reject: (error: Error) => void;
}
const createDefaultWorker = (): CsvWorkerLike => new Worker(new URL('./csvParser.worker.ts', import.meta.url), { type: 'module' });
/**
 * Latest-operation-wins facade. New content replaces the worker and session;
 * page changes reuse the healthy worker and supersede only the older page.
 */
export class CsvParseWorkerClient {
    private worker: CsvWorkerLike | null = null;
    private readonly pending = new Map<number, PendingOperation>();
    private latestRequestId = 0;
    private nextSessionId = 0;
    private currentSessionId: number | null = null;
    private workerSessionId: number | null = null;
    private disposed = false;
    private readonly workerFactory: () => CsvWorkerLike;
    constructor(workerFactory: () => CsvWorkerLike = createDefaultWorker) { this.workerFactory = workerFactory;
    }
    parse(content: string, isTsv: boolean): Promise<CsvPage | null> { if (this.disposed)
            return Promise.reject(new Error('CSV parser is disposed'));
        const requestId = ++this.latestRequestId;
        this.currentSessionId = null;
        this.workerSessionId = null;
        this.rejectPending(new StaleCsvParseError());
        this.terminateWorker();
        try { this.worker = this.createWorker();
        } catch (error) { return Promise.reject(this.toError(error, 'Unable to create CSV parser worker'));
        }
        return this.send(requestId, { kind: 'parse' }, { type: 'parse', requestId, content, isTsv, });
    }
    getPage(sessionId: number, rowOffset: number, columnOffset: number): Promise<CsvPage> { if (this.disposed)
            return Promise.reject(new Error('CSV parser is disposed'));
        if (!this.worker || this.currentSessionId !== sessionId || this.workerSessionId === null) {
            return Promise.reject(new StaleCsvParseError());
        }
        const requestId = ++this.latestRequestId;
        this.rejectPending(new StaleCsvParseError());
        return this.send(requestId, { kind: 'page', sessionId, workerSessionId: this.workerSessionId }, { type: 'page',
            requestId, sessionId: this.workerSessionId, rowOffset, columnOffset, }).then((result) => { if (!result)
                throw new Error('CSV page is missing');
            return result;
        });
    }
    cancel(): void { this.latestRequestId++;
        this.currentSessionId = null;
        this.workerSessionId = null;
        this.rejectPending(new StaleCsvParseError());
        this.terminateWorker();
    }
    dispose(): void { if (this.disposed)
            return;
        this.disposed = true;
        this.cancel();
    }
    private send(requestId: number, operation: Omit<PendingOperation, 'resolve' | 'reject'>, request: CsvWorkerRequest): Promise<CsvPage | null> {
        return new Promise((resolve, reject) => { this.pending.set(requestId, { ...operation, resolve, reject });
            try { this.worker!.postMessage(request);
            } catch (error) { this.pending.delete(requestId);
                reject(this.toError(error, 'Unable to start CSV operation'));
            }
        });
    }
    private createWorker(): CsvWorkerLike { const worker = this.workerFactory();
        worker.onmessage = ({ data }) => {
            // A terminated worker can still deliver an already queued message.
            if (this.worker !== worker)
                return;
            const pending = this.pending.get(data.requestId);
            if (!pending)
                return;
            this.pending.delete(data.requestId);
            if (data.requestId !== this.latestRequestId) { pending.reject(new StaleCsvParseError());
            } else if ('error' in data) { if (pending.kind === 'parse') { this.currentSessionId = null;
                    this.workerSessionId = null;
                }
                pending.reject(new Error(data.error));
            } else if (pending.kind === 'parse') { if (data.result) { const sessionId = ++this.nextSessionId;
                    this.currentSessionId = sessionId;
                    this.workerSessionId = data.result.sessionId;
                    pending.resolve({ ...data.result, sessionId });
                } else { this.currentSessionId = null;
                    this.workerSessionId = null;
                    pending.resolve(null);
                }
            } else if (data.result?.sessionId !== pending.workerSessionId
                || this.currentSessionId !== pending.sessionId) { pending.reject(new StaleCsvParseError());
            } else { pending.resolve({ ...data.result!, sessionId: pending.sessionId! });
            }
        };
        const failWorker = (error: Error) => {
            // Ignore late failures from a worker that has already been replaced.
            if (this.worker !== worker)
                return;
            this.worker = null;
            this.currentSessionId = null;
            this.workerSessionId = null;
            this.latestRequestId++;
            worker.terminate();
            this.rejectPending(error);
        };
        worker.onerror = (event) => { failWorker(new Error(event.message || 'CSV parser worker failed'));
        };
        worker.onmessageerror = () => { failWorker(new Error('CSV parser worker returned an unreadable message'));
        };
        return worker;
    }
    private terminateWorker(): void { const worker = this.worker;
        this.worker = null;
        worker?.terminate();
    }
    private rejectPending(error: Error): void { const pending = [...this.pending.values()];
        this.pending.clear();
        for (const task of pending)
            task.reject(error);
    }
    private toError(error: unknown, fallback: string): Error {
        return error instanceof Error ? error : new Error(fallback);
    }
}
