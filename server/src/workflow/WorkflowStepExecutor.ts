import { createHash } from 'node:crypto';
import * as path from 'node:path';


import { AgentService } from '@/services/AgentService.js';
import { AgentTurnEngine } from '@/services/AgentTurnEngine.js';
import { AIProviderFactory } from '@/services/AIProviderFactory.js';
import { EvaluationAgentService } from '@/services/EvaluationAgentService.js';
import { ProviderConfigResolver, type ResolvedProviderConfig } from '@/services/ProviderConfigResolver.js';
import { config as globalConfig } from '@/config/index.js';
import { WorkflowBudgetExceededError, WorkflowError } from '@/workflow/errors.js';
import { executeWorkflowHttp } from '@/workflow/httpStep.js';
import { parseDurationMs } from '@/workflow/expressions.js';
import { validateJsonSchema } from '@/workflow/schema.js';
import {
    isWorkflowToolForbidden,
    normalizeWorkflowToolName,
    resolveEvaluatorTools,
} from '@/workflow/workflowToolPolicy.js';
import type {
    WorkflowApprovalState,
    WorkflowUsage,
} from '@/workflow/types.js';
import type { TokenUsage } from '@/utils/TokenUsage.js';
import type { WorkflowToolExecutor } from '@/workflow/workerProtocol.js';
import { toolOkFromStatus } from '@/tools/toolStatus.js';

const WORKFLOW_STEP_CONTRACT = [
    '',
    '【Workflow 步骤契约】',
    '- 你正在执行一个声明式 workflow 步骤，只完成当前步骤目标。',
    '- 本步骤无工具；只能使用输入中已有证据，不足时输出未知/待确认，不得声称已检索、读取或执行。',
    '- 不要请求或模拟工具调用，不要管理全局任务状态。',
    '- 输出会作为后续步骤的输入；请直接给出结果，不要复述无关背景。',
].join('\n');

export interface WorkflowStepExecutionContext {
    runId: string;
    traceId: string;
    userId: string;
    root: string;
    sessionId?: string;
    sessionDir?: string;
    workflowName: string;
    stepPath: string;
    stepName: string;
    abortSignal: AbortSignal;
    inputs: Record<string, unknown>;
    context: Record<string, unknown>;
    provider?: string;
    model?: string;
    reasoningEffort?: 'default' | 'low' | 'high' | 'max';
    locale?: string;
    log: (message: string, data?: Record<string, unknown>) => Promise<void>;
    checkTokenBudget?: () => void;
    verifyTokenBudget?: () => void;
    recordUsage?: (usage: WorkflowUsage) => void;
    requireTokenUsage?: boolean;
}

export interface WorkflowStepExecutionResult {
    output?: unknown;
    usage?: WorkflowUsage;
    approval?: WorkflowApprovalState;
}

export type WorkflowStepKind = 'agent' | 'tool' | 'shell' | 'http' | 'evaluator' | 'approval';

/**
 * LLM 请求按逻辑步骤隔离 KV Cache：不包含 run/trace/attempt 等瞬时标识，
 * 同一步骤跨运行保持稳定；摘要保留完整长 workflow/path 的区分度。
 */
export function buildWorkflowAgentName(
    kind: 'agent' | 'evaluator',
    workflowName: string,
    stepPath: string,
): string {
    const digest = createHash('sha256')
        .update(JSON.stringify([kind, workflowName, stepPath]))
        .digest('hex');
    return `workflow_${kind}_${digest}`;
}

export interface WorkflowStepExecutor {
    execute(
        kind: WorkflowStepKind,
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult>;
}

export interface DefaultWorkflowStepExecutorOptions {
    agentService?: AgentService;
    /** call:tool 的宿主委托；Worker 中必须提供，禁止回退到本地 AgentService。 */
    executeTool?: WorkflowToolExecutor;
    resolveProvider?: (
        userId: string,
        root: string,
        provider?: string,
        model?: string,
    ) => ResolvedProviderConfig;
    httpAllowPrivate?: boolean;
    httpMaxResponseBytes?: number;
    httpTimeoutMs?: number;
    /** 全局限流：agent/evaluator 步骤执行前申请许可；返回释放函数 */
    acquirePermit?: (
        kind: 'agent' | 'evaluator',
        provider: string | undefined,
        model: string | undefined,
        signal: AbortSignal,
    ) => Promise<() => void>;
    /** 对每次实际模型请求申请速率令牌。 */
    acquireRequestToken?: (
        provider: string,
        model: string,
        signal: AbortSignal,
    ) => Promise<void>;
}

function mergeUsage(current: WorkflowUsage | undefined, next: TokenUsage | null | undefined): WorkflowUsage | undefined {
    if (!next) return current;
    const base = current || { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    return {
        inputTokens: base.inputTokens + (next.inputTokens || 0),
        outputTokens: base.outputTokens + (next.outputTokens || 0),
        totalTokens: base.totalTokens + (next.totalTokens || 0),
    };
}

function trackStepLogs(ctx: WorkflowStepExecutionContext) {
    let pending = Promise.resolve();
    let failed = false;
    let failure: unknown;
    return {
        write(message: string) {
            pending = pending.then(() => ctx.log(message)).catch((error: unknown) => {
                if (!failed) failure = error;
                failed = true;
            });
        },
        async flush() {
            await pending;
            if (failed) throw failure;
        },
    };
}

async function flushStepLogs(
    logs: ReturnType<typeof trackStepLogs>,
    hasPrimaryError: boolean,
): Promise<void> {
    try {
        await logs.flush();
    } catch (logError) {
        // 已有原始错误时不能把它掩盖掉，只记录日志写入失败
        if (!hasPrimaryError) throw logError;
        console.warn('[WorkflowStepExecutor] 步骤日志持久化失败，保留原始错误:', logError);
    }
}

function buildRequestHooks(
    ctx: WorkflowStepExecutionContext,
    resolved: ResolvedProviderConfig,
    acquireRequestToken: DefaultWorkflowStepExecutorOptions['acquireRequestToken'],
) {
    return {
        beforeApiRequest: async () => {
            ctx.checkTokenBudget?.();
            await acquireRequestToken?.(resolved.provider, resolved.modelId, ctx.abortSignal);
            ctx.checkTokenBudget?.();
        },
        afterApiRequest: (reported: TokenUsage | null) => {
            if (ctx.requireTokenUsage && !reported) {
                throw new WorkflowBudgetExceededError('模型未返回 token 用量，无法执行工作流预算', ctx.stepPath);
            }
            ctx.verifyTokenBudget?.();
        },
    };
}

function readStringArray(value: unknown): string[] | undefined {
    if (Array.isArray(value)) {
        return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    }
    if (typeof value === 'string' && value.trim()) {
        return value.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
    }
    return undefined;
}

function positiveInteger(value: unknown): number | undefined {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return Math.floor(parsed);
}

/**
 * shell 步骤默认 cwd 是工作区根目录；再注入 workflow 资产变量，
 * 让脚本引用 `.workflow/` 内的文件时不必硬编码绝对路径。
 */
function workflowEnvironment(ctx: WorkflowStepExecutionContext): Record<string, string> {
    return {
        WORKFLOW_DIR: path.join(ctx.root, '.workflow'),
        WORKFLOW_NAME: ctx.workflowName,
        WORKFLOW_RUN_ID: ctx.runId,
    };
}

/**
 * shell 步骤默认只接受 0。显式 acceptedExitCodes 可把业务约定的非零码
 * （例如“部分公告缺失”用 4）视为成功，避免用 `exit 0` 把真实崩溃吞掉。
 */
function readAcceptedExitCodes(
    runShellConfig: Record<string, any> | undefined,
    stepConfig: Record<string, any> | undefined,
    stepPath: string,
): number[] {
    const raw = runShellConfig?.acceptedExitCodes ?? stepConfig?.acceptedExitCodes;
    if (raw === undefined) return [0];
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new WorkflowError('acceptedExitCodes 必须是非空整数数组', 'validation', stepPath);
    }
    if (raw.some((value) => typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
        throw new WorkflowError('acceptedExitCodes 只能包含非负整数', 'validation', stepPath);
    }
    return raw as number[];
}

function extractOutputSchema(definition: Record<string, any>): any | undefined {
    const output = definition.output;
    if (!output || typeof output !== 'object') return undefined;
    if (output.schema && typeof output.schema === 'object') {
        return output.schema.document && typeof output.schema.document === 'object'
            ? output.schema.document
            : output.schema;
    }
    return undefined;
}

function schemaExample(schema: any): unknown {
    if (!schema || typeof schema !== 'object') return null;
    if (Object.prototype.hasOwnProperty.call(schema, 'const')) return schema.const;
    if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
    const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
    if (type === 'object') {
        const result: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(schema.properties || {})) {
            result[key] = schemaExample(child);
        }
        return result;
    }
    if (type === 'array') return [schemaExample(schema.items)];
    if (type === 'string') return 'example';
    if (type === 'integer' || type === 'number') return 1;
    if (type === 'boolean') return true;
    if (type === 'null') return null;
    return null;
}

function strictAgentOutput(raw: string, finishReason: string | null | undefined, schema: any): { value?: unknown; error?: string } {
    if (finishReason === 'length') return { error: '模型输出被 length 截断' };
    if (!raw.trim()) return { error: '模型正文为空；不会使用 reasoning 回填' };
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch (error) {
        return { error: `严格 JSON.parse 失败：${(error as Error).message}；不接受 Markdown 围栏或解释文字` };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { error: 'JSON 根值必须是 object' };
    }
    const issues = validateJsonSchema(value, schema);
    if (issues.length) {
        return { error: `Schema 校验失败：${issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}` };
    }
    return { value };
}


/**
 * 默认步骤执行器：复用现有 AgentTurnEngine / ToolManager / EvaluationAgentService。
 * 不依赖 Electron，可在主进程或 standalone server 中使用。
 */
export class DefaultWorkflowStepExecutor implements WorkflowStepExecutor {
    private agentService: AgentService | null;
    private readonly resolveProvider: NonNullable<DefaultWorkflowStepExecutorOptions['resolveProvider']>;
    private readonly httpAllowPrivate: boolean;
    private readonly httpMaxResponseBytes: number;
    private readonly httpTimeoutMs: number;
    private readonly acquirePermit?: DefaultWorkflowStepExecutorOptions['acquirePermit'];
    private readonly acquireRequestToken?: DefaultWorkflowStepExecutorOptions['acquireRequestToken'];
    private readonly toolExecutor?: WorkflowToolExecutor;

    constructor(options: DefaultWorkflowStepExecutorOptions = {}) {
        this.agentService = options.agentService || null;
        this.resolveProvider = options.resolveProvider || ((userId, root, provider, model) => (
            ProviderConfigResolver.resolveForUser(userId, root, provider, model)
        ));
        this.httpAllowPrivate = options.httpAllowPrivate ?? globalConfig.workflow.httpAllowPrivate;
        this.httpMaxResponseBytes = options.httpMaxResponseBytes ?? globalConfig.workflow.httpMaxResponseBytes;
        this.httpTimeoutMs = options.httpTimeoutMs ?? globalConfig.workflow.httpTimeoutMs;
        this.acquirePermit = options.acquirePermit;
        this.acquireRequestToken = options.acquireRequestToken;
        this.toolExecutor = options.executeTool;
    }

    private getAgentService(): AgentService {
        if (!this.agentService) {
            this.agentService = AgentService.getInstance();
        }
        return this.agentService;
    }

    public async execute(
        kind: WorkflowStepKind,
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult> {
        switch (kind) {
            case 'agent': return this.executeAgent(definition, ctx);
            case 'tool': return this.executeTool(definition, ctx);
            case 'shell': return this.executeShell(definition, ctx);
            case 'http': return this.executeHttp(definition, ctx);
            case 'evaluator': return this.executeEvaluator(definition, ctx);
            case 'approval': return this.executeApproval(definition, ctx);
            default: throw new WorkflowError(`Unsupported workflow step kind: ${String(kind)}`, 'unsupported', ctx.stepPath);
        }
    }

    private async executeAgent(
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult> {
        const withConfig = (definition.with && typeof definition.with === 'object') ? definition.with : {};
        const prompt = withConfig.prompt ?? withConfig.instruction;
        if (typeof prompt !== 'string' || !prompt.trim()) {
            throw new WorkflowError('agent 步骤缺少 with.prompt', 'validation', ctx.stepPath);
        }

        if (withConfig.tools !== undefined
            && (!Array.isArray(withConfig.tools) || withConfig.tools.length > 0)) {
            throw new WorkflowError('call:agent 不执行工具；with.tools 只能省略或为空数组', 'validation', ctx.stepPath);
        }
        const outputSchema = extractOutputSchema(definition);
        if (!outputSchema) {
            throw new WorkflowError('call:agent 必须声明 output.schema', 'validation', ctx.stepPath);
        }
        if (outputSchema.type !== 'object') {
            throw new WorkflowError('call:agent 的 output.schema 根 type 必须是 object', 'validation', ctx.stepPath);
        }

        const agentService = this.getAgentService();
        const resolved = this.resolveProvider(
            ctx.userId,
            ctx.root,
            typeof withConfig.provider === 'string' ? withConfig.provider : ctx.provider,
            typeof withConfig.model === 'string' ? withConfig.model : ctx.model,
        );
        const modelId = resolved.modelId;
        const providerConfig = { ...resolved.providerConfig, enableThinking: true };
        const client = AIProviderFactory.getClient(providerConfig);
        const resolvedEffort = AIProviderFactory.resolveReasoningEffort(
            providerConfig,
            (withConfig.reasoningEffort as any) || ctx.reasoningEffort,
        );
        const effort = resolvedEffort === 'default' ? 'high' : resolvedEffort;
        const thinkingOptions = AIProviderFactory.buildThinkingOptions(
            providerConfig,
            effort,
            buildWorkflowAgentName('agent', ctx.workflowName, ctx.stepPath),
            ctx.root,
        );

        const systemPrompt = await agentService.buildSystemPrompt(
            ctx.userId,
            ctx.locale || 'zh-CN',
            'workflow-step-agent.json',
            ctx.root,
            undefined,
            prompt,
            { toolsAvailable: false },
        );
        const jsonPrompt = [
            prompt,
            '',
            '请只输出一个符合下述 JSON Schema 的 json object，不要输出 Markdown 围栏或任何解释。',
            `JSON Schema: ${JSON.stringify(outputSchema)}`,
            `符合 schema 的示例: ${JSON.stringify(schemaExample(outputSchema))}`,
        ].join('\n');
        const userMessage = { role: 'user', content: jsonPrompt };
        const messages = AIProviderFactory.buildProviderSafeMessages([
            { role: 'system', content: `${systemPrompt}${WORKFLOW_STEP_CONTRACT}` },
            userMessage,
        ], providerConfig);

        let usage: WorkflowUsage | undefined;
        const maxTokens = positiveInteger(withConfig.maxTokens) ?? 8192;
        const releasePermit = this.acquirePermit
            ? await this.acquirePermit('agent', resolved.provider, resolved.modelId, ctx.abortSignal)
            : undefined;
        const logs = trackStepLogs(ctx);
        const requestHooks = buildRequestHooks(ctx, resolved, this.acquireRequestToken);
        let failed = false;

        try {
            let correctionHistory = [...messages];
            let lastOutputError = '';
            for (let outputAttempt = 0; outputAttempt <= 3; outputAttempt++) {
                const turnResult = await AgentTurnEngine.runTurns({
                    client,
                    finalModelId: modelId,
                    activeHistory: correctionHistory,
                    toolsMetadata: [],
                    thinkingOptions,
                    agentService,
                    root: ctx.root,
                    userId: ctx.userId,
                    sessionId: ctx.sessionId,
                    currentTraceId: ctx.traceId,
                    optimizedMessages: [],
                    lastUserMsgRecord: userMessage,
                    prepareMessages: async (history) => history,
                    abortSignal: ctx.abortSignal,
                    ...requestHooks,
                    emit: (chunk) => {
                        if ((chunk?.type === 'stage' || chunk?.type === 'notice')
                            && typeof chunk.content === 'string' && chunk.content.trim()) {
                            logs.write(chunk.content);
                        }
                    },
                    startTimeStamp: Date.now(),
                    totalSteps: 0,
                    provider: providerConfig,
                    skipPersist: true,
                    skipJournal: true,
                    skipTelemetry: true,
                    telemetrySink: (turnUsage) => {
                        usage = mergeUsage(usage, turnUsage);
                        ctx.recordUsage?.(turnUsage);
                    },
                    agentStage: '工作流步骤',
                    runId: ctx.runId,
                    stepPath: ctx.stepPath,
                    singleResponse: {
                        responseFormat: { type: 'json_object' },
                        maxTokens,
                    },
                });

                const raw = turnResult.finalAssistantContent;
                const parsed = strictAgentOutput(raw, turnResult.finishReason, outputSchema);
                if (!parsed.error) return { output: parsed.value, usage };
                lastOutputError = parsed.error;
                if (outputAttempt < 3) {
                    correctionHistory = [
                        ...correctionHistory,
                        { role: 'assistant', content: raw },
                        {
                            role: 'user',
                            content: [
                                '上一次输出未通过 JSON/Schema 校验，请重新只输出完整 JSON object。',
                                `具体 JSON/Schema 错误：${lastOutputError}`,
                            ].join('\n'),
                        },
                    ];
                }
            }
            throw new WorkflowError(
                `agent 步骤初始输出及 3 次纠错均未通过校验：${lastOutputError}`,
                'step',
                ctx.stepPath,
            );
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            try {
                await flushStepLogs(logs, failed);
            } finally {
                releasePermit?.();
            }
        }
    }

    private async executeTool(
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult> {
        const withConfig = (definition.with && typeof definition.with === 'object') ? definition.with : {};
        const requestedToolName = withConfig.tool ?? withConfig.name;
        const toolName = normalizeWorkflowToolName(requestedToolName);
        if (!toolName) {
            throw new WorkflowError('tool 步骤缺少 with.tool', 'validation', ctx.stepPath);
        }
        if (isWorkflowToolForbidden(toolName)) {
            throw new WorkflowError(`workflow 步骤内禁止调用工具: ${toolName}`, 'validation', ctx.stepPath);
        }
        const args = withConfig.args && typeof withConfig.args === 'object' ? withConfig.args : {};

        if (!ctx.sessionId) {
            throw new WorkflowError('tool 步骤缺少真实 Agent sessionId', 'validation', ctx.stepPath);
        }
        const output = this.toolExecutor
            ? await this.toolExecutor({
                toolName,
                args,
                traceId: ctx.traceId,
                userId: ctx.userId,
                workspaceRoot: ctx.root,
                sessionId: ctx.sessionId,
                runId: ctx.runId,
                stepPath: ctx.stepPath,
            }, ctx.abortSignal)
            : await this.getAgentService().toolManager.executeTool(
                ctx.userId,
                toolName,
                args,
                ctx.traceId,
                {
                    workspaceRoot: ctx.root,
                    sessionId: ctx.sessionId,
                    sessionDir: ctx.sessionDir || process.env.AGENT_SESSION_DIR,
                    abortSignal: ctx.abortSignal,
                    runId: ctx.runId,
                    stepPath: ctx.stepPath,
                },
            );
        if (withConfig.allowErrorResult !== true
            && output && typeof output === 'object' && !Array.isArray(output)
            && toolOkFromStatus((output as Record<string, unknown>).status) === false) {
            const result = output as Record<string, unknown>;
            throw new WorkflowError(
                `工具 ${toolName} 执行失败: ${String(result.message || result.error || '未知错误')}`,
                'step',
                ctx.stepPath,
                { toolName, output },
            );
        }
        return { output };
    }

    private async executeShell(
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult> {
        const shellConfig = definition.run?.shell && typeof definition.run.shell === 'object'
            ? definition.run.shell
            : {};
        const command = shellConfig.command ?? definition.with?.command;
        if (typeof command !== 'string' || !command.trim()) {
            throw new WorkflowError('run.shell 步骤缺少 command', 'validation', ctx.stepPath);
        }
        const environment = shellConfig.environment;
        if (environment !== undefined && (!environment || typeof environment !== 'object'
            || Array.isArray(environment)
            || Object.values(environment).some((value) => typeof value !== 'string'))) {
            throw new WorkflowError('run.shell.environment 必须是字符串键值对象', 'validation', ctx.stepPath);
        }

        const timeoutMs = parseDurationMs(definition.timeout?.after)
            ?? parseDurationMs(definition.with?.timeout)
            ?? negativeToUndefined(definition.with?.timeoutMs)
            ?? globalConfig.workflow.defaultStepTimeoutMs;
        const acceptedExitCodes = readAcceptedExitCodes(
            shellConfig,
            definition.with && typeof definition.with === 'object' ? definition.with : undefined,
            ctx.stepPath,
        );

        const result: any = await this.getAgentService().toolManager.executeTool(
            ctx.userId,
            'run_powershell_command',
            {
                command,
                timeout: timeoutMs,
                environment: {
                    ...workflowEnvironment(ctx),
                    ...(environment ?? {}),
                },
            },
            ctx.traceId,
            {
                workspaceRoot: ctx.root,
                sessionId: ctx.sessionId,
                sessionDir: ctx.sessionDir || process.env.AGENT_SESSION_DIR,
                abortSignal: ctx.abortSignal,
                runId: ctx.runId,
                stepPath: ctx.stepPath,
            },
        );

        const status = result?.status;
        const code = result?.code;
        const normalizedCode = code === undefined || code === null || code === ''
            ? undefined
            : Number(code);
        const acceptedCode = normalizedCode !== undefined
            && Number.isInteger(normalizedCode)
            && acceptedExitCodes.includes(normalizedCode);
        if ((status === 'error' && !acceptedCode)
            || (normalizedCode !== undefined && !acceptedCode)) {
            throw new WorkflowError(
                `shell 步骤失败 (code=${String(code ?? 'unknown')}): ${String(result?.stderr || result?.stdout || '').slice(0, 2000)}`,
                'step',
                ctx.stepPath,
            );
        }
        return { output: result };
    }

    private async executeHttp(
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult> {
        const withConfig = (definition.with && typeof definition.with === 'object')
            ? definition.with
            : ((definition.run?.http && typeof definition.run.http === 'object') ? definition.run.http : {});
        const url = withConfig.url;
        if (typeof url !== 'string' || !url.trim()) {
            throw new WorkflowError('http 步骤缺少 with.url', 'validation', ctx.stepPath);
        }
        const headers = (withConfig.headers && typeof withConfig.headers === 'object' && !Array.isArray(withConfig.headers))
            ? withConfig.headers as Record<string, unknown>
            : undefined;
        const timeoutMs = parseDurationMs(withConfig.timeout)
            ?? parseDurationMs(definition.timeout?.after)
            ?? this.httpTimeoutMs;

        const output = await executeWorkflowHttp({
            url: url.trim(),
            method: typeof withConfig.method === 'string' ? withConfig.method : 'GET',
            headers,
            body: withConfig.body,
            failOnError: withConfig.failOnError === true,
            timeoutMs,
            allowPrivate: this.httpAllowPrivate,
            maxResponseBytes: this.httpMaxResponseBytes,
            abortSignal: ctx.abortSignal,
            stepPath: ctx.stepPath,
        });
        return { output };
    }

    private async executeEvaluator(
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult> {
        const withConfig = (definition.with && typeof definition.with === 'object') ? definition.with : {};
        const target = withConfig.target ?? withConfig.input;
        const targetText = typeof target === 'string'
            ? target
            : (target === undefined ? '' : JSON.stringify(target));
        if (!targetText.trim()) {
            throw new WorkflowError('evaluator 步骤缺少 with.target', 'validation', ctx.stepPath);
        }

        const instruction = typeof withConfig.instruction === 'string' && withConfig.instruction.trim()
            ? withConfig.instruction
            : `请评估 workflow「${ctx.workflowName}」步骤「${ctx.stepName}」的产出是否满足要求。`;
        const allowedToolNames = resolveEvaluatorTools(readStringArray(withConfig.tools));

        const resolved = this.resolveProvider(
            ctx.userId,
            ctx.root,
            typeof withConfig.provider === 'string' ? withConfig.provider : ctx.provider,
            typeof withConfig.model === 'string' ? withConfig.model : ctx.model,
        );
        const client = AIProviderFactory.getClient(resolved.providerConfig);
        const effort = AIProviderFactory.resolveReasoningEffort(
            resolved.providerConfig,
            (withConfig.reasoningEffort as any) || ctx.reasoningEffort,
        );
        const thinkingOptions = AIProviderFactory.buildThinkingOptions(
            resolved.providerConfig,
            effort,
            buildWorkflowAgentName('evaluator', ctx.workflowName, ctx.stepPath),
            ctx.root,
        );
        const releasePermit = this.acquirePermit
            ? await this.acquirePermit('evaluator', resolved.provider, resolved.modelId, ctx.abortSignal)
            : undefined;
        const logs = trackStepLogs(ctx);
        const requestHooks = buildRequestHooks(ctx, resolved, this.acquireRequestToken);
        let failed = false;

        try {
            const result = await EvaluationAgentService.getInstance().runEvaluation({
                agentService: this.getAgentService(),
                root: ctx.root,
                userId: ctx.userId,
                traceId: ctx.traceId,
                locale: ctx.locale,
                abortSignal: ctx.abortSignal,
                ...requestHooks,
                telemetrySink: (usage) => ctx.recordUsage?.(usage),
                emit: (chunk) => {
                    if ((chunk?.type === 'stage' || chunk?.type === 'notice')
                        && typeof chunk.content === 'string' && chunk.content.trim()) {
                        logs.write(chunk.content);
                    }
                },
                providerConfig: resolved.providerConfig,
                modelId: resolved.modelId,
                thinkingOptions,
                userInstruction: instruction,
                mainAgentFinalReply: targetText,
                persistReport: false,
                allowedToolNames,
                skipJournal: true,
                skipTelemetry: true,
                maxTurns: globalConfig.workflow.agentStepMaxTurns,
            });

            if (withConfig.requirePass === true && result.decision !== 'goal_achieved') {
                throw new WorkflowError(
                    `evaluator 未通过: ${result.decision}`,
                    'step',
                    ctx.stepPath,
                    { report: result.reportContent },
                );
            }

            return {
                output: {
                    decision: result.decision,
                    report: result.reportContent,
                },
                usage: result.usage || undefined,
            };
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            try {
                await flushStepLogs(logs, failed);
            } finally {
                releasePermit?.();
            }
        }
    }

    private async executeApproval(
        definition: Record<string, any>,
        ctx: WorkflowStepExecutionContext,
    ): Promise<WorkflowStepExecutionResult> {
        const withConfig = (definition.with && typeof definition.with === 'object') ? definition.with : {};
        return {
            approval: {
                stepPath: ctx.stepPath,
                message: typeof withConfig.message === 'string' ? withConfig.message : undefined,
                risk: typeof withConfig.risk === 'string' ? withConfig.risk : undefined,
                requestedAt: Date.now(),
            },
        };
    }
}

function negativeToUndefined(value: unknown): number | undefined {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return Math.floor(parsed);
}
