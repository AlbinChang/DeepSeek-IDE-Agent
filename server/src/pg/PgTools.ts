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
    private readonly sessionService: PgSessionService;

    constructor(private readonly workspaceRoot: string) {
        this.sessionService = new PgSessionService(workspaceRoot);
    }

    private service(): PgSessionService {
        return this.sessionService;
    }

    async listConnections(params: any, context?: any) {
        return await this.service().listConnections(context);
    }

    async openSession(params: any, context?: any) {
        return await this.service().openSession(params || {}, context);
    }

    async listSessions(params: any, context?: any) {
        return await this.service().listSessions(context);
    }

    async closeSession(params: any, context?: any) {
        return await this.service().closeSession(params || {}, context);
    }

    async query(params: any, context?: any) {
        return await this.service().query(params || {}, context);
    }

    async exportCsv(params: any, context?: any) {
        return await this.service().exportCsv(params || {}, context);
    }

async inspect(params: any, context?: any) {
        return await this.service().inspect(params || {}, context);
    }

    async indexes(params: any, context?: any) {
        return await this.service().indexes(params || {}, context);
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
                description: '关闭 PostgreSQL 会话；可用 all=true 关闭当前 Agent 会话在当前工作区的全部连接。',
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
                        resultFormat: {
                            type: 'string',
                            enum: ['text', 'json'],
                            description: 'text 为默认文本表格；json 返回 columns/rows 等结构化数据，供 Workflow 表达式和 for 使用',
                        },
                    },
                    required: ['sql'],
                },
            },
            {
                name: 'pg_export_csv',
                description: '把单条只读 SQL 通过服务端游标分批流式导出为工作区 CSV；文件流带背压、原子落盘，'
                    + '默认 UTF-8 BOM、不覆盖已有文件；覆盖模式带备份回滚。返回 path/rowCount/bytes/batches 等结构化元数据，可直接用于 Workflow。',
                parameters: {
                    type: 'object',
                    properties: {
                        connection: connectionParam,
                        sql: {
                            type: 'string',
                            description: '单条只读 SELECT/WITH/VALUES/TABLE/EXPLAIN/SHOW，支持 $1,$2… 参数绑定',
                        },
                        params: { type: 'array', items: {}, description: 'SQL 绑定参数' },
                        path: {
                            type: 'string',
                            description: '工作区内 .csv 输出路径；省略时写入 exports/pg-export-<时间>.csv',
                        },
                        batchSize: {
                            type: 'integer', minimum: 1, maximum: 10000,
                            description: '每批 FETCH 行数，默认 1000；内存随批次而非整表增长',
                        },
                        maxRows: {
                            type: 'integer', minimum: 1, maximum: 100000000,
                            description: '可选最大导出行数，默认 100000000；达到上限时 rowLimitReached=true',
                        },
                        timeoutMs: {
                            type: 'integer', minimum: 1000, maximum: 300000,
                            description: 'DECLARE/每次 FETCH 的服务端语句超时，默认 30000',
                        },
                        exportTimeoutMs: {
                            type: 'integer', minimum: 1000, maximum: 86400000,
                            description: '整个导出请求的取消/超时预算，默认 3600000（1 小时）',
                        },
                        delimiter: { type: 'string', enum: [',', ';', '\t', '|'], description: '字段分隔符，默认逗号' },
                        includeHeader: { type: 'boolean', description: '是否写表头，默认 true' },
                        bom: { type: 'boolean', description: '是否写 UTF-8 BOM，默认 true，便于 Excel 正确识别中文' },
                        nullValue: { type: 'string', maxLength: 1024, description: 'NULL 的文本表示，默认空字符串' },
                        quoteAll: { type: 'boolean', description: '是否给所有字段加双引号，默认 false' },
                        lineEnding: { type: 'string', enum: ['CRLF', 'LF'], description: '换行格式，默认 CRLF' },
                        overwrite: { type: 'boolean', description: '显式允许原子覆盖已有 CSV，默认 false' },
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
            {
                name: 'pg_list_indexes',
                description: '一次查看多个表的索引：列顺序、方法、唯一/主键/部分/表达式/是否有效、索引大小、'
                    + 'idx_scan 使用统计与表级 seq_scan/idx_scan 对比，并给出性能诊断提示（无索引/未使用/重复/前缀冗余/统计过期等）；'
                    + '用于定位慢查询为何不走索引。tables 省略时覆盖当前 schema 全部表。',
                parameters: {
                    type: 'object',
                    properties: {
                        connection: connectionParam,
                        schema: {
                            type: 'string',
                            description: 'schema 名称；省略时使用连接配置里的 schema',
                        },
                        tables: {
                            type: 'array',
                            items: { type: 'string' },
                            description: '表名列表：table / schema.table / 通配 order*；可一次传多表，省略=当前 schema 全部表（≤200 项）',
                        },
                        includeStats: {
                            type: 'boolean',
                            description: '是否读取 pg_stat_user_indexes / pg_stat_user_tables 的使用统计，默认 true',
                        },
                        maxTables: {
                            type: 'integer',
                            minimum: 1,
                            maximum: 200,
                            description: '最多返回多少张表，默认 20',
                        },
                        timeoutMs: {
                            type: 'integer',
                            minimum: 1000,
                            maximum: 300000,
                            description: '服务端语句超时，默认 30000',
                        },
                        resultFormat: {
                            type: 'string',
                            enum: ['text', 'json'],
                            description: 'text 为紧凑表格；json 返回结构化 tables/findings，供 Workflow 表达式与后续节点使用',
                        },
                    },
                },
            },
        ];
    }
}
