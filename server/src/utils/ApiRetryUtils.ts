/**
 * LLM API 调用重试工具
 *
 * 统一管理「服务限流 / 服务过载 / 网络层故障」三类可重试错误的识别、退避与重试：
 * - 服务限流：HTTP 429（并发/配额限制），按 AGENT_API_RATE_LIMIT_RETRY_LIMIT（默认 10）重试；
 *   对话侧在累计限流超过阈值后还会主动压缩上下文到低水位
 * - 服务过载：HTTP 408/409/425/500/502/503/504/524（含 DeepSeek 的
 *   「503 Service is too busy」），按 AGENT_API_SERVICE_BUSY_RETRY_LIMIT（默认 100）重试
 * - 网关超时：HTTP 524（Cloudflare「A timeout occurred」，源站 120s 内未回响应头）。
 *   它与 5xx 一样属于「请求未必被处理」的临时故障，且失败时通常一个 token 都没收到，
 *   重试是安全的；归入 service_busy 后还能复用「累计过载则压缩上下文」的既有解药。
 * - 网络层：未收到 HTTP 响应（DNS / 连接 / TLS / 流中断等），按 AGENT_API_RETRY_LIMIT（默认 3）重试
 *
 * 供 AgentTurnEngine（流式对话）/ CompletionService（补全）/ HistoryOptimizerService（历史修复）共用，
 * 避免各调用点重复实现分类与退避逻辑。
 */
/** 服务过载/临时故障类 HTTP 状态码（值得自动重试） */
// 554 是国内网关/代理常见的「上游超时/无响应」非标准状态（错误体通常为空），与 524 同类，可安全重试。
export const SERVICE_BUSY_HTTP_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 524, 554]);
/** 常见 Node.js/undici 网络层错误码（未收到 HTTP 响应） */
const NETWORK_ERROR_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND',
    'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRINFO', 'EPIPE',]);
/**
 * 给用户可见的错误文案补一句人话解释。
 * 只覆盖“看到裸状态码会困惑”的几类；其余返回 null，保持原文不臆测。
 */
export function describeHttpStatusHint(status: number): string | null { if (!Number.isFinite(status) || status <= 0)
        return null;
    switch (status) { case 524: return '上游网关在 120 秒内没有返回任何内容（524，网关等待超时）。系统已按服务过载自动重试；'
            + '若仍失败，通常是本轮输入过大或模型思考过久——可重新发送，或先缩小上下文 / 把任务拆小再试。';
        case 504: return '上游网关等待超时（504 Gateway Timeout）。可重新发送；若反复出现请缩小单轮输入。';
        case 502: return '上游网关收到无效响应（502 Bad Gateway）。可重新发送重试。';
        case 503: return '上游服务暂时过载（503）。系统会自动重试；若持续出现请稍后再试。';
        case 554: return '上游服务暂时不可用或响应超时（554）。系统会自动重试；若持续出现请稍后再试。';
        case 429: return '上游触发限流（429）。系统会自动重试并压缩上下文；若持续出现请稍后再试。';
        default: return null;
    }
}
export type RetryCategory = 'rate_limited' | 'service_busy' | 'network' | 'non_retryable';
export interface RetryVerdict {
    /** 是否可重试 */
    retryable: boolean;
    /** 错误类别 */
    category: RetryCategory;
    /** 人类可读原因（如 `HTTP 503` / `network:ENOTFOUND`） */
    reason: string;
    /** 归一化后的 HTTP 状态码；非 HTTP 错误为 -1 */
    status: number;
}
/**
 * 对错误对象做可重试性分类。
 * 兼容 OpenAI SDK（error.status / error.code）、undici（error.cause.code）、
 * 原生 fetch（error.response?.status）等常见错误形态；
 * 部分网关只把状态码写进错误文本（如「429 请求格式不正确」），也会从消息前缀补判。
 */
export function classifyRetryableError(error: any): RetryVerdict {
    const code: string = String(error?.code || error?.cause?.code || '');
    const message: string = String(error?.message || error?.cause?.message || '');
    // 主动取消（用户点停止 / 补全 cancel / 本地 deadline）绝不能重试：
    // 否则取消后仍会按退避再发 3 次请求（约 1s+2s+4s），超时也会被重复放大。
    const isAbort = error?.name === 'AbortError'
        || error?.cause?.name === 'AbortError'
        || code === 'ABORT_ERR'
        || /(?:request|operation) was aborted|aborted by/i.test(message);
    if (isAbort) { return { retryable: false, category: 'non_retryable', reason: 'aborted', status: -1 };
    }
    const statusRaw = error?.status ?? error?.response?.status;
    let status: number;
    if (typeof statusRaw === 'number') { status = statusRaw;
    } else if (statusRaw === undefined || statusRaw === null || statusRaw === '') { status = Number.NaN;
    } else { status = Number.parseInt(String(statusRaw), 10);
    }
    // 部分网关/代理只把状态码写进错误文本（如「429 请求格式不正确」）或 error.code，
    // 并不提供 error.status。补判后避免把真实的限流/过载误归类为可重试的网络错误。
    if (!(status > 0)) { const codeStatus = Number.parseInt(String(error?.code ?? ''), 10);
        if (codeStatus >= 400 && codeStatus <= 599) { status = codeStatus;
        }
    }
    if (!(status > 0)) { const messageStatus = message.trim().match(/^(?:HTTP\s*)?([45]\d{2})\b/i);
        if (messageStatus) { status = Number(messageStatus[1]);
        }
    }
    // 1) 明确收到 HTTP 响应（状态码可解析且 > 0）
    if (Number.isFinite(status) && status > 0) {
        // 429 单独归类：限流通常由并发/上下文体积触发，重试策略与 5xx 不同，
        // 对话侧会据此在累计限流后主动压缩上下文。
        if (status === 429) {
            return { retryable: true, category: 'rate_limited', reason: `HTTP ${status}`, status };
        }
        if (SERVICE_BUSY_HTTP_STATUS.has(status)) {
            return { retryable: true, category: 'service_busy', reason: `HTTP ${status}`, status };
        }
        return { retryable: false, category: 'non_retryable', reason: `HTTP ${status}`, status };
    }
    // 2) 无 HTTP 状态码 → 请求未到达服务端或连接中断（网络层）
    const isNetworkCode = NETWORK_ERROR_CODES.has(code) || /^UND_ERR_/i.test(code) ||
        /fetch failed|terminated|socket hang up|network|timeout/i.test(message);
    if (isNetworkCode) {
        return { retryable: true, category: 'network', reason: `network:${code || 'no-http-status'}`, status: -1 };
    }
    // 3) 无 HTTP 状态且无法归类 → 保守视为网络层错误，沿用旧逻辑（可重试）
    return { retryable: true, category: 'network', reason: 'no-http-status', status: -1 };
}
const MAX_RETRY_AFTER_MS = 120000;
function parseRetryAfterMs(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '')
        return undefined;
    if (typeof value === 'number' && Number.isFinite(value))
        return Math.max(0, Math.min(value * 1000, MAX_RETRY_AFTER_MS));
    const text = String(value).trim();
    if (/^\d+(?:\.\d+)?$/.test(text))
        return Math.max(0, Math.min(Number(text) * 1000, MAX_RETRY_AFTER_MS));
    const timestamp = Date.parse(text);
    if (Number.isFinite(timestamp))
        return Math.max(0, Math.min(timestamp - Date.now(), MAX_RETRY_AFTER_MS));
    return undefined;
}
/** 从 OpenAI SDK / fetch / undici 错误对象里读取 Retry-After（秒数或 HTTP 日期）。 */
export function getRetryAfterMs(error: any): number | undefined {
    if (!error || typeof error !== 'object')
        return undefined;
    const candidates = [error.headers, error.response?.headers, error.cause?.headers];
    for (const headers of candidates) {
        if (!headers)
            continue;
        let raw: unknown;
        if (typeof headers.get === 'function') {
            try { raw = headers.get('retry-after') ?? headers.get('Retry-After');
            } catch { raw = undefined;
            }
        } else { raw = headers['retry-after'] ?? headers['Retry-After'];
        }
        const parsed = parseRetryAfterMs(raw);
        if (parsed !== undefined)
            return parsed;
    }
    return parseRetryAfterMs(error.retryAfter ?? error.retry_after);
}
/**
 * 计算第 attempt 次（从 0 开始）重试前的等待毫秒数。
 * 服务端明确返回 Retry-After 时优先遵守（TPM 限流往往按 60s 窗口重置，固定 30s 上限会提前重试）；
 * 否则指数退避 + ±20% 抖动，避免同请求同时重试形成惊群。
 * 服务过载/限流类错误退避更激进（base 2s），网络层 base 1s。
 */
export function computeRetryDelayMs(attempt: number, category: RetryCategory, maxDelayMs: number = 30000, error?: any): number {
    const retryAfterMs = getRetryAfterMs(error);
    if (retryAfterMs !== undefined)
        return Math.round(retryAfterMs);
    const base = category === 'network' ? 1000 : 2000;
    const exponential = Math.min(base * Math.pow(2, Math.max(0, attempt)), maxDelayMs);
    const jitter = 1 + (Math.random() * 0.4 - 0.2); // 0.8 ~ 1.2
    return Math.round(exponential * jitter);
}
export interface WithApiRetryOptions {
    /** 网络层错误重试次数（默认取 3） */
    retries?: number;
    /** 服务过载（408/409/425/5xx）错误重试次数（默认取 100） */
    serviceBusyRetries?: number;
    /** 服务限流（HTTP 429）错误重试次数（默认取 10） */
    rateLimitedRetries?: number;
    /** 每次重试前的回调（用于日志 / 推送前端状态） */
    onRetry?: (info: { attempt: number;
        maxAttempts: number;
        verdict: RetryVerdict;
        delayMs: number;
    }) => void;
}
/**
 * 通用重试包装器：对可重试错误按分类执行指数退避重试。
 * 每次重试都会重新调用 fn()（务必让 fn 重新发起完整请求，而非复用失败请求）。
 * 不可重试错误或超过对应分类上限时，原样抛出。
 */
export async function withApiRetry<T>(fn: () => Promise<T>, options: WithApiRetryOptions = {}): Promise<T> {
    const retries = options.retries ?? 3;
    const serviceBusyRetries = options.serviceBusyRetries ?? 10;
    const rateLimitedRetries = options.rateLimitedRetries ?? 10;
    // 各分类独立计数，避免同类错误的重试次数被其他分类挤占/误用
    const attempts: Record<'rate_limited' | 'service_busy' | 'network', number> = { rate_limited: 0, service_busy: 0,
        network: 0, };
    for (;;) { try { return await fn();
        } catch (error: any) { const verdict = classifyRetryableError(error);
            const category = verdict.category === 'non_retryable' ? null : verdict.category;
            const maxAttempts = category === 'rate_limited'
                ? rateLimitedRetries
                : category === 'service_busy' ? serviceBusyRetries
                    : category === 'network' ? retries
                        : 0;
            const attempt = category ? attempts[category] : 0;
            if (!verdict.retryable || !category || attempt >= maxAttempts) { throw error;
            }
            attempts[category] = attempt + 1;
            const delayMs = computeRetryDelayMs(attempt, category, undefined, error);
            if (options.onRetry) { options.onRetry({ attempt: attempt + 1, maxAttempts, verdict, delayMs });
            }
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
}
