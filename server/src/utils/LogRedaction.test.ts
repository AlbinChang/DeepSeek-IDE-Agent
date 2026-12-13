import { describe, expect, it } from 'vitest';
import { redactSensitiveText } from '@/utils/LogRedaction.js';

describe('redactSensitiveText', () => {
    it('替换 sk- 开头的 API Key、JSON 密钥字段与 Bearer token', () => {
        const input = JSON.stringify({
            apiKey: 'sk-abcdefgh12345678',
            password: 'super-secret',
            headers: { authorization: 'Bearer abcdefghijklmnop' },
            text: '请使用 sk-zzzzzzzz99999999 调用',
            model: 'deepseek-chat',
        });

        const output = redactSensitiveText(input);

        expect(output).not.toContain('sk-abcdefgh12345678');
        expect(output).not.toContain('super-secret');
        expect(output).not.toContain('abcdefghijklmnop');
        expect(output).not.toContain('sk-zzzzzzzz99999999');
        expect(output).toContain('deepseek-chat');
        // 脱敏后仍是可解析的 JSON，便于诊断工具读取。
        expect(() => JSON.parse(output)).not.toThrow();
    });

    it('普通文本与已脱敏内容保持原样', () => {
        expect(redactSensitiveText('{"a":1,"b":"普通内容"}')).toBe('{"a":1,"b":"普通内容"}');
    });
});