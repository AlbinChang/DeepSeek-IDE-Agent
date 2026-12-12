/**
 * 批量/逐帧并发的正确性与调度契约。
 *
 * 背景：单张延迟已到下界，剩余收益在吞吐。并发度与调度必须可测，
 * 否则"并发"很容易变成"结果乱序 / 错误被吞 / 并发开满拖垮内存"。
 */
import { describe, expect, it } from 'vitest';

import { mapWithConcurrency, resolveSwapConcurrency } from '@/opencv/swapEngine.js';

describe('resolveSwapConcurrency', () => {
    it('默认 4 路，上限 8 路，且不超过任务数', () => {
        expect(resolveSwapConcurrency(16, {})).toBe(4);
        expect(resolveSwapConcurrency(2, {})).toBe(2);
        expect(resolveSwapConcurrency(0, {})).toBe(1);
        expect(resolveSwapConcurrency(1, {})).toBe(1);
    });

    it('可通过环境变量调整并夹紧到合法范围', () => {
        expect(resolveSwapConcurrency(16, { OPENCV_SWAP_CONCURRENCY: '8' })).toBe(8);
        expect(resolveSwapConcurrency(16, { OPENCV_SWAP_CONCURRENCY: '99' })).toBe(8);
        expect(resolveSwapConcurrency(16, { OPENCV_SWAP_CONCURRENCY: '2' })).toBe(2);
        // 非法/零值回退默认
        expect(resolveSwapConcurrency(16, { OPENCV_SWAP_CONCURRENCY: '0' })).toBe(4);
        expect(resolveSwapConcurrency(16, { OPENCV_SWAP_CONCURRENCY: 'abc' })).toBe(4);
    });
});

describe('mapWithConcurrency', () => {
    it('结果按输入下标对齐（不因完成顺序乱序）', async () => {
        const outcomes = await mapWithConcurrency([30, 5, 20, 1], 2, async (_delay, index) => {
            await new Promise((resolve) => setTimeout(resolve, _delay));
            return `v${index}`;
        });
        expect(outcomes.map((item) => item.index)).toEqual([0, 1, 2, 3]);
        expect(outcomes.map((item) => (item.ok ? item.value : 'failed'))).toEqual(['v0', 'v1', 'v2', 'v3']);
    });

    it('单点失败被隔离，不影响其它项', async () => {
        const outcomes = await mapWithConcurrency([1, 2, 3], 2, async (value) => {
            if (value === 2) throw new Error('boom');
            return value * 10;
        });
        expect(outcomes[0]).toMatchObject({ index: 0, ok: true, value: 10 });
        expect(outcomes[1]).toMatchObject({ index: 1, ok: false });
        if (!outcomes[1].ok) {
            expect((outcomes[1].error as Error).message).toBe('boom');
        }
        expect(outcomes[2]).toMatchObject({ index: 2, ok: true, value: 30 });
    });

    it('并发上限被真正遵守（不会开满内存）', async () => {
        let inFlight = 0;
        let peak = 0;
        await mapWithConcurrency(Array.from({ length: 12 }, (_, index) => index), 3, async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 10));
            inFlight -= 1;
            return true;
        });
        expect(peak).toBeLessThanOrEqual(3);
        expect(peak).toBeGreaterThan(1);
    });

    it('空输入直接返回空数组', async () => {
        expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
    });
});