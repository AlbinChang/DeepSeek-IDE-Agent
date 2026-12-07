import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTurnEngine, type AgentTurnEngineOptions } from '@/services/AgentTurnEngine.js';
import { LLMResponseLog } from '@/services/LLMResponseLog.js';
import { TodoService } from '@/services/TodoService.js';

const repeatedReasoning = '先核对请求。\n' + '执行凭证核实搜索。'.repeat(8);

function stream(chunks: any[]) {
    return (async function* () {
        for (const chunk of chunks) yield chunk;
    })();
}

function delta(value: any, finish_reason: string | null = null, usage?: any) {
    return { choices: [{ delta: value, finish_reason }], ...(usage ? { usage } : {}) };
}

describe('AgentTurnEngine natural-language output quality', () => {
    let root: string;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-quality-'));
        vi.spyOn(TodoService, 'getTodos').mockResolvedValue([]);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await LLMResponseLog.getInstance().flush();
        await fs.rm(root, { recursive: true, force: true });
    });

    function options(create: ReturnType<typeof vi.fn>, emitted: any[], executeTool = vi.fn()): AgentTurnEngineOptions {
        return {
            client: { chat: { completions: { create } } },
            finalModelId: 'test-model',
            activeHistory: [{ role: 'user', content: '核实并继续' }],
            toolsMetadata: [{ type: 'function', function: { name: 'read_file', parameters: {} } }],
            thinkingOptions: {},
            agentService: {
                toolManager: { executeTool },
                updateSessionHistory: vi.fn(),
            } as any,
            root,
            userId: 'quality-user',
            currentTraceId: 'quality-trace',
            optimizedMessages: [],
            lastUserMsgRecord: { role: 'user', content: '核实并继续' },
            prepareMessages: async (messages) => messages,
            emit: (chunk) => emitted.push(chunk),
            startTimeStamp: Date.now(),
            skipJournal: true,
            skipTelemetry: true,
        };
    }

    it('retries screenshot-style reasoning once with zero tool execution, clean history, and UI reset', async () => {
        const emitted: any[] = [];
        const executeTool = vi.fn();
        const create = vi.fn()
            .mockResolvedValueOnce(stream([
                delta({ reasoning_content: repeatedReasoning }),
                delta({ tool_calls: [{ index: 0, id: 'bad-call', function: { name: 'read_file', arguments: '{}' } }] }, 'tool_calls', {
                    prompt_tokens: 1, completion_tokens: 2, total_tokens: 3,
                }),
            ]))
            .mockResolvedValueOnce(stream([
                delta({ content: '已重新生成干净答复。' }, 'stop', {
                    prompt_tokens: 2, completion_tokens: 2, total_tokens: 4,
                }),
            ]));
        const opts = options(create, emitted, executeTool);
        const telemetrySink = vi.fn();
        opts.telemetrySink = telemetrySink;
        const result = await AgentTurnEngine.runTurns(opts);

        expect(create).toHaveBeenCalledTimes(2);
        expect(executeTool).not.toHaveBeenCalled();
        expect(result.finalAssistantContent).toBe('已重新生成干净答复。');
        expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
        expect(telemetrySink).toHaveBeenCalledTimes(2);
        expect(emitted.filter((event) => event.type === 'attempt_reset')).toHaveLength(1);
        expect(emitted.filter((event) => event.type === 'usage').map((event) => event.usage.totalTokens)).toEqual([3, 4]);
        const secondMessages = create.mock.calls[1][0].messages;
        expect(JSON.stringify(secondMessages)).not.toContain('执行凭证核实搜索');
        expect(opts.agentService.updateSessionHistory).toHaveBeenCalledOnce();
        expect(JSON.stringify(vi.mocked(opts.agentService.updateSessionHistory!).mock.calls)).not.toContain('执行凭证核实搜索');
    });

    it('stops after one direct and one neutral-correction retry without replaying bad output', async () => {
        const emitted: any[] = [];
        const create = vi.fn(async () => stream([delta({ reasoning_content: repeatedReasoning }, 'stop')]));
        const opts = options(create, emitted);
        await expect(AgentTurnEngine.runTurns(opts)).rejects.toMatchObject({
            name: 'ModelOutputQualityError',
            code: 'MODEL_OUTPUT_QUALITY_DEGENERATE',
        });
        expect(create).toHaveBeenCalledTimes(3);
        expect(opts.agentService.toolManager.executeTool).not.toHaveBeenCalled();
        expect(opts.agentService.updateSessionHistory).not.toHaveBeenCalled();
        expect(emitted.filter((event) => event.type === 'attempt_reset')).toHaveLength(3);
        const correction = create.mock.calls[2][0].messages.at(-1).content;
        expect(correction).toContain('输出质量不合格');
        expect(JSON.stringify(create.mock.calls.slice(1))).not.toContain('执行凭证核实搜索');
    });

    it('does not execute length-truncated tool calls, but keeps ordinary length-finished prose', async () => {
        const emitted: any[] = [];
        const executeTool = vi.fn();
        const create = vi.fn()
            .mockResolvedValueOnce(stream([delta({
                tool_calls: [{ index: 0, id: 'partial', function: { name: 'read_file', arguments: '{"path":' } }],
            }, 'length')]))
            .mockResolvedValueOnce(stream([delta({ content: '重试后的安全答复' }, 'stop')]));
        const result = await AgentTurnEngine.runTurns(options(create, emitted, executeTool));
        expect(executeTool).not.toHaveBeenCalled();
        expect(result.finalAssistantContent).toBe('重试后的安全答复');

        const proseEvents: any[] = [];
        const prose = vi.fn(async () => stream([delta({ content: '正文虽然截断但保留' }, 'length')]));
        const proseResult = await AgentTurnEngine.runTurns(options(prose, proseEvents));
        expect(prose).toHaveBeenCalledOnce();
        expect(proseResult.finalAssistantContent).toBe('正文虽然截断但保留');
    });

    it('aborts while waiting for a quality retry', async () => {
        const emitted: any[] = [];
        const create = vi.fn(async () => stream([delta({ reasoning_content: repeatedReasoning }, 'stop')]));
        const controller = new AbortController();
        const opts = { ...options(create, emitted), abortSignal: controller.signal };
        const pending = AgentTurnEngine.runTurns(opts);
        setTimeout(() => controller.abort(), 10);
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(create).toHaveBeenCalledOnce();
    });

    it('does not expose reasoning as final text or turn TODO state into business completion', async () => {
        vi.mocked(TodoService.getTodos).mockResolvedValue([{ status: 'completed', title: '规划任务' }] as any);
        const emitted: any[] = [];
        const create = vi.fn(async () => stream([delta({ reasoning_content: '仅是内部推理，不是答复' }, 'stop')]));
        const result = await AgentTurnEngine.runTurns(options(create, emitted));
        expect(result.finalAssistantContent).toBe('未获得有效答复。');
        expect(result.finalAssistantReasoning).toBe('仅是内部推理，不是答复');
        expect(emitted.some((event) => event.type === 'text')).toBe(false);
        expect(result.finalAssistantContent).not.toContain('所有任务已执行完毕');
    });

    it('resets a partial network-failed attempt instead of appending retry prose', async () => {
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void) => {
            handler();
            return 0 as any;
        }) as any);
        const emitted: any[] = [];
        const create = vi.fn()
            .mockImplementationOnce(async () => (async function* () {
                yield delta({ content: '半截回答' });
                throw Object.assign(new Error('network'), { code: 'ECONNRESET' });
            })())
            .mockResolvedValueOnce(stream([delta({ content: '完整回答' }, 'stop')]));
        const result = await AgentTurnEngine.runTurns(options(create, emitted));
        expect(result.finalAssistantContent).toBe('完整回答');
        expect(emitted.some((event) => event.type === 'attempt_reset')).toBe(true);
        expect(emitted.filter((event) => event.type === 'text').map((event) => event.content).join(''))
            .toBe('半截回答完整回答');
    });
});
