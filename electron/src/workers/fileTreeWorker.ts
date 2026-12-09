/** 文件树计算 Worker：主进程与渲染进程均不执行递归合并/扁平化。 */
import { computeFileTree } from '@/filetree/FileTreeCore.js';
import {
    FILE_TREE_WORKER_PROTOCOL_VERSION,
    isMainToFileTreeWorkerMessage,
    type FileTreeWorkerToMainMessage,
} from '@/filetree/fileTreeWorkerProtocol.js';

interface ParentPortLike {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (!parentPort) {
    console.error('[FileTreeWorker] process.parentPort is unavailable; use Electron utilityProcess.');
    process.exit(2);
}
const port = parentPort;

function send(message: FileTreeWorkerToMainMessage): void {
    port.postMessage(message);
}

let queue = Promise.resolve();
port.on('message', event => {
    if (!isMainToFileTreeWorkerMessage(event.data)) {
        console.warn('[FileTreeWorker] Ignoring invalid message');
        return;
    }
    const message = event.data;
    queue = queue.then(async () => {
        if (message.type === 'filetree.shutdown') process.exit(0);
        try {
            const result = computeFileTree(message.params.operation);
            send({ type: 'filetree.compute.result', requestId: message.requestId, result });
        } catch (error) {
            send({ type: 'worker.error', requestId: message.requestId, message: error instanceof Error ? error.message : String(error) });
        }
    }).catch(error => {
        send({ type: 'worker.error', message: error instanceof Error ? error.message : String(error) });
    });
});

send({ type: 'worker.ready', protocolVersion: FILE_TREE_WORKER_PROTOCOL_VERSION, pid: process.pid });
process.on('uncaughtException', error => {
    console.error('[FileTreeWorker] uncaughtException:', error);
    process.exit(1);
});
process.on('unhandledRejection', reason => {
    console.error('[FileTreeWorker] unhandledRejection:', reason);
    process.exit(1);
});
