import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentService } from '@/services/AgentService.js';
import { AgentTurnEngine } from '@/services/AgentTurnEngine.js';
import { AIProviderFactory } from '@/services/AIProviderFactory.js';
import { EvaluationAgentService } from '@/services/EvaluationAgentService.js';
import { SettingsService } from '@/services/SettingsService.js';
import { ToolLogger } from '@/utils/ToolLogger.js';
import {
    buildWorkflowAgentName,
    DefaultWorkflowStepExecutor,
    type WorkflowStepExecutionContext,
} from '@/workflow/WorkflowStepExecutor.js';

const agentOutput = {
    schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
    },
};

const createContext = (root: string): WorkflowStepExecutionContext => ({
    runId: 'wf-test-run',
    traceId: 'trace-test',
    userId: 'workflow-executor-user',
    root,
    sessionId: 'workflow-executor-session',
    sessionDir: path.join(root, '.agent-session'),
    workflowName: 'demo',
    stepPath: '/do/0/step',
    stepName: 'step',
    abortSignal: new AbortController().signal,
    inputs: {},
    context: {},
    log: async () => {},
});

describe('buildWorkflowAgentName', () => {
    it('is stable across runs and separates workflow, node, kind, loop, parallel and subflow paths', () => {
        const original = buildWorkflowAgentName('agent', 'demo', '/do/0/work');
        const sameNodeNextRun = buildWorkflowAgentName('agent', 'demo', '/do/0/work');

        expect(sameNodeNextRun).toBe(original);
        expect(new Set([
            original,
            buildWorkflowAgentName('agent', 'other-workflow', '/do/0/work'),
            buildWorkflowAgentName('agent', 'demo', '/do/1/other'),
            buildWorkflowAgentName('evaluator', 'demo', '/do/0/work'),
            buildWorkflowAgentName('agent', 'demo', '/do/0/loop/iter-0/do/0/work'),
            buildWorkflowAgentName('agent', 'demo', '/do/0/loop/iter-1/do/0/work'),
            buildWorkflowAgentName('agent', 'demo', '/do/0/parallel/fork/branch-0/do/0/work'),
            buildWorkflowAgentName('agent', 'demo', '/do/0/parallel/fork/branch-1/do/0/work'),
            buildWorkflowAgentName('agent', 'demo', '/do/0/child/workflow/do/0/work'),
        ]).size).toBe(9);
        expect(original).toMatch(/^workflow_agent_[a-f0-9]{64}$/);
    });

    it('keeps long workflow names and paths collision-resistant and the final user_id within 512 chars', () => {
        const longWorkflow = `workflow-${'名'.repeat(2000)}`;
        const first = buildWorkflowAgentName('agent', longWorkflow, `/do/${'a'.repeat(4000)}`);
        const second = buildWorkflowAgentName('agent', longWorkflow, `/do/${'a'.repeat(3999)}b`);

        expect(first).not.toBe(second);
        expect(first).toHaveLength('workflow_agent_'.length + 64);
        expect(second).toHaveLength(first.length);
        expect(AIProviderFactory.buildUserId(first, `C:/${'workspace'.repeat(100)}`)).toHaveLength(512);
    });
});

describe('DefaultWorkflowStepExecutor', () => {
    let root: string;
    let executor: DefaultWorkflowStepExecutor;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'workflow-executor-'));
        executor = new DefaultWorkflowStepExecutor({ agentService: AgentService.getInstance() });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await ToolLogger.flush(root);
        await rm(root, { recursive: true, force: true });
    });

    it('executes tool steps through the existing ToolManager', async () => {
        await writeFile(path.join(root, 'a.txt'), 'hello workflow', 'utf8');

        const result = await executor.execute(
            'tool',
            { with: { tool: 'read_file', args: { path: 'a.txt' } } },
            { ...createContext(root), sessionId: 'workflow-executor-session' },
        );

        expect(JSON.stringify(result.output)).toContain('hello workflow');
    });

    it('fails a tool step when the tool returns a structured error status', async () => {
        vi.spyOn(AgentService.getInstance().toolManager, 'executeTool')
            .mockResolvedValue({ status: 'error', message: 'selector not found' });

        await expect(executor.execute(
            'tool',
            { with: { tool: 'read_file', args: { path: 'a.txt' } } },
            createContext(root),
        )).rejects.toThrow('工具 read_file 执行失败: selector not found');
    });

    it('normalizes tool names before runtime permission checks', async () => {
        const execute = vi.spyOn(AgentService.getInstance().toolManager, 'executeTool')
            .mockResolvedValue({ ok: true });
        await executor.execute(
            'tool',
            { with: { tool: ' read_file ', args: { path: 'a.txt' } } },
            createContext(root),
        );
        expect(execute).toHaveBeenCalledWith(
            expect.anything(), 'read_file', expect.anything(), expect.anything(), expect.anything(),
        );
        await expect(executor.execute(
            'tool',
            { with: { tool: ' run_workflow ', args: {} } },
            createContext(root),
        )).rejects.toThrow('禁止调用工具: run_workflow');
        await expect(executor.execute(
            'tool',
            { with: { tool: ' append_todo ', args: {} } },
            createContext(root),
        )).rejects.toThrow('禁止调用工具: append_todo');
    });

    it('allows structured error output only when allowErrorResult is explicit', async () => {
        vi.spyOn(AgentService.getInstance().toolManager, 'executeTool')
            .mockResolvedValue({ status: 'error', message: 'expected negative case' });

        const result = await executor.execute(
            'tool',
            { with: { tool: 'read_file', args: { path: 'a.txt' }, allowErrorResult: true } },
            createContext(root),
        );

        expect(result.output).toMatchObject({ status: 'error', message: 'expected negative case' });
    });

    it('rejects workflow-management tools inside workflow steps', async () => {
        await expect(executor.execute(
            'tool',
            { with: { tool: 'run_workflow', args: { name: 'other' } } },
            createContext(root),
        )).rejects.toThrow('禁止调用工具');
    });

    it('executes shell steps through ProcessSafetyGuard-backed tools', async () => {
        const result = await executor.execute(
            'shell',
            { run: { shell: { command: 'Write-Output workflow-shell-test' } } },
            createContext(root),
        );

        expect(JSON.stringify(result.output)).toContain('workflow-shell-test');
    });

    it('exposes workflow asset locations to shell steps', async () => {
        const result = await executor.execute(
            'shell',
            { run: { shell: { command: 'Write-Output "$env:WORKFLOW_DIR|$env:WORKFLOW_NAME|$env:WORKFLOW_RUN_ID"' } } },
            createContext(root),
        );
        const stdout = String((result.output as any)?.stdout ?? '').replace(/\\/g, '/');

        expect(stdout.trim()).toBe(`${root.replace(/\\/g, '/').replace(/\/$/, '')}/.workflow|demo|wf-test-run`);
    });

    it('accepts explicitly whitelisted non-zero shell exit codes', async () => {
        const result = await executor.execute(
            'shell',
            {
                run: {
                    shell: {
                        command: 'Write-Output partial-data; exit 4',
                        acceptedExitCodes: [0, 4],
                    },
                },
            },
            createContext(root),
        );

        expect(JSON.stringify(result.output)).toContain('partial-data');
        expect(Number((result.output as any)?.code)).toBe(4);
    });

    it('still fails on shell exit codes outside the whitelist', async () => {
        await expect(executor.execute(
            'shell',
            {
                run: {
                    shell: {
                        command: 'Write-Output unexpected; exit 5',
                        acceptedExitCodes: [0, 4],
                    },
                },
            },
            createContext(root),
        )).rejects.toThrow('shell 步骤失败');
    });

    it('rejects invalid shell environment values instead of ignoring them', async () => {
        await expect(executor.execute(
            'shell',
            { run: { shell: { command: 'Write-Output test', environment: { COUNT: 3 } } } },
            createContext(root),
        )).rejects.toThrow('environment 必须是字符串键值对象');
    });

    it('returns an approval request for approval steps', async () => {
        const result = await executor.execute(
            'approval',
            { with: { message: '确认？', risk: 'low' } },
            createContext(root),
        );

        expect(result.approval).toMatchObject({
            stepPath: '/do/0/step',
            message: '确认？',
            risk: 'low',
        });
    });

    it('keeps workflow prompts tool-free while preserving main agent and evaluator capabilities', async () => {
        const agentService = AgentService.getInstance();
        const workflowPrompt = await agentService.buildSystemPrompt(
            'workflow-executor-user', 'zh-CN', 'workflow-step-agent.json', root,
            undefined, '根据输入归纳结论', { toolsAvailable: false },
        );
        const mainPrompt = await agentService.buildSystemPrompt(
            'workflow-executor-user', 'zh-CN', 'main-agent.json', root,
        );
        const evaluatorPrompt = await agentService.buildSystemPrompt(
            'workflow-executor-user', 'zh-CN', 'evaluator-agent.json', root,
        );

        expect(workflowPrompt).toContain('本步骤无工具');
        expect(workflowPrompt).toContain('不足时输出未知/待确认');
        expect(workflowPrompt).toContain('依据不足时直接说明未知/待确认');
        expect(workflowPrompt).toContain('工作目录（唯一作业边界）');
        expect(workflowPrompt).toContain('output.schema');
        expect(workflowPrompt).not.toMatch(/calculate|read_file|search_in_files|TODO|claim guard|完成声明凭证|凭证核验|主Agent 历史最终回复记忆/i);

        for (const capablePrompt of [mainPrompt, evaluatorPrompt]) {
            expect(capablePrompt).toContain('read_file');
            expect(capablePrompt).toContain('search_in_files');
            expect(capablePrompt).toContain('calculate');
            expect(capablePrompt).toContain('TODO');
            expect(capablePrompt).toContain('完成声明凭证');
            expect(capablePrompt).toContain('依据不足时直接说明未知/待确认');
        }
        expect(mainPrompt).toContain('空 TODO 仅表示没有追踪项，不代表用户目标已完成');
    });

    it('applies request gating and usage accounting to agent and evaluator calls', async () => {
        const agentService = AgentService.getInstance();
        const providerConfig = SettingsService.getDefaultSettings().providers[0];
        vi.spyOn(AIProviderFactory, 'getClient').mockReturnValue({} as ReturnType<typeof AIProviderFactory.getClient>);
        vi.spyOn(agentService, 'buildSystemPrompt').mockResolvedValue('system');
        const acquireRequestToken = vi.fn().mockResolvedValue(undefined);
        const recordUsage = vi.fn();
        const checkTokenBudget = vi.fn();
        const verifyTokenBudget = vi.fn();
        const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5 };
        vi.spyOn(AgentTurnEngine, 'runTurns').mockImplementation(async (options) => {
            await options.beforeApiRequest?.();
            options.telemetrySink?.(usage, 'model');
            options.afterApiRequest?.(usage);
            return {
                activeHistory: [], usage, totalSteps: 1,
                finalAssistantContent: '{"text":"agent output"}', finalAssistantReasoning: '',
            };
        });
        vi.spyOn(EvaluationAgentService.getInstance(), 'runEvaluation').mockImplementation(async (options) => {
            await options.beforeApiRequest?.();
            options.telemetrySink?.(usage, 'model');
            options.afterApiRequest?.(usage);
            return { decision: 'goal_achieved', finalReply: 'ok', reportContent: 'ok', usage };
        });
        executor = new DefaultWorkflowStepExecutor({
            agentService,
            resolveProvider: () => ({ providerConfig, provider: 'provider', modelId: 'model' }),
            acquireRequestToken,
        });
        const context = {
            ...createContext(root), recordUsage, checkTokenBudget, verifyTokenBudget, requireTokenUsage: true,
        };
        await executor.execute('agent', { with: { prompt: 'test' }, output: agentOutput }, context);
        await executor.execute('evaluator', { with: { target: 'test' } }, context);
        expect(acquireRequestToken).toHaveBeenCalledTimes(2);
        expect(recordUsage).toHaveBeenCalledTimes(2);
        expect(checkTokenBudget).toHaveBeenCalledTimes(4);
        expect(verifyTokenBudget).toHaveBeenCalledTimes(2);
    });

    it('passes stable step-scoped identities to both LLM paths without changing business userId', async () => {
        const agentService = AgentService.getInstance();
        const providerConfig = {
            ...SettingsService.getDefaultSettings().providers[0],
            id: 'deepseek', name: 'DeepSeek', modelId: 'deepseek-reasoner', enableThinking: true,
        };
        const resolveProvider = vi.fn(() => ({ providerConfig, provider: 'deepseek', modelId: 'deepseek-reasoner' }));
        const buildThinkingOptions = vi.spyOn(AIProviderFactory, 'buildThinkingOptions');
        vi.spyOn(AIProviderFactory, 'getClient').mockReturnValue({} as ReturnType<typeof AIProviderFactory.getClient>);
        vi.spyOn(agentService, 'buildSystemPrompt').mockResolvedValue('system');
        const runTurns = vi.spyOn(AgentTurnEngine, 'runTurns').mockResolvedValue({
            activeHistory: [], usage: null, totalSteps: 1,
            finalAssistantContent: '{"text":"agent output"}', finalAssistantReasoning: '',
        });
        vi.spyOn(EvaluationAgentService.getInstance(), 'runEvaluation').mockResolvedValue({
            decision: 'goal_achieved', finalReply: 'ok', reportContent: 'ok', usage: null,
        });
        executor = new DefaultWorkflowStepExecutor({ agentService, resolveProvider });
        const firstRun = { ...createContext(root), runId: 'run-1', traceId: 'trace-1' };
        const secondRun = { ...firstRun, runId: 'run-2', traceId: 'trace-2' };

        await executor.execute('agent', { with: { prompt: 'first run' }, output: agentOutput }, firstRun);
        await executor.execute('agent', { with: { prompt: 'second run' }, output: agentOutput }, secondRun);
        await executor.execute('evaluator', { with: { target: 'evaluate me' } }, firstRun);

        const expectedAgentName = buildWorkflowAgentName('agent', 'demo', '/do/0/step');
        expect(buildThinkingOptions.mock.calls[0].slice(2)).toEqual([expectedAgentName, root]);
        expect(buildThinkingOptions.mock.calls[1].slice(2)).toEqual([expectedAgentName, root]);
        expect(buildThinkingOptions.mock.calls[2].slice(2)).toEqual([
            buildWorkflowAgentName('evaluator', 'demo', '/do/0/step'), root,
        ]);
        expect(runTurns.mock.calls[0][0].userId).toBe('workflow-executor-user');
        expect(firstRun.userId).toBe('workflow-executor-user');
        expect(secondRun.userId).toBe('workflow-executor-user');
        expect(resolveProvider).toHaveBeenCalledWith('workflow-executor-user', root, undefined, undefined);
    });

    it('keeps user_id out of Qwen agent and evaluator thinking options', async () => {
        const agentService = AgentService.getInstance();
        const providerConfig = {
            ...SettingsService.getDefaultSettings().providers[0],
            id: 'qwen', name: 'Qwen', modelId: 'qwen-max', enableThinking: true,
        };
        vi.spyOn(AIProviderFactory, 'getClient').mockReturnValue({} as ReturnType<typeof AIProviderFactory.getClient>);
        vi.spyOn(agentService, 'buildSystemPrompt').mockResolvedValue('system');
        const runTurns = vi.spyOn(AgentTurnEngine, 'runTurns').mockResolvedValue({
            activeHistory: [], usage: null, totalSteps: 1,
            finalAssistantContent: '{"text":"agent output"}', finalAssistantReasoning: '',
        });
        const runEvaluation = vi.spyOn(EvaluationAgentService.getInstance(), 'runEvaluation').mockResolvedValue({
            decision: 'goal_achieved', finalReply: 'ok', reportContent: 'ok', usage: null,
        });
        executor = new DefaultWorkflowStepExecutor({
            agentService,
            resolveProvider: () => ({ providerConfig, provider: 'qwen', modelId: 'qwen-max' }),
        });
        const context = createContext(root);

        await executor.execute('agent', { with: { prompt: 'qwen agent' }, output: agentOutput }, context);
        await executor.execute('evaluator', { with: { target: 'qwen evaluator' } }, context);

        expect(runTurns.mock.calls[0][0].thinkingOptions.extra_body?.user_id).toBeUndefined();
        expect(runEvaluation.mock.calls[0][0].thinkingOptions.extra_body?.user_id).toBeUndefined();
        expect(context.userId).toBe('workflow-executor-user');
    });

    it('propagates a failed asynchronous workflow log instead of succeeding', async () => {
        const agentService = AgentService.getInstance();
        const providerConfig = SettingsService.getDefaultSettings().providers[0];
        vi.spyOn(AIProviderFactory, 'getClient').mockReturnValue({} as ReturnType<typeof AIProviderFactory.getClient>);
        vi.spyOn(agentService, 'buildSystemPrompt').mockResolvedValue('system');
        vi.spyOn(AgentTurnEngine, 'runTurns').mockImplementation(async (options) => {
            options.emit({ type: 'stage', content: 'working' });
            return {
                activeHistory: [], usage: null, totalSteps: 1,
                finalAssistantContent: '{"text":"agent output"}', finalAssistantReasoning: '',
            };
        });
        executor = new DefaultWorkflowStepExecutor({
            agentService, resolveProvider: () => ({ providerConfig, provider: 'provider', modelId: 'model' }),
        });
        await expect(executor.execute('agent', { with: { prompt: 'test' }, output: agentOutput }, {
            ...createContext(root), log: async () => { throw new Error('disk full'); },
        })).rejects.toThrow('disk full');
    });

    it('keeps the original step error when logging also fails', async () => {
        const agentService = AgentService.getInstance();
        const providerConfig = SettingsService.getDefaultSettings().providers[0];
        vi.spyOn(AIProviderFactory, 'getClient').mockReturnValue({} as ReturnType<typeof AIProviderFactory.getClient>);
        vi.spyOn(agentService, 'buildSystemPrompt').mockResolvedValue('system');
        vi.spyOn(AgentTurnEngine, 'runTurns').mockImplementation(async (options) => {
            options.emit({ type: 'stage', content: 'working' });
            throw new Error('model exploded');
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        executor = new DefaultWorkflowStepExecutor({
            agentService, resolveProvider: () => ({ providerConfig, provider: 'provider', modelId: 'model' }),
        });
        await expect(executor.execute('agent', { with: { prompt: 'test' }, output: agentOutput }, {
            ...createContext(root), log: async () => { throw new Error('disk full'); },
        })).rejects.toThrow('model exploded');
        expect(warn).toHaveBeenCalled();
    });
});
