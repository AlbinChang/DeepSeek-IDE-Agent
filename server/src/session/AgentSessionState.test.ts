import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TodoService } from '@/services/TodoService.js';
import { MemoryService } from '@/services/MemoryService.js';
import { LLMRequestJournal } from '@/services/LLMRequestJournal.js';
import { LLMResponseLog } from '@/services/LLMResponseLog.js';
import { resolveAgentStateRoot } from '@/utils/AgentSessionState.js';
import { SystemTools } from '@/tools/SystemTools.js';
import { FileTools } from '@/tools/FileTools.js';
import { EvaluationAgentService } from '@/services/EvaluationAgentService.js';
import { PowerShellSessionManager } from '@/services/PowerShellSessionManager.js';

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
    PowerShellSessionManager.getInstance().disposeAll();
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

    it.skipIf(process.platform !== 'win32')('isolates command output and the .command read alias by session', async () => {
        const firstDir = path.join(tempDir, 'command-session-a');
        const secondDir = path.join(tempDir, 'command-session-b');

        process.env.AGENT_SESSION_DIR = firstDir;
        const first = await SystemTools.executePowerShellCommand(
            'Write-Output "command-session-a"', workspace, 'u', 30_000, undefined, workspace,
            undefined, undefined, { sessionId: 'command-session-a', sessionDir: firstDir },
        );
        expect(first.status).toBe('success');
        process.env.AGENT_SESSION_DIR = secondDir;
        const second = await SystemTools.executePowerShellCommand(
            'Write-Output "command-session-b"', workspace, 'u', 30_000, undefined, workspace,
            undefined, undefined, { sessionId: 'command-session-b', sessionDir: secondDir },
        );
        expect(second.status).toBe('success');

        const firstOutput = path.join(firstDir, 'command', '.command', 'output.txt');
        const secondOutput = path.join(secondDir, 'command', '.command', 'output.txt');
        await expect(fs.readFile(firstOutput, 'utf8')).resolves.toContain('command-session-a');
        await expect(fs.readFile(secondOutput, 'utf8')).resolves.toContain('command-session-b');
        expect(await fs.readFile(firstOutput, 'utf8')).not.toContain('command-session-b');

        process.env.AGENT_SESSION_DIR = firstDir;
        const readFirst = await FileTools.readFile(workspace, '.command/output.txt', 1, 30, true);
        expect(readFirst.content).toContain('command-session-a');
        process.env.AGENT_SESSION_DIR = secondDir;
        const readSecond = await FileTools.readFile(workspace, '.command/output.txt', 1, 30, true);
        expect(readSecond.content).toContain('command-session-b');
        expect(readSecond.content).not.toContain('command-session-a');
        await expect(fs.stat(path.join(workspace, '.command'))).rejects.toThrow();

        const listed = await FileTools.listFiles(workspace, '.command', 1);
        expect(listed).toMatchObject({ status: 'success' });
        expect(listed.tree).toContain('.command/output.txt');

        const searched = await FileTools.searchInFiles(workspace, { query: 'command-session-b', path: '.command' });
        expect(searched).toMatchObject({ status: 'success' });
        expect(searched.matches).toEqual(expect.arrayContaining([
            expect.objectContaining({ path: '.command/output.txt' }),
        ]));
    }, 60_000);

    it('persists evaluation reports in separate session directories', async () => {
        const evaluator = new EvaluationAgentService() as any;
        const firstDir = path.join(tempDir, 'evaluation-session-a');
        const secondDir = path.join(tempDir, 'evaluation-session-b');

        process.env.AGENT_SESSION_DIR = firstDir;
        await evaluator.saveEvaluationReport(workspace, '# 评估Agent的评估报告\n\nsession-a-report');
        process.env.AGENT_SESSION_DIR = secondDir;
        await evaluator.saveEvaluationReport(workspace, '# 评估Agent的评估报告\n\nsession-b-report');

        const firstReport = path.join(firstDir, 'evaluation', '.evaluate', 'evl_result.md');
        const secondReport = path.join(secondDir, 'evaluation', '.evaluate', 'evl_result.md');
        await expect(fs.readFile(firstReport, 'utf8')).resolves.toContain('session-a-report');
        await expect(fs.readFile(secondReport, 'utf8')).resolves.toContain('session-b-report');
        expect(await fs.readFile(firstReport, 'utf8')).not.toContain('session-b-report');
        await expect(fs.stat(path.join(workspace, '.evaluate'))).rejects.toThrow();
    });

    it('reads and searches the session evaluation report through the .evaluate alias', async () => {
        const evaluator = new EvaluationAgentService() as any;
        const firstDir = path.join(tempDir, 'evaluation-read-session-a');
        const secondDir = path.join(tempDir, 'evaluation-read-session-b');

        process.env.AGENT_SESSION_DIR = firstDir;
        await evaluator.saveEvaluationReport(workspace, '# 评估Agent的评估报告\n\nevaluation-read-token-a');
        const readFirst = await FileTools.readFile(workspace, '.evaluate/evl_result.md', 1, 40, true);
        expect(readFirst.content).toContain('evaluation-read-token-a');

        const listed = await FileTools.listFiles(workspace, '.evaluate', 1);
        expect(listed).toMatchObject({ status: 'success' });
        expect(listed.tree).toContain('.evaluate/evl_result.md');

        const searched = await FileTools.searchInFiles(workspace, {
            query: 'evaluation-read-token-a',
            path: '.evaluate',
        });
        expect(searched).toMatchObject({ status: 'success' });
        expect(searched.matches).toEqual(expect.arrayContaining([
            expect.objectContaining({ path: '.evaluate/evl_result.md' }),
        ]));

        process.env.AGENT_SESSION_DIR = secondDir;
        const readSecond = await FileTools.readFile(workspace, '.evaluate/evl_result.md', 1, 40, true);
        expect(readSecond).toMatchObject({ status: 'error', error: 'FILE_NOT_FOUND' });
        await expect(fs.stat(path.join(workspace, '.evaluate'))).rejects.toThrow();
    });
});
