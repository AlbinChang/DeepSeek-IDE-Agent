import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgProcessClient } from '@/pg/PgProcessClient.js';
import { PgSessionService } from '@/pg/PgSessionService.js';

const connection = {
    id: 'crm-prod', host: 'db.internal', port: 5432, database: 'crm', schema: 'app', user: 'reader', password: 'secret-pw',
};

describe('PgSessionService structured query and CSV export', () => {
    let root: string;
    let service: PgSessionService;
    let run: ReturnType<typeof vi.fn>;
    let context: { sessionId: string; sessionDir: string };

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-service-'));
        await fs.mkdir(path.join(root, '.pg'), { recursive: true });
        await fs.writeFile(path.join(root, '.pg', 'pg-connections.json'), JSON.stringify({ connections: [connection] }), 'utf8');
        run = vi.fn();
        vi.spyOn(PgProcessClient, 'getInstance').mockReturnValue({ run, listSessions: vi.fn(() => []) } as any);
        service = new PgSessionService(root);
        context = { sessionId: 'agent-a', sessionDir: path.join(root, 'agent-a') };
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(root, { recursive: true, force: true });
    });

    it('returns structured rows for workflow expressions only when requested', async () => {
        const result = { columns: ['id'], rows: [[7], [8]], rowCount: 2, truncated: false, elapsedMs: 3 };
        run.mockResolvedValue(result);
        await expect(service.query({ sql: 'SELECT id FROM app.items', resultFormat: 'json' }, context))
            .resolves.toEqual({ ...result, connection: 'crm-prod' });
        await expect(service.query({ sql: 'SELECT id FROM app.items' }, context))
            .resolves.toContain('7');
    });

    it('exports to a workspace CSV and returns workflow-ready metadata', async () => {
        run.mockResolvedValue({ columns: ['id'], rowCount: 10, bytes: 40, batches: 1, readOnly: true });
        const result = await service.exportCsv({
            sql: 'SELECT id FROM app.items', path: 'analysis/items.csv', batchSize: 500, exportTimeoutMs: 60000,
        }, context);
        expect(result).toMatchObject({ connection: 'crm-prod', path: 'analysis/items.csv', rowCount: 10 });
        const [, , , op, payload, options] = run.mock.calls[0];
        expect(op).toBe('exportCsv');
        expect(payload).toMatchObject({ batchSize: 500, workspaceRoot: root, overwrite: false });
        expect(path.resolve(payload.outputPath)).toBe(path.join(root, 'analysis', 'items.csv'));
        expect(options.timeoutMs).toBe(60000);
    });

    it('rejects path traversal, non-CSV targets and accidental overwrite before querying', async () => {
        await expect(service.exportCsv({ sql: 'SELECT 1', path: '../outside.csv' }, context)).rejects.toThrow(/workspace|工作区/i);
        await expect(service.exportCsv({ sql: 'SELECT 1', path: 'items.txt' }, context)).rejects.toThrow(/\.csv/);
        await fs.writeFile(path.join(root, 'items.csv'), 'original', 'utf8');
        await expect(service.exportCsv({ sql: 'SELECT 1', path: 'items.csv' }, context)).rejects.toThrow(/overwrite=true/);
        expect(run).not.toHaveBeenCalled();

        run.mockResolvedValue({ rowCount: 1 });
        await expect(service.exportCsv({ sql: 'SELECT 1', path: 'items.csv', overwrite: true }, context))
            .resolves.toMatchObject({ rowCount: 1 });
    });

    it('redacts database credentials from export errors', async () => {
        run.mockRejectedValue(new Error(`authentication failed for ${connection.password}`));
        await expect(service.exportCsv({ sql: 'SELECT 1', path: 'items.csv' }, context)).rejects.toSatisfy((error: any) => {
            expect(JSON.stringify(error)).not.toContain(connection.password);
            expect(error.message).toContain('***');
            return true;
        });
    });

    it('requires Agent scope and places implicit exports under sessionDir', async () => {
        await expect(service.query({ sql: 'SELECT 1' })).rejects.toMatchObject({ code: 'AGENT_SESSION_REQUIRED' });
        run.mockResolvedValue({ rowCount: 1 });
        const result = await service.exportCsv({ sql: 'SELECT 1' }, context);
        expect(String(result.path)).toContain('agent-a');
        expect(run.mock.calls[0][0]).toEqual(context);
        expect(run.mock.calls[0][4].outputPath.startsWith(context.sessionDir)).toBe(true);
    });

    it('renders multi-table index reports and exchanges structured json with the worker', async () => {
        const report = {
            action: 'indexes',
            schema: 'app',
            includeStats: true,
            statsAvailable: true,
            tableCount: 1,
            indexCount: 2,
            truncated: false,
            missingTables: [],
            tables: [{
                schema: 'app',
                table: 'users',
                kind: 'table',
                estimatedRows: 500,
                tableBytes: 98304,
                indexesBytes: 32768,
                totalBytes: 131072,
                stats: {
                    seqScan: 12, seqTupRead: 6000, idxScan: 900, idxTupFetch: 900,
                    liveRows: 500, deadRows: 0, modifiedSinceAnalyze: 0,
                    lastVacuum: null, lastAnalyze: '2026-12-01T00:00:00.000Z',
                },
                indexes: [
                    {
                        name: 'users_pkey', method: 'btree', unique: true, primary: true, valid: true,
                        partial: false, expression: false, keyColumns: ['id'], includeColumns: [],
                        predicate: '', definition: 'CREATE UNIQUE INDEX users_pkey ON app.users USING btree (id)',
                        sizeBytes: 16384, scans: 1200, tuplesRead: 1200, tuplesFetched: 1200,
                    },
                    {
                        name: 'users_note_idx', method: 'btree', unique: false, primary: false, valid: true,
                        partial: false, expression: false, keyColumns: ['created_at'], includeColumns: [],
                        predicate: '', definition: 'CREATE INDEX users_note_idx ON app.users USING btree (created_at)',
                        sizeBytes: 16384, scans: 0, tuplesRead: 0, tuplesFetched: 0,
                    },
                ],
                findings: [{
                    code: 'unused_index', severity: 'warn', index: 'users_note_idx',
                    message: '索引 users_note_idx 在统计窗口内从未被扫描（idx_scan=0）。',
                }],
            }],
            hints: ['索引是否命中取决于最左前缀列；最终以 EXPLAIN (ANALYZE, BUFFERS) 验证。'],
            elapsedMs: 7,
        };
        run.mockResolvedValue(report);

        const text = await service.indexes({ tables: ['users'] }, context) as string;
        expect(text).toContain('[pg_list_indexes]');
        expect(text).toContain('## app.users');
        expect(text).toContain('users_pkey');
        expect(text).toContain('PK (id)');
        expect(text).toContain('unused');
        expect(text).toContain('⚠');
        expect(text).toContain('EXPLAIN');

        const [scopeArg, rootArg, connectionArg, op, payload, options] = run.mock.calls[0];
        expect(scopeArg).toEqual(context);
        expect(rootArg).toBe(root);
        expect(connectionArg.id).toBe('crm-prod');
        expect(op).toBe('indexes');
        expect(payload).toMatchObject({ tables: ['users'], includeStats: true, maxTables: 20 });
        expect(options.timeoutMs).toBe(45000);

        run.mockClear();
        run.mockResolvedValue(report);
        const json = await service.indexes({ tables: ['users'], resultFormat: 'json' }, context) as any;
        expect(json).toMatchObject({ connection: 'crm-prod', tableCount: 1, statsAvailable: true });
        expect(json.tables[0].indexes[1].name).toBe('users_note_idx');
    });

    it('validates index report options before calling the worker', async () => {
        await expect(service.indexes({ resultFormat: 'xml' }, context)).rejects.toThrow(/text 或 json/);
        await expect(service.indexes({ tables: [1] }, context)).rejects.toThrow(/字符串数组/);
        expect(run).not.toHaveBeenCalled();
    });

    it('shared config cache is visible across new services and invalidates when config changes', async () => {
        const listSessions = vi.fn(() => []);
        vi.mocked(PgProcessClient.getInstance).mockReturnValue({ listSessions } as any);
        const first = await new PgSessionService(root).listConnections(context);
        expect(first).toContain('crm-prod');

        const configFile = path.join(root, '.pg', 'pg-connections.json');
        await fs.writeFile(configFile, JSON.stringify({
            connections: [{ ...connection, id: 'crm-next', name: 'CRM Next' }],
        }), 'utf8');
        const future = new Date(Date.now() + 5_000);
        await fs.utimes(configFile, future, future);

        const second = await new PgSessionService(root).listConnections(context);
        expect(second).toContain('crm-next');
        expect(second).not.toContain('crm-prod');
    });

    it('queries all session statuses concurrently and preserves reported order', async () => {
        const resolvers: Array<(value: unknown) => void> = [];
        const runExisting = vi.fn(() => new Promise((resolve) => { resolvers.push(resolve); }));
        const now = Date.now();
        vi.mocked(PgProcessClient.getInstance).mockReturnValue({
            listSessions: () => [
                { connectionId: 'first', running: true, busy: false, pid: 11, startedAt: now, lastUsedAt: now },
                { connectionId: 'second', running: true, busy: false, pid: 22, startedAt: now, lastUsedAt: now },
            ],
            runExisting,
            describeIdlePolicy: () => ({ idleTimeoutMs: 60_000, keepAlive: 0, sessions: 2 }),
        } as any);

        const pending = service.listSessions(context);
        // 两个状态请求必须同时发出；串行实现此时只会有 1 个未决请求
        await vi.waitFor(() => expect(runExisting).toHaveBeenCalledTimes(2));
        resolvers[1]({ connected: true, queryCount: 202, backendPid: 222, serverVersion: '16.3', schema: 'app' });
        resolvers[0]({ connected: true, queryCount: 101, backendPid: 111, serverVersion: '16.3', schema: 'app' });
        const text = await pending;
        expect(text).toContain('2 个会话');
        const firstLine = text.split('\n').find((line) => line.startsWith('first |'));
        const secondLine = text.split('\n').find((line) => line.startsWith('second |'));
        expect(firstLine).toContain('101');
        expect(secondLine).toContain('202');
        expect(text.indexOf('first |')).toBeLessThan(text.indexOf('second |'));
    });

    it('formats newline cells safely without changing structured values', async () => {
        const result = {
            columns: ['text', 'meta'],
            rows: [['line1\nline2', { ok: true }], [null, 'plain']],
            rowCount: 2,
            truncated: false,
            elapsedMs: 1,
        };
        run.mockResolvedValue(result);
        const text = await service.query({ sql: 'SELECT text, meta FROM app.items' }, context);
        expect(text).toContain('line1⏎line2');
        expect(text).toContain('{"ok":true}');
        expect(text).toContain('NULL');
    });
});
