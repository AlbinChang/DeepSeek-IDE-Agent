/**
 * BlenderProcessClient 迟到 exit 单元测试（第 66 轮）。
 * 与 Document 同型：崩溃计数必须在身份判断之后，旧进程迟到 exit 不得计入 5 次/60s 熔断。
 */
import { describe, expect, it, vi } from 'vitest';

import { BlenderProcessClient } from '@/blender/BlenderProcessClient.js';

function fakeChild(pid: number) {
    return { pid, kill: () => true } as any;
}

describe('BlenderProcessClient 迟到 exit（第 66 轮 R66-2）', () => {
    it('旧进程迟到 exit 不计重启，只拒绝自己的 pending；当前进程退出才清状态', () => {
        const client = new BlenderProcessClient({ idleTimeoutMs: 0 }) as any;
        const oldChild = fakeChild(1);
        const newChild = fakeChild(2);
        client.child = newChild;
        client.startPromise = Promise.resolve();
        const oldFinish = vi.fn();
        const newFinish = vi.fn();
        client.pending.set(1, { finish: oldFinish, child: oldChild, timeoutMs: 1000 });
        client.pending.set(2, { finish: newFinish, child: newChild, timeoutMs: 1000 });

        client.handleExit(oldChild, 1);

        expect(client.child).toBe(newChild);
        expect(client.restarts).toHaveLength(0);
        expect(oldFinish).toHaveBeenCalledTimes(1);
        expect(newFinish).not.toHaveBeenCalled();

        client.handleExit(newChild, 0);
        expect(client.child).toBeUndefined();
        expect(client.restarts).toHaveLength(1);
        expect(newFinish).toHaveBeenCalledTimes(1);
    });
});
