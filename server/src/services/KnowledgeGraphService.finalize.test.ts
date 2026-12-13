import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { KnowledgeGraphService } from '@/services/KnowledgeGraphService.js';

/**
 * 回归：kg_* 结果超过上下文预算时会落盘到 `.duckdb/exports`。
 * 落盘本身失败（磁盘满/只读/目录被占）时，工具调用必须仍返回截断预览，
 * 而不是把一次成功的查询变成异常。
 */
let tempRoot: string;
const OVERSIZED_TEXT = 'x'.repeat(60_000);

beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-finalize-test-'));
});

afterAll(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
});

describe('KnowledgeGraphService.finalize', () => {
    it('落盘成功时返回文件指针', async () => {
        const service = new KnowledgeGraphService(tempRoot);
        const sessionDir = path.join(tempRoot, 'agent-ok');
        const result = await (service as any).finalize('kg_query', OVERSIZED_TEXT, { rows: [] }, {
            sessionId: 'agent-ok',
            sessionDir,
        });
        expect(result).toContain('完整结果已写入');
        expect(result.length).toBeLessThan(OVERSIZED_TEXT.length);
        const files = await fs.readdir(path.join(sessionDir, '.duckdb', 'exports'));
        expect(files.some((name) => name.startsWith('kg_query-') && name.endsWith('.json'))).toBe(true);
    });

    it('落盘失败时降级为截断预览且不抛出', async () => {
        // 用「父路径是文件」制造 ENOTDIR，模拟导出目录不可创建。
        const blocker = path.join(tempRoot, 'blocker');
        await fs.writeFile(blocker, 'not a directory', 'utf8');
        const service = new KnowledgeGraphService(tempRoot);
        const result = await (service as any).finalize('kg_query', OVERSIZED_TEXT, { rows: [] }, {
            sessionId: 'agent-blocked',
            sessionDir: path.join(blocker, 'session'),
        });
        expect(result).toContain('落盘失败');
        expect(result.slice(0, 6_000)).toBe(OVERSIZED_TEXT.slice(0, 6_000));
        expect(result).not.toContain('完整结果已写入');
    });
});