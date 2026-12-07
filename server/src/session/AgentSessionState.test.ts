import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TodoService } from '@/services/TodoService.js';
import { MemoryService } from '@/services/MemoryService.js';
import { LLMRequestJournal } from '@/services/LLMRequestJournal.js';
import { LLMResponseLog } from '@/services/LLMResponseLog.js';
import { resolveAgentStateRoot } from '@/utils/AgentSessionState.js';

let tempDir = '';
let workspace = '';
let sessionDir = '';
beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-state-paths-'));
    workspace = path.join(tempDir, 'workspace');
    sessionDir = path.join(tempDir, 'session');
    await fs.mkdir(workspace, { recursive: true });
    process.env.AGENT_SESSION_DIR = sessionDir;
});
afterEach(async () => {
    delete process.env.AGENT_SESSION_DIR;
    await fs.rm(tempDir, { recursive: true, force: true });
});

describe('session state redirection', () => {
    it('reports corrupt JSON instead of silently erasing task or memory semantics', async () => {
        await TodoService.saveTodos(workspace, 'u', [{ id: '1', title: 'task', status: 'not-started' }]);
        const todoFile = path.join(sessionDir, 'todo', 'todo.json');
        await fs.writeFile(todoFile, '{broken', 'utf8');
        await expect(TodoService.getTodos(workspace, 'u')).rejects.toThrow('Invalid JSON state file');

        const memoryFile = path.join(sessionDir, 'memory', '.memory', 'user_instructs.json');
        await fs.mkdir(path.dirname(memoryFile), { recursive: true });
        await fs.writeFile(memoryFile, '{broken', 'utf8');
        await expect(MemoryService.getInstructions(workspace)).rejects.toThrow('Invalid JSON state file');
    });

    it('keeps TODO, memory, journal and response logs out of the shared workspace', async () => {
        await TodoService.saveTodos(workspace, 'u', [{ id: '1', title: 'task', status: 'not-started' }]);
        await MemoryService.ensureMemoryFiles(workspace);
        await LLMRequestJournal.getInstance().recordRequest({
            root: workspace, userId: 'u', modelId: 'm', agentStage: '主Agent', payload: { messages: [] },
        });
        LLMResponseLog.getInstance().record({ root: workspace, metadata: {}, result: {} });
        await LLMResponseLog.getInstance().flush();

        await expect(fs.access(path.join(sessionDir, 'todo', 'todo.json'))).resolves.toBeUndefined();
        await expect(fs.access(path.join(sessionDir, 'memory', '.memory', 'user_instructs.json'))).resolves.toBeUndefined();
        await expect(fs.access(path.join(sessionDir, 'journal', 'request-0.json'))).resolves.toBeUndefined();
        await expect(fs.access(path.join(sessionDir, 'responses', '.llm_response', 'response-1.json'))).resolves.toBeUndefined();
        expect(resolveAgentStateRoot(workspace, 'evaluation')).toBe(path.join(sessionDir, 'evaluation'));
        await expect(fs.readdir(workspace)).resolves.toEqual([]);
    });

    it('isolates simultaneous pending recovery records by session directory', async () => {
        const firstDir = path.join(tempDir, 'session-a');
        const secondDir = path.join(tempDir, 'session-b');
        const first = new LLMRequestJournal();
        const second = new LLMRequestJournal();
        const options = (traceId: string) => ({
            root: workspace,
            userId: 'u',
            modelId: 'm',
            providerId: 'p',
            agentStage: '主Agent' as const,
            traceId,
            payload: { model: 'm', messages: [{ role: 'user', content: traceId }], stream: true },
        });

        process.env.AGENT_SESSION_DIR = firstDir;
        await first.recordRequest(options('crash-a'));
        process.env.AGENT_SESSION_DIR = secondDir;
        await second.recordRequest(options('crash-b'));

        process.env.AGENT_SESSION_DIR = firstDir;
        expect(await first.getPendingRecovery(workspace, 'u')).toMatchObject({
            requestIndex: 0,
            metadata: { traceId: 'crash-a' },
            payload: { messages: [{ role: 'user', content: 'crash-a' }] },
        });
        process.env.AGENT_SESSION_DIR = secondDir;
        expect((await second.getPendingRecovery(workspace, 'u'))?.metadata.traceId).toBe('crash-b');
        await second.cancelTrace(workspace, 'u', 'crash-b');
        expect(await second.getPendingRecovery(workspace, 'u')).toBeNull();

        process.env.AGENT_SESSION_DIR = firstDir;
        expect((await first.getPendingRecovery(workspace, 'u'))?.metadata.traceId).toBe('crash-a');
        expect((await first.readPendingRequest(workspace, 'u', 0))?.payload.messages[0].content).toBe('crash-a');
    });
});
