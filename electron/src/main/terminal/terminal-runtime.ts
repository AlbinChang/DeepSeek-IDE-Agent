/** 终端 Worker 的开发/打包入口解析与全局生命周期。 */
import { app } from 'electron';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { TerminalWorkerClient, type TerminalClientEvent } from './TerminalWorkerClient.js';

let client: TerminalWorkerClient | undefined;

export function resolveTerminalWorkerEntry(): string | null {
    const candidates = app.isPackaged
        ? [
            path.join(process.resourcesPath, 'workers', 'terminalWorker.cjs'),
            path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'workers', 'terminalWorker.cjs'),
            path.join(app.getAppPath(), 'dist', 'workers', 'terminalWorker.cjs'),
        ]
        : [path.join(app.getAppPath(), 'dist', 'workers', 'terminalWorker.cjs')];
    return candidates.find((candidate) => existsSync(candidate)) || null;
}

export function getTerminalWorkerClient(options: {
    defaultWorkDir: string;
    onEvent(event: TerminalClientEvent): void;
    onError(message: string): void;
}): TerminalWorkerClient {
    if (client) {
        // 当前应用只有一个主窗口；事件回调由 registerTerminalIpc 保持最新路由表。
        return client;
    }
    const entry = resolveTerminalWorkerEntry();
    if (!entry) {
        throw new Error('terminalWorker.cjs not found; run `pnpm run build:terminal-worker`');
    }
    client = new TerminalWorkerClient({
        entry,
        env: process.env,
        defaultWorkDir: options.defaultWorkDir,
        requireBase: path.join(app.getAppPath(), 'package.json'),
        onEvent: options.onEvent,
        onError: options.onError,
    });
    return client;
}

export async function shutdownTerminalWorker(): Promise<void> {
    const current = client;
    client = undefined;
    if (current) await current.shutdown();
}
