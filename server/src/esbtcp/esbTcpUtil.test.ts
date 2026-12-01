import { describe, expect, it } from 'vitest';

import { formatBeijingTime, maskSensitive, summarize } from './esbTcpUtil.js';

describe('esb-tcp 北京时间', () => {
    it('按 Asia/Shanghai 输出 yyyy-MM-dd HH:mm:ss.SSS', () => {
        expect(formatBeijingTime(new Date('2026-12-01T07:52:58.903Z'))).toBe('2026-12-01 15:52:58.903');
    });

    it('跨自然日按北京时间切分', () => {
        expect(formatBeijingTime(new Date('2026-11-30T16:00:00.000Z'))).toBe('2026-12-01 00:00:00.000');
    });
});

describe('esb-tcp 脱敏与摘要', () => {
    it('掩码 JSON 与键值对形式的敏感字段', () => {
        expect(maskSensitive('{"password":"secret123"}')).toBe('{"password":"se*****23"}');
        expect(maskSensitive('账号=6222021234567890')).toContain('62********90');
        expect(maskSensitive('phone=13800138000')).toContain('13*******00');
    });

    it('摘要压平换行并截断', () => {
        const summary = summarize('a\nb', 120);
        expect(summary).toBe('a b');
        const truncated = summarize('x'.repeat(200), 16);
        expect(truncated).toContain('...truncated originalChars=200');
        expect(truncated.length).toBeLessThan(60);
    });

    it('非敏感文本原样保留', () => {
        expect(maskSensitive('orderId=10086&status=OK')).toBe('orderId=10086&status=OK');
    });
});
