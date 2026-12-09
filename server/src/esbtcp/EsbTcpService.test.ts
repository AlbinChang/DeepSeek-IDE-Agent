import { existsSync, promises as fs } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EsbTcpService } from './EsbTcpService.js';
import { EsbTcpProcessClient } from './EsbTcpProcessClient.js';
import { ESB_TCP_ERROR_CODES, EsbTcpError } from './esbTcpProtocol.js';
import { buildHead } from './esbTcpCodec.js';
import { esbTcpHistoryPath } from './esbTcpHistory.js';

/**
 * 真实 Worker 进程的端到端验证：构建产物缺失时自动跳过。
 * 生成方式：pnpm --filter deepseek-ide-agent-electron run build:esb-tcp-worker
 */
const workerEntry = process.env.ESB_TCP_WORKER_ENTRY
    ? path.resolve(process.env.ESB_TCP_WORKER_ENTRY)
    : path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'esbTcpWorker.cjs');

const enabled = existsSync(workerEntry);

let workspaceRoot: string;
let service: EsbTcpService;
let agentScope: { sessionId: string; sessionDir: string };
let server: Server;
let serverPort: number;
let deadPort: number;

/** 测试服务端：按「字符串头 5 + ishead=true」解包，回 `OK:` + 原字节。 */
async function startEchoServer(): Promise<{ server: Server; port: number }> {
    const instance = createServer((socket) => {
        socket.on('error', () => undefined);
        let buffer = Buffer.alloc(0);
        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            for (;;) {
                if (buffer.length < 5) return;
                const total = Number(buffer.subarray(0, 5).toString('ascii'));
                if (!Number.isFinite(total) || total < 5 || buffer.length < total) return;
                const body = buffer.subarray(5, total);
                buffer = buffer.subarray(total);
                const response = Buffer.concat([Buffer.from('OK:'), body]);
                socket.write(Buffer.concat([buildHead(response.length + 5, 5, true), response]));
            }
        });
    });
    await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
    return { server: instance, port: (instance.address() as AddressInfo).port };
}

beforeAll(async () => {
    if (!enabled) return;
    process.env.ESB_TCP_WORKER_ENTRY = workerEntry;

    const echo = await startEchoServer();
    server = echo.server;
    serverPort = echo.port;

    // 取一个确定关闭的端口，用于验证连接失败路径
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    deadPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'esb-tcp-e2e-'));
    agentScope = { sessionId: 'agent-a', sessionDir: path.join(workspaceRoot, 'agent-a') };
    await fs.mkdir(path.join(workspaceRoot, '.esb-tcp'), { recursive: true });
    await fs.writeFile(
        path.join(workspaceRoot, '.esb-tcp', 'tcp-targets.json'),
        JSON.stringify({
            version: 1,
            defaults: { connectTimeoutMs: 2_000, readTimeoutMs: 2_000 },
            limits: {
                maxSessions: 4,
                idleTimeoutMs: 30_000,
                history: { enabled: true, maxRecords: 50, maxRequestChars: 1_024 },
            },
            targets: [
                {
                    id: 'crm-esb',
                    name: 'CRM 前置（测试）',
                    host: '127.0.0.1',
                    port: serverPort,
                    mode: 'SHORT',
                    protocol: { msglength: 5, strhead: true, ishead: true, encoding: 'GBK' },
                },
                {
                    id: 'dead-esb',
                    host: '127.0.0.1',
                    port: deadPort,
                    mode: 'SHORT',
                    connectTimeoutMs: 1_000,
                    readTimeoutMs: 1_000,
                },
            ],
        }),
        'utf8',
    );
    service = new EsbTcpService(workspaceRoot, agentScope);
});

afterAll(async () => {
    if (!enabled) return;
    await EsbTcpProcessClient.getInstance().shutdownAll();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (workspaceRoot) await fs.rm(workspaceRoot, { recursive: true, force: true });
});

describe.skipIf(!enabled)('esb-tcp 端到端（真实 Worker 进程）', () => {
    it('列出配置中的目标与会话状态', async () => {
        const output = await service.listTargets();
        expect(output).toContain('crm-esb');
        expect(output).toContain('dead-esb');
        expect(output).toContain(`${'127.0.0.1'}:${serverPort}`);
        expect(output).toContain('未建立会话');
        expect(output).toContain('msglength=5 strhead=true ishead=true encoding=GBK');
    });

    it('dryRun 只组包不发送', async () => {
        const output = await service.send({ target: 'crm-esb', request: 'PING', dryRun: true });
        expect(output).toContain('DRY-RUN');
        expect(output).toContain('head="00009"');
        expect(output).toContain('00009');
        expect(output).toContain('组包成功');
    });

    it('按 GBK 组包并解析响应', async () => {
        const output = await service.send({ target: 'crm-esb', request: '你好' });
        expect(output).toContain('SUCCESS');
        expect(output).toContain('traceId=');
        expect(output).toContain('OK:你好');
        expect(output).toContain('timezone=Asia/Shanghai');
    });

    it('断言失败默认抛 E-ASSERT-001，并带出响应正文', async () => {
        await expect(service.send({
            target: 'crm-esb',
            request: 'ABC',
            assertContains: ['NOT-THERE'],
        })).rejects.toMatchObject({
            code: ESB_TCP_ERROR_CODES.assertFailed,
            message: expect.stringContaining('OK:ABC'),
        });
    });

    it('softAssert 让断言失败降级为 ASSERT_FAIL 文本', async () => {
        const output = await service.send({
            target: 'crm-esb',
            request: 'ABC',
            assertContains: ['NOT-THERE'],
            softAssert: true,
        }) as string;
        expect(output).toContain('ASSERT_FAIL');
        expect(output).toContain(ESB_TCP_ERROR_CODES.assertFailed);
        expect(output).toContain('OK:ABC');
    });

    it('outputFormat=json 返回结构化结果', async () => {
        const output = await service.send({
            target: 'crm-esb',
            request: 'PING',
            outputFormat: 'json',
        }) as Record<string, any>;
        expect(output).toMatchObject({
            ok: true,
            status: 'SUCCESS',
            sessionId: 'crm-esb',
            mode: 'SHORT',
            responseText: 'OK:PING',
            responseBytes: 7,
            timezone: 'Asia/Shanghai',
        });
        expect(output.protocol).toMatchObject({ msglength: 5, strhead: true, ishead: true, encoding: 'GBK' });
    });

    it('批量执行含跳过与断言失败，并写入历史', async () => {
        const output = await service.batch({
            target: 'crm-esb',
            allowFailure: true,
            cases: [
                { caseId: 'ok-1', request: 'A', assertContains: ['OK:A'] },
                { caseId: 'bad-1', request: 'B', assertContains: ['NOPE'] },
                { caseId: 'skip-1', request: 'C', enabled: false },
            ],
        }) as string;
        expect(output).toContain('3 例');
        expect(output).toContain('成功 1');
        expect(output).toContain('失败 1');
        expect(output).toContain('跳过 1');
        expect(output).toContain('ok-1');
        expect(output).toContain('skip-1');

        const historyFile = esbTcpHistoryPath(agentScope.sessionDir);
        const raw = await fs.readFile(historyFile, 'utf8');
        const records = raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
        const batchRecords = records.filter((record) => record.kind === 'batch');
        expect(batchRecords.map((record) => record.status).sort()).toEqual(['FAIL', 'SKIPPED', 'SUCCESS']);
        expect(batchRecords.every((record) => record.timezone === 'Asia/Shanghai')).toBe(true);
    });

    it('batch 有失败默认抛 E-TEST-001，json 输出可编排', async () => {
        await expect(service.batch({
            target: 'crm-esb',
            cases: [{ caseId: 'will-fail', request: 'B', assertContains: ['NOPE'] }],
        })).rejects.toMatchObject({
            code: ESB_TCP_ERROR_CODES.testFailed,
            message: expect.stringContaining('will-fail'),
        });

        const summary = await service.batch({
            target: 'crm-esb',
            allowFailure: true,
            outputFormat: 'json',
            cases: [
                { caseId: 'pass', request: 'A', assertContains: ['OK:A'] },
                { caseId: 'fail', request: 'B', assertContains: ['NOPE'] },
            ],
        }) as Record<string, any>;
        expect(summary).toMatchObject({ ok: false, status: 'FAIL', total: 2, success: 1, failed: 1, skipped: 0 });
        expect(summary.cases.map((item: any) => item.caseId)).toEqual(['pass', 'fail']);
    });

    it('从用例文件执行并支持 traceId 过滤的历史查询', async () => {
        const caseDir = path.join(workspaceRoot, 'cases');
        await fs.mkdir(caseDir, { recursive: true });
        await fs.writeFile(
            path.join(caseDir, 'order-query.json'),
            JSON.stringify({
                caseId: 'order-query',
                caseName: '订单查询',
                enabled: true,
                requestText: 'ORDER',
                assertions: { contains: ['OK:ORDER'] },
            }),
            'utf8',
        );

        const output = await service.batch({ target: 'crm-esb', caseFile: 'cases' });
        expect(output).toContain('order-query');
        expect(output).toContain('成功 1');

        const history = await service.listHistory({ limit: 5, includeRequest: true });
        expect(history).toContain('order-query');
        expect(history).toContain('请求全文：ORDER');
        expect(history).toContain('protocol: msglength=5');
    });

    it('列出会话并在关闭后清空', async () => {
        const sessions = await service.listSessions();
        expect(sessions).toContain('crm-esb');
        expect(sessions).toContain('SHORT');

        const closed = await service.closeSession({ all: true });
        expect(closed).toContain('已关闭全部会话');
        const after = await service.listSessions();
        expect(after).toContain('当前没有存活的 TCP 会话');
    });

    it('连接失败返回 E-CONN-001 并记录历史', async () => {
        let captured: EsbTcpError | undefined;
        try {
            await service.send({ target: 'dead-esb', request: 'PING' });
        } catch (error) {
            captured = error as EsbTcpError;
        }
        expect(captured).toBeInstanceOf(EsbTcpError);
        expect(captured?.code).toBe(ESB_TCP_ERROR_CODES.connectFailed);
        expect(captured?.message).toContain(`${'127.0.0.1'}:${deadPort}`);

        const history = await service.listHistory({ limit: 20 });
        expect(history).toContain(ESB_TCP_ERROR_CODES.connectFailed);
        expect(history).toContain('FAIL');
    });

    it('isolates history and runtime sessions between Agent scopes', async () => {
        const otherScope = { sessionId: 'agent-b', sessionDir: path.join(workspaceRoot, 'agent-b') };
        const other = new EsbTcpService(workspaceRoot, otherScope);
        await service.send({ target: 'crm-esb', request: 'ONLY-A' });
        await other.send({ target: 'crm-esb', request: 'ONLY-B' });
        expect(await service.listHistory({ limit: 20, includeRequest: true })).toContain('ONLY-A');
        expect(await service.listHistory({ limit: 20, includeRequest: true })).not.toContain('ONLY-B');
        expect(await other.listHistory({ limit: 20, includeRequest: true })).toContain('ONLY-B');
        expect(await other.listHistory({ limit: 20, includeRequest: true })).not.toContain('ONLY-A');
        await service.closeSession({ all: true });
        expect(await other.listSessions()).toContain('crm-esb');
    });

    it('rejects a production service call without Agent scope', async () => {
        const unscoped = new EsbTcpService(workspaceRoot);
        await expect(unscoped.send({ target: 'crm-esb', request: 'NO-SCOPE' })).rejects.toMatchObject({
            code: ESB_TCP_ERROR_CODES.agentSessionRequired,
        });
    });
    it('支持 host/port 临时探测（无配置文件也可用）', async () => {
        const output = await service.send({
            host: '127.0.0.1',
            port: serverPort,
            mode: 'LONG',
            request: 'TEMP',
            protocol: { msglength: 5, strhead: true, ishead: true, encoding: 'UTF-8' },
        });
        expect(output).toContain('LONG');
        expect(output).toContain('OK:TEMP');
    });
});
