/** One Agent utilityProcess per session. No Agent module is loaded before init sets session paths. */
import { randomUUID } from 'node:crypto';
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
const activeTraceIds = new Map<string, string>();
let session: AgentSessionInfo | undefined;
let agentService: any;
let agentChatComponent: any;
let chatQueue: Promise<unknown> = Promise.resolve();
let shuttingDown = false;
let clearedSinceLastChat = false;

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
}

async function getJournal(): Promise<any> {
    const { LLMRequestJournal } = await import('@/services/LLMRequestJournal.js');
    return LLMRequestJournal.getInstance();
}

async function runFakeChat(params: AgentChatParams, streamId: string, signal: AbortSignal): Promise<void> {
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
            ? `FAKE[${session!.sessionId}] ${params.userInstruct}${history.length ? ` [restored:${history.length}]` : ''}`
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
    );
    if (!terminal) sendEvent(streamId, { type: 'done' });
}

async function handleChat(params: AgentChatParams): Promise<void> {
    assertSessionAuthority(params.userId, params.root);
    clearedSinceLastChat = false;
    const streamId = params.streamId!;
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
    if (message.type === 'cancel') {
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
            case 'shutdown': {
                shuttingDown = true;
                for (const controller of activeChats.values()) controller.abort();
                await chatQueue.catch(() => undefined);
                if (agentService) await agentService.flushSessionHistory();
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
