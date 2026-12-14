/**
 * ImageProcessClient 生命周期单元测试（第 66 轮）。
 * 不拉起真实 worker，直接验证「迟到 exit」边界：stop() 的 800ms 宽限先于 exit 到期时，
 * 旧进程的 exit 可能在新进程已就绪后才到。旧实现无条件清 child/startPromise 并 rejectAll，
 * 会把新进程刚建立的状态与请求一起打掉。
 */
import { describe, expect, it, vi } from 'vitest';

import { ImageProcessClient } from '@/image/ImageProcessClient.js';

function fakeChild(pid: number) {
    return { pid, kill: () => true } as any;
}

describe('ImageProcessClient 迟到 exit（第 66 轮 R66-1）', () => {
    it('旧进程晚到的 exit 不清空新进程状态、不 reject 新 pending、不计重启', () => {
        const client = new ImageProcessClient(
            { sessionId: 's1', sessionDir: 'D:/tmp/image' },
            { idleTimeoutMs: 0 },
        ) as any;
        const oldChild = fakeChild(1001);
        const newChild = fakeChild(1002);
        client.child = newChild;
        const finish = vi.fn();
        client.pending.set(1, { finish });

        client.handleExit(oldChild, 1);

        expect(client.child).toBe(newChild);
        expect(finish).not.toHaveBeenCalled();
        expect(client.restarts).toHaveLength(0);

        // 当前进程退出时才清状态并拒绝它自己的请求
        client.handleExit(newChild, 0);
        expect(client.child).toBeUndefined();
        expect(finish).toHaveBeenCalledTimes(1);
        expect(client.restarts).toHaveLength(1);
    });
});
