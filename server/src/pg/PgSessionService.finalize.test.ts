import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PgSessionService } from '@/pg/PgSessionService.js';

/**
 * 回归：pg_* 结果超过 48KB 预算时落盘到 `.pg/exports` 并返回指针。
 * 落盘失败（磁盘满/无权限/目录被占）必须降级为截断预览，不能让查询整体失败。
 */
let tempRoot: string;
const OVERSIZED_TEXT = 'y'.repeat(60_000);

beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-finalize-test-'));
});

afterAll(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
});

describe('PgSessionService.finalize', () => {
    it('落盘成功时返回文件指针', async () => {
        const service = new PgSessionService(tempRoot);
        const sessionDir = path.join(tempRoot, 'agent-ok');
        const result = await (service as any).finalize('pg_query', OVERSIZED_TEXT, { rows: [] }, {
            sessionId: 'agent-ok',
            sessionDir,
        });
        expect(result).toContain('完整结果已写入');
        expect(result.length).toBeLessThan(OVERSIZED_TEXT.length);
        const files = await fs.readdir(path.join(sessionDir, '.pg', 'exports'));
        expect(files.some((name) => name.startsWith('pg_query-') && name.endsWith('.json'))).toBe(true);
    });

    it('落盘失败时降级为截断预览且不抛出', async () => {
        const blocker = path.join(tempRoot, 'blocker');
        await fs.writeFile(blocker, 'not a directory', 'utf8');
        const service = new PgSessionService(tempRoot);
        const result = await (service as any).finalize('pg_query', OVERSIZED_TEXT, { rows: [] }, {
            sessionId: 'agent-blocked',
            sessionDir: path.join(blocker, 'session'),
        });
        expect(result).toContain('落盘失败');
        expect(result.slice(0, 6_000)).toBe(OVERSIZED_TEXT.slice(0, 6_000));
        expect(result).not.toContain('完整结果已写入');
    });
});