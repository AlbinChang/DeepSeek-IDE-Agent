import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * getCompletion 是 completion:request 的真实入口（streamCompletion 目前没有调用方）。
 * 本测试锁定三件事：
 * - 请求必须带 abort signal（否则 completion:cancel 取消不掉 HTTP 请求）；
 * - 外部取消要尽快 reject，且不会触发重试风暴；
 * - 长时间无响应要被 deadline 兜住（不必等 SDK 600s 总超时）。
 */
const { create } = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock('@/services/SettingsService.js', () => ({
    SettingsService: {
        getSettings: vi.fn(async () => ({
            providers: [{ id: 'p' }],
            activeProvider: 'p',
            activeModel: 'm',
        })),
    },
}));

vi.mock('@/services/AIProviderFactory.js', () => ({
    AIProviderFactory: {
        resolveSelection: () => ({
            providerConfig: { defaultReasoningEffort: undefined },
            modelId: 'm',
        }),
        getClient: () => ({ chat: { completions: { create } } }),
        buildThinkingOptions: () => ({}),
    },
}));

const { CompletionService } = await import('./CompletionService.js');

function abortablePending() {
    return (_body: any, options: { signal?: AbortSignal } = {}) => new Promise((_resolve, reject) => {
        const fail = () => {
            const error = new Error('Request was aborted.');
            (error as any).name = 'AbortError';
            reject(error);
        };
        // SDK/fetch 对“创建时已 abort”的信号会立刻失败；mock 必须复刻这一行为，
        // 否则取消发生在 getSettings 阶段时测试会永久挂起。
        if (options.signal?.aborted) {
            fail();
            return;
        }
        options.signal?.addEventListener('abort', fail, { once: true });
    });
}

describe('CompletionService.getCompletion — 取消与超时', () => {
    beforeEach(() => {
        create.mockReset();
    });

    it('returns text and passes an abort signal to the SDK request', async () => {
        create.mockResolvedValueOnce({ choices: [{ message: { content: 'return 1;' } }] });

        const text = await CompletionService.getCompletion({
            userId: 'u-normal',
            workspaceRoot: '/ws',
            prefix: 'const a = ',
            suffix: ';',
        });

        expect(text).toBe('return 1;');
        const options = create.mock.calls[0][1];
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        expect(options.signal.aborted).toBe(false);
    });

    it('aborts the in-flight request on external cancel without retrying', async () => {
        create.mockImplementation(abortablePending());
        const controller = new AbortController();

        const pending = CompletionService.getCompletion({
            userId: 'u-cancel',
            workspaceRoot: '/ws',
            prefix: '',
            suffix: '',
            signal: controller.signal,
        });
        controller.abort();

        await expect(pending).rejects.toThrow(/aborted/i);
        expect(create).toHaveBeenCalledTimes(1);
    });

    it('rejects once the deadline passes when the request never responds', async () => {
        create.mockImplementation(abortablePending());

        await expect(CompletionService.getCompletion({
            userId: 'u-timeout',
            workspaceRoot: '/ws',
            prefix: '',
            suffix: '',
            timeoutMs: 25,
        })).rejects.toThrow(/aborted|超时/i);

        expect(create).toHaveBeenCalledTimes(1);
    });
});