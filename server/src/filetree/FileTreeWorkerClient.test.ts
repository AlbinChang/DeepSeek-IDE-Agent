import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeFileTree } from './FileTreeCore.js';
import type { FileTreeComputeRequest } from './fileTreeWorkerProtocol.js';

const forkMock = vi.fn();
const forkFactory = forkMock as unknown as import('electron').utilityProcess.fork;

class FakeStream extends EventEmitter {
    setEncoding(): void {}
}

class FakeUtilityProcess extends EventEmitter {
    readonly pid = 43210;
    readonly stdout = new FakeStream();
    readonly stderr = new FakeStream();
    killed = false;
    static shouldTimeout = false;

    postMessage(message: any): void {
        if (message.type === 'filetree.shutdown') {
            queueMicrotask(() => this.emit('exit', 0));
            return;
        }
        if (message.type !== 'filetree.compute') return;
        if (FakeUtilityProcess.shouldTimeout) return;
        queueMicrotask(() => {
            this.emit('message', {
                type: 'filetree.compute.result',
                requestId: message.requestId,
                result: computeFileTree(message.params.operation),
            });
        });
    }

    kill(): boolean {
        if (this.killed) return false;
        this.killed = true;
        queueMicrotask(() => this.emit('exit', 1));
        return true;
    }
}

function request(): FileTreeComputeRequest {
    return {
        workspaceRoot: 'D:/workspace',
        operation: {
            type: 'refresh',
            parentPath: '.',
            nodes: [],
            children: [
                { name: 'z.txt', path: 'z.txt', isDirectory: false },
                { name: 'docs', path: 'docs', isDirectory: true },
            ],
        },
    };
}

describe('FileTreeWorkerClient', () => {
    afterEach(() => {
        forkMock.mockReset();
        FakeUtilityProcess.shouldTimeout = false;
    });

    it('starts lazily, computes in a separate utility process and shuts down cleanly', async () => {
        forkMock.mockImplementation(() => {
            const child = new FakeUtilityProcess();
            queueMicrotask(() => child.emit('message', { type: 'worker.ready', protocolVersion: 1, pid: child.pid }));
            return child;
        });
        const { FileTreeWorkerClient } = await import('../../../electron/src/main/filetree/FileTreeWorkerClient.js');
        const client = new FileTreeWorkerClient({ entry: 'fileTreeWorker.cjs', fork: forkFactory });
        const result = await client.compute(request()) as any;
        expect(result.nodes[0].name).toBe('docs');
        expect(forkMock).toHaveBeenCalledOnce();
        await client.shutdown();
        await expect(client.compute(request())).rejects.toThrow('shutting down');
    });

    it('times out and terminates a non-responsive worker', async () => {
        FakeUtilityProcess.shouldTimeout = true;
        let child: FakeUtilityProcess | undefined;
        forkMock.mockImplementation(() => {
            child = new FakeUtilityProcess();
            queueMicrotask(() => child!.emit('message', { type: 'worker.ready', protocolVersion: 1, pid: child!.pid }));
            return child;
        });
        const { FileTreeWorkerClient } = await import('../../../electron/src/main/filetree/FileTreeWorkerClient.js');
        const client = new FileTreeWorkerClient({
            entry: 'fileTreeWorker.cjs', requestTimeoutMs: 20, fork: forkFactory,
            kill: target => target.kill(),
        });
        await expect(client.compute(request())).rejects.toThrow('timed out');
        expect(child?.killed).toBe(true);
        await client.shutdown();
    });
});
