import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const vision = vi.hoisted(() => ({ prepare: vi.fn(async () => ({ alreadyProvided: true })) }));

vi.mock('@/services/AgentVisionService.js', () => ({
    prepareToolVisionImages: vision.prepare,
}));

import { AgentService } from '@/services/AgentService.js';
import { ToolLogger } from '@/utils/ToolLogger.js';

describe('AgentService view_image runtime context', () => {
    afterEach(() => vi.clearAllMocks());

    it('executes view_image through the real ToolManager only when this turn has vision state', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vision-runtime-'));
        const sessionDir = path.join(root, 'session');
        try {
            const service = AgentService.getInstance();
            const state = {
                outputDir: path.join(sessionDir, 'images', 'converted'),
                providedImageKeys: new Set<string>(),
                batchIdByImageKey: new Map<string, string>(),
            };
            const result = await service.toolManager.executeTool('user', 'view_image', {
                paths: ['photo.png'],
            }, 'trace', {
                workspaceRoot: root,
                sessionId: 'vision-session',
                sessionDir,
                visionState: state,
            });

            expect(result).toEqual({ alreadyProvided: true });
            expect(vision.prepare).toHaveBeenCalledWith(expect.objectContaining({
                args: { paths: ['photo.png'] },
                workspaceRoot: root,
                state,
                sessionId: 'vision-session',
                sessionDir,
            }));

            await expect(service.toolManager.executeTool('user', 'view_image', {
                paths: ['photo.png'],
            }, 'trace', { workspaceRoot: root })).rejects.toThrow('view_image 仅在视觉理解模式可用');
        } finally {
            await ToolLogger.flush(root);
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});
