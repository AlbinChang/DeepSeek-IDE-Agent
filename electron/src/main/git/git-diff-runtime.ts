/** Git diff Worker development/package entry and global lifecycle. */
import { app } from 'electron';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { GitDiffWorkerClient } from './GitDiffWorkerClient.js';
let client: GitDiffWorkerClient | undefined;
export function resolveGitDiffWorkerEntry(): string | null { const candidates = app.isPackaged ? [
        path.join(process.resourcesPath, 'workers', 'gitDiffWorker.cjs'),
        path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'workers', 'gitDiffWorker.cjs'),
        path.join(app.getAppPath(), 'dist', 'workers', 'gitDiffWorker.cjs'),
    ] : [path.join(app.getAppPath(), 'dist', 'workers', 'gitDiffWorker.cjs')];
    return candidates.find(candidate => existsSync(candidate)) || null;
}
export function getGitDiffWorkerClient(): GitDiffWorkerClient { if (client)
        return client;
    const entry = resolveGitDiffWorkerEntry();
    if (!entry)
        throw new Error('gitDiffWorker.cjs not found; run `node scripts/build-git-diff-worker.mjs`');
    client = new GitDiffWorkerClient({ entry, env: process.env, onError: message => console.error('[GitDiffWorker]', message) });
    return client;
}
export async function shutdownGitDiffWorker(): Promise<void> { const current = client;
    client = undefined;
    if (current)
        await current.shutdown();
}
