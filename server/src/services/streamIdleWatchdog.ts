/**
 * 流式 LLM 连接的空闲看门狗。
 *
 * openai 客户端自带 600s 总超时（`AIProviderFactory`），但“连接还在、服务端不再吐 token”
 * 这种挂死在总超时前没有任何信号：用户看到的是无限转圈，只能手动取消。
 * 这里在每次收到任意 chunk 时重置计时，超过阈值就 abort 掉本次流，交给上层重试/报错。
 */
export const STREAM_IDLE_TIMEOUT_MS = 180_000;

export interface MergedAbortSignal {
    signal: AbortSignal;
    /** 释放监听器；调用方必须在 finally 里执行，避免长会话下监听器累积。 */
    cleanup: () => void;
}

/**
 * 合并外部取消信号与内部看门狗信号。
 * 不使用 `AbortSignal.any`：其可用性随 Node 版本变化，这里手写以保证行为一致。
 */
export function mergeAbortSignals(primary: AbortSignal | undefined, secondary: AbortSignal): MergedAbortSignal {
    if (!primary) return { signal: secondary, cleanup: () => undefined };

    const controller = new AbortController();
    const onPrimaryAbort = (): void => controller.abort(primary.reason);
    const onSecondaryAbort = (): void => controller.abort(secondary.reason);

    if (primary.aborted) controller.abort(primary.reason);
    else primary.addEventListener('abort', onPrimaryAbort, { once: true });

    if (secondary.aborted) controller.abort(secondary.reason);
    else secondary.addEventListener('abort', onSecondaryAbort, { once: true });

    return {
        signal: controller.signal,
        cleanup: () => {
            primary.removeEventListener('abort', onPrimaryAbort);
            secondary.removeEventListener('abort', onSecondaryAbort);
        },
    };
}