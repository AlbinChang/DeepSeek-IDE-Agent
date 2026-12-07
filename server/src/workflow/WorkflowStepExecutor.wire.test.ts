import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentService } from '@/services/AgentService.js';
import { DefaultWorkflowStepExecutor, type WorkflowStepExecutionContext } from '@/workflow/WorkflowStepExecutor.js';

interface CapturedRequest {
    path: string;
    body: any;
}

async function readJsonBody(request: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function writeSse(response: ServerResponse, content: string, finishReason = 'stop') {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const base = {
        id: 'chatcmpl-workflow-wire',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'wire-model',
    };
    response.write(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
        ...base,
        choices: [],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    })}\n\n`);
    response.end('data: [DONE]\n\n');
}

const agentOutput = {
    schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
    },
};

const evaluatorReport = [
    '# 评估Agent的评估报告',
    '',
    '目标：验证 workflow evaluator 的真实请求链路。',
    '证据：本地服务返回了可控的完整报告，无需继续修复。',
    '问题个数：0',
    'P0+P1问题个数：0',
    '执行结论：已经达成目标',
].join('\n');

function createContext(root: string, overrides: Partial<WorkflowStepExecutionContext> = {}): WorkflowStepExecutionContext {
    return {
        runId: 'wire-run-a',
        traceId: 'wire-trace-a',
        userId: 'business-user-must-not-be-used-as-kv-key',
        root,
        workflowName: 'wire-workflow',
        stepPath: '/do/0/first',
        stepName: 'first',
        abortSignal: new AbortController().signal,
        inputs: {},
        context: {},
        log: async () => {},
        ...overrides,
    };
}

describe('DefaultWorkflowStepExecutor real OpenAI-compatible wire E2E', () => {
    let root: string;
    let server: ReturnType<typeof createServer>;
    let baseURL: string;
    let captured: CapturedRequest[];
    let responder: ((body: any, response: ServerResponse) => void) | undefined;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'workflow-wire-'));
        captured = [];
        responder = undefined;
        server = createServer(async (request, response) => {
            try {
                const body = await readJsonBody(request);
                captured.push({ path: request.url || '', body });
                if (responder) {
                    responder(body, response);
                    return;
                }
                const serializedMessages = JSON.stringify(body.messages);
                const content = serializedMessages.includes('wire-evaluator-target')
                    ? evaluatorReport
                    : serializedMessages.includes('wire-alpha-repeat')
                        ? JSON.stringify({ text: 'alpha repeat reply' })
                        : serializedMessages.includes('wire-alpha')
                            ? JSON.stringify({ text: 'alpha reply' })
                            : JSON.stringify({ text: 'beta reply' });
                writeSse(response, content);
            } catch (error) {
                response.writeHead(500, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: { message: String(error) } }));
            }
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        baseURL = `http://127.0.0.1:${port}/v1`;
    });

    afterEach(async () => {
        await new Promise<void>((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
        });
        await rm(root, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
        });
    });

    it('isolates two agent nodes and evaluator on the real engine/SDK while preserving cross-run identity and messages', async () => {
        // 仅替代工作区提示词/工具装配；AgentTurnEngine、buildThinkingOptions 和 OpenAI SDK 均走真实实现。
        const agentService = {
            buildSystemPrompt: async () => 'wire-system-prompt',
            getSharedToolsMetadata: () => [],
            updateSessionHistory: async () => {},
            clearSystemPromptCache: () => {},
        } as unknown as AgentService;
        const executor = new DefaultWorkflowStepExecutor({
            agentService,
            resolveProvider: () => ({
                provider: 'deepseek',
                modelId: 'wire-model',
                providerConfig: {
                    id: 'deepseek',
                    name: 'DeepSeek',
                    type: 'openai-compatible',
                    modelId: 'wire-model',
                    apiKey: 'wire-test-key',
                    baseURL,
                    enableThinking: true,
                    defaultReasoningEffort: 'default',
                },
            }),
        });

        const first = createContext(root);
        const second = createContext(root, { stepPath: '/do/1/second', stepName: 'second' });
        const repeated = createContext(root, { runId: 'wire-run-b', traceId: 'wire-trace-b' });
        const evaluator = createContext(root, { stepPath: '/do/2/evaluate', stepName: 'evaluate' });

        const firstResult = await executor.execute('agent', { with: { prompt: 'wire-alpha' }, output: agentOutput }, first);
        const secondResult = await executor.execute('agent', { with: { prompt: 'wire-beta' }, output: agentOutput }, second);
        const repeatedResult = await executor.execute('agent', { with: { prompt: 'wire-alpha-repeat' }, output: agentOutput }, repeated);
        const evaluatorResult = await executor.execute('evaluator', {
            with: { target: 'wire-evaluator-target', requirePass: true },
        }, evaluator);

        expect(firstResult.output).toEqual({ text: 'alpha reply' });
        expect(secondResult.output).toEqual({ text: 'beta reply' });
        expect(repeatedResult.output).toEqual({ text: 'alpha repeat reply' });
        expect(evaluatorResult.output).toMatchObject({ decision: 'goal_achieved' });
        expect(captured).toHaveLength(4);
        expect(captured.every((request) => request.path === '/v1/chat/completions')).toBe(true);
        for (const request of captured.slice(0, 3)) {
            expect(request.body.tools).toBeUndefined();
            expect(request.body.response_format).toEqual({ type: 'json_object' });
            expect(request.body.max_tokens).toBe(8192);
            expect(request.body.reasoning_effort).toBe('high');
            expect(request.body.extra_body?.thinking).toEqual({ type: 'enabled' });
            const systemPrompt = request.body.messages.find((message: any) => message.role === 'system')?.content || '';
            expect(systemPrompt).toContain('本步骤无工具');
            expect(systemPrompt).toContain('不足时输出未知/待确认');
            expect(systemPrompt).not.toMatch(/calculate|read_file|search_in_files|TODO|claim guard|完成声明凭证|凭证核验/i);
        }

        const userIds = captured.map((request) => request.body.extra_body?.user_id);
        expect(userIds.every((value) => typeof value === 'string' && value.length > 0 && value.length <= 512)).toBe(true);
        expect(userIds[0]).not.toBe(userIds[1]);
        expect(userIds[0]).toBe(userIds[2]);
        expect(userIds[3]).not.toBe(userIds[0]);
        expect(userIds[3]).not.toBe(userIds[1]);
        expect(userIds.every((value) => !String(value).includes(first.userId))).toBe(true);

        const lastUserMessage = (index: number) => captured[index].body.messages
            .filter((message: any) => message.role === 'user').at(-1)?.content;
        expect(lastUserMessage(0)).toContain('wire-alpha');
        expect(lastUserMessage(1)).toContain('wire-beta');
        expect(lastUserMessage(2)).toContain('wire-alpha-repeat');
        expect(lastUserMessage(3)).toContain('wire-evaluator-target');
        expect(JSON.stringify(captured[0].body.messages)).not.toContain('wire-beta');
        expect(JSON.stringify(captured[1].body.messages)).not.toContain('wire-alpha');
        expect(JSON.stringify(captured[2].body.messages)).not.toContain('wire-beta');
        expect(first.userId).toBe('business-user-must-not-be-used-as-kv-key');
        expect(second.userId).toBe(first.userId);
        expect(repeated.userId).toBe(first.userId);
        expect(evaluator.userId).toBe(first.userId);
    }, 30_000);

    it('captures three JSON/schema corrections with assistant raw output and error-only user prompts', async () => {
        const outputs = [
            '```json\n{"text":"fenced"}\n```',
            '{"wrong":"schema"}',
            '{"text":"truncated"',
            '{"text":"valid"}',
        ];
        responder = (_body, response) => {
            const index = captured.length - 1;
            writeSse(response, outputs[index], index === 2 ? 'length' : 'stop');
        };
        const agentService = {
            buildSystemPrompt: async () => 'wire-system-prompt',
            getSharedToolsMetadata: () => { throw new Error('agent must not assemble tools'); },
        } as unknown as AgentService;
        const executor = new DefaultWorkflowStepExecutor({
            agentService,
            resolveProvider: () => ({
                provider: 'deepseek', modelId: 'wire-model',
                providerConfig: {
                    id: 'deepseek', name: 'DeepSeek', type: 'openai-compatible', modelId: 'wire-model',
                    apiKey: 'wire-test-key', baseURL, enableThinking: false,
                },
            }),
        });
        const result = await executor.execute('agent', {
            with: { prompt: 'wire-correction', tools: [], maxTokens: 1234 }, output: agentOutput,
        }, createContext(root));

        expect(result.output).toEqual({ text: 'valid' });
        expect(captured).toHaveLength(4);
        expect(captured[0].body.max_tokens).toBe(1234);
        expect(captured[0].body.extra_body?.thinking).toEqual({ type: 'enabled' });
        const serialized = captured.flatMap((request) => request.body.messages)
            .map((message: any) => String(message.content ?? '')).join('\n');
        expect(serialized).toContain(outputs[0]);
        expect(serialized).toContain(outputs[1]);
        expect(serialized).toContain(outputs[2]);
        expect(serialized).toContain('严格 JSON.parse 失败');
        expect(serialized).toContain('Schema 校验失败');
        expect(serialized).toContain('length 截断');
        for (let index = 1; index < captured.length; index++) {
            const messages = captured[index].body.messages;
            const correction = messages.at(-1);
            expect(correction.role).toBe('user');
            expect(correction.content).toContain('具体 JSON/Schema 错误');
            expect(correction.content).not.toContain('上一次原始输出');
            expect(correction.content).not.toContain(outputs[index - 1]);
            expect(messages.at(-2)).toEqual({ role: 'assistant', content: outputs[index - 1] });
        }
    }, 30_000);

    it('resets communication retries for each semantic response without consuming output corrections', async () => {
        let semanticResponse = 0;
        responder = (_body, response) => {
            if (captured.length === 1) {
                response.writeHead(503, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: { message: 'temporary busy' } }));
                return;
            }
            semanticResponse++;
            writeSse(response, semanticResponse === 1 ? '{"wrong":1}' : '{"text":"after retry"}');
        };
        const agentService = { buildSystemPrompt: async () => 'wire-system-prompt' } as unknown as AgentService;
        const executor = new DefaultWorkflowStepExecutor({
            agentService,
            resolveProvider: () => ({
                provider: 'deepseek', modelId: 'wire-model',
                providerConfig: {
                    id: 'deepseek', name: 'DeepSeek', type: 'openai-compatible', modelId: 'wire-model',
                    apiKey: 'wire-test-key', baseURL, enableThinking: true,
                },
            }),
        });
        const result = await executor.execute('agent', {
            with: { prompt: 'wire-retry-isolation' }, output: agentOutput,
        }, createContext(root));
        expect(result.output).toEqual({ text: 'after retry' });
        expect(captured).toHaveLength(3);
        expect(captured[2].body.messages.at(-1).content).toContain('Schema 校验失败');
    }, 30_000);
});
