import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { LLMRequestJournal } from '@/services/LLMRequestJournal.js';
import { SessionStore } from './SessionStore.js';
import { isWorkflowToolForbidden, normalizeWorkflowToolName } from '@/workflow/workflowToolPolicy.js';
import { isSameWorkspaceRoot } from '@/services/WorkspaceSwitchGuard.js';
import type { AgentMainToWorkerMessage, AgentWorkerHandle, AgentWorkerSpawner, AgentWorkerToMainMessage, AgentSessionToolExecutionParams, } from './workerProtocol.js';
import type { AgentChatParams, AgentEventStreamInfo, AgentEventStreamReadResult, AgentRecoveryDiscardParams, AgentRecoveryParams, AgentSessionInfo, AgentStreamEvent, CreateAgentSessionParams, StageAgentImagesAttachment, StageAgentImagesParams, } from './types.js';
interface WorkerRecord {
    handle: AgentWorkerHandle;
    session: AgentSessionInfo;
    pending: Map<string, { resolve: (value: any) => void;
        reject: (error: Error) => void;
        timer?: NodeJS.Timeout;
        cleanup?: () => void;
    }>;
    stopping: boolean;
    stopPromise?: Promise<void>;
    idleTimer?: NodeJS.Timeout;
}
interface ActiveStream {
    sessionId: string;
    traceId?: string;
    worker?: WorkerRecord;
    started: boolean;
    cancelled: boolean;
    terminal: boolean;
    /** 主进程侧中止句柄：用于清空会话等场景强制释放被卡住的 chat RPC。 */
    abort?: AbortController;
    startedAt: number;
    updatedAt?: number;
    /** 反向引用：每个文本增量都要用它写事件，避免在热路径上遍历 streams Map。 */
    streamId: string;
    eventSeq: number;
}
interface PendingEventBatch {
    sessionId: string;
    streamId: string;
    events: AgentStreamEvent[];
    timer: NodeJS.Timeout;
    write: Promise<void>;
    previous?: Promise<void>;
    resolve: () => void;
    flushStarted: boolean;
}
const EVENT_BATCH_SIZE = 256;
const EVENT_BATCH_DELAY_MS = 5;
const MAX_STAGED_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_STAGED_IMAGES_PER_REQUEST = 20;
const MAX_STAGED_IMAGES_TOTAL_BYTES = 64 * 1024 * 1024;
const IMAGE_FILE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp)$/i;
export interface AgentSessionManagerOptions {
    store: SessionStore;
    spawner: AgentWorkerSpawner;
    paths: { serverRoot: string;
        projectRoot: string;
        configRoot: string;
    };
    onEvent?: (event: AgentStreamEvent) => void;
    requestTimeoutMs?: number;
    /** Cold worker startup loads the full tool runtime; defaults to 30s unless requestTimeoutMs is explicitly provided. */
    initTimeoutMs?: number;
    /** Gracefully stop an inactive worker after this delay. Set 0 to disable. */
    idleTimeoutMs?: number;
    /** clearSession 等待前序 chat 收敛的宽限期，超时后强制中止并回收 worker。 */
    clearForceGraceMs?: number;
}
export class AgentSessionManager {
    private readonly store: SessionStore;
    private readonly spawner: AgentWorkerSpawner;
    private readonly paths: AgentSessionManagerOptions['paths'];
    private readonly requestTimeoutMs: number;
    private readonly initTimeoutMs: number;
    private readonly idleTimeoutMs: number;
    private readonly clearForceGraceMs: number;
    private onEvent: (event: AgentStreamEvent) => void;
    private readonly workers = new Map<string, WorkerRecord>();
    private readonly startingWorkers = new Map<string, Promise<WorkerRecord>>();
    private readonly sessionQueues = new Map<string, Promise<unknown>>();
    // 图片暂存是与聊天无关的短 IO。不能复用 sessionQueues：运行中的 chat 会长期占住
    // 会话队列（chat 请求无超时），导致用户在任务运行中粘贴图片一直排队、chips 不出现。
    private readonly stagingQueues = new Map<string, Promise<unknown>>();
    private readonly streams = new Map<string, ActiveStream>();
    private readonly eventWrites = new Map<string, Promise<void>>();
    private readonly eventBatches = new Map<string, PendingEventBatch>();
    private readonly retiringSessions = new Map<string, { reason: 'evicted' | 'deleted' | 'shutdown';
        count: number;
    }>();
    private shuttingDown = false;
    constructor(options: AgentSessionManagerOptions) { this.store = options.store;
        this.spawner = options.spawner;
        this.paths = options.paths;
        this.onEvent = options.onEvent || (() => undefined);
        this.requestTimeoutMs = options.requestTimeoutMs ?? 10000;
        // 冷启动要加载完整工具链与会话历史；测试显式传入 requestTimeoutMs 时沿用该值，
        // 生产默认提高到 30s，避免首次进入会话被误判为 init 超时并杀掉 worker。
        this.initTimeoutMs = options.initTimeoutMs ?? options.requestTimeoutMs ?? 30000;
        const configuredIdleTimeout = options.idleTimeoutMs ?? Number(process.env.AGENT_SESSION_IDLE_TIMEOUT_MS ?? 600000);
        this.idleTimeoutMs = Number.isFinite(configuredIdleTimeout) && configuredIdleTimeout >= 0
            ? Math.floor(configuredIdleTimeout)
            : 600000;
        const configuredClearGrace = options.clearForceGraceMs ?? 3000;
        this.clearForceGraceMs = Number.isFinite(configuredClearGrace) && configuredClearGrace >= 0
            ? Math.floor(configuredClearGrace)
            : 3000;
    }
    /** Supports IPC registration after an earlier get-only runtime access. */
    public setOnEvent(listener?: (event: AgentStreamEvent) => void): void {
        this.onEvent = listener || (() => undefined);
    }
    public async createSession(params: CreateAgentSessionParams): Promise<{ session: AgentSessionInfo;
        evicted: AgentSessionInfo[];
    }> { const releases: Array<() => void> = [];
        try { const result = await this.store.create(params, { beforeEvict: async (session) => {
                    // Keep the tombstone until create() has committed metadata and removed the
                    // old directory. Otherwise a chat in that gap can spawn a zombie worker.
                    releases.push(this.beginRetiring(session.sessionId, 'evicted'));
                    await this.stopWorker(session.sessionId, 'evicted');
                    // SessionStore holds the global metadata lock here. Do not wait for chat cleanup,
                    // which may need that same lock to persist its final status.
                    await this.waitForEvents(session.sessionId);
                }, });
            // The metadata lock is now released. Drain chats that were already queued when
            // eviction began while their tombstones are still active.
            await Promise.all(result.evicted.map((session) => this.waitForSession(session.sessionId)));
            return result;
        } finally { for (const release of releases.reverse())
                release();
        }
    }
    public listSessions(userId: string): Promise<AgentSessionInfo[]> { return this.store.list(userId);
    }
    /** 工作区切换最终门禁使用：只返回当前工作区真实非终态会话，不读可能过期的 status。 */
    public async listActiveSessionIdsForWorkspace(userId: string, workspaceRoot: string): Promise<string[]> {
        const sessions = await this.store.list(userId);
        const workspaceSessionIds = new Set(sessions
            .filter(session => isSameWorkspaceRoot(session.workspaceRoot, workspaceRoot))
            .map(session => session.sessionId));
        return [...new Set([...this.streams.values()]
                .filter(active => !active.terminal && workspaceSessionIds.has(active.sessionId))
                .map(active => active.sessionId))];
    }
    public async listEventStreams(sessionId: string): Promise<AgentEventStreamInfo[]> {
        await this.waitForEvents(sessionId);
        const persisted = await this.store.listEventStreams(sessionId);
        const merged = new Map(persisted.map((stream) => [stream.streamId, stream]));
        for (const [streamId, active] of this.streams) { if (active.sessionId !== sessionId)
                continue;
            const current = merged.get(streamId);
            merged.set(streamId, { sessionId, streamId, traceId: active.traceId ?? current?.traceId,
                active: !active.terminal, terminal: active.terminal || current?.terminal || false,
                eventCount: current?.eventCount ?? active.eventSeq,
                firstSeq: current?.firstSeq ?? (active.eventSeq > 0 ? 1 : 0),
                latestSeq: Math.max(current?.latestSeq ?? 0, active.eventSeq), startedAt: active.startedAt,
                updatedAt: active.updatedAt ?? current?.updatedAt, });
        }
        return [...merged.values()].sort((left, right) => left.streamId.localeCompare(right.streamId));
    }
    public async readEventStream(sessionId: string, streamId: string, afterSeq?: number, limit?: number): Promise<AgentEventStreamReadResult> {
        // Capture only writes queued before this call. Events emitted later need not be awaited.
        await this.waitForEvents(sessionId);
        const active = this.streams.get(streamId);
        const result = await this.store.readEventStream(sessionId, streamId, afterSeq, limit);
        if (!active || active.sessionId !== sessionId)
            return result;
        return { ...result, active: !active.terminal, terminal: result.terminal || active.terminal };
    }
    public updateSession(sessionId: string, title?: string): Promise<AgentSessionInfo> {
        return this.store.update(sessionId, { title });
    }
    /**
     * 视觉附件 staging：字节只在本次 IPC 落盘，后续聊天仅传 attachmentId。
     * 文件写入会话目录 images/inbox/，会话目录被淘汰删除时随之清理。
     */
    public async stageImages(params: StageAgentImagesParams): Promise<{ attachments: StageAgentImagesAttachment[];
    }> { if (!params || typeof params.sessionId !== 'string' || !params.sessionId) {
            throw new Error('sessionId is required');
        }
        if (!Array.isArray(params.images) || params.images.length === 0) { throw new Error('images 不能为空');
        }
        if (params.images.length > MAX_STAGED_IMAGES_PER_REQUEST) {
            throw new Error(`单次最多暂存 ${MAX_STAGED_IMAGES_PER_REQUEST} 张图片`);
        }
        const session = await this.requireSession(params.sessionId);
        if (this.retiringSessions.has(session.sessionId)) {
            throw new Error(`Agent session is being retired: ${session.sessionId}`);
        }
        const prepared: Array<{ buffer: Buffer;
            name: string;
        }> = [];
        let totalBytes = 0;
        for (const image of params.images) { if (!image || typeof image !== 'object')
                throw new Error('图片数据格式非法');
            let buffer: Buffer;
            if (image.data instanceof ArrayBuffer) { buffer = Buffer.from(image.data);
            } else if (ArrayBuffer.isView(image.data)) { const view = image.data as ArrayBufferView;
                buffer = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
            } else { throw new Error('图片数据必须是 Uint8Array/ArrayBuffer，不接受字符串或其它形状');
            }
            if (buffer.byteLength === 0)
                throw new Error('图片数据为空');
            if (buffer.byteLength > MAX_STAGED_IMAGE_BYTES) {
                throw new Error(`单张图片不能超过 32MiB：${buffer.byteLength} bytes`);
            }
            totalBytes += buffer.byteLength;
            if (totalBytes > MAX_STAGED_IMAGES_TOTAL_BYTES) { throw new Error('图片总量超过 64MiB 暂存上限，请减少图片数量或压缩后重试');
            }
            const rawName = typeof image.name === 'string' && image.name.trim()
                ? path.basename(image.name.trim())
                : 'image.png';
            const safeName = rawName
                .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
                .replace(/^\.+/, '')
                .slice(0, 80) || 'image.png';
            if (!IMAGE_FILE_EXTENSION_PATTERN.test(safeName)) {
                throw new Error(`不支持的图片文件名：${safeName}（仅支持 png/jpg/jpeg/gif/webp）`);
            }
            prepared.push({ buffer, name: safeName });
        }
        const sessionDir = this.store.getSessionDir(session.userId, session.sessionId);
        return this.enqueueStaging(session.sessionId, async () => { if (this.retiringSessions.has(session.sessionId)) {
                throw new Error(`Agent session is being retired: ${session.sessionId}`);
            }
            const inboxDir = path.join(sessionDir, 'images', 'inbox');
            await fs.mkdir(inboxDir, { recursive: true });
            const attachments: StageAgentImagesAttachment[] = [];
            for (const item of prepared) { const attachmentId = randomUUID();
                const fileName = `${attachmentId}-${item.name}`;
                await fs.writeFile(path.join(inboxDir, fileName), item.buffer, { flag: 'wx' });
                attachments.push({ attachmentId, name: item.name, size: item.buffer.byteLength, });
            }
            return { attachments };
        });
    }
    public async deleteSession(sessionId: string): Promise<void> {
        const release = this.beginRetiring(sessionId, 'deleted');
        try { await this.stopWorker(sessionId, 'deleted');
            await this.waitForSession(sessionId);
            await this.waitForEvents(sessionId);
            await this.store.delete(sessionId);
        } finally { release();
        }
    }
    public startChat(params: AgentChatParams): string { if (this.shuttingDown)
            throw new Error('Agent session manager is shutting down');
        if (!params || typeof params.sessionId !== 'string' || !params.sessionId)
            throw new Error('sessionId is required');
        const streamId = params.streamId || randomUUID();
        if (this.streams.has(streamId))
            throw new Error(`streamId already active: ${streamId}`);
        const startedAt = Date.now();
        const active: ActiveStream = { sessionId: params.sessionId, traceId: params.traceId, started: false,
            cancelled: false, terminal: false, abort: new AbortController(), startedAt, updatedAt: startedAt,
            streamId, eventSeq: 0, };
        this.streams.set(streamId, active);
        void this.enqueue(params.sessionId, async () => { if (active.cancelled)
                return;
            const retiring = this.retiringSessions.get(params.sessionId);
            if (retiring) { active.cancelled = true;
                this.emitTerminal(active, 'done', {
                    content: retiring.reason === 'shutdown' ? 'cancelled' : retiring.reason, }, false);
                return;
            }
            active.started = true;
            try { const session = await this.requireSession(params.sessionId);
                this.assertAuthority(session, params.userId, params.root);
                if (active.cancelled)
                    return;
                // A caller-supplied streamId may refer to a previous run; continue its persisted
                // sequence instead of introducing duplicate seq values in the same log file.
                active.eventSeq = (await this.store.readEventStream(session.sessionId, streamId, 0, 1)).latestSeq;
                if (active.cancelled)
                    return;
                const worker = await this.ensureWorker(session);
                active.worker = worker;
                if (active.cancelled)
                    return;
                await this.store.update(session.sessionId, { status: 'running' });
                if (active.cancelled)
                    return;
                await this.request(worker, { type: 'chat', requestId: randomUUID(),
                    params: { ...params, userId: session.userId, root: session.workspaceRoot, streamId }, },
                    { signal: active.abort?.signal });
                if (!active.terminal)
                    this.emitTerminal(active, 'done');
                await this.setIdleIfUnchanged(session.sessionId);
            } catch (error: any) { if (!active.terminal) { const retiring = this.retiringSessions.get(params.sessionId);
                    if (retiring) {
                        // The session directory is about to disappear. Notify the caller without
                        // recreating events/ under a path whose metadata has already been removed.
                        active.cancelled = true;
                        this.emitTerminal(active, 'done', {
                            content: retiring.reason === 'shutdown' ? 'cancelled' : retiring.reason, }, false);
                    } else if (active.cancelled || error?.name === 'AbortError') {
                        this.emitTerminal(active, 'done', { content: 'cancelled' });
                    } else { this.emit(active, { type: 'error', content: error?.message || String(error) });
                        this.emitTerminal(active, 'done');
                        await this.store.update(params.sessionId, { status: 'error' }).catch(() => undefined);
                    }
                }
            } finally {
                // A caller may reuse streamId immediately after the terminal event, before the
                // previous chat request's finally runs. Never let that old attempt delete the
                // newer ActiveStream with the same public ID.
                if (this.streams.get(streamId) === active)
                    this.streams.delete(streamId);
            }
        });
        return streamId;
    }
    public cancel(streamId: string): void { const active = this.streams.get(streamId);
        if (!active)
            return;
        active.cancelled = true;
        if (active.started && active.worker && !active.terminal) {
            active.worker.handle.postMessage({ type: 'cancel', streamId });
        } else if (!active.terminal) { this.emitTerminal(active, 'done', { content: 'cancelled' });
            this.streams.delete(streamId);
        }
    }
    /**
     * 恢复查询直接读会话 journal：不启动/唤醒 worker，也不受 worker 内写入队列影响。
     * 冷启动时只为查恢复状态而拉起数十秒的完整 worker 正是 recovery:get 超时的根因。
     */
    public async getRecovery(params: AgentRecoveryParams): Promise<unknown> {
        const session = await this.requireSession(params.sessionId);
        this.assertAuthority(session, params.userId, params.root);
        const journalDirectory = path.join(this.store.getSessionDir(session.userId, session.sessionId), 'journal');
        const record = await LLMRequestJournal.getInstance().getPendingRecoveryFromDirectory(
            journalDirectory, session.userId,
            (traceId) => Boolean(traceId) && [...this.streams.values()].some((stream) =>
                stream.sessionId === session.sessionId && !stream.terminal && stream.traceId === traceId));
        return { success: true, recovery: record ? {
                requestIndex: record.requestIndex, userId: record.metadata.userId,
                modelId: record.metadata.modelId, providerId: record.metadata.providerId,
                agentStage: record.metadata.agentStage, timestamp: record.metadata.timestamp,
                traceId: record.metadata.traceId,
            } : null };
    }
    public async discardRecovery(params: AgentRecoveryDiscardParams): Promise<unknown> {
        const session = await this.requireSession(params.sessionId);
        this.assertAuthority(session, params.userId, params.root);
        const journalDirectory = path.join(this.store.getSessionDir(session.userId, session.sessionId), 'journal');
        await LLMRequestJournal.getInstance().discardRecoveryFromDirectory(
            journalDirectory, session.userId, params.requestIndex);
        return { success: true };
    }
    public async clearSession(params: { sessionId: string;
        userId: string;
        workspaceRoot?: string;
    }): Promise<void> { const session = await this.requireSession(params.sessionId);
        this.assertAuthority(session, params.userId, params.workspaceRoot);
        for (const [streamId, active] of this.streams) { if (active.sessionId === session.sessionId)
                this.cancel(streamId);
        }
        let clearStarted = false;
        let forceTimer: NodeJS.Timeout | undefined;
        const clearOperation = this.enqueue(session.sessionId, async () => {
            clearStarted = true;
            if (forceTimer) { clearTimeout(forceTimer);
                forceTimer = undefined;
            }
            let worker = this.workers.get(session.sessionId);
            if (worker?.stopping) { await worker.stopPromise;
                worker = this.workers.get(session.sessionId);
            }
            if (worker) { try { await this.request(worker, {
                        type: 'clear', requestId: randomUUID(), userId: session.userId,
                        workspaceRoot: session.workspaceRoot,
                    });
                } catch (error) { console.warn(`[AgentSession] Worker clear failed for ${session.sessionId}; forcing worker recycle:`, error);
                    await this.beginStopWorker(worker, { immediate: true }).catch(() => undefined);
                }
            }
            await this.waitForEvents(session.sessionId);
            await this.store.clearSessionData(session.sessionId);
            await this.store.update(session.sessionId, { status: 'idle' });
        });
        // 前序 chat RPC 可能被不响应 abort 的工具卡住，导致 clear 永远排在队列后。
        // 超过宽限期仍未开始清空时，主动中止主进程侧等待并立即回收 worker，释放会话队列。
        if (this.clearForceGraceMs >= 0) { forceTimer = setTimeout(() => {
                forceTimer = undefined;
                if (clearStarted)
                    return;
                for (const active of this.streams.values()) { if (active.sessionId !== session.sessionId)
                        continue;
                    active.cancelled = true;
                    active.abort?.abort(new Error('Agent session clear forced'));
                }
                const worker = this.workers.get(session.sessionId);
                if (worker) { void this.beginStopWorker(worker, { immediate: true }).catch((error) => {
                        console.warn(`[AgentSession] Failed to force-stop worker for ${session.sessionId}:`, error);
                    });
                }
            }, this.clearForceGraceMs);
            forceTimer.unref();
        }
        try { await clearOperation;
        } finally { if (forceTimer)
                clearTimeout(forceTimer);
        }
    }
    public async updateContext(sessionId: string, context: Record<string, unknown>): Promise<void> {
        const session = await this.requireSession(sessionId);
        this.assertAuthority(session, context.userId, context.workspaceRoot);
        const worker = await this.ensureWorker(session);
        await this.request(worker, { type: 'context:update', requestId: randomUUID(),
            context: { ...context, userId: session.userId, workspaceRoot: session.workspaceRoot }, });
    }
    public async getContext(sessionId: string, userId: string, workspaceRoot?: string): Promise<unknown> {
        const session = await this.requireSession(sessionId);
        this.assertAuthority(session, userId, workspaceRoot);
        const worker = await this.ensureWorker(session);
        return this.request(worker, {
            type: 'context:get', requestId: randomUUID(), userId: session.userId, workspaceRoot: session.workspaceRoot,
        });
    }
    public async executeSessionTool(params: AgentSessionToolExecutionParams, abortSignal?: AbortSignal): Promise<unknown> {
        if (!params || !params.sessionId || params.sessionId.startsWith('background:')) {
            throw new Error('Workflow call:tool requires a real Agent session; background runs cannot use a shared tool runtime');
        }
        if (abortSignal?.aborted)
            throw abortSignal.reason || new Error('Tool call cancelled');
        const session = await this.requireSession(params.sessionId);
        this.assertAuthority(session, params.userId, params.workspaceRoot);
        const toolName = normalizeWorkflowToolName(params.toolName);
        if (!toolName || isWorkflowToolForbidden(toolName)
            || !params.runId || !params.stepPath || params.traceId !== `wf-${params.runId}`
            || !params.args || typeof params.args !== 'object' || Array.isArray(params.args)) {
            throw new Error('Workflow tool request failed run/step/args/permission validation');
        }
        const worker = await this.ensureWorker(session);
        if (abortSignal?.aborted)
            throw abortSignal.reason || new Error('Tool call cancelled');
        const requestId = randomUUID();
        return this.request(worker, { type: 'tool:execute', requestId, params: { ...params, toolName,
                userId: session.userId, workspaceRoot: session.workspaceRoot, }, }, { timeoutMs: 0, signal: abortSignal,
            onAbort: () => worker.handle.postMessage({ type: 'tool:cancel', requestId }), });
    }
    public async shutdown(): Promise<void> { if (this.shuttingDown)
            return;
        this.shuttingDown = true;
        const sessionIds = new Set([...this.workers.keys(), ...this.startingWorkers.keys()]);
        await Promise.all([...sessionIds].map(async (sessionId) => {
            const release = this.beginRetiring(sessionId, 'shutdown');
            try { await this.stopWorker(sessionId, 'shutdown');
            } finally { release();
            }
        }));
        await Promise.all([...this.eventWrites.keys()].map((sessionId) => this.waitForEvents(sessionId)));
    }
    private async ensureWorker(session: AgentSessionInfo): Promise<WorkerRecord> {
        if (this.retiringSessions.has(session.sessionId))
            throw new Error(`Agent session is being retired: ${session.sessionId}`);
        const existing = this.workers.get(session.sessionId);
        if (existing) { if (!existing.stopping)
                return existing;
            // Idle shutdown and a new request may overlap. Wait for the confirmed exit, then
            // compete through startingWorkers so exactly one replacement is spawned.
            if (!existing.stopPromise)
                throw new Error(`Agent worker exit is not confirmed: ${session.sessionId}`);
            await existing.stopPromise;
            if (this.retiringSessions.has(session.sessionId))
                throw new Error(`Agent session is being retired: ${session.sessionId}`);
            return this.ensureWorker(session);
        }
        const starting = this.startingWorkers.get(session.sessionId);
        if (starting)
            return starting;
        const promise = this.startWorker(session).finally(() => this.startingWorkers.delete(session.sessionId));
        this.startingWorkers.set(session.sessionId, promise);
        return promise;
    }
    private async startWorker(session: AgentSessionInfo): Promise<WorkerRecord> { if (this.shuttingDown)
            throw new Error('Agent session manager is shutting down');
        const sessionDir = this.store.getSessionDir(session.userId, session.sessionId);
        const handle = this.spawner.spawn({ session, sessionDir, paths: this.paths, env: process.env });
        const record: WorkerRecord = { handle, session, pending: new Map(), stopping: false };
        handle.onMessage((message) => this.onWorkerMessage(record, message));
        handle.onExit((code) => this.onWorkerExit(record, code));
        this.workers.set(session.sessionId, record);
        try { await this.request(record, {
                type: 'init', requestId: randomUUID(), session, sessionDir, paths: this.paths, },
            { timeoutMs: this.initTimeoutMs });
            return record;
        } catch (error) { record.stopping = true;
            try { await handle.kill();
                if (this.workers.get(session.sessionId) === record)
                    this.workers.delete(session.sessionId);
            } catch (killError) {
                throw new AggregateError([error, killError], `Agent worker init failed and its exit could not be confirmed: ${session.sessionId}`);
            }
            throw error;
        }
    }
    private onWorkerMessage(record: WorkerRecord, message: AgentWorkerToMainMessage): void {
        if (message.type === 'response') { const pending = record.pending.get(message.requestId);
            if (!pending)
                return;
            record.pending.delete(message.requestId);
            if (pending.timer)
                clearTimeout(pending.timer);
            pending.cleanup?.();
            if (message.success)
                pending.resolve(message.result); else
                pending.reject(new Error(message.error || 'Agent worker request failed'));
            return;
        }
        if (message.sessionId !== record.session.sessionId)
            return;
        const active = this.streams.get(message.streamId);
        if (!active || active.sessionId !== record.session.sessionId || active.terminal)
            return;
        const type = String(message.event.type || 'text');
        if (type === 'error')
            void this.store.update(record.session.sessionId, { status: 'error' }).catch(() => undefined);
        this.emit(active, message.event);
        if (type === 'done' || type === 'error') { if (type === 'error' && !active.terminal)
                this.emitTerminal(active, 'done'); else { active.terminal = true;
                this.streams.delete(message.streamId);
                this.scheduleIdle(record);
                void this.setIdleIfUnchanged(record.session.sessionId).catch(() => undefined);
            }
        }
    }
    private onWorkerExit(record: WorkerRecord, code: number | null): void { this.clearIdleTimer(record);
        if (this.workers.get(record.session.sessionId) === record)
            this.workers.delete(record.session.sessionId);
        const error = new Error(`Agent worker exited${code === null ? '' : ` with code ${code}`}`);
        for (const pending of record.pending.values()) { if (pending.timer)
                clearTimeout(pending.timer);
            pending.cleanup?.();
            pending.reject(error);
        }
        record.pending.clear();
        if (!record.stopping)
            void this.store.update(record.session.sessionId, { status: 'error' }).catch(() => undefined);
        for (const [streamId, active] of this.streams) { if (active.worker !== record || active.terminal)
                continue;
            if (!active.cancelled)
                this.emit(active, { type: 'error', content: error.message });
            this.emitTerminal(active, 'done', active.cancelled ? { content: 'cancelled' } : undefined);
            this.streams.delete(streamId);
        }
    }
    private beginRetiring(sessionId: string, reason: 'evicted' | 'deleted' | 'shutdown'): () => void {
        const current = this.retiringSessions.get(sessionId);
        this.retiringSessions.set(sessionId, { reason: current?.reason ?? reason, count: (current?.count ?? 0) + 1, });
        let released = false;
        return () => { if (released)
                return;
            released = true;
            const entry = this.retiringSessions.get(sessionId);
            if (!entry)
                return;
            if (entry.count <= 1)
                this.retiringSessions.delete(sessionId); else
                this.retiringSessions.set(sessionId, { ...entry, count: entry.count - 1 });
        };
    }
    private async stopWorker(sessionId: string, reason: 'evicted' | 'deleted' | 'shutdown'): Promise<void> {
        for (const [streamId, active] of this.streams) { if (active.sessionId !== sessionId || active.terminal)
                continue;
            active.cancelled = true;
            if (active.worker)
                active.worker.handle.postMessage({ type: 'cancel', streamId });
            active.abort?.abort(new Error(`Agent session ${reason}`));
            this.emitTerminal(active, 'done', { content: reason === 'shutdown' ? 'cancelled' : reason });
            this.streams.delete(streamId);
        }
        // Do not await startingWorkers: init itself has a timeout, but shutdown/eviction must
        // also make progress when a broken transport never settles its startup promise.
        const worker = this.workers.get(sessionId);
        if (!worker)
            return;
        await this.beginStopWorker(worker);
    }
    private beginStopWorker(worker: WorkerRecord, options: { immediate?: boolean } = {}): Promise<void> { if (worker.stopPromise)
            return worker.stopPromise;
        worker.stopping = true;
        this.clearIdleTimer(worker);
        const sessionId = worker.session.sessionId;
        const stop = options.immediate
            ? (async () => {
                try { await worker.handle.kill();
                } catch (error) { console.warn(`[AgentSession] Failed to kill worker for ${sessionId}:`, error);
                } finally { if (this.workers.get(sessionId) === worker)
                        this.workers.delete(sessionId);
                }
            })()
            : (async () => {
                await this.request(worker, { type: 'shutdown', requestId: randomUUID() }).catch(() => undefined);
                await worker.handle.kill();
                if (this.workers.get(sessionId) === worker)
                    this.workers.delete(sessionId);
            })();
        worker.stopPromise = stop;
        return stop;
    }
    private scheduleIdle(worker: WorkerRecord): void { this.clearIdleTimer(worker);
        if (this.idleTimeoutMs === 0 || worker.stopping || this.shuttingDown
            || this.workers.get(worker.session.sessionId) !== worker)
            return;
        const timer = setTimeout(() => { if (worker.idleTimer === timer)
                worker.idleTimer = undefined;
            void this.reclaimIdleWorker(worker).catch((error) => {
                console.warn(`[AgentSession] Idle worker recycle failed for ${worker.session.sessionId}:`, error);
            });
        }, this.idleTimeoutMs);
        timer.unref();
        worker.idleTimer = timer;
    }
    private clearIdleTimer(worker: WorkerRecord): void { if (worker.idleTimer)
            clearTimeout(worker.idleTimer);
        worker.idleTimer = undefined;
    }
    private async reclaimIdleWorker(worker: WorkerRecord): Promise<void> { const sessionId = worker.session.sessionId;
        if (worker.stopping || this.shuttingDown || this.retiringSessions.has(sessionId)
            || this.workers.get(sessionId) !== worker || worker.pending.size > 0
            || this.sessionQueues.has(sessionId)
            || [...this.streams.values()].some((stream) => stream.sessionId === sessionId && !stream.terminal)) {
            if (!worker.stopping)
                this.scheduleIdle(worker);
            return;
        }
        await this.beginStopWorker(worker);
    }
    private request<T = any>(worker: WorkerRecord, message: AgentMainToWorkerMessage & { requestId: string;
    }, options: { timeoutMs?: number;
        signal?: AbortSignal;
        onAbort?: () => void;
    } = {}): Promise<T> { this.clearIdleTimer(worker);
        return new Promise<T>((resolve, reject) => {
            const timeoutMs = options.timeoutMs ?? (message.type === 'chat' ? 0 : this.requestTimeoutMs);
            const cleanup = () => { options.signal?.removeEventListener('abort', onAbort);
            };
            const onAbort = () => { if (!worker.pending.delete(message.requestId))
                    return;
                if (timer)
                    clearTimeout(timer);
                cleanup();
                try { options.onAbort?.();
                }
                catch { // Worker may already have exited.
                }
                const error = options.signal?.reason instanceof Error
                    ? options.signal.reason
                    : new Error('Agent worker request cancelled');
                error.name = 'AbortError';
                reject(error);
            };
            const timer = timeoutMs > 0 ? setTimeout(() => { if (!worker.pending.delete(message.requestId))
                    return;
                cleanup();
                const error = new Error(`Agent worker ${message.type} request timed out after ${timeoutMs}ms`);
                error.name = 'TimeoutError';
                reject(error);
            }, timeoutMs) : undefined;
            worker.pending.set(message.requestId, { resolve, reject, timer, cleanup });
            if (options.signal?.aborted) { onAbort();
                return;
            }
            options.signal?.addEventListener('abort', onAbort, { once: true });
            try { worker.handle.postMessage(message);
            } catch (error: any) { if (timer)
                    clearTimeout(timer);
                cleanup();
                worker.pending.delete(message.requestId);
                reject(error);
            }
        }).finally(() => { if (message.type !== 'shutdown')
                this.scheduleIdle(worker);
        });
    }
    private emit(active: ActiveStream, event: Record<string, unknown>, persist = true): void {
        // 热路径（每个文本增量一次）：直接取反向引用，避免每帧遍历 streams Map。
        if (this.streams.get(active.streamId) !== active)
            return;
        const streamId = active.streamId;
        active.eventSeq++;
        const timestamp = Number(event.timestamp) || Date.now();
        active.updatedAt = timestamp;
        const complete: AgentStreamEvent = { ...event, sessionId: active.sessionId, streamId, seq: active.eventSeq,
            type: String(event.type || 'text'), timestamp, };
        this.onEvent(complete);
        if (!persist)
            return;
        let batch = this.eventBatches.get(streamId);
        if (!batch) { let resolve!: () => void;
            const write = new Promise<void>((done) => { resolve = done; });
            batch = { sessionId: active.sessionId, streamId, events: [],
                previous: this.eventWrites.get(active.sessionId), write, resolve, flushStarted: false,
                timer: undefined as unknown as NodeJS.Timeout, };
            batch.timer = setTimeout(() => { void this.flushEventBatch(batch!); }, EVENT_BATCH_DELAY_MS);
            batch.timer.unref();
            this.eventBatches.set(streamId, batch);
            this.eventWrites.set(active.sessionId, write);
        }
        batch.events.push(complete);
        if (batch.events.length >= EVENT_BATCH_SIZE) { clearTimeout(batch.timer);
            void this.flushEventBatch(batch);
        }
    }
    private emitTerminal(active: ActiveStream, type: 'done', extra?: Record<string, unknown>, persist = true): void {
        if (active.terminal)
            return;
        this.emit(active, { ...extra, type }, persist);
        active.terminal = true;
        if (active.worker)
            this.scheduleIdle(active.worker);
    }
    private async setIdleIfUnchanged(sessionId: string): Promise<void> {
        // Eviction holds SessionStore's metadata lock; attempting an obsolete idle update from
        // the old chat would stall its queue and delay retirement handling for later chats.
        if (this.retiringSessions.has(sessionId))
            return;
        if ([...this.streams.values()].some((stream) => stream.sessionId === sessionId && !stream.terminal))
            return;
        const current = await this.store.get(sessionId);
        if (current?.status === 'running')
            await this.store.update(sessionId, { status: 'idle' });
    }
    private async flushEventBatch(batch: PendingEventBatch): Promise<void> { if (batch.flushStarted)
            return;
        batch.flushStarted = true;
        clearTimeout(batch.timer);
        if (this.eventBatches.get(batch.streamId) === batch)
            this.eventBatches.delete(batch.streamId);
        try {
            // Preserve session-level ordering across batches while allowing same-tick events to
            // share one append and one sidecar write. JSONL remains the source of truth.
            if (batch.previous)
                await batch.previous;
            await this.store.appendEvents(batch.sessionId, batch.events);
        } catch (error) { console.warn('[AgentSession] Failed to persist event batch:', error);
        } finally { batch.resolve();
            if (this.eventWrites.get(batch.sessionId) === batch.write)
                this.eventWrites.delete(batch.sessionId);
        }
    }
    private async waitForEvents(sessionId: string): Promise<void> { const write = this.eventWrites.get(sessionId);
        if (write)
            await write;
    }
    private async requireSession(sessionId: string): Promise<AgentSessionInfo> {
        const session = await this.store.get(sessionId);
        if (!session)
            throw new Error(`Agent session not found: ${sessionId}`);
        return session;
    }
    private assertAuthority(session: AgentSessionInfo, userId: unknown, workspaceRoot: unknown): void {
        if (userId !== session.userId)
            throw new Error('userId does not match the session owner');
        if (workspaceRoot !== undefined && workspaceRoot !== null
            && (typeof workspaceRoot !== 'string' || path.resolve(workspaceRoot) !== session.workspaceRoot)) {
            throw new Error('workspace root does not match the session');
        }
    }
    private enqueue<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.sessionQueues.get(sessionId) || Promise.resolve();
        const current = previous.then(operation, operation);
        const settled = current.then(() => undefined, () => undefined);
        this.sessionQueues.set(sessionId, settled);
        void settled.then(() => { if (this.sessionQueues.get(sessionId) === settled)
                this.sessionQueues.delete(sessionId);
        });
        return current;
    }
    private enqueueStaging<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.stagingQueues.get(sessionId) || Promise.resolve();
        const current = previous.then(operation, operation);
        const settled = current.then(() => undefined, () => undefined);
        this.stagingQueues.set(sessionId, settled);
        void settled.then(() => { if (this.stagingQueues.get(sessionId) === settled)
                this.stagingQueues.delete(sessionId);
        });
        return current;
    }
    private async waitForSession(sessionId: string): Promise<void> {
        // 删除/淘汰必须同时等 chat 队列和图片暂存队列，避免目录删除和 inbox 写入竞争。
        await Promise.all([this.sessionQueues.get(sessionId)?.catch(() => undefined),
            this.stagingQueues.get(sessionId)?.catch(() => undefined),]);
    }
}
