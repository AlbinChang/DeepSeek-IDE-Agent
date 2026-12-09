/** 文件树 Worker 的开发/打包入口与全局生命周期。 */
import { app } from 'electron';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { FileTreeWorkerClient } from './FileTreeWorkerClient.js';

let client: FileTreeWorkerClient | undefined;

export function resolveFileTreeWorkerEntry(): string | null {
    const candidates = app.isPackaged
        ? [
            path.join(process.resourcesPath, 'workers', 'fileTreeWorker.cjs'),
            path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'workers', 'fileTreeWorker.cjs'),
            path.join(app.getAppPath(), 'dist', 'workers', 'fileTreeWorker.cjs'),
        ]
        : [path.join(app.getAppPath(), 'dist', 'workers', 'fileTreeWorker.cjs')];
    return candidates.find(candidate => existsSync(candidate)) || null;
}

export function getFileTreeWorkerClient(): FileTreeWorkerClient {
    if (client) return client;
    const entry = resolveFileTreeWorkerEntry();
    if (!entry) throw new Error('fileTreeWorker.cjs not found; run `pnpm run build:filetree-worker`');
    client = new FileTreeWorkerClient({
        entry,
        env: process.env,
        onError: message => console.error('[FileTreeWorker]', message),
    });
    return client;
}

export async function shutdownFileTreeWorker(): Promise<void> {
    const current = client;
    client = undefined;
    if (current) await current.shutdown();
}
