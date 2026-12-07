import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentSessionManager } from './AgentSessionManager.js';
import { SessionStore } from './SessionStore.js';
import type { AgentMainToWorkerMessage, AgentWorkerHandle, AgentWorkerSpawner, AgentWorkerToMainMessage } from './workerProtocol.js';
import type { AgentStreamEvent } from './types.js';

class NodeHandle implements AgentWorkerHandle {
    public readonly workerId: string;
    public readonly pid?: number;
    private readonly messages = new Set<(message: AgentWorkerToMainMessage) => void>();
    private readonly exits = new Set<(code: number | null) => void>();
    constructor(private readonly child: ChildProcess, sessionId: string) {
        this.workerId = `node-${sessionId}`;
        this.pid = child.pid;
        child.on('message', (message: AgentWorkerToMainMessage) => { for (const listener of this.messages) listener(message); });
        child.on('exit', (code) => { for (const listener of this.exits) listener(code); });
    }
    public get exited(): boolean { return this.child.exitCode !== null || this.child.signalCode !== null; }
    public postMessage(message: AgentMainToWorkerMessage): void { this.child.send(message); }
    public async kill(): Promise<void> {
        if (this.child.exitCode !== null || this.child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => this.child.once('exit', () => resolve()));
        this.child.kill();
        await Promise.race([exited, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Node worker kill timed out')), 2000))]);
    }
    public onMessage(listener: (message: AgentWorkerToMainMessage) => void): () => void { this.messages.add(listener); return () => this.messages.delete(listener); }
    public onExit(listener: (code: number | null) => void): () => void { this.exits.add(listener); return () => this.exits.delete(listener); }
}

class NodeSpawner implements AgentWorkerSpawner {
    public readonly handles: NodeHandle[] = [];
    constructor(private readonly entry: string, private readonly delayMs = 80) {}
    public spawn(request: any): AgentWorkerHandle {
        const child = fork(this.entry, [], {
            env: {
                ...process.env,
                AGENT_E2E_FAKE_WORKER: '1',
                AGENT_E2E_WORKER_DELAY_MS: String(this.delayMs),
                AGENT_SESSION_ID: request.session.sessionId,
                AGENT_SESSION_DIR: request.sessionDir,
            },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        const handle = new NodeHandle(child, request.session.sessionId);
        this.handles.push(handle);
        return handle;
    }
}

const entry = path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'agentWorker.cjs');
const tempDirs: string[] = [];
afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })));
});

describe.skipIf(!existsSync(entry))('Agent worker real Node IPC E2E', () => {
    it('runs two real child workers concurrently and returns session-scoped fake text', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-node-e2e-'));
        tempDirs.push(tempDir);
        const events: AgentStreamEvent[] = [];
        const spawner = new NodeSpawner(entry);
        const manager = new AgentSessionManager({
            store: new SessionStore({ rootDir: path.join(tempDir, 'state') }),
            spawner,
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
            onEvent: (event) => events.push(event),
        });
        try {
            const root = path.join(tempDir, 'workspace');
            await manager.createSession({ userId: 'u', root, sessionId: 'node-a' });
            await manager.createSession({ userId: 'u', root, sessionId: 'node-b' });
            const a = manager.startChat({ sessionId: 'node-a', userId: 'u', userInstruct: 'hello-a', traceId: 'a' });
            const b = manager.startChat({ sessionId: 'node-b', userId: 'u', userInstruct: 'hello-b', traceId: 'b' });
            for (let index = 0; index < 200 && events.filter((event) => event.type === 'done').length < 2; index++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const replay = await manager.readEventStream('node-a', a);
            expect(replay.entries.map((entry) => entry.seq)).toEqual(replay.entries.map((_, index) => index + 1));
            expect(replay.entries.at(-1)?.event.type).toBe('done');
            expect(replay.terminal).toBe(true);
            expect(events.some((event) => event.sessionId === 'node-a' && event.streamId === a && event.content === 'FAKE[node-a] hello-a')).toBe(true);
            expect(events.some((event) => event.sessionId === 'node-b' && event.streamId === b && event.content === 'FAKE[node-b] hello-b')).toBe(true);
            const firstTextIndex = events.findIndex((event) => event.type === 'text');
            const secondInitIndex = events.findIndex((event, index) => index > 0 && event.type === 'init' && event.sessionId !== events[0]?.sessionId);
            expect(secondInitIndex).toBeGreaterThan(-1);
            expect(secondInitIndex).toBeLessThan(firstTextIndex);
            expect(new Set(spawner.handles.map((handle) => handle.pid)).size).toBe(2);
            expect(spawner.handles.some((handle) => handle.pid === process.pid)).toBe(false);
        } finally {
            await manager.shutdown();
        }
    }, 15_000);

    it('cancels through the real worker without emitting fake text', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-node-cancel-'));
        tempDirs.push(tempDir);
        const events: AgentStreamEvent[] = [];
        const manager = new AgentSessionManager({
            store: new SessionStore({ rootDir: path.join(tempDir, 'state') }),
            spawner: new NodeSpawner(entry, 1000),
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
            onEvent: (event) => events.push(event),
        });
        try {
            await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'cancel-me' });
            const streamId = manager.startChat({ sessionId: 'cancel-me', userId: 'u', userInstruct: 'wait', traceId: 'c' });
            for (let index = 0; index < 100 && !events.some((event) => event.type === 'init'); index++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            manager.cancel(streamId);
            for (let index = 0; index < 100 && !events.some((event) => event.type === 'done'); index++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            expect(events.find((event) => event.type === 'done')?.content).toBe('cancelled');
            expect(events.some((event) => event.type === 'text')).toBe(false);
        } finally {
            await manager.shutdown();
        }
    }, 15_000);

    it('evicts the oldest active real worker on the 101st creation without waiting for its stream', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-node-evict-'));
        tempDirs.push(tempDir);
        const events: AgentStreamEvent[] = [];
        // Keep the stream active until the 101st creation even under full-suite CPU/IO load.
        // Eviction cancels this long delay; the test does not wait for it to finish naturally.
        const spawner = new NodeSpawner(entry, 60_000);
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        const manager = new AgentSessionManager({
            store,
            spawner,
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
            onEvent: (event) => events.push(event),
        });
        try {
            const root = path.join(tempDir, 'workspace');
            await manager.createSession({ userId: 'u', root, sessionId: 'old' });
            const streamId = manager.startChat({ sessionId: 'old', userId: 'u', userInstruct: 'wait', traceId: 'old' });
            for (let index = 0; index < 100 && !events.some((event) => event.streamId === streamId && event.type === 'init'); index++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            expect(events.some((event) => event.streamId === streamId && event.type === 'init')).toBe(true);
            for (let index = 0; index < 99; index++) {
                await manager.createSession({ userId: 'u', root, sessionId: `seed-${String(index).padStart(2, '0')}` });
            }
            expect(await store.list('u')).toHaveLength(100);

            const created = await manager.createSession({ userId: 'u', root, sessionId: 'new' });
            expect(created.evicted.map((session) => session.sessionId)).toEqual(['old']);
            expect(events.find((event) => event.streamId === streamId && event.type === 'done')?.content).toBe('evicted');
            expect(events.some((event) => event.streamId === streamId && event.type === 'text')).toBe(false);
            expect(spawner.handles[0].exited).toBe(true);
            expect(await store.get('old')).toBeNull();
            expect(await store.list('u')).toHaveLength(100);
            await expect(fs.access(store.getSessionDir('u', 'old'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
            await manager.shutdown();
        }
    }, 15_000);

    it('recycles a real idle worker and restores its persisted chat history on the next chat', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-node-idle-'));
        tempDirs.push(tempDir);
        const events: AgentStreamEvent[] = [];
        const spawner = new NodeSpawner(entry, 1);
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        const manager = new AgentSessionManager({
            store,
            spawner,
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
            onEvent: (event) => events.push(event),
            idleTimeoutMs: 30,
        });
        try {
            const root = path.join(tempDir, 'workspace');
            await manager.createSession({ userId: 'u', root, sessionId: 'idle-history' });
            const first = manager.startChat({ sessionId: 'idle-history', userId: 'u', userInstruct: 'remember-first', traceId: '1' });
            for (let index = 0; index < 200 && !events.some((event) => event.streamId === first && event.type === 'done'); index++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            for (let index = 0; index < 200 && !spawner.handles[0]?.exited; index++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            expect(spawner.handles[0].exited).toBe(true);
            expect((await store.get('idle-history'))?.status).toBe('idle');

            const second = manager.startChat({ sessionId: 'idle-history', userId: 'u', userInstruct: 'remember-second', traceId: '2' });
            for (let index = 0; index < 200 && !events.some((event) => event.streamId === second && event.type === 'done'); index++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            expect(spawner.handles).toHaveLength(2);
            expect(events.filter((event) => event.streamId === second && event.type === 'text').map((event) => event.content).join(','))
                .toBe('FAKE[idle-history] remember-second [restored:2]');
            // done 事件先于异步 setIdleIfUnchanged 落盘；等待状态收敛而不是即时读取。
            for (let index = 0; index < 100 && (await store.get('idle-history'))?.status !== 'idle'; index++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            expect((await store.get('idle-history'))?.status).toBe('idle');
        } finally {
            await manager.shutdown();
        }
    }, 20_000);
});
