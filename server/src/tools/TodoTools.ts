import { TodoService, normalizeTodoStatus } from '@/services/TodoService.js';

/** 状态枚举：schema 给模型看规范值；同义词由 normalizeArgs + TodoService 归一。 */
const TODO_STATUS_ENUM = ['not-started', 'in-progress', 'completed', 'failed'];

const TODO_STATUS_SCHEMA = {
    type: 'string',
    enum: TODO_STATUS_ENUM,
    description: 'not-started|in-progress|completed|failed；pending/done/error/in_progress 等同义值自动归一',
};

/**
 * Todo 工具集 (Task Management Tools)
 * 对齐技术规范 Section 35：主代理任务管理与持久化
 *
 * 原子化设计：每个工具只做一件事，不再通过 operation 参数分发。
 * - list_todos: 读取当前任务清单
 * - append_todo: 追加新任务
 * - update_todo: 更新已有任务
 * - delete_todo: 删除任务
 */
export class TodoTools {
    constructor(private workspaceRoot: string) {}

    private guardBackgroundService(context: any) {
        if (context?.isBackgroundService) {
            throw new Error('权限越界：后台服务不可直接操作系统级任务清单。');
        }
    }

    private normalizeTodos(raw: any): any[] {
        if (!raw) return [];
        return Array.isArray(raw) ? raw : [raw];
    }

    /**
     * 校验前语义归一：把模型常写的同义状态（pending/done/error/in_progress…）
     * 映射成 schema 规范值，避免「一个词写错 → 整批 append 失败」。
     * 由 ToolManager 在 coerceParams 之后、validateParams 之前调用。
     */
    static normalizeArgs(args: any): any {
        if (!args || typeof args !== 'object') return args;
        const raw = (args as any).todos;
        const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : null);
        if (!list) return args;

        const normalized = list.map((item: any) => {
            if (!item || typeof item !== 'object') return item;
            const status = normalizeTodoStatus(item.status);
            if (!status || item.status === status) return item;
            return { ...item, status };
        });
        return { ...args, todos: Array.isArray(raw) ? normalized : normalized[0] };
    }

    private async totalCount(userId: string): Promise<number> {
        const todos = await TodoService.getTodos(this.workspaceRoot, userId);
        return todos.length;
    }

    // ─── 原子操作实现 ───────────────────────────────────────

    async listTodos(params?: any, context?: any) {
        // 兼容单参数 listTodos(context) 或双参数 listTodos(params, context)
        let ctx = context;
        let p = params;
        if (params && !context && (params.userId !== undefined || params.isBackgroundService !== undefined)) {
            ctx = params;
            p = undefined;
        }

        this.guardBackgroundService(ctx);
        const userId = ctx?.userId || 'system';
        const todos = await TodoService.getTodos(this.workspaceRoot, userId);

        const result: { todos: any[]; total: number; warning?: string } = { todos, total: todos.length };

        // 防错引导：若模型误将 todos/todo 参数传给 list_todos，给予明确警告
        if (p && (p.todos || p.todo || (Array.isArray(p) && p.length > 0))) {
            result.warning = '⚠️ list_todos 是纯只读查询工具，不会保存你传入的 todos！如需新增/规划任务，请立即调用 append_todo 工具。';
        }

        return result;
    }

    async appendTodo(params: any, context: any) {
        this.guardBackgroundService(context);
        const userId = context?.userId || 'system';
        const normalizedTodos = this.normalizeTodos(params.todos);
        if (!normalizedTodos.length) {
            throw new Error('append_todo 需要提供 todos 数组，每项至少包含 title（status 可省略）。');
        }
        // 校验/归一在 TodoService.appendTodos 内完成：任一条非法整批拒绝，不写入半成品。
        const appended = await TodoService.appendTodos(this.workspaceRoot, userId, normalizedTodos);
        const total = await this.totalCount(userId);
        return {
            status: 'success',
            // 新任务内容就是模型刚传入的，只回传标识与状态，避免整段 description 回显。
            appended: appended.map(({ id, title, status }: any) => ({ id, title, status })),
            total,
        };
    }

    async updateTodo(params: any, context: any) {
        this.guardBackgroundService(context);
        const userId = context?.userId || 'system';
        const normalizedTodos = this.normalizeTodos(params.todos);
        if (!normalizedTodos.length) {
            throw new Error('update_todo 需要提供 todos 数组，每项至少包含 id（可改 status/title/description）。');
        }
        const updated: any[] = [];
        for (const item of normalizedTodos) {
            if (!item.id) throw new Error('update_todo 每项必须提供 id');
            const { id, ...updates } = item;
            const result = await TodoService.updateTodo(this.workspaceRoot, userId, id, updates);
            updated.push(result);
        }
        const currentTodos = await TodoService.getTodos(this.workspaceRoot, userId);
        return {
            status: 'success',
            updated: updated.length === 1 ? updated[0] : updated,
            total: currentTodos.length,
            // 只回传精简清单，避免每次更新都回显全部 description；需要详情时用 list_todos。
            todos: currentTodos.map(({ id, title, status }: any) => ({ id, title, status })),
            message: '任务状态已更新。'
        };
    }

    async deleteTodo(params: any, context: any) {
        this.guardBackgroundService(context);
        const userId = context?.userId || 'system';
        // 原子化：统一使用 ids 参数（接受字符串或数组）
        const rawIds = params.ids;
        const ids: string[] = !rawIds ? [] : Array.isArray(rawIds) ? rawIds : [rawIds];
        if (!ids.length) throw new Error('delete_todo 需要提供 ids（任务 ID 字符串或字符串数组）');
        const deletion = await TodoService.deleteTodo(this.workspaceRoot, userId, ids);
        const total = await this.totalCount(userId);
        const deletedCount = typeof deletion?.deletedCount === 'number' ? deletion.deletedCount : (Array.isArray(deletion) ? deletion.length : (deletion ? 1 : 0));
        return { status: 'success', deleted: deletedCount, total };
    }

    // ─── 原子工具定义 ───────────────────────────────────────

    static getDefinitions() {
        return [
            {
                name: 'list_todos',
                description: '读取当前用户的 TODO 清单。',
                parameters: {
                    type: 'object',
                    properties: {},
                    required: []
                }
            },
            {
                name: 'append_todo',
                description: '追加任务。status: not-started|in-progress|completed|failed（默认 not-started，pending/done 归一）。',
                parameters: {
                    type: 'object',
                    properties: {
                        todos: {
                            type: 'array',
                            description: '非空任务数组，每项至少含 title',
                            items: {
                                type: 'object',
                                properties: {
                                    title: { type: 'string', description: '简短任务标题' },
                                    status: TODO_STATUS_SCHEMA,
                                    description: { type: 'string', description: '任务说明' }
                                },
                                required: ['title']
                            }
                        }
                    },
                    required: ['todos']
                }
            },
            {
                name: 'update_todo',
                description: '更新 TODO（status 同 append_todo，可改 title/description）。',
                parameters: {
                    type: 'object',
                    properties: {
                        todos: {
                            type: 'array',
                            description: '非空更新数组，每项含 id 与至少一个更新字段',
                            items: {
                                type: 'object',
                                properties: {
                                    id: { type: 'string', description: 'TODO ID' },
                                    status: TODO_STATUS_SCHEMA,
                                    title: { type: 'string', description: '新标题' },
                                    description: { type: 'string', description: '更新说明' }
                                },
                                required: ['id']
                            }
                        }
                    },
                    required: ['todos']
                }
            },
            {
                name: 'delete_todo',
                description: '按 ID 删除 TODO。',
                parameters: {
                    type: 'object',
                    properties: {
                        ids: {
                            description: '待删除的 TODO ID。',
                            anyOf: [
                                { type: 'string' },
                                { type: 'array', items: { type: 'string' } }
                            ]
                        }
                    },
                    required: ['ids']
                }
            }
        ];
    }
}
