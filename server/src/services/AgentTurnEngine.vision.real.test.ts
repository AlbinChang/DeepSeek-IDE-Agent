import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTurnEngine } from '@/services/AgentTurnEngine.js';
import { TodoService } from '@/services/TodoService.js';
import { TelemetryService } from '@/services/TelemetryService.js';
import {
    createVisionTurnState,
    prepareToolVisionImages,
} from '@/services/AgentVisionService.js';
import { ImageProcessClient } from '@/image/ImageProcessClient.js';

let root = '';
let client: ImageProcessClient;
const workerEntry = path.resolve(process.cwd(), '../electron/dist/workers/imageWorker.cjs');

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-vision-real-'));
    client = new ImageProcessClient({ sessionId: 'agent-vision-real', sessionDir: root }, { entryPath: workerEntry, idleTimeoutMs: 0 });
    vi.spyOn(ImageProcessClient, 'getInstance').mockReturnValue(client);
    vi.spyOn(TodoService, 'getTodos').mockResolvedValue([]);
    vi.spyOn(TelemetryService, 'recordRequest').mockImplementation(() => undefined);
});

afterEach(async () => {
    await client.shutdown();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function toolCallStream(id: string) {
    return async function* () {
        yield {
            choices: [{
                delta: {
                    tool_calls: [{
                        index: 0,
                        id,
                        type: 'function',
                        function: { name: 'view_image', arguments: JSON.stringify({ paths: ['tool-tall.png'] }) },
                    }],
                },
            }],
        };
    };
}

function finalStream() {
    return async function* () {
        yield { choices: [{ delta: { content: '已理解图片' } }] };
    };
}

describe('真实 view_image 转换与模型请求链路', () => {
    it('真实 worker 生成 3 片图片，第二次模型请求仅在 user 消息携带 base64 blocks', { timeout: 30_000 }, async () => {
        await sharp({
            create: { width: 400, height: 1200, channels: 3, background: { r: 180, g: 60, b: 30 } },
        }).png().toFile(path.join(root, 'tool-tall.png'));
        const state = createVisionTurnState(root);
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream('call-real-1')())
            .mockImplementationOnce(async () => finalStream()());
        const updateSessionHistory = vi.fn();
        const executeTool = vi.fn(async (_userId: string, _name: string, args: any) => prepareToolVisionImages({
            args,
            workspaceRoot: root,
            state,
        }));

        const result = await AgentTurnEngine.runTurns({
            client: { chat: { completions: { create } } },
            finalModelId: 'deepseek-flash',
            activeHistory: [
                { role: 'system', content: 'system' },
                { role: 'user', content: '分析这张图片' },
            ],
            toolsMetadata: [{
                type: 'function',
                function: { name: 'view_image', description: '', parameters: { type: 'object', properties: {} } },
            }],
            thinkingOptions: {},
            agentService: { toolManager: { executeTool }, updateSessionHistory } as any,
            root,
            userId: 'vision-user',
            currentTraceId: 'vision-real-trace',
            optimizedMessages: [],
            lastUserMsgRecord: { role: 'user', content: '分析这张图片' },
            prepareMessages: async (messages) => messages,
            emit: vi.fn(),
            startTimeStamp: Date.now(),
            skipTelemetry: true,
            skipJournal: true,
        });

        expect(create).toHaveBeenCalledTimes(2);
        expect(client.currentPid()).toBeDefined();
        expect(client.currentPid()).not.toBe(process.pid);
        const requestMessages = create.mock.calls[1][0].messages as any[];
        const toolMessage = requestMessages.find((message) => message.role === 'tool');
        expect(toolMessage.content).toContain(state.batchIdByImageKey.values().next().value);
        expect(toolMessage.content).not.toContain('data:image');
        const toolIndex = requestMessages.indexOf(toolMessage);
        const imageUser = requestMessages[toolIndex + 1];
        expect(imageUser.role).toBe('user');
        const imageBlocks = imageUser.content.filter((block: any) => block.type === 'image_url');
        expect(imageBlocks).toHaveLength(3);
        expect(imageUser.content[0].text).toContain('call-real-1');
        for (const block of imageBlocks) {
            expect(block.image_url.url.startsWith('data:image/webp;base64,')).toBe(true);
        }
        for (const message of requestMessages) {
            if (message.role !== 'user') {
                expect(JSON.stringify(message)).not.toContain('data:image');
            }
        }
        const persisted = updateSessionHistory.mock.calls.at(-1)?.[1] || [];
        expect(JSON.stringify(persisted)).not.toContain('data:image');
        expect(result.activeHistory.some((message: any) => message.role === 'user'
            && Array.isArray(message.content)
            && message.content.some((block: any) => block.type === 'image_url'))).toBe(true);
    });
});
