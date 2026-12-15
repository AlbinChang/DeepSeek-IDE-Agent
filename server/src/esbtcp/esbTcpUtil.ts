/**
 * ESB TCP 通用工具：北京时间、敏感信息脱敏、摘要与数值格式化。
 *
 * 时间一律经 Asia/Shanghai 时区 API 生成（SRS 6.4），禁止手工加减 8 小时。
 */
export const ESB_TCP_TIMEZONE = 'Asia/Shanghai';
const BEIJING_FORMATTER = new Intl.DateTimeFormat('en-US', { timeZone: ESB_TCP_TIMEZONE, year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    fractionalSecondDigits: 3, });
/** `yyyy-MM-dd HH:mm:ss.SSS`（北京时间）。 */
export function formatBeijingTime(date: Date = new Date()): string {
    const parts = BEIJING_FORMATTER.formatToParts(date);
    const pick = (type: Intl.DateTimeFormatPartTypes, fallback: string) => parts.find((part) => part.type === type)?.value ?? fallback;
    return `${pick('year', '1970')}-${pick('month', '01')}-${pick('day', '01')}`
        + ` ${pick('hour', '00')}:${pick('minute', '00')}:${pick('second', '00')}`
        + `.${pick('fractionalSecond', '000')}`;
}
const SENSITIVE_KEY_NAMES = 'account|acct|acctNo|accountNo|idCard|idNo|certNo|certId|phone|mobile'
    + '|password|pwd|cardNo|bankCard|银行卡|身份证|证件号|账号|手机号|密码';
const JSON_FIELD_PATTERN = new RegExp(`("(?:${SENSITIVE_KEY_NAMES})"\\s*:\\s*")([^"]*)(")`, 'gi');
const KV_FIELD_PATTERN = new RegExp(`((?:${SENSITIVE_KEY_NAMES})\\s*[=:]\\s*)([^,\\s&;]+)`, 'gi');
function maskValue(value: string): string { if (!value)
        return '';
    if (value.length <= 2)
        return '*'.repeat(value.length);
    if (value.length <= 6) {
        return `${value.slice(0, 1)}${'*'.repeat(value.length - 2)}${value.slice(-1)}`;
    }
    return `${value.slice(0, 2)}${'*'.repeat(Math.min(8, value.length - 4))}${value.slice(-2)}`;
}
/** 账号/证件号/手机号/密码等键值脱敏（JSON 与 a=b 两种形态）。 */
export function maskSensitive(text: string): string { if (!text)
        return '';
    return text
        .replace(JSON_FIELD_PATTERN, (_match, prefix: string, value: string, suffix: string) => `${prefix}${maskValue(value)}${suffix}`)
        .replace(KV_FIELD_PATTERN, (_match, prefix: string, value: string) => `${prefix}${maskValue(value)}`);
}
/** 单行摘要：脱敏 + 折行压平 + 截断标记。 */
export function summarize(text: string, maxChars = 120): string {
    const flat = maskSensitive(String(text ?? '')).replace(/\r/g, ' ').replace(/\n/g, ' ');
    const limit = Math.max(16, maxChars);
    if (flat.length <= limit)
        return flat;
    return `${flat.slice(0, limit)}...truncated originalChars=${flat.length}`;
}
export function formatBytes(bytes: number): string { if (!Number.isFinite(bytes) || bytes < 0)
        return '?';
    if (bytes < 1024)
        return `${bytes}B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
export function formatDuration(ms: number): string { if (!Number.isFinite(ms) || ms < 0)
        return '?';
    const seconds = Math.round(ms / 1000);
    if (seconds < 60)
        return `${seconds}s`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60)
        return `${minutes}m`;
    return `${Math.round(minutes / 60)}h`;
}
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const num = typeof value === 'string' ? Number(value.trim()) : Number(value);
    if (!Number.isFinite(num))
        return fallback;
    return Math.min(max, Math.max(min, Math.trunc(num)));
}
