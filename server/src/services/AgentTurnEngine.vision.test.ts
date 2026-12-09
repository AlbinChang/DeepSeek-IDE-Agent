import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTurnEngine } from '@/services/AgentTurnEngine.js';
import { TodoService } from '@/services/TodoService.js';
import { TelemetryService } from '@/services/TelemetryService.js';
import { IMAGE_ERROR_CODES, ImageToolError } from '@/image/imageProtocol.js';
import { VISION_IMAGE_BATCH_MARKER } from '@/services/AgentVisionService.js';

let root = '';
beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-turn-vision-'));
    vi.spyOn(TodoService, 'getTodos').mockResolvedValue([]);
    vi.spyOn(TelemetryService, 'recordRequest').mockImplementation(() => undefined);
});
afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function toolCallStream(id: string, args: Record<string, unknown>) {
    return async function* () {
        yield {
            choices: [{
                delta: {
                    tool_calls: [{
                        index: 0,
                        id,
                        type: 'function',
                        function: { name: 'view_image', arguments: JSON.stringify(args) },
                    }],
                },
            }],
        };
    };
}

function parallelToolCallStream(calls: { id: string; name: string; args: Record<string, unknown> }[]) {
    return async function* () {
        yield {
            choices: [{
                delta: {
                    tool_calls: calls.map((call, index) => ({
                        index,
                        id: call.id,
                        type: 'function',
                        function: { name: call.name, arguments: JSON.stringify(call.args) },
                    })),
                },
            }],
        };
    };
}

function finalStream(content: string) {
    return async function* () {
        yield { choices: [{ delta: { content } }] };
    };
}

function batchResult(batchId: string) {
    return {
        [VISION_IMAGE_BATCH_MARKER]: true,
        batchId,
        items: [{
            displayName: 'photo.png',
            width: 10,
            height: 10,
            resizedWidth: 1024,
            resizedHeight: 1024,
            sliceCount: 1,
            estimatedTokens: 1024,
        }],
        summary: `[图片批次 ${batchId}] 1 张、1 片`,
        blocks: [{ type: 'image_url', image_url: { url: 'data:image/webp;base64,AAAABBBB' } }],
    };
}

async function run(create: any, executeTool: any) {
    const emit = vi.fn();
    const updateSessionHistory = vi.fn();
    const result = await AgentTurnEngine.runTurns({
        client: { chat: { completions: { create } } },
        finalModelId: 'test-model',
        activeHistory: [
            { role: 'system', content: 'system' },
            { role: 'user', content: '看看图片' },
        ],
        toolsMetadata: ['view_image', 'read_file'].map((name) => ({
            type: 'function',
            function: { name, description: '', parameters: { type: 'object', properties: {} } },
        })),
        thinkingOptions: {},
        agentService: {
            toolManager: { executeTool },
            updateSessionHistory,
        } as any,
        root,
        userId: 'vision-user',
        currentTraceId: 'vision-trace',
        optimizedMessages: [],
        lastUserMsgRecord: { role: 'user', content: '看看图片' },
        prepareMessages: async (messages) => messages,
        emit,
        startTimeStamp: Date.now(),
        skipTelemetry: true,
        skipJournal: true,
    });
    return { result, emit, updateSessionHistory };
}

describe('AgentTurnEngine 视觉工具结果拦截', () => {
    it('tool 消息不含 base64，随后插入关联 batchId 的 user 图片消息', async () => {
        const executeTool = vi.fn().mockResolvedValue(batchResult('batch-1'));
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream('call-1', { paths: ['photo.png'] })())
            .mockImplementationOnce(async () => finalStream('已看到图片')());

        const { result, emit } = await run(create, executeTool);

        const toolMessage = result.activeHistory.find((message: any) => message.role === 'tool');
        expect(toolMessage.content).toContain('batch-1');
        expect(toolMessage.content).not.toContain('data:image');
        expect(toolMessage.content).not.toContain('AAAABBBB');

        const toolIndex = result.activeHistory.indexOf(toolMessage);
        const imageUser = result.activeHistory[toolIndex + 1];
        expect(imageUser.role).toBe('user');
        expect(imageUser.content[0].text).toContain('call-1');
        expect(imageUser.content[0].text).toContain('batch-1');
        expect(imageUser.content.some((block: any) => block.type === 'image_url')).toBe(true);

        const toolResultEvent = emit.mock.calls
            .map((call) => call[0])
            .find((event) => event.type === 'annotation' && event.method === 'tool/result');
        expect(JSON.stringify(toolResultEvent)).not.toContain('AAAABBBB');
        expect(JSON.stringify(toolResultEvent)).not.toContain('data:image');
    });

    it('同一 assistant 同时调用 view_image 与 read_file 时，下一轮请求先连续返回全部 tool 结果', async () => {
        const executeTool = vi.fn().mockImplementation(async (_userId, toolName) => (
            toolName === 'view_image' ? batchResult('batch-dual') : 'file-content'
        ));
        const create = vi.fn()
            .mockImplementationOnce(async () => parallelToolCallStream([
                { id: 'call-view', name: 'view_image', args: { paths: ['photo.png'] } },
                { id: 'call-read', name: 'read_file', args: { path: 'a.txt' } },
            ])())
            .mockImplementationOnce(async () => finalStream('已完成图片与文件阅读')());

        const { result } = await run(create, executeTool);

        const assistantIndex = result.activeHistory.findIndex(
            (message: any) => message.role === 'assistant' && message.tool_calls?.length === 2,
        );
        const protocolMessages = result.activeHistory.slice(assistantIndex, assistantIndex + 4);
        expect(protocolMessages.map((message: any) => message.role)).toEqual([
            'assistant', 'tool', 'tool', 'user',
        ]);
        expect(protocolMessages[1].tool_call_id).toBe('call-view');
        expect(protocolMessages[2].tool_call_id).toBe('call-read');
        expect(protocolMessages[3].content.some((block: any) => block.type === 'image_url')).toBe(true);

        const nextRequestMessages = create.mock.calls[1][0].messages;
        expect(nextRequestMessages.slice(-4).map((message: any) => message.role)).toEqual([
            'assistant', 'tool', 'tool', 'user',
        ]);
    });

    it('重复调用返回“已提供”时不重复插入 user 图片消息', async () => {
        const executeTool = vi.fn()
            .mockResolvedValueOnce(batchResult('batch-1'))
            .mockResolvedValueOnce({
                alreadyProvided: true,
                batchId: 'batch-1',
                summary: '已提供过图片批次 batch-1，未重复插入图片消息。',
            });
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream('call-1', { paths: ['photo.png'] })())
            .mockImplementationOnce(async () => toolCallStream('call-2', { paths: ['photo.png'] })())
            .mockImplementationOnce(async () => finalStream('完成')());

        const { result } = await run(create, executeTool);

        const imageUserMessages = result.activeHistory.filter(
            (message: any) => message.role === 'user' && Array.isArray(message.content)
                && message.content.some((block: any) => block.type === 'image_url'),
        );
        expect(imageUserMessages).toHaveLength(1);
    });

    it('view_image 的 48MB 熔断错误向上抛出并停止任务', async () => {
        const executeTool = vi.fn().mockRejectedValue(new ImageToolError(
            IMAGE_ERROR_CODES.sizeLimitExceeded,
            '图片转换后总大小超过 48MB 限制，已停止任务。',
        ));
        const create = vi.fn().mockImplementationOnce(async () => toolCallStream('call-1', { paths: ['huge.png'] })());

        await expect(run(create, executeTool)).rejects.toMatchObject({
            code: IMAGE_ERROR_CODES.sizeLimitExceeded,
        });
        expect(create).toHaveBeenCalledTimes(1);
    });
});
