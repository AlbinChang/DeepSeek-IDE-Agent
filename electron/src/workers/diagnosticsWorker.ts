/** 诊断 utilityProcess 入口；所有解析与编译器调用均隔离在本进程。 */
import { DiagnosticsWorkerCore } from '@/diagnostics/DiagnosticsWorkerCore.js';
import {
    DIAGNOSTICS_WORKER_PROTOCOL_VERSION,
    isMainToDiagnosticsWorkerMessage,
    type DiagnosticsWorkerToMainMessage,
} from '@/diagnostics/diagnosticsWorkerProtocol.js';

interface ParentPortLike {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (!parentPort) {
    console.error('[DiagnosticsWorker] process.parentPort is unavailable; use Electron utilityProcess.');
    process.exit(2);
}
const port = parentPort;
const core = new DiagnosticsWorkerCore();

function send(message: DiagnosticsWorkerToMainMessage): void {
    port.postMessage(message);
}

let queue = Promise.resolve();
port.on('message', (event) => {
    if (!isMainToDiagnosticsWorkerMessage(event.data)) {
        console.warn('[DiagnosticsWorker] Ignoring invalid message');
        return;
    }
    const message = event.data;
    queue = queue.then(async () => {
        if (message.type === 'diagnostics.shutdown') {
            process.exit(0);
        }
        try {
            const result = await core.analyze(message.params);
            send({ type: 'diagnostics.analyze.result', requestId: message.requestId, result: { ...result, workerPid: process.pid } });
        } catch (error) {
            send({
                type: 'worker.error',
                requestId: message.requestId,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }).catch((error) => {
        send({ type: 'worker.error', message: error instanceof Error ? error.message : String(error) });
    });
});

send({
    type: 'worker.ready',
    protocolVersion: DIAGNOSTICS_WORKER_PROTOCOL_VERSION,
    pid: process.pid,
});

process.on('uncaughtException', (error) => {
    console.error('[DiagnosticsWorker] uncaughtException:', error);
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    console.error('[DiagnosticsWorker] unhandledRejection:', reason);
    process.exit(1);
});
