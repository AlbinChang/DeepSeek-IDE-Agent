import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { LikeC4 } from 'likec4';

import { LIKEC4_DIRECTORY, type LikeC4ErrorInfo, type LikeC4Snapshot } from '@/likec4/LikeC4Assets.js';
import type { MainToLikeC4WorkerMessage, LikeC4WorkerToMainMessage } from '@/likec4/likeC4WorkerProtocol.js';
import { LIKEC4_WORKER_PROTOCOL_VERSION } from '@/likec4/likeC4WorkerProtocol.js';

interface ParentPortLike {
    postMessage(message: LikeC4WorkerToMainMessage): void;
    on(event: 'message', listener: (event: { data: MainToLikeC4WorkerMessage }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
let instance: LikeC4 | undefined;
let root = '';
let removeModelListener: (() => void) | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let refreshing = false;
let refreshAgain = false;
let shuttingDown = false;

function post(message: LikeC4WorkerToMainMessage): void {
    if (!shuttingDown) parentPort?.postMessage(message);
}

async function makeSnapshot(requestId?: string): Promise<void> {
    if (!instance || !root) return;
    const current = instance;
    const errors: LikeC4ErrorInfo[] = [];
    let views: any[] = [];
    let modelData: any;
    try {
        const model = await current.layoutedModel();
        modelData = model.$data;
        views = Object.values(modelData.views || {});
    } catch (error: any) {
        errors.push({ message: error?.message || String(error) });
    }
    for (const error of current.getErrors()) {
        errors.push({ message: error.message, line: error.line, sourceFsPath: error.sourceFsPath });
    }
    const snapshot: LikeC4Snapshot = { root, updatedAt: Date.now(), views, modelData, errors };
    post({ type: 'likec4.snapshot', snapshot, requestId });
}

async function refresh(requestId?: string): Promise<void> {
    if (refreshing) {
        refreshAgain = true;
        return;
    }
    refreshing = true;
    try {
        await makeSnapshot(requestId);
    } catch (error: any) {
        post({ type: 'worker.error', requestId, message: error?.message || String(error) });
    } finally {
        refreshing = false;
        if (refreshAgain) {
            refreshAgain = false;
            scheduleRefresh();
        }
    }
}

function scheduleRefresh(): void {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void refresh();
    }, 120);
}

async function watch(workspaceRoot: string): Promise<void> {
    if (instance && root === workspaceRoot) {
        await refresh();
        return;
    }
    await disposeModel();
    root = workspaceRoot;
    const directory = path.resolve(workspaceRoot, LIKEC4_DIRECTORY);
    await fs.mkdir(directory, { recursive: true });
    instance = await LikeC4.fromWorkspace(directory, { logger: false, watch: true });
    removeModelListener = instance.onModelUpdate(() => scheduleRefresh());
    await refresh();
}

async function disposeModel(): Promise<void> {
    if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
    }
    removeModelListener?.();
    removeModelListener = undefined;
    const current = instance;
    instance = undefined;
    root = '';
    if (current) await current.dispose();
}

async function shutdown(): Promise<void> {
    shuttingDown = true;
    await disposeModel();
    process.exit(0);
}

if (parentPort) {
    parentPort.on('message', ({ data }) => {
        void (async () => {
            try {
                if (data.type === 'likec4.watch') await watch(data.root);
                else if (data.type === 'likec4.refresh') await refresh(data.requestId);
                else if (data.type === 'likec4.shutdown') await shutdown();
            } catch (error: any) {
                post({ type: 'worker.error', message: error?.message || String(error) });
            }
        })();
    });
    parentPort.postMessage({ type: 'worker.ready', protocolVersion: LIKEC4_WORKER_PROTOCOL_VERSION, pid: process.pid });
} else {
    console.error('[LikeC4Worker] process.parentPort is unavailable');
}
