import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EsbTcpProcessClient } from './EsbTcpProcessClient.js';

const entryPath = path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'esbTcpWorker.cjs');
const clients: EsbTcpProcessClient[] = [];
const roots: string[] = [];

afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.shutdownAll()));
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

function dryRunPayload(businessSessionId: string) {
    return {
        sessionId: businessSessionId,
        config: {
            sessionId: businessSessionId,
            host: '127.0.0.1', port: 9, mode: 'SHORT',
            connectTimeoutMs: 1_000, readTimeoutMs: 1_000,
            protocol: { msglength: 5, strhead: true, ishead: true, encoding: 'UTF-8', maxBodyBytes: 1024 },
        },
        request: { text: 'PING', dryRun: true },
    };
}

describe('EsbTcpProcessClient Agent session isolation (real Worker)', () => {
    it('keeps equal business TCP sessionIds in different Worker processes and runtime lists', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'esb-agent-scope-'));
        roots.push(root);
        const client = new EsbTcpProcessClient({ entryPath, idleTimeoutMs: 60_000 });
        clients.push(client);
        const scopeA = { sessionId: 'agent-a', sessionDir: path.join(root, 'sessions', 'a') };
        const scopeB = { sessionId: 'agent-b', sessionDir: path.join(root, 'sessions', 'b') };

        await client.run(scopeA, root, 'session.send', dryRunPayload('same-tcp-session'));
        const workerA = client.listWorkers(scopeA, root)[0];
        await client.run(scopeA, root, 'ping');
        expect(client.listWorkers(scopeA, root)[0].pid).toBe(workerA.pid);
        await client.run(scopeB, root, 'session.send', dryRunPayload('same-tcp-session'));
        const workerB = client.listWorkers(scopeB, root)[0];
        expect(workerB.pid).not.toBe(workerA.pid);

        const listA = await client.run(scopeA, root, 'session.list') as any[];
        const listB = await client.run(scopeB, root, 'session.list') as any[];
        expect(listA).toHaveLength(1);
        expect(listB).toHaveLength(1);
        expect(listA[0].sessionId).toBe('same-tcp-session');
        expect(listB[0].sessionId).toBe('same-tcp-session');

        await client.run(scopeA, root, 'session.close', {});
        expect(await client.run(scopeA, root, 'session.list')).toEqual([]);
        expect(await client.run(scopeB, root, 'session.list')).toHaveLength(1);
        await client.closeAgentSession(scopeA);
        expect(client.listWorkers(scopeA, root)).toEqual([]);
        expect((await client.run(scopeB, root, 'ping') as any).pid).toBe(workerB.pid);
    }, 30_000);

    it('rejects missing Agent scope before spawning a Worker', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'esb-agent-scope-required-'));
        roots.push(root);
        const client = new EsbTcpProcessClient({ entryPath });
        clients.push(client);
        await expect((client as any).run(root, 'ping')).rejects.toMatchObject({ code: 'E-SESSION-002' });
        expect((client as any).workers.size).toBe(0);
    });
});
