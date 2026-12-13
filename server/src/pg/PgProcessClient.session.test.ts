import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PgProcessClient } from './PgProcessClient.js';
import type { PgConnectionConfig } from './pgConfig.js';

const entryPath = path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'pgWorker.cjs');
const clients: PgProcessClient[] = [];
const roots: string[] = [];

afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.shutdownAll()));
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

describe('PgProcessClient Agent session isolation (real Worker)', () => {
    it('separates equal workspace/connectionId by Agent scope and closes only the owner', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-agent-scope-'));
        roots.push(root);
        const client = new PgProcessClient({ entryPath, idleTimeoutMs: 60_000 });
        clients.push(client);
        const scopeA = { sessionId: 'agent-a', sessionDir: path.join(root, 'sessions', 'a') };
        const scopeB = { sessionId: 'agent-b', sessionDir: path.join(root, 'sessions', 'b') };
        const connection = {
            id: 'same-business-connection', host: '127.0.0.1', port: 5432,
            database: 'unused_for_ping', schema: 'public', user: 'unused_for_ping',
        } as PgConnectionConfig;

        const pingA = await client.run(scopeA, root, connection, 'ping') as any;
        expect((await client.run(scopeA, root, connection, 'ping') as any).workerPid).toBe(pingA.workerPid);
        const pingB = await client.run(scopeB, root, connection, 'ping') as any;
        expect(pingB.workerPid).not.toBe(pingA.workerPid);
        expect(client.listSessions(scopeA, root)).toHaveLength(1);
        expect(client.listSessions(scopeB, root)).toHaveLength(1);
        expect(client.listSessions(scopeA, root)[0]).toMatchObject({
            agentSessionId: 'agent-a', connectionId: 'same-business-connection', pid: pingA.workerPid,
        });

        await client.closeAgentSession(scopeA);
        expect(client.listSessions(scopeA, root)).toEqual([]);
        expect(client.listSessions(scopeB, root)).toHaveLength(1);
        expect((await client.run(scopeB, root, connection, 'ping') as any).workerPid).toBe(pingB.workerPid);
    }, 30_000);

    it('rejects queued calls on a closed session instead of reconnecting', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-closed-session-'));
        roots.push(root);
        const client = new PgProcessClient({ entryPath, idleTimeoutMs: 60_000 });
        clients.push(client);
        const scope = { sessionId: 'agent-closed', sessionDir: path.join(root, 'sessions', 'closed') };
        const connection = {
            id: 'closed-conn', host: '127.0.0.1', port: 5432,
            database: 'unused_for_ping', schema: 'public', user: 'unused_for_ping',
        } as PgConnectionConfig;

        await client.run(scope, root, connection, 'ping');
        const session = Array.from((client as any).sessions.values())[0] as any;
        await client.closeAgentSession(scope);

        // 会话关闭后，仍持有旧引用的排队/重试请求必须失败，而不是拉起新 worker（否则会出现双 worker）。
        await expect(session.run('ping', {}, 5_000)).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        await expect(session.run('ping', {}, 5_000)).rejects.toThrow(/会话已关闭/);
        expect(client.listSessions(scope, root)).toEqual([]);
    }, 30_000);

    it('rejects missing Agent scope before spawning a Worker', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-agent-scope-required-'));
        roots.push(root);
        const client = new PgProcessClient({ entryPath });
        clients.push(client);
        await expect((client as any).run(root, { id: 'business-id' }, 'ping')).rejects.toMatchObject({
            code: 'AGENT_SESSION_REQUIRED',
        });
        expect((client as any).sessions.size).toBe(0);
    });
});
