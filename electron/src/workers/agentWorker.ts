/** One Agent utilityProcess per session. No Agent module is loaded before init sets session paths. */
import { randomUUID } from 'node:crypto';
import {
    isWorkflowToolForbidden,
    normalizeWorkflowToolName,
} from '@/workflow/workflowToolPolicy.js';
import type { AgentSessionToolExecutionParams } from '@/session/workerProtocol.js';
import type {
    AgentChatParams,
    AgentMainToWorkerMessage,
    AgentWorkerToMainMessage,
    AgentSessionInfo,
} from '@/session/index.js';

interface ParentPortLike {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
const nodeIpc = typeof process.send === 'function';
const activeChats = new Map<string, AbortController>();
/** Streams posted to this worker but still waiting behind the per-worker chatQueue. */
const queuedStreamIds = new Set<string>();
/** Cancellations that arrived before the queued stream entered handleChat(). */
const cancelledStreamIds = new Set<string>();
const activeTools = new Map<string, AbortController>();
const activeToolTasks = new Set<Promise<unknown>>();
const activeTraceIds = new Map<string, string>();
let session: AgentSessionInfo | undefined;
let agentService: any;
let agentChatComponent: any;
let chatQueue: Promise<unknown> = Promise.resolve();
let shuttingDown = false;
let clearedSinceLastChat = false;
let sessionDirFromInit: string | undefined;
const dynamicFamiliesReady = new Set<'mcp' | 'playwright' | 'desktop'>();
const dynamicFamilyPromises = new Map<'mcp' | 'playwright' | 'desktop', Promise<void>>();
let e2eProbeCalls = 0;

function assertSessionAuthority(userId: unknown, workspaceRoot?: unknown): void {
    if (!session) throw new Error('Agent worker has not been initialized');
    if (userId !== session.userId) throw new Error('userId does not match the session owner');
    if (workspaceRoot !== undefined && workspaceRoot !== null && workspaceRoot !== session.workspaceRoot) {
        throw new Error('workspace root does not match the session');
    }
}

function send(message: AgentWorkerToMainMessage): void {
    if (parentPort) parentPort.postMessage(message);
    else if (nodeIpc) process.send!(message);
}

function response(requestId: string, success: boolean, result?: unknown, error?: unknown): void {
    send({
        type: 'response', requestId, success, result,
        error: error ? (error instanceof Error ? error.message : String(error)) : undefined,
    });
}

function sendEvent(streamId: string, event: Record<string, unknown>): void {
    if (!session) return;
    send({ type: 'event', sessionId: session.sessionId, streamId, event: { timestamp: Date.now(), ...event } });
}

async function ensureAgentLoaded(): Promise<void> {
    if (agentService && agentChatComponent) return;
    const [{ AgentService }, { AgentChatComponent }] = await Promise.all([
        import('@/services/AgentService.js'),
        import('@/services/AgentChatComponent.js'),
    ]);
    agentService = AgentService.getInstance();
    agentChatComponent = AgentChatComponent.getInstance();
    if (session && process.env.AGENT_E2E_FAKE_WORKER !== '1') {
        let workflowService: {
            getEngine(): unknown;
            setEngine(engine: unknown): void;
            setEngineUnavailableReason(reason: string | null): void;
        } | undefined;
        try {
            const [
                { WorkflowService },
                { ProcessWorkerWorkflowEngine },
                { ChildProcessWorkflowSpawner, resolveWorkflowWorkerEntry },
            ] = await Promise.all([
                import('@/workflow/WorkflowService.js'),
                import('@/workflow/ProcessWorkerWorkflowEngine.js'),
                import('@/workflow/ChildProcessWorkflowSpawner.js'),
            ]);
            workflowService = WorkflowService.getInstance();
            if (!workflowService.getEngine()) {
                const entry = resolveWorkflowWorkerEntry();
                if (!entry) {
                    throw new Error('workflowWorker.cjs not found; run build:workflow-worker');
                }
                workflowService.setEngine(new ProcessWorkerWorkflowEngine({
                    spawner: new ChildProcessWorkflowSpawner({ entry, env: process.env }),
                    executeTool: (request, signal) => executeLocalSessionTool({
                        ...request,
                        workspaceRoot: request.workspaceRoot,
                    }, signal),
                    ownerSessionId: session.sessionId,
                    workerIdleTimeoutMs: 60_000,
                    env: {
                        ...process.env,
                        AGENT_SESSION_ID: session.sessionId,
                        ...(process.env.AGENT_SESSION_DIR ? { AGENT_SESSION_DIR: process.env.AGENT_SESSION_DIR } : {}),
                    },
                }));
            }
        } catch (error) {
            // 保持对话可用；run_workflow 会明确返回 engine unavailable，而不是退化为共享/进程内执行。
            // 同时保留原始原因，避免用户只看到无法定位的 WORKFLOW_ENGINE_UNAVAILABLE。
            workflowService?.setEngineUnavailableReason(
                error instanceof Error ? error.message : String(error),
            );
            console.warn('[AgentWorker] Failed to initialize session workflow runtime:', error);
        }
    }
}

function validateSessionToolRequest(params: AgentSessionToolExecutionParams): string {
    assertSessionAuthority(params.userId, params.workspaceRoot);
    if (params.sessionId !== session!.sessionId) throw new Error('sessionId does not match the Agent worker');
    const toolName = normalizeWorkflowToolName(params.toolName);
    if (!toolName || isWorkflowToolForbidden(toolName)) {
        throw new Error(`Tool is not allowed in a workflow: ${params.toolName || '(empty)'}`);
    }
    if (!params.runId || !params.stepPath || params.traceId !== `wf-${params.runId}`) {
        throw new Error('Workflow tool runId/stepPath/traceId validation failed');
    }
    if (!params.args || typeof params.args !== 'object' || Array.isArray(params.args)) {
        throw new Error('Workflow tool args must be an object');
    }
    return toolName;
}

function registerE2eProbeTool(): void {
    if (process.env.AGENT_E2E_TOOL_PROBE !== '1' || !agentService?.toolManager?.getTool) return;
    if (agentService.toolManager.getTool('workflow_reuse_probe')) return;
    agentService.toolManager.registerTool({
        name: 'workflow_reuse_probe',
        description: 'E2E-only probe proving workflow tool reuse of the current Agent worker.',
        parameters: {
            type: 'object',
            properties: { label: { type: 'string' } },
            required: [],
        },
        execute: async (args: any, context: any) => ({
            pid: process.pid,
            sessionId: context?.sessionId,
            sessionDir: context?.sessionDir,
            workspaceRoot: context?.workspaceRoot,
            traceId: context?.traceId,
            runId: context?.runId,
            stepPath: context?.stepPath,
            label: args?.label,
            call: ++e2eProbeCalls,
        }),
    });
}

function resolveDynamicFamily(toolName: string): 'mcp' | 'playwright' | 'desktop' | null {
    if (toolName.startsWith('playwright__')) return 'playwright';
    if (toolName.startsWith('desktop__')) return 'desktop';
    if (toolName.includes('__')) return 'mcp';
    return null;
}

async function ensureSessionDynamicTools(toolName: string): Promise<void> {
    if (process.env.AGENT_E2E_TOOL_PROBE === '1') {
        registerE2eProbeTool();
        return;
    }
    const family = resolveDynamicFamily(toolName);
    if (!family || dynamicFamiliesReady.has(family)) return;
    const pending = dynamicFamilyPromises.get(family);
    if (pending) return pending;

    const root = session!.workspaceRoot;
    const scope = { sessionId: session!.sessionId, sessionDir: sessionDirFromInit };
    const register = family === 'playwright'
        ? () => agentService.registerBrowserMcpAdapter(session!.userId, root, scope)
        : family === 'desktop'
            ? () => agentService.registerDesktopMcpAdapter(session!.userId, root, scope)
            : () => agentService.registerMcpTools(session!.userId, root, scope);

    const promise = (async () => {
        try {
            await register();
            dynamicFamiliesReady.add(family);
        } catch (error) {
            // 保留可重试性：本次失败不缓存 ready，下次该族工具调用会重新尝试。
            console.warn(`[AgentWorker] Dynamic ${family} tools unavailable for workflow:`, error);
        }
    })().finally(() => {
        dynamicFamilyPromises.delete(family);
    });
    dynamicFamilyPromises.set(family, promise);
    return promise;
}

async function executeLocalSessionTool(
    params: AgentSessionToolExecutionParams,
    signal: AbortSignal,
): Promise<unknown> {
    await ensureAgentLoaded();
    const toolName = validateSessionToolRequest(params);
    if (signal.aborted) throw signal.reason || new Error('Tool call cancelled');
    if (!agentService.toolManager.getTool(toolName)
        && (toolName.includes('__') || process.env.AGENT_E2E_TOOL_PROBE === '1')) {
        await ensureSessionDynamicTools(toolName);
    }
    if (signal.aborted) throw signal.reason || new Error('Tool call cancelled');
    return agentService.toolManager.executeTool(
        session!.userId,
        toolName,
        params.args,
        params.traceId,
        {
            workspaceRoot: session!.workspaceRoot,
            sessionId: session!.sessionId,
            sessionDir: process.env.AGENT_SESSION_DIR,
            abortSignal: signal,
            runId: params.runId,
            stepPath: params.stepPath,
        },
    );
}

async function getJournal(): Promise<any> {
    const { LLMRequestJournal } = await import('@/services/LLMRequestJournal.js');
    return LLMRequestJournal.getInstance();
}

async function runFakeChat(params: AgentChatParams, streamId: string, signal: AbortSignal): Promise<void> {
    let visionSummary = '';
    if (process.env.AGENT_E2E_FAKE_VISION === '1' && params.visionEnabled) {
        const { prepareInitialVisionImages } = await import('@/services/AgentVisionService.js');
        const vision = await prepareInitialVisionImages({
            text: params.userInstruct,
            imageAttachments: params.imageAttachments,
            workspaceRoot: session!.workspaceRoot,
            sessionId: session!.sessionId,
            sessionDir: process.env.AGENT_SESSION_DIR,
            signal,
        });
        if (vision.batch) {
            const { ImageProcessClient } = await import('@/image/ImageProcessClient.js');
            const imageWorkerPid = ImageProcessClient.getInstance({
                sessionId: session!.sessionId,
                sessionDir: sessionDirFromInit || process.env.AGENT_SESSION_DIR || '',
            }).currentPid();
            visionSummary = ` [vision:${vision.batch.items.length}/${vision.batch.totalSlices}]`;
            sendEvent(streamId, {
                type: 'annotation',
                method: 'vision/batch',
                params: {
                    batchId: vision.batch.batchId,
                    imageCount: vision.batch.items.length,
                    sliceCount: vision.batch.totalSlices,
                    blockCount: vision.batch.blocks.length,
                    totalBase64Bytes: vision.batch.totalBase64Bytes,
                    estimatedTokens: vision.batch.totalEstimatedTokens,
                    allDataUrls: vision.batch.blocks.every((block: any) =>
                        typeof block?.image_url?.url === 'string'
                        && block.image_url.url.startsWith('data:image/webp;base64,')),
                    agentPid: process.pid,
                    imageWorkerPid: imageWorkerPid ?? undefined,
                },
            });
        }
    }
    const history = agentService.getSessionHistory(session!.userId, session!.workspaceRoot);
    const userMessage = { role: 'user', content: params.userInstruct };
    await agentService.updateSessionHistory(
        session!.userId,
        [...history, userMessage],
        session!.workspaceRoot,
    );
    sendEvent(streamId, { type: 'init', traceId: params.traceId, model: 'fake-agent', timestamp: Date.now() });
    if (process.env.AGENT_E2E_FAKE_TODO === '1') {
        sendEvent(streamId, {
            type: 'annotation',
            method: 'todo/update',
            params: {
                todos: [{
                    id: `todo-${session!.sessionId}`,
                    title: `TODO[${session!.sessionId}]`,
                    status: 'in-progress',
                }],
            },
        });
    }
    const configuredDelay = Number(process.env.AGENT_E2E_WORKER_DELAY_MS);
    const delay = Number.isFinite(configuredDelay) ? Math.max(0, configuredDelay) : 50;
    const steps = Math.max(1, Math.min(5000, Number(process.env.AGENT_E2E_WORKER_STEPS) || 1));
    let assistantContent = '';
    for (let step = 1; step <= steps; step++) {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, delay);
            signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new DOMException('Cancelled', 'AbortError'));
            }, { once: true });
        });
        const content = step === 1
            ? `FAKE[${session!.sessionId}] ${params.userInstruct}${history.length ? ` [restored:${history.length}]` : ''}${visionSummary}`
            : ` [step:${step}/${steps}]`;
        assistantContent += content;
        sendEvent(streamId, {
            type: 'text',
            content,
        });
    }
    await agentService.updateSessionHistory(
        session!.userId,
        [...history, userMessage, { role: 'assistant', content: assistantContent }],
        session!.workspaceRoot,
    );
    sendEvent(streamId, { type: 'done' });
}

function whitelistChunk(streamId: string, chunk: any): void {
    sendEvent(streamId, {
        type: chunk.type || 'text',
        content: chunk.content ?? chunk.message,
        usage: chunk.usage,
        method: chunk.method,
        code: chunk.code,
        params: chunk.params,
        channel: chunk.channel,
        receivedChars: chunk.receivedChars,
        contentChars: chunk.contentChars,
        reasoningChars: chunk.reasoningChars,
        toolArgumentChars: chunk.toolArgumentChars,
        deltaChars: chunk.deltaChars,
        toolName: chunk.toolName,
        turn: chunk.turn,
        timestamp: chunk.timestamp || Date.now(),
        isFinal: chunk.isFinal,
    });
}

async function runRealChat(params: AgentChatParams, streamId: string, signal: AbortSignal): Promise<void> {
    await ensureAgentLoaded();
    const journal = await getJournal();
    let recoveryRequest: any;
    if (params.recoveryRequestIndex !== undefined) {
        recoveryRequest = await journal.readPendingRequest(session!.workspaceRoot, params.userId, params.recoveryRequestIndex);
    }
    const { ProviderConfigResolver } = await import('@/services/ProviderConfigResolver.js');
    const resolved = await ProviderConfigResolver.resolveForUser(
        params.userId,
        session!.workspaceRoot,
        recoveryRequest?.metadata.providerId || params.provider,
        recoveryRequest?.metadata.modelId || params.model,
    );
    if (recoveryRequest?.metadata.providerId && resolved.provider !== recoveryRequest.metadata.providerId) {
        throw new Error(`Cannot resume request: provider "${recoveryRequest.metadata.providerId}" is no longer configured`);
    }
    const traceId = recoveryRequest?.metadata.traceId || params.traceId || randomUUID();
    activeTraceIds.set(streamId, traceId);
    const instruction = recoveryRequest?.metadata.recoveryContext?.userInstruction ?? params.userInstruct;
    sendEvent(streamId, {
        type: 'init', traceId, model: recoveryRequest?.metadata.modelId || resolved.modelId, timestamp: Date.now(),
    });
    let terminal = false;
    await agentChatComponent.handleChat(
        agentService,
        params.userId,
        resolved.provider,
        resolved.modelId,
        instruction,
        traceId,
        params.locale,
        signal,
        (chunk: any) => {
            if (chunk.type === 'done' || chunk.type === 'error') terminal = true;
            whitelistChunk(streamId, chunk);
        },
        params.reasoningEffort,
        resolved.providerConfig,
        session!.workspaceRoot,
        undefined,
        recoveryRequest,
        {
            enabled: params.visionEnabled === true,
            imageAttachments: params.imageAttachments,
        },
        {
            sessionId: session!.sessionId,
            sessionDir: process.env.AGENT_SESSION_DIR,
        },
    );
    if (!terminal) sendEvent(streamId, { type: 'done' });
}

async function handleChat(params: AgentChatParams): Promise<void> {
    const streamId = params.streamId!;
    queuedStreamIds.delete(streamId);
    if (cancelledStreamIds.delete(streamId)) {
        // Cancellation arrived while this chat was still behind an earlier one in chatQueue.
        sendEvent(streamId, { type: 'done', content: 'cancelled' });
        return;
    }
    assertSessionAuthority(params.userId, params.root);
    clearedSinceLastChat = false;
    if (shuttingDown) {
        sendEvent(streamId, { type: 'done', content: 'cancelled' });
        return;
    }
    const controller = new AbortController();
    activeChats.set(streamId, controller);
    activeTraceIds.set(streamId, params.traceId);
    try {
        // Rehydrate immediately before each chat as well as during init. Worker startup and
        // renderer recovery may initialize Agent services independently; the session file is
        // the authority and this read is bounded by the configured history limits.
        await ensureAgentLoaded();
        await agentService.restoreSessionHistory(session!.userId, session!.workspaceRoot);
        if (process.env.AGENT_E2E_FAKE_WORKER === '1') await runFakeChat(params, streamId, controller.signal);
        else await runRealChat(params, streamId, controller.signal);
    } catch (error: any) {
        if (error?.name === 'AbortError' || controller.signal.aborted) {
            if (process.env.AGENT_E2E_FAKE_WORKER !== '1') {
                const journal = await getJournal();
                await journal.cancelTrace(session!.workspaceRoot, session!.userId, activeTraceIds.get(streamId) || params.traceId);
            }
            sendEvent(streamId, { type: 'done', content: 'cancelled' });
        } else {
            sendEvent(streamId, { type: 'error', content: error?.message || String(error) });
            sendEvent(streamId, { type: 'done' });
        }
    } finally {
        activeChats.delete(streamId);
        activeTraceIds.delete(streamId);
    }
}

async function handleMessage(message: AgentMainToWorkerMessage): Promise<void> {
    if (message.type === 'tool:cancel') {
        activeTools.get(message.requestId)?.abort(new Error('Workflow tool call cancelled'));
        return;
    }
    if (message.type === 'cancel') {
        if (queuedStreamIds.has(message.streamId)) cancelledStreamIds.add(message.streamId);
        activeChats.get(message.streamId)?.abort();
        if (session && process.env.AGENT_E2E_FAKE_WORKER !== '1') {
            // Cancellation is a deliberate terminal action, not a crash. Mark every pending
            // main/evaluator request in this trace before the chat promise unwinds.
            const traceId = activeTraceIds.get(message.streamId);
            if (traceId) {
                const journal = await getJournal();
                await journal.cancelTrace(session.workspaceRoot, session.userId, traceId);
            }
        }
        return;
    }
    if (message.type === 'context:update') {
        try {
            assertSessionAuthority(message.context.userId, message.context.workspaceRoot);
            await ensureAgentLoaded();
            const context: any = message.context;
            const root = session!.workspaceRoot;
            agentService.contextStore.updateContext(session!.userId, { currentFile: context.currentFile ?? null }, root);
            if (context.selection) {
                agentService.updateContextSelection(session!.userId, {
                    path: context.currentFile,
                    workspaceRoot: root,
                    startLine: context.selection.startLine,
                    startChar: context.selection.startColumn,
                    endLine: context.selection.endLine,
                    endChar: context.selection.endColumn,
                    text: '',
                });
            }
            response(message.requestId, true, { success: true });
        } catch (error) {
            response(message.requestId, false, undefined, error);
        }
        return;
    }
    try {
        switch (message.type) {
            case 'init':
                session = message.session;
                process.env.SERVER_ROOT = message.paths.serverRoot;
                process.env.PROJECT_ROOT = message.paths.projectRoot;
                process.env.CONFIG_ROOT = message.paths.configRoot;
                process.env.AGENT_SESSION_ID = message.session.sessionId;
                process.env.AGENT_SESSION_DIR = message.sessionDir;
                sessionDirFromInit = message.sessionDir;
                await ensureAgentLoaded();
                await agentService.restoreSessionHistory(message.session.userId, message.session.workspaceRoot);
                response(message.requestId, true, { pid: process.pid, sessionId: session.sessionId });
                return;
            case 'chat':
                if (shuttingDown) {
                    sendEvent(message.params.streamId!, { type: 'done', content: 'cancelled' });
                    response(message.requestId, true);
                    return;
                }
                queuedStreamIds.add(message.params.streamId!);
                chatQueue = chatQueue.then(() => handleChat(message.params), () => handleChat(message.params));
                await chatQueue;
                response(message.requestId, true);
                return;
            case 'recovery:get': {
                if (process.env.AGENT_E2E_FAKE_WORKER === '1') {
                    response(message.requestId, true, { success: true, recovery: null });
                    return;
                }
                const journal = await getJournal();
                assertSessionAuthority(message.params.userId, message.params.root);
                const record = await journal.getPendingRecovery(session!.workspaceRoot, session!.userId);
                response(message.requestId, true, {
                    success: true,
                    recovery: record ? {
                        requestIndex: record.requestIndex,
                        userId: record.metadata.userId,
                        modelId: record.metadata.modelId,
                        providerId: record.metadata.providerId,
                        agentStage: record.metadata.agentStage,
                        timestamp: record.metadata.timestamp,
                        traceId: record.metadata.traceId,
                    } : null,
                });
                return;
            }
            case 'recovery:discard': {
                if (process.env.AGENT_E2E_FAKE_WORKER !== '1') {
                    const journal = await getJournal();
                    assertSessionAuthority(message.params.userId, message.params.root);
                    await journal.discardRecovery(session!.workspaceRoot, session!.userId, message.params.requestIndex);
                }
                response(message.requestId, true, { success: true });
                return;
            }
            case 'clear':
                assertSessionAuthority(message.userId, message.workspaceRoot);
                if (process.env.AGENT_E2E_FAKE_WORKER !== '1') {
                    await agentChatComponent.clearSession(session!.userId, session!.workspaceRoot);
                } else {
                    await agentService.clearSessionHistory(session!.userId, session!.workspaceRoot);
                }
                clearedSinceLastChat = true;
                response(message.requestId, true, { success: true });
                return;
            case 'context:get': {
                if (!session) {
                    response(message.requestId, true, { success: true, context: null });
                    return;
                }
                await ensureAgentLoaded();
                assertSessionAuthority(message.userId, message.workspaceRoot);
                const root = session.workspaceRoot;
                const context = agentService.contextStore.getContext(session.userId, root);
                response(message.requestId, true, {
                    success: true,
                    context: context ? {
                        userId: session.userId,
                        workspaceRoot: root,
                        currentFile: context.currentFile,
                        selection: context.selection ? {
                            startLine: context.selection.startLine,
                            startColumn: context.selection.startColumn,
                            endLine: context.selection.endLine,
                            endColumn: context.selection.endColumn,
                        } : null,
                        timestamp: Date.now(),
                    } : null,
                });
                return;
            }
            case 'tool:execute': {
                if (shuttingDown) throw new Error('Agent worker is shutting down');
                const controller = new AbortController();
                activeTools.set(message.requestId, controller);
                const task = executeLocalSessionTool(message.params, controller.signal);
                activeToolTasks.add(task);
                try {
                    response(message.requestId, true, await task);
                } catch (error) {
                    response(message.requestId, false, undefined, error);
                } finally {
                    activeTools.delete(message.requestId);
                    activeToolTasks.delete(task);
                }
                return;
            }
            case 'shutdown': {
                shuttingDown = true;
                for (const controller of activeChats.values()) controller.abort();
                for (const controller of activeTools.values()) controller.abort(new Error('Agent worker shutting down'));
                await chatQueue.catch(() => undefined);
                await Promise.allSettled([...activeToolTasks]);
                if (agentService) await agentService.flushSessionHistory();
                try {
                    const { ToolLogger } = await import('@/utils/ToolLogger.js');
                    await ToolLogger.flush();
                } catch (error) {
                    console.warn('[AgentWorker] Failed to flush tool logs:', error);
                }
                if (process.env.AGENT_E2E_FAKE_WORKER !== '1' && session && !clearedSinceLastChat) {
                    try {
                        const journal = await getJournal();
                        await journal.markNormalShutdown();
                        const { LLMResponseLog } = await import('@/services/LLMResponseLog.js');
                        await LLMResponseLog.getInstance().flush();
                    } catch (error) {
                        console.warn('[AgentWorker] Failed to flush session journals:', error);
                    }
                }
                if (process.env.AGENT_E2E_FAKE_WORKER !== '1' && session) {
                    try {
                        const { disposeSessionToolRuntime } = await import('@/services/SessionToolRuntime.js');
                        await disposeSessionToolRuntime({
                            userId: session.userId,
                            workspaceRoot: session.workspaceRoot,
                            sessionId: session.sessionId,
                            sessionDir: sessionDirFromInit || process.env.AGENT_SESSION_DIR,
                        });
                    } catch (error) {
                        console.warn('[AgentWorker] Failed to dispose session tool runtime:', error);
                    }
                }
                response(message.requestId, true, { success: true });
                setImmediate(() => process.exit(0));
                return;
            }
        }
    } catch (error) {
        if ('requestId' in message) response(message.requestId, false, undefined, error);
    }
}

function onMessage(data: unknown): void {
    if (!data || typeof data !== 'object' || typeof (data as any).type !== 'string') return;
    void handleMessage(data as AgentMainToWorkerMessage).catch((error) => {
        console.error('[AgentWorker] Message failed:', error);
    });
}

if (parentPort) parentPort.on('message', (event) => onMessage(event.data));
else if (nodeIpc) process.on('message', onMessage);
else {
    console.error('[AgentWorker] process.parentPort is unavailable; run under Electron utilityProcess or Node IPC.');
    process.exit(2);
}

process.on('uncaughtException', (error) => {
    console.error('[AgentWorker] uncaughtException:', error);
    process.exit(1);
});
process.on('unhandledRejection', (error) => {
    console.error('[AgentWorker] unhandledRejection:', error);
    process.exit(1);
});
