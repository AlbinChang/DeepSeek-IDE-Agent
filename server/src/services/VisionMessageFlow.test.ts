import { describe, expect, it } from 'vitest';
import {
    MessagePreparationService,
    estimateMessagesJsonBytes,
} from '@/services/MessagePreparationService.js';
import {
    compactMessageContentForHistory,
    containsInlineImageData,
    sanitizeHistoryForPersistence,
} from '@/services/VisionHistorySanitizer.js';

const IMAGE_BLOCK = {
    type: 'image_url',
    image_url: { url: `data:image/webp;base64,${'A'.repeat(2 * 1024 * 1024)}` },
};

describe('默认模式消息构造隔离', () => {
    it('普通字符串 user 消息保持原样，不含 image block', () => {
        const messages = MessagePreparationService.buildMessages({
            systemPrompt: 'system',
            pinnedUserMessage: '普通文本指令',
            incomingMessages: [
                { role: 'system', content: 'system' },
                { role: 'assistant', content: '上一轮回复' },
            ],
        });
        expect(messages.find((message) => message.role === 'user')).toEqual({
            role: 'user',
            content: '普通文本指令',
        });
        expect(JSON.stringify(messages)).not.toContain('image_url');
    });

    it('视觉模式 block array pinned user 原样透传', () => {
        const content = [
            { type: 'text', text: '请描述' },
            IMAGE_BLOCK,
        ];
        const messages = MessagePreparationService.buildMessages({
            systemPrompt: 'system',
            pinnedUserMessage: content,
            incomingMessages: [{ role: 'system', content: 'system' }],
        });
        expect(messages[messages.length - 1]).toEqual({ role: 'user', content });
    });
});

describe('视觉消息上下文预算', () => {
    it('image block 按 2048 字节/片估算，不把 base64 全量计入', () => {
        const imageMessage = {
            role: 'user',
            content: [{ type: 'text', text: '图' }, IMAGE_BLOCK],
        };
        const estimated = estimateMessagesJsonBytes([imageMessage]);
        expect(estimated).toBeLessThan(20_000);
        expect(JSON.stringify(imageMessage).length).toBeGreaterThan(2 * 1024 * 1024);
    });
});

describe('会话历史持久化收敛', () => {
    it('block array 中 image_url 被替换为紧凑占位，字符串中的 data URI 也被清理', () => {
        const history = [{
            role: 'user',
            content: [
                { type: 'text', text: '看图' },
                IMAGE_BLOCK,
            ],
        }];
        const sanitized = sanitizeHistoryForPersistence(history);

        expect(containsInlineImageData(sanitized)).toBe(false);
        expect(JSON.stringify(sanitized)).not.toContain('data:image');
        expect(JSON.stringify(sanitized)).not.toContain('AAAAAAAA');
        expect(String(sanitized[0].content)).toContain('图片');
    });

    it('compactMessageContentForHistory 不改写无关普通文本', () => {
        expect(compactMessageContentForHistory('包含 data:image 这个词但不是长 base64')).toBe(
            '包含 data:image 这个词但不是长 base64',
        );
    });
});
