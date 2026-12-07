/**
 * 终端 utilityProcess 入口。
 * 不在此进程中加载 Electron；PowerShell/node-pty 与 Electron 主进程完全隔离。
 */
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { TerminalWorkerCore } from '@/terminal/TerminalWorkerCore.js';
import {
    isMainToTerminalWorkerMessage,
    type TerminalWorkerToMainMessage,
} from '@/terminal/terminalWorkerProtocol.js';

interface ParentPortLike {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (!parentPort) {
    console.error('[TerminalWorker] process.parentPort is unavailable; use Electron utilityProcess.');
    process.exit(2);
}
const port = parentPort;

function send(message: TerminalWorkerToMainMessage): void {
    port.postMessage(message);
}

const requireBase = process.env.TERMINAL_REQUIRE_BASE || path.join(process.cwd(), 'package.json');
const appRequire = createRequire(requireBase);
const host = new TerminalWorkerCore({
    send,
    defaultWorkDir: process.env.TERMINAL_DEFAULT_CWD || process.cwd(),
    loadPty: async () => appRequire('node-pty'),
});

// 控制消息严格按到达顺序执行，避免 create 的异步初始化期间丢失 input/resize/destroy。
let controlQueue = Promise.resolve();
port.on('message', (event) => {
    if (!isMainToTerminalWorkerMessage(event.data)) {
        console.warn('[TerminalWorker] Ignoring invalid message');
        return;
    }
    const message = event.data;
    controlQueue = controlQueue.then(async () => {
        await host.handleMessage(message);
        if (message.type === 'terminal.shutdown') process.exit(0);
    }).catch((error) => {
        send({ type: 'worker.error', message: error instanceof Error ? error.message : String(error) });
    });
});

host.announceReady();

process.on('uncaughtException', (error) => {
    console.error('[TerminalWorker] uncaughtException:', error);
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    console.error('[TerminalWorker] unhandledRejection:', reason);
    process.exit(1);
});
