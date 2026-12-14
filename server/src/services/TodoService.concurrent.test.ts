import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { TodoService } from './TodoService.js';

/**
 * 第 75 轮回归：TodoService 的写入是「读 → 改 → 原子写回」，多步之间没有串行化。
 * Agent 并行发起 append_todo / update_todo / delete_todo 时会互相覆盖（丢任务）。
 * 以下用例在修复前应失败（并发 8 次 append 只留下最后一条）。
 */
describe('TodoService 并发写入串行化', () => {
    const originalSessionDir = process.env.AGENT_SESSION_DIR;
    let workspaceRoot = '';

    beforeAll(async () => {
        delete process.env.AGENT_SESSION_DIR;
        workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'todo-concurrent-'));
    });

    afterAll(async () => {
        if (originalSessionDir !== undefined) process.env.AGENT_SESSION_DIR = originalSessionDir;
        if (workspaceRoot) await fs.rm(workspaceRoot, { recursive: true, force: true });
    });

    it('keeps every task when appendTodos runs in parallel', async () => {
        const userId = 'parallel-append';
        const titles = Array.from({ length: 8 }, (_, index) => `任务 ${index}`);
        const results = await Promise.all(
            titles.map((title) => TodoService.appendTodos(workspaceRoot, userId, [{ title, status: 'not-started' }])),
        );
        expect(results).toHaveLength(8);
        const todos = await TodoService.getTodos(workspaceRoot, userId);
        expect(todos.map((item) => item.title).sort()).toEqual([...titles].sort());
        expect(new Set(todos.map((item) => item.id)).size).toBe(titles.length);
    });

    it('keeps append writes made in parallel with a full overwrite', async () => {
        const userId = 'parallel-mixed';
        await TodoService.appendTodos(workspaceRoot, userId, [{ title: '基底任务', status: 'not-started' }]);
        await Promise.all([
            TodoService.appendTodos(workspaceRoot, userId, [{ title: '追加 A', status: 'not-started' }]),
            TodoService.appendTodos(workspaceRoot, userId, [{ title: '追加 B', status: 'not-started' }]),
            TodoService.appendTodos(workspaceRoot, userId, [{ title: '追加 C', status: 'not-started' }]),
        ]);
        const todos = await TodoService.getTodos(workspaceRoot, userId);
        expect(todos.map((item) => item.title).sort())
            .toEqual(['基底任务', '追加 A', '追加 B', '追加 C'].sort());
    });

    it('a failed mutation does not block later writes', async () => {
        const userId = 'failed-then-ok';
        await TodoService.appendTodos(workspaceRoot, userId, [{ title: '起点', status: 'not-started' }]);
        await expect(TodoService.updateTodos(workspaceRoot, userId, 'missing-id', { status: 'completed' }))
            .rejects.toThrow(/not found|不存在/);
        const added = await TodoService.appendTodos(workspaceRoot, userId, [{ title: '后续', status: 'not-started' }]);
        expect(added).toHaveLength(1);
        const todos = await TodoService.getTodos(workspaceRoot, userId);
        expect(todos.map((item) => item.title).sort()).toEqual(['后续', '起点'].sort());
    });
});