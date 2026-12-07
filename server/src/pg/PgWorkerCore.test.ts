import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    PgWorkerCore,
    type PgClientLike,
} from '@/pg/PgWorkerCore.js';
import { PG_ERROR_CODES } from '@/pg/pgProtocol.js';

interface RecordedQuery {
    text: string;
    values?: unknown[];
    rowMode?: string;
}

type Handler = (text: string, values?: unknown[]) => { rows: unknown[]; fields?: { name: string }[] } | Promise<any>;

class FakeClient implements PgClientLike {
    public readonly queries: RecordedQuery[] = [];
    public connectCalls = 0;
    public endCalls = 0;
    private readonly listeners = new Map<string, ((...args: any[]) => void)[]>();

    constructor(private readonly handler: Handler) {}

    async connect(): Promise<void> {
        this.connectCalls += 1;
    }

    async query(config: any): Promise<any> {
        const text = typeof config === 'string' ? config : config.text;
        const values = typeof config === 'string' ? undefined : config.values;
        const rowMode = typeof config === 'string' ? undefined : config.rowMode;
        this.queries.push({ text, values, rowMode });
        return await this.handler(text, values);
    }

    async end(): Promise<void> {
        this.endCalls += 1;
    }

    on(event: string, listener: (...args: any[]) => void): this {
        const list = this.listeners.get(event) ?? [];
        list.push(listener);
        this.listeners.set(event, list);
        return this;
    }

    emit(event: string, ...args: any[]): void {
        for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }

    findQueries(fragment: string): RecordedQuery[] {
        return this.queries.filter((query) => query.text.includes(fragment));
    }
}

function defaultHandler(overrides: Partial<Record<'sql' | 'ro' | 'defaultRo', any>> = {}): Handler {
    return (text) => {
        if (text.startsWith('SET default_transaction_read_only')) return { rows: [] };
        if (text.startsWith('SHOW default_transaction_read_only')) {
            return { rows: [[overrides.defaultRo ?? 'on']], fields: [{ name: 'default_transaction_read_only' }] };
        }
        if (text.startsWith('SHOW transaction_read_only')) {
            return { rows: [[overrides.ro ?? 'on']], fields: [{ name: 'transaction_read_only' }] };
        }
        if (text.startsWith('BEGIN TRANSACTION READ ONLY')) return { rows: [] };
        if (text === 'ROLLBACK') return { rows: [] };
        if (text.includes('current_database()')) {
            return { rows: [['crm', 'crm_ro', '16.3', 'app, public', 4242]] };
        }
        if (text.includes('SET search_path')) return { rows: [] };
        if (overrides.sql instanceof Error) throw overrides.sql;
        return overrides.sql ?? { rows: [[1]], fields: [{ name: '?column?' }] };
    };
}

const connection = {
    id: 'crm-prod',
    host: '10.0.0.12',
    port: 5432,
    database: 'crm',
    schema: 'app',
    user: 'crm_ro',
    password: 'secret-pw',
};

function createCore(handler: Handler = defaultHandler()) {
    const created: FakeClient[] = [];
    const factory = vi.fn((config: Record<string, unknown>) => {
        const client = new FakeClient(handler);
        (client as any).config = config;
        created.push(client);
        return client;
    });
    const core = new PgWorkerCore({ clientFactory: factory as any });
    return { core, factory, created };
}

describe('PgWorkerCore', () => {
    it('connects with read-only session defaults and safe client options', async () => {
        const { core, factory, created } = createCore();
        const status = await core.handle('connect', { connection }) as any;

        expect(status.connected).toBe(true);
        expect(status.serverVersion).toBe('16.3');
        expect(status.backendPid).toBe(4242);
        expect(status.readOnly).toBe(true);

        const config = (created[0] as any).config;
        expect(config.host).toBe('10.0.0.12');
        expect(config.application_name).toBe('deepseek-ide-agent');
        expect(config.keepAlive).toBe(true);

        const texts = created[0].queries.map((query) => query.text);
        expect(texts).toContain('SET default_transaction_read_only = on');
        expect(texts.some((text) => text.startsWith('SET search_path TO "app"'))).toBe(true);
        expect(factory).toHaveBeenCalledTimes(1);
    });

    it('runs user SQL inside a read-only transaction with a bounded result set', async () => {
        const handler = defaultHandler({
            sql: { rows: [[1, 'a'], [2, 'b']], fields: [{ name: 'id' }, { name: 'name' }] },
        });
        const { core, created } = createCore(handler);
        await core.handle('connect', { connection });
        created[0].queries.length = 0;

        const result = await core.handle('query', {
            sql: 'SELECT id, name FROM app.users',
            params: ['x'],
            maxRows: 200,
            timeoutMs: 5_000,
        }) as any;

        expect(result.columns).toEqual(['id', 'name']);
        expect(result.rowCount).toBe(2);
        expect(result.truncated).toBe(false);
        expect(result.readOnly).toBe(true);

        const texts = created[0].queries.map((query) => query.text);
        expect(texts[0]).toContain('BEGIN TRANSACTION READ ONLY');
        expect(texts[0]).toContain('SET LOCAL statement_timeout = 5000');
        expect(texts[1]).toBe('SHOW transaction_read_only');
        expect(texts[2]).toContain('SELECT * FROM (');
        expect(texts[2]).toContain('LIMIT 201');
        expect(created[0].queries[2].values).toEqual(['x']);
        expect(texts[texts.length - 1]).toBe('ROLLBACK');
    });

    it('truncates rows above maxRows and reports it', async () => {
        const handler = defaultHandler({
            sql: {
                rows: [[1], [2], [3]],
                fields: [{ name: 'id' }],
            },
        });
        const { core } = createCore(handler);
        await core.handle('connect', { connection });
        const result = await core.handle('query', { sql: 'SELECT id FROM app.users', maxRows: 2 }) as any;
        expect(result.rowCount).toBe(2);
        expect(result.truncated).toBe(true);
    });

    it('rejects write SQL before touching the client', async () => {
        const { core, factory } = createCore();
        await expect(core.handle('query', { sql: 'DELETE FROM app.users' })).rejects.toThrow(/只读|禁止/);
        expect(factory).not.toHaveBeenCalled();
    });

    it('rolls back and surfaces SQLSTATE when the server rejects the query', async () => {
        const handler = defaultHandler();
        const { core, created } = createCore((text, values) => {
            if (text.startsWith('SELECT * FROM (')) {
                throw Object.assign(new Error('relation "app.missing" does not exist'), { code: '42P01' });
            }
            return handler(text, values);
        });
        await core.handle('connect', { connection });
        created[0].queries.length = 0;

        await expect(core.handle('query', { sql: 'SELECT * FROM app.missing' }))
            .rejects.toMatchObject({ code: PG_ERROR_CODES.pgError, pgCode: '42P01' });
        expect(created[0].queries.some((query) => query.text === 'ROLLBACK')).toBe(true);
    });

    it('refuses to connect when the server cannot disable writes', async () => {
        const { core } = createCore(defaultHandler({ defaultRo: 'off' }));
        await expect(core.handle('connect', { connection }))
            .rejects.toMatchObject({ code: PG_ERROR_CODES.readOnlyViolation });
    });

    it('refuses to run when the transaction is not read-only', async () => {
        const handler = defaultHandler();
        const { core } = createCore((text, values) => {
            if (text.startsWith('SHOW transaction_read_only')) {
                return { rows: [['off']], fields: [{ name: 'transaction_read_only' }] };
            }
            return handler(text, values);
        });
        await core.handle('connect', { connection });
        await expect(core.handle('query', { sql: 'SELECT 1' }))
            .rejects.toMatchObject({ code: PG_ERROR_CODES.readOnlyViolation });
    });

    it('reconnects automatically after the connection drops', async () => {
        const { core, created } = createCore();
        await core.handle('connect', { connection });
        expect(created[0].connectCalls).toBe(1);

        created[0].emit('error', new Error('connection terminated'));
        const result = await core.handle('query', { sql: 'SELECT 1' }) as any;
        expect(result.rowCount).toBe(1);
        expect(created).toHaveLength(2);
        expect(created[1].connectCalls).toBe(1);
    });

    it('returns table structure sections from inspect', async () => {
        const handler = (text: string, values?: unknown[]) => {
            if (text.includes("to_regclass(format('%I.%I', $1::text, $2::text))::text AS ref")) {
                return { rows: [['app.users']], fields: [{ name: 'ref' }] };
            }
            if (text.includes('FROM information_schema.columns')) {
                return {
                    rows: [[1, 'id', 'integer', 'NO', null, 'primary key']],
                    fields: ['position', 'name', 'type', 'nullable', 'default_value', 'comment'].map((name) => ({ name })),
                };
            }
            if (text.includes('FROM pg_constraint')) {
                return { rows: [], fields: [{ name: 'name' }] };
            }
            if (text.includes('FROM pg_indexes')) {
                return { rows: [['users_pkey', 'CREATE UNIQUE INDEX ...']], fields: [{ name: 'name' }, { name: 'definition' }] };
            }
            if (text.includes('obj_description')) {
                return { rows: [['user table']], fields: [{ name: 'comment' }] };
            }
            return defaultHandler()(text, values);
        };
        const { core } = createCore(handler);
        await core.handle('connect', { connection });

        const result = await core.handle('inspect', { action: 'table', table: 'users' }) as any;
        expect(result.action).toBe('table');
        expect(result.schema).toBe('app');
        expect(result.comment).toBe('user table');
        expect(result.sections.map((section: any) => section.title)).toEqual(['columns', 'constraints', 'indexes']);
        expect(result.sections[0].rows[0][1]).toBe('id');
    });

    it('reports status without leaking credentials', async () => {
        const { core } = createCore();
        await core.handle('connect', { connection });
        const status = await core.handle('status', {}) as any;
        expect(JSON.stringify(status)).not.toContain('secret-pw');
        expect(status.connectionId).toBe('crm-prod');
        expect(status.queryCount).toBe(0);
    });

    it('exports cursor batches to an atomic CSV without retaining the full result', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-core-export-'));
        let offset = 0;
        const base = defaultHandler();
        const handler: Handler = (text, values) => {
            if (text.startsWith('DECLARE')) {
                offset = 0;
                expect(values).toEqual(['active']);
                return { rows: [] };
            }
            const fetch = /^FETCH FORWARD (\d+)/.exec(text);
            if (fetch) {
                const size = Number(fetch[1]);
                const rows = Array.from({ length: Math.min(size, 2505 - offset) }, (_, index) => {
                    const id = offset + index;
                    return [id, id === 0 ? 'a,"b"\nlast' : `value-${id}`];
                });
                offset += rows.length;
                return { rows, fields: [{ name: 'id' }, { name: 'payload' }] };
            }
            return base(text, values);
        };
        try {
            const { core, created } = createCore(handler);
            await core.handle('connect', { connection });
            const result = await core.handle('exportCsv', {
                sql: 'SELECT id, payload FROM app.items WHERE state = $1',
                params: ['active'], outputPath: path.join(root, 'items.csv'), workspaceRoot: root,
                batchSize: 1000, bom: false,
            }) as any;

            expect(result).toMatchObject({ rowCount: 2505, batches: 3, columnCount: 2, rowLimitReached: false });
            const content = await fs.readFile(path.join(root, 'items.csv'), 'utf8');
            expect(content.startsWith('id,payload\r\n0,"a,""b""\nlast"\r\n')).toBe(true);
            expect(content.endsWith('2504,value-2504\r\n')).toBe(true);
            expect((await fs.readdir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
            expect(created[0].queries.filter((query) => query.text.startsWith('FETCH'))).toHaveLength(3);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('honors maxRows and never overwrites an existing CSV by default', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-core-export-limit-'));
        let offset = 0;
        const base = defaultHandler();
        const handler: Handler = (text, values) => {
            if (text.startsWith('DECLARE')) { offset = 0; return { rows: [] }; }
            const fetch = /^FETCH FORWARD (\d+)/.exec(text);
            if (fetch) {
                const rows = Array.from({ length: Math.min(Number(fetch[1]), 10 - offset) }, () => [offset++]);
                return { rows, fields: [{ name: 'id' }] };
            }
            return base(text, values);
        };
        try {
            const { core } = createCore(handler);
            await core.handle('connect', { connection });
            const args = { sql: 'SELECT id FROM app.items', outputPath: path.join(root, 'items.csv'), workspaceRoot: root, batchSize: 2, maxRows: 3 };
            const result = await core.handle('exportCsv', args) as any;
            expect(result).toMatchObject({ rowCount: 3, batches: 2, rowLimitReached: true });
            const original = await fs.readFile(path.join(root, 'items.csv'), 'utf8');
            await expect(core.handle('exportCsv', args)).rejects.toMatchObject({ code: PG_ERROR_CODES.invalidRequest });
            expect(await fs.readFile(path.join(root, 'items.csv'), 'utf8')).toBe(original);
            await expect(core.handle('exportCsv', { ...args, overwrite: true })).resolves.toMatchObject({ rowCount: 3 });
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('removes partial output when a cursor batch fails', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-core-export-failure-'));
        let fetches = 0;
        const base = defaultHandler();
        const handler: Handler = (text, values) => {
            if (text.startsWith('DECLARE')) return { rows: [] };
            if (text.startsWith('FETCH')) {
                fetches += 1;
                if (fetches > 1) throw new Error('batch failed');
                return { rows: [[1, 'partial']], fields: [{ name: 'id' }, { name: 'value' }] };
            }
            return base(text, values);
        };
        try {
            const { core } = createCore(handler);
            await core.handle('connect', { connection });
            await expect(core.handle('exportCsv', {
                sql: 'SELECT * FROM app.items', outputPath: path.join(root, 'items.csv'), workspaceRoot: root, batchSize: 1,
            })).rejects.toThrow('batch failed');
            expect(await fs.readdir(root)).toEqual([]);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});
