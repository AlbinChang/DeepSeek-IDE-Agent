import { describe, expect, it } from 'vitest';
import { mapWithConcurrency } from './concurrency';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('mapWithConcurrency', () => {
    it('maps every item and preserves result order', async () => {
        const results = await mapWithConcurrency([3, 1, 2], 2, async (value) => {
            await delay(value * 5);
            return value * 10;
        });
        expect(results).toEqual([30, 10, 20]);
    });

    it('never exceeds the concurrency limit', async () => {
        let active = 0;
        let peak = 0;
        const items = Array.from({ length: 20 }, (_, index) => index);
        await mapWithConcurrency(items, 3, async () => {
            active += 1;
            peak = Math.max(peak, active);
            await delay(1);
            active -= 1;
            return true;
        });
        expect(peak).toBe(3);
    });

    it('runs everything at once when limit exceeds item count', async () => {
        let active = 0;
        let peak = 0;
        await mapWithConcurrency([1, 2], 8, async () => {
            active += 1;
            peak = Math.max(peak, active);
            await delay(1);
            active -= 1;
        });
        expect(peak).toBe(2);
    });

    it('returns an empty array for empty input', async () => {
        expect(await mapWithConcurrency([], 3, async () => 'x')).toEqual([]);
    });

    it('propagates the first rejection to the caller', async () => {
        await expect(mapWithConcurrency([1, 2, 3], 2, async (value) => {
            if (value === 2) throw new Error('boom');
            await delay(1);
            return value;
        })).rejects.toThrow('boom');
    });
});