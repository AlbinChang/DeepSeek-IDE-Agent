/**
 * LikeC4 预览窗口生命周期回归（第 78 轮 R78-1 的正式用例，第 79 轮补齐基建）。
 *
 * R78-1 的失效链路：关闭预览后立刻重开同一工作区，旧窗口的 closed 事件迟到，
 * closeWorkspace 按 key 取到“新 entry”，删掉槽位并 kill 新 worker，预览永久空白。
 * 这里用 createWindow / fork 注入 seam 复现事件时序，不依赖真实 electron 与子进程。
 */
import { EventEmitter } from 'node:events';

// describe / it / expect / vi 由 vitest.config.ts 的 globals 注入（见配置内注释）。

// 'electron' 由 vitest.config.ts 的 alias 指向 test/electron-stub.ts；
// 真实行为全部通过 createWindow / fork 注入，不需要 vi.mock。
import { LikeC4Runtime } from './LikeC4Runtime.js';

class FakeWindow extends EventEmitter {
    destroyed = false;
    webContents = {
        send: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        isDestroyed: () => false,
    };
    show = vi.fn();
    focus = vi.fn();
    close = vi.fn(() => {
        this.destroyed = true;
        this.emit('closed');
    });
    async loadFile(): Promise<void> {
        // 立即完成，模拟渲染层加载成功
    }
    async loadURL(): Promise<void> {
        // 同上
    }
    isDestroyed(): boolean {
        return this.destroyed;
    }
}

function fakeWorker(): any {
    return {
        postMessage: vi.fn(),
        kill: vi.fn(),
        on: vi.fn(),
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
    };
}

function createRuntime() {
    const windows: FakeWindow[] = [];
    const workers = [fakeWorker(), fakeWorker(), fakeWorker()];
    let workerIndex = 0;
    const runtime = new LikeC4Runtime({
        workerEntry: 'unused-worker-entry',
        preloadPath: 'unused-preload',
        rendererIndex: 'unused-renderer.html',
        createWindow: () => {
            const window = new FakeWindow();
            windows.push(window);
            return window as any;
        },
        fork: () => workers[workerIndex++] as any,
    });
    return { runtime, windows, workers };
}

const ROOT = 'D:/tmp/likec4-runtime-test';

describe('LikeC4Runtime 预览窗口生命周期（R78-1）', () => {
    it('关闭后立刻重开时，旧窗口迟到的 closed 不得杀掉新 worker', async () => {
        const { runtime, windows, workers } = createRuntime();
        await runtime.openPreview(ROOT);
        expect(windows).toHaveLength(1);
        expect(workers[0].postMessage).toHaveBeenCalledWith({ type: 'likec4.watch', root: expect.any(String) });

        // 旧窗口已销毁，但它的 closed 事件还没派发（Electron 事件队列语义）
        windows[0].destroyed = true;
        await runtime.openPreview(ROOT);
        expect(windows).toHaveLength(2);
        expect(workers[1].postMessage).toHaveBeenCalledWith({ type: 'likec4.watch', root: expect.any(String) });

        // 迟到的 closed：身份守卫必须让它不生效
        windows[0].emit('closed');
        expect(workers[1].kill).not.toHaveBeenCalled();

        // 新 entry 仍可用：refresh 能打到新 worker
        runtime.refresh(ROOT);
        expect(workers[1].postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'likec4.refresh' }),
        );
    });

    it('当前窗口真正关闭时，仍会释放自己的 worker', async () => {
        const { runtime, windows, workers } = createRuntime();
        await runtime.openPreview(ROOT);
        windows[0].emit('closed');

        expect(workers[0].kill).toHaveBeenCalledTimes(1);
        expect(workers[0].postMessage).toHaveBeenCalledWith({ type: 'likec4.shutdown' });
        // 槽位已释放：之后再 refresh 不应再触达该 worker
        const before = workers[0].postMessage.mock.calls.length;
        runtime.refresh(ROOT);
        expect(workers[0].postMessage.mock.calls.length).toBe(before);
    });

    it('窗口已销毁时触发 ready-to-show 不抛异常（不调用 show）', async () => {
        const { runtime, windows } = createRuntime();
        await runtime.openPreview(ROOT);
        windows[0].destroyed = true;
        expect(() => windows[0].emit('ready-to-show')).not.toThrow();
        expect(windows[0].show).not.toHaveBeenCalled();
    });

    it('正常窗口收到 ready-to-show 时显示窗口', async () => {
        const { runtime, windows } = createRuntime();
        await runtime.openPreview(ROOT);
        windows[0].emit('ready-to-show');
        expect(windows[0].show).toHaveBeenCalledTimes(1);
    });
});