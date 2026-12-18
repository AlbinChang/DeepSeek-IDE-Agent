import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSessionManager } from './AgentSessionManager.js';
import { LLMRequestJournal } from '@/services/LLMRequestJournal.js';
import { SessionStore } from './SessionStore.js';
import { resolveStagedImages } from '@/services/AgentVisionService.js';
import type { AgentMainToWorkerMessage, AgentWorkerHandle, AgentWorkerSpawner, AgentWorkerToMainMessage } from './workerProtocol.js';
import type { AgentStreamEvent } from './types.js';
class FakeHandle implements AgentWorkerHandle {
    public readonly workerId: string;
    public readonly pid: number;
    public killed = false;
    public killCount = 0;
    public shutdownRequested = false;
    public chats: AgentMainToWorkerMessage[] = [];
    private readonly messages = new Set<(message: AgentWorkerToMainMessage) => void>();
    private readonly exits = new Set<(code: number | null) => void>();
    private readonly pendingInit = new Set<Extract<AgentMainToWorkerMessage, { type: 'init';
    }>>();
    private exited = false;
    constructor(public readonly sessionId: string, private readonly owner: FakeSpawner) {
        this.workerId = `fake-${sessionId}`;
        this.pid = owner.nextPid++;
    }
    public postMessage(message: AgentMainToWorkerMessage): void { if (message.type === 'init') {
            if (this.owner.hangInit)
                this.pendingInit.add(message); else
                queueMicrotask(() => this.emit({ type: 'response', requestId: message.requestId, success: true, result: { pid: this.pid } }));
        } else if (message.type === 'chat') { this.chats.push(message);
            this.owner.active.set(message.params.streamId!, this);
            this.emit({ type: 'event', sessionId: this.sessionId, streamId: message.params.streamId!, event: { type: 'init' } });
            if (this.owner.autoComplete)
                queueMicrotask(() => this.complete(message.params.streamId!));
        } else if (message.type === 'cancel') { if (!this.owner.ignoreCancel)
                this.complete(message.streamId, 'cancelled');
        } else if (message.type === 'clear' || message.type === 'context:update') { if (message.type === 'clear')
                this.owner.cleared.push(this.sessionId);
            queueMicrotask(() => this.emit({ type: 'response', requestId: message.requestId, success: true, result: { success: true } }));
        } else if (message.type === 'context:get') {
            queueMicrotask(() => this.emit({ type: 'response', requestId: message.requestId, success: true, result: { success: true, context: null } }));
        } else if (message.type === 'recovery:get') {
            queueMicrotask(() => this.emit({ type: 'response', requestId: message.requestId, success: true, result: { success: true, recovery: null } }));
        } else if (message.type === 'tool:execute') { this.owner.toolExecutions.push(message);
            if (!this.owner.holdTools) { queueMicrotask(() => this.emit({
                    type: 'response', requestId: message.requestId, success: true,
                    result: { sessionId: message.params.sessionId, toolName: message.params.toolName }, }));
            }
        } else if (message.type === 'tool:cancel') { this.owner.cancelledTools.push(message.requestId);
            queueMicrotask(() => this.emit({
                type: 'response', requestId: message.requestId, success: false, error: 'cancelled', }));
        } else if (message.type === 'shutdown') { this.shutdownRequested = true;
            if (this.owner.ignoreCancel)
                return;
            const completeShutdown = () => {
                this.emit({ type: 'response', requestId: message.requestId, success: true });
                this.exit(0);
            };
            if (this.owner.shutdownDelayMs > 0)
                setTimeout(completeShutdown, this.owner.shutdownDelayMs); else
                queueMicrotask(completeShutdown);
        }
    }
    public complete(streamId: string, content = 'ok'): void { if (!this.owner.active.has(streamId))
            return;
        this.owner.active.delete(streamId);
        this.emit({ type: 'event', sessionId: this.sessionId, streamId, event: { type: 'text', content: `${this.sessionId}:${content}` } });
        this.emit({ type: 'event', sessionId: this.sessionId, streamId, event: { type: 'done', content: content === 'cancelled' ? 'cancelled' : undefined } });
        const chat = this.chats.find((message) => message.type === 'chat' && message.params.streamId === streamId) as any;
        queueMicrotask(() => this.emit({ type: 'response', requestId: chat.requestId, success: true }));
    }
    public releaseInit(): void { for (const message of this.pendingInit) {
            this.emit({ type: 'response', requestId: message.requestId, success: true, result: { pid: this.pid } });
        }
        this.pendingInit.clear();
    }
    public crash(): void { this.exit(1); }
    public async kill(): Promise<void> { this.killCount++; this.killed = true; this.exit(0); }
    public onMessage(listener: (message: AgentWorkerToMainMessage) => void): () => void { this.messages.add(listener); return () => this.messages.delete(listener); }
    public onExit(listener: (code: number | null) => void): () => void { this.exits.add(listener); return () => this.exits.delete(listener); }
    private emit(message: AgentWorkerToMainMessage): void { for (const listener of this.messages)
            listener(message);
    }
    private exit(code: number): void { if (this.exited)
            return;
        this.exited = true;
        for (const listener of this.exits)
            listener(code);
    }
}
class FakeSpawner implements AgentWorkerSpawner {
    public readonly handles: FakeHandle[] = [];
    public readonly active = new Map<string, FakeHandle>();
    public readonly cleared: string[] = [];
    public readonly toolExecutions: Extract<AgentMainToWorkerMessage, { type: 'tool:execute';
    }>[] = [];
    public readonly cancelledTools: string[] = [];
    public holdTools = false;
    public autoComplete = false;
    public ignoreCancel = false;
    public hangInit = false;
    public shutdownDelayMs = 0;
    public nextPid = 1000;
    public spawn(request: any): AgentWorkerHandle { const handle = new FakeHandle(request.session.sessionId, this);
        this.handles.push(handle);
        return handle;
    }
}
async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
    for (let index = 0; index < 100; index++) { if (await predicate())
            return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for condition');
}
let tempDir = '';
beforeEach(async () => { tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-session-manager-')); });
afterEach(async () => { await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
function setup(maxSessionsPerUser = 100, requestTimeoutMs = 1000, idleTimeoutMs = 0, clearForceGraceMs = 3000) {
    const events: AgentStreamEvent[] = [];
    const spawner = new FakeSpawner();
    const store = new SessionStore({ rootDir: path.join(tempDir, 'state'), maxSessionsPerUser });
    const manager = new AgentSessionManager({ store, spawner, events,
        paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
        onEvent: (event) => events.push(event), requestTimeoutMs, idleTimeoutMs, clearForceGraceMs, } as any);
    return { manager, spawner, store, events };
}
describe('AgentSessionManager', () => {
    it('stages image bytes into the session inbox and removes them with the session directory', async () => {
        const { manager, store } = setup();
        await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'staged' });
        const result = await manager.stageImages({ sessionId: 'staged',
            images: [{ name: 'clipboard.png', data: new Uint8Array([1, 2, 3]) }], });
        expect(result.attachments).toHaveLength(1);
        expect(result.attachments[0].name).toBe('clipboard.png');
        expect(result.attachments[0].size).toBe(3);
        const inbox = path.join(store.getSessionDir('u', 'staged'), 'images', 'inbox');
        const files = await fs.readdir(inbox);
        expect(files).toHaveLength(1);
        expect(files[0].startsWith(`${result.attachments[0].attachmentId}-`)).toBe(true);
        expect(await fs.readFile(path.join(inbox, files[0]))).toEqual(Buffer.from([1, 2, 3]));
        await manager.deleteSession('staged');
        await expect(fs.access(inbox)).rejects.toBeTruthy();
    });
    it('keeps staged inbox images resolvable after clear for instruction-history recall', async () => {
        const { manager, store } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'recall' });
        const staged = await manager.stageImages({ sessionId: 'recall',
            images: [{ name: 'recall.png', data: new Uint8Array([9, 8, 7]) }], });
        const attachmentId = staged.attachments[0].attachmentId;
        const sessionDir = store.getSessionDir('u', 'recall');
        const inbox = path.join(sessionDir, 'images', 'inbox');
        await manager.clearSession({ sessionId: 'recall', userId: 'u', workspaceRoot: root });
        const files = await fs.readdir(inbox);
        expect(files).toHaveLength(1);
        expect(await fs.readFile(path.join(inbox, files[0]))).toEqual(Buffer.from([9, 8, 7]));
        const resolved = await resolveStagedImages([{ attachmentId }], sessionDir);
        expect(resolved).toEqual([expect.objectContaining({ attachmentId, name: 'recall.png', size: 3, })]);
        await manager.deleteSession('recall');
        await expect(fs.access(inbox)).rejects.toBeTruthy();
    });
    it('rejects illegal image payloads before writing to the session directory', async () => {
        const { manager } = setup();
        await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'invalid' });
        await expect(manager.stageImages({ sessionId: 'invalid',
            images: [{ name: 'note.txt', data: new Uint8Array([1]) }], })).rejects.toThrow('不支持的图片文件名');
        await expect(manager.stageImages({ sessionId: 'invalid',
            images: [{ name: 'image.png', data: 'base64-string' as any }],
        })).rejects.toThrow('Uint8Array/ArrayBuffer');
    });
    it('stages images immediately while a chat is running on the same session', async () => {
        const { manager, spawner, store, events } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'stage-during-chat' });
        const stream = manager.startChat({
            sessionId: 'stage-during-chat', userId: 'u', userInstruct: 'long running', traceId: 'long', });
        await waitFor(() => spawner.active.has(stream));
        const result = await manager.stageImages({ sessionId: 'stage-during-chat',
            images: [{ name: 'queued.png', data: new Uint8Array([7, 8, 9]) }], });
        expect(result.attachments).toHaveLength(1);
        const inbox = path.join(store.getSessionDir('u', 'stage-during-chat'), 'images', 'inbox');
        const files = await fs.readdir(inbox);
        expect(files[0].endsWith('-queued.png')).toBe(true);
        spawner.active.get(stream)!.complete(stream);
        await waitFor(() => events.some((event) => event.streamId === stream && event.type === 'done'));
        await manager.shutdown();
    });
    it('allows the event callback to be configured after an earlier get-only initialization', async () => {
        const { manager, spawner } = setup();
        const events: AgentStreamEvent[] = [];
        manager.setOnEvent((event) => events.push(event));
        await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'late-callback' });
        const stream = manager.startChat({ sessionId: 'late-callback', userId: 'u', userInstruct: 'run', traceId: 'late' });
        await waitFor(() => spawner.active.has(stream));
        spawner.active.get(stream)!.complete(stream);
        await waitFor(() => events.some((event) => event.streamId === stream && event.type === 'done'));
        await manager.shutdown();
    });
    it('uses independent workers in parallel and routes events by sessionId/streamId', async () => {
        const { manager, spawner, events } = setup();
        const root = path.join(tempDir, 'workspace');
        const first = (await manager.createSession({ userId: 'u', root, sessionId: 'one' })).session;
        const second = (await manager.createSession({ userId: 'u', root, sessionId: 'two' })).session;
        const streamOne = manager.startChat({ sessionId: first.sessionId, userId: 'u', userInstruct: 'first', traceId: 't1' });
        const streamTwo = manager.startChat({ sessionId: second.sessionId, userId: 'u', userInstruct: 'second', traceId: 't2' });
        await waitFor(() => spawner.active.size === 2);
        expect(spawner.handles).toHaveLength(2);
        expect(spawner.handles[0].pid).not.toBe(spawner.handles[1].pid);
        spawner.active.get(streamOne)!.complete(streamOne);
        spawner.active.get(streamTwo)!.complete(streamTwo);
        await waitFor(() => events.filter((event) => event.type === 'done').length === 2);
        expect(events.find((event) => event.type === 'text' && event.streamId === streamOne)?.sessionId).toBe('one');
        expect(events.find((event) => event.type === 'text' && event.streamId === streamTwo)?.sessionId).toBe('two');
        await manager.shutdown();
    });
    it('lists only active sessions in the target workspace and removes them after terminal events', async () => {
        const { manager, spawner, events } = setup();
        const rootA = path.join(tempDir, 'workspace-a');
        const rootB = path.join(tempDir, 'workspace-b');
        await manager.createSession({ userId: 'u', root: rootA, sessionId: 'a' });
        await manager.createSession({ userId: 'u', root: rootA, sessionId: 'idle-a' });
        await manager.createSession({ userId: 'u', root: rootB, sessionId: 'b' });
        const streamA = manager.startChat({ sessionId: 'a', userId: 'u', userInstruct: 'run-a', traceId: 'a' });
        const streamB = manager.startChat({ sessionId: 'b', userId: 'u', userInstruct: 'run-b', traceId: 'b' });
        await waitFor(() => spawner.active.has(streamA) && spawner.active.has(streamB));
        await expect(manager.listActiveSessionIdsForWorkspace('u', rootA)).resolves.toEqual(['a']);
        await expect(manager.listActiveSessionIdsForWorkspace('u', rootB)).resolves.toEqual(['b']);
        await expect(manager.listActiveSessionIdsForWorkspace('u', tempDir)).resolves.toEqual([]);
        spawner.active.get(streamA)!.complete(streamA);
        await waitFor(() => events.some(event => event.streamId === streamA && event.type === 'done'));
        await expect(manager.listActiveSessionIdsForWorkspace('u', rootA)).resolves.toEqual([]);
        spawner.active.get(streamB)!.complete(streamB);
        await waitFor(() => events.some(event => event.streamId === streamB && event.type === 'done'));
        await manager.shutdown();
    });
    it('serializes chats in one session and isolates cancel/clear/eviction to the target', async () => {
        const { manager, spawner, store, events } = setup(1);
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'target' });
        const stream = manager.startChat({ sessionId: 'target', userId: 'u', userInstruct: 'run', traceId: 't' });
        await waitFor(() => spawner.active.has(stream));
        manager.cancel(stream);
        await waitFor(() => events.some((event) => event.streamId === stream && event.type === 'done'));
        expect(events.find((event) => event.streamId === stream && event.type === 'done')?.content).toBe('cancelled');
        const second = await manager.createSession({ userId: 'u', root, sessionId: 'other' });
        expect(second.evicted[0].sessionId).toBe('target');
        expect(spawner.handles[0].killed).toBe(true);
        await expect(store.get('target')).resolves.toBeNull();
        const otherStream = manager.startChat({ sessionId: 'other', userId: 'u', userInstruct: 'run', traceId: 'other' });
        await waitFor(() => spawner.active.has(otherStream));
        await manager.clearSession({ sessionId: 'other', userId: 'u', workspaceRoot: root });
        expect(spawner.cleared).toEqual(['other']);
        await manager.shutdown();
    });
    it('rejects forged userId/root before any worker request and uses authoritative chat values', async () => {
        const { manager, spawner, events } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'owner', root, sessionId: 'secure' });
        const forged = manager.startChat({ sessionId: 'secure', userId: 'attacker', root, userInstruct: 'bad', traceId: 'bad' });
        await waitFor(() => events.some((event) => event.streamId === forged && event.type === 'error'));
        expect(spawner.handles).toHaveLength(0);
        await expect(manager.getRecovery({ sessionId: 'secure', userId: 'attacker', root })).rejects.toThrow('does not match');
        await expect(manager.clearSession({ sessionId: 'secure', userId: 'owner', workspaceRoot: path.join(tempDir, 'other') })).rejects.toThrow('does not match');
        await expect(manager.updateContext('secure', { userId: 'attacker', workspaceRoot: root })).rejects.toThrow('does not match');
        await expect(manager.getContext('secure', 'attacker', root)).rejects.toThrow('does not match');
        const valid = manager.startChat({ sessionId: 'secure', userId: 'owner', root, userInstruct: 'ok', traceId: 'ok' });
        await waitFor(() => spawner.active.has(valid));
        const chat = spawner.handles[0].chats[0] as any;
        expect(chat.params.userId).toBe('owner');
        expect(chat.params.root).toBe(root);
        spawner.active.get(valid)!.complete(valid);
        await manager.shutdown();
    });
    it('times out hung init, force-kills the worker, and rejects the pending start', async () => {
        const { manager, spawner, events } = setup(100, 25);
        spawner.hangInit = true;
        await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'hung' });
        const stream = manager.startChat({ sessionId: 'hung', userId: 'u', userInstruct: 'run', traceId: 'hung' });
        await waitFor(() => events.some((event) => event.streamId === stream && event.type === 'error'));
        expect(spawner.handles[0].killed).toBe(true);
        expect(events.find((event) => event.streamId === stream && event.type === 'error')?.content).toContain('timed out');
        await manager.shutdown();
    });
    it('marks session metadata error after an abnormal worker exit', async () => {
        const { manager, spawner, store } = setup();
        await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'crash' });
        const stream = manager.startChat({ sessionId: 'crash', userId: 'u', userInstruct: 'run', traceId: 'crash' });
        await waitFor(() => spawner.active.has(stream));
        spawner.handles[0].crash();
        await waitFor(() => store.get('crash').then((session) => session?.status === 'error').catch(() => false));
        expect((await store.get('crash'))?.status).toBe('error');
        await manager.shutdown();
    });
    it('assigns contiguous per-stream seq values and merges active/terminal replay metadata after flushing writes', async () => {
        const { manager, spawner, events } = setup();
        await manager.createSession({ userId: 'u', root: tempDir, sessionId: 'replay' });
        const streamId = manager.startChat({ sessionId: 'replay', userId: 'u', userInstruct: 'run', traceId: 'trace-replay' });
        await waitFor(() => events.some((event) => event.streamId === streamId && event.type === 'init'));
        await expect(manager.listEventStreams('replay')).resolves.toEqual([expect.objectContaining({
                sessionId: 'replay', streamId, traceId: 'trace-replay', active: true,
                terminal: false, eventCount: 1, firstSeq: 1, latestSeq: 1, })]);
        spawner.active.get(streamId)!.complete(streamId);
        await waitFor(() => events.some((event) => event.streamId === streamId && event.type === 'done'));
        const replay = await manager.readEventStream('replay', streamId);
        expect(replay.entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
        expect(replay.entries.map((entry) => entry.event.type)).toEqual(['init', 'text', 'done']);
        expect(events.filter((event) => event.streamId === streamId).map((event) => event.seq)).toEqual([1, 2, 3]);
        expect(replay).toMatchObject({ latestSeq: 3, hasMore: false, active: false, terminal: true });
        await expect(manager.listEventStreams('replay')).resolves.toEqual([expect.objectContaining({
                streamId, active: false, terminal: true, eventCount: 3, latestSeq: 3, })]);
        manager.startChat({ sessionId: 'replay', userId: 'u', userInstruct: 'again', traceId: 'trace-replay', streamId });
        await waitFor(() => spawner.active.has(streamId));
        spawner.active.get(streamId)!.complete(streamId);
        await waitFor(() => events.filter((event) => event.streamId === streamId).length === 6);
        const resumed = await manager.readEventStream('replay', streamId, 3);
        expect(resumed.entries.map((entry) => entry.seq)).toEqual([4, 5, 6]);
        await manager.shutdown();
    });
    it('persists crash terminal events so they can be read after the worker exits', async () => {
        const { manager, spawner, events } = setup();
        await manager.createSession({ userId: 'u', root: tempDir, sessionId: 'crash-replay' });
        const streamId = manager.startChat({ sessionId: 'crash-replay', userId: 'u', userInstruct: 'run', traceId: 'crash' });
        await waitFor(() => spawner.active.has(streamId));
        spawner.handles[0].crash();
        await waitFor(() => events.some((event) => event.streamId === streamId && event.type === 'done'));
        const replay = await manager.readEventStream('crash-replay', streamId);
        expect(replay.entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
        expect(replay.entries.map((entry) => entry.event.type)).toEqual(['init', 'error', 'done']);
        expect(replay.terminal).toBe(true);
        await manager.shutdown();
    });
    it('does not execute a chat cancelled while worker initialization is pending', async () => {
        const { manager, spawner, events } = setup();
        spawner.hangInit = true;
        await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'cancel-init' });
        const streamId = manager.startChat({ sessionId: 'cancel-init', userId: 'u', userInstruct: 'must-not-run', traceId: 'cancel-init' });
        await waitFor(() => spawner.handles.length === 1);
        manager.cancel(streamId);
        spawner.handles[0].releaseInit();
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(spawner.handles[0].chats).toHaveLength(0);
        expect(events.filter(event => event.streamId === streamId && event.type === 'done')).toHaveLength(1);
        expect(spawner.active.has(streamId)).toBe(false);
        await manager.shutdown();
    });
    it('does not start a second chat in the same session until the first finishes', async () => {
        const { manager, spawner } = setup();
        await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'serial' });
        const first = manager.startChat({ sessionId: 'serial', userId: 'u', userInstruct: 'first', traceId: '1' });
        const second = manager.startChat({ sessionId: 'serial', userId: 'u', userInstruct: 'second', traceId: '2' });
        await waitFor(() => spawner.active.has(first));
        expect(spawner.active.has(second)).toBe(false);
        spawner.active.get(first)!.complete(first);
        await waitFor(() => spawner.active.has(second));
        expect(spawner.handles).toHaveLength(1);
        spawner.active.get(second)!.complete(second);
        await manager.shutdown();
    });
    it('recycles an idle worker without deleting or erroring the session, then restarts for a queued chat', async () => {
        const { manager, spawner, store, events } = setup(100, 1000, 25);
        spawner.shutdownDelayMs = 40;
        await manager.createSession({ userId: 'u', root: tempDir, sessionId: 'idle-restart' });
        const first = manager.startChat({ sessionId: 'idle-restart', userId: 'u', userInstruct: 'first', traceId: '1' });
        await waitFor(() => spawner.active.has(first));
        spawner.active.get(first)!.complete(first);
        await waitFor(() => spawner.handles[0]?.shutdownRequested === true);
        const second = manager.startChat({ sessionId: 'idle-restart', userId: 'u', userInstruct: 'second', traceId: '2' });
        await waitFor(() => spawner.active.has(second));
        expect(spawner.handles).toHaveLength(2);
        expect(spawner.handles[1].pid).not.toBe(spawner.handles[0].pid);
        spawner.active.get(second)!.complete(second);
        await waitFor(() => events.some((event) => event.streamId === second && event.type === 'done'));
        await waitFor(async () => (await store.get('idle-restart'))?.status === 'idle');
        expect(await store.get('idle-restart')).toMatchObject({ sessionId: 'idle-restart', status: 'idle' });
        await manager.shutdown();
    });
    it('keeps session metadata intact and does not mark a normal idle stop as error', async () => {
        const { manager, spawner, store } = setup(100, 1000, 20);
        await manager.createSession({ userId: 'u', root: tempDir, sessionId: 'idle-only' });
        const stream = manager.startChat({ sessionId: 'idle-only', userId: 'u', userInstruct: 'run', traceId: 'idle' });
        await waitFor(() => spawner.active.has(stream));
        spawner.active.get(stream)!.complete(stream);
        await waitFor(() => spawner.handles[0]?.killed === true);
        expect((await store.get('idle-only'))?.status).toBe('idle');
        expect(await store.get('idle-only')).not.toBeNull();
        await manager.getContext('idle-only', 'u', tempDir);
        expect(spawner.handles).toHaveLength(2);
        await manager.shutdown();
    });
    it('never reclaims a worker while its stream is active', async () => {
        const { manager, spawner } = setup(100, 1000, 20);
        await manager.createSession({ userId: 'u', root: tempDir, sessionId: 'busy' });
        const stream = manager.startChat({ sessionId: 'busy', userId: 'u', userInstruct: 'wait', traceId: 'busy' });
        await waitFor(() => spawner.active.has(stream));
        await new Promise((resolve) => setTimeout(resolve, 70));
        expect(spawner.handles[0].shutdownRequested).toBe(false);
        expect(spawner.handles[0].killed).toBe(false);
        spawner.active.get(stream)!.complete(stream);
        await waitFor(() => spawner.handles[0].killed);
        await manager.shutdown();
    });
    it('serializes eviction with an idle stop already in progress', async () => {
        const { manager, spawner, store } = setup(1, 1000, 20);
        spawner.shutdownDelayMs = 40;
        await manager.createSession({ userId: 'u', root: tempDir, sessionId: 'old' });
        const stream = manager.startChat({ sessionId: 'old', userId: 'u', userInstruct: 'run', traceId: 'old' });
        await waitFor(() => spawner.active.has(stream));
        spawner.active.get(stream)!.complete(stream);
        await waitFor(() => spawner.handles[0].shutdownRequested);
        const created = await manager.createSession({ userId: 'u', root: tempDir, sessionId: 'new' });
        expect(created.evicted.map((session) => session.sessionId)).toEqual(['old']);
        expect(await store.get('old')).toBeNull();
        expect(spawner.handles[0].killed).toBe(true);
        expect(spawner.handles).toHaveLength(1);
        await manager.shutdown();
    });
    it('keeps an evicted session retired until metadata commit and directory removal finish', async () => {
        const { manager, spawner, store, events } = setup(1);
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'old' });
        const original = manager.startChat({ sessionId: 'old', userId: 'u', userInstruct: 'long', traceId: 'old' });
        await waitFor(() => spawner.active.has(original));
        const realMkdir = fs.mkdir.bind(fs);
        let newDirectoryPending = false;
        let releaseDirectory!: () => void;
        const directoryGate = new Promise<void>((resolve) => { releaseDirectory = resolve; });
        const mkdir = vi.spyOn(fs, 'mkdir').mockImplementation(async (target: any, options: any) => {
            if (String(target) === store.getSessionDir('u', 'new')) { newDirectoryPending = true;
                await directoryGate;
            }
            return realMkdir(target, options);
        });
        let creating: Promise<unknown> | undefined;
        try { creating = manager.createSession({ userId: 'u', root, sessionId: 'new' });
            await waitFor(() => newDirectoryPending);
            const late = manager.startChat({ sessionId: 'old', userId: 'u', userInstruct: 'late', traceId: 'late' });
            await waitFor(() => spawner.handles.length === 2
                || events.some((event) => event.streamId === late && event.type === 'done'));
            releaseDirectory();
            const result = await creating! as Awaited<ReturnType<AgentSessionManager['createSession']>>;
            expect(result.evicted.map((session) => session.sessionId)).toEqual(['old']);
            expect(spawner.handles).toHaveLength(1);
            expect(spawner.handles[0].killCount).toBe(1);
            expect(events.find((event) => event.streamId === late && event.type === 'done')?.content).toBe('evicted');
            expect(await store.get('old')).toBeNull();
            await expect(fs.access(store.getSessionDir('u', 'old'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally { releaseDirectory();
            mkdir.mockRestore();
            await creating?.catch(() => undefined);
            await manager.shutdown();
        }
    });
    it('keeps a deleted session retired while its directory removal is pending', async () => {
        const { manager, spawner, store, events } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'delete-race' });
        const original = manager.startChat({ sessionId: 'delete-race', userId: 'u', userInstruct: 'long', traceId: 'old' });
        await waitFor(() => spawner.active.has(original));
        const realRemove = fs.rm.bind(fs);
        const sessionDir = store.getSessionDir('u', 'delete-race');
        let removalPending = false;
        let releaseRemoval!: () => void;
        const removalGate = new Promise<void>((resolve) => { releaseRemoval = resolve; });
        const remove = vi.spyOn(fs, 'rm').mockImplementation(async (target: any, options: any) => {
            if (String(target) === sessionDir) { removalPending = true;
                await removalGate;
            }
            return realRemove(target, options);
        });
        let deleting: Promise<void> | undefined;
        try { deleting = manager.deleteSession('delete-race');
            await waitFor(() => removalPending);
            const late = manager.startChat({ sessionId: 'delete-race', userId: 'u', userInstruct: 'late', traceId: 'late' });
            await waitFor(() => spawner.handles.length === 2
                || events.some((event) => event.streamId === late && event.type === 'done'));
            releaseRemoval();
            await deleting!;
            expect(spawner.handles).toHaveLength(1);
            expect(spawner.handles[0].killCount).toBe(1);
            expect(events.find((event) => event.streamId === late && event.type === 'done')?.content).toBe('deleted');
            expect(await store.get('delete-race')).toBeNull();
            await expect(fs.access(sessionDir)).rejects.toMatchObject({ code: 'ENOENT' });
        } finally { releaseRemoval();
            remove.mockRestore();
            await deleting?.catch(() => undefined);
            await manager.shutdown();
        }
    });
    it('force-releases an unresponsive chat when clearing a session', async () => {
        const { manager, spawner, store, events } = setup(100, 1000, 0, 30);
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'stuck' });
        spawner.ignoreCancel = true;
        const stream = manager.startChat({ sessionId: 'stuck', userId: 'u', userInstruct: 'long', traceId: 't' });
        await waitFor(() => spawner.active.has(stream));
        const startedAt = Date.now();
        await manager.clearSession({ sessionId: 'stuck', userId: 'u', workspaceRoot: root });
        expect(Date.now() - startedAt).toBeLessThan(500);
        expect(spawner.handles[0].killed).toBe(true);
        expect(spawner.handles[0].shutdownRequested).toBe(false);
        expect(events.some((event) => event.streamId === stream && event.type === 'done' && event.content === 'cancelled')).toBe(true);
        expect(await store.get('stuck')).toMatchObject({ status: 'idle' });
        await expect(fs.access(path.join(store.getSessionDir('u', 'stuck'), 'events'))).rejects.toMatchObject({ code: 'ENOENT' });
        await manager.shutdown();
    });
    it('converges concurrent clear/delete/eviction without resurrection or duplicate kills', async () => {
        const { manager, spawner, store } = setup(1, 1000);
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'old' });
        const stream = manager.startChat({ sessionId: 'old', userId: 'u', userInstruct: 'long', traceId: 'old' });
        await waitFor(() => spawner.active.has(stream));
        spawner.shutdownDelayMs = 20;
        const clearing = manager.clearSession({ sessionId: 'old', userId: 'u', workspaceRoot: root });
        const deleting = manager.deleteSession('old');
        const creating = manager.createSession({ userId: 'u', root, sessionId: 'new' });
        const [cleared] = await Promise.allSettled([clearing, deleting, creating]);
        expect(await creating).toMatchObject({ evicted: [expect.objectContaining({ sessionId: 'old' })] });
        if (cleared.status === 'rejected')
            expect(String(cleared.reason)).toContain('not found');
        expect(await store.get('old')).toBeNull();
        expect((await store.list('u')).map((session) => session.sessionId)).toEqual(['new']);
        expect(spawner.handles[0].killCount).toBe(1);
        await expect(fs.access(store.getSessionDir('u', 'old'))).rejects.toMatchObject({ code: 'ENOENT' });
        await manager.shutdown();
    });
    it('isolates an abnormal worker exit from another active session', async () => {
        const { manager, spawner, events } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'crash-a' });
        await manager.createSession({ userId: 'u', root, sessionId: 'healthy-b' });
        const a = manager.startChat({ sessionId: 'crash-a', userId: 'u', userInstruct: 'a', traceId: 'a' });
        const b = manager.startChat({ sessionId: 'healthy-b', userId: 'u', userInstruct: 'b', traceId: 'b' });
        await waitFor(() => spawner.active.has(a) && spawner.active.has(b));
        spawner.handles.find((handle) => handle.sessionId === 'crash-a')!.crash();
        await waitFor(() => events.some((event) => event.streamId === a && event.type === 'done'));
        expect(events.filter((event) => event.streamId === a).map((event) => event.type)).toEqual(['init', 'error', 'done']);
        expect(events.some((event) => event.streamId === b && (event.type === 'error' || event.type === 'done'))).toBe(false);
        expect(spawner.active.has(b)).toBe(true);
        spawner.active.get(b)!.complete(b);
        await waitFor(() => events.some((event) => event.streamId === b && event.type === 'done'));
        expect(events.find((event) => event.streamId === b && event.type === 'text')?.content).toBe('healthy-b:ok');
        await manager.shutdown();
    });
    it('routes workflow tools only to the matching real session worker', async () => {
        const { manager, spawner } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'tool-session' });
        const result = await manager.executeSessionTool({ sessionId: 'tool-session', userId: 'u', workspaceRoot: root,
            toolName: 'read_file', args: { path: 'a.txt' }, traceId: 'wf-run-1', runId: 'run-1', stepPath: '/do/0/read',
        });
        expect(result).toEqual({ sessionId: 'tool-session', toolName: 'read_file' });
        expect(spawner.handles).toHaveLength(1);
        expect(spawner.toolExecutions[0].params).toMatchObject({
            sessionId: 'tool-session', userId: 'u', workspaceRoot: root, runId: 'run-1', stepPath: '/do/0/read', });
        await expect(manager.executeSessionTool({ sessionId: 'background:u:' + root, userId: 'u', workspaceRoot: root,
            toolName: 'read_file', args: {}, traceId: 'wf-run-2', runId: 'run-2', stepPath: '/do/0/read',
        })).rejects.toThrow('real Agent session');
        await expect(manager.executeSessionTool({ sessionId: 'tool-session', userId: 'other', workspaceRoot: root,
            toolName: 'read_file', args: {}, traceId: 'wf-run-3', runId: 'run-3', stepPath: '/do/0/read',
        })).rejects.toThrow('session owner');
        await expect(manager.executeSessionTool({ sessionId: 'tool-session', userId: 'u', workspaceRoot: root,
            toolName: 'run_workflow', args: {}, traceId: 'wf-run-4', runId: 'run-4', stepPath: '/do/0/nested',
        })).rejects.toThrow('permission validation');
        expect(spawner.toolExecutions).toHaveLength(1);
        await manager.shutdown();
    });
    it('propagates workflow tool abort to the Agent worker without a short RPC timeout', async () => {
        const { manager, spawner } = setup(100, 10);
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'tool-abort' });
        spawner.holdTools = true;
        const controller = new AbortController();
        const executing = manager.executeSessionTool({ sessionId: 'tool-abort', userId: 'u', workspaceRoot: root,
            toolName: 'read_file', args: {}, traceId: 'wf-run-abort', runId: 'run-abort', stepPath: '/do/0/read',
        }, controller.signal);
        await waitFor(() => spawner.toolExecutions.length === 1);
        await new Promise((resolve) => setTimeout(resolve, 30));
        controller.abort(new Error('workflow cancelled'));
        await expect(executing).rejects.toThrow('workflow cancelled');
        expect(spawner.cancelledTools).toEqual([spawner.toolExecutions[0].requestId]);
        await manager.shutdown();
    });
    it('reads and discards recovery records from the session journal without spawning a worker', async () => {
        const { manager, spawner, store } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'recover-direct' });
        const sessionDir = store.getSessionDir('u', 'recover-direct');
        const previousSessionDir = process.env.AGENT_SESSION_DIR;
        process.env.AGENT_SESSION_DIR = sessionDir;
        try { const journal = new LLMRequestJournal();
            await journal.recordRequest({ root, userId: 'u', modelId: 'model-1', providerId: 'provider-1',
                agentStage: '主Agent', traceId: 'trace-direct',
                recoveryContext: { userInstruction: 'continue the task' },
                payload: { model: 'model-1', messages: [{ role: 'user', content: 'continue the task' }], stream: true } });
        } finally { if (previousSessionDir === undefined)
                delete process.env.AGENT_SESSION_DIR; else
                process.env.AGENT_SESSION_DIR = previousSessionDir;
        }
        const result = await manager.getRecovery({ sessionId: 'recover-direct', userId: 'u', root }) as any;
        expect(spawner.handles).toHaveLength(0);
        expect(result).toEqual({ success: true, recovery: expect.objectContaining({ requestIndex: 0, userId: 'u',
                modelId: 'model-1', providerId: 'provider-1', agentStage: '主Agent', traceId: 'trace-direct',
            }) });
        await expect(manager.getRecovery({ sessionId: 'recover-direct', userId: 'other', root })).rejects.toThrow('does not match');
        const discarded = await manager.discardRecovery({ sessionId: 'recover-direct', userId: 'u', root, requestIndex: 0 });
        expect(discarded).toEqual({ success: true });
        expect(spawner.handles).toHaveLength(0);
        await expect(manager.getRecovery({ sessionId: 'recover-direct', userId: 'u', root })).resolves.toEqual({
            success: true, recovery: null });
        await manager.shutdown();
    });
    it('hides journal recovery while the same trace is actively streaming', async () => {
        const { manager, spawner, store, events } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'recover-active' });
        const stream = manager.startChat({ sessionId: 'recover-active', userId: 'u', userInstruct: 'run', traceId: 'trace-active' });
        await waitFor(() => spawner.active.has(stream));
        const sessionDir = store.getSessionDir('u', 'recover-active');
        const previousSessionDir = process.env.AGENT_SESSION_DIR;
        process.env.AGENT_SESSION_DIR = sessionDir;
        try { const journal = new LLMRequestJournal();
            await journal.recordRequest({ root, userId: 'u', modelId: 'model-1', agentStage: '主Agent',
                traceId: 'trace-active', payload: { model: 'model-1',
                    messages: [{ role: 'user', content: 'run' }], stream: true } });
        } finally { if (previousSessionDir === undefined)
                delete process.env.AGENT_SESSION_DIR; else
                process.env.AGENT_SESSION_DIR = previousSessionDir;
        }
        await expect(manager.getRecovery({ sessionId: 'recover-active', userId: 'u', root })).resolves.toEqual({
            success: true, recovery: null });
        spawner.active.get(stream)!.complete(stream);
        await waitFor(() => events.some((event) => event.streamId === stream && event.type === 'done'));
        await manager.shutdown();
    });
    it('starts a replacement worker for a new chat after a crash without duplicating the old stream', async () => {
        const { manager, spawner, events } = setup();
        const root = path.join(tempDir, 'workspace');
        await manager.createSession({ userId: 'u', root, sessionId: 'crash-restart' });
        const crashed = manager.startChat({ sessionId: 'crash-restart', userId: 'u', userInstruct: 'crash', traceId: 'old' });
        await waitFor(() => spawner.active.has(crashed));
        spawner.handles[0].crash();
        await waitFor(() => events.some((event) => event.streamId === crashed && event.type === 'done'));
        const next = manager.startChat({ sessionId: 'crash-restart', userId: 'u', userInstruct: 'new', traceId: 'new' });
        await waitFor(() => spawner.active.has(next));
        expect(spawner.handles).toHaveLength(2);
        expect(events.filter((event) => event.streamId === crashed && event.type === 'done')).toHaveLength(1);
        spawner.active.get(next)!.complete(next);
        await waitFor(() => events.some((event) => event.streamId === next && event.type === 'done'));
        expect(events.some((event) => event.streamId === next && event.type === 'error')).toBe(false);
        await manager.shutdown();
    });
});
