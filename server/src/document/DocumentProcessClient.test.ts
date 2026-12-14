/**
 * DocumentProcessClient 生命周期单元测试（第 66 轮）。
 * 旧实现把 `restarts.push` 写在身份判断之前：stop() 宽限期后旧进程迟到 exit 会白记一次崩溃，
 * 5 次/60s 熔断可能被旧进程的迟到事件提前触发。
 */
import { describe, expect, it, vi } from 'vitest';

import { DocumentProcessClient } from '@/document/DocumentProcessClient.js';

function fakeChild(pid: number) {
    return { pid, kill: () => true } as any;
}

describe('DocumentProcessClient 迟到 exit（第 66 轮 R66-2）', () => {
    it('旧进程迟到 exit：不清空新进程、不计重启，但只拒绝它自己的 pending', () => {
        const client = new DocumentProcessClient({ sessionId: 's1', sessionDir: 'D:/tmp/doc', idleTimeoutMs: 0 }) as any;
        const oldChild = fakeChild(1);
        const newChild = fakeChild(2);
        client.child = newChild;
        client.startPromise = Promise.resolve();
        const oldFinish = vi.fn();
        const newFinish = vi.fn();
        client.pending.set(1, { finish: oldFinish, child: oldChild });
        client.pending.set(2, { finish: newFinish, child: newChild });

        client.handleExit(oldChild, 1);

        expect(client.child).toBe(newChild);
        expect(client.startPromise).toBeTruthy();
        expect(client.restarts).toHaveLength(0);
        expect(oldFinish).toHaveBeenCalledTimes(1);
        expect(newFinish).not.toHaveBeenCalled();

        client.handleExit(newChild, 0);
        expect(client.child).toBeUndefined();
        expect(client.startPromise).toBeUndefined();
        expect(client.restarts).toHaveLength(1);
        expect(newFinish).toHaveBeenCalledTimes(1);
    });
});
