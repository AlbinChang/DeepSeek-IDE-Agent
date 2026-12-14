/**
 * OfficeProcessClient 生命周期单元测试（第 64 轮）。
 *
 * 这里不拉起真实 worker，而是直接验证「迟到 exit」的边界：
 * stop() 的宽限期一到就放行，旧进程的 exit 事件可能晚于新进程 spawn 才到，
 * 旧实现会把新进程的 child 引用清空并 reject 新进程的 pending。
 */
import { describe, expect, it, vi } from 'vitest';

import { OfficeProcessClient } from '@/office/OfficeProcessClient.js';

function fakeChild(pid: number) {
    return {
        pid,
        killed: false,
        stdout: { on: () => undefined },
        stderr: { on: () => undefined, setEncoding: () => undefined },
        stdin: { write: () => true, end: () => undefined },
        once: () => undefined,
        kill: () => true,
        on: () => undefined,
    } as any;
}

function newClient() {
    return new OfficeProcessClient({ sessionId: 's1', sessionDir: 'D:/tmp/office', idleTimeoutMs: 0, executeTimeoutMs: 5000 });
}

describe('OfficeProcessClient 迟到 exit（第 64 轮 R64-2）', () => {
    it('旧进程晚到的 exit 不清空新进程引用、不 reject 新进程请求、不计入重启次数', () => {
        const client = newClient() as any;
        const oldChild = fakeChild(1001);
        const newChild = fakeChild(1002);
        client.child = newChild;
        const pendingFinish = vi.fn();
        client.pending.set(7, { finish: pendingFinish });

        client.handleExit(oldChild, 1);

        expect(client.child).toBe(newChild);
        expect(pendingFinish).not.toHaveBeenCalled();
        expect(client.restarts).toHaveLength(0);

        // 新进程自己退出时才清理，并 reject 它自己的请求
        client.handleExit(newChild, 0);
        expect(client.child).toBeUndefined();
        expect(pendingFinish).toHaveBeenCalledTimes(1);
        expect(client.restarts).toHaveLength(1);
    });

    it('stop() 期间旧进程退出不计入重启次数（避免误触崩溃熔断）', () => {
        const client = newClient() as any;
        const child = fakeChild(2001);
        client.child = child;
        client.stopping = true;
        client.handleExit(child, 0);
        expect(client.child).toBeUndefined();
        expect(client.restarts).toHaveLength(0);
    });
});
