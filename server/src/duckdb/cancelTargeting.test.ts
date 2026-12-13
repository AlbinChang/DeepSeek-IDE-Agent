import { describe, expect, it } from 'vitest';
import { shouldInterruptActive } from './cancelTargeting.js';

/**
 * DuckDB 的 interrupt 是连接级：取消/超时只应打断“正在执行”的那条语句。
 * 目标还在排队时调用 interrupt，会误伤当前正在跑的长查询。
 */
describe('DuckDB cancel targeting', () => {
    it('interrupts when the target is the request currently executing', () => {
        expect(shouldInterruptActive(7, 7)).toBe(true);
    });

    it('does not interrupt when the target is still queued behind another request', () => {
        expect(shouldInterruptActive(3, 7)).toBe(false);
    });

    it('does not interrupt when nothing is executing', () => {
        expect(shouldInterruptActive(null, 7)).toBe(false);
    });
});