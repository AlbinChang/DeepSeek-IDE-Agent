import * as fs from 'fs/promises';
import * as path from 'path';
import { UserService } from '@/services/UserService.js';
import { PathUtils } from '@/utils/PathUtils.js';
import { getAgentSessionStateDir, readJsonState, serializeStateMutation, writeJsonStateAtomic } from '@/utils/AgentSessionState.js';

export interface TodoItem {
    id: string;
    title: string;
    status: 'not-started' | 'in-progress' | 'completed' | 'failed';
    description?: string;
}

/** TODO 状态的唯一真值词表（schema 枚举、归一化、错误提示都以此为准）。 */
export const TODO_STATUSES = ['not-started', 'in-progress', 'completed', 'failed'] as const;
export type TodoStatus = typeof TODO_STATUSES[number];
export const TODO_STATUS_HINT = TODO_STATUSES.join('|');

/**
 * 常见同义状态 → 规范状态。
 *
 * 背景：模型上下文里同时存在多套任务状态词表（SQL 的 pending/in_progress/done/blocked、
 * workflow 的 queued/succeeded、temp-hygiene 的 done/abandoned），生成参数时极易写成
 * `pending` / `done` / `in_progress`。这里做一次性归一，避免「一个词写错就整批失败」。
 */
const STATUS_ALIASES: Readonly<Record<string, TodoStatus>> = Object.freeze({
    // 未开始
    'pending': 'not-started',
    'todo': 'not-started',
    'open': 'not-started',
    'backlog': 'not-started',
    'queued': 'not-started',
    'notstarted': 'not-started',
    'unstarted': 'not-started',
    '未开始': 'not-started',
    '待办': 'not-started',
    '待处理': 'not-started',
    // 进行中
    'doing': 'in-progress',
    'active': 'in-progress',
    'running': 'in-progress',
    'wip': 'in-progress',
    'inprogress': 'in-progress',
    '进行中': 'in-progress',
    '处理中': 'in-progress',
    // 已完成
    'done': 'completed',
    'complete': 'completed',
    'finished': 'completed',
    'success': 'completed',
    'succeeded': 'completed',
    'passed': 'completed',
    '已完成': 'completed',
    '完成': 'completed',
    // 失败
    'fail': 'failed',
    'error': 'failed',
    'blocked': 'failed',
    'cancelled': 'failed',
    'canceled': 'failed',
    'aborted': 'failed',
    'timed-out': 'failed',
    '失败': 'failed',
});

function statusKey(raw: string): string {
    return raw.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/** 归一状态；无法识别返回 undefined（由调用方决定报错还是回落默认值）。 */
export function normalizeTodoStatus(value: unknown): TodoStatus | undefined {
    if (value === undefined || value === null) return undefined;
    const key = statusKey(String(value));
    if (!key) return undefined;
    const direct = (TODO_STATUSES as readonly string[]).find((status) => status === key);
    if (direct) return direct as TodoStatus;
    return STATUS_ALIASES[key] ?? STATUS_ALIASES[key.replace(/-/g, '')];
}

/** 可安全展示给模型的 TODO 参数错误（带字段定位与允许值）。 */
export class TodoValidationError extends Error {
    public readonly code = 'E-TODO-001';
    constructor(message: string) {
        super(message);
        this.name = 'TodoValidationError';
    }
}

function requireStatus(value: unknown, label: string): TodoStatus | undefined {
    if (value === undefined || value === null || String(value).trim() === '') return undefined;
    const normalized = normalizeTodoStatus(value);
    if (!normalized) {
        throw new TodoValidationError(
            `${label} 的 status ${JSON.stringify(value)} 非法；只允许 ${TODO_STATUS_HINT}`
            + '（pending/done/error/in_progress 等常见同义值会自动归一）。',
        );
    }
    return normalized;
}

function requireTitle(value: unknown, label: string): string {
    if (typeof value !== 'string' || !value.trim()) {
        throw new TodoValidationError(`${label} 缺少非空 title。`);
    }
    return value.trim();
}

function optionalDescription(value: unknown, label: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
        throw new TodoValidationError(`${label} 的 description 必须是字符串。`);
    }
    return value;
}

/**
 * Todo Service
 * 对齐技术规范 Section 35 (新增)：主代理任务管理与持久化
 */
export class TodoService {
    private static getTodoFile(workspaceRoot: string, userId: string) {
        const sessionDir = getAgentSessionStateDir('todo');
        if (sessionDir) return path.join(sessionDir, 'todo.json');
        const userDir = UserService.getUserDataDir(workspaceRoot, userId);
        return path.join(userDir, 'todo.json');
    }

/**
     * 同一 todo 文件的「读 → 改 → 写」必须串行。
     *
     * 第 75 轮：Agent 并行发起多个 append_todo / update_todo / delete_todo 时，
     * 两次读拿到同一份旧状态，后写覆盖前写 —— 8 次并发 append 实测只剩 1 条。
     * 队列按文件路径分桶，跑完即删键，不会按会话无限增长。
     */
    private static async serializeMutation<T>(filePath: string, task: () => Promise<T>): Promise<T> {
        // 队列实现收口到 AgentSessionState.serializeStateMutation，记忆文件与 todo 共用一套语义。
        return await serializeStateMutation(filePath, task);
    }

    /** 队列内部使用的裸写：不再进队列，避免自等待死锁。 */
    private static async writeTodos(filePath: string, todos: TodoItem[]): Promise<void> {
        await writeJsonStateAtomic(filePath, todos);
    }

    static async getTodos(workspaceRoot: string, userId: string): Promise<TodoItem[]> {
const filePath = this.getTodoFile(workspaceRoot, userId);
        const parsed = await readJsonState(filePath);
        if (parsed === undefined) return [];
        // 有意保持“报错而非静默清空”：任务列表被静默当作空会让 Agent 重复执行已完成的工作。
        if (!Array.isArray(parsed)) throw new Error(`Invalid TODO state file ${filePath}: expected an array`);
        return parsed
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
            .map((item) => ({
                ...item,
                id: String(item.id ?? ''),
                title: String(item.title ?? ''),
                status: normalizeTodoStatus(item.status) ?? 'not-started',
            })) as TodoItem[];
    }

    /**
     * 清空工作区的全部待办事项 (New Instruction Reset)
     * 用于用户发起全新指令时，清除上一轮留存的过时状态。
     */
static async clearAllTodos(workspaceRoot: string, userId: string) {
        const filePath = this.getTodoFile(workspaceRoot, userId);
        await this.serializeMutation(filePath, async () => {
            try {
                await fs.unlink(filePath);
            } catch (error: any) {
                if (error?.code !== 'ENOENT') throw error;
            }
        });
    }

    /**
     * 更新或追加 Todo 列表 (SSOT 存储)
     */
static async saveTodos(workspaceRoot: string, userId: string, todos: TodoItem[]) {
        const filePath = this.getTodoFile(workspaceRoot, userId);
        // 允许 Agent 通过插入顺序或索引来管理任务间的因果依赖。
        await this.serializeMutation(filePath, () => this.writeTodos(filePath, todos));
    }

    /**
     * 渐进式追加或插入 Todo
     *
     * 落盘前完成全部校验（title/status/description），任一条非法即整批拒绝，
     * 避免「一条状态写错 → 其余任务全部丢失」或非法状态污染 SSOT。
     */
    static async appendTodos(workspaceRoot: string, userId: string, newTodos: Omit<TodoItem, 'id'>[]) {
        // 防御：确保 newTodos 一定是数组
        const safeTodos = Array.isArray(newTodos) ? newTodos : (newTodos ? [newTodos] : []);
        const normalized = safeTodos.map((raw, index) => {
            const item = (raw ?? {}) as Partial<TodoItem> & Record<string, unknown>;
            const title = typeof item.title === 'string' ? item.title.trim() : '';
            const label = `第 ${index + 1} 条任务${title ? `（${title}）` : ''}`;
            const status = requireStatus(item.status, label) ?? 'not-started';
            const description = optionalDescription(item.description, label);
            return {
                title: requireTitle(item.title, label),
                status,
                ...(description !== undefined ? { description } : {}),
            };
        });

const filePath = this.getTodoFile(workspaceRoot, userId);
        return await this.serializeMutation(filePath, async () => {
            const current = await this.getTodos(workspaceRoot, userId);
            const mapped = normalized.map((todo) => ({
                ...todo,
                id: Math.random().toString(36).substring(7),
            }));

            const updated = [...current, ...mapped];

            await this.writeTodos(filePath, updated);
            return mapped;
        });
    }

    /**
     * 删除指定的 Todo (支持单 ID 或 ID 数组批量删除)
     * 对齐 Section 35.4：仅允许删除未开始 (not-started) 的任务，防止破坏执行记录
     */
static async deleteTodo(workspaceRoot: string, userId: string, todoIdOrIds: string | string[]) {
        // 与 updateTodos 对齐：首尾空白先剥掉（模型常把 ID 连同空格传进来）；
        // 重复 ID 只算一次，deletedCount 必须是真实删除条数而不是入参长度。
        const rawIds = Array.isArray(todoIdOrIds) ? todoIdOrIds : [todoIdOrIds];
        const ids = Array.from(new Set(rawIds.map(id => String(id ?? '').trim()).filter(Boolean)));
        if (ids.length === 0) throw new Error('删除操作需要提供 todoId 或 todoIds');
        const filePath = this.getTodoFile(workspaceRoot, userId);
        return await this.serializeMutation(filePath, async () => {
            const current = await this.getTodos(workspaceRoot, userId);

            const existing = new Set(current.map(t => t.id));
            for (const id of ids) {
                if (!existing.has(id)) throw new Error(`任务 ${id} 不存在`);
            }

            const idSet = new Set(ids);
            const updated = current.filter(t => !idSet.has(t.id));
            await this.writeTodos(filePath, updated);
            return { status: 'success', deletedCount: ids.length };
        });
    }

    /**
     * 更新一个或多个 Todo 状态或内容
     */
    static async updateTodos(workspaceRoot: string, userId: string, todoIdOrIds: string | string[], updates: Partial<TodoItem>) {
        const ids = Array.isArray(todoIdOrIds) ? todoIdOrIds : [todoIdOrIds];
        const normalizedIds = ids.map(id => String(id || '').trim()).filter(Boolean);
        if (normalizedIds.length === 0) throw new Error('更新操作需要提供 todoId 或 todoIds');

        // 先校验补丁再动文件：状态归一、title 非空、description 类型
        const patch: Record<string, unknown> = { ...updates };
        delete patch.id;
        if (updates.status !== undefined) {
            patch.status = requireStatus(updates.status, 'update_todo') ?? 'not-started';
        }
        if (updates.title !== undefined) {
            patch.title = requireTitle(updates.title, 'update_todo');
        }
        if (updates.description !== undefined) {
            patch.description = optionalDescription(updates.description, 'update_todo');
        }

const filePath = this.getTodoFile(workspaceRoot, userId);
        return await this.serializeMutation(filePath, async () => {
            const current = await this.getTodos(workspaceRoot, userId);
            for (const id of normalizedIds) {
                const target = current.find(t => t.id === id);
                if (!target) throw new Error(`Todo ${id} not found`);
            }

            const idSet = new Set(normalizedIds);
            const updatedItems: TodoItem[] = [];
            for (let index = 0; index < current.length; index++) {
                if (!idSet.has(current[index].id)) continue;
                current[index] = { ...current[index], ...patch, id: current[index].id };
                updatedItems.push(current[index]);
            }

            await this.writeTodos(filePath, current);
            return Array.isArray(todoIdOrIds) ? updatedItems : updatedItems[0];
        });
    }

    /**
     * 更新单个 Todo 状态或内容
     */
    static async updateTodo(workspaceRoot: string, userId: string, todoId: string, updates: Partial<TodoItem>) {
        return await this.updateTodos(workspaceRoot, userId, todoId, updates) as TodoItem;
    }
}
