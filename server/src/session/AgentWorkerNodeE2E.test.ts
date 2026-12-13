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
    constructor(private readonly entry: string, private readonly delayMs = 80, private readonly probe = false) {}
    public spawn(request: any): AgentWorkerHandle {
        const child = fork(this.entry, [], {
            env: {
                ...process.env,
                AGENT_E2E_FAKE_WORKER: '1',
                AGENT_E2E_TOOL_PROBE: this.probe ? '1' : '0',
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
            // 两个独立子进程之间没有全局顺序保证（并发下 B 的 init 可能晚于 A 的 text）；
            // 真正要锁的是「每个 session 自己的 init 先于自己的 text」，以及事件归属正确。
            for (const sessionId of ['node-a', 'node-b']) {
                const own = events.filter((event) => event.sessionId === sessionId);
                const initIndex = own.findIndex((event) => event.type === 'init');
                const textIndex = own.findIndex((event) => event.type === 'text');
                expect(initIndex).toBeGreaterThan(-1);
                expect(textIndex).toBeGreaterThan(-1);
                expect(initIndex).toBeLessThan(textIndex);
            }
            expect(new Set(spawner.handles.map((handle) => handle.pid)).size).toBe(2);
            expect(spawner.handles.some((handle) => handle.pid === process.pid)).toBe(false);
        } finally {
            await manager.shutdown();
        }
    }, 15_000);

    it('runs three same-session instructions strictly FIFO through the real worker', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-node-fifo-'));
        tempDirs.push(tempDir);
        const events: AgentStreamEvent[] = [];
        const spawner = new NodeSpawner(entry, 40);
        const manager = new AgentSessionManager({
            store: new SessionStore({ rootDir: path.join(tempDir, 'state') }),
            spawner,
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
            onEvent: (event) => events.push(event),
        });
        try {
            await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'fifo' });
            manager.startChat({ sessionId: 'fifo', userId: 'u', userInstruct: 'first', traceId: '1' });
            manager.startChat({ sessionId: 'fifo', userId: 'u', userInstruct: 'second', traceId: '2' });
            manager.startChat({ sessionId: 'fifo', userId: 'u', userInstruct: 'third', traceId: '3' });
            for (let index = 0; index < 250 && events.filter(event => event.type === 'done').length < 3; index++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            const text = events.filter(event => event.type === 'text').map(event => event.content);
            expect(text).toEqual([
                'FAKE[fifo] first',
                'FAKE[fifo] second [restored:2]',
                'FAKE[fifo] third [restored:4]',
            ]);
            const done = events.filter(event => event.type === 'done');
            expect(done).toHaveLength(3);
            expect(spawner.handles).toHaveLength(1);
        } finally {
            await manager.shutdown();
        }
    }, 15_000);

    it('cancels a chat already queued inside the real worker before it starts', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-node-queued-cancel-'));
        tempDirs.push(tempDir);
        const events: AgentStreamEvent[] = [];
        const manager = new AgentSessionManager({
            store: new SessionStore({ rootDir: path.join(tempDir, 'state') }),
            spawner: new NodeSpawner(entry, 500),
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
            onEvent: (event) => events.push(event),
        });
        try {
            await manager.createSession({ userId: 'u', root: path.join(tempDir, 'workspace'), sessionId: 'queued-cancel' });
            const first = manager.startChat({ sessionId: 'queued-cancel', userId: 'u', userInstruct: 'first', traceId: '1' });
            const second = manager.startChat({ sessionId: 'queued-cancel', userId: 'u', userInstruct: 'must-not-start', traceId: '2' });
            for (let index = 0; index < 100 && !events.some(event => event.streamId === first && event.type === 'init'); index++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            // second has been posted to the worker, but cannot enter handleChat until first ends.
            await new Promise(resolve => setTimeout(resolve, 120));
            manager.cancel(second);
            for (let index = 0; index < 200 && events.filter(event => event.type === 'done').length < 2; index++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(events.some(event => event.type === 'text' && event.content?.includes('must-not-start'))).toBe(false);
            expect(events.some(event => event.streamId === second && event.type === 'done' && event.content === 'cancelled')).toBe(true);
            expect(events.filter(event => event.type === 'done').length).toBe(2);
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

    it('executes workflow tools concurrently in two real Agent workers and survives A shutdown', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-node-tool-'));
        tempDirs.push(tempDir);
        const spawner = new NodeSpawner(entry);
        const managerA = new AgentSessionManager({
            store: new SessionStore({ rootDir: path.join(tempDir, 'state-a') }),
            spawner,
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
        });
        const managerB = new AgentSessionManager({
            store: new SessionStore({ rootDir: path.join(tempDir, 'state-b') }),
            spawner,
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
        });
        try {
            const root = path.join(tempDir, 'workspace');
            await fs.mkdir(root, { recursive: true });
            await fs.writeFile(path.join(root, 'route-a.txt'), 'session-a-result', 'utf8');
            await fs.writeFile(path.join(root, 'route-b.txt'), 'session-b-result', 'utf8');
            await Promise.all([
                managerA.createSession({ userId: 'u', root, sessionId: 'tool-a' }),
                managerB.createSession({ userId: 'u', root, sessionId: 'tool-b' }),
            ]);
            const [outputA, outputB] = await Promise.all([
                managerA.executeSessionTool({
                    sessionId: 'tool-a', userId: 'u', workspaceRoot: root,
                    toolName: 'read_file', args: { path: 'route-a.txt' },
                    traceId: 'wf-tool-a', runId: 'tool-a', stepPath: '/do/0/read',
                }),
                managerB.executeSessionTool({
                    sessionId: 'tool-b', userId: 'u', workspaceRoot: root,
                    toolName: 'read_file', args: { path: 'route-b.txt' },
                    traceId: 'wf-tool-b', runId: 'tool-b', stepPath: '/do/0/read',
                }),
            ]);
            expect(JSON.stringify(outputA)).toContain('session-a-result');
            expect(JSON.stringify(outputB)).toContain('session-b-result');
            expect(spawner.handles).toHaveLength(2);
            expect(new Set(spawner.handles.map((handle) => handle.pid)).size).toBe(2);
            expect(spawner.handles.some((handle) => handle.pid === process.pid)).toBe(false);

            await managerA.shutdown();
            const afterA = await managerB.executeSessionTool({
                sessionId: 'tool-b', userId: 'u', workspaceRoot: root,
                    toolName: 'read_file', args: { path: 'route-b.txt', force: true },
                    traceId: 'wf-tool-b-after', runId: 'tool-b-after', stepPath: '/do/0/read',
            });
            expect(JSON.stringify(afterA)).toContain('session-b-result');
            expect(spawner.handles.filter((handle) => !handle.exited)).toHaveLength(1);
        } finally {
            await Promise.allSettled([managerA.shutdown(), managerB.shutdown()]);
        }
    }, 20_000);

    it('reuses the same Agent ToolManager state for workflow tool calls', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-node-reuse-'));
        tempDirs.push(tempDir);
        const spawner = new NodeSpawner(entry, 80, true);
        const manager = new AgentSessionManager({
            store: new SessionStore({ rootDir: path.join(tempDir, 'state') }),
            spawner,
            paths: { serverRoot: tempDir, projectRoot: tempDir, configRoot: tempDir },
        });
        try {
            const root = path.join(tempDir, 'workspace');
            await manager.createSession({ userId: 'u', root, sessionId: 'reuse-a' });
            await manager.createSession({ userId: 'u', root, sessionId: 'reuse-b' });
            const base = {
                userId: 'u', workspaceRoot: root, toolName: 'workflow_reuse_probe',
                traceId: 'wf-reuse-a', runId: 'reuse-a', stepPath: '/do/0/probe',
            };
            const first: any = await manager.executeSessionTool({
                ...base, sessionId: 'reuse-a', args: { label: 'first' },
            });
            const second: any = await manager.executeSessionTool({
                ...base, sessionId: 'reuse-a', args: { label: 'second' }, stepPath: '/do/1/probe',
            });
            expect(first).toMatchObject({
                sessionId: 'reuse-a', workspaceRoot: root, traceId: 'wf-reuse-a',
                runId: 'reuse-a', stepPath: '/do/0/probe', label: 'first', call: 1,
            });
            expect(second).toMatchObject({
                sessionId: 'reuse-a', runId: 'reuse-a', stepPath: '/do/1/probe',
                label: 'second', call: 2,
            });
            expect(second.pid).toBe(first.pid);
            expect(first.pid).not.toBe(process.pid);
            expect(String(first.sessionDir)).toContain('reuse-a');

            const other: any = await manager.executeSessionTool({
                ...base, sessionId: 'reuse-b', args: { label: 'other' },
                traceId: 'wf-reuse-b', runId: 'reuse-b',
            });
            expect(other.call).toBe(1);
            expect(other.pid).not.toBe(first.pid);
            expect(other.sessionId).toBe('reuse-b');
            expect(String(other.sessionDir)).toContain('reuse-b');
        } finally {
            await manager.shutdown();
        }
    }, 20_000);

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
