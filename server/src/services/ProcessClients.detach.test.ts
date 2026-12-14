/**
 * 进程客户端 stop() 宽限到期后的「脱钩」不变式（第 77 轮 R77-1）。
 *
 * 背景：64/66 轮给四个客户端加了迟到 exit 的身份守卫；72 轮让 stop() 主动拒绝 pending。
 * 但若宽限期到点仍收不到 exit（SIGKILL 失败 / 句柄残留），ensureStarted() 的
 * `if (this.child && this.startPromise) { await startPromise; return; }` 会把垂死的旧进程
 * 当成就绪进程复用，下一次请求直接写到死进程上，只能挂到自身超时（image 120s / office 300s）。
 * Document/Blender 早有脱钩块，Image/Office 此前缺失——本文件把四个客户端的不变式锁在一起。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BlenderProcessClient } from '@/blender/BlenderProcessClient.js';
import { DocumentProcessClient } from '@/document/DocumentProcessClient.js';
import { ImageProcessClient } from '@/image/ImageProcessClient.js';
import { OfficeProcessClient } from '@/office/OfficeProcessClient.js';

function fakeChild(pid = 4242) {
    return { pid, exitCode: 1, signalCode: null, kill: vi.fn(), once: () => undefined } as any;
}

async function stopWithoutExit(client: any): Promise<void> {
    client.child = fakeChild();
    client.startPromise = Promise.resolve();
    const stopping = client.stop();
    await vi.advanceTimersByTimeAsync(1_500);
    await stopping;
}

afterEach(() => {
    vi.useRealTimers();
});

describe('stop() 宽限到期后脱钩旧进程（第 77 轮 R77-1）', () => {
    it('ImageProcessClient：宽限内无 exit 时清空 child/startPromise', async () => {
        vi.useFakeTimers();
        const client = new ImageProcessClient(
            { sessionId: 's1', sessionDir: 'D:/tmp/detach-image' },
            { idleTimeoutMs: 0 },
        ) as any;
        await stopWithoutExit(client);
        expect(client.child).toBeUndefined();
        expect(client.startPromise).toBeUndefined();
    });

    it('OfficeProcessClient：宽限内无 exit 时清空 child/startPromise', async () => {
        vi.useFakeTimers();
        const client = new OfficeProcessClient({
            sessionId: 's1',
            sessionDir: 'D:/tmp/detach-office',
            idleTimeoutMs: 0,
        }) as any;
        await stopWithoutExit(client);
        expect(client.child).toBeUndefined();
        expect(client.startPromise).toBeUndefined();
    });

    it('DocumentProcessClient / BlenderProcessClient：既有脱钩行为保持不变', async () => {
        vi.useFakeTimers();
        const document = new DocumentProcessClient({
            sessionId: 's1',
            sessionDir: 'D:/tmp/detach-document',
            idleTimeoutMs: 0,
        }) as any;
        await stopWithoutExit(document);
        expect(document.child).toBeUndefined();
        expect(document.startPromise).toBeUndefined();

        const blender = new BlenderProcessClient({ sessionId: 's1', sessionDir: 'D:/tmp/detach-blender', idleTimeoutMs: 0 }) as any;
        await stopWithoutExit(blender);
        expect(blender.child).toBeUndefined();
        expect(blender.startPromise).toBeUndefined();
    });
});