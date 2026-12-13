import { AIProviderFactory } from "@/services/AIProviderFactory.js";
import { SettingsService } from "@/services/SettingsService.js";
import { extractReasoningText } from "../utils/ReasoningUtils.js";
import { withApiRetry } from "@/utils/ApiRetryUtils.js";
import { config as globalConfig } from "@/config/index.js";
import { findControlToken, probeLeadingContent } from "@/services/ModelOutputGuard.js";
import { createStreamIdleWatchdog, mergeAbortSignals, STREAM_IDLE_TIMEOUT_MS } from "@/services/streamIdleWatchdog.js";

/** 补全流同样先缓冲前缀，避免把拆包的控制标记直接插入编辑器。 */
const COMPLETION_PREFIX_PROBE_CHARS = 32;

/** 补全流守卫的生命周期钩子：`onChunk` 重置空闲计时，`onDone` 无论正常结束/提前 return/抛错都会执行。 */
export interface CompletionStreamHooks {
    onChunk?: () => void;
    onDone?: () => void;
}

export class CompletionService {
    private static userRateLimits: Map<string, { count: number, resetTime: number }> = new Map();
    private static readonly MAX_COMPLETIONS_PER_MINUTE = 60;
    /** 限流桶上限：entry 按 userId 建，长时间运行的进程不能让它随用户数无限增长。 */
    private static readonly RATE_LIMIT_MAX_ENTRIES = 1024;

    /**
     * 桶数触顶时的回收：先清掉已过窗的桶（不影响任何仍在限流窗口内的用户），
     * 仍超限则按插入顺序淘汰最早的桶（该用户下次补全重新计数，等价于窗口提前重置）。
     */
    private static pruneRateLimits(now: number) {
        if (this.userRateLimits.size < this.RATE_LIMIT_MAX_ENTRIES) return;
        for (const [key, bucket] of this.userRateLimits) {
            if (now > bucket.resetTime) this.userRateLimits.delete(key);
        }
        if (this.userRateLimits.size < this.RATE_LIMIT_MAX_ENTRIES) return;
        const excess = this.userRateLimits.size - this.RATE_LIMIT_MAX_ENTRIES + 1;
        let removed = 0;
        for (const key of this.userRateLimits.keys()) {
            this.userRateLimits.delete(key);
            if (++removed >= excess) break;
        }
    }

    private static checkRateLimit(userId: string) {
        const now = Date.now();
        this.pruneRateLimits(now);
        const limit = this.userRateLimits.get(userId) || { count: 0, resetTime: now + 60000 };
        if (now > limit.resetTime) {
            limit.count = 0;
            limit.resetTime = now + 60000;
        }
        if (limit.count >= this.MAX_COMPLETIONS_PER_MINUTE) {
            throw new Error(`[Quota] Completion rate limited for ${userId}. Please slow down.`);
        }
        limit.count++;
        this.userRateLimits.set(userId, limit);
    }

    static async streamCompletion(params: {
        workspaceRoot: string,
        userId: string,
        prefix: string,
        suffix: string,
        filePath?: string
    }) {
        this.checkRateLimit(params.userId);
        const settings = await SettingsService.getSettings(params.workspaceRoot, params.userId);
        const selected = AIProviderFactory.resolveSelection(
            settings.providers,
            settings.activeProvider,
            settings.activeModel,
        );
        const client = AIProviderFactory.getClient(selected.providerConfig);
        const modelId = selected.modelId;
        const thinkingOptions = AIProviderFactory.buildThinkingOptions(
            selected.providerConfig,
            selected.providerConfig.defaultReasoningEffort,
            'completion',
            params.workspaceRoot,
        );
        
        // 统一使用简化补全提示，兼容不同 OpenAI-Compatible 模型
        const prompt = `Complete the following code:\n\n${params.prefix}[CURSOR]${params.suffix}`;
        let systemPrompt = `You are an AI code completion engine. Output ONLY the completion text after [CURSOR]. Do not include any explanations or the original code.`;

        // 补全流同样需要空闲看门狗：连接还在但服务端不再吐 token 时，
        // 不重置计时就只能等客户端 600s 总超时，编辑器补全看起来「卡死」。
        const watchdog = createStreamIdleWatchdog(
            STREAM_IDLE_TIMEOUT_MS,
            `LLM 补全流空闲超过 ${STREAM_IDLE_TIMEOUT_MS}ms`,
        );
        watchdog.arm();

        let stream: any;
        try {
            stream = await withApiRetry(
                () => client.chat.completions.create({
                    model: modelId,
                    messages: [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: prompt }
                    ],
                    max_tokens: 300,
                    stream: true,
                    signal: watchdog.signal,
                    ...thinkingOptions
                    // 避免注入不稳定采样参数，提升跨模型兼容性
                } as any) as any,
                {
                    retries: globalConfig.agent.apiRetryLimit,
                    serviceBusyRetries: globalConfig.agent.apiServiceBusyRetryLimit,
                    rateLimitedRetries: globalConfig.agent.apiRateLimitRetryLimit,
                    onRetry: ({ attempt, maxAttempts, verdict, delayMs }) => {
                        console.warn(`[CompletionService] 补全请求遇 ${verdict.reason}，第 ${attempt}/${maxAttempts} 次重试（${delayMs}ms 后）...`);
                    },
                },
            );
        } catch (error) {
            // 建流失败也必须停表，避免计时器泄漏到下一次补全
            watchdog.dispose();
            throw error;
        }

        return CompletionService.guardCompletionStream(stream, {
            onChunk: watchdog.arm,
            onDone: watchdog.dispose,
        });
    }

    /**
     * 补全结果守卫：模型把 BOS/EOS 等控制标记当正文输出时，整条补全直接丢弃，
     * 不把垃圾文本送进编辑器（与对话侧的 ModelOutputGuard 同一判定规则）。
     *
     * `hooks.onChunk` 每收到一个 chunk 触发（供空闲看门狗重置计时），`hooks.onDone`
     * 在生成器结束/提前 return/抛错时一定执行（停表），两者都不改变输出语义。
     */
    static async *guardCompletionStream(
        stream: any,
        hooks: CompletionStreamHooks = {},
    ): AsyncGenerator<any> {
        const onChunk = hooks.onChunk;
        const onDone = hooks.onDone ?? (() => undefined);
        try {
            if (!globalConfig.agent.modelOutputGuard) {
                for await (const chunk of stream) {
                    onChunk?.();
                    yield chunk;
                }
                return;
            }
            let pendingPrefix = "";
            let prefixConfirmed = false;
            for await (const chunk of stream) {
                onChunk?.();
                const delta = chunk?.choices?.[0]?.delta;
                const text = typeof delta?.content === "string" ? delta.content : "";
                if (!text) {
                    yield chunk;
                    continue;
                }
                if (prefixConfirmed) {
                    yield chunk;
                    continue;
                }
                pendingPrefix += text;
                const probe = probeLeadingContent(pendingPrefix);
                if (probe.state === "suspect") {
                    console.warn(`[CompletionService] 补全返回了 ${probe.hit.token} 控制标记，已丢弃本次补全`);
                    return;
                }
                if (probe.state === "clean" || pendingPrefix.length >= COMPLETION_PREFIX_PROBE_CHARS) {
                    prefixConfirmed = true;
                    yield {
                        ...chunk,
                        choices: [{ ...chunk.choices[0], delta: { ...delta, content: pendingPrefix } }],
                    };
                    pendingPrefix = "";
                }
            }
            if (!prefixConfirmed && pendingPrefix) {
                const probe = probeLeadingContent(pendingPrefix);
                if (probe.state === "suspect") {
                    console.warn(`[CompletionService] 补全返回了 ${probe.hit.token} 控制标记，已丢弃本次补全`);
                    return;
                }
                yield { choices: [{ index: 0, delta: { content: pendingPrefix } }] } as any;
            }
        } finally {
            onDone();
        }
    }

    /** 非流式补全的总超时：超过后 abort，避免请求挂到 SDK 的 600s 总超时。 */
    private static readonly COMPLETION_TIMEOUT_MS = 60_000;

    static async getCompletion(params: any) {
        this.checkRateLimit(params.userId);
        const settings = await SettingsService.getSettings(params.workspaceRoot, params.userId);
        const selected = AIProviderFactory.resolveSelection(
            settings.providers,
            settings.activeProvider,
            settings.activeModel,
        );
        const client = AIProviderFactory.getClient(selected.providerConfig);
        const modelId = selected.modelId;
        const thinkingOptions = AIProviderFactory.buildThinkingOptions(
            selected.providerConfig,
            selected.providerConfig.defaultReasoningEffort,
            'completion',
            params.workspaceRoot,
        );
        // 统一使用简化补全提示，兼容不同 OpenAI-Compatible 模型
        const prompt = `Complete the following code:\n\n${params.prefix}[CURSOR]${params.suffix}`;

        // 非流式补全没有 chunk 可重置：用一次性 deadline 兜住「请求挂死」，
        // 再把外部取消信号（completion:cancel）并入同一个 signal 传给 SDK，
        // 否则 cancel 只丢弃结果、HTTP 请求仍会跑到 600s 总超时。
        const timeoutMs = Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
            ? Math.min(Number(params.timeoutMs), this.COMPLETION_TIMEOUT_MS)
            : this.COMPLETION_TIMEOUT_MS;
        const deadline = createStreamIdleWatchdog(timeoutMs, `补全请求超时（${timeoutMs}ms）`);
        deadline.arm();
        const merged = mergeAbortSignals(params.signal, deadline.signal);
        try {
            const response = await withApiRetry(
                () => client.chat.completions.create({
                    model: modelId,
                    messages: [{ role: "user", content: prompt }],
                    max_tokens: 300,
                    ...thinkingOptions
                    // 避免注入不稳定采样参数，提升跨模型兼容性
                } as any, { signal: merged.signal }),
                {
                    retries: globalConfig.agent.apiRetryLimit,
                    serviceBusyRetries: globalConfig.agent.apiServiceBusyRetryLimit,
                    rateLimitedRetries: globalConfig.agent.apiRateLimitRetryLimit,
                    onRetry: ({ attempt, maxAttempts, verdict, delayMs }) => {
                        console.warn(`[CompletionService] 补全请求遇 ${verdict.reason}，第 ${attempt}/${maxAttempts} 次重试（${delayMs}ms 后）...`);
                    },
                }
            );
            const message = response.choices[0]?.message;
            const text = message?.content || extractReasoningText(message) || "";
            if (globalConfig.agent.modelOutputGuard) {
                const hit = findControlToken(text);
                if (hit) {
                    console.warn(`[CompletionService] 补全返回了 ${hit.token} 控制标记，已丢弃本次补全`);
                    return "";
                }
            }
            return text;
        } finally {
            deadline.dispose();
            merged.cleanup();
        }
    }
}
