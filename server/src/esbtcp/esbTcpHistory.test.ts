import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    appendHistory,
    buildHistoryRecord,
    esbTcpHistoryPath,
    readHistory,
} from './EsbTcpHistory.js';

const tempDirs: string[] = [];

async function makeWorkspace(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'esb-tcp-history-'));
    tempDirs.push(root);
    return root;
}

function record(overrides: Partial<Parameters<typeof buildHistoryRecord>[0]> = {}, maxChars = 32) {
    return buildHistoryRecord({
        status: 'SUCCESS',
        kind: 'single',
        sessionId: 'crm-esb',
        target: '10.1.1.10:9000',
        mode: 'SHORT',
        protocol: { msglength: 5, strhead: true, ishead: false, encoding: 'UTF-8', maxBodyBytes: 1024 },
        requestText: 'PING',
        responseBytes: 20,
        responseText: 'PONG',
        costMs: 3,
        ...overrides,
    }, maxChars);
}

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map(async (dir) => { await fs.rm(dir, { recursive: true, force: true }); }));
});

describe('esb-tcp 执行历史', () => {
    it('自动补齐北京时间与字符集统计', () => {
        const item = record({ requestText: 'x'.repeat(40) }, 10);
        expect(item.timezone).toBe('Asia/Shanghai');
        expect(item.savedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
        expect(item.requestText).toHaveLength(10);
        expect(item.requestChars).toBe(40);
        expect(item.requestTruncated).toBe(true);
    });

    it('追加后按最新在前读取，并支持 traceId 过滤', async () => {
        const root = await makeWorkspace();
        const limits = { enabled: true, maxRecords: 50, maxRequestChars: 1024 };

        await appendHistory(root, limits, [
            record({ traceId: 'aaa', requestText: 'first' }),
            record({ traceId: 'bbb', requestText: 'second' }),
        ]);

        const all = await readHistory(root, { limit: 10 });
        expect(all.records.map((item) => item.traceId)).toEqual(['bbb', 'aaa']);
        expect(all.total).toBe(2);
        // 默认不回传完整请求文本，只留摘要字段（避免历史查询撑爆上下文）
        expect(all.records[0].requestText).toBe('');

        const withRequest = await readHistory(root, { limit: 10, includeRequest: true });
        expect(withRequest.records[0].requestText).toBe('second');

        const filtered = await readHistory(root, { traceId: 'aaa' });
        expect(filtered.records).toHaveLength(1);
        expect(filtered.records[0].traceId).toBe('aaa');
    });

    it('超过 maxRecords 时裁剪为最近记录', async () => {
        const root = await makeWorkspace();
        const limits = { enabled: true, maxRecords: 2, maxRequestChars: 1024 };

        for (let index = 0; index < 6; index++) {
            await appendHistory(root, limits, [
                record({ traceId: `t${index}`, responseText: 'y'.repeat(600) }),
            ]);
        }

        const raw = await fs.readFile(esbTcpHistoryPath(root), 'utf8');
        const lines = raw.split(/\r?\n/).filter(Boolean);
        expect(lines.length).toBeLessThanOrEqual(2);

const result = await readHistory(root, { limit: 10 });
        expect(result.records[0].traceId).toBe('t5');
        expect(result.records.every((item) => item.traceId !== 't0')).toBe(true);

        // 裁剪走「临时文件 + rename」：成功后不能留下 .tmp 残留
        const historyDir = path.dirname(esbTcpHistoryPath(root));
        const entries = await fs.readdir(historyDir);
        expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false);
    });

it('外部追加后行数缓存落后时仍按 maxRecords 裁剪（第 69 轮 R69-1）', async () => {
        const root = await makeWorkspace();
        const limits = { enabled: true, maxRecords: 5, maxRequestChars: 1024 };
        await appendHistory(root, limits, [record({ requestText: 'own-1' })]);
        const file = esbTcpHistoryPath(root);

        // 模拟另一个 Agent 进程/外部工具往同一历史文件追加 20 行（本进程缓存不知道）
        const external = Array.from({ length: 20 }, (_, index) => JSON.stringify(record({ requestText: `ext-${index}` })))
            .join('\n') + '\n';
        await fs.appendFile(file, external, 'utf8');

        await appendHistory(root, limits, [record({ requestText: 'own-2' })]);

        const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/).filter((line) => line.trim().length > 0);
        expect(lines).toHaveLength(5);
        expect(JSON.parse(lines[lines.length - 1]).requestText).toBe('own-2');
        const result = await readHistory(root, { limit: 10 });
        expect(result.total).toBe(5);
    });

    it('历史文件被外部删除后追加不报错，并重新建立计数（第 69 轮 R69-1）', async () => {
        const root = await makeWorkspace();
        const limits = { enabled: true, maxRecords: 5, maxRequestChars: 1024 };
        await appendHistory(root, limits, [record({ requestText: 'first' })]);
        const file = esbTcpHistoryPath(root);
        await fs.rm(file, { force: true });

        await appendHistory(root, limits, [record({ requestText: 'after-delete' })]);

        const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/).filter((line) => line.trim().length > 0);
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]).requestText).toBe('after-delete');
    });

    it('历史文件不存在时返回空结果而不是报错', async () => {
        const root = await makeWorkspace();
        const result = await readHistory(root, { limit: 5 });
        expect(result.records).toEqual([]);
        expect(result.total).toBe(0);
        expect(result.path).toContain('.esb-tcp');
    });

    it('serializes concurrent appends so the cap and record order stay consistent', async () => {
        const root = await makeWorkspace();
        const limits = { enabled: true, maxRecords: 20, maxRequestChars: 1024 };

        // 同一历史文件 30 路并发追加：串行化后最终只保留最近 20 条，且最后写入的必须在。
        await Promise.all(Array.from({ length: 30 }, (_, index) => appendHistory(root, limits, [
            record({ traceId: `c${String(index).padStart(2, '0')}` }),
        ])));

        const raw = await fs.readFile(esbTcpHistoryPath(root), 'utf8');
        const lines = raw.split(/\r?\n/).filter(Boolean);
        expect(lines.length).toBeLessThanOrEqual(20);

        const result = await readHistory(root, { limit: 50 });
        expect(result.total).toBeLessThanOrEqual(20);
        expect(result.records.map((item) => item.traceId)).toContain('c29');

        // 并发裁剪不得留下临时文件
        const leftovers = await fs.readdir(path.dirname(esbTcpHistoryPath(root)));
        expect(leftovers.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });
});
