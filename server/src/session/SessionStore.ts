import { randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import * as path from 'node:path';
import type {
    AgentEventStreamEntry,
    AgentEventStreamInfo,
    AgentEventStreamReadResult,
    AgentSessionInfo,
    AgentSessionStatus,
    AgentStreamEvent,
    CreateAgentSessionParams,
} from './types.js';

const MAX_SESSION_ID_LENGTH = 128;
const MAX_STREAM_ID_LENGTH = 512;
const DEFAULT_EVENT_READ_LIMIT = 500;
const MAX_EVENT_READ_LIMIT = 2000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const REMOVE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400];
const EVENT_INDEX_VERSION = 1;
const EVENT_CHECKPOINT_INTERVAL = 256;

interface EventCheckpoint {
    seq: number;
    lineIndex: number;
    byteOffset: number;
}

interface EventStreamIndex {
    version: typeof EVENT_INDEX_VERSION;
    fileSize: number;
    lineCount: number;
    endsWithNewline: boolean;
    eventCount: number;
    firstSeq: number;
    latestSeq: number;
    terminal: boolean;
    traceId?: string;
    startedAt?: number;
    updatedAt?: number;
    checkpoints: EventCheckpoint[];
}

interface NormalizedEvent {
    seq: number;
    event: AgentStreamEvent;
}

interface EventScanResult {
    lineCount: number;
    endsWithNewline: boolean;
    corruptedCount: number;
}

function emptyEventStreamIndex(fileSize = 0): EventStreamIndex {
    return {
        version: EVENT_INDEX_VERSION,
        fileSize,
        lineCount: 0,
        endsWithNewline: true,
        eventCount: 0,
        firstSeq: 0,
        latestSeq: 0,
        terminal: false,
        checkpoints: [],
    };
}

function normalizeEvent(value: unknown, lineIndex: number): NormalizedEvent | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const event = value as Record<string, unknown>;
    const seq = Object.prototype.hasOwnProperty.call(event, 'seq') ? event.seq : lineIndex + 1;
    if (!Number.isSafeInteger(seq) || (seq as number) < 1) return null;
    return { seq: seq as number, event: { ...event, seq } as unknown as AgentStreamEvent };
}

function applyEventToIndex(index: EventStreamIndex, normalized: NormalizedEvent, lineIndex: number, byteOffset: number): void {
    index.eventCount++;
    if (index.eventCount === 1) index.firstSeq = normalized.seq;
    index.latestSeq = Math.max(index.latestSeq, normalized.seq);
    if (index.traceId === undefined && typeof normalized.event.traceId === 'string') index.traceId = normalized.event.traceId;
    if (index.eventCount === 1) index.startedAt = typeof normalized.event.timestamp === 'number' ? normalized.event.timestamp : undefined;
    index.updatedAt = typeof normalized.event.timestamp === 'number' ? normalized.event.timestamp : undefined;
    if (normalized.event.type === 'done' || normalized.event.type === 'error') index.terminal = true;
    if (index.eventCount === 1 || index.eventCount % EVENT_CHECKPOINT_INTERVAL === 0) {
        index.checkpoints.push({ seq: normalized.seq, lineIndex, byteOffset });
    }
}

function isValidEventStreamIndex(value: unknown, fileSize: number): value is EventStreamIndex {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const index = value as Partial<EventStreamIndex>;
    const counts = [index.fileSize, index.lineCount, index.eventCount, index.firstSeq, index.latestSeq];
    if (index.version !== EVENT_INDEX_VERSION || index.fileSize !== fileSize || index.endsWithNewline !== undefined && typeof index.endsWithNewline !== 'boolean'
        || counts.some((entry) => !Number.isSafeInteger(entry) || (entry as number) < 0)
        || typeof index.terminal !== 'boolean' || !Array.isArray(index.checkpoints)) return false;
    if (index.eventCount === 0 && (index.firstSeq !== 0 || index.latestSeq !== 0 || index.checkpoints.length !== 0)) return false;
    if (index.eventCount! > 0 && (index.firstSeq! < 1 || index.latestSeq! < index.firstSeq!)) return false;
    let previous: EventCheckpoint | undefined;
    for (const checkpoint of index.checkpoints) {
        if (!checkpoint || !Number.isSafeInteger(checkpoint.seq) || checkpoint.seq < 1
            || !Number.isSafeInteger(checkpoint.lineIndex) || checkpoint.lineIndex < 0
            || !Number.isSafeInteger(checkpoint.byteOffset) || checkpoint.byteOffset < 0 || checkpoint.byteOffset >= fileSize
            || previous && (checkpoint.byteOffset <= previous.byteOffset || checkpoint.lineIndex <= previous.lineIndex)) return false;
        previous = checkpoint;
    }
    return true;
}

/** Scans UTF-8 JSONL in bounded chunks. Byte offsets always point at the first byte of a row. */
async function scanEventFile(
    file: string,
    start: { byteOffset: number; lineIndex: number },
    onEvent: (normalized: NormalizedEvent, lineIndex: number, byteOffset: number) => boolean | void,
): Promise<EventScanResult> {
    let lineIndex = start.lineIndex;
    let streamOffset = start.byteOffset;
    let pending: Buffer = Buffer.alloc(0);
    let corruptedCount = 0;
    let stopped = false;
    let sawBytes = false;
    let endsWithNewline = true;
    const stream = createReadStream(file, { start: start.byteOffset, highWaterMark: 64 * 1024 });
    const consume = (raw: Buffer, offset: number): boolean => {
        sawBytes = true;
        const line = raw.length > 0 && raw[raw.length - 1] === 13 ? raw.subarray(0, raw.length - 1) : raw;
        let normalized: NormalizedEvent | null = null;
        try { normalized = normalizeEvent(JSON.parse(line.toString('utf8')), lineIndex); } catch { /* tolerated below */ }
        const currentLine = lineIndex++;
        if (!normalized) { corruptedCount++; return true; }
        return onEvent(normalized, currentLine, offset) !== false;
    };
    try {
        for await (const chunk of stream) {
            const chunkBuffer = chunk as Buffer;
            const bufferStartOffset = streamOffset - pending.length;
            streamOffset += chunkBuffer.length;
            const buffer = pending.length > 0 ? Buffer.concat([pending, chunkBuffer]) : chunkBuffer;
            let lineStart = 0;
            let newline = buffer.indexOf(10);
            while (newline >= 0) {
                if (!consume(buffer.subarray(lineStart, newline), bufferStartOffset + lineStart)) { stopped = true; break; }
                lineStart = newline + 1;
                newline = buffer.indexOf(10, lineStart);
            }
            if (stopped) break;
            pending = buffer.subarray(lineStart);
        }
        if (!stopped && pending.length > 0) {
            endsWithNewline = false;
            consume(pending, streamOffset - pending.length);
        } else if (sawBytes) {
            endsWithNewline = true;
        }
    } finally {
        stream.destroy();
    }
    return { lineCount: lineIndex, endsWithNewline, corruptedCount };
}

export interface SessionStoreOptions {
    rootDir: string;
    maxSessionsPerUser?: number;
    now?: () => number;
    createId?: () => string;
    /** Test hook for deterministic Windows cleanup failures. */
    removePath?: (target: string) => Promise<void>;
}

export interface CreateSessionOptions {
    beforeEvict?: (session: AgentSessionInfo, sessionDir: string) => Promise<void>;
}

function assertSessionId(value: string): string {
    if (typeof value !== 'string' || !value || value.length > MAX_SESSION_ID_LENGTH
        || !SESSION_ID_PATTERN.test(value) || value === '.' || value === '..'
        || /[. ]$/.test(value) || WINDOWS_RESERVED_NAME.test(value)) {
        throw new Error('Invalid sessionId: use 1-128 letters, digits, underscores or hyphens; Windows reserved names and trailing dots/spaces are forbidden');
    }
    return value;
}

function assertStreamId(value: string): string {
    if (typeof value !== 'string' || !value || value.length > MAX_STREAM_ID_LENGTH
        || value === '.' || value === '..' || /[\\/\0]/.test(value)) {
        throw new Error('Invalid streamId');
    }
    return value;
}

function assertUserId(value: string): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\\/\0]/.test(value) || value === '.' || value === '..') {
        throw new Error('Invalid userId');
    }
    return value;
}

function assertWorkspaceRoot(value: string): string {
    if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) {
        throw new Error('workspace root must be an absolute path');
    }
    return path.resolve(value);
}

function idKey(value: string): string {
    // Session directories are shared by Windows users; rejecting case-only aliases avoids
    // two metadata records resolving to the same directory on a case-insensitive volume.
    return value.toLowerCase();
}

export async function removeSessionPath(target: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= REMOVE_RETRY_DELAYS_MS.length; attempt++) {
        try {
            await fs.rm(target, { recursive: true, force: true });
            return;
        } catch (error: any) {
            lastError = error;
            if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error?.code) || attempt === REMOVE_RETRY_DELAYS_MS.length) break;
            await new Promise((resolve) => setTimeout(resolve, REMOVE_RETRY_DELAYS_MS[attempt]));
        }
    }
    throw new Error(`Failed to remove session path ${target}: ${lastError instanceof Error ? lastError.message : String(lastError)}`, { cause: lastError });
}

export class SessionStore {
    public readonly rootDir: string;
    private readonly maxSessions: number;
    private readonly now: () => number;
    private readonly createId: () => string;
    private readonly removePath: (target: string) => Promise<void>;
    private globalQueue: Promise<unknown> = Promise.resolve();
    private readonly sessionDirectoryCache = new Map<string, string>();
    private readonly eventIndexCache = new Map<string, EventStreamIndex>();
    private readonly eventQueues = new Map<string, Promise<unknown>>();

    constructor(options: SessionStoreOptions) {
        if (!path.isAbsolute(options.rootDir)) throw new Error('SessionStore rootDir must be absolute');
        this.rootDir = path.resolve(options.rootDir);
        this.maxSessions = options.maxSessionsPerUser ?? 100;
        if (!Number.isInteger(this.maxSessions) || this.maxSessions < 1) throw new Error('maxSessionsPerUser must be positive');
        this.now = options.now || Date.now;
        this.createId = options.createId || randomUUID;
        this.removePath = options.removePath || removeSessionPath;
    }

    public async create(params: CreateAgentSessionParams, options: CreateSessionOptions = {}): Promise<{ session: AgentSessionInfo; evicted: AgentSessionInfo[] }> {
        const userId = assertUserId(params.userId);
        const workspaceRoot = assertWorkspaceRoot(params.root);
        const requestedId = params.sessionId === undefined ? undefined : assertSessionId(params.sessionId);
        return this.exclusive(async () => {
            const allSessions = await this.readAllSessions();
            const sessions = allSessions.get(userId) || [];
            if (requestedId) {
                const existing = [...allSessions.values()].flat().find((entry) => idKey(entry.sessionId) === idKey(requestedId));
                if (existing) {
                    if (existing.userId !== userId || existing.workspaceRoot !== workspaceRoot || existing.sessionId !== requestedId) {
                        throw new Error('sessionId already belongs to another session (session IDs are globally unique and case-insensitive)');
                    }
                    return { session: existing, evicted: [] };
                }
            }
            const timestamp = this.now();
            const session: AgentSessionInfo = {
                sessionId: requestedId || assertSessionId(this.createId()),
                userId,
                workspaceRoot,
                title: params.title?.trim() || 'New Agent Session',
                createdAt: timestamp,
                updatedAt: timestamp,
                status: 'idle',
            };
            if ([...allSessions.values()].flat().some((entry) => idKey(entry.sessionId) === idKey(session.sessionId))) {
                throw new Error('sessionId already exists (session IDs are globally unique and case-insensitive)');
            }

            const retained = [...sessions, session].sort(compareSessions);
            const evicted = retained.splice(0, Math.max(0, retained.length - this.maxSessions));
            // Stop workers first, but keep every old directory and metadata record intact until
            // the new directory exists and the new metadata has been atomically committed.
            for (const stale of evicted) {
                const staleDir = this.getSessionDir(userId, stale.sessionId);
                await options.beforeEvict?.(stale, staleDir);
                this.dropEventIndexCache(staleDir);
            }
            const sessionDir = this.getSessionDir(userId, session.sessionId);
            await fs.mkdir(sessionDir, { recursive: true });
            await this.writeSessions(userId, retained);
            this.sessionDirectoryCache.set(idKey(session.sessionId), sessionDir);
            for (const stale of evicted) this.sessionDirectoryCache.delete(idKey(stale.sessionId));

            // A failure here is explicit and retryable: metadata never points at the removed old
            // directory. list() reconciles these now-orphaned directories on a later call.
            for (const stale of evicted) {
                await this.removePath(this.getSessionDir(userId, stale.sessionId));
            }
            return { session, evicted };
        });
    }

    public async list(userIdValue: string): Promise<AgentSessionInfo[]> {
        const userId = assertUserId(userIdValue);
        return this.exclusive(async () => {
            const sessions = (await this.readSessions(userId)).sort(compareSessions);
            await this.reconcileOrphans(userId, sessions);
            return sessions;
        });
    }

    public async get(sessionIdValue: string): Promise<AgentSessionInfo | null> {
        const sessionId = assertSessionId(sessionIdValue);
        return this.exclusive(async () => {
            const userId = await this.findUserId(sessionId);
            if (!userId) return null;
            return (await this.readSessions(userId)).find((session) => session.sessionId === sessionId) || null;
        });
    }

    public async update(sessionIdValue: string, patch: { title?: string; status?: AgentSessionStatus }): Promise<AgentSessionInfo> {
        const sessionId = assertSessionId(sessionIdValue);
        return this.exclusive(async () => {
            const userId = await this.findUserId(sessionId);
            if (!userId) throw new Error(`Agent session not found: ${sessionId}`);
            const sessions = await this.readSessions(userId);
            const session = sessions.find((entry) => entry.sessionId === sessionId);
            if (!session) throw new Error(`Agent session not found: ${sessionId}`);
            if (patch.title !== undefined) session.title = patch.title.trim() || session.title;
            if (patch.status !== undefined) session.status = patch.status;
            session.updatedAt = this.now();
            await this.writeSessions(userId, sessions);
            return { ...session };
        });
    }

    public async delete(sessionIdValue: string): Promise<void> {
        const sessionId = assertSessionId(sessionIdValue);
        await this.exclusive(async () => {
            const userId = await this.findUserId(sessionId);
            if (!userId) return;
            const sessions = await this.readSessions(userId);
            // Remove data before committing metadata removal, so an I/O failure remains retryable.
            const sessionDir = this.getSessionDir(userId, sessionId);
            this.dropEventIndexCache(sessionDir);
            await this.removePath(sessionDir);
            await this.writeSessions(userId, sessions.filter((entry) => entry.sessionId !== sessionId));
            this.sessionDirectoryCache.delete(idKey(sessionId));
        });
    }

    public getSessionDir(userIdValue: string, sessionIdValue: string): string {
        const userId = assertUserId(userIdValue);
        const sessionId = assertSessionId(sessionIdValue);
        const dir = path.resolve(this.getUserDir(userId), 'sessions', sessionId);
        const parent = path.resolve(this.getUserDir(userId), 'sessions');
        if (path.dirname(dir) !== parent) throw new Error('Invalid session directory');
        return dir;
    }

    public async getSessionDirForId(sessionId: string): Promise<string> {
        const cached = this.sessionDirectoryCache.get(idKey(sessionId));
        if (cached) return cached;
        const session = await this.get(sessionId);
        if (!session) throw new Error(`Agent session not found: ${sessionId}`);
        const dir = this.getSessionDir(session.userId, session.sessionId);
        this.sessionDirectoryCache.set(idKey(sessionId), dir);
        return dir;
    }

    public async clearSessionData(sessionId: string): Promise<void> {
        const dir = await this.getSessionDirForId(sessionId);
        this.dropEventIndexCache(dir);
        // 清空聊天保留 images/inbox：方向键召回历史指令后可凭 attachmentId 再次发送。
        // 删除/淘汰会话仍删除整个 sessionDir；转换缓存不需要保留。
        await Promise.all(['todo', 'memory', 'evaluation', 'journal', 'responses', 'events', 'chat-history', 'command'].map((name) => (
            this.removePath(path.join(dir, name))
        )));
        await Promise.all([
            this.removePath(path.join(dir, 'events.jsonl')),
            this.removePath(path.join(dir, 'images', 'converted')),
        ]);
    }

    public async appendEvent(sessionId: string, event: unknown): Promise<void> {
        await this.appendEvents(sessionId, [event]);
    }

    /** Append a stream batch with one data write and one sidecar write, preserving row order. */
    public async appendEvents(sessionId: string, events: readonly unknown[]): Promise<void> {
        if (events.length === 0) return;
        const dir = await this.getSessionDirForId(sessionId);
        const eventsDir = path.join(dir, 'events');
        const streamIds = new Set(events.map(event => assertStreamId(
            typeof (event as any)?.streamId === 'string' ? (event as any).streamId : 'unknown',
        )));
        if (streamIds.size !== 1) throw new Error('An event batch must belong to exactly one stream');
        const streamId = [...streamIds][0];
        const eventFile = this.getEventFile(eventsDir, streamId);
        const indexFile = this.getEventIndexFile(eventsDir, streamId);
        await this.exclusiveEvent(eventFile, async () => {
            await fs.mkdir(eventsDir, { recursive: true });
            const previous = await this.ensureEventStreamIndex(eventFile, indexFile, sessionId, streamId);
            const next: EventStreamIndex = { ...previous, checkpoints: [...previous.checkpoints] };
            let fileSize = previous.fileSize;
            let endsWithNewline = previous.endsWithNewline;
            let lineCount = previous.lineCount;
            const rows: string[] = [];
            for (const event of events) {
                const separator = fileSize > 0 && !endsWithNewline ? '\n' : '';
                const serialized = JSON.stringify(event);
                const row = `${separator}${serialized}\n`;
                const byteOffset = fileSize + Buffer.byteLength(separator, 'utf8');
                rows.push(row);
                fileSize += Buffer.byteLength(row, 'utf8');
                endsWithNewline = true;
                const normalized = normalizeEvent(event, lineCount);
                if (normalized) applyEventToIndex(next, normalized, lineCount, byteOffset);
                lineCount++;
            }
            await fs.appendFile(eventFile, rows.join(''), 'utf8');
            next.fileSize = fileSize;
            next.lineCount = lineCount;
            next.endsWithNewline = endsWithNewline;
            // JSONL is authoritative. A torn sidecar is rebuilt from the data on the next read.
            await this.writeEventStreamIndex(indexFile, next);
            this.eventIndexCache.set(indexFile, next);
        });
    }

    public async listEventStreams(sessionId: string): Promise<AgentEventStreamInfo[]> {
        const eventsDir = path.join(await this.getSessionDirForId(sessionId), 'events');
        let files;
        try {
            files = await fs.readdir(eventsDir, { withFileTypes: true });
        } catch (error: any) {
            if (error?.code === 'ENOENT') return [];
            throw error;
        }
        const streams: AgentEventStreamInfo[] = [];
        for (const file of files) {
            if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
            try {
                const streamId = assertStreamId(decodeURIComponent(file.name.slice(0, -'.jsonl'.length)));
                const eventFile = this.getEventFile(eventsDir, streamId);
                const index = await this.ensureEventStreamIndex(eventFile, this.getEventIndexFile(eventsDir, streamId), sessionId, streamId);
                streams.push({
                    sessionId,
                    streamId,
                    traceId: index.traceId,
                    active: false,
                    terminal: index.terminal,
                    eventCount: index.eventCount,
                    firstSeq: index.firstSeq,
                    latestSeq: index.latestSeq,
                    startedAt: index.startedAt,
                    updatedAt: index.updatedAt,
                });
            } catch (error) {
                console.warn('[SessionStore] Skipping unreadable event stream file:', file.name, error);
            }
        }
        return streams.sort((left, right) => left.streamId.localeCompare(right.streamId));
    }

    public async readEventStream(
        sessionId: string,
        streamIdValue: string,
        afterSeq = 0,
        limit = DEFAULT_EVENT_READ_LIMIT,
    ): Promise<AgentEventStreamReadResult> {
        const streamId = assertStreamId(streamIdValue);
        if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error('afterSeq must be a non-negative integer');
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit must be a positive integer');
        const effectiveLimit = Math.min(limit, MAX_EVENT_READ_LIMIT);
        const eventsDir = path.join(await this.getSessionDirForId(sessionId), 'events');
        const eventFile = this.getEventFile(eventsDir, streamId);
        const indexFile = this.getEventIndexFile(eventsDir, streamId);
        let index = await this.ensureEventStreamIndex(eventFile, indexFile, sessionId, streamId);
        const entries: AgentEventStreamEntry[] = [];
        const scanPage = async () => {
            entries.length = 0;
            let checkpoint: EventCheckpoint | undefined;
            for (let position = index.checkpoints.length - 1; position >= 0; position--) {
                if (index.checkpoints[position].seq <= afterSeq) { checkpoint = index.checkpoints[position]; break; }
            }
            let firstEvent = true;
            await scanEventFile(eventFile, {
                byteOffset: checkpoint?.byteOffset ?? 0,
                lineIndex: checkpoint?.lineIndex ?? 0,
            }, (normalized) => {
                // A same-size but damaged sidecar must not silently select the wrong window.
                if (firstEvent && checkpoint && normalized.seq !== checkpoint.seq) throw new Error(`Event stream checkpoint mismatch: expected ${checkpoint.seq} at ${checkpoint.byteOffset}, got ${normalized.seq}`);
                firstEvent = false;
                if (normalized.seq > afterSeq) entries.push({ seq: normalized.seq, event: normalized.event });
                return entries.length <= effectiveLimit;
            });
        };
        try {
            await scanPage();
        } catch (error: any) {
            if (error?.code === 'ENOENT') return { entries: [], latestSeq: 0, hasMore: false, active: false, terminal: false };
            if (typeof error?.message !== 'string' || !error.message.startsWith('Event stream checkpoint mismatch')) throw error;
            index = await this.rebuildEventStreamIndex(eventFile, indexFile, sessionId, streamId);
            await scanPage();
        }
        const hasMore = entries.length > effectiveLimit;
        if (hasMore) entries.pop();
        return {
            entries,
            latestSeq: index.latestSeq,
            hasMore,
            active: false,
            terminal: index.terminal,
        };
    }

    private async ensureEventStreamIndex(
        eventFile: string,
        indexFile: string,
        sessionId: string,
        streamId: string,
    ): Promise<EventStreamIndex> {
        let fileSize: number;
        try { fileSize = (await fs.stat(eventFile)).size; }
        catch (error: any) {
            if (error?.code === 'ENOENT') return emptyEventStreamIndex();
            throw error;
        }
        const cached = this.eventIndexCache.get(indexFile);
        if (cached && cached.fileSize === fileSize) return cached;
        try {
            const stored: unknown = JSON.parse(await fs.readFile(indexFile, 'utf8'));
            if (isValidEventStreamIndex(stored, fileSize)) {
                this.eventIndexCache.set(indexFile, stored);
                return stored;
            }
        } catch (error: any) {
            if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
        return this.rebuildEventStreamIndex(eventFile, indexFile, sessionId, streamId, fileSize);
    }

    private async rebuildEventStreamIndex(
        eventFile: string,
        indexFile: string,
        sessionId: string,
        streamId: string,
        knownFileSize?: number,
    ): Promise<EventStreamIndex> {
        const index = emptyEventStreamIndex();
        const scanned = await scanEventFile(eventFile, { byteOffset: 0, lineIndex: 0 }, (normalized, lineIndex, byteOffset) => {
            applyEventToIndex(index, normalized, lineIndex, byteOffset);
        });
        index.fileSize = knownFileSize ?? (await fs.stat(eventFile)).size;
        index.lineCount = scanned.lineCount;
        index.endsWithNewline = scanned.endsWithNewline;
        if (scanned.corruptedCount > 0) {
            console.warn(`[SessionStore] Skipped ${scanned.corruptedCount} corrupted event line(s) in ${sessionId}/${streamId}`);
        }
        await this.writeEventStreamIndex(indexFile, index);
        this.eventIndexCache.set(indexFile, index);
        return index;
    }

    private async writeEventStreamIndex(indexFile: string, index: EventStreamIndex): Promise<void> {
        await fs.mkdir(path.dirname(indexFile), { recursive: true });
        // A torn sidecar is self-healing, so paying for a Windows rename on every event is not
        // necessary. The JSONL append remains the source of truth.
        await fs.writeFile(indexFile, JSON.stringify(index), 'utf8');
    }

    private getEventFile(eventsDir: string, streamId: string): string {
        const file = path.resolve(eventsDir, `${encodeURIComponent(assertStreamId(streamId))}.jsonl`);
        if (path.dirname(file) !== path.resolve(eventsDir)) throw new Error('Invalid stream event path');
        return file;
    }

    private getEventIndexFile(eventsDir: string, streamId: string): string {
        const file = path.resolve(eventsDir, `${encodeURIComponent(assertStreamId(streamId))}.index.json`);
        if (path.dirname(file) !== path.resolve(eventsDir)) throw new Error('Invalid stream index path');
        return file;
    }

    private dropEventIndexCache(sessionDir: string): void {
        const prefix = `${path.join(sessionDir, 'events')}${path.sep}`;
        for (const key of this.eventIndexCache.keys()) if (key.startsWith(prefix)) this.eventIndexCache.delete(key);
    }

    private async exclusiveEvent<T>(key: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.eventQueues.get(key) || Promise.resolve();
        const current = previous.then(operation, operation);
        const queued = current.then(() => undefined, () => undefined);
        this.eventQueues.set(key, queued);
        try { return await current; }
        finally { if (this.eventQueues.get(key) === queued) this.eventQueues.delete(key); }
    }

    private getUserDir(userId: string): string {
        return path.join(this.rootDir, 'users', encodeURIComponent(userId));
    }

    private getMetadataFile(userId: string): string {
        return path.join(this.getUserDir(userId), 'sessions.json');
    }

    private async readSessions(userId: string): Promise<AgentSessionInfo[]> {
        const file = this.getMetadataFile(userId);
        try {
            const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
            if (!Array.isArray(parsed)) {
                const invalid = new Error(`Invalid session metadata for ${userId}: expected an array`) as Error & { sessionMetadataInvalid?: boolean };
                invalid.sessionMetadataInvalid = true;
                throw invalid;
            }
            return parsed.filter((entry): entry is AgentSessionInfo => Boolean(entry)
                && typeof entry.sessionId === 'string'
                && entry.userId === userId
                && typeof entry.workspaceRoot === 'string');
        } catch (error: any) {
            if (error?.code === 'ENOENT') return [];
            // 单个用户的 sessions.json 损坏不能让整份会话列表（含其它用户）读取失败：
            // 隔离为 *.corrupt-<ts> 后按「无会话」继续；真实会话目录由 reconcileOrphans 保护（见下）。
            if (error instanceof SyntaxError || error?.sessionMetadataInvalid) {
                const backup = `${file}.corrupt-${Date.now()}`;
                await fs.rename(file, backup).catch(() => undefined);
                console.warn(`[SessionStore] 会话元数据损坏，已隔离为 ${backup}：`, error instanceof Error ? error.message : String(error));
                return [];
            }
            throw error;
        }
    }

    /**
     * 元数据被隔离后，「目录存在但元数据里没有」是正常现象，不能按孤儿删除（那会丢真实会话数据）。
     * 隔离文件本身即持久标记：重启后依然跳过该用户的孤儿回收，直到人工确认。
     */
    private async hasQuarantinedMetadata(userId: string): Promise<boolean> {
        try {
            const entries = await fs.readdir(this.getUserDir(userId));
            return entries.some((name) => name.startsWith('sessions.json.corrupt-'));
        } catch (error: any) {
            if (error?.code === 'ENOENT') return false;
            throw error;
        }
    }

    private async readAllSessions(): Promise<Map<string, AgentSessionInfo[]>> {
        const result = new Map<string, AgentSessionInfo[]>();
        let entries;
        try {
            entries = await fs.readdir(path.join(this.rootDir, 'users'), { withFileTypes: true });
        } catch (error: any) {
            if (error?.code === 'ENOENT') return result;
            throw error;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            let userId: string;
            try {
                userId = decodeURIComponent(entry.name);
            } catch {
                // 目录名含非法 percent 编码（如 "%zz"）时 decodeURIComponent 会抛 URIError；
                // 单个坏目录不应让整份会话列表读取失败。
                console.warn('[SessionStore] Skipping undecodable user directory:', entry.name);
                continue;
            }
            result.set(userId, await this.readSessions(userId));
        }
        return result;
    }

    private async writeSessions(userId: string, sessions: AgentSessionInfo[]): Promise<void> {
        const file = this.getMetadataFile(userId);
        await fs.mkdir(path.dirname(file), { recursive: true });
        const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        try {
            await fs.writeFile(temp, `${JSON.stringify(sessions.sort(compareSessions), null, 2)}\n`, 'utf8');
            for (let attempt = 0; attempt <= REMOVE_RETRY_DELAYS_MS.length; attempt++) {
                try {
                    await fs.rename(temp, file);
                    break;
                } catch (error: any) {
                    if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === REMOVE_RETRY_DELAYS_MS.length) {
                        throw error;
                    }
                    await new Promise((resolve) => setTimeout(resolve, REMOVE_RETRY_DELAYS_MS[attempt]));
                }
            }
        } finally {
            await fs.unlink(temp).catch(() => undefined);
        }
    }

    private async findUserId(sessionId: string): Promise<string | null> {
        const cached = this.sessionDirectoryCache.get(idKey(sessionId));
        if (cached) {
            const name = path.basename(path.dirname(path.dirname(cached)));
            try {
                const userId = decodeURIComponent(name);
                if ((await this.readSessions(userId)).some((session) => session.sessionId === sessionId)) return userId;
            } catch { /* stale cache: rebuild below */ }
            this.sessionDirectoryCache.delete(idKey(sessionId));
        }
        for (const [userId, sessions] of await this.readAllSessions()) {
            for (const session of sessions) {
                this.sessionDirectoryCache.set(idKey(session.sessionId), this.getSessionDir(userId, session.sessionId));
            }
            if (sessions.some((session) => session.sessionId === sessionId)) return userId;
        }
        return null;
    }

    private async reconcileOrphans(userId: string, sessions: AgentSessionInfo[]): Promise<void> {
        if (await this.hasQuarantinedMetadata(userId)) {
            console.warn(`[SessionStore] 会话元数据曾损坏，跳过 ${userId} 的孤儿目录回收以避免误删真实会话`);
            return;
        }
        const parent = path.join(this.getUserDir(userId), 'sessions');
        let entries;
        try {
            entries = await fs.readdir(parent, { withFileTypes: true });
        } catch (error: any) {
            if (error?.code === 'ENOENT') return;
            throw error;
        }
        const known = new Set(sessions.map((session) => idKey(session.sessionId)));
        for (const entry of entries) {
            if (!entry.isDirectory() || !SESSION_ID_PATTERN.test(entry.name) || WINDOWS_RESERVED_NAME.test(entry.name)) continue;
            if (!known.has(idKey(entry.name))) await this.removePath(path.join(parent, entry.name));
        }
    }

    private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const previous = this.globalQueue;
        const current = previous.then(operation, operation);
        this.globalQueue = current.then(() => undefined, () => undefined);
        return current;
    }
}

export function compareSessions(left: AgentSessionInfo, right: AgentSessionInfo): number {
    return left.createdAt - right.createdAt || left.sessionId.localeCompare(right.sessionId);
}
