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
import { createReadStream } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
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
let agentScope: { sessionId: string; sessionDir: string };

beforeAll(async () => {
    if (!enabled) return;
    process.env.PG_WORKER_ENTRY = workerEntry;
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-e2e-'));
    agentScope = { sessionId: 'agent-e2e', sessionDir: path.join(workspaceRoot, 'agent-e2e') };
    await fs.mkdir(path.join(workspaceRoot, '.pg'), { recursive: true });
    await fs.writeFile(
        path.join(workspaceRoot, '.pg', 'pg-connections.json'),
        JSON.stringify({
            version: 1,
            connections: [{ id: 'crm-prod', name: 'CRM 生产库', ...config }],
        }),
        'utf8',
    );
    service = new PgSessionService(workspaceRoot, agentScope);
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

    it('returns structured query rows and streams a multi-batch CSV export', async () => {
        const structured = await service.query({
            connection: 'crm-prod', sql: 'SELECT id, name FROM app.users ORDER BY id',
            maxRows: 5, resultFormat: 'json',
        }) as any;
        expect(structured.rowCount).toBe(5);
        expect(structured.columns).toEqual(['id', 'name']);
        expect(structured.rows[0][1]).toBe('user-1');

        const exported = await service.exportCsv({
            connection: 'crm-prod', sql: 'SELECT id, name, email FROM app.users ORDER BY id',
            path: 'exports/users.csv', batchSize: 128, bom: false,
        });
        expect(exported).toMatchObject({ rowCount: 500, batches: 4, path: 'exports/users.csv', readOnly: true });
        const content = await fs.readFile(path.join(workspaceRoot, 'exports', 'users.csv'), 'utf8');
        expect(content.startsWith('id,name,email\r\n1,user-1,u1@example.com\r\n')).toBe(true);
        expect(content.endsWith('500,user-500,u500@example.com\r\n')).toBe(true);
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

    it('reports indexes for multiple tables in one call', async () => {
        const text = await service.indexes({ connection: 'crm-prod', tables: ['users', 'orders'] }) as string;
        expect(text).toContain('[pg_list_indexes]');
        expect(text).toContain('## app.users');
        expect(text).toContain('## app.orders');
        expect(text).toContain('users_pkey');
        expect(text).toContain('orders_pkey');
        expect(text).toContain('PK (id)');

        const json = await service.indexes({
            connection: 'crm-prod', tables: ['users', 'orders'], resultFormat: 'json',
        }) as any;
        expect(json.tableCount).toBe(2);
        expect(json.statsAvailable).toBe(true);
        const users = json.tables.find((table: any) => table.table === 'users');
        const primary = users.indexes.find((index: any) => index.name === 'users_pkey');
        expect(primary).toMatchObject({ primary: true, unique: true, valid: true });
        expect(primary.keyColumns).toEqual(['id']);
        expect(primary.sizeBytes).toBeGreaterThan(0);
        expect(typeof primary.scans).toBe('number');
        expect(users.stats.seqScan).toBeGreaterThanOrEqual(0);

        const wildcard = await service.indexes({
            connection: 'crm-prod', tables: ['user*'], resultFormat: 'json',
        }) as any;
        expect(wildcard.tables.map((table: any) => table.table)).toEqual(['users']);
        expect(wildcard.missingTables).toEqual([]);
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

    it('preserves Chinese, quotes, multiline, JSON and NULL values in CSV exports', async () => {
        const exported = await service.exportCsv({
            connection: 'crm-prod',
            sql: 'SELECT id, note, profile FROM app.users WHERE id <= 3 ORDER BY id',
            path: 'exports/types.csv', batchSize: 2, nullValue: 'NULL', lineEnding: 'LF', bom: true,
        });
        expect(exported).toMatchObject({ rowCount: 3, batches: 2, columnCount: 3 });
        const buffer = await fs.readFile(path.join(workspaceRoot, 'exports', 'types.csv'));
        expect(buffer.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
        const content = buffer.toString('utf8');
        expect(content).toContain('1,"中文,逗号,""引号"" 后缀-END"');
        expect(content).toContain('2,"line1\nline2"');
        expect(content).toContain('3,NULL,');
        expect(content).toContain('""active"":true');
        expect(content.endsWith('\n')).toBe(true);
    });

    it('enforces export row limits and accidental-overwrite protection', async () => {
        const args = {
            connection: 'crm-prod', sql: 'SELECT id FROM app.users ORDER BY id',
            path: 'exports/limited.csv', batchSize: 3, maxRows: 7, bom: false,
        };
        const limited = await service.exportCsv(args);
        expect(limited).toMatchObject({ rowCount: 7, batches: 3, rowLimitReached: true });
        const original = await fs.readFile(path.join(workspaceRoot, 'exports', 'limited.csv'), 'utf8');
        expect(original).toBe('id\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n');
        await expectRejected(service.exportCsv(args), /overwrite=true/);
        expect(await fs.readFile(path.join(workspaceRoot, 'exports', 'limited.csv'), 'utf8')).toBe(original);
        await expect(service.exportCsv({ ...args, overwrite: true })).resolves.toMatchObject({ rowCount: 7 });
    });

    it('rejects wrong SCRAM credentials without leaking them', async () => {
        const wrongRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-e2e-wrong-auth-'));
        const wrongPassword = 'definitely-wrong-secret';
        try {
            await fs.mkdir(path.join(wrongRoot, '.pg'), { recursive: true });
            await fs.writeFile(path.join(wrongRoot, '.pg', 'pg-connections.json'), JSON.stringify({
                version: 1, connections: [{ id: 'wrong-auth', ...config, password: wrongPassword }],
            }), 'utf8');
            const wrongService = new PgSessionService(wrongRoot, {
                sessionId: 'wrong-auth-agent', sessionDir: path.join(wrongRoot, 'wrong-auth-agent'),
            });
            const error = await expectRejected(
                wrongService.openSession({ connection: 'wrong-auth' }), /password|authentication|认证/i,
            );
            expect(JSON.stringify(error)).not.toContain(wrongPassword);
        } finally {
            await PgProcessClient.getInstance().closeAgentSession({
                sessionId: 'wrong-auth-agent', sessionDir: path.join(wrongRoot, 'wrong-auth-agent'),
            });
            await fs.rm(wrongRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    });

    it('cancels a running export, removes partial files and reconnects cleanly', async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 150);
        await expectRejected(service.exportCsv({
            connection: 'crm-prod',
            sql: 'SELECT i, pg_sleep(0.002) FROM generate_series(1,100000) i',
            path: 'exports/cancelled.csv', batchSize: 10, exportTimeoutMs: 120000,
        }, { abortSignal: controller.signal }), /abort|cancel|interrupt|取消|终止/i).finally(() => clearTimeout(timer));
        const files = await fs.readdir(path.join(workspaceRoot, 'exports'));
        expect(files.filter((name) => name.startsWith('cancelled.csv'))).toEqual([]);
        expect(await service.query({ connection: 'crm-prod', sql: 'SELECT 1 AS ok' })).toContain('1');
    });

    it('recovers transparently after the database Worker process exits', async () => {
        await service.openSession({ connection: 'crm-prod' });
        const client = PgProcessClient.getInstance();
        const handle = client.listSessions(agentScope, workspaceRoot).find((item) => item.connectionId === 'crm-prod');
        expect(handle?.pid).toBeGreaterThan(0);
        process.kill(handle!.pid!);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(await service.query({ connection: 'crm-prod', sql: 'SELECT 42 AS recovered' })).toContain('42');
    });

    it('exports 100,000 real PostgreSQL rows within the performance budget', async () => {
        const startedAt = performance.now();
        const exported = await service.exportCsv({
            connection: 'crm-prod',
            sql: "SELECT i, 'value-'||i AS payload, jsonb_build_object('id',i) AS meta FROM generate_series(1,100000) i",
            path: 'exports/large.csv', batchSize: 2000, exportTimeoutMs: 60000, bom: false,
        });
        const elapsedMs = performance.now() - startedAt;
        expect(exported).toMatchObject({ rowCount: 100000, batches: 51, rowLimitReached: false, readOnly: true });
        expect(exported.bytes).toBeGreaterThan(3_000_000);
        expect(elapsedMs).toBeLessThan(15000);

        let lines = 0;
        let lastLine = '';
        const reader = createInterface({ input: createReadStream(path.join(workspaceRoot, 'exports', 'large.csv')) });
        for await (const line of reader) { lines += 1; lastLine = line; }
        expect(lines).toBe(100001);
        expect(lastLine).toBe('100000,value-100000,"{""id"":100000}"');
        console.info(`[Real PG export performance] rows=${exported.rowCount}, bytes=${exported.bytes}, batches=${exported.batches}, elapsed=${elapsedMs.toFixed(1)}ms`);
    });

    it('reclaims idle sessions and transparently reconnects', async () => {
        const client = new PgProcessClient({ entryPath: workerEntry, idleTimeoutMs: 300, maxSessions: 2 });
        try {
            await client.openSession(agentScope, workspaceRoot, { id: 'crm-prod', ...config } as any);
            await new Promise((resolve) => setTimeout(resolve, 1_200));

            const handle = client.listSessions(agentScope, workspaceRoot).find((item) => item.connectionId === 'crm-prod');
            expect(handle?.running).toBe(false);

            const result = await client.run(
                agentScope,
                workspaceRoot,
                { id: 'crm-prod', ...config } as any,
                'query',
                { sql: 'SELECT 1 AS ok' },
            ) as any;
            expect(result.rowCount).toBe(1);
            expect(client.listSessions(agentScope, workspaceRoot).find((item) => item.connectionId === 'crm-prod')?.running)
                .toBe(true);
        } finally {
            await client.shutdownAll();
        }
    });
});
