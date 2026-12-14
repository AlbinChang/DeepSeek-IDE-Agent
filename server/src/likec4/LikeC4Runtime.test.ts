import { describe, expect, it, vi } from 'vitest';

import { LikeC4Runtime } from '../../../electron/src/main/likec4/LikeC4Runtime.js';

class FakeWindow {
    destroyed = false;
    listeners = new Map<string, Array<() => void>>();
    webContents = {
        send: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        // 第 81 轮：生产代码新增 webContents.isDestroyed() 守卫（窗口活着但渲染进程已销毁），
        // 测试替身必须补上这个真实 Electron API。
        isDestroyed: () => false,
    };
    loadURL = vi.fn(async () => undefined);
    loadFile = vi.fn(async () => undefined);
    show = vi.fn();
    focus = vi.fn();
    close = vi.fn(() => this.emit('closed'));
    isDestroyed() { return this.destroyed; }
    once(event: string, callback: () => void) { this.on(event, callback); }
    on(event: string, callback: () => void) {
        this.listeners.set(event, [...(this.listeners.get(event) || []), callback]);
    }
    emit(event: string) {
        if (event === 'closed') this.destroyed = true;
        for (const listener of this.listeners.get(event) || []) listener();
    }
}

function fakeWorker() {
    const listeners = new Map<string, Array<(message: any) => void>>();
    return {
        postMessage: vi.fn(),
        kill: vi.fn(),
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        on: vi.fn((event: string, callback: (message: any) => void) => {
            listeners.set(event, [...(listeners.get(event) || []), callback]);
        }),
        emit(event: string, message?: any) {
            for (const listener of listeners.get(event) || []) listener(message);
        },
    };
}

function createRuntime() {
    const window = new FakeWindow();
    const worker = fakeWorker();
    const createWindow = vi.fn(() => window as any);
    const fork = vi.fn(() => worker as any);
    const runtime = new LikeC4Runtime({
        workerEntry: 'worker.cjs',
        preloadPath: 'preload.cjs',
        rendererIndex: 'index.html',
        devUrl: 'http://localhost:5174',
        createWindow,
        fork,
    });
    return { runtime, window, worker, createWindow, fork };
}

describe('LikeC4Runtime', () => {
    it('reuses and focuses one preview window per workspace', async () => {
        const { runtime, window, createWindow } = createRuntime();
        await runtime.openPreview('/workspace');
        await runtime.openPreview('/workspace');
        expect(createWindow).toHaveBeenCalledTimes(1);
        expect(window.focus).toHaveBeenCalled();
        expect(window.loadURL).toHaveBeenCalledTimes(1);
    });

    it('keeps the preview after drawing and recreates it only after user close', async () => {
        const { runtime, window, worker, createWindow } = createRuntime();
        await runtime.openPreview('/workspace');
        expect(worker.kill).not.toHaveBeenCalled();
        expect(window.close).not.toHaveBeenCalled();
        window.emit('closed');
        expect(worker.kill).toHaveBeenCalled();
        await runtime.openPreview('/workspace');
        expect(createWindow).toHaveBeenCalledTimes(2);
        expect(window.isDestroyed()).toBe(true);
    });

    it('forwards worker snapshots to the preview renderer', async () => {
        const { runtime, window, worker } = createRuntime();
        await runtime.openPreview('/workspace');
        const snapshot = {
            root: '/workspace',
            updatedAt: 1,
            views: [{ id: 'index' }],
            modelData: { _stage: 'layouted', views: { index: { id: 'index' } } },
            errors: [],
        };
        worker.emit('message', { type: 'likec4.snapshot', snapshot });
        expect(window.webContents.send).toHaveBeenCalledWith('likec4:snapshot', snapshot);
        expect(runtime.getSnapshot('/workspace')).toEqual(snapshot);
    });

    it('does not fork an orphan worker when the preview window closes during loadURL', async () => {
        const { runtime, window, fork } = createRuntime();
        window.loadURL = vi.fn(async () => {
            window.emit('closed');
        });
        await runtime.openPreview('/workspace-race');
        expect(fork).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform !== 'win32')('treats case-only Windows workspace paths as one preview window', async () => {
        const { runtime, createWindow } = createRuntime();
        await runtime.openPreview('D:\\WorkspaceCase');
        await runtime.openPreview('d:\\workspacecase');
        expect(createWindow).toHaveBeenCalledTimes(1);
    });
});
