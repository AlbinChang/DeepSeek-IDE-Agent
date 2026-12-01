import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    findEsbTcpTarget,
    loadEsbTcpConfig,
    resolveEsbTcpConfigCandidates,
} from './esbTcpConfig.js';
import { ESB_TCP_ERROR_CODES, EsbTcpError } from './esbTcpProtocol.js';

const tempDirs: string[] = [];

async function makeWorkspace(config?: unknown, relativePath = path.join('.esb-tcp', 'tcp-targets.json')): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'esb-tcp-config-'));
    tempDirs.push(root);
    if (config !== undefined) {
        const filePath = path.join(root, relativePath);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(
            filePath,
            typeof config === 'string' ? config : JSON.stringify(config),
            'utf8',
        );
    }
    return root;
}

function expectCode(fn: () => Promise<unknown>, code: string): Promise<void> {
    return fn().then(
        () => { throw new Error(`expected rejection with code ${code}`); },
        (error) => {
            expect(error).toBeInstanceOf(EsbTcpError);
            expect((error as EsbTcpError).code).toBe(code);
        },
    );
}

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map(async (dir) => { await fs.rm(dir, { recursive: true, force: true }); }));
});

describe('esb-tcp 目标配置加载', () => {
    it('解析完整文档并合并 defaults', async () => {
        const root = await makeWorkspace({
            version: 1,
            defaults: {
                mode: 'LONG',
                connectTimeoutMs: 4_000,
                readTimeoutMs: 6_000,
                protocol: { msglength: 4, strhead: true, ishead: true, encoding: 'GBK' },
            },
            limits: { maxSessions: 3, idleTimeoutMs: 60_000, history: { enabled: false, maxRecords: 7 } },
            targets: [
                { id: 'crm-esb', name: 'CRM 前置', host: '10.1.1.10', port: 9000 },
                { host: '10.1.1.11', port: 9100, mode: 'SHORT', protocol: { ishead: false } },
            ],
        });

        const doc = await loadEsbTcpConfig(root);
        expect(doc.path).toContain('tcp-targets.json');
        expect(doc.targets).toHaveLength(2);
        expect(doc.targets[0]).toMatchObject({
            id: 'crm-esb',
            name: 'CRM 前置',
            host: '10.1.1.10',
            port: 9000,
            mode: 'LONG',
            connectTimeoutMs: 4_000,
            readTimeoutMs: 6_000,
        });
        expect(doc.targets[0].protocol).toMatchObject({
            msglength: 4,
            strhead: true,
            ishead: true,
            encoding: 'GBK',
        });
        expect(doc.targets[1].id).toBe('10.1.1.11-9100');
        expect(doc.targets[1].mode).toBe('SHORT');
        expect(doc.targets[1].protocol.ishead).toBe(false);
        expect(doc.targets[1].protocol.encoding).toBe('GBK');
        expect(doc.limits).toMatchObject({
            maxSessions: 3,
            idleTimeoutMs: 60_000,
            history: { enabled: false, maxRecords: 7 },
        });
    });

    it('支持裸数组、单目标对象与 connections 别名', async () => {
        const arrayRoot = await makeWorkspace([{ host: '10.0.0.1', port: 7001 }]);
        expect((await loadEsbTcpConfig(arrayRoot)).targets[0].id).toBe('10.0.0.1-7001');

        const singleRoot = await makeWorkspace({ host: '10.0.0.2', port: 7002, mode: 'LONG' }, 'esb-tcp-targets.json');
        const single = await loadEsbTcpConfig(singleRoot);
        expect(single.targets).toHaveLength(1);
        expect(single.targets[0].mode).toBe('LONG');

        const legacyRoot = await makeWorkspace({ connections: [{ id: 'legacy', host: '10.0.0.3', port: 7003 }] });
        expect((await loadEsbTcpConfig(legacyRoot)).targets[0].id).toBe('legacy');
    });

    it('未找到配置时返回空目标与提示（允许 host/port 临时探测）', async () => {
        const root = await makeWorkspace();
        const doc = await loadEsbTcpConfig(root);
        expect(doc.path).toBeUndefined();
        expect(doc.targets).toEqual([]);
        expect(doc.warnings.join()).toContain('.esb-tcp/tcp-targets.json');
    });

    it('重复 id、非法 port 与非法 JSON 都给出 E-CONF-001', async () => {
        const dup = await makeWorkspace([
            { id: 'same', host: '10.0.0.1', port: 1 },
            { id: 'SAME', host: '10.0.0.2', port: 2 },
        ]);
        await expectCode(() => loadEsbTcpConfig(dup), ESB_TCP_ERROR_CODES.configInvalid);

        const badPort = await makeWorkspace([{ id: 'x', host: '10.0.0.1', port: 70000 }]);
        await expectCode(() => loadEsbTcpConfig(badPort), ESB_TCP_ERROR_CODES.configInvalid);

        const badJson = await makeWorkspace('{ not json');
        await expectCode(() => loadEsbTcpConfig(badJson), ESB_TCP_ERROR_CODES.configInvalid);

        const badHead = await makeWorkspace([
            { id: 'binary', host: '10.0.0.1', port: 1, protocol: { strhead: false, msglength: 9 } },
        ]);
        await expectCode(() => loadEsbTcpConfig(badHead), ESB_TCP_ERROR_CODES.configInvalid);
    });

    it('ESB_TCP_CONFIG_PATH 优先级最高', async () => {
        const root = await makeWorkspace();
        const external = path.join(root, 'custom.json');
        await fs.writeFile(external, JSON.stringify([{ id: 'external', host: '10.9.9.9', port: 1234 }]), 'utf8');

        expect(resolveEsbTcpConfigCandidates(root, { ESB_TCP_CONFIG_PATH: external })[0]).toBe(external);
        const doc = await loadEsbTcpConfig(root, { env: { ESB_TCP_CONFIG_PATH: external } });
        expect(doc.targets[0].id).toBe('external');
    });

    it('按 id 或 name 定位目标，多目标缺省时提示必填', async () => {
        const root = await makeWorkspace([
            { id: 'crm-esb', name: 'CRM 前置', host: '10.0.0.1', port: 1 },
            { id: 'oms-esb', host: '10.0.0.2', port: 2 },
        ]);
        const doc = await loadEsbTcpConfig(root);

        expect(findEsbTcpTarget(doc.targets, 'crm-esb').port).toBe(1);
        expect(findEsbTcpTarget(doc.targets, 'crm 前置').id).toBe('crm-esb');
        await expectCode(
            async () => findEsbTcpTarget(doc.targets, 'missing'),
            ESB_TCP_ERROR_CODES.invalidRequest,
        );
        await expectCode(
            async () => findEsbTcpTarget(doc.targets, undefined),
            ESB_TCP_ERROR_CODES.invalidRequest,
        );
        expect(findEsbTcpTarget([doc.targets[0]], undefined).id).toBe('crm-esb');
    });
});
