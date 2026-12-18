import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GIT_DIFF_WORKER_PROTOCOL_VERSION } from './gitDiffWorkerProtocol.js';
const forkMock = vi.fn();
const forkFactory = forkMock as unknown as import('electron').utilityProcess.fork;
class FakeStream extends EventEmitter {
    setEncoding(): void { }
}
class FakeUtilityProcess extends EventEmitter {
    readonly pid = 45678;
    readonly stdout = new FakeStream();
    readonly stderr = new FakeStream();
    killed = false;
    static noResponse = false;
    readonly requests: any[] = [];
    constructor() { super();
        queueMicrotask(() => this.emit('message', { type: 'worker.ready', protocolVersion: GIT_DIFF_WORKER_PROTOCOL_VERSION, pid: this.pid }));
    }
    postMessage(message: any): void { if (message.type === 'git-diff.shutdown') {
            queueMicrotask(() => this.emit('exit', 0));
            return;
        }
        this.requests.push(message);
        if (FakeUtilityProcess.noResponse)
            return;
        const delay = message.workspaceRoot.includes('slow') ? 25 : 1;
        setTimeout(() => this.emit('message', { type: 'git-diff.result', protocolVersion: GIT_DIFF_WORKER_PROTOCOL_VERSION,
            requestId: message.requestId, result: { workspaceRoot: message.workspaceRoot, requestId: message.requestId } }), delay);
    }
    kill(): boolean { this.killed = true; queueMicrotask(() => this.emit('exit', 1)); return true; }
}
function operation(content: string) { return { type: 'analyze' as const, path: 'a', original: '', modified: content }; }
describe('GitDiffWorkerClient', () => {
    afterEach(() => { forkMock.mockReset(); FakeUtilityProcess.noResponse = false; });
    it('warms the worker ahead of the first diff request without sending work', async () => {
        let child: FakeUtilityProcess | undefined;
        forkMock.mockImplementation(() => child = new FakeUtilityProcess());
        const { GitDiffWorkerClient } = await import('../../../electron/src/main/git/GitDiffWorkerClient.js');
        const client = new GitDiffWorkerClient({ entry: 'worker.cjs', fork: forkFactory });
        await client.warmup();
        expect(forkMock).toHaveBeenCalledOnce();
        expect(child?.requests).toHaveLength(0);
        const result = await client.request('D:/warm', operation('warm'));
        expect(result).toMatchObject({ workspaceRoot: 'D:/warm' });
        expect(forkMock).toHaveBeenCalledOnce();
        await client.shutdown();
    });
    it('sends concurrent workspace requests and correlates out-of-order results', async () => {
        let child: FakeUtilityProcess | undefined;
        forkMock.mockImplementation(() => child = new FakeUtilityProcess());
        const { GitDiffWorkerClient } = await import('../../../electron/src/main/git/GitDiffWorkerClient.js');
        const client = new GitDiffWorkerClient({ entry: 'worker.cjs', fork: forkFactory });
        const [slow, fast] = await Promise.all([client.request('D:/slow-workspace', operation('slow'), 'session-a'),
            client.request('D:/fast-workspace', operation('fast'), 'session-b'),]);
        expect(slow).toMatchObject({ workspaceRoot: 'D:/slow-workspace' });
        expect(fast).toMatchObject({ workspaceRoot: 'D:/fast-workspace' });
        expect(forkMock).toHaveBeenCalledOnce();
        expect(child?.requests).toHaveLength(2);
        expect(child?.requests[0].sessionId).toBe('session-a');
        expect(child?.requests[0].requestId).not.toBe(child?.requests[1].requestId);
        await client.shutdown();
        await expect(client.request('D:/x', operation('x'))).rejects.toThrow('shutting down');
    });
    it('times out independently, ignores late replies and enforces maxPending', async () => {
        FakeUtilityProcess.noResponse = true;
        forkMock.mockImplementation(() => new FakeUtilityProcess());
        const { GitDiffWorkerClient } = await import('../../../electron/src/main/git/GitDiffWorkerClient.js');
        const client = new GitDiffWorkerClient({ entry: 'worker.cjs', fork: forkFactory, requestTimeoutMs: 20, maxPending: 1 });
        const pending = client.request('D:/one', operation('one'));
        await expect(client.request('D:/two', operation('two'))).rejects.toThrow('pending limit');
        await expect(pending).rejects.toThrow('timed out');
        await client.shutdown();
    });
    it('rejects every pending request on crash', async () => { FakeUtilityProcess.noResponse = true;
        let child: FakeUtilityProcess | undefined;
        forkMock.mockImplementation(() => child = new FakeUtilityProcess());
        const { GitDiffWorkerClient } = await import('../../../electron/src/main/git/GitDiffWorkerClient.js');
        const client = new GitDiffWorkerClient({ entry: 'worker.cjs', fork: forkFactory });
        const requests = [client.request('D:/one', operation('one')), client.request('D:/two', operation('two'))];
        await new Promise(resolve => setTimeout(resolve, 5));
        child?.emit('exit', 7);
        await expect(Promise.all(requests)).rejects.toThrow('exited');
        await client.shutdown();
    });
});
