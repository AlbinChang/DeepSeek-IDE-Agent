/**
 * 进程客户端「主动停止」时的 pending 拒绝（第 72 轮 R72-1）。
 *
 * 背景：64/66 轮给各客户端加了「迟到 exit 身份守卫」——旧进程晚到的 exit 不再清状态。
 * 但 stop() 的宽限期到点后若收不到 exit（SIGKILL 失败/句柄残留），旧 exit 会被守卫丢弃，
 * 该进程的 pending 就没人拒绝了，调用方只能等到自己的请求超时（image 120s / office 300s）。
 * stop() 必须在主动停止时立刻拒绝绑定该进程的请求。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BlenderProcessClient } from '@/blender/BlenderProcessClient.js';
import { DocumentProcessClient } from '@/document/DocumentProcessClient.js';
import { ImageProcessClient } from '@/image/ImageProcessClient.js';
import { OfficeProcessClient } from '@/office/OfficeProcessClient.js';

function fakeChild(pid = 4242) {
    return { pid, exitCode: 1, signalCode: null, kill: vi.fn(), once: () => undefined } as any;
}

async function finishStop(promise: Promise<unknown>): Promise<void> {
    // 宽限期（800~1000ms）到点后 stop 才会 resolve
    await vi.advanceTimersByTimeAsync(1_500);
    await promise;
}

afterEach(() => {
    vi.useRealTimers();
});

describe('进程客户端主动停止时拒绝 pending（第 72 轮 R72-1）', () => {
    it('ImageProcessClient：stop() 立刻拒绝 pending，不必等迟到 exit 或请求超时', async () => {
        vi.useFakeTimers();
        const client = new ImageProcessClient(
            { sessionId: 's1', sessionDir: 'D:/tmp/stop-image' },
            { idleTimeoutMs: 0 },
        ) as any;
        const child = fakeChild();
        client.child = child;
        const finish = vi.fn();
        client.pending.set(1, { finish });

        const stopping = client.stop();
        expect(finish).toHaveBeenCalledTimes(1);
        await finishStop(stopping);
    });

    it('OfficeProcessClient：stop() 立刻拒绝 pending', async () => {
        vi.useFakeTimers();
        const client = new OfficeProcessClient({
            sessionId: 's1',
            sessionDir: 'D:/tmp/stop-office',
            idleTimeoutMs: 0,
        }) as any;
        const child = fakeChild();
        client.child = child;
        const finish = vi.fn();
        client.pending.set(1, { finish });

        const stopping = client.stop();
        expect(finish).toHaveBeenCalledTimes(1);
        await finishStop(stopping);
    });

    it('DocumentProcessClient：stop() 只拒绝绑定该进程的 pending', async () => {
        vi.useFakeTimers();
        const client = new DocumentProcessClient({
            sessionId: 's1',
            sessionDir: 'D:/tmp/stop-document',
            idleTimeoutMs: 0,
        }) as any;
        const child = fakeChild();
        const otherChild = fakeChild(7);
        client.child = child;
        const mine = vi.fn();
        const other = vi.fn();
        client.pending.set(1, { finish: mine, child });
        client.pending.set(2, { finish: other, child: otherChild });

        const stopping = client.stop();
        expect(mine).toHaveBeenCalledTimes(1);
        expect(other).not.toHaveBeenCalled();
        await finishStop(stopping);
    });

    it('BlenderProcessClient：stop() 只拒绝绑定该进程的 pending', async () => {
        vi.useFakeTimers();
        const client = new BlenderProcessClient({ idleTimeoutMs: 0 }) as any;
        const child = fakeChild();
        const otherChild = fakeChild(8);
        client.child = child;
        const mine = vi.fn();
        const other = vi.fn();
        client.pending.set(1, { finish: mine, child, timeoutMs: 1000 });
        client.pending.set(2, { finish: other, child: otherChild, timeoutMs: 1000 });

        const stopping = client.stop();
        expect(mine).toHaveBeenCalledTimes(1);
        expect(other).not.toHaveBeenCalled();
        await finishStop(stopping);
    });
});
