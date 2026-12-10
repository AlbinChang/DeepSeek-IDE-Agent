import { BrowserWindow, utilityProcess, shell } from 'electron';
import * as path from 'node:path';

import type { LikeC4Snapshot } from '@/likec4/LikeC4Assets.js';
import type { LikeC4WorkerToMainMessage } from '@/likec4/likeC4WorkerProtocol.js';
import { isLikeC4WorkerToMainMessage } from '@/likec4/likeC4WorkerProtocol.js';

interface PreviewEntry {
    window: BrowserWindow;
    worker?: Electron.UtilityProcess;
    snapshot?: LikeC4Snapshot;
}

export interface LikeC4RuntimeOptions {
    workerEntry: string;
    preloadPath: string;
    rendererIndex: string;
    devUrl?: string;
    fork?: typeof utilityProcess.fork;
    createWindow?: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
}

/** 每工作区一个预览窗口 + 一个独立 LikeC4 worker；窗口关闭即释放 worker。 */
export class LikeC4Runtime {
    private readonly previews = new Map<string, PreviewEntry>();
    private refreshSequence = 0;
    private workerSequence = 0;

    constructor(private readonly options: LikeC4RuntimeOptions) {}

    private keyFor(root: string): { normalized: string; key: string } {
        const normalized = path.resolve(root);
        const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
        return { normalized, key };
    }

    async openPreview(root: string): Promise<void> {
        const { normalized, key } = this.keyFor(root);
        let entry = this.previews.get(key);
        if (entry && !entry.window.isDestroyed()) {
            this.ensureWorker(normalized, entry);
            entry.window.show();
            entry.window.focus();
            this.refresh(normalized);
            return;
        }
        this.previews.delete(key);
        const createWindow = this.options.createWindow ?? ((options) => new BrowserWindow(options));
        const window = createWindow({
            width: 1280,
            height: 860,
            minWidth: 900,
            minHeight: 600,
            title: `LikeC4 Preview — ${path.basename(normalized)}`,
            backgroundColor: '#0b1020',
            show: false,
            webPreferences: {
                preload: this.options.preloadPath,
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: false,
                webSecurity: true,
            },
        });
        entry = { window };
        this.previews.set(key, entry);
        window.webContents.setWindowOpenHandler(({ url }) => {
            if (/^https?:/i.test(url)) void shell.openExternal(url);
            return { action: 'deny' };
        });
        window.webContents.on?.('will-navigate', (event, url) => {
            const devOrigin = this.options.devUrl ? new URL(this.options.devUrl).origin : '';
            if (url.startsWith('file://') || (devOrigin && url.startsWith(devOrigin))) return;
            event.preventDefault();
            if (/^https?:/i.test(url)) void shell.openExternal(url);
        });
        window.once('ready-to-show', () => window.show());
        window.on('closed', () => { void this.closeWorkspace(normalized, false); });

        if (this.options.devUrl) {
            const url = new URL(this.options.devUrl);
            url.searchParams.set('window', 'likec4-preview');
            url.searchParams.set('root', normalized);
            await window.loadURL(url.toString());
        } else {
            await window.loadFile(this.options.rendererIndex, {
                query: { window: 'likec4-preview', root: normalized },
            });
        }
        // loadURL/loadFile 期间用户可能已关闭窗口，此时不得再启动孤儿 worker。
        if (window.isDestroyed() || this.previews.get(key) !== entry) return;
        this.ensureWorker(normalized, entry);
        window.webContents.send('likec4:watch', { root: normalized });
    }

    refresh(root: string): void {
        const { normalized, key } = this.keyFor(root);
        const entry = this.previews.get(key);
        if (!entry || entry.window.isDestroyed()) return;
        this.ensureWorker(normalized, entry);
        entry.worker?.postMessage({ type: 'likec4.refresh', requestId: `refresh-${++this.refreshSequence}` });
    }

    getSnapshot(root: string): LikeC4Snapshot | undefined {
        return this.previews.get(this.keyFor(root).key)?.snapshot;
    }

    async closeWorkspace(root: string, closeWindow = true): Promise<void> {
        const { key } = this.keyFor(root);
        const entry = this.previews.get(key);
        if (!entry) return;
        this.previews.delete(key);
        if (entry.worker) {
            try { entry.worker.postMessage({ type: 'likec4.shutdown' }); } catch { /* already exited */ }
            entry.worker.kill();
        }
        if (closeWindow && !entry.window.isDestroyed()) entry.window.close();
    }

    async shutdown(): Promise<void> {
        await Promise.all([...this.previews.keys()].map((key) => this.closeWorkspace(key)));
    }

    private ensureWorker(root: string, entry: PreviewEntry): void {
        if (entry.worker) return;
        const fork = this.options.fork ?? utilityProcess.fork;
        const worker = fork(this.options.workerEntry, [], {
            serviceName: `likec4-preview-${process.pid}-${++this.workerSequence}`,
            stdio: 'pipe',
            env: process.env,
        });
        entry.worker = worker;
        worker.stdout?.on('data', () => undefined);
        worker.stderr?.on('data', () => undefined);
        worker.on('message', (message: LikeC4WorkerToMainMessage) => {
            if (!isLikeC4WorkerToMainMessage(message)) return;
            if (message.type === 'likec4.snapshot') {
                entry.snapshot = message.snapshot;
                if (!entry.window.isDestroyed()) entry.window.webContents.send('likec4:snapshot', message.snapshot);
            } else if (message.type === 'worker.error') {
                console.error('[LikeC4Runtime] Worker error:', message.message);
            }
        });
        worker.on('exit', () => {
            if (entry.worker === worker) entry.worker = undefined;
        });
        worker.postMessage({ type: 'likec4.watch', root });
    }
}
