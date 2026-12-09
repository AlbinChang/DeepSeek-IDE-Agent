/**
 * Workflow utilityProcess Worker 入口。
 *
 * 只运行 WorkflowRunner；不启动 Fastify/UI，也不 import electron。
 * Electron 主进程通过 process.parentPort 通信，纯 Node 通过 child_process IPC 通信。
 */
import { WorkflowWorkerHost } from '@/workflow/WorkerHost.js';
import {
    isMainToWorkerMessage,
    type MainToWorkerMessage,
    type WorkerToMainMessage,
} from '@/workflow/workerProtocol.js';

interface ParentPortLike {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
const nodeSend = typeof process.send === 'function'
    ? process.send.bind(process) as (message: unknown) => void
    : undefined;

function send(message: WorkerToMainMessage): void {
    if (parentPort) {
        parentPort.postMessage(message);
        return;
    }
    nodeSend?.(message);
}

const host = new WorkflowWorkerHost({
    workerId: process.env.WORKFLOW_WORKER_ID || `worker-${process.pid}`,
    pid: process.pid,
    send,
});

function handleMessage(message: unknown): void {
    if (!isMainToWorkerMessage(message)) {
        console.warn('[WorkflowWorker] Ignoring invalid message from main process');
        return;
    }
    host.handleMessage(message as MainToWorkerMessage);
}

if (parentPort) {
    parentPort.on('message', (event) => handleMessage(event.data));
} else if (nodeSend) {
    process.on('message', handleMessage);
} else {
    console.error('[WorkflowWorker] No parentPort or Node IPC channel is available.');
    process.exit(2);
}



process.on('uncaughtException', (error) => {
    console.error('[WorkflowWorker] uncaughtException:', error);
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    console.error('[WorkflowWorker] unhandledRejection:', reason);
    process.exit(1);
});
