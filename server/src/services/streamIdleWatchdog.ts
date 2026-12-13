/**
 * 流式 LLM 连接的空闲看门狗。
 *
 * openai 客户端自带 600s 总超时（`AIProviderFactory`），但“连接还在、服务端不再吐 token”
 * 这种挂死在总超时前没有任何信号：用户看到的是无限转圈，只能手动取消。
 * 这里在每次收到任意 chunk 时重置计时，超过阈值就 abort 掉本次流，交给上层重试/报错。
 */
export const STREAM_IDLE_TIMEOUT_MS = 180_000;

export interface StreamIdleWatchdog {
    /** 传给 `chat.completions.create` 的 signal；空闲超时后 abort。 */
    signal: AbortSignal;
    /** 每收到一个 chunk 调用一次，重置计时。 */
    arm: () => void;
    /** 停止计时并释放；必须在 finally 里调用（含正常结束与提前 return）。 */
    dispose: () => void;
}

/**
 * 创建可复用的空闲看门狗（对话流与补全流共用）。
 *
 * 与 `AgentTurnEngine` 里的内联实现等价，但把计时器收进闭包，避免调用方忘记清理；
 * 计时器 `unref` 保证不阻止进程退出。
 */
export function createStreamIdleWatchdog(
    timeoutMs: number = STREAM_IDLE_TIMEOUT_MS,
    message: string = `LLM 流式响应空闲超过 ${STREAM_IDLE_TIMEOUT_MS}ms`,
): StreamIdleWatchdog {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => controller.abort(new Error(message)), timeoutMs);
        timer.unref?.();
    };
    return {
        signal: controller.signal,
        arm,
        dispose: () => {
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
        },
    };
}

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