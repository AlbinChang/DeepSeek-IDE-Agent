import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
    describePgTarget,
    findPgConnection,
    loadPgConfig,
    maskPgConnection,
    redactSecrets,
    resolvePgConfigCandidates,
    resolvePgConfigPath,
} from '@/pg/pgConfig.js';

let tempRoot: string;

beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-config-test-'));
});

afterAll(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
});

async function writeConfig(name: string, content: unknown): Promise<string> {
    const dir = path.join(tempRoot, name);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'pg-connections.json');
    await fs.writeFile(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
    return file;
}

const baseConnection = {
    id: 'crm-prod',
    host: '10.0.0.12',
    port: 5432,
    database: 'crm',
    schema: 'app',
    user: 'crm_ro',
    password: 'plain-secret',
};

describe('pg config loader', () => {
    it('loads object documents and expands ${ENV} references', async () => {
        const dir = path.join(tempRoot, 'object');
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, 'pg-connections.json');
        await fs.writeFile(file, JSON.stringify({
            version: 1,
            connections: [
                { ...baseConnection, password: '${CRM_DB_PASSWORD}' },
                { id: 'report', host: '10.0.0.13', database: 'report', user: 'ro' },
            ],
        }), 'utf8');

        const doc = await loadPgConfig(dir, { env: { CRM_DB_PASSWORD: 'from-env' } });
        expect(doc.path).toBe(file);
        expect(doc.connections).toHaveLength(2);
        expect(doc.connections[0].password).toBe('from-env');
        expect(doc.connections[0].schema).toBe('app');
        expect(doc.connections[1].port).toBe(5432);
        expect(doc.connections[1].schema).toBe('public');
        expect(doc.warnings.some((warn) => warn.includes('未配置密码'))).toBe(true);
    });

    it('fails with a clear message when an env reference is missing', async () => {
        const file = await writeConfig('missing-env', {
            connections: [{ ...baseConnection, password: '${NOT_SET_ANYWHERE}' }],
        });
        await expect(loadPgConfig(tempRoot, { configPath: file, env: {} }))
            .rejects.toThrow(/NOT_SET_ANYWHERE 未设置/);
    });

    it('accepts bare arrays and single-connection documents', async () => {
        const arrayFile = await writeConfig('array', [baseConnection]);
        const arrayDoc = await loadPgConfig(tempRoot, { configPath: arrayFile });
        expect(arrayDoc.connections[0].id).toBe('crm-prod');

        const singleFile = await writeConfig('single', {
            host: '127.0.0.1', database: 'demo', user: 'demo', password: 'x',
        });
        const singleDoc = await loadPgConfig(tempRoot, { configPath: singleFile });
        expect(singleDoc.connections[0].id).toBe('demo');
    });

    it('supports passwordEnv and passwordFile but not several sources at once', async () => {
        const passwordFile = path.join(tempRoot, 'pw.txt');
        await fs.writeFile(passwordFile, 'file-secret\n', 'utf8');

        const envFile = await writeConfig('password-env', {
            connections: [{ ...baseConnection, password: undefined, passwordEnv: 'CRM_PW' }],
        });
        const envDoc = await loadPgConfig(tempRoot, { configPath: envFile, env: { CRM_PW: 'env-secret' } });
        expect(envDoc.connections[0].password).toBe('env-secret');

        const fileDoc = await loadPgConfig(tempRoot, {
            configPath: await writeConfig('password-file', {
                connections: [{ ...baseConnection, password: undefined, passwordFile }],
            }),
        });
        expect(fileDoc.connections[0].password).toBe('file-secret');

        const conflictFile = await writeConfig('password-conflict', {
            connections: [{ ...baseConnection, passwordEnv: 'CRM_PW' }],
        });
        await expect(loadPgConfig(tempRoot, { configPath: conflictFile, env: { CRM_PW: 'x' } }))
            .rejects.toThrow(/只能配置/);
    });

    it('rejects invalid entries with positioned messages', async () => {
        const cases: [unknown, RegExp][] = [
            [{ connections: [{ ...baseConnection, host: undefined }] }, /缺少 host/],
            [{ connections: [{ ...baseConnection, database: undefined }] }, /缺少 database/],
            [{ connections: [{ ...baseConnection, user: undefined }] }, /缺少 user/],
            [{ connections: [{ ...baseConnection, port: 70000 }] }, /port 必须在/],
            [{ connections: [{ ...baseConnection, schema: 'bad;schema' }] }, /合法标识符/],
            [{ connections: [baseConnection, { ...baseConnection }] }, /连接 id 重复/],
            [{ connections: [] }, /没有任何连接/],
        ];
        for (const [content, matcher] of cases) {
            const file = await writeConfig(`invalid-${Math.random().toString(36).slice(2)}`, content);
            await expect(loadPgConfig(tempRoot, { configPath: file }), String(matcher)).rejects.toThrow(matcher);
        }
    });

    it('reports a helpful error when no configuration exists', async () => {
        const emptyDir = path.join(tempRoot, 'empty-workspace');
        await fs.mkdir(emptyDir, { recursive: true });
        const previous = process.env.PG_CONFIG_PATH;
        delete process.env.PG_CONFIG_PATH;
        try {
            await expect(loadPgConfig(emptyDir)).rejects.toThrow(/未找到 PostgreSQL 连接配置文档/);
        } finally {
            if (previous !== undefined) process.env.PG_CONFIG_PATH = previous;
        }
    });

    it('resolves workspace .pg config before the workspace root file', async () => {
        const dir = path.join(tempRoot, 'resolve');
        await fs.mkdir(path.join(dir, '.pg'), { recursive: true });
        await fs.writeFile(path.join(dir, '.pg', 'pg-connections.json'), '[]', 'utf8');
        await fs.writeFile(path.join(dir, 'pg-connections.json'), '[]', 'utf8');

        const candidates = resolvePgConfigCandidates(dir, {});
        expect(candidates[0]).toBe(path.join(dir, '.pg', 'pg-connections.json'));
        expect(candidates[1]).toBe(path.join(dir, 'pg-connections.json'));
        expect(await resolvePgConfigPath(dir, {})).toBe(path.join(dir, '.pg', 'pg-connections.json'));
    });
});

describe('pg connection lookup and masking', () => {
    const connections = [
        { ...baseConnection, name: 'CRM 生产库' },
        { id: 'report', name: '报表库', host: 'h', port: 5432, database: 'd', schema: 'public', user: 'u' },
    ] as any;

    it('matches by id or name, and allows omitting only when unique', () => {
        expect(findPgConnection(connections, 'crm-prod').id).toBe('crm-prod');
        expect(findPgConnection(connections, 'CRM 生产库').id).toBe('crm-prod');
        expect(findPgConnection(connections, 'REPORT').id).toBe('report');
        expect(() => findPgConnection(connections, '')).toThrow(/必须指定 connection/);
        expect(findPgConnection([connections[1]], '').id).toBe('report');
        expect(() => findPgConnection(connections, 'nope')).toThrow(/未找到连接/);
    });

    it('never exposes the password', () => {
        const masked = maskPgConnection(connections[0]);
        expect(JSON.stringify(masked)).not.toContain('plain-secret');
        expect(masked.hasPassword).toBe(true);
        expect(describePgTarget(connections[0])).toBe('10.0.0.12:5432/crm · schema=app · user=crm_ro');
    });

    it('redacts secrets from arbitrary text', () => {
        const text = 'connect failed password=plain-secret host=10.0.0.12 plain-secret PGPASSWORD=plain-secret';
        const redacted = redactSecrets(text, ['plain-secret']);
        expect(redacted).not.toContain('plain-secret');
        expect(redacted).toContain('password=***');
        expect(redacted).toContain('PGPASSWORD=***');
    });
});
