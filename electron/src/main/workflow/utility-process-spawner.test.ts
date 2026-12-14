/**
 * Workflow utilityProcess 适配器生命周期回归（第 80 轮）。
 *
 * R80-1：shutdown 一旦开始（含「检查 -> fork -> 建 handle」之间开始的窄窗口），
 * 之后加入 handles 的新进程会脱离 shutdown 的清理列表，Electron 退出后留下僵尸进程树。
 * 这里用注入 fork + 假 child 覆盖三条路径：shutdown 后不再 fork；加入后复核并回收；
 * 正常 spawn/exit/shutdown 的消息与退出状态。
 */
import { EventEmitter } from 'node:events';

import { UtilityProcessWorkflowSpawner } from './utility-process-spawner.js';

class FakeChild extends EventEmitter {
    // pid 置 0：kill() 走 child.kill() 分支，避免测试里真的去 spawn taskkill
    pid = 0;
    postMessage = vi.fn();
    kill = vi.fn(() => {
        // 模拟 taskkill / utilityProcess.kill 的异步退出：直接派发 exit
        this.emit('exit', 0);
    });
    stdout = new EventEmitter();
    stderr = new EventEmitter();
}

const request = { sessionId: 's-1', workerId: 'w-1', heapMB: 512 } as any;

function createSpawner() {
    const children: FakeChild[] = [];
    const fork = vi.fn(() => {
        const child = new FakeChild();
        children.push(child);
        return child as any;
    });
    const spawner = new UtilityProcessWorkflowSpawner({
        entry: 'unused-worker-entry.js',
        env: { PATH: process.env.PATH || '' },
        fork: fork as any,
    });
    return { spawner, fork, children };
}

describe('UtilityProcessWorkflowSpawner 生命周期（R80-1）', () => {
    it('shutdown 开始后不再 fork 新进程', () => {
        const { spawner, fork } = createSpawner();
        (spawner as any).shuttingDown = true;
        expect(() => spawner.spawn(request)).toThrow(/shutting down/);
        expect(fork).not.toHaveBeenCalled();
    });

    it('handle 加入 handles 期间 shutdown 抢先开始时，回收该进程并从集合移除', () => {
        const { spawner, children } = createSpawner();
        const handles = (spawner as any).handles as Set<unknown>;
        const originalAdd = handles.add.bind(handles);
        // 模拟「spawn 已通过前置检查，shutdown 在 handles.add 这一瞬间开始」
        (handles as any).add = (handle: unknown) => {
            originalAdd(handle);
            (spawner as any).shuttingDown = true;
            return handles;
        };

        expect(() => spawner.spawn(request)).toThrow(/shutting down/);
        expect(children).toHaveLength(1);
        expect(children[0].kill).toHaveBeenCalledTimes(1);
        expect(handles.size).toBe(0);
    });

    it('正常 spawn/exit 后 handle 标记已退出并从集合移除', () => {
        const { spawner, children } = createSpawner();
        const handle = spawner.spawn(request);
        const handles = (spawner as any).handles as Set<unknown>;
        expect(handles.size).toBe(1);
        expect(handle.hasExited).toBe(false);
        expect(handle.pid).toBe(0);

        children[0].emit('exit', 0);
        expect(handle.hasExited).toBe(true);
        expect(handles.size).toBe(0);
    });

    it('shutdown 会杀掉全部 handle 并清空集合', async () => {
        const { spawner, children } = createSpawner();
        spawner.spawn(request);
        spawner.spawn({ ...request, workerId: 'w-2' } as any);
        expect(children).toHaveLength(2);

        await spawner.shutdown();
        expect(children[0].kill).toHaveBeenCalled();
        expect(children[1].kill).toHaveBeenCalled();
        expect((spawner as any).handles.size).toBe(0);
        expect(() => spawner.spawn(request)).toThrow(/shutting down/);
    });
});