import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * AgentService 注册的真实 office_validate 包装器必须从工具运行时注入会话身份。
 * 大模型参数 schema 只包含业务参数；sessionId/sessionDir 属于 worker 身份，不是模型参数。
 */
const officeExecute = vi.hoisted(() => vi.fn(async () => '[ok] sample.docx'));
const officeGetInstance = vi.hoisted(() => vi.fn(() => ({ execute: officeExecute })));

vi.mock('@/office/OfficeProcessClient.js', () => ({
    OfficeProcessClient: {
        getInstance: officeGetInstance,
    },
}));

import { AgentService } from '@/services/AgentService.js';
import { ToolLogger } from '@/utils/ToolLogger.js';

describe('AgentService office tools runtime context', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('injects worker identity into office_validate without model-supplied session fields', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'office-runtime-'));
        const sessionDir = path.join(root, 'session-a');
        const previousSessionId = process.env.AGENT_SESSION_ID;
        const previousSessionDir = process.env.AGENT_SESSION_DIR;
        process.env.AGENT_SESSION_ID = 'runtime-session';
        process.env.AGENT_SESSION_DIR = sessionDir;

        try {
            const service = AgentService.getInstance();
            await service.toolManager.executeTool('user', 'office_validate', {
                file: 'sample.docx',
                includeIssues: true,
                limit: 10,
            }, 'trace', { workspaceRoot: root });

            expect(officeGetInstance).toHaveBeenCalledWith({
                sessionId: 'runtime-session',
                sessionDir: path.resolve(sessionDir),
            });
            expect(officeExecute).toHaveBeenCalledOnce();
            const payload = officeExecute.mock.calls[0][0];
            expect(payload.toolName).toBe('office_validate');
            expect(payload.sessionId).toBe('runtime-session');
            expect(path.resolve(payload.sessionDir)).toBe(path.resolve(sessionDir));
            expect(payload.workspaceRoot).toBe(root);
            expect(payload.params).toEqual({ file: 'sample.docx', includeIssues: true, limit: 10 });
        } finally {
            if (previousSessionId === undefined) delete process.env.AGENT_SESSION_ID;
            else process.env.AGENT_SESSION_ID = previousSessionId;
            if (previousSessionDir === undefined) delete process.env.AGENT_SESSION_DIR;
            else process.env.AGENT_SESSION_DIR = previousSessionDir;
            await ToolLogger.flush(root);
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('rejects office_validate when neither context nor worker identity exists', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'office-runtime-'));
        const previousSessionId = process.env.AGENT_SESSION_ID;
        const previousSessionDir = process.env.AGENT_SESSION_DIR;
        delete process.env.AGENT_SESSION_ID;
        delete process.env.AGENT_SESSION_DIR;

        try {
            const service = AgentService.getInstance();
            await expect(service.toolManager.executeTool('user', 'office_validate', {
                file: 'sample.docx',
                includeIssues: true,
                limit: 10,
            }, 'trace', { workspaceRoot: root })).rejects.toThrow('office_* 工具需要非空 sessionId 和 sessionDir');
            expect(officeExecute).not.toHaveBeenCalled();
        } finally {
            if (previousSessionId === undefined) delete process.env.AGENT_SESSION_ID;
            else process.env.AGENT_SESSION_ID = previousSessionId;
            if (previousSessionDir === undefined) delete process.env.AGENT_SESSION_DIR;
            else process.env.AGENT_SESSION_DIR = previousSessionDir;
            await ToolLogger.flush(root);
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});
