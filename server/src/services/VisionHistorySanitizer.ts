/**
 * 会话持久化前的视觉消息收敛。
 *
 * 任务进行中的 activeHistory 允许携带 image_url data URL，以保证本轮工具循环的视觉上下文；
 * 一旦写入会话历史，就必须退化为紧凑文本占位，绝不把 base64 落盘。
 */
const IMAGE_DATA_URL_PATTERN = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]{256,}/gi;
function textOfBlock(block: any): string | null { if (!block || typeof block !== 'object')
        return null;
    if (block.type === 'text' && typeof block.text === 'string')
        return block.text;
    if (block.type === 'input_text' && typeof block.text === 'string')
        return block.text;
    return null;
}
/** 把 block array 收敛为纯文本；图片块只保留片数占位。 */
export function compactMessageContentForHistory(content: unknown): unknown { if (typeof content === 'string') {
        return content.replace(IMAGE_DATA_URL_PATTERN, '[图片内容已从会话历史省略]');
    }
    if (!Array.isArray(content))
        return content;
    const texts: string[] = [];
    let imageCount = 0;
    for (const block of content) { const text = textOfBlock(block);
        if (text !== null) { texts.push(text.replace(IMAGE_DATA_URL_PATTERN, '[图片内容已从会话历史省略]'));
            continue;
        }
        if (block?.type === 'image_url')
            imageCount++;
    }
    if (imageCount > 0) {
        texts.push(`[图片 ${imageCount} 片已从会话历史省略，任务进行中的视觉内容不会落盘]`);
    }
    return texts.join('\n');
}
/** 返回可直接持久化的历史副本；不改写入参对象。 */
export function sanitizeHistoryForPersistence(history: any[]): any[] {
    if (!Array.isArray(history) || history.length === 0)
        return [];
    return history.map((message) => { if (!message || typeof message !== 'object')
            return message;
        const compacted = compactMessageContentForHistory(message.content);
        if (compacted === message.content)
            return message;
        return { ...message, content: compacted };
    });
}
/** 用于测试与 defensive 检查：内容中是否仍有长 image data URL。 */
export function containsInlineImageData(value: unknown): boolean { if (typeof value === 'string') {
        IMAGE_DATA_URL_PATTERN.lastIndex = 0;
        return IMAGE_DATA_URL_PATTERN.test(value);
    }
    if (Array.isArray(value))
        return value.some(containsInlineImageData);
    if (!value || typeof value !== 'object')
        return false;
    return Object.values(value as Record<string, unknown>).some(containsInlineImageData);
}
