import { describe, expect, it } from 'vitest';
import { STREAM_IDLE_TIMEOUT_MS, mergeAbortSignals } from './streamIdleWatchdog.js';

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