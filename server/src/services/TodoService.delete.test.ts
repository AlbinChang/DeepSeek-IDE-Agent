import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { TodoService } from './TodoService.js';

/**
 * 第 74 轮回归：deleteTodo 此前不过滤首尾空白（updateTodos 会过滤），
 * 且 deletedCount 直接取入参长度，重复 ID 会多报删除条数。
 */
describe('TodoService.deleteTodo 入参归一', () => {
    const originalSessionDir = process.env.AGENT_SESSION_DIR;
    let workspaceRoot = '';

    beforeAll(async () => {
        delete process.env.AGENT_SESSION_DIR;
        workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'todo-delete-'));
    });

    afterAll(async () => {
        if (originalSessionDir !== undefined) process.env.AGENT_SESSION_DIR = originalSessionDir;
        if (workspaceRoot) await fs.rm(workspaceRoot, { recursive: true, force: true });
    });

    it('trims ids and counts duplicates once', async () => {
        const userId = 'trim-user';
        await TodoService.saveTodos(workspaceRoot, userId, [
            { id: 'a', title: 'Task A', status: 'not-started' },
            { id: 'b', title: 'Task B', status: 'not-started' },
            { id: 'c', title: 'Task C', status: 'not-started' },
        ]);

        const result = await TodoService.deleteTodo(workspaceRoot, userId, [' a ', 'b', 'b']);
        expect(result).toEqual({ status: 'success', deletedCount: 2 });

        const left = await TodoService.getTodos(workspaceRoot, userId);
        expect(left.map((item) => item.id)).toEqual(['c']);
    });

    it('rejects blank-only input instead of deleting nothing silently', async () => {
        await expect(TodoService.deleteTodo(workspaceRoot, 'trim-user', ['  ', '']))
            .rejects.toThrow(/需要提供 todoId/);
    });

    it('reports the missing id after trimming', async () => {
        await expect(TodoService.deleteTodo(workspaceRoot, 'trim-user', [' ghost ']))
            .rejects.toThrow(/任务 ghost 不存在/);
    });
});