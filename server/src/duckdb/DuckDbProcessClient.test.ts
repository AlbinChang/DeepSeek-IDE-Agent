import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { DuckDbProcessClient } from '@/duckdb/DuckDbProcessClient.js';

const FAKE_WORKER = `
const readline = require('node:readline');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
send({ type: 'ready', protocolVersion: 1, pid: process.pid, node: process.version, agentSessionId: process.env.AGENT_SESSION_ID, agentSessionDir: process.env.AGENT_SESSION_DIR });
rl.on('line', (line) => {
    const request = JSON.parse(line);
    if (request.type === 'cancel') return;
    switch (request.op) {
        case 'open': return send({ id: request.id, ok: true, result: { opened: true } });
        case 'ping': return send({ id: request.id, ok: true, result: { pong: true, pid: process.pid } });
        case 'query': return send({ id: request.id, ok: false, error: { code: 'DUCKDB_ERROR', message: 'boom' } });
        case 'checkpoint': process.exit(7);
        case 'schema': return; // 永不返回，用于超时测试
        default: return send({ id: request.id, ok: false, error: { code: 'INVALID_REQUEST', message: 'unknown' } });
    }
});
rl.on('close', () => setTimeout(() => process.exit(0), 75));
`;

let tempRoot: string;
let entryPath: string;
let client: DuckDbProcessClient;
let scope: { sessionId: string; sessionDir: string };

beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-ipc-test-'));
    scope = { sessionId: 'agent-a', sessionDir: path.join(tempRoot, 'agent-a') };
    await fs.mkdir(path.join(tempRoot, '.duckdb'), { recursive: true });
    entryPath = path.join(tempRoot, 'fakeWorker.cjs');
    await fs.writeFile(entryPath, FAKE_WORKER, 'utf8');
    client = new DuckDbProcessClient({
        entryPath,
        queryTimeoutMs: 5_000,
        idleTimeoutMs: 60_000,
        memoryLimitMb: 256,
        threads: 1,
    });
});

afterAll(async () => {
    await client.shutdownAll();
    await fs.rm(tempRoot, { recursive: true, force: true });
});

describe('DuckDbProcessClient IPC', () => {
    it('spawns the worker and round-trips a ping', async () => {
        const result = await client.run(scope, tempRoot, 'ping') as any;
        expect(result.pong).toBe(true);
        expect(typeof result.pid).toBe('number');
        expect(client.listSessions(scope)).toHaveLength(1);
    });

    it('binds PIDs and management operations to Agent scope in the same workspace', async () => {
        const other = { sessionId: 'agent-b', sessionDir: path.join(tempRoot, 'agent-b') };
        const first = await client.run(scope, tempRoot, 'ping') as any;
        expect((await client.run(scope, tempRoot, 'ping') as any).pid).toBe(first.pid);
        const second = await client.run(other, tempRoot, 'ping') as any;
        expect(second.pid).not.toBe(first.pid);
        expect(client.listSessions(scope, tempRoot)).toHaveLength(1);
        expect(client.listSessions(other, tempRoot)).toHaveLength(1);
        await client.closeWorkspace(scope, tempRoot);
        expect(client.listSessions(scope, tempRoot)).toHaveLength(0);
        expect((await client.run(other, tempRoot, 'ping') as any).pid).toBe(second.pid);
    });

    it('fails clearly when production scope is missing', async () => {
        await expect((client as any).run(tempRoot, 'ping')).rejects.toMatchObject({
            code: 'AGENT_SESSION_REQUIRED',
        });
    });

    it('propagates worker errors with code and message', async () => {
        await expect(client.run(scope, tempRoot, 'query', { sql: 'SELECT 1' }))
            .rejects.toMatchObject({ code: 'DUCKDB_ERROR', message: 'boom' });
    });

    it('times out a stuck request and keeps the worker usable', async () => {
        await expect(client.run(scope, tempRoot, 'schema', {}, { timeoutMs: 300 }))
            .rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
        const result = await client.run(scope, tempRoot, 'ping') as any;
        expect(result.pong).toBe(true);
    });

    it('rejects pending work when the worker exits and restarts on demand', async () => {
        await expect(client.run(scope, tempRoot, 'checkpoint'))
            .rejects.toMatchObject({ code: 'WORKER_EXITED' });
        const result = await client.run(scope, tempRoot, 'ping') as any;
        expect(result.pong).toBe(true);
    });
});

describe('DuckDbProcessClient idle recycle', () => {
    let idleRoot: string;
    let idleClient: DuckDbProcessClient;

    beforeAll(async () => {
        idleRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-idle-test-'));
        await fs.mkdir(path.join(idleRoot, '.duckdb'), { recursive: true });
        idleClient = new DuckDbProcessClient({
            entryPath,
            queryTimeoutMs: 5_000,
            idleTimeoutMs: 250,
            memoryLimitMb: 256,
            threads: 1,
        });
    });

    afterAll(async () => {
        await idleClient.shutdownAll();
        await fs.rm(idleRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('keeps the worker alive while a long task holds the keep-alive lease', async () => {
        await idleClient.run(scope, idleRoot, 'ping');
        const release = idleClient.acquireKeepAlive(scope, idleRoot);
        expect(idleClient.describeIdlePolicy(scope, idleRoot).keepAlive).toBe(1);

        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(idleClient.describeIdlePolicy(scope, idleRoot).running).toBe(true);

        release();
        release(); // 重复释放不应把计数压成负数
        expect(idleClient.describeIdlePolicy(scope, idleRoot).keepAlive).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(idleClient.describeIdlePolicy(scope, idleRoot).running).toBe(false);
    }, 15_000);

    it('recycles the idle worker and can restart it afterwards', async () => {
        await idleClient.run(scope, idleRoot, 'ping');
        expect(idleClient.describeIdlePolicy(scope, idleRoot).running).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(idleClient.describeIdlePolicy(scope, idleRoot).running).toBe(false);

        const result = await idleClient.run(scope, idleRoot, 'ping') as any;
        expect(result.pong).toBe(true);
    }, 15_000);

    it('does not count idle recycle as a crash for the restart guard', async () => {
        // 反复 idle 回收 + 重启 6 次（> MAX_RESTARTS_IN_WINDOW），若回收被计为崩溃会触发暂停重启
        for (let index = 0; index < 6; index += 1) {
            await idleClient.run(scope, idleRoot, 'ping');
            await new Promise((resolve) => setTimeout(resolve, 350));
        }
        const result = await idleClient.run(scope, idleRoot, 'ping') as any;
        expect(result.pong).toBe(true);
    }, 90_000);
});

describe('DuckDbProcessClient bounded queues and worker capacity', () => {
    const clients: DuckDbProcessClient[] = [];

    async function workspace(name: string): Promise<string> {
        const root = path.join(tempRoot, name);
        await fs.mkdir(path.join(root, '.duckdb'), { recursive: true });
        return root;
    }

    function governed(options: Partial<ConstructorParameters<typeof DuckDbProcessClient>[0]> = {}): DuckDbProcessClient {
        const governedClient = new DuckDbProcessClient({
            entryPath,
            queryTimeoutMs: 5_000,
            queueTimeoutMs: 5_000,
            idleTimeoutMs: 60_000,
            memoryLimitMb: 256,
            threads: 1,
            ...options,
        });
        clients.push(governedClient);
        return governedClient;
    }

    afterEach(async () => {
        await Promise.all(clients.splice(0).map((item) => item.shutdownAll()));
    });

    it('rejects work beyond maxQueueSize', async () => {
        const governedClient = governed({ maxQueueSize: 1 });
        const root = await workspace('queue-full');
        const running = expect(governedClient.run(scope, root, 'schema')).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        const queued = expect(governedClient.run(scope, root, 'ping')).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        await expect(governedClient.run(scope, root, 'ping')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
        await governedClient.closeWorkspace(scope, root);
        await running;
        await queued;
    });

    it('times out queued requests without cancelling the running request', async () => {
        const governedClient = governed({ queueTimeoutMs: 100 });
        const root = await workspace('queue-timeout');
        const running = expect(governedClient.run(scope, root, 'schema')).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        await expect(governedClient.run(scope, root, 'ping')).rejects.toMatchObject({
            code: 'WORKER_TIMEOUT',
            message: expect.stringContaining('排队超时'),
        });
        await governedClient.closeWorkspace(scope, root);
        await running;
    });

    it('removes an aborted queued request immediately and admits later work', async () => {
        const governedClient = governed({ maxQueueSize: 1 });
        const root = await workspace('queue-abort');
        const running = expect(governedClient.run(scope, root, 'schema')).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        const controller = new AbortController();
        const aborted = governedClient.run(scope, root, 'ping', {}, { signal: controller.signal });
        controller.abort();
        await expect(aborted).rejects.toMatchObject({ code: 'INTERRUPTED' });
        const queued = expect(governedClient.run(scope, root, 'ping')).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        await governedClient.closeWorkspace(scope, root);
        await running;
        await queued;
    });

    it('enforces maxWorkers and does not evict a pinned idle worker', async () => {
        const governedClient = governed({ maxWorkers: 1 });
        const first = await workspace('capacity-first');
        const second = await workspace('capacity-second');
        await governedClient.run(scope, first, 'ping');
        const release = governedClient.acquireKeepAlive(scope, first);
        let settled = false;
        const waiting = governedClient.run(scope, second, 'ping').finally(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(settled).toBe(false);
        expect(governedClient.describeIdlePolicy(scope, first).running).toBe(true);
        release();
        await expect(waiting).resolves.toMatchObject({ pong: true });
    });

    it('applies queueTimeoutMs to global capacity waits without an AbortSignal', async () => {
        const governedClient = governed({ maxWorkers: 1, queueTimeoutMs: 100 });
        const first = await workspace('capacity-timeout-first');
        const second = await workspace('capacity-timeout-second');
        await governedClient.run(scope, first, 'ping');
        const release = governedClient.acquireKeepAlive(scope, first);
        await expect(governedClient.run(scope, second, 'ping')).rejects.toMatchObject({
            code: 'WORKER_TIMEOUT',
            message: expect.stringContaining('容量等待'),
        });
        expect(governedClient.describeIdlePolicy(scope, first).running).toBe(true);
        expect((governedClient as any).capacityQueue).toHaveLength(0);
        release();
    });

    it('queues a new workspace while the only worker is busy', async () => {
        const governedClient = governed({ maxWorkers: 1 });
        const first = await workspace('capacity-busy-first');
        const second = await workspace('capacity-busy-second');
        const running = expect(governedClient.run(scope, first, 'schema')).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        let settled = false;
        const waiting = governedClient.run(scope, second, 'ping').finally(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(settled).toBe(false);
        expect(governedClient.listSessions(scope).filter((session) => session.pid)).toHaveLength(1);
        await governedClient.closeWorkspace(scope, first);
        await running;
        await expect(waiting).resolves.toMatchObject({ pong: true });
    });

    it('recycles after timeout and waits for the old process before restarting', async () => {
        const governedClient = governed();
        const root = await workspace('timeout-restart');
        const before = await governedClient.run(scope, root, 'ping') as any;
        const timedOut = governedClient.run(scope, root, 'schema', {}, { timeoutMs: 100 });
        const next = governedClient.run(scope, root, 'ping');
        await expect(timedOut).rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
        const after = await next as any;
        expect(after.pong).toBe(true);
        expect(after.pid).not.toBe(before.pid);
        expect(governedClient.listSessions(scope)).toHaveLength(1);
    });

    it('settles close at the stop deadline without releasing a live worker slot', async () => {
        const governedClient = governed({ maxWorkers: 1, stopTimeoutMs: 120, queueTimeoutMs: 1_000 });
        const first = await workspace('stop-deadline-first');
        const second = await workspace('stop-deadline-second');
        await governedClient.run(scope, first, 'ping');
        const session = Array.from((governedClient as any).sessions.values()).find((item: any) => item.workspaceRoot === first);
        const handle = session.handle;
        const originalEnd = handle.child.stdin.end;
        const originalKill = handle.child.kill;
        // 模拟 stdin.end 无效且首次 kill 被接受但进程不退出。
        handle.child.stdin.end = () => handle.child.stdin;
        handle.child.kill = () => true;

        await expect(governedClient.closeWorkspace(scope, first)).rejects.toMatchObject({
            code: 'WORKER_UNAVAILABLE',
            message: expect.stringContaining('deadline'),
        });
        let started = false;
        const waiting = governedClient.run(scope, second, 'ping').then(() => { started = true; });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(started).toBe(false);
        const waitingRejection = expect(waiting).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        await governedClient.shutdownAll();

        handle.child.stdin.end = originalEnd;
        handle.child.kill = originalKill;
        handle.child.kill();
        await handle.exitPromise;
        await waitingRejection;
    });

    it('rejects queued and running requests on shutdownAll', async () => {
        const governedClient = governed();
        const root = await workspace('shutdown-queued');
        const running = expect(governedClient.run(scope, root, 'schema')).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        const queued = expect(governedClient.run(scope, root, 'ping')).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        await governedClient.shutdownAll();
        await running;
        await queued;
        expect(governedClient.listSessions(scope)).toHaveLength(0);
    });
});
