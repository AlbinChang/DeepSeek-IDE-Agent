import { describe, expect, it } from 'vitest';
import { StreamFlushScheduler, type StreamFlushSchedulerDeps } from '@/hooks/streamFlushScheduler';

interface HarnessOptions {
    interactive?: boolean;
    hidden?: boolean;
    /** true 表示「缓冲区为空」：flush 返回 false。 */
    empty?: boolean;
    /** 一帧的间隔（120Hz 屏幕约 8ms，60Hz 约 16ms）。 */
    frameDelayMs?: number;
}

/** 手写调度时钟：只推进「已排队的帧 / 定时器」，完全确定、不依赖真实时间。 */
const createHarness = (options: HarnessOptions = {}) => {
    let now = 1000;
    let nextId = 1;
    let flushes = 0;
    let empty = options.empty === true;
    const frames = new Map<number, { at: number; callback: () => void }>();
    const timers = new Map<number, { at: number; callback: () => void }>();

    const deps: StreamFlushSchedulerDeps = {
        flush: () => {
            flushes += 1;
            return !empty;
        },
        isInteractive: () => options.interactive !== false,
        isDocumentHidden: () => options.hidden === true,
        now: () => now,
        requestFrame: (callback) => {
            const id = nextId++;
            frames.set(id, { at: now + (options.frameDelayMs ?? 16), callback });
            return id;
        },
        cancelFrame: (id) => { frames.delete(id); },
        setTimer: ((callback: () => void, delayMs: number) => {
            const id = nextId++;
            timers.set(id, { at: now + delayMs, callback });
            return id as unknown as ReturnType<typeof setTimeout>;
        }) as StreamFlushSchedulerDeps['setTimer'],
        clearTimer: ((id: ReturnType<typeof setTimeout>) => { timers.delete(Number(id)); }) as StreamFlushSchedulerDeps['clearTimer'],
        minIntervalMs: 16,
        backgroundIntervalMs: 250,
    };

    const scheduler = new StreamFlushScheduler(deps);

    /** 推进时钟到最早到期的帧/定时器并执行它。 */
    const runNext = (): boolean => {
        const candidates = [
            ...Array.from(frames.entries()).map(([id, item]) => ({ kind: 'frame' as const, id, ...item })),
            ...Array.from(timers.entries()).map(([id, item]) => ({ kind: 'timer' as const, id, ...item })),
        ].sort((left, right) => left.at - right.at || left.id - right.id);
        const next = candidates[0];
        if (!next) return false;
        now = Math.max(now, next.at);
        if (next.kind === 'frame') frames.delete(next.id);
        else timers.delete(next.id);
        next.callback();
        return true;
    };

    /** 只执行最早到期的定时器（模拟 rAF 被节流、帧永不执行）。 */
    const runNextTimer = (): boolean => {
        const next = Array.from(timers.entries())
            .map(([id, item]) => ({ id, ...item }))
            .sort((left, right) => left.at - right.at || left.id - right.id)[0];
        if (!next) return false;
        now = Math.max(now, next.at);
        timers.delete(next.id);
        next.callback();
        return true;
    };

    return {
        scheduler,
        runNext,
        runNextTimer,
        advanceBy(deltaMs: number) { now += deltaMs; },
        get flushes() { return flushes; },
        get now() { return now; },
        setEmpty(value: boolean) { empty = value; },
        get pendingFrames() { return frames.size; },
        get pendingTimers() { return timers.size; },
    };
};

describe('StreamFlushScheduler', () => {
    it('flushes the very first delta synchronously instead of waiting for a frame', () => {
        const harness = createHarness();
        harness.scheduler.schedule();
        expect(harness.flushes).toBe(1);
        expect(harness.pendingFrames).toBe(0);
    });

    it('coalesces bursts into one commit per frame', () => {
        const harness = createHarness();
        harness.scheduler.schedule(); // 首帧同步提交
        harness.scheduler.schedule();
        harness.scheduler.schedule();
        harness.scheduler.schedule();
        expect(harness.scheduler.isPending).toBe(true);
        harness.runNext();
        expect(harness.flushes).toBe(2);
        expect(harness.scheduler.isPending).toBe(false);
    });

    it('defers one extra frame when the frame interval is shorter than the minimum commit interval', () => {
        // 120Hz 屏幕：一帧 8ms，但提交间隔下限 16ms。
        const harness = createHarness({ frameDelayMs: 8 });
        harness.scheduler.schedule(); // 首帧提交（lastFlushAt = 1000）
        expect(harness.flushes).toBe(1);

        harness.advanceBy(4); // t=1004，距上次提交 4ms
        harness.scheduler.schedule();
        harness.runNext(); // t=1012：间隔不足 → 顺延，不提交
        expect(harness.flushes).toBe(1);
        harness.runNext(); // t=1020：间隔 20ms → 提交
        expect(harness.flushes).toBe(2);
        expect(harness.scheduler.isPending).toBe(false);
    });

    it('uses the background cadence for non-interactive sessions and hidden documents', () => {
        const background = createHarness({ interactive: false });
        background.scheduler.schedule(); // 首帧仍同步提交
        background.scheduler.schedule();
        expect(background.pendingTimers).toBe(1);
        background.runNext();
        expect(background.flushes).toBe(2);

        const hidden = createHarness({ hidden: true });
        hidden.scheduler.schedule();
        hidden.scheduler.schedule();
        expect(hidden.pendingTimers).toBe(1);
        expect(hidden.pendingFrames).toBe(0);
    });

    it('flushNow cancels the pending frame so a terminal event commits exactly once', () => {
        const harness = createHarness();
        harness.scheduler.schedule(); // 首帧提交
        harness.scheduler.schedule();
        harness.scheduler.flushNow();
        expect(harness.flushes).toBe(2);
        expect(harness.scheduler.isPending).toBe(false);
        expect(harness.runNext()).toBe(false);
    });

    it('cancel drops the pending commit without flushing', () => {
        const harness = createHarness();
        harness.scheduler.schedule();
        harness.scheduler.schedule();
        harness.scheduler.cancel();
        expect(harness.flushes).toBe(1);
        expect(harness.runNext()).toBe(false);
    });

    it('treats an empty-buffer flush as no commit so the next real delta is still immediate', () => {
        const harness = createHarness({ empty: true });
        harness.scheduler.schedule();
        expect(harness.flushes).toBe(1);
        // 空提交不算渲染：下一个真实增量仍同步上屏
        harness.setEmpty(false);
        harness.scheduler.schedule();
        expect(harness.flushes).toBe(2);
        expect(harness.pendingFrames).toBe(0);
    });

    it('flushes via the watchdog timer when the frame never runs (throttled rAF)', () => {
        const harness = createHarness({ frameDelayMs: 8 });
        harness.scheduler.schedule(); // 首帧同步提交
        harness.scheduler.schedule(); // 交互路径：帧 + 250ms 看门狗
        expect(harness.pendingTimers).toBe(1);

        // 模拟 rAF 被节流：不执行帧，只推进看门狗定时器。
        const flushedAt = harness.runNextTimer();
        expect(flushedAt).toBe(true);
        expect(harness.flushes).toBe(2);
        expect(harness.scheduler.isPending).toBe(false);
    });

    it('stops scheduling after dispose', () => {
        const harness = createHarness();
        harness.scheduler.dispose();
        harness.scheduler.schedule();
        expect(harness.flushes).toBe(0);
        expect(harness.scheduler.isPending).toBe(false);
    });
});
