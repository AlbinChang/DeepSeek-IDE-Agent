/** 诊断 Worker 的开发/打包入口解析与全局生命周期。 */
import { app } from 'electron';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { DiagnosticsWorkerClient } from './DiagnosticsWorkerClient.js';

let client: DiagnosticsWorkerClient | undefined;

export function resolveDiagnosticsWorkerEntry(): string | null {
    const candidates = app.isPackaged
        ? [
            path.join(process.resourcesPath, 'workers', 'diagnosticsWorker.cjs'),
            path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'workers', 'diagnosticsWorker.cjs'),
            path.join(app.getAppPath(), 'dist', 'workers', 'diagnosticsWorker.cjs'),
        ]
        : [path.join(app.getAppPath(), 'dist', 'workers', 'diagnosticsWorker.cjs')];
    return candidates.find((candidate) => existsSync(candidate)) || null;
}

export function getDiagnosticsWorkerClient(): DiagnosticsWorkerClient {
    if (client) return client;
    const entry = resolveDiagnosticsWorkerEntry();
    if (!entry) throw new Error('diagnosticsWorker.cjs not found; run `pnpm run build:diagnostics-worker`');
    client = new DiagnosticsWorkerClient({
        entry,
        env: process.env,
        onError: (message) => console.error('[DiagnosticsWorker]', message),
    });
    return client;
}

export async function shutdownDiagnosticsWorker(): Promise<void> {
    const current = client;
    client = undefined;
    if (current) await current.shutdown();
}
