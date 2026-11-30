import { PgSessionService } from './PgSessionService.js';

/**
 * PostgreSQL 只读查询原子工具集。
 *
 * 设计原则：
 * - 模型只接触「连接 id」，不接触 host/密码/连接对象。
 * - 所有访问由独立 Worker 进程执行（见 PgProcessClient），会话可回收、可重连。
 * - 只读由「SQL 策略 + 会话默认只读 + 每条查询只读事务」三层保证。
 */
export class PgTools {
    constructor(private readonly workspaceRoot: string) {}

    private service(): PgSessionService {
        return new PgSessionService(this.workspaceRoot);
    }

    async listConnections(params: any, context?: any) {
        return await this.service().listConnections();
    }

    async openSession(params: any, context?: any) {
        return await this.service().openSession(params || {}, context);
    }

    async listSessions(params: any, context?: any) {
        return await this.service().listSessions();
    }

    async closeSession(params: any, context?: any) {
        return await this.service().closeSession(params || {});
    }

    async query(params: any, context?: any) {
        return await this.service().query(params || {}, context);
    }

    async inspect(params: any, context?: any) {
        return await this.service().inspect(params || {}, context);
    }

    static getDefinitions() {
        const connectionParam = {
            type: 'string',
            description: '连接 id 或名称（见 pg_list_connections）；只配置了一个连接时可省略',
        };

        return [
            {
                name: 'pg_list_connections',
                description: '列出 PostgreSQL 连接配置（.pg/pg-connections.json）与会话状态；密码永远不会返回。',
                parameters: {
                    type: 'object',
                    properties: {},
                },
            },
            {
                name: 'pg_open_session',
                description: '打开（或复用）一条 PostgreSQL 只读会话，返回服务端版本、backend pid 与只读状态。',
                parameters: {
                    type: 'object',
                    properties: {
                        connection: connectionParam,
                        force: {
                            type: 'boolean',
                            description: '先断开再重连（修改密码或配置后使用）',
                        },
                    },
                },
            },
            {
                name: 'pg_list_sessions',
                description: '查看当前存活的 PostgreSQL 会话（状态、backend pid、查询数、空闲时长）。',
                parameters: {
                    type: 'object',
                    properties: {},
                },
            },
            {
                name: 'pg_close_session',
                description: '关闭 PostgreSQL 会话；可用 all=true 关闭当前工作区全部会话。',
                parameters: {
                    type: 'object',
                    properties: {
                        connection: connectionParam,
                        all: {
                            type: 'boolean',
                            description: '关闭全部会话（忽略 connection）',
                        },
                    },
                },
            },
            {
                name: 'pg_query',
                description: '执行单条只读 SQL（SELECT/WITH/VALUES/TABLE/EXPLAIN/SHOW）。语句自动包在只读事务中并限制返回行数；'
                    + '任何写操作、DDL、事务控制都会被拒绝。',
                parameters: {
                    type: 'object',
                    properties: {
                        connection: connectionParam,
                        sql: {
                            type: 'string',
                            description: '单条只读 SQL，支持 $1,$2… 占位符（配合 params 绑定）',
                        },
                        params: {
                            type: 'array',
                            description: '按 $1,$2… 顺序绑定的参数（string/number/boolean/null）',
                            items: {},
                        },
                        maxRows: {
                            type: 'integer',
                            minimum: 1,
                            maximum: 5000,
                            description: '最多返回行数，默认 200',
                        },
                        timeoutMs: {
                            type: 'integer',
                            minimum: 1000,
                            maximum: 300000,
                            description: '服务端语句超时，默认 30000',
                        },
                    },
                    required: ['sql'],
                },
            },
            {
                name: 'pg_inspect',
                description: '查看数据库结构：schemas（schema 列表）/ tables（表与视图）/ table（列、约束、索引）/ indexes（索引）。'
                    + '写查询前先用它确认表名与列名。',
                parameters: {
                    type: 'object',
                    properties: {
                        connection: connectionParam,
                        action: {
                            type: 'string',
                            enum: ['schemas', 'tables', 'table', 'indexes'],
                            description: '探查类型，省略时 tables',
                        },
                        schema: {
                            type: 'string',
                            description: 'schema 名称；省略时使用连接配置里的 schema',
                        },
                        table: {
                            type: 'string',
                            description: 'action=table 时必填：表名（不含 schema）',
                        },
                    },
                },
            },
        ];
    }
}
