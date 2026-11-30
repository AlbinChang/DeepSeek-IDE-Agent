/**
 * 真实 PostgreSQL 端到端验证（默认跳过）。
 *
 * 启用方式：
 *   PG_E2E=1 PG_E2E_PORT=55432 PG_E2E_PASSWORD=... \
 *   PG_WORKER_ENTRY=electron/dist/workers/pgWorker.cjs \
 *   pnpm --filter deepseek-ide-agent-server exec vitest run src/pg/PgWorkerE2E.test.ts
 *
 * 需要目标库存在 schema/表以及一个只读账号（见 docs/pg-session-worker.md 的验证脚本）。
 */
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PgProcessClient } from '@/pg/PgProcessClient.js';
import { PgSessionService } from '@/pg/PgSessionService.js';
import { PgToolError } from '@/pg/pgProtocol.js';

const workerEntry = process.env.PG_WORKER_ENTRY
    ? path.resolve(process.env.PG_WORKER_ENTRY)
    : path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'pgWorker.cjs');

const enabled = process.env.PG_E2E === '1';

const config = {
    host: process.env.PG_E2E_HOST ?? '127.0.0.1',
    port: Number(process.env.PG_E2E_PORT ?? 55432),
    database: process.env.PG_E2E_DATABASE ?? 'crm',
    schema: process.env.PG_E2E_SCHEMA ?? 'app',
    user: process.env.PG_E2E_USER ?? 'crm_ro',
    password: process.env.PG_E2E_PASSWORD ?? 'ro_pass_123',
};

let workspaceRoot: string;
let service: PgSessionService;

beforeAll(async () => {
    if (!enabled) return;
    process.env.PG_WORKER_ENTRY = workerEntry;
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-e2e-'));
    await fs.mkdir(path.join(workspaceRoot, '.pg'), { recursive: true });
    await fs.writeFile(
        path.join(workspaceRoot, '.pg', 'pg-connections.json'),
        JSON.stringify({
            version: 1,
            connections: [{ id: 'crm-prod', name: 'CRM 生产库', ...config }],
        }),
        'utf8',
    );
    service = new PgSessionService(workspaceRoot);
});

afterAll(async () => {
    if (!enabled) return;
    await PgProcessClient.getInstance().shutdownAll();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
});

async function expectRejected(promise: Promise<unknown>, matcher: RegExp): Promise<PgToolError> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(PgToolError);
        const toolError = error as PgToolError;
        expect(toolError.message).toMatch(matcher);
        expect(JSON.stringify({ message: toolError.message, detail: toolError.detail }))
            .not.toContain(config.password);
        return toolError;
    }
    throw new Error(`expected rejection matching ${matcher}`);
}

describe.skipIf(!enabled)('PgWorker E2E (real PostgreSQL)', () => {
    it('lists connections without ever returning the password', async () => {
        const output = await service.listConnections();
        expect(output).toContain('crm-prod');
        expect(output).toContain(`${config.host}:${config.port}/${config.database}`);
        expect(output).not.toContain(config.password);
    });

    it('opens a session and reports a read-only server', async () => {
        const output = await service.openSession({ connection: 'crm-prod' });
        expect(output).toContain('PostgreSQL 1');
        expect(output).toContain('只读已启用');
        expect(output).not.toContain(config.password);
    });

    it('runs parameterized read-only queries', async () => {
        const count = await service.query({
            connection: 'crm-prod',
            sql: 'SELECT count(*) AS total FROM app.users',
        });
        expect(count).toContain('500');

        const byId = await service.query({
            connection: 'crm-prod',
            sql: 'SELECT name, email FROM app.users WHERE id = $1',
            params: [1],
        });
        expect(byId).toContain('user-1');
        expect(byId).toContain('u1@example.com');

        const readOnly = await service.query({
            connection: 'crm-prod',
            sql: "SELECT current_setting('transaction_read_only') AS ro",
        });
        expect(readOnly).toMatch(/\|?\s*on/);
    });

    it('rejects every write path before or at the server', async () => {
        await expectRejected(
            service.query({ connection: 'crm-prod', sql: "INSERT INTO app.users(name) VALUES ('x')" }),
            /只读|禁止/,
        );
        await expectRejected(
            service.query({ connection: 'crm-prod', sql: 'WITH x AS (DELETE FROM app.users RETURNING *) SELECT * FROM x' }),
            /DELETE/,
        );
        await expectRejected(
            service.query({ connection: 'crm-prod', sql: 'SELECT * FROM app.users FOR UPDATE' }),
            /加锁/,
        );

        // 绕过 SQL 策略：写函数在只读事务里由 PG 拒绝（25006 / 42501）
        await expectRejected(
            service.query({ connection: 'crm-prod', sql: 'SELECT app.try_write()' }),
            /read-only|permission denied/i,
        );

        const count = await service.query({
            connection: 'crm-prod',
            sql: 'SELECT count(*) AS total FROM app.users',
        });
        expect(count).toContain('500');
    });

    it('enforces statement_timeout and stays usable afterwards', async () => {
        const error = await expectRejected(
            service.query({ connection: 'crm-prod', sql: 'SELECT pg_sleep(3)', timeoutMs: 1000 }),
            /timeout|cancel/i,
        );
        expect(error.pgCode).toBe('57014');

        const after = await service.query({ connection: 'crm-prod', sql: 'SELECT 1 AS ok' });
        expect(after).toContain('1');
    });

    it('truncates large result sets', async () => {
        const output = await service.query({
            connection: 'crm-prod',
            sql: 'SELECT id FROM app.orders ORDER BY id',
            maxRows: 10,
        });
        expect(output).toContain('10 行');
        expect(output).toContain('结果被截断');
    });

    it('inspects tables and columns', async () => {
        const tables = await service.inspect({ connection: 'crm-prod', action: 'tables' });
        expect(tables).toContain('users');
        expect(tables).toContain('orders');

        const table = await service.inspect({ connection: 'crm-prod', action: 'table', table: 'users' });
        expect(table).toContain('## columns');
        expect(table).toContain('email');
        expect(table).toContain('## indexes');
        expect(table).toContain('users_pkey');
    });

    it('lists and closes sessions, then auto-opens on the next query', async () => {
        const sessions = await service.listSessions();
        expect(sessions).toContain('crm-prod');
        const closed = await service.closeSession({ connection: 'crm-prod' });
        expect(closed).toContain('已关闭');
        const after = await service.listSessions();
        expect(after).toContain('没有存活的 PostgreSQL 会话');

        const reopened = await service.query({ connection: 'crm-prod', sql: 'SELECT 1 AS ok' });
        expect(reopened).toContain('1');
        expect(await service.listSessions()).toContain('crm-prod');
    });

    it('reclaims idle sessions and transparently reconnects', async () => {
        const client = new PgProcessClient({ entryPath: workerEntry, idleTimeoutMs: 300, maxSessions: 2 });
        try {
            await client.openSession(workspaceRoot, { id: 'crm-prod', ...config } as any);
            await new Promise((resolve) => setTimeout(resolve, 1_200));

            const handle = client.listSessions(workspaceRoot).find((item) => item.connectionId === 'crm-prod');
            expect(handle?.running).toBe(false);

            const result = await client.run(
                workspaceRoot,
                { id: 'crm-prod', ...config } as any,
                'query',
                { sql: 'SELECT 1 AS ok' },
            ) as any;
            expect(result.rowCount).toBe(1);
            expect(client.listSessions(workspaceRoot).find((item) => item.connectionId === 'crm-prod')?.running)
                .toBe(true);
        } finally {
            await client.shutdownAll();
        }
    });
});
