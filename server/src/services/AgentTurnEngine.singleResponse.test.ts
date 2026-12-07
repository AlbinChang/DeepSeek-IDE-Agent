import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentTurnEngine, type AgentTurnEngineOptions } from '@/services/AgentTurnEngine.js';

const baseOptions = (
    create: ReturnType<typeof vi.fn>,
    retryDelayMs: (attempt: number, category: 'rate_limited' | 'service_busy' | 'network') => number = () => 0,
): AgentTurnEngineOptions => ({
    client: { chat: { completions: { create } } },
    finalModelId: 'single-model',
    activeHistory: [{ role: 'user', content: 'return json' }],
    toolsMetadata: [{ type: 'function', function: { name: 'must_not_send' } }],
    thinkingOptions: { reasoning_effort: 'high' },
    agentService: {} as any,
    root: 'C:/tmp',
    userId: 'single-user',
    currentTraceId: 'single-trace',
    optimizedMessages: [],
    lastUserMsgRecord: { role: 'user', content: 'return json' },
    prepareMessages: async (messages) => messages,
    emit: vi.fn(),
    startTimeStamp: Date.now(),
    skipTelemetry: true,
    singleResponse: {
        responseFormat: { type: 'json_object' },
        maxTokens: 8192,
        retryDelayMs,
    },
});

describe('AgentTurnEngine singleResponse', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('sends no tools, returns exact content and never falls back to reasoning', async () => {
        const create = vi.fn(async () => (async function* () {
            yield { choices: [{ delta: { reasoning_content: 'private reasoning' } }] };
            yield { choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] };
        })());
        const result = await AgentTurnEngine.runTurns(baseOptions(create));
        expect(result.finalAssistantContent).toBe('{"ok":true}');
        expect(create.mock.calls[0][0].tools).toBeUndefined();
        expect(create.mock.calls[0][0].response_format).toEqual({ type: 'json_object' });
        expect(create.mock.calls[0][0].max_tokens).toBe(8192);

        const reasoningOnly = vi.fn(async () => (async function* () {
            yield { choices: [{ delta: { reasoning_content: 'not content' }, finish_reason: 'stop' }] };
        })());
        const empty = await AgentTurnEngine.runTurns(baseOptions(reasoningOnly));
        expect(empty.finalAssistantContent).toBe('');
    });

    it('shares one ten-retry budget across network, 429 and 503', async () => {
        const errors = [
            Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }),
            Object.assign(new Error('429'), { status: 429 }),
            Object.assign(new Error('503'), { status: 503 }),
        ];
        const create = vi.fn(async () => {
            if (create.mock.calls.length <= 3) throw errors[create.mock.calls.length - 1];
            return (async function* () {
                yield { choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] };
            })();
        });
        const retryDelayMs = vi.fn(() => 0);
        await AgentTurnEngine.runTurns(baseOptions(create, retryDelayMs));
        expect(create).toHaveBeenCalledTimes(4);
        expect(retryDelayMs.mock.calls.map((call) => call[0])).toEqual([0, 1, 2]);

        const alwaysBusy = vi.fn(async () => { throw Object.assign(new Error('503'), { status: 503 }); });
        await expect(AgentTurnEngine.runTurns(baseOptions(alwaysBusy))).rejects.toThrow('503');
        expect(alwaysBusy).toHaveBeenCalledTimes(11);
    });

    it('uses one independent quality retry without consuming the communication budget', async () => {
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void) => {
            handler();
            return 0 as any;
        }) as any);
        const repeated = '执行凭证核实搜索。'.repeat(8);
        const create = vi.fn()
            .mockResolvedValueOnce((async function* () {
                yield { choices: [{ delta: { reasoning_content: repeated }, finish_reason: 'stop' }] };
            })())
            .mockRejectedValueOnce(Object.assign(new Error('network'), { code: 'ECONNRESET' }))
            .mockResolvedValueOnce((async function* () {
                yield { choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] };
            })());
        const retryDelayMs = vi.fn(() => 0);
        const result = await AgentTurnEngine.runTurns(baseOptions(create, retryDelayMs));
        expect(result.finalAssistantContent).toBe('{"ok":true}');
        expect(create).toHaveBeenCalledTimes(3);
        expect(retryDelayMs).toHaveBeenCalledTimes(1);
        expect(create.mock.calls[1][0].messages).toEqual(create.mock.calls[0][0].messages);
    });

    it('fails clearly after repeated singleResponse degeneration', async () => {
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void) => {
            handler();
            return 0 as any;
        }) as any);
        const create = vi.fn(async () => (async function* () {
            yield { choices: [{ delta: { content: '执行凭证核实搜索。'.repeat(8) }, finish_reason: 'stop' }] };
        })());
        await expect(AgentTurnEngine.runTurns(baseOptions(create))).rejects.toMatchObject({
            code: 'MODEL_OUTPUT_QUALITY_DEGENERATE',
        });
        expect(create).toHaveBeenCalledTimes(2);
    });

    it('does not retry non-retryable or budget errors and responds to abort during backoff', async () => {
        const badRequest = vi.fn(async () => { throw Object.assign(new Error('bad request'), { status: 400 }); });
        await expect(AgentTurnEngine.runTurns(baseOptions(badRequest))).rejects.toThrow('bad request');
        expect(badRequest).toHaveBeenCalledTimes(1);

        const budget = new Error('budget exhausted');
        const options = baseOptions(vi.fn());
        options.beforeApiRequest = async () => { throw budget; };
        await expect(AgentTurnEngine.runTurns(options)).rejects.toBe(budget);
        expect(options.client.chat.completions.create).not.toHaveBeenCalled();

        const controller = new AbortController();
        const busy = vi.fn(async () => { throw Object.assign(new Error('429'), { status: 429 }); });
        const pending = AgentTurnEngine.runTurns({
            ...baseOptions(busy, () => 60_000),
            abortSignal: controller.signal,
        });
        setTimeout(() => controller.abort(), 10);
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(busy).toHaveBeenCalledTimes(1);
    });
});
