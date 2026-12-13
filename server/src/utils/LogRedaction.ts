/**
 * 诊断日志脱敏：只处理写入诊断文件/日志的副本，不改变实际请求内容。
 *
 * 覆盖常见形态：OpenAI/DeepSeek 风格 `sk-` key、JSON 中的密钥字段、Bearer token。
 */
const PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
    { pattern: /(sk-[A-Za-z0-9_-]{8,})/g, replacement: 'sk-***' },
    {
        pattern: /("(?:api[_-]?key|apikey|password|passwd|secret|token|authorization|access[_-]?key)"\s*:\s*")[^"]{4,}(")/gi,
        replacement: '$1***$2',
    },
    { pattern: /(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, replacement: '$1***' },
];

export function redactSensitiveText(text: string): string {
    let redacted = text;
    for (const { pattern, replacement } of PATTERNS) {
        redacted = redacted.replace(pattern, replacement);
    }
    return redacted;
}