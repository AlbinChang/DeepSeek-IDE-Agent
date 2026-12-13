import { beforeEach, describe, expect, it } from 'vitest';

import { CompletionService } from '@/services/CompletionService.js';

/**
 * 回归：补全限流桶按 userId 存放，长期运行进程中不能无限增长。
 * - 单用户 61 次/分钟触发配额错误（原有语义不变）；
 * - 窗口过去后计数重置；
 * - 桶数触顶时回收过期桶，并在全部活跃时按插入顺序淘汰，size 不超过上限。
 */
const buckets = () => (CompletionService as any).userRateLimits as Map<string, { count: number; resetTime: number }>;
const check = (userId: string) => (CompletionService as any).checkRateLimit(userId);
const MAX_ENTRIES = (CompletionService as any).RATE_LIMIT_MAX_ENTRIES as number;

describe('CompletionService.checkRateLimit', () => {
    beforeEach(() => {
        buckets().clear();
    });

    it('单用户窗口内第 61 次触发配额错误', () => {
        for (let i = 0; i < 60; i++) expect(() => check('user-a')).not.toThrow();
        expect(() => check('user-a')).toThrow(/Completion rate limited/);
    });

    it('窗口过期后计数重置', () => {
        for (let i = 0; i < 60; i++) check('user-b');
        buckets().set('user-b', { count: 60, resetTime: Date.now() - 1 });
        expect(() => check('user-b')).not.toThrow();
        expect(buckets().get('user-b')!.count).toBe(1);
    });

    it('桶数不超过上限（大量不同 userId 仍被回收）', () => {
        for (let i = 0; i < MAX_ENTRIES + 500; i++) check(`user-${i}`);
        expect(buckets().size).toBeLessThanOrEqual(MAX_ENTRIES);
    });

    it('触顶时优先回收已过期桶，活跃桶保留', () => {
        const now = Date.now();
        for (let i = 0; i < MAX_ENTRIES; i++) {
            buckets().set(`stale-${i}`, { count: 5, resetTime: now - 1_000 });
        }
        check('active-user');
        expect(buckets().size).toBeLessThanOrEqual(MAX_ENTRIES);
        expect(buckets().has('active-user')).toBe(true);
        expect(buckets().has('stale-0')).toBe(false);
    });
});