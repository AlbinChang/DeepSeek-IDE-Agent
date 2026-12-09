import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DuckDbProcessClient } from './DuckDbProcessClient.js';

const entryPath = path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'duckdbWorker.cjs');
const clients: DuckDbProcessClient[] = [];
const roots: string[] = [];

afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.shutdownAll()));
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

describe('DuckDbProcessClient Agent session isolation (real Worker and database)', () => {
    it('opens the same workspace in two Agent Workers without sharing connections or runtime state', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'duckdb-agent-scope-'));
        roots.push(root);
        const client = new DuckDbProcessClient({ entryPath, idleTimeoutMs: 60_000, memoryLimitMb: 256, threads: 1 });
        clients.push(client);
        const scopeA = { sessionId: 'agent-a', sessionDir: path.join(root, 'sessions', 'a') };
        const scopeB = { sessionId: 'agent-b', sessionDir: path.join(root, 'sessions', 'b') };

        await Promise.all([
            client.run(scopeA, root, 'upsert', { nodes: [{ id: 'only-a', type: 'probe' }] }),
            client.run(scopeB, root, 'upsert', { nodes: [{ id: 'only-b', type: 'probe' }] }),
        ]);
        const [rowsA, rowsB] = await Promise.all([
            client.run(scopeA, root, 'query', { sql: 'SELECT id FROM kg_nodes ORDER BY id' }),
            client.run(scopeB, root, 'query', { sql: 'SELECT id FROM kg_nodes ORDER BY id' }),
        ]) as any[];
        expect(rowsA.rows.map((row: any) => row.id)).toEqual(['only-a']);
        expect(rowsB.rows.map((row: any) => row.id)).toEqual(['only-b']);

        const handleA = client.listSessions(scopeA, root)[0];
        const handleB = client.listSessions(scopeB, root)[0];
        expect(handleA.pid).toBeGreaterThan(0);
        expect(handleB.pid).not.toBe(handleA.pid);
        expect((await client.run(scopeA, root, 'ping') as any).pid).toBe(handleA.pid);
        await client.closeAgentSession(scopeA);
        expect(client.listSessions(scopeA, root)).toEqual([]);
        expect((await client.run(scopeB, root, 'ping') as any).pid).toBe(handleB.pid);
        expect((await client.run(scopeB, root, 'query', { sql: 'SELECT id FROM kg_nodes' }) as any).rows[0].id)
            .toBe('only-b');
    }, 60_000);
});
