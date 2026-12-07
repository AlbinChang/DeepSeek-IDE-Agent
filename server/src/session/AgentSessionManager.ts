import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { SessionStore } from './SessionStore.js';
import type {
    AgentMainToWorkerMessage,
    AgentWorkerHandle,
    AgentWorkerSpawner,
    AgentWorkerToMainMessage,
} from './workerProtocol.js';
import type {
    AgentChatParams,
    AgentEventStreamInfo,
    AgentEventStreamReadResult,
    AgentRecoveryDiscardParams,
    AgentRecoveryParams,
    AgentSessionInfo,
    AgentStreamEvent,
    CreateAgentSessionParams,
} from './types.js';

interface WorkerRecord {
    handle: AgentWorkerHandle;
    session: AgentSessionInfo;
    pending: Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>;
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
    startedAt: number;
    updatedAt?: number;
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

export interface AgentSessionManagerOptions {
    store: SessionStore;
    spawner: AgentWorkerSpawner;
    paths: { serverRoot: string; projectRoot: string; configRoot: string };
    onEvent?: (event: AgentStreamEvent) => void;
    requestTimeoutMs?: number;
    /** Gracefully stop an inactive worker after this delay. Set 0 to disable. */
    idleTimeoutMs?: number;

}

export class AgentSessionManager {
    private readonly store: SessionStore;
    private readonly spawner: AgentWorkerSpawner;
    private readonly paths: AgentSessionManagerOptions['paths'];
    private readonly requestTimeoutMs: number;
    private readonly idleTimeoutMs: number;
    private onEvent: (event: AgentStreamEvent) => void;
    private readonly workers = new Map<string, WorkerRecord>();
    private readonly startingWorkers = new Map<string, Promise<WorkerRecord>>();
    private readonly sessionQueues = new Map<string, Promise<unknown>>();
    private readonly streams = new Map<string, ActiveStream>();
    private readonly eventWrites = new Map<string, Promise<void>>();
    private readonly eventBatches = new Map<string, PendingEventBatch>();
    private readonly retiringSessions = new Map<string, {
        reason: 'evicted' | 'deleted' | 'shutdown';
        count: number;
    }>();
    private shuttingDown = false;

    constructor(options: AgentSessionManagerOptions) {
        this.store = options.store;
        this.spawner = options.spawner;
        this.paths = options.paths;
        this.onEvent = options.onEvent || (() => undefined);
        this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
        const configuredIdleTimeout = options.idleTimeoutMs ?? Number(process.env.AGENT_SESSION_IDLE_TIMEOUT_MS ?? 600_000);
        this.idleTimeoutMs = Number.isFinite(configuredIdleTimeout) && configuredIdleTimeout >= 0
            ? Math.floor(configuredIdleTimeout)
            : 600_000;
    }

    /** Supports IPC registration after an earlier get-only runtime access. */
    public setOnEvent(listener?: (event: AgentStreamEvent) => void): void {
        this.onEvent = listener || (() => undefined);
    }

    public async createSession(params: CreateAgentSessionParams): Promise<{ session: AgentSessionInfo; evicted: AgentSessionInfo[] }> {
        const releases: Array<() => void> = [];
        try {
            const result = await this.store.create(params, {
                beforeEvict: async (session) => {
                    // Keep the tombstone until create() has committed metadata and removed the
                    // old directory. Otherwise a chat in that gap can spawn a zombie worker.
                    releases.push(this.beginRetiring(session.sessionId, 'evicted'));
                    await this.stopWorker(session.sessionId, 'evicted');
                    // SessionStore holds the global metadata lock here. Do not wait for chat cleanup,
                    // which may need that same lock to persist its final status.
                    await this.waitForEvents(session.sessionId);
                },
            });
            // The metadata lock is now released. Drain chats that were already queued when
            // eviction began while their tombstones are still active.
            await Promise.all(result.evicted.map((session) => this.waitForSession(session.sessionId)));
            return result;
        } finally {
            for (const release of releases.reverse()) release();
        }
    }

    public listSessions(userId: string): Promise<AgentSessionInfo[]> {
        return this.store.list(userId);
    }

    public async listEventStreams(sessionId: string): Promise<AgentEventStreamInfo[]> {
        await this.waitForEvents(sessionId);
        const persisted = await this.store.listEventStreams(sessionId);
        const merged = new Map(persisted.map((stream) => [stream.streamId, stream]));
        for (const [streamId, active] of this.streams) {
            if (active.sessionId !== sessionId) continue;
            const current = merged.get(streamId);
            merged.set(streamId, {
                sessionId,
                streamId,
                traceId: active.traceId ?? current?.traceId,
                active: !active.terminal,
                terminal: active.terminal || current?.terminal || false,
                eventCount: current?.eventCount ?? active.eventSeq,
                firstSeq: current?.firstSeq ?? (active.eventSeq > 0 ? 1 : 0),
                latestSeq: Math.max(current?.latestSeq ?? 0, active.eventSeq),
                startedAt: active.startedAt,
                updatedAt: active.updatedAt ?? current?.updatedAt,
            });
        }
        return [...merged.values()].sort((left, right) => left.streamId.localeCompare(right.streamId));
    }

    public async readEventStream(
        sessionId: string,
        streamId: string,
        afterSeq?: number,
        limit?: number,
    ): Promise<AgentEventStreamReadResult> {
        // Capture only writes queued before this call. Events emitted later need not be awaited.
        await this.waitForEvents(sessionId);
        const active = this.streams.get(streamId);
        const result = await this.store.readEventStream(sessionId, streamId, afterSeq, limit);
        if (!active || active.sessionId !== sessionId) return result;
        return { ...result, active: !active.terminal, terminal: result.terminal || active.terminal };
    }

    public updateSession(sessionId: string, title?: string): Promise<AgentSessionInfo> {
        return this.store.update(sessionId, { title });
    }

    public async deleteSession(sessionId: string): Promise<void> {
        const release = this.beginRetiring(sessionId, 'deleted');
        try {
            await this.stopWorker(sessionId, 'deleted');
            await this.waitForSession(sessionId);
            await this.waitForEvents(sessionId);
            await this.store.delete(sessionId);
        } finally {
            release();
        }
    }

    public startChat(params: AgentChatParams): string {
        if (this.shuttingDown) throw new Error('Agent session manager is shutting down');
        if (!params || typeof params.sessionId !== 'string' || !params.sessionId) throw new Error('sessionId is required');
        const streamId = params.streamId || randomUUID();
        if (this.streams.has(streamId)) throw new Error(`streamId already active: ${streamId}`);
        const startedAt = Date.now();
        const active: ActiveStream = {
            sessionId: params.sessionId,
            traceId: params.traceId,
            started: false,
            cancelled: false,
            terminal: false,
            startedAt,
            updatedAt: startedAt,
            eventSeq: 0,
        };
        this.streams.set(streamId, active);
        void this.enqueue(params.sessionId, async () => {
            if (active.cancelled) return;
            const retiring = this.retiringSessions.get(params.sessionId);
            if (retiring) {
                active.cancelled = true;
                this.emitTerminal(active, 'done', {
                    content: retiring.reason === 'shutdown' ? 'cancelled' : retiring.reason,
                }, false);
                return;
            }
            active.started = true;
            try {
                const session = await this.requireSession(params.sessionId);
                this.assertAuthority(session, params.userId, params.root);
                // A caller-supplied streamId may refer to a previous run; continue its persisted
                // sequence instead of introducing duplicate seq values in the same log file.
                active.eventSeq = (await this.store.readEventStream(session.sessionId, streamId, 0, 1)).latestSeq;
                const worker = await this.ensureWorker(session);
                active.worker = worker;
                await this.store.update(session.sessionId, { status: 'running' });
                await this.request(worker, {
                    type: 'chat', requestId: randomUUID(),
                    params: { ...params, userId: session.userId, root: session.workspaceRoot, streamId },
                });
                if (!active.terminal) this.emitTerminal(active, 'done');
                await this.setIdleIfUnchanged(session.sessionId);
            } catch (error: any) {
                if (!active.terminal) {
                    const retiring = this.retiringSessions.get(params.sessionId);
                    if (retiring) {
                        // The session directory is about to disappear. Notify the caller without
                        // recreating events/ under a path whose metadata has already been removed.
                        active.cancelled = true;
                        this.emitTerminal(active, 'done', {
                            content: retiring.reason === 'shutdown' ? 'cancelled' : retiring.reason,
                        }, false);
                    } else if (active.cancelled || error?.name === 'AbortError') {
                        this.emitTerminal(active, 'done', { content: 'cancelled' });
                    } else {
                        this.emit(active, { type: 'error', content: error?.message || String(error) });
                        this.emitTerminal(active, 'done');
                        await this.store.update(params.sessionId, { status: 'error' }).catch(() => undefined);
                    }
                }
            } finally {
                // A caller may reuse streamId immediately after the terminal event, before the
                // previous chat request's finally runs. Never let that old attempt delete the
                // newer ActiveStream with the same public ID.
                if (this.streams.get(streamId) === active) this.streams.delete(streamId);
            }
        });
        return streamId;
    }

    public cancel(streamId: string): void {
        const active = this.streams.get(streamId);
        if (!active) return;
        active.cancelled = true;
        if (active.started && active.worker && !active.terminal) {
            active.worker.handle.postMessage({ type: 'cancel', streamId });
        } else if (!active.terminal) {
            this.emitTerminal(active, 'done', { content: 'cancelled' });
            this.streams.delete(streamId);
        }
    }

    public async getRecovery(params: AgentRecoveryParams): Promise<unknown> {
        const session = await this.requireSession(params.sessionId);
        this.assertAuthority(session, params.userId, params.root);
        const worker = await this.ensureWorker(session);
        return this.request(worker, {
            type: 'recovery:get', requestId: randomUUID(),
            params: { ...params, userId: session.userId, root: session.workspaceRoot },
        });
    }

    public async discardRecovery(params: AgentRecoveryDiscardParams): Promise<unknown> {
        const session = await this.requireSession(params.sessionId);
        this.assertAuthority(session, params.userId, params.root);
        const worker = await this.ensureWorker(session);
        return this.request(worker, {
            type: 'recovery:discard', requestId: randomUUID(),
            params: { ...params, userId: session.userId, root: session.workspaceRoot },
        });
    }

    public async clearSession(params: { sessionId: string; userId: string; workspaceRoot?: string }): Promise<void> {
        const session = await this.requireSession(params.sessionId);
        this.assertAuthority(session, params.userId, params.workspaceRoot);
        for (const [streamId, active] of this.streams) {
            if (active.sessionId === session.sessionId) this.cancel(streamId);
        }
        await this.enqueue(session.sessionId, async () => {
            let worker = this.workers.get(session.sessionId);
            if (worker?.stopping) {
                await worker.stopPromise;
                worker = this.workers.get(session.sessionId);
            }
            if (worker) {
                await this.request(worker, {
                    type: 'clear', requestId: randomUUID(), userId: session.userId, workspaceRoot: session.workspaceRoot,
                });
            }
            await this.waitForEvents(session.sessionId);
            await this.store.clearSessionData(session.sessionId);
            await this.store.update(session.sessionId, { status: 'idle' });
        });
    }

    public async updateContext(sessionId: string, context: Record<string, unknown>): Promise<void> {
        const session = await this.requireSession(sessionId);
        this.assertAuthority(session, context.userId, context.workspaceRoot);
        const worker = await this.ensureWorker(session);
        await this.request(worker, {
            type: 'context:update', requestId: randomUUID(),
            context: { ...context, userId: session.userId, workspaceRoot: session.workspaceRoot },
        });
    }

    public async getContext(sessionId: string, userId: string, workspaceRoot?: string): Promise<unknown> {
        const session = await this.requireSession(sessionId);
        this.assertAuthority(session, userId, workspaceRoot);
        const worker = await this.ensureWorker(session);
        return this.request(worker, {
            type: 'context:get', requestId: randomUUID(), userId: session.userId, workspaceRoot: session.workspaceRoot,
        });
    }

    public async shutdown(): Promise<void> {
        if (this.shuttingDown) return;
        this.shuttingDown = true;
        const sessionIds = new Set([...this.workers.keys(), ...this.startingWorkers.keys()]);
        await Promise.all([...sessionIds].map(async (sessionId) => {
            const release = this.beginRetiring(sessionId, 'shutdown');
            try { await this.stopWorker(sessionId, 'shutdown'); }
            finally { release(); }
        }));
        await Promise.all([...this.eventWrites.keys()].map((sessionId) => this.waitForEvents(sessionId)));
    }

    private async ensureWorker(session: AgentSessionInfo): Promise<WorkerRecord> {
        if (this.retiringSessions.has(session.sessionId)) throw new Error(`Agent session is being retired: ${session.sessionId}`);
        const existing = this.workers.get(session.sessionId);
        if (existing) {
            if (!existing.stopping) return existing;
            // Idle shutdown and a new request may overlap. Wait for the confirmed exit, then
            // compete through startingWorkers so exactly one replacement is spawned.
            if (!existing.stopPromise) throw new Error(`Agent worker exit is not confirmed: ${session.sessionId}`);
            await existing.stopPromise;
            if (this.retiringSessions.has(session.sessionId)) throw new Error(`Agent session is being retired: ${session.sessionId}`);
            return this.ensureWorker(session);
        }
        const starting = this.startingWorkers.get(session.sessionId);
        if (starting) return starting;
        const promise = this.startWorker(session).finally(() => this.startingWorkers.delete(session.sessionId));
        this.startingWorkers.set(session.sessionId, promise);
        return promise;
    }

    private async startWorker(session: AgentSessionInfo): Promise<WorkerRecord> {
        if (this.shuttingDown) throw new Error('Agent session manager is shutting down');
        const sessionDir = this.store.getSessionDir(session.userId, session.sessionId);
        const handle = this.spawner.spawn({ session, sessionDir, paths: this.paths, env: process.env });
        const record: WorkerRecord = { handle, session, pending: new Map(), stopping: false };
        handle.onMessage((message) => this.onWorkerMessage(record, message));
        handle.onExit((code) => this.onWorkerExit(record, code));
        this.workers.set(session.sessionId, record);
        try {
            await this.request(record, {
                type: 'init', requestId: randomUUID(), session, sessionDir, paths: this.paths,
            });
            return record;
        } catch (error) {
            record.stopping = true;
            try {
                await handle.kill();
                if (this.workers.get(session.sessionId) === record) this.workers.delete(session.sessionId);
            } catch (killError) {
                throw new AggregateError([error, killError], `Agent worker init failed and its exit could not be confirmed: ${session.sessionId}`);
            }
            throw error;
        }
    }

    private onWorkerMessage(record: WorkerRecord, message: AgentWorkerToMainMessage): void {
        if (message.type === 'response') {
            const pending = record.pending.get(message.requestId);
            if (!pending) return;
            record.pending.delete(message.requestId);
            if (pending.timer) clearTimeout(pending.timer);
            if (message.success) pending.resolve(message.result);
            else pending.reject(new Error(message.error || 'Agent worker request failed'));
            return;
        }
        if (message.sessionId !== record.session.sessionId) return;
        const active = this.streams.get(message.streamId);
        if (!active || active.sessionId !== record.session.sessionId || active.terminal) return;
        const type = String(message.event.type || 'text');
        if (type === 'error') void this.store.update(record.session.sessionId, { status: 'error' }).catch(() => undefined);
        this.emit(active, message.event);
        if (type === 'done' || type === 'error') {
            if (type === 'error' && !active.terminal) this.emitTerminal(active, 'done');
            else {
                active.terminal = true;
                this.streams.delete(message.streamId);
                this.scheduleIdle(record);
                void this.setIdleIfUnchanged(record.session.sessionId).catch(() => undefined);
            }
        }
    }

    private onWorkerExit(record: WorkerRecord, code: number | null): void {
        this.clearIdleTimer(record);
        if (this.workers.get(record.session.sessionId) === record) this.workers.delete(record.session.sessionId);
        const error = new Error(`Agent worker exited${code === null ? '' : ` with code ${code}`}`);
        for (const pending of record.pending.values()) {
            if (pending.timer) clearTimeout(pending.timer);
            pending.reject(error);
        }
        record.pending.clear();
        if (!record.stopping) void this.store.update(record.session.sessionId, { status: 'error' }).catch(() => undefined);
        for (const [streamId, active] of this.streams) {
            if (active.worker !== record || active.terminal) continue;
            if (!active.cancelled) this.emit(active, { type: 'error', content: error.message });
            this.emitTerminal(active, 'done', active.cancelled ? { content: 'cancelled' } : undefined);
            this.streams.delete(streamId);
        }
    }

    private beginRetiring(
        sessionId: string,
        reason: 'evicted' | 'deleted' | 'shutdown',
    ): () => void {
        const current = this.retiringSessions.get(sessionId);
        this.retiringSessions.set(sessionId, {
            reason: current?.reason ?? reason,
            count: (current?.count ?? 0) + 1,
        });
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const entry = this.retiringSessions.get(sessionId);
            if (!entry) return;
            if (entry.count <= 1) this.retiringSessions.delete(sessionId);
            else this.retiringSessions.set(sessionId, { ...entry, count: entry.count - 1 });
        };
    }

    private async stopWorker(sessionId: string, reason: 'evicted' | 'deleted' | 'shutdown'): Promise<void> {
        for (const [streamId, active] of this.streams) {
            if (active.sessionId !== sessionId || active.terminal) continue;
            active.cancelled = true;
            if (active.worker) active.worker.handle.postMessage({ type: 'cancel', streamId });
            this.emitTerminal(active, 'done', { content: reason === 'shutdown' ? 'cancelled' : reason });
            this.streams.delete(streamId);
        }
        // Do not await startingWorkers: init itself has a timeout, but shutdown/eviction must
        // also make progress when a broken transport never settles its startup promise.
        const worker = this.workers.get(sessionId);
        if (!worker) return;
        await this.beginStopWorker(worker);
    }

    private beginStopWorker(worker: WorkerRecord): Promise<void> {
        if (worker.stopPromise) return worker.stopPromise;
        worker.stopping = true;
        this.clearIdleTimer(worker);
        const sessionId = worker.session.sessionId;
        const stop = (async () => {
            await this.request(worker, { type: 'shutdown', requestId: randomUUID() }).catch(() => undefined);
            await worker.handle.kill();
            if (this.workers.get(sessionId) === worker) this.workers.delete(sessionId);
        })();
        worker.stopPromise = stop;
        return stop;
    }

    private scheduleIdle(worker: WorkerRecord): void {
        this.clearIdleTimer(worker);
        if (this.idleTimeoutMs === 0 || worker.stopping || this.shuttingDown
            || this.workers.get(worker.session.sessionId) !== worker) return;
        const timer = setTimeout(() => {
            if (worker.idleTimer === timer) worker.idleTimer = undefined;
            void this.reclaimIdleWorker(worker).catch((error) => {
                console.warn(`[AgentSession] Idle worker recycle failed for ${worker.session.sessionId}:`, error);
            });
        }, this.idleTimeoutMs);
        timer.unref();
        worker.idleTimer = timer;
    }

    private clearIdleTimer(worker: WorkerRecord): void {
        if (worker.idleTimer) clearTimeout(worker.idleTimer);
        worker.idleTimer = undefined;
    }

    private async reclaimIdleWorker(worker: WorkerRecord): Promise<void> {
        const sessionId = worker.session.sessionId;
        if (worker.stopping || this.shuttingDown || this.retiringSessions.has(sessionId)
            || this.workers.get(sessionId) !== worker || worker.pending.size > 0
            || this.sessionQueues.has(sessionId)
            || [...this.streams.values()].some((stream) => stream.sessionId === sessionId && !stream.terminal)) {
            if (!worker.stopping) this.scheduleIdle(worker);
            return;
        }
        await this.beginStopWorker(worker);
    }

    private request<T = any>(worker: WorkerRecord, message: AgentMainToWorkerMessage & { requestId: string }): Promise<T> {
        this.clearIdleTimer(worker);
        return new Promise<T>((resolve, reject) => {
            const timer = message.type === 'chat' ? undefined : setTimeout(() => {
                if (!worker.pending.delete(message.requestId)) return;
                const error = new Error(`Agent worker ${message.type} request timed out after ${this.requestTimeoutMs}ms`);
                error.name = 'TimeoutError';
                reject(error);
            }, this.requestTimeoutMs);
            worker.pending.set(message.requestId, { resolve, reject, timer });
            try {
                worker.handle.postMessage(message);
            } catch (error: any) {
                if (timer) clearTimeout(timer);
                worker.pending.delete(message.requestId);
                reject(error);
            }
        }).finally(() => {
            if (message.type !== 'shutdown') this.scheduleIdle(worker);
        });
    }

    private emit(active: ActiveStream, event: Record<string, unknown>, persist = true): void {
        const entries = [...this.streams.entries()].find(([, value]) => value === active);
        if (!entries) return;
        const [streamId] = entries;
        active.eventSeq++;
        const timestamp = Number(event.timestamp) || Date.now();
        active.updatedAt = timestamp;
        const complete: AgentStreamEvent = {
            ...event,
            sessionId: active.sessionId,
            streamId,
            seq: active.eventSeq,
            type: String(event.type || 'text'),
            timestamp,
        };
        this.onEvent(complete);
        if (!persist) return;
        let batch = this.eventBatches.get(streamId);
        if (!batch) {
            let resolve!: () => void;
            const write = new Promise<void>((done) => { resolve = done; });
            batch = {
                sessionId: active.sessionId,
                streamId,
                events: [],
                previous: this.eventWrites.get(active.sessionId),
                write,
                resolve,
                flushStarted: false,
                timer: undefined as unknown as NodeJS.Timeout,
            };
            batch.timer = setTimeout(() => { void this.flushEventBatch(batch!); }, EVENT_BATCH_DELAY_MS);
            batch.timer.unref();
            this.eventBatches.set(streamId, batch);
            this.eventWrites.set(active.sessionId, write);
        }
        batch.events.push(complete);
        if (batch.events.length >= EVENT_BATCH_SIZE) {
            clearTimeout(batch.timer);
            void this.flushEventBatch(batch);
        }
    }

    private emitTerminal(active: ActiveStream, type: 'done', extra?: Record<string, unknown>, persist = true): void {
        if (active.terminal) return;
        this.emit(active, { ...extra, type }, persist);
        active.terminal = true;
        if (active.worker) this.scheduleIdle(active.worker);
    }

    private async setIdleIfUnchanged(sessionId: string): Promise<void> {
        // Eviction holds SessionStore's metadata lock; attempting an obsolete idle update from
        // the old chat would stall its queue and delay retirement handling for later chats.
        if (this.retiringSessions.has(sessionId)) return;
        if ([...this.streams.values()].some((stream) => stream.sessionId === sessionId && !stream.terminal)) return;
        const current = await this.store.get(sessionId);
        if (current?.status === 'running') await this.store.update(sessionId, { status: 'idle' });
    }

    private async flushEventBatch(batch: PendingEventBatch): Promise<void> {
        if (batch.flushStarted) return;
        batch.flushStarted = true;
        clearTimeout(batch.timer);
        if (this.eventBatches.get(batch.streamId) === batch) this.eventBatches.delete(batch.streamId);
        try {
            // Preserve session-level ordering across batches while allowing same-tick events to
            // share one append and one sidecar write. JSONL remains the source of truth.
            if (batch.previous) await batch.previous;
            await this.store.appendEvents(batch.sessionId, batch.events);
        } catch (error) {
            console.warn('[AgentSession] Failed to persist event batch:', error);
        } finally {
            batch.resolve();
            if (this.eventWrites.get(batch.sessionId) === batch.write) this.eventWrites.delete(batch.sessionId);
        }
    }

    private async waitForEvents(sessionId: string): Promise<void> {
        const write = this.eventWrites.get(sessionId);
        if (write) await write;
    }

    private async requireSession(sessionId: string): Promise<AgentSessionInfo> {
        const session = await this.store.get(sessionId);
        if (!session) throw new Error(`Agent session not found: ${sessionId}`);
        return session;
    }

    private assertAuthority(session: AgentSessionInfo, userId: unknown, workspaceRoot: unknown): void {
        if (userId !== session.userId) throw new Error('userId does not match the session owner');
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
        void settled.then(() => {
            if (this.sessionQueues.get(sessionId) === settled) this.sessionQueues.delete(sessionId);
        });
        return current;
    }

    private async waitForSession(sessionId: string): Promise<void> {
        await this.sessionQueues.get(sessionId)?.catch(() => undefined);
    }
}
