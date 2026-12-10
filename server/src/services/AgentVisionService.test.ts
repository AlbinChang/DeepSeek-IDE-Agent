import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMAGE_ERROR_CODES, ImageToolError } from '@/image/imageProtocol.js';

vi.mock('@/image/VisionImageService.js', () => ({
    buildVisionBatchId: vi.fn((inputs: Array<{ path: string }>) => (
        `batch-${inputs.map((item) => item.path.split(/[\\/]/).pop()).join('-')}`
    )),
    extractImagePathsFromText: vi.fn(async () => ({ imagePaths: [] })),
    prepareVisionImages: vi.fn(),
    resolveVisionOutputDir: vi.fn((sessionDir?: string) => {
        const dir = sessionDir || process.env.AGENT_SESSION_DIR;
        return dir ? path.join(dir, 'images', 'converted') : null;
    }),
}));

import {
    buildInitialVisionMessageContent,
    createVisionTurnState,
    formatVisionErrorMessage,
    prepareInitialVisionImages,
    prepareToolVisionImages,
    resolveVisionEnabledForChat,
    selectVisionToolsMetadata,
} from '@/services/AgentVisionService.js';
import * as visionService from '@/image/VisionImageService.js';

const mockedPrepare = vi.mocked(visionService.prepareVisionImages);

function fakeBatch(batchId: string, sourcePath: string): any {
    return {
        batchId,
        items: [{
            sourcePath,
            displayName: path.basename(sourcePath),
            origin: 'paste',
            width: 10,
            height: 10,
            resizedWidth: 1024,
            resizedHeight: 1024,
            sliceCount: 1,
            estimatedTokens: 1024,
            base64Bytes: 128,
            slices: [{ index: 1, width: 1024, height: 1024 }],
        }],
        blocks: [{ type: 'image_url', image_url: { url: 'data:image/webp;base64,AAAA' } }],
        totalBase64Bytes: 128,
        totalEstimatedTokens: 1024,
        totalSlices: 1,
        summary: `[图片批次 ${batchId}] 1 张、1 片`,
    };
}

let tempDir = '';
beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-vision-'));
    process.env.AGENT_SESSION_DIR = tempDir;
    mockedPrepare.mockReset();
});
afterEach(async () => {
    delete process.env.AGENT_SESSION_DIR;
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe('视觉模式工具与首条 user 消息', () => {
    it('默认模式工具列表中完全没有 view_image', () => {
        const tools = [
            { type: 'function' as const, function: { name: 'read_file', description: '', parameters: {} } },
            { type: 'function' as const, function: { name: 'view_image', description: '', parameters: {} } },
        ];
        expect(selectVisionToolsMetadata(tools, false).map((tool) => tool.function.name)).toEqual(['read_file']);
        expect(selectVisionToolsMetadata(tools, true).map((tool) => tool.function.name)).toEqual(['read_file', 'view_image']);
    });

    it('视觉开启时首条 user content 为 text + image blocks', () => {
        const batch = fakeBatch('batch-1', 'photo.png');
        expect(buildInitialVisionMessageContent('请描述这张图', batch)).toEqual([
            { type: 'text', text: '请描述这张图' },
            { type: 'image_url', image_url: { url: 'data:image/webp;base64,AAAA' } },
        ]);
    });

    it('staged 附件按 attachmentId 从会话 inbox 读取并转换为 blocks', async () => {
        const attachmentId = '11111111-1111-4111-8111-111111111111';
        const inbox = path.join(tempDir, 'images', 'inbox');
        await fs.mkdir(inbox, { recursive: true });
        const stagedPath = path.join(inbox, `${attachmentId}-clipboard.png`);
        await fs.writeFile(stagedPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        mockedPrepare.mockResolvedValue(fakeBatch('batch-staged', stagedPath));

        const result = await prepareInitialVisionImages({
            text: '看一下',
            imageAttachments: [{ attachmentId }],
            workspaceRoot: tempDir,
        });

        expect(mockedPrepare).toHaveBeenCalledWith(expect.objectContaining({
            inputs: [expect.objectContaining({ path: stagedPath, origin: 'paste', displayName: 'clipboard.png' })],
            outputDir: path.join(tempDir, 'images', 'converted'),
        }));
        expect(result.batch?.batchId).toBe('batch-staged');
        expect(buildInitialVisionMessageContent(result.text, result.batch!)).toHaveLength(2);
    });

    it('重复 view_image 相同图片不会再次返回可插入的批次', async () => {
        const imagePath = path.join(tempDir, 'same.png');
        await fs.writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        mockedPrepare.mockResolvedValue(fakeBatch('batch-tool', imagePath));
        const state = createVisionTurnState();

        const first = await prepareToolVisionImages({
            args: { paths: [imagePath] },
            workspaceRoot: tempDir,
            state,
        });
        const second = await prepareToolVisionImages({
            args: { paths: [imagePath] },
            workspaceRoot: tempDir,
            state,
        });

        expect((first as any).__dumate_image_batch).toBe(true);
        expect((second as any).alreadyProvided).toBe(true);
        expect((second as any).summary).toContain('已提供');
        expect(mockedPrepare).toHaveBeenCalledTimes(1);
    });

    it('view_image 可读取当前会话文档图片，但拒绝其他会话目录', async () => {
        const workspaceRoot = path.join(tempDir, 'workspace');
        const sessionDir = path.join(tempDir, 'sessions', 'session-a');
        const otherSessionDir = path.join(tempDir, 'sessions', 'session-b');
        const relativeAsset = path.join('tools', 'document-markdown', 'report-assets', 'image.png');
        const sessionImage = path.join(sessionDir, relativeAsset);
        const otherImage = path.join(otherSessionDir, 'other.png');
        await fs.mkdir(path.dirname(sessionImage), { recursive: true });
        await fs.mkdir(path.dirname(otherImage), { recursive: true });
        await fs.mkdir(workspaceRoot, { recursive: true });
        await fs.writeFile(sessionImage, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        await fs.writeFile(otherImage, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        mockedPrepare.mockImplementation(async ({ inputs }: any) => fakeBatch('batch-session', inputs[0].path));

        const result = await prepareToolVisionImages({
            args: { paths: [relativeAsset.replace(/\\/g, '/')] },
            workspaceRoot,
            state: createVisionTurnState(),
            sessionDir,
        });
        expect((result as any).__dumate_image_batch).toBe(true);
        expect(mockedPrepare).toHaveBeenCalledWith(expect.objectContaining({
            inputs: [expect.objectContaining({ path: await fs.realpath(sessionImage) })],
        }));

        await expect(prepareToolVisionImages({
            args: { paths: [otherImage] },
            workspaceRoot,
            state: createVisionTurnState(),
            sessionDir,
        })).rejects.toThrow('工作区或当前会话目录');
    });

    it('恢复模式按原请求 payload 判定，不使用恢复时的 UI 开关', () => {
        const visionTools = [{ type: 'function' as const, function: { name: 'view_image' } }];
        const defaultTools = [{ type: 'function' as const, function: { name: 'read_file' } }];
        expect(resolveVisionEnabledForChat({ enabled: false }, { payload: { tools: visionTools } })).toBe(true);
        expect(resolveVisionEnabledForChat({ enabled: true }, { payload: { tools: defaultTools } })).toBe(false);
        expect(resolveVisionEnabledForChat({ enabled: true })).toBe(true);
        expect(resolveVisionEnabledForChat({ enabled: false })).toBe(false);
        // 旧 journal 没有 tools 字段时，先从原请求消息中推断，再考虑 UI fallback。
        expect(resolveVisionEnabledForChat({ enabled: true }, { payload: {} })).toBe(true);
        expect(resolveVisionEnabledForChat({ enabled: false }, {
            payload: { messages: [{ role: 'assistant', tool_calls: [{ function: { name: 'view_image' } }] }] },
        })).toBe(true);
        expect(resolveVisionEnabledForChat({ enabled: false }, {
            payload: { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/webp;base64,AA==' } }] }] },
        })).toBe(true);
        expect(resolveVisionEnabledForChat({ enabled: true }, {
            payload: { messages: [{ role: 'user', content: 'plain text' }] },
        })).toBe(false);
        expect(resolveVisionEnabledForChat({ enabled: false }, { payload: {} })).toBe(false);
    });

    it('同一路径图片内容或元数据变化后必须重新转换，即使批次 ID 相同', async () => {
        const imagePath = path.join(tempDir, 'changed.png');
        await fs.writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        mockedPrepare.mockResolvedValue(fakeBatch('batch-stable-id', imagePath));
        const state = createVisionTurnState();

        await prepareToolVisionImages({ args: { paths: [imagePath] }, workspaceRoot: tempDir, state });
        await fs.utimes(imagePath, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
        const second = await prepareToolVisionImages({ args: { paths: [imagePath] }, workspaceRoot: tempDir, state });

        expect((second as any).__dumate_image_batch).toBe(true);
        expect((second as any).alreadyProvided).toBeUndefined();
        expect(mockedPrepare).toHaveBeenCalledTimes(2);
    });

    it('48MB 熔断错误被转换为可读提示', () => {
        const error = new ImageToolError(
            IMAGE_ERROR_CODES.sizeLimitExceeded,
            '图片转换后总大小超过 48MB 限制，已停止任务。',
        );
        expect(formatVisionErrorMessage(error)).toContain('48MB');
        expect(formatVisionErrorMessage(error)).toContain('已停止任务');
    });
});
