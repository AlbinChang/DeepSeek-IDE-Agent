import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TodoService } from './TodoService.js';

let tempDir = '';
let originalSessionDir: string | undefined;

beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'todo-service-'));
    originalSessionDir = process.env.AGENT_SESSION_DIR;
    process.env.AGENT_SESSION_DIR = path.join(tempDir, 'session');
});
afterEach(async () => {
    if (originalSessionDir === undefined) delete process.env.AGENT_SESSION_DIR;
    else process.env.AGENT_SESSION_DIR = originalSessionDir;
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

/**
 * TODO 的损坏语义是“报错”而不是“静默清空”：
 * 把坏文件当空列表会让 Agent 以为任务都已完成，从而重复执行已做过的部分。
 * 这里锁住该设计取舍，避免后续“顺手降级”破坏它（会话历史则采用隔离降级，两者不同）。
 */
describe('TodoService.getTodos corruption semantics', () => {
    it('rejects corrupted JSON instead of silently erasing task state', async () => {
        const dir = path.join(tempDir, 'session', 'todo');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'todo.json'), '{not json', 'utf8');

        await expect(TodoService.getTodos(tempDir, 'u')).rejects.toThrow();
    });

    it('rejects a structurally invalid file (non-array JSON)', async () => {
        const dir = path.join(tempDir, 'session', 'todo');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'todo.json'), JSON.stringify({ todos: [] }), 'utf8');

        await expect(TodoService.getTodos(tempDir, 'u')).rejects.toThrow(/expected an array/);
    });

    it('still normalizes legacy statuses for a valid file', async () => {
        const dir = path.join(tempDir, 'session', 'todo');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
            path.join(dir, 'todo.json'),
            JSON.stringify([{ id: 't1', title: 'legacy', status: 'pending' }]),
            'utf8',
        );

        const todos = await TodoService.getTodos(tempDir, 'u');
        expect(todos).toHaveLength(1);
        expect(todos[0].status).toBe('not-started');
    });

    it('returns an empty list when the file is missing', async () => {
        await expect(TodoService.getTodos(tempDir, 'u')).resolves.toEqual([]);
    });
});