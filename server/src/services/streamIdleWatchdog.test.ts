import { describe, expect, it, vi } from 'vitest';
import { createStreamIdleWatchdog, STREAM_IDLE_TIMEOUT_MS, mergeAbortSignals } from './streamIdleWatchdog.js';

/**
 * 流式挂死的判定必须可组合：外部取消（用户点停止）与内部空闲超时都要能打断同一次请求。
 */
describe('stream idle watchdog', () => {
    it('exposes a positive idle threshold', () => {
        expect(STREAM_IDLE_TIMEOUT_MS).toBeGreaterThan(0);
    });

    it('propagates external abort to the merged signal', () => {
        const external = new AbortController();
        const idle = new AbortController();
        const merged = mergeAbortSignals(external.signal, idle.signal);
        external.abort(new Error('user cancelled'));
        expect(merged.signal.aborted).toBe(true);
        merged.cleanup();
    });

    it('propagates idle timeout abort to the merged signal', () => {
        const external = new AbortController();
        const idle = new AbortController();
        const merged = mergeAbortSignals(external.signal, idle.signal);
        idle.abort(new Error('idle timeout'));
        expect(merged.signal.aborted).toBe(true);
        merged.cleanup();
    });

    it('returns the idle signal untouched when there is no external signal', () => {
        const idle = new AbortController();
        const merged = mergeAbortSignals(undefined, idle.signal);
        expect(merged.signal).toBe(idle.signal);
        merged.cleanup();
    });
});
describe('createStreamIdleWatchdog', () => {
    it('aborts after the idle threshold and resets on each arm', () => {
        vi.useFakeTimers();
        try {
            const watchdog = createStreamIdleWatchdog(1000, 'idle');
            watchdog.arm();
            vi.advanceTimersByTime(900);
            expect(watchdog.signal.aborted).toBe(false);

            watchdog.arm(); // 收到 chunk → 重置
            vi.advanceTimersByTime(900);
            expect(watchdog.signal.aborted).toBe(false);

            vi.advanceTimersByTime(200);
            expect(watchdog.signal.aborted).toBe(true);
            watchdog.dispose();
        } finally {
            vi.useRealTimers();
        }
    });

    it('dispose stops the timer so no abort fires afterwards', () => {
        vi.useFakeTimers();
        try {
            const watchdog = createStreamIdleWatchdog(1000);
            watchdog.arm();
            watchdog.dispose();
            vi.advanceTimersByTime(5000);
            expect(watchdog.signal.aborted).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});
