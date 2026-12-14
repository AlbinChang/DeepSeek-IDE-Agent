import { config as globalConfig } from '@/config/index.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { DuckDbProcessClient } from '@/duckdb/DuckDbProcessClient.js';
import { PgProcessClient } from '@/pg/PgProcessClient.js';
import { EsbTcpProcessClient } from '@/esbtcp/EsbTcpProcessClient.js';
import {
    WorkflowApprovalPause,
    WorkflowBudgetExceededError,
    WorkflowCancelledError,
    WorkflowError,
    WorkflowPersistenceError,
    WorkflowTimeoutError,
    WorkflowUnsupportedError,
} from '@/workflow/errors.js';
import {
    evaluateExpression,
    parseDurationMs,
    resolveDeep,
    resolveTemplate,
    isForbiddenPropertyKey,
    type WorkflowExpressionContext,
} from '@/workflow/expressions.js';
import { WorkflowRegistry } from '@/workflow/WorkflowRegistry.js';
import type { WorkflowRunChannel, WorkflowRunCommit } from '@/workflow/WorkflowRunSession.js';
import type { WorkflowStepExecutor, WorkflowStepKind } from '@/workflow/WorkflowStepExecutor.js';
import type {
    WorkflowApprovalState,
    WorkflowExecutableDefinition,
    WorkflowStepInfo,
    WorkflowUsage,
} from '@/workflow/types.js';
import { clampTimerDelay, isReplayValuePreserved, prepareWorkflowInputs, workflowDefinitionHash } from '@/workflow/engineUtils.js';

const CALLABLE_KINDS = new Set<WorkflowStepKind>(['agent', 'tool', 'shell', 'http', 'evaluator', 'approval']);
const OPERATION_KEYS = ['call', 'run', 'set', 'switch', 'for', 'try', 'fork', 'wait', 'raise'] as const;

export interface WorkflowRunnerOptions {
    session: WorkflowRunChannel;
    definition: WorkflowExecutableDefinition;
    inputs: Record<string, unknown>;
    executor: WorkflowStepExecutor;
    abortSignal: AbortSignal;
    traceId: string;
    userId: string;
    root: string;
    sessionId?: string;
    /** 会话专属目录；与 sessionId 一起构成工具 worker 的唯一作用域。 */
    sessionDir?: string;
    provider?: string;
    model?: string;
    reasoningEffort?: 'default' | 'low' | 'high' | 'max';
    locale?: string;
    /** 恢复时从顶层 do 的第 N 个步骤继续（审批恢复/中断恢复） */
    startIndex?: number;
    initialContext?: Record<string, unknown>;
    /** 顶层步骤完成后回调，用于持久化 crash/审批恢复所需的 checkpoint */
    onCheckpoint?: (checkpoint: { nextStepIndex: number; context: Record<string, unknown> }) => void | Promise<void>;
    /** 顶层 do 的路径前缀；子工作流使用独立前缀避免步骤路径冲突 */
    basePath?: string;
    /** 审批恢复时无需重复执行的已完成步骤。 */
    replayCompletedPaths?: readonly string[];
    /** 子工作流名称栈，用于检测循环引用 */
    workflowStack?: string[];
    /** 当前子工作流嵌套深度 */
    subworkflowDepth?: number;
    maxSubworkflowDepth?: number;
    /** fork/子工作流共享的步骤预算 */
    sharedBudget?: { stepCount: number; totalTokens: number };
    maxTokens?: number;
    /** 共享的启动时间；子工作流继承父 run 的 wall-clock 预算 */
    startedAt?: number;
    definitionHashes?: Record<string, string>;
}

interface SequenceOptions {
    depth: number;
    vars: Record<string, unknown>;
    /** 当前作用域上下文；fork 分支使用独立副本 */
    context: Record<string, unknown>;
    /** 当前作用域的取消信号（父步骤超时/取消会传播到嵌套步骤） */
    signal: AbortSignal;
    topLevelIndex?: number;
}

interface SequenceResult {
    lastOutput?: unknown;
    exited?: boolean;
}

interface ResolvedStepInput {
    field: 'with' | 'run' | 'set';
    value: unknown;
}

export class WorkflowRunner {
    private readonly stepByPath = new Map<string, WorkflowStepInfo>();
    private readonly stepByName = new Map<string, WorkflowStepInfo>();
    private readonly expressionSteps: WorkflowExpressionContext['steps'] = Object.create(null);
    /** fork 各分支独立的表达式 steps 表，避免并发分支同名步骤互相覆盖。 */
    private readonly branchExpressionSteps = new AsyncLocalStorage<WorkflowExpressionContext['steps']>();
    private readonly maskedEnv: Record<string, string | undefined>;
    private readonly contextValues: Record<string, unknown>;
    private readonly budgetState: { stepCount: number; totalTokens: number };
    private readonly maxTokens: number;
    private readonly replayCompletedPaths: ReadonlySet<string>;
    private readonly definitionHashes: Record<string, string>;
    private readonly startedAt: number;
    private readonly maxSteps = globalConfig.workflow.maxSteps;
    private readonly maxWallClockMs = globalConfig.workflow.maxRunDurationMs;
    private readonly defaultStepTimeoutMs = globalConfig.workflow.defaultStepTimeoutMs;
    private readonly maxOutputChars = globalConfig.workflow.maxStepOutputChars;
    private readonly maxForkParallel = globalConfig.workflow.maxForkParallel;

    constructor(private readonly options: WorkflowRunnerOptions) {
        this.maskedEnv = buildMaskedEnv();
        this.contextValues = Object.assign(Object.create(null), options.initialContext || {});
        this.budgetState = options.sharedBudget || {
            stepCount: options.session.snapshot.steps.reduce((total, step) => total + (step.attempts || 0), 0),
            totalTokens: options.session.snapshot.usage?.totalTokens ?? 0,
        };
        this.maxTokens = options.maxTokens ?? globalConfig.workflow.maxTokens;
        this.replayCompletedPaths = new Set(options.replayCompletedPaths);
        this.definitionHashes = options.definitionHashes ?? Object.create(null);
        this.startedAt = options.startedAt ?? Date.now();
        for (const step of options.session.snapshot.steps) {
            this.rememberStep(step);
        }
    }

    public async run(): Promise<SequenceResult> {
        // 整个 run 期间给 DuckDB / PostgreSQL Worker 保活：workflow 的查询步骤之间可能隔很久，
        // 空闲回收会在中途停掉 Worker（下次调用只能冷启动，日志还像报错）。
        const releaseKeepAlive = this.acquireWorkerKeepAlive();
        try {
            return await this.executeSequence(
                this.options.definition.steps,
                this.options.basePath || '/do',
                { depth: 0, vars: {}, context: this.contextValues, signal: this.options.abortSignal },
                this.options.startIndex ?? 0,
            );
        } catch (error) {
            if (error instanceof WorkflowApprovalPause) throw error;
            if (error instanceof WorkflowCancelledError) throw error;
            if (error instanceof WorkflowError) throw error;
            throw new WorkflowError(
                error instanceof Error ? error.message : String(error),
                'step',
                undefined,
                error,
            );
        } finally {
            releaseKeepAlive();
        }
    }

    /** 只有已存在 Worker 会话时才需要保活；取不到工作区就返回空操作。 */
    private acquireWorkerKeepAlive(): () => void {
        const root = this.options.session?.snapshot?.root;
        const sessionId = String(this.options.sessionId || process.env.AGENT_SESSION_ID || '').trim();
        const sessionDir = String(this.options.sessionDir || process.env.AGENT_SESSION_DIR || '').trim();
        if (!root || !sessionId || !sessionDir) return () => undefined;
        const agentScope = { sessionId, sessionDir };
        const releases: (() => void)[] = [];
        try {
            releases.push(DuckDbProcessClient.getInstance().acquireKeepAlive(agentScope, root));
        } catch {
            // ignore
        }
        try {
            releases.push(PgProcessClient.getInstance().acquireKeepAlive(agentScope, root));
        } catch {
            // ignore
        }
        try {
            releases.push(EsbTcpProcessClient.getInstance().acquireKeepAlive(agentScope, root));
        } catch {
            // ignore
        }
        return () => {
            for (const release of releases) {
                try {
                    release();
                } catch {
                    // ignore
                }
            }
        };
    }

    /** 供审批暂停时写入 checkpoint */
    public getContextValues(): Record<string, unknown> {
        return { ...this.contextValues };
    }

    private async executeSequence(
        steps: Record<string, any>[],
        basePath: string,
        options: SequenceOptions,
        startIndex = 0,
    ): Promise<SequenceResult> {
        let lastOutput: unknown;
        for (let index = startIndex; index < steps.length; index++) {
            const entry = steps[index];
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                throw new WorkflowError(`步骤 ${basePath}/${index} 不是对象`, 'validation');
            }
            const names = Object.keys(entry);
            if (names.length === 0) {
                throw new WorkflowError(`步骤 ${basePath}/${index} 缺少名称`, 'validation');
            }
            if (names.length > 1) {
                throw new WorkflowError(
                    `步骤 ${basePath}/${index} 包含多个命名条目: ${names.join(', ')}`,
                    'validation',
                );
            }
            const name = names[0];
            const definition = entry[name];
            if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
                throw new WorkflowError(`步骤 ${basePath}/${index}/${name} 定义无效`, 'validation');
            }

            const stepPath = `${basePath}/${index}/${name}`;
            const topLevelIndex = options.depth === 0 ? index : undefined;
            const isRootStep = options.depth === 0 && basePath === '/do';

            // 步骤级 when：条件为假时跳过步骤，而不是静默当作无条件执行。
            if (definition.when !== undefined) {
                let shouldRun: boolean;
                try {
                    shouldRun = this.evaluateConditionStrict(
                        definition.when,
                        this.buildExpressionContext(options.vars, options.context),
                    );
                } catch (error: any) {
                    const record = this.beginStep(stepPath, name);
                    record.status = 'failed';
                    record.finishedAt = Date.now();
                    record.error = `when 条件求值失败: ${error?.message || String(error)}`;
                    this.rememberStep(record);
                    await this.commitState({
                        steps: [record],
                        events: [{
                            type: 'step.failed',
                            data: {
                                path: stepPath,
                                id: name,
                                error: record.error,
                            },
                        }],
                    });
                    throw new WorkflowError(record.error, 'step', stepPath, error);
                }
                if (!shouldRun) {
                    await this.recordSkippedStep(stepPath, name, definition.when);
                    if (options.depth === 0 && this.options.onCheckpoint) {
                        await this.options.onCheckpoint({
                            nextStepIndex: index + 1,
                            context: { ...options.context },
                        });
                    }
                    continue;
                }
            }

            const startingContext = isRootStep && this.isContainerStep(definition)
                ? structuredClone(options.context)
                : undefined;
            let result: { output?: unknown; exited?: boolean };
            try {
                result = await this.executeStep(definition, {
                    stepPath,
                    name,
                    depth: options.depth,
                    vars: options.vars,
                    context: options.context,
                    signal: options.signal,
                    topLevelIndex,
                });
            } catch (error) {
                if (isRootStep && error instanceof WorkflowApprovalPause) {
                    const nested = error.approval.stepPath !== stepPath;
                    throw new WorkflowApprovalPause(
                        error.approval,
                        index,
                        nested,
                        nested ? startingContext : undefined,
                        { ...this.definitionHashes },
                    );
                }
                throw error;
            }
            lastOutput = result.output;
            if (result.exited) {
                return { lastOutput, exited: true };
            }
            if (options.depth === 0 && this.options.onCheckpoint) {
                await this.options.onCheckpoint({
                    nextStepIndex: index + 1,
                    context: { ...options.context },
                });
            }
        }
        return { lastOutput };
    }

    private isContainerStep(definition: Record<string, any>): boolean {
        return definition.switch !== undefined
            || definition.for !== undefined
            || definition.try !== undefined
            || definition.fork !== undefined
            || definition.call === 'workflow'
            || definition.run?.workflow !== undefined;
    }

    private async executeStep(
        definition: Record<string, any>,
        step: {
            stepPath: string;
            name: string;
            depth: number;
            vars: Record<string, unknown>;
            context: Record<string, unknown>;
            signal: AbortSignal;
            topLevelIndex?: number;
        },
    ): Promise<{ output?: unknown; exited?: boolean; tolerated?: boolean }> {
        const previous = this.stepByPath.get(step.stepPath);
        const isContainer = this.isContainerStep(definition);
        if (this.replayCompletedPaths.has(step.stepPath)
            && previous?.status === 'succeeded' && !isContainer) {
            if (previous.replayOutputUnavailable) {
                throw new WorkflowError(
                    `步骤 ${step.stepPath} 的输出已被脱敏或截断，无法安全恢复`,
                    'step',
                    step.stepPath,
                );
            }
            if (definition.set !== undefined && previous.output
                && typeof previous.output === 'object' && !Array.isArray(previous.output)) {
                for (const [key, value] of Object.entries(previous.output)) {
                    if (!isForbiddenPropertyKey(key)) step.context[key] = value;
                }
            }
            this.rememberStep(previous);
            return { output: previous.output, exited: definition.then === 'exit' };
        }
        // continueOnError 的失败也已完成：恢复审批时必须复用错误结果，
        // 而不是再次执行可能产生副作用的步骤。
        if (this.replayCompletedPaths.has(step.stepPath)
            && previous?.status === 'failed' && previous.tolerated === true && !isContainer) {
            this.rememberStep(previous);
            return { output: previous.output, exited: definition.then === 'exit', tolerated: true };
        }
        this.assertBudget(step.stepPath);
        const expressionContext = this.buildExpressionContext(step.vars, step.context);
        const timeoutMs = parseDurationMs(definition.timeout?.after) ?? this.defaultStepTimeoutMs;
        const record = this.beginStep(step.stepPath, step.name);

        try {
            const resolvedInput = this.resolveStepInput(definition, expressionContext);
            if (resolvedInput) {
                record.input = this.sanitizeStepInput(resolvedInput.value);
                if (!isReplayValuePreserved(resolvedInput.value, record.input)) {
                    record.replayOutputUnavailable = true;
                }
            }
            this.rememberStep(record);
            await this.commitState({
                patch: { currentTask: step.stepPath },
                steps: [record],
                events: [{
                    type: 'step.started',
                    data: {
                        path: step.stepPath,
                        id: step.name,
                        attempts: record.attempts,
                    },
                }],
            });

            const result = await this.withTimeout(
                (signal) => this.executeKind(definition, {
                    ...step,
                    signal,
                    expressionContext,
                    resolvedInput,
                }),
                timeoutMs,
                step.signal,
                step.stepPath,
                isContainer,
            );

            if (result.approval) {
                record.status = 'waiting_approval';
                record.finishedAt = Date.now();
                this.rememberStep(record);
                await this.options.session.upsertStep(record);
                throw new WorkflowApprovalPause(result.approval, step.topLevelIndex ?? -1);
            }

            record.status = 'succeeded';
            record.finishedAt = Date.now();
            record.output = this.options.session.sanitizeOutput(result.output);
            if (!isReplayValuePreserved(result.output, record.output)) {
                record.replayOutputUnavailable = true;
            }
            record.outputPreview = this.options.session.previewOutput(result.output);
            if (result.usage) {
                record.usage = result.usage;
            }
            this.rememberStep(record, result.output);
            await this.commitState({
                steps: [record],
                events: [{
                    type: 'step.output',
                    data: {
                        path: step.stepPath,
                        id: step.name,
                        preview: truncate(record.outputPreview || '', 500),
                    },
                }],
            });

            return {
                output: result.output,
                exited: definition.then === 'exit',
            };
        } catch (error: any) {
            if (error instanceof WorkflowPersistenceError) throw error;
            if (error instanceof WorkflowApprovalPause) {
                if (error.approval.stepPath !== step.stepPath) {
                    record.status = 'waiting_approval';
                    this.rememberStep(record);
                    await this.options.session.upsertStep(record);
                }
                throw error;
            }
            const cancelled = error instanceof WorkflowCancelledError
                || step.signal.aborted;
            record.status = cancelled ? 'cancelled' : 'failed';
            record.finishedAt = Date.now();
            record.error = error?.message || String(error);

            // continueOnError 只容忍普通步骤错误/超时；取消、审批、预算、
            // 持久化、校验和未实现错误仍然中止整个 workflow，避免静默吞掉
            // 配置错误或资源问题。
            const tolerated = !cancelled
                && definition.continueOnError === true
                && this.isTolerableStepError(error);
            if (tolerated) {
                const errorPayload = {
                    error: {
                        message: record.error,
                        type: error instanceof WorkflowError ? error.type : 'step',
                    },
                };
                record.tolerated = true;
                record.output = this.options.session.sanitizeOutput(errorPayload);
                record.outputPreview = this.options.session.previewOutput(errorPayload);
            }

            this.rememberStep(record);
            await this.commitState({
                steps: [record],
                events: [{
                    type: tolerated
                        ? 'step.tolerated'
                        : cancelled ? 'step.cancelled' : 'step.failed',
                    data: {
                        path: step.stepPath,
                        id: step.name,
                        error: record.error,
                        ...(tolerated ? { tolerated: true } : {}),
                    },
                }],
            });
            if (tolerated) {
                return {
                    output: record.output,
                    exited: definition.then === 'exit',
                    tolerated: true,
                };
            }
            throw error;
        }
    }

    private async executeKind(
        definition: Record<string, any>,
        step: {
            stepPath: string;
            name: string;
            depth: number;
            vars: Record<string, unknown>;
            context: Record<string, unknown>;
            signal: AbortSignal;
            expressionContext: WorkflowExpressionContext;
            resolvedInput?: ResolvedStepInput;
        },
    ): Promise<{ output?: unknown; usage?: WorkflowUsage; approval?: WorkflowApprovalState }> {
        const operations = OPERATION_KEYS.filter((key) => definition[key] !== undefined);
        if (operations.length > 1) {
            throw new WorkflowError(
                `step_multiple_operations: 步骤包含多个操作字段: ${operations.join(', ')}`,
                'validation',
                step.stepPath,
            );
        }

        const call = definition.call;
        if (typeof call === 'string') {
            if (call === 'workflow') {
                return this.executeSubworkflow(definition, step);
            }
            const kind = call as WorkflowStepKind;
            if (!CALLABLE_KINDS.has(kind)) {
                throw new WorkflowUnsupportedError(`不支持的 call: ${call}`, step.stepPath);
            }
            return this.executeCallable(kind, definition, step);
        }

        if (definition.run !== undefined) {
            if (definition.run?.shell !== undefined) {
                return this.executeCallable('shell', definition, step);
            }
            if (definition.run?.http !== undefined) {
                return this.executeCallable('http', definition, step);
            }
            if (definition.run?.workflow !== undefined) {
                return this.executeSubworkflow(definition, step);
            }
            throw new WorkflowUnsupportedError(
                '仅支持 run.shell / run.http / run.workflow；run.script/run.container 尚未启用',
                step.stepPath,
            );
        }

        if (definition.set !== undefined) {
            const resolved = step.resolvedInput?.field === 'set'
                ? step.resolvedInput.value
                : resolveDeep(definition.set, step.expressionContext);
            if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
                for (const [key, value] of Object.entries(resolved as Record<string, unknown>)) {
                    if (isForbiddenPropertyKey(key)) continue;
                    step.context[key] = value;
                }
            }
            return { output: resolved };
        }

        if (definition.switch !== undefined) {
            return this.executeSwitch(definition, step);
        }

        if (definition.for !== undefined) {
            return this.executeFor(definition, step);
        }

        if (definition.try !== undefined) {
            return this.executeTry(definition, step);
        }

        if (definition.fork !== undefined) {
            return this.executeFork(definition, step);
        }

        if (definition.wait !== undefined) {
            const waitValue = typeof definition.wait === 'object' && definition.wait !== null
                ? (definition.wait.duration ?? definition.wait)
                : definition.wait;
            const durationMs = parseDurationMs(resolveDeep(waitValue, step.expressionContext));
            if (durationMs === undefined) {
                throw new WorkflowError('wait 步骤缺少有效时长', 'validation', step.stepPath);
            }
            await this.sleep(durationMs, step.signal);
            return { output: { waitedMs: durationMs } };
        }

        if (definition.raise !== undefined) {
            const raise = resolveDeep(definition.raise, step.expressionContext);
            const message = typeof raise === 'string'
                ? raise
                : (raise?.error?.message || raise?.message || 'Workflow raised an error');
            const type = typeof raise === 'object' && raise?.error?.type
                ? String(raise.error.type).split('/').pop()
                : undefined;
            throw new WorkflowError(String(message), type === 'timeout' ? 'timeout' : 'step', step.stepPath, raise);
        }

        if (definition.emit !== undefined || definition.listen !== undefined) {
            // 明确失败而不是静默跳过，避免流程作者误以为事件已经投递/收到
            throw new WorkflowUnsupportedError(
                'emit/listen 事件步骤尚未实现，请改用 http/tool/shell 步骤',
                step.stepPath,
            );
        }

        throw new WorkflowUnsupportedError('无法识别的步骤类型', step.stepPath);
    }

    private async executeCallable(
        kind: WorkflowStepKind,
        definition: Record<string, any>,
        step: {
            stepPath: string;
            name: string;
            signal: AbortSignal;
            context: Record<string, unknown>;
            expressionContext: WorkflowExpressionContext;
            resolvedInput?: ResolvedStepInput;
        },
    ): Promise<{ output?: unknown; usage?: WorkflowUsage; approval?: WorkflowApprovalState }> {
        const resolvedDefinition = this.resolveCallableDefinition(
            kind,
            definition,
            step.expressionContext,
            step.resolvedInput,
        );
        let reported = false;
        let stepFailed = false;
        let usageFailure: unknown;
        let usageFailed = false;
        let usageWrites = Promise.resolve();
        const recordUsage = (usage: WorkflowUsage) => {
            if (step.signal.aborted) return;
            reported = true;
            this.budgetState.totalTokens += usage.totalTokens;
            usageWrites = usageWrites.then(() => this.options.session.addUsage(usage)).catch((error: unknown) => {
                if (!usageFailed) usageFailure = error;
                usageFailed = true;
            });
        };
        const checkTokenBudget = () => {
            if (this.maxTokens > 0 && this.budgetState.totalTokens >= this.maxTokens) {
                throw new WorkflowBudgetExceededError(
                    `工作流 token 预算已用尽 (${this.budgetState.totalTokens}/${this.maxTokens})`,
                    step.stepPath,
                );
            }
        };
        const verifyTokenBudget = () => {
            if (this.maxTokens > 0 && this.budgetState.totalTokens > this.maxTokens) {
                throw new WorkflowBudgetExceededError(
                    `工作流 token 预算已超限 (${this.budgetState.totalTokens}/${this.maxTokens})`,
                    step.stepPath,
                );
            }
        };
        try {
            const result = await this.options.executor.execute(kind, resolvedDefinition, {
                runId: this.options.session.runId,
                traceId: this.options.traceId,
                userId: this.options.userId,
                root: this.options.root,
                sessionId: this.options.sessionId,
                sessionDir: this.options.sessionDir || process.env.AGENT_SESSION_DIR,
                workflowName: this.options.definition.summary.name,
                stepPath: step.stepPath,
                stepName: step.name,
                abortSignal: step.signal,
                inputs: this.options.inputs,
                context: { ...step.context },
                provider: this.options.provider,
                model: this.options.model,
                reasoningEffort: this.options.reasoningEffort,
                locale: this.options.locale,
                checkTokenBudget,
                verifyTokenBudget,
                recordUsage,
                requireTokenUsage: this.maxTokens > 0,
                log: async (message, data) => {
                    if (step.signal.aborted) throw new WorkflowCancelledError('Workflow cancelled', step.stepPath);
                    await this.options.session.emit('step.log', {
                        path: step.stepPath,
                        message,
                        ...(data || {}),
                    });
                },
            });
            if (!reported && result.usage) recordUsage(result.usage);
            return result;
        } catch (error) {
            stepFailed = true;
            throw error;
        } finally {
            await usageWrites;
            // 已失败时保留原始错误，不用用量写入错误覆盖它（finally 中抛错会替换原异常）
            if (usageFailed && !stepFailed) throw usageFailure;
            if (!step.signal.aborted && !stepFailed) verifyTokenBudget();
        }
    }

    private resolveCallableDefinition(
        kind: WorkflowStepKind,
        definition: Record<string, any>,
        ctx: WorkflowExpressionContext,
        resolvedInput?: ResolvedStepInput,
    ): Record<string, any> {
        const clone: Record<string, any> = { ...definition };
        if (definition.with !== undefined) {
            clone.with = resolvedInput?.field === 'with'
                ? resolvedInput.value
                : resolveDeep(definition.with, ctx);
        }
        if (definition.run !== undefined) {
            clone.run = resolvedInput?.field === 'run'
                ? resolvedInput.value
                : resolveDeep(definition.run, ctx);
        }
        if (definition.output !== undefined) {
            clone.output = resolveDeep(definition.output, ctx);
        }
        if (definition.timeout !== undefined) {
            clone.timeout = resolveDeep(definition.timeout, ctx);
        }
        return clone;
    }

    private async executeSwitch(
        definition: Record<string, any>,
        step: {
            stepPath: string;
            depth: number;
            vars: Record<string, unknown>;
            context: Record<string, unknown>;
            signal: AbortSignal;
            expressionContext: WorkflowExpressionContext;
        },
    ): Promise<{ output?: unknown }> {
        const rawCases = Array.isArray(definition.switch)
            ? definition.switch
            : (Array.isArray(definition.switch?.cases) ? definition.switch.cases : []);
        let defaultCase: any;

        for (let caseIndex = 0; caseIndex < rawCases.length; caseIndex++) {
            const entry = rawCases[caseIndex];
            if (!entry || typeof entry !== 'object') continue;
            if (entry.default !== undefined) {
                defaultCase = entry.default;
                continue;
            }
            if (entry.when === undefined) continue;
            const condition = this.evaluateConditionStrict(entry.when, step.expressionContext);
            if (!condition) continue;
            const doSteps = Array.isArray(entry.do) ? entry.do : [];
            const result = await this.executeSequence(
                doSteps,
                `${step.stepPath}/case-${caseIndex}/do`,
                { depth: step.depth + 1, vars: step.vars, context: step.context, signal: step.signal },
            );
            return { output: result.lastOutput };
        }

        if (defaultCase) {
            const doSteps = Array.isArray(defaultCase)
                ? defaultCase
                : (Array.isArray(defaultCase.do) ? defaultCase.do : []);
            const result = await this.executeSequence(
                doSteps,
                `${step.stepPath}/default/do`,
                { depth: step.depth + 1, vars: step.vars, context: step.context, signal: step.signal },
            );
            return { output: result.lastOutput };
        }

        return { output: undefined };
    }

    private async executeFor(
        definition: Record<string, any>,
        step: {
            stepPath: string;
            depth: number;
            vars: Record<string, unknown>;
            context: Record<string, unknown>;
            signal: AbortSignal;
            expressionContext: WorkflowExpressionContext;
        },
    ): Promise<{ output?: unknown }> {
        const forConfig = (definition.for && typeof definition.for === 'object') ? definition.for : {};
        const each = typeof forConfig.each === 'string' ? forConfig.each : 'item';
        const at = typeof forConfig.at === 'string' ? forConfig.at : 'index';
        const rawCollection = resolveDeep(forConfig.in, step.expressionContext);
        const collection = normalizeCollection(rawCollection);
        const doSteps = Array.isArray(definition.do) ? definition.do : [];
        const outputs: unknown[] = [];
        const whileExpression = forConfig.while ?? definition.while;

        for (let index = 0; index < collection.length; index++) {
            if (step.signal.aborted) throw new WorkflowCancelledError('Workflow cancelled', step.stepPath);
            const vars = { ...step.vars, [each]: collection[index], [at]: index };
            if (whileExpression !== undefined) {
                const condition = this.evaluateConditionStrict(whileExpression, this.buildExpressionContext(vars, step.context));
                if (!condition) break;
            }
            const result = await this.executeSequence(
                doSteps,
                `${step.stepPath}/iter-${index}/do`,
                { depth: step.depth + 1, vars, context: step.context, signal: step.signal },
            );
            outputs.push(result.lastOutput);
            if (result.exited) break;
        }

        return { output: outputs };
    }

    private async executeTry(
        definition: Record<string, any>,
        step: {
            stepPath: string;
            depth: number;
            vars: Record<string, unknown>;
            context: Record<string, unknown>;
            signal: AbortSignal;
            expressionContext: WorkflowExpressionContext;
        },
    ): Promise<{ output?: unknown }> {
        const trySteps = Array.isArray(definition.try)
            ? definition.try
            : (Array.isArray(definition.try?.do) ? definition.try.do : []);
        const catchConfig = (definition.catch && typeof definition.catch === 'object') ? definition.catch : undefined;
        const catchSteps = Array.isArray(catchConfig?.do)
            ? catchConfig.do
            : (Array.isArray(catchConfig) ? catchConfig : []);
        const retryLimit = Math.max(0, Number(
            catchConfig?.retry?.limit?.attempt?.count
            ?? catchConfig?.retry?.limit?.attempt
            ?? catchConfig?.retry?.limit?.count
            ?? 0,
        ) || 0);
        const retryDelay = parseDurationMs(catchConfig?.retry?.delay) ?? 1000;
        const exponential = Boolean(catchConfig?.retry?.backoff?.exponential);
        const errorFilter = catchConfig?.errors?.with?.type;

        // 审批发生在 catch.do 内时，恢复只能继续 catch，不能重新进入 try。
        // completedPaths 已包含审批前完成的 catch 步骤和刚批准的审批步骤。
        const catchBase = `${step.stepPath}/catch`;
        const catchAlreadyStarted = [...this.replayCompletedPaths].some((path) => path.startsWith(`${catchBase}/`));
        if (catchAlreadyStarted) {
            const tryBase = `${step.stepPath}/try/`;
            const failedTryStep = [...this.stepByPath.values()]
                .filter((record) => record.path.startsWith(tryBase) && record.status === 'failed')
                .sort((left, right) => (left.finishedAt || 0) - (right.finishedAt || 0))
                .at(-1);
            const result = await this.executeSequence(
                catchSteps,
                catchBase,
                {
                    depth: step.depth + 1,
                    vars: {
                        ...step.vars,
                        error: {
                            message: failedTryStep?.error || 'try step failed',
                            type: 'step',
                        },
                    },
                    context: step.context,
                    signal: step.signal,
                },
            );
            return { output: result.lastOutput };
        }

        let lastError: any;
        for (let attempt = 0; attempt <= retryLimit; attempt++) {
            try {
                const result = await this.executeSequence(
                    trySteps,
                    `${step.stepPath}/try`,
                    { depth: step.depth + 1, vars: step.vars, context: step.context, signal: step.signal },
                );
                return { output: result.lastOutput };
            } catch (error: any) {
                if (error instanceof WorkflowApprovalPause || error instanceof WorkflowCancelledError) throw error;
                if (error instanceof WorkflowBudgetExceededError || error instanceof WorkflowPersistenceError) throw error;
                if (!this.matchesErrorFilter(error, errorFilter)) throw error;
                lastError = error;
                if (attempt >= retryLimit) break;
                await this.options.session.emit('step.retried', {
                    path: step.stepPath,
                    attempt: attempt + 1,
                    error: error?.message || String(error),
                });
                const delay = exponential ? retryDelay * Math.pow(2, attempt) : retryDelay;
                await this.sleep(delay, step.signal);
            }
        }

        if (catchSteps.length > 0) {
            const vars = {
                ...step.vars,
                error: {
                    message: lastError?.message || String(lastError),
                    type: lastError?.type || 'step',
                },
            };
            const result = await this.executeSequence(
                catchSteps,
                `${step.stepPath}/catch`,
                { depth: step.depth + 1, vars, context: step.context, signal: step.signal },
            );
            return { output: result.lastOutput };
        }

        throw lastError;
    }

    private async executeFork(
        definition: Record<string, any>,
        step: {
            stepPath: string;
            depth: number;
            vars: Record<string, unknown>;
            context: Record<string, unknown>;
            signal: AbortSignal;
        },
    ): Promise<{ output?: unknown }> {
        const forkConfig = (definition.fork && typeof definition.fork === 'object' && !Array.isArray(definition.fork))
            ? definition.fork
            : {};
        const rawBranches: unknown[] = Array.isArray(definition.fork)
            ? definition.fork
            : (Array.isArray(forkConfig.branches) ? forkConfig.branches : []);
        if (rawBranches.length === 0) {
            throw new WorkflowError('fork 缺少 branches', 'validation', step.stepPath);
        }
        const compete = forkConfig.compete === true;
        const baseline = structuredClone(step.context);
        const branches = rawBranches.map((branch: unknown, index: number) => {
            const record = (branch && typeof branch === 'object' && !Array.isArray(branch))
                ? branch as Record<string, any>
                : undefined;
            const branchSteps = Array.isArray(branch)
                ? branch
                : (Array.isArray(record?.do) ? record.do : [branch]);
            return {
                index,
                steps: branchSteps as Record<string, any>[],
                context: Object.assign(Object.create(null), structuredClone(baseline)),
                controller: new AbortController(),
            };
        });

        const onParentAbort = () => {
            for (const branch of branches) {
                if (!branch.controller.signal.aborted) {
                    branch.controller.abort(step.signal.reason
                        || new WorkflowCancelledError('Workflow cancelled', step.stepPath));
                }
            }
        };
        if (step.signal.aborted) onParentAbort();
        else step.signal.addEventListener('abort', onParentAbort, { once: true });

        try {
            let winnerIndex: number | undefined;
            const maxParallel = Math.max(1, this.maxForkParallel);
            let branchRunning = 0;
            const waitingBranches: Array<() => void> = [];
            const acquireSlot = () => new Promise<void>((resolve) => {
                if (branchRunning < maxParallel) {
                    branchRunning++;
                    resolve();
                    return;
                }
                waitingBranches.push(resolve);
            });
            const releaseSlot = () => {
                const next = waitingBranches.shift();
                // 把槽位直接移交给下一个等待分支，保持 branchRunning 不变
                if (next) next();
                else branchRunning--;
            };
            const outcomes = await new Promise<Array<
                | { status: 'fulfilled'; index: number; output: unknown; branch: typeof branches[number] }
                | { status: 'rejected'; index: number; reason: unknown }
            >>((resolve) => {
                const results: Array<any> = [];
                for (const branch of branches) {
                    void (async () => {
                        await acquireSlot();
const branchSteps = Object.create(null) as WorkflowExpressionContext['steps'];
                        try {
                            if (branch.controller.signal.aborted) {
                                throw branch.controller.signal.reason
                                    || new WorkflowCancelledError('Workflow cancelled', step.stepPath);
                            }
                            return await this.branchExpressionSteps.run(branchSteps, () => this.executeSequence(
                                branch.steps,
                                `${step.stepPath}/branch-${branch.index}/do`,
                                {
                                    depth: step.depth + 1,
                                    vars: { ...step.vars },
                                    context: branch.context,
                                    signal: branch.controller.signal,
                                },
                            ));
                        } finally {
                            // 分支结束后按旧语义合并回主表，保留下游对分支内步骤的可见性。
                            Object.assign(this.expressionSteps, branchSteps);
                            releaseSlot();
                        }
                    })().then(
                        (value) => {
                            results.push({
                                status: 'fulfilled',
                                index: branch.index,
                                output: value.lastOutput,
                                branch,
                            });
                            if (winnerIndex === undefined && compete) {
                                winnerIndex = branch.index;
                                for (const other of branches) {
                                    if (other.index !== branch.index && !other.controller.signal.aborted) {
                                        other.controller.abort(new WorkflowCancelledError(
                                            'fork.compete 其他分支已完成',
                                            step.stepPath,
                                        ));
                                    }
                                }
                            }
                        },
                        (reason) => {
                            results.push({ status: 'rejected', index: branch.index, reason });
                        },
                    ).finally(() => {
                        if (results.length === branches.length) resolve(results as any);
                    });
                }
                if (branches.length === 0) resolve([]);
            });

            if (step.signal.aborted) {
                throw step.signal.reason || new WorkflowCancelledError('Workflow cancelled', step.stepPath);
            }

            outcomes.sort((left, right) => left.index - right.index);

            const persistenceFailure = outcomes.find(
                (entry) => entry.status === 'rejected' && entry.reason instanceof WorkflowPersistenceError,
            );
            if (persistenceFailure?.status === 'rejected') throw persistenceFailure.reason;

            if (compete) {
                const winner = outcomes.find((entry) => entry.status === 'fulfilled' && entry.index === winnerIndex);
                if (!winner || winner.status !== 'fulfilled') {
                    const failed = outcomes.find((entry) => entry.status === 'rejected');
                    const reason = failed && failed.status === 'rejected' ? failed.reason : undefined;
                    throw reason instanceof Error
                        ? reason
                        : new WorkflowError('fork 所有分支均失败', 'step', step.stepPath);
                }
                this.mergeBranchChanges(step.context, baseline, winner.branch.context);
                return { output: winner.output };
            }

            const failure = outcomes.find((entry) => entry.status === 'rejected'
                && !(entry.reason instanceof WorkflowApprovalPause))
                ?? outcomes.find((entry) => entry.status === 'rejected');
            if (failure && failure.status === 'rejected') {
                throw failure.reason instanceof Error
                    ? failure.reason
                    : new WorkflowError(String(failure.reason), 'step', step.stepPath);
            }

            const outputs: unknown[] = [];
            for (const entry of outcomes) {
                if (entry.status !== 'fulfilled') continue;
                outputs.push(entry.output);
                // 分支内 set 的结果按声明顺序合并回父上下文
                this.mergeBranchChanges(step.context, baseline, entry.branch.context);
            }
            return { output: outputs };
        } finally {
            step.signal.removeEventListener('abort', onParentAbort);
        }
    }

    private mergeBranchChanges(
        target: Record<string, unknown>,
        baseline: Record<string, unknown>,
        branch: Record<string, unknown>,
    ): void {
        for (const [key, value] of Object.entries(branch)) {
            if (!isForbiddenPropertyKey(key) && !isDeepStrictEqual(value, baseline[key])) {
                target[key] = value;
            }
        }
    }

    private async executeSubworkflow(
        definition: Record<string, any>,
        step: {
            stepPath: string;
            name: string;
            context: Record<string, unknown>;
            signal: AbortSignal;
            expressionContext: WorkflowExpressionContext;
            resolvedInput?: ResolvedStepInput;
        },
    ): Promise<{ output?: unknown }> {
        const resolvedDefinition = this.resolveCallableDefinition(
            'agent',
            definition,
            step.expressionContext,
            step.resolvedInput,
        );
        const source = resolvedDefinition.run?.workflow ?? resolvedDefinition.with;
        let target: string | undefined;
        let rawInputs: unknown;
        if (typeof source === 'string') {
            target = source;
        } else if (source && typeof source === 'object') {
            const record = source as Record<string, unknown>;
            if (typeof record.name === 'string') target = record.name;
            else if (typeof record.workflow === 'string') target = record.workflow;
            else if (typeof record.path === 'string') target = record.path;
            rawInputs = record.inputs ?? record.input;
        }
        if (rawInputs === undefined && resolvedDefinition.with && typeof resolvedDefinition.with === 'object') {
            const withConfig = resolvedDefinition.with as Record<string, unknown>;
            rawInputs = withConfig.inputs ?? withConfig.input;
        }
        if (!target || !target.trim()) {
            throw new WorkflowError('子工作流步骤缺少 name', 'validation', step.stepPath);
        }

        const stack = this.options.workflowStack || [
            this.options.definition.summary.name,
            this.options.definition.summary.path,
        ].filter(Boolean);
        const depth = this.options.subworkflowDepth || 0;
        const maxDepth = this.options.maxSubworkflowDepth ?? globalConfig.workflow.maxSubworkflowDepth;
        if (depth >= maxDepth) {
            throw new WorkflowError(
                `子工作流嵌套超过上限 ${maxDepth}`,
                'validation',
                step.stepPath,
            );
        }

        const registry = new WorkflowRegistry(this.options.root);
        const nestedDefinition = await registry.loadDefinition(target.trim());
        if (!nestedDefinition) {
            throw new WorkflowError(`子工作流不存在: ${target}`, 'validation', step.stepPath);
        }
        if (!nestedDefinition.validation.ok) {
            throw new WorkflowError(
                `子工作流校验失败: ${target}`,
                'validation',
                step.stepPath,
                nestedDefinition.validation.issues,
            );
        }
        this.definitionHashes[nestedDefinition.summary.path] = workflowDefinitionHash(nestedDefinition.yaml);
        if (stack.includes(nestedDefinition.summary.name)
            || stack.includes(nestedDefinition.summary.path)) {
            throw new WorkflowError(
                `检测到循环子工作流: ${[...stack, nestedDefinition.summary.name].join(' -> ')}`,
                'validation',
                step.stepPath,
            );
        }

        const prepared = prepareWorkflowInputs(
            nestedDefinition,
            rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs)
                ? rawInputs as Record<string, unknown>
                : {},
        );
        if (!prepared.ok) {
            throw new WorkflowError(prepared.error, 'validation', step.stepPath);
        }

        const nestedRunner = new WorkflowRunner({
            session: this.options.session,
            definition: nestedDefinition,
            inputs: prepared.inputs,
            executor: this.options.executor,
            abortSignal: step.signal,
            // traceId 同时用于 run.tool 鉴权，必须在整个子工作流树中保持 wf-<runId>。
            // 子工作流身份已经由 stepPath/basePath 表达，不能改写鉴权标识。
            traceId: this.options.traceId,
            userId: this.options.userId,
            root: this.options.root,
            sessionId: this.options.sessionId,
            sessionDir: this.options.sessionDir,
            provider: this.options.provider,
            model: this.options.model,
            reasoningEffort: this.options.reasoningEffort,
            locale: this.options.locale,
            basePath: `${step.stepPath}/subworkflow/do`,
            replayCompletedPaths: this.options.replayCompletedPaths,
            workflowStack: [
                ...stack,
                nestedDefinition.summary.name,
                nestedDefinition.summary.path,
            ].filter(Boolean),
            subworkflowDepth: depth + 1,
            maxSubworkflowDepth: maxDepth,
            sharedBudget: this.budgetState,
            maxTokens: this.maxTokens,
            startedAt: this.startedAt,
            definitionHashes: this.definitionHashes,
        });
        const result = await nestedRunner.run();
        return { output: result.lastOutput };
    }

    /**
     * 条件表达式使用严格模式：表达式写错时必须失败，而不是把原始字符串
     * 当成 truthy 继续执行。适用于步骤级 when、switch case 与 for.while。
     */
    private evaluateConditionStrict(value: unknown, ctx: WorkflowExpressionContext): boolean {
        return this.evaluateConditionValue(value, ctx, true);
    }

    private evaluateConditionValue(
        value: unknown,
        ctx: WorkflowExpressionContext,
        strict: boolean,
    ): boolean {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return value !== 0;
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (!trimmed) return false;
            if (trimmed.includes('${')) {
                if (strict && trimmed.lastIndexOf('${') > trimmed.lastIndexOf('}')) {
                    throw new WorkflowError('条件表达式缺少结束 }', 'validation');
                }
                return Boolean(resolveTemplate(trimmed, ctx));
            }
            try {
                return Boolean(evaluateExpression(trimmed, ctx));
            } catch (error) {
                if (strict) throw error;
                return Boolean(trimmed);
            }
        }
        if (value === undefined || value === null) return false;
        if (strict && typeof value === 'object') {
            throw new WorkflowError('条件必须是布尔值、数字或表达式字符串', 'validation');
        }
        return Boolean(value);
    }

    private isTolerableStepError(error: unknown): boolean {
        if (error instanceof WorkflowApprovalPause
            || error instanceof WorkflowCancelledError
            || error instanceof WorkflowBudgetExceededError
            || error instanceof WorkflowPersistenceError
            || error instanceof WorkflowUnsupportedError) {
            return false;
        }
        if (error instanceof WorkflowError) {
            return error.type === 'step' || error.type === 'timeout';
        }
        return true;
    }

    private async recordSkippedStep(
        stepPath: string,
        name: string,
        when: unknown,
    ): Promise<void> {
        const now = Date.now();
        const record: WorkflowStepInfo = {
            path: stepPath,
            name,
            status: 'skipped',
            attempts: 0,
            startedAt: now,
            finishedAt: now,
            ...(when !== undefined ? { skipReason: truncate(String(when), 500) } : {}),
        };
        this.rememberStep(record);
        await this.commitState({
            steps: [record],
            events: [{
                type: 'step.skipped',
                data: {
                    path: stepPath,
                    id: name,
                    reason: record.skipReason,
                },
            }],
        });
    }

    private async commitState(update: WorkflowRunCommit): Promise<void> {
        if (this.options.session.commit) {
            await this.options.session.commit(update);
            return;
        }
        const tasks: Promise<void>[] = [];
        if (update.patch) tasks.push(this.options.session.patch(update.patch));
        for (const step of update.steps || []) tasks.push(this.options.session.upsertStep(step));
        for (const event of update.events || []) tasks.push(this.options.session.emit(event.type, event.data));
        if (tasks.length > 0) await Promise.all(tasks);
    }

    private matchesErrorFilter(error: any, filter: unknown): boolean {
        if (filter === undefined || filter === null || filter === '' || filter === '*') return true;
        const filters = Array.isArray(filter) ? filter : [filter];
        const message = String(error?.message || '');
        const type = String(error?.type || '');
        return filters.some((entry) => {
            const text = String(entry);
            if (text.endsWith('/all') || text === '*') return true;
            const suffix = text.split('/').pop() || text;
            return suffix === type || message.includes(text) || message.includes(suffix);
        });
    }

    private resolveStepInput(
        definition: Record<string, any>,
        ctx: WorkflowExpressionContext,
    ): ResolvedStepInput | undefined {
        for (const field of ['with', 'run', 'set'] as const) {
            if (definition[field] !== undefined) {
                return { field, value: resolveDeep(definition[field], ctx) };
            }
        }
        return undefined;
    }

    private sanitizeStepInput(value: unknown): unknown {
        const sanitized = stripFunctionValues(this.options.session.sanitizeOutput(value));
        return sanitized === FUNCTION_VALUE ? undefined : sanitized;
    }

    private activeExpressionSteps(): WorkflowExpressionContext['steps'] {
        return this.branchExpressionSteps.getStore() ?? this.expressionSteps;
    }

    private buildExpressionContext(
        vars: Record<string, unknown> = {},
        context: Record<string, unknown> = this.contextValues,
    ): WorkflowExpressionContext {
        return {
            inputs: this.options.inputs,
            env: this.maskedEnv,
            workspace: this.options.root,
            run: {
                id: this.options.session.runId,
                traceId: this.options.traceId,
            },
            steps: this.activeExpressionSteps(),
            context,
            vars,
        };
    }

    private beginStep(path: string, name: string): WorkflowStepInfo {
        const existing = this.stepByPath.get(path);
        const record: WorkflowStepInfo = {
            path,
            name,
            status: 'running',
            attempts: (existing?.attempts || 0) + 1,
            startedAt: Date.now(),
        };
        this.rememberStep(record);
        return record;
    }

    private rememberStep(record: WorkflowStepInfo, rawOutput: unknown = record.output): void {
        this.stepByPath.set(record.path, record);
        this.stepByName.set(record.name, record);
        if (isForbiddenPropertyKey(record.name)) return;
        this.activeExpressionSteps()[record.name] = {
            status: record.status,
            input: record.input,
            // 表达式在内存中传递原始值；脱敏/截断仅用于 run.json 和事件预览。
            output: rawOutput,
            error: record.error,
            ...(record.tolerated ? { tolerated: true } : {}),
            ...(record.skipReason ? { skipReason: record.skipReason } : {}),
        } as WorkflowExpressionContext['steps'][string];
    }

    private assertBudget(stepPath: string): void {
        this.budgetState.stepCount++;
        if (this.budgetState.stepCount > this.maxSteps) {
            throw new WorkflowBudgetExceededError(
                `Workflow 超过最大步骤数 ${this.maxSteps}`,
                stepPath,
            );
        }
        if (Date.now() - this.startedAt > this.maxWallClockMs) {
            throw new WorkflowBudgetExceededError(
                `Workflow 超过最大执行时长 ${this.maxWallClockMs}ms`,
                stepPath,
            );
        }
        if (this.options.abortSignal.aborted) {
            throw new WorkflowCancelledError('Workflow cancelled', stepPath);
        }
    }

    private async withTimeout<T>(
        run: (signal: AbortSignal) => Promise<T>,
        timeoutMs: number,
        parentSignal: AbortSignal,
        stepPath: string,
        waitForAbortCleanup = false,
    ): Promise<T> {
        if (parentSignal.aborted) throw new WorkflowCancelledError('Workflow cancelled', stepPath);

        const controller = new AbortController();
        const onAbort = () => controller.abort(new WorkflowCancelledError('Workflow cancelled', stepPath));
        parentSignal.addEventListener('abort', onAbort, { once: true });
        if (parentSignal.aborted) onAbort();

        const timer = setTimeout(() => {
            controller.abort(new WorkflowTimeoutError(
                `步骤超时（>${timeoutMs}ms）`,
                stepPath,
            ));
        }, clampTimerDelay(timeoutMs));

        try {
            const execution = run(controller.signal);
            if (waitForAbortCleanup) {
                try {
                    const result = await execution;
                    if (controller.signal.aborted) {
                        throw controller.signal.reason ?? new WorkflowCancelledError('Workflow cancelled', stepPath);
                    }
                    return result;
                } catch (error) {
                    if (controller.signal.aborted && !(error instanceof WorkflowPersistenceError)) {
                        throw controller.signal.reason ?? new WorkflowCancelledError('Workflow cancelled', stepPath);
                    }
                    throw error;
                }
            }
            return await Promise.race([
                execution,
                new Promise<never>((_resolve, reject) => {
                    const rejectOnAbort = () => {
                        reject(controller.signal.reason ?? new WorkflowCancelledError('Workflow cancelled', stepPath));
                    };
                    if (controller.signal.aborted) rejectOnAbort();
                    else controller.signal.addEventListener('abort', rejectOnAbort, { once: true });
                }),
            ]);
        } finally {
            clearTimeout(timer);
            parentSignal.removeEventListener('abort', onAbort);
        }
    }

    private async sleep(ms: number, signal: AbortSignal): Promise<void> {
        if (ms <= 0) return;
        if (signal.aborted) throw new WorkflowCancelledError('Workflow cancelled');
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            }, clampTimerDelay(ms));
            const onAbort = () => {
                clearTimeout(timer);
                reject(new WorkflowCancelledError('Workflow cancelled'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }
}

function normalizeCollection(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            if (Array.isArray(parsed)) return parsed;
        } catch {
            // ignore
        }
        return value ? value.split(',') : [];
    }
    if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>);
    if (value === undefined || value === null) return [];
    return [value];
}

function truncate(value: string, maxChars: number): string {
    return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

const FUNCTION_VALUE = Symbol('workflow-function-value');

function stripFunctionValues(value: unknown): unknown {
    if (typeof value === 'function') return FUNCTION_VALUE;
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        return value.map((entry) => {
            const stripped = stripFunctionValues(entry);
            return stripped === FUNCTION_VALUE ? null : stripped;
        });
    }
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, entry] of Object.entries(value)) {
        const stripped = stripFunctionValues(entry);
        if (stripped !== FUNCTION_VALUE) result[key] = stripped;
    }
    return result;
}

function buildMaskedEnv(): Record<string, string | undefined> {
    const result: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined) continue;
        result[key] = /key|token|secret|password|credential/i.test(key) ? '******' : value;
    }
    return result;
}
