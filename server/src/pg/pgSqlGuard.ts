/**
 * PostgreSQL 只读访问规范（唯一真值来源）。
 *
 * - 模型只能通过 pg_* 工具访问数据库；pg_query 仅允许单条只读语句。
 * - 工具层与 Worker 层都会调用本文件，任一层被绕过仍有事务级只读兜底。
 * - 本层负责「快速失败 + 明确提示」；真正的安全边界是 PG 的只读事务与只读角色。
 */
import { PG_ERROR_CODES, PgToolError } from './pgProtocol.js';

/** 面向交互式查询的预算；工具层与 Worker 层共同执行。 */
export const PG_LIMITS = {
    queryRowsDefault: 200,
    queryRowsMax: 5000,
    exportBatchSizeDefault: 1000,
    exportBatchSizeMax: 10000,
    exportRowsMax: 100_000_000,
    exportTimeoutDefaultMs: 60 * 60_000,
    exportTimeoutMaxMs: 24 * 60 * 60_000,
    inspectRowsMax: 500,
    indexesTablesDefault: 20,
    indexesTablesMax: 200,
    paramsMax: 200,
    paramBytesMax: 256 * 1024,
    statementTimeoutDefaultMs: 30_000,
    statementTimeoutMaxMs: 300_000,
    connectTimeoutDefaultMs: 8_000,
    connectTimeoutMaxMs: 60_000,
    resultBytesDefault: 48 * 1024,
    resultBytesMax: 256 * 1024,
    cellChars: 160,
    identifierMaxLength: 63,
    sessionsMax: 5,
    sessionIdleTimeoutDefaultMs: 10 * 60_000,
} as const;

/** 只读语句允许的前缀。DESCRIBE/COPY/SET 等一律不在白名单内。 */
const READONLY_PREFIX = /^(select|with|values|table|explain|show)\b/i;

/** EXPLAIN / SHOW 的结果规模由服务端决定且很小，无需外层包装。 */
const UNWRAPPED_PREFIX = /^(explain|show)\b/i;

/**
 * 任何位置出现都拒绝的写/管理关键字（词边界匹配）。
 *
 * 只保留「无法作为普通列名」或「出现在 WITH 数据修改 CTE / SELECT INTO 中」的词，
 * 减少误伤；独立命令（VACUUM / ANALYZE / SET 等）本来就会被前缀白名单拦下。
 */
const FORBIDDEN_KEYWORDS = [
    'insert', 'update', 'delete', 'merge', 'truncate',
    'create', 'alter', 'drop', 'grant', 'revoke',
    'into', 'copy', 'call', 'do',
    'begin', 'commit', 'rollback', 'savepoint',
    'set', 'reset',
] as const;

/** 加锁子句：只读事务里也会报错，这里提前给出可读提示。 */
const LOCKING_CLAUSE = /\bfor\s+(?:no\s+key\s+update|key\s+share|update|share)\b/i;

/**
 * 具备写数据、读文件、执行任意 SQL、操作复制/统计等副作用的内置函数。
 * 前缀兜底避免 PG 新增同类函数绕过策略。
 */
const FORBIDDEN_FUNCTION_NAMES = [
    'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf', 'pg_rotate_logfile',
    'pg_create_restore_point', 'pg_switch_wal', 'pg_promote', 'pg_start_backup', 'pg_stop_backup',
    'pg_backup_start', 'pg_backup_stop', 'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir',
    'pg_stat_file', 'set_config', 'nextval', 'setval', 'pg_notify',
    'pg_create_physical_replication_slot', 'pg_create_logical_replication_slot',
    'pg_drop_replication_slot', 'pg_import_system_collations',
    'query_to_xml', 'query_to_xmlschema', 'query_to_xml_and_xmlschema', 'cursor_to_xml',
    'lo_import', 'lo_export', 'lo_unlink', 'lo_create', 'lo_creat', 'lo_from_bytea', 'lo_put',
].join('|');

const FORBIDDEN_FUNCTION_PATTERN = new RegExp(
    `\\b(?:${FORBIDDEN_FUNCTION_NAMES}`
    + '|lo_[a-z0-9_]+'
    + '|dblink[a-z0-9_]*'
    + '|pg_advisory_[a-z0-9_]+'
    + '|pg_stat_reset[a-z0-9_]*'
    + '|pg_replication_origin_[a-z0-9_]+'
    + '|pg_wal_replay_[a-z0-9_]+'
    + ')\\s*\\(',
    'i',
);

/** 带引号的函数名（`"pg_read_file"('x')`）会被 sanitize 抹空内容，需要单独校验。 */
const FORBIDDEN_FUNCTION_NAME_PATTERN = new RegExp(
    `^(?:${FORBIDDEN_FUNCTION_NAMES}`
    + '|lo_[a-z0-9_]+'
    + '|dblink[a-z0-9_]*'
    + '|pg_advisory_[a-z0-9_]+'
    + '|pg_stat_reset[a-z0-9_]*'
    + '|pg_replication_origin_[a-z0-9_]+'
    + '|pg_wal_replay_[a-z0-9_]+'
    + ')$',
    'i',
);

const QUOTED_FUNCTION_CALL = /"((?:[^"]|"")+)"\s*\(/g;

const FORBIDDEN_KEYWORD_PATTERN = new RegExp(`\\b(?:${FORBIDDEN_KEYWORDS.join('|')})\\b`, 'i');

/** 匹配 `$tag$` 形式的 dollar-quote 起始标记（`$$` 或 `$tag$`）。 */
function matchDollarQuoteStart(sql: string, index: number): { delimiter: string } | null {
    const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(index));
    if (!match) return null;
    return { delimiter: match[0] };
}

/**
 * 去掉注释并把字符串/引用标识符/dollar-quote 的内容抹空，避免数据里的关键字、
 * 分号或括号干扰策略判断。保留引号本身，便于识别异常结构。
 */
export function sanitizeSqlForPolicy(sql: string): string {
    let out = '';
    let i = 0;
    const n = sql.length;
    while (i < n) {
        const ch = sql[i];
        const next = sql[i + 1];

        if (ch === '-' && next === '-') {
            while (i < n && sql[i] !== '\n') i++;
            out += ' ';
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
            i = Math.min(i + 2, n);
            out += ' ';
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            out += quote;
            i++;
            while (i < n) {
                if (sql[i] === quote) {
                    if (sql[i + 1] === quote) {
                        i += 2;
                        continue;
                    }
                    i++;
                    break;
                }
                i++;
            }
            out += quote;
            continue;
        }
        if (ch === '$') {
            const opener = matchDollarQuoteStart(sql, i);
            if (opener) {
                const close = sql.indexOf(opener.delimiter, i + opener.delimiter.length);
                out += '$';
                i = close === -1 ? n : close + opener.delimiter.length;
                out += '$';
                continue;
            }
        }
        out += ch;
        i++;
    }
    return out;
}

/** 按顶层分号拆分；返回去掉首尾空白的非空语句。 */
export function splitSqlStatements(sql: string): string[] {
    const statements: string[] = [];
    let current = '';
    let i = 0;
    const n = sql.length;
    while (i < n) {
        const ch = sql[i];
        const next = sql[i + 1];
        if (ch === '-' && next === '-') {
            while (i < n && sql[i] !== '\n') {
                current += sql[i];
                i++;
            }
            continue;
        }
        if (ch === '/' && next === '*') {
            current += ch + next;
            i += 2;
            while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) {
                current += sql[i];
                i++;
            }
            if (i < n) {
                current += '*/';
                i += 2;
            }
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            current += ch;
            i++;
            while (i < n) {
                current += sql[i];
                if (sql[i] === quote) {
                    if (sql[i + 1] === quote) {
                        current += sql[i + 1];
                        i += 2;
                        continue;
                    }
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === '$') {
            const opener = matchDollarQuoteStart(sql, i);
            if (opener) {
                const close = sql.indexOf(opener.delimiter, i + opener.delimiter.length);
                const end = close === -1 ? n : close + opener.delimiter.length;
                current += sql.slice(i, end);
                i = end;
                continue;
            }
        }
        if (ch === ';') {
            statements.push(current);
            current = '';
            i++;
            continue;
        }
        current += ch;
        i++;
    }
    statements.push(current);
    return statements
        .filter((statement) => sanitizeSqlForPolicy(statement).trim().length > 0)
        .map((statement) => statement.trim());
}

export interface ReadOnlySqlCheck {
    /** 可直接执行的 SQL（保留注释与字符串原样）。 */
    sql: string;
    /** 是否需要外层 LIMIT 包装（EXPLAIN / SHOW 不需要）。 */
    bounded: boolean;
}

/**
 * 校验用户 SQL：单条、只读、无写/管理/文件/复制副作用。
 * 不通过时抛出 SQL_REJECTED，消息直接反馈给模型。
 */
export function assertReadOnlySql(rawSql: unknown): ReadOnlySqlCheck {
    const text = typeof rawSql === 'string' ? rawSql.trim() : '';
    if (!text) {
        throw new PgToolError(PG_ERROR_CODES.sqlRejected, 'pg_query 需要非空的 sql 参数。');
    }

    const statements = splitSqlStatements(text);
    if (statements.length === 0) {
        throw new PgToolError(PG_ERROR_CODES.sqlRejected, 'SQL 为空（只有注释）。');
    }
    if (statements.length !== 1) {
        throw new PgToolError(
            PG_ERROR_CODES.sqlRejected,
            `只允许单条只读 SQL，当前包含 ${statements.length} 条语句。请拆分后逐条调用。`,
        );
    }

    const sql = statements[0];
    const policy = sanitizeSqlForPolicy(sql);

    if (!READONLY_PREFIX.test(policy.trim())) {
        throw new PgToolError(
            PG_ERROR_CODES.sqlRejected,
            'pg_query 仅支持 SELECT / WITH / VALUES / TABLE / EXPLAIN / SHOW 等只读查询；'
            + '该工具不支持任何写操作、DDL 或会话管理命令。',
        );
    }

    if (LOCKING_CLAUSE.test(policy)) {
        throw new PgToolError(
            PG_ERROR_CODES.sqlRejected,
            '只读查询禁止使用 FOR UPDATE / FOR SHARE 等加锁子句。',
        );
    }

    const keyword = policy.match(FORBIDDEN_KEYWORD_PATTERN);
    if (keyword) {
        throw new PgToolError(
            PG_ERROR_CODES.sqlRejected,
            `只读查询禁止出现 ${keyword[0].toUpperCase()}（写操作、DDL、SELECT INTO 与事务控制均被拒绝）。`,
        );
    }

    const fn = policy.match(FORBIDDEN_FUNCTION_PATTERN);
    if (fn) {
        throw new PgToolError(
            PG_ERROR_CODES.sqlRejected,
            `只读查询禁止调用有副作用的函数 ${fn[0].replace(/\s*\($/, '')}()。`,
        );
    }

    QUOTED_FUNCTION_CALL.lastIndex = 0;
    let quoted: RegExpExecArray | null;
    while ((quoted = QUOTED_FUNCTION_CALL.exec(sql)) !== null) {
        const name = quoted[1].replace(/""/g, '"');
        if (FORBIDDEN_FUNCTION_NAME_PATTERN.test(name)) {
            throw new PgToolError(
                PG_ERROR_CODES.sqlRejected,
                `只读查询禁止调用有副作用的函数 ${name}()。`,
            );
        }
    }

    if (/\b(?:from|join)\s+'/.test(policy)) {
        throw new PgToolError(
            PG_ERROR_CODES.sqlRejected,
            '只读查询禁止直接扫描文件路径。',
        );
    }

    return { sql, bounded: !UNWRAPPED_PREFIX.test(policy.trim()) };
}

/**
 * 把用户查询包一层 LIMIT，保证 PG 只返回需要展示的行数（不会把整表拉到内存）。
 * 末尾补换行，避免用户 SQL 以行注释结尾时把 `)` 注释掉。
 */
export function buildBoundedSql(sql: string, maxRows: number): string {
    return `SELECT * FROM (\n${sql}\n) AS pg_agent_view LIMIT ${Math.trunc(maxRows) + 1}`;
}

/** 仅允许简单标识符，避免 schema / 连接 id 注入。 */
export function assertSafeIdentifier(
    name: unknown,
    label: string,
    options: { maxLength?: number; code?: string } = {},
): string {
    const maxLength = options.maxLength ?? PG_LIMITS.identifierMaxLength;
    const code = options.code ?? PG_ERROR_CODES.configInvalid;
    const value = typeof name === 'string' ? name.trim() : '';
    if (!value) {
        throw new PgToolError(code, `${label} 不能为空。`);
    }
    if (value.length > maxLength) {
        throw new PgToolError(code, `${label} 不能超过 ${maxLength} 个字符。`);
    }
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(value)) {
        throw new PgToolError(
            code,
            `${label} 不是合法标识符：${JSON.stringify(value)}。只能包含字母、数字、下划线和 $，且不能以数字开头。`,
        );
    }
    return value;
}

/** 连接 id 允许 . 与 -，便于使用 crm-prod 这类可读命名。 */
export function assertConnectionId(value: unknown): string {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id) {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, '连接 id 不能为空。');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
        throw new PgToolError(
            PG_ERROR_CODES.configInvalid,
            `连接 id 只能包含字母、数字、点、下划线、连字符（≤64），当前为 ${JSON.stringify(id)}。`,
        );
    }
    return id;
}

export function quoteIdentifier(value: string): string {
    return `"${value.replace(/"/g, '""')}"`;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(num)));
}

/** pg_query 的绑定参数：允许 JSON 标量与日期，禁止函数/undefined 等不可序列化值。 */
export function normalizeQueryParams(value: unknown): unknown[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
        throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'params 必须是数组（按 $1,$2… 顺序绑定）。');
    }
    if (value.length > PG_LIMITS.paramsMax) {
        throw new PgToolError(
            PG_ERROR_CODES.limitExceeded,
            `params 最多 ${PG_LIMITS.paramsMax} 项，当前 ${value.length} 项。`,
        );
    }
    return value.map((item, index) => {
        const reject = (): never => {
            throw new PgToolError(
                PG_ERROR_CODES.invalidRequest,
                `params[${index}] 类型不支持。只允许 string / number / boolean / null / Date / 数组 / 普通对象。`,
            );
        };

        if (item === null) return item;
        const type = typeof item;
        if (type === 'string' || type === 'boolean') return item;
        if (type === 'number') {
            if (!Number.isFinite(item)) {
                throw new PgToolError(PG_ERROR_CODES.invalidRequest, `params[${index}] 不是有限数字。`);
            }
            return item;
        }
        if (type !== 'object') return reject();

        if (item instanceof Date) return item;
        if (Array.isArray(item)) {
            if (safeJsonBytes(item) > PG_LIMITS.paramBytesMax) {
                throw new PgToolError(
                    PG_ERROR_CODES.limitExceeded,
                    `params[${index}] 序列化后超过 ${PG_LIMITS.paramBytesMax} 字节。`,
                );
            }
            return item;
        }
        const proto = Object.getPrototypeOf(item);
        if (proto !== Object.prototype && proto !== null) return reject();
        if (safeJsonBytes(item) > PG_LIMITS.paramBytesMax) {
            throw new PgToolError(
                PG_ERROR_CODES.limitExceeded,
                `params[${index}] 序列化后超过 ${PG_LIMITS.paramBytesMax} 字节。`,
            );
        }
        return item;
    });
}

function safeJsonBytes(value: unknown): number {
    try {
        return JSON.stringify(value)?.length ?? 0;
    } catch {
        throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'params 包含无法序列化的对象（存在循环引用？）。');
    }
}
