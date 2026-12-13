import { describe, it, expect } from 'vitest';
import { fileLogger, shouldExitAfterUncaughtException } from '@/utils/Logger.js';

/**
 * 日志模块的 flush 定时器是常驻型：一旦 hold 事件循环，worker/CLI 进程
 * 在任务结束后无法自然退出（只能等外部 SIGKILL）。这里锁住 unref 行为。
 */
describe('FileLogger flush timer', () => {
    it('does not hold the event loop open', () => {
        fileLogger.init();
        const timer = (fileLogger as unknown as { flushTimer: NodeJS.Timeout | null }).flushTimer;
        expect(timer).toBeTruthy();
        expect(timer!.hasRef()).toBe(false);
    });
});

/**
 * 日志模块的 uncaughtException 监听器会让 Node 不再默认崩溃退出：
 * 只有在它是唯一监听者（宿主无兜底）时才需要补一次退出。
 */
describe('shouldExitAfterUncaughtException', () => {
    it('exits when the logger is the only uncaughtException listener', () => {
        expect(shouldExitAfterUncaughtException(1)).toBe(true);
    });

    it('leaves the decision to the host when it registered its own handler', () => {
        expect(shouldExitAfterUncaughtException(2)).toBe(false);
    });
});