/**
 * PostgreSQL Worker 核心：唯一持有 pg.Client 的地方（独立子进程内）。
 *
 * 只读保障（本文件是第 2、3 层防线）：
 * - 连接建立后 `SET default_transaction_read_only = on`，会话默认拒绝写。
 * - 每条用户查询包在 `BEGIN TRANSACTION READ ONLY` 中执行，并在结束后 ROLLBACK。
 * - `statement_timeout` 由服务端强制，客户端超时只做兜底中断。
 *
 * 模型永远拿不到连接对象或密码，只能通过 pg_* 工具 → IPC → 本类。
 */
import { Client } from 'pg';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CsvStreamWriter, normalizeCsvExportFormat } from './csvExport.js';
import {
    PG_ERROR_CODES,
    PgToolError,
} from './pgProtocol.js';
import {
    PG_LIMITS,
    assertReadOnlySql,
    assertSafeIdentifier,
    buildBoundedSql,
    clampInt,
    normalizeQueryParams,
    quoteIdentifier,
} from './pgSqlGuard.js';
import type { PgConnectionConfig } from './pgConfig.js';
import { redactSecrets } from './pgConfig.js';

export interface PgFieldLike {
    name: string;
}

export interface PgResultLike {
    rows: unknown[];
    fields?: PgFieldLike[];
    rowCount?: number | null;
    command?: string;
}

export interface PgClientLike {
    connect(): Promise<void>;
    query(config: string | { text: string; values?: unknown[]; rowMode?: 'array' }): Promise<any>;
    end(): Promise<void>;
    on(event: string, listener: (...args: any[]) => void): any;
    connection?: { stream?: { destroy(): void } };
    processID?: number;
}

export type PgClientFactory = (config: Record<string, unknown>) => PgClientLike;

export interface PgWorkerCoreOptions {
    log?: (level: 'info' | 'warn' | 'error', message: string) => void;
    /** 单测注入点；生产环境使用 node-postgres。 */
    /** Worker 启动时绑定的 Agent 会话目录，用于默认导出目标校验。 */
    agentSessionDir?: string;
    clientFactory?: PgClientFactory;
}

export interface PgSessionStatus {
    connectionId?: string;
    connected: boolean;
    workerPid: number;
    backendPid?: number;
    connectedAt?: number;
    lastUsedAt?: number;
    queryCount: number;
    errorCount: number;
    serverVersion?: string;
    schema?: string;
    readOnly: true;
}

export interface PgTableSection {
    title: string;
    columns: string[];
    rows: unknown[][];
    truncated: boolean;
}

const DEFAULT_APPLICATION_NAME = 'deepseek-ide-agent';

function defaultClientFactory(config: Record<string, unknown>): PgClientLike {
    return new Client(config as any) as unknown as PgClientLike;
}

function firstCell(result: any): unknown {
    const rows = Array.isArray(result?.rows) ? result.rows : [];
    const row = rows[0];
    if (row === undefined || row === null) return undefined;
    if (Array.isArray(row)) return row[0];
    if (typeof row === 'object') return Object.values(row as Record<string, unknown>)[0];
    return row;
}

function toWireValue(value: unknown, budget = { truncated: 0 }): unknown {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return capString(value, budget);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Date) return value.toISOString();
    if (Buffer.isBuffer(value)) {
        const hex = value.toString('hex');
        return capString(`\\x${hex}`, budget);
    }
    if (Array.isArray(value)) {
        return value.map((item) => toWireValue(item, budget));
    }
    if (typeof value === 'object') {
        try {
            return capString(JSON.stringify(value), budget);
        } catch {
            return String(value);
        }
    }
    return String(value);
}

function toWireRows(rows: unknown[][], budget: { truncated: number }): unknown[][] {
    const result = new Array<unknown[]>(rows.length);
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
        const row = rows[rowIndex];
        if (!Array.isArray(row)) {
            result[rowIndex] = [];
            continue;
        }
        const cells = new Array<unknown>(row.length);
        for (let cellIndex = 0; cellIndex < row.length; cellIndex += 1) {
            cells[cellIndex] = toWireValue(row[cellIndex], budget);
        }
        result[rowIndex] = cells;
    }
    return result;
}

const CELL_CHAR_LIMIT = 4_000;

function capString(value: string, budget: { truncated: number }): string {
    if (value.length <= CELL_CHAR_LIMIT) return value;
    budget.truncated += 1;
    return `${value.slice(0, CELL_CHAR_LIMIT)}…`;
}

export class PgWorkerCore {
    private client?: PgClientLike;
    private connectPromise?: Promise<void>;
    private connection?: PgConnectionConfig;
    private connectedAt?: number;
    private lastUsedAt?: number;
    private queryCount = 0;
    private errorCount = 0;
    private backendPid?: number;
    private serverVersion?: string;
    private searchPath?: string;
    private busy = false;

    constructor(private readonly options: PgWorkerCoreOptions = {}) {}

    public async handle(op: string, payload: Record<string, unknown>): Promise<unknown> {
        switch (op) {
            case 'ping':
                return { pong: true, connected: Boolean(this.client), workerPid: process.pid };
            case 'connect':
                return await this.connect(payload);
            case 'query':
                return await this.query(payload);
            case 'exportCsv':
                return await this.exportCsv(payload);
case 'inspect':
                return await this.inspect(payload);
            case 'indexes':
                return await this.indexes(payload);
            case 'status':
                return this.status();
            case 'close':
                await this.close();
                return { closed: true };
            default:
                throw new PgToolError(PG_ERROR_CODES.invalidRequest, `未知操作：${op}`);
        }
    }

    public status(): PgSessionStatus {
        return {
            connectionId: this.connection?.id,
            connected: Boolean(this.client),
            workerPid: process.pid,
            backendPid: this.backendPid,
            connectedAt: this.connectedAt,
            lastUsedAt: this.lastUsedAt,
            queryCount: this.queryCount,
            errorCount: this.errorCount,
            serverVersion: this.serverVersion,
            schema: this.connection?.schema,
            readOnly: true,
        };
    }

    public async connect(payload: Record<string, unknown>): Promise<unknown> {
        const connection = this.normalizeConnection(payload.connection);
        const force = payload.force === true;

        if (this.client && this.connection?.id === connection.id && !force) {
            return this.status();
        }

        await this.close();
        this.connection = connection;
        await this.ensureClient();

        return {
            ...this.status(),
            connection: {
                id: connection.id,
                host: connection.host,
                port: connection.port,
                database: connection.database,
                schema: connection.schema,
                user: connection.user,
                hasPassword: Boolean(connection.password),
            },
        };
    }

    public async query(payload: Record<string, unknown>): Promise<unknown> {
        const { sql, bounded } = assertReadOnlySql(payload.sql);
        const params = normalizeQueryParams(payload.params);
        const connection = this.requireConnection();

        const maxRows = clampInt(
            payload.maxRows,
            1,
            PG_LIMITS.queryRowsMax,
            connection.maxRows ?? PG_LIMITS.queryRowsDefault,
        );
        const timeoutMs = clampInt(
            payload.timeoutMs,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
            connection.statementTimeoutMs ?? PG_LIMITS.statementTimeoutDefaultMs,
        );

        const startedAt = Date.now();
        const text = bounded ? buildBoundedSql(sql, maxRows) : sql;
        const cellBudget = { truncated: 0 };

        try {
            const result = await this.runInReadOnlyTransaction(timeoutMs, async (client) => {
                const raw = await client.query({ text, values: params, rowMode: 'array' });
                const rows = Array.isArray(raw?.rows) ? raw.rows as unknown[][] : [];
                return { raw, rows };
            });

            const fields: PgFieldLike[] = Array.isArray(result.raw?.fields) ? result.raw.fields : [];
            const truncated = result.rows.length > maxRows;
            const kept = truncated ? result.rows.slice(0, maxRows) : result.rows;
            this.queryCount += 1;
            this.lastUsedAt = Date.now();

            return {
                columns: fields.map((field) => field.name),
                rows: toWireRows(kept, cellBudget),
                rowCount: kept.length,
                truncated,
                cellsTruncated: cellBudget.truncated,
                elapsedMs: Date.now() - startedAt,
                readOnly: true,
            };
        } catch (error) {
            this.errorCount += 1;
            this.lastUsedAt = Date.now();
            throw this.toPgError(error);
        }
    }

    public async exportCsv(payload: Record<string, unknown>): Promise<unknown> {
        const { sql } = assertReadOnlySql(payload.sql);
        const params = normalizeQueryParams(payload.params);
        this.requireConnection();
        const batchSize = clampInt(
            payload.batchSize,
            1,
            PG_LIMITS.exportBatchSizeMax,
            PG_LIMITS.exportBatchSizeDefault,
        );
        const maxRows = clampInt(
            payload.maxRows,
            1,
            PG_LIMITS.exportRowsMax,
            PG_LIMITS.exportRowsMax,
        );
        const timeoutMs = clampInt(
            payload.timeoutMs,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
            PG_LIMITS.statementTimeoutDefaultMs,
        );
        const format = normalizeCsvExportFormat(payload);
        const workspaceRoot = typeof payload.workspaceRoot === 'string' ? path.resolve(payload.workspaceRoot) : '';
        const outputPath = typeof payload.outputPath === 'string' ? path.resolve(payload.outputPath) : '';
        const agentSessionDir = this.options.agentSessionDir ? path.resolve(this.options.agentSessionDir) : '';
        const outputAllowed = isPathInside(workspaceRoot, outputPath)
            || Boolean(agentSessionDir && isPathInside(agentSessionDir, outputPath));
        if (!workspaceRoot || !outputPath || !outputAllowed || path.extname(outputPath).toLowerCase() !== '.csv') {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'CSV 输出路径必须是工作区或当前 Agent sessionDir 内的 .csv 文件。');
        }
        const [realRoot, realParent] = await Promise.all([
            fs.realpath(workspaceRoot),
            fs.realpath(path.dirname(outputPath)),
        ]);
        if (!isPathInside(realRoot, realParent)) {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'CSV 输出目录不能通过符号链接跳出工作区。');
        }

        const exportId = typeof payload.exportId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(payload.exportId)
            ? payload.exportId
            : randomUUID();
        const temporaryPath = `${outputPath}.tmp-${exportId}`;
        const writer = new CsvStreamWriter(temporaryPath, format);
        const cursorName = 'pg_agent_csv_export';
        const quotedCursor = quoteIdentifier(cursorName);
        const startedAt = Date.now();
        let rowCount = 0;
        let batches = 0;
        let columns: string[] = [];
        let rowLimitReached = false;

        try {
            await this.runInReadOnlyTransaction(timeoutMs, async (client) => {
                await client.query({
                    text: `DECLARE ${quotedCursor} NO SCROLL CURSOR FOR ${sql}`,
                    values: params,
                });
                await writer.open();
                while (rowCount < maxRows) {
                    const fetchSize = Math.min(batchSize, maxRows - rowCount);
                    const raw = await client.query({
                        text: `FETCH FORWARD ${fetchSize} FROM ${quotedCursor}`,
                        rowMode: 'array',
                    });
                    if (batches === 0) {
                        const fields: PgFieldLike[] = Array.isArray(raw?.fields) ? raw.fields : [];
                        columns = fields.map((field) => field.name);
                        await writer.writeHeader(columns);
                    }
                    const rows = Array.isArray(raw?.rows) ? raw.rows as unknown[][] : [];
                    await writer.writeRows(rows);
                    rowCount += rows.length;
                    batches += 1;
                    if (rows.length < fetchSize) break;
                }
                rowLimitReached = rowCount >= maxRows;
                await writer.close();
            });
            await publishCsvFile(temporaryPath, outputPath, payload.overwrite === true);
            this.queryCount += 1;
            this.lastUsedAt = Date.now();
            return {
                columns,
                columnCount: columns.length,
                rowCount,
                bytes: writer.bytes,
                batches,
                batchSize,
                rowLimitReached,
                elapsedMs: Date.now() - startedAt,
                readOnly: true,
            };
        } catch (error) {
            await writer.dispose();
            await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
            this.errorCount += 1;
            this.lastUsedAt = Date.now();
            if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
                throw new PgToolError(PG_ERROR_CODES.invalidRequest, '目标 CSV 已存在；如需覆盖请显式设置 overwrite=true。');
            }
            throw this.toPgError(error);
        }
    }

    public async inspect(payload: Record<string, unknown>): Promise<unknown> {

        const action = String(payload.action ?? 'tables').trim().toLowerCase();
        const connection = this.requireConnection();
        const schema = payload.schema === undefined || payload.schema === null
            ? connection.schema
            : assertSafeIdentifier(payload.schema, 'schema', { code: PG_ERROR_CODES.invalidRequest });
        const timeoutMs = clampInt(
            payload.timeoutMs,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
            connection.statementTimeoutMs ?? PG_LIMITS.statementTimeoutDefaultMs,
        );

        const startedAt = Date.now();
        const cellBudget = { truncated: 0 };

        try {
            if (action === 'schemas') {
                const result = await this.select(timeoutMs, `
                    SELECT n.nspname AS schema,
                           pg_get_userbyid(n.nspowner) AS owner
                    FROM pg_namespace n
                    WHERE n.nspname NOT LIKE 'pg\\_%'
                      AND n.nspname <> 'information_schema'
                    ORDER BY 1
                    LIMIT ${PG_LIMITS.inspectRowsMax + 1}
                `);
                return this.formatSelect(action, result, startedAt, cellBudget);
            }

            if (action === 'tables') {
                const result = await this.select(timeoutMs, `
                    SELECT n.nspname AS schema,
                           c.relname AS name,
                           CASE c.relkind
                                WHEN 'r' THEN 'table'
                                WHEN 'p' THEN 'partitioned table'
                                WHEN 'v' THEN 'view'
                                WHEN 'm' THEN 'materialized view'
                                WHEN 'f' THEN 'foreign table'
                                ELSE c.relkind::text
                           END AS kind,
                           GREATEST(c.reltuples, 0)::bigint AS estimated_rows,
                           pg_total_relation_size(c.oid)::bigint AS total_bytes,
                           obj_description(c.oid, 'pg_class') AS comment
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.relkind IN ('r','p','v','m','f')
                      AND n.nspname NOT LIKE 'pg\\_%'
                      AND n.nspname <> 'information_schema'
                      AND ($1::text IS NULL OR n.nspname = $1)
                    ORDER BY 1, 2
                    LIMIT ${PG_LIMITS.inspectRowsMax + 1}
                `, [schema]);
                return this.formatSelect(action, result, startedAt, cellBudget);
            }

            if (action === 'indexes') {
                const result = await this.select(timeoutMs, `
                    SELECT schemaname AS schema,
                           tablename AS "table",
                           indexname AS name,
                           indexdef AS definition
                    FROM pg_indexes
                    WHERE ($1::text IS NULL OR schemaname = $1)
                    ORDER BY 1, 2, 3
                    LIMIT ${PG_LIMITS.inspectRowsMax + 1}
                `, [schema]);
                return this.formatSelect(action, result, startedAt, cellBudget);
            }

            if (action === 'table') {
                const table = typeof payload.table === 'string' ? payload.table.trim() : '';
                if (!table) {
                    throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'pg_inspect action=table 需要 table 参数。');
                }
                return await this.describeTable(schema, table, timeoutMs, startedAt, cellBudget);
            }

            throw new PgToolError(
                PG_ERROR_CODES.invalidRequest,
                `action 只支持 schemas / tables / table / indexes，当前 ${JSON.stringify(action)}。`,
            );
        } catch (error) {
            this.errorCount += 1;
            throw this.toPgError(error);
        }
    }

/**
     * 批量查看多个表的索引（面向 SQL 性能诊断）。
     *
     * 一次调用返回每张表的规模估算、索引明细（列顺序/方法/唯一/主键/部分/表达式/是否有效/大小）、
     * 索引使用统计（idx_scan）与表级 seq_scan/idx_scan 对比，并附可执行的诊断结论。
     * 统计查询失败时降级为「只看索引定义」，不影响主结果。
     */
    public async indexes(payload: Record<string, unknown>): Promise<unknown> {
        const connection = this.requireConnection();
        const patternInfo = parseTablePatterns(payload.tables);
        const schema = patternInfo.schema
            ? assertSafeIdentifier(patternInfo.schema, 'schema', { code: PG_ERROR_CODES.invalidRequest })
            : payload.schema === undefined || payload.schema === null
                ? connection.schema
                : assertSafeIdentifier(payload.schema, 'schema', { code: PG_ERROR_CODES.invalidRequest });
        const timeoutMs = clampInt(
            payload.timeoutMs,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
            connection.statementTimeoutMs ?? PG_LIMITS.statementTimeoutDefaultMs,
        );
        const includeStats = payload.includeStats !== false;
        const maxTables = clampInt(payload.maxTables, 1, PG_LIMITS.indexesTablesMax, PG_LIMITS.indexesTablesDefault);
        const startedAt = Date.now();

        try {
            // 整个报表在单个只读事务中完成：旧实现 4 段查询各起一个事务
            // （16 次 BEGIN/SHOW/QUERY/ROLLBACK），合并后同语义降至 7 次往返。
            return await this.runInReadOnlyTransaction(timeoutMs, async (client) => {
                const tableRows = await this.queryObjectsInTransaction(client, `
                SELECT n.nspname AS schema,
                       c.relname AS name,
                       CASE c.relkind
                            WHEN 'r' THEN 'table'
                            WHEN 'p' THEN 'partitioned table'
                            WHEN 'm' THEN 'materialized view'
                            WHEN 'f' THEN 'foreign table'
                            ELSE c.relkind::text
                       END AS kind,
                       GREATEST(c.reltuples, 0)::bigint AS estimated_rows,
                       pg_relation_size(c.oid)::bigint AS table_bytes,
                       pg_indexes_size(c.oid)::bigint AS indexes_bytes,
                       pg_total_relation_size(c.oid)::bigint AS total_bytes
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind IN ('r','p','m','f')
                  AND n.nspname = $1
                ORDER BY c.relname
                LIMIT 10001
            `, [schema]);

            const allTables = tableRows.map(toTableMeta);
            const { selected, missing } = selectTables(allTables, patternInfo);
            const truncated = selected.length > maxTables;
            const targets = selected
                .slice(0, maxTables)
                .sort((left, right) => left.name.localeCompare(right.name));
            const tableNames = targets.map((table) => table.name);

            const indexStats = new Map<string, IndexUsageStats>();
            const tableStats = new Map<string, TableStats>();
            let statsAvailable = false;
            let indexRows: Record<string, unknown>[] = [];

            if (tableNames.length) {
                indexRows = await this.queryObjectsInTransaction(client, `
                    SELECT c.relname AS table_name,
                           ic.relname AS index_name,
                           am.amname AS method,
                           i.indisunique AS is_unique,
                           i.indisprimary AS is_primary,
                           i.indisvalid AS is_valid,
                           (i.indpred IS NOT NULL) AS is_partial,
                           (i.indexprs IS NOT NULL) AS is_expression,
                           i.indnkeyatts::int AS key_count,
                           i.indnatts::int AS column_count,
                           pg_get_indexdef(i.indexrelid) AS definition,
                           pg_relation_size(i.indexrelid)::bigint AS size_bytes,
                           (SELECT array_agg(CASE WHEN k.attnum = 0
                                                  THEN pg_get_indexdef(i.indexrelid, k.ord::int, true)
                                                  ELSE a.attname END ORDER BY k.ord)
                              FROM unnest(string_to_array(i.indkey::text, ' ')::int2[])
                                   WITH ORDINALITY AS k(attnum, ord)
                              LEFT JOIN pg_attribute a
                                     ON a.attrelid = i.indrelid
                                    AND a.attnum = k.attnum
                             WHERE k.ord <= i.indnkeyatts) AS key_columns,
                           (SELECT array_agg(a.attname ORDER BY k.ord)
                              FROM unnest(string_to_array(i.indkey::text, ' ')::int2[])
                                   WITH ORDINALITY AS k(attnum, ord)
                              JOIN pg_attribute a
                                ON a.attrelid = i.indrelid
                               AND a.attnum = k.attnum
                             WHERE k.ord > i.indnkeyatts) AS include_columns
                    FROM pg_index i
                    JOIN pg_class c ON c.oid = i.indrelid
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    JOIN pg_class ic ON ic.oid = i.indexrelid
                    JOIN pg_am am ON am.oid = ic.relam
                    WHERE n.nspname = $1
                      AND c.relname = ANY($2::text[])
                    ORDER BY c.relname, ic.relname
                `, [schema, tableNames]);

                if (includeStats) {
                    try {
                        const usageRows = await this.queryObjectsInTransaction(client, `
                            SELECT s.relname AS table_name,
                                   s.indexrelname AS index_name,
                                   s.idx_scan AS scans,
                                   s.idx_tup_read AS tuples_read,
                                   s.idx_tup_fetch AS tuples_fetched
                            FROM pg_stat_user_indexes s
                            WHERE s.schemaname = $1
                              AND s.relname = ANY($2::text[])
                        `, [schema, tableNames]);
                        for (const row of usageRows) {
                            const tableName = String(row.table_name ?? '');
                            const indexName = String(row.index_name ?? '');
                            if (!tableName || !indexName) continue;
                            indexStats.set(`${tableName}::${indexName}`, {
                                scans: toNumber(row.scans) ?? 0,
                                tuplesRead: toNumber(row.tuples_read) ?? 0,
                                tuplesFetched: toNumber(row.tuples_fetched) ?? 0,
                            });
                        }

                        const tableUsageRows = await this.queryObjectsInTransaction(client, `
                            SELECT s.relname AS table_name,
                                   s.seq_scan AS seq_scan,
                                   s.seq_tup_read AS seq_tup_read,
                                   s.idx_scan AS idx_scan,
                                   s.idx_tup_fetch AS idx_tup_fetch,
                                   s.n_live_tup AS live_rows,
                                   s.n_dead_tup AS dead_rows,
                                   s.n_mod_since_analyze AS modified_since_analyze,
                                   s.last_vacuum AS last_vacuum,
                                   s.last_autovacuum AS last_autovacuum,
                                   s.last_analyze AS last_analyze,
                                   s.last_autoanalyze AS last_autoanalyze
                            FROM pg_stat_user_tables s
                            WHERE s.schemaname = $1
                              AND s.relname = ANY($2::text[])
                        `, [schema, tableNames]);
                        for (const row of tableUsageRows) {
                            const tableName = String(row.table_name ?? '');
                            if (!tableName) continue;
                            tableStats.set(tableName, {
                                seqScan: toNumber(row.seq_scan) ?? 0,
                                seqTupRead: toNumber(row.seq_tup_read) ?? 0,
                                idxScan: toNumber(row.idx_scan) ?? 0,
                                idxTupFetch: toNumber(row.idx_tup_fetch) ?? 0,
                                liveRows: toNumber(row.live_rows) ?? 0,
                                deadRows: toNumber(row.dead_rows) ?? 0,
                                modifiedSinceAnalyze: toNumber(row.modified_since_analyze) ?? 0,
                                lastVacuum: toIso(row.last_vacuum) ?? toIso(row.last_autovacuum),
                                lastAnalyze: toIso(row.last_analyze) ?? toIso(row.last_autoanalyze),
                            });
                        }
                        statsAvailable = true;
                    } catch {
                        // 统计视图可能因权限或 track_counts 关闭不可读：降级为只看索引定义。
                        statsAvailable = false;
                        indexStats.clear();
                        tableStats.clear();
                    }
                }
            }

            const indexesByTable = new Map<string, IndexReportIndex[]>();
            for (const row of indexRows) {
                const tableName = String(row.table_name ?? '');
                if (!tableName) continue;
                const list = indexesByTable.get(tableName) ?? [];
                list.push(toIndexReport(row));
                indexesByTable.set(tableName, list);
            }

            const reports = targets.map((table) => {
                const stats = tableStats.get(table.name) ?? null;
                const indexes = (indexesByTable.get(table.name) ?? [])
                    .map((index) => {
                        const usage = indexStats.get(`${table.name}::${index.name}`);
                        return usage ? { ...index, ...usage } : index;
                    })
                    .sort((left, right) => left.name.localeCompare(right.name));
                return {
                    schema: table.schema,
                    table: table.name,
                    kind: table.kind,
                    estimatedRows: table.estimatedRows ?? null,
                    tableBytes: table.tableBytes ?? null,
                    indexesBytes: table.indexesBytes ?? null,
                    totalBytes: table.totalBytes ?? null,
                    stats,
                    indexes,
                    findings: computeIndexFindings(table, indexes, stats, statsAvailable),
                };
            });

            const hints: string[] = [];
            if (!reports.length) {
                hints.push('没有匹配到表：用 pg_inspect { action: "tables" } 核对 schema 与表名。');
            }
            if (missing.length) {
                hints.push(`未找到：${missing.join('、')}（大小写敏感的表名请用双引号包住）。`);
            }
            if (truncated) {
                hints.push(`匹配表数超过 maxTables=${maxTables}，结果已截断；可提高 maxTables 或收窄 tables。`);
            }
            if (includeStats && !statsAvailable) {
                hints.push('未取到 pg_stat_* 统计（权限不足或 track_counts 关闭），本次只依据索引定义判断。');
            }
            hints.push('索引是否命中取决于最左前缀列、谓词与排序方向；最终以 EXPLAIN (ANALYZE, BUFFERS) 验证。');

            return {
                action: 'indexes',
                schema,
                includeStats,
                statsAvailable,
                tableCount: reports.length,
                indexCount: reports.reduce((sum, table) => sum + table.indexes.length, 0),
                truncated,
                missingTables: missing,
                tables: reports,
                hints,
                elapsedMs: Date.now() - startedAt,
            };
            });
        } catch (error) {
            this.errorCount += 1;
            throw this.toPgError(error);
        }
    }

    public async close(): Promise<void> {
        const client = this.client;
        const connection = this.connection;
        this.client = undefined;
        this.connectPromise = undefined;
        this.connection = undefined;
        this.connectedAt = undefined;
        this.backendPid = undefined;
        this.serverVersion = undefined;
        this.searchPath = undefined;

        if (!client) return;
        try {
            await client.end();
        } catch (error) {
            this.options.log?.('warn', this.redact(`关闭连接失败：${(error as Error).message}`, connection));
        }
    }

    /** 超时/取消兜底：先请 PG 取消后端查询，再在仍无响应时断开 socket。 */
    public interrupt(): void {
        const connection = this.connection;
        const pid = this.backendPid;
        if (!connection) return;

        if (pid) {
            void this.cancelBackend(connection, pid);
        }

        const client = this.client;
        const timer = setTimeout(() => {
            if (!this.busy || this.client !== client) return;
            try {
                client?.connection?.stream?.destroy();
            } catch {
                // ignore
            }
        }, 1_500);
        timer.unref?.();
    }

    private async cancelBackend(connection: PgConnectionConfig, pid: number): Promise<void> {
        let cancelClient: PgClientLike | undefined;
        try {
            cancelClient = this.createClient(connection);
            cancelClient.on('error', () => undefined);
            await cancelClient.connect();
            await cancelClient.query({ text: 'SELECT pg_cancel_backend($1)', values: [pid] });
        } catch {
            // 取消是尽力而为；socket 兜底会处理
        } finally {
            await cancelClient?.end().catch(() => undefined);
        }
    }

    private async describeTable(
        schema: string,
        table: string,
        timeoutMs: number,
        startedAt: number,
        cellBudget: { truncated: number },
    ): Promise<unknown> {
        // 一次只读事务完成全部 5 条元数据查询：旧实现每条 select 各自
        // BEGIN/SHOW/QUERY/ROLLBACK（20 次往返），这里降到 8 次且语义不变。
        return await this.runInReadOnlyTransaction(timeoutMs, async (client) => {
            const exists = await this.queryRowsInTransaction(client, `
                SELECT to_regclass(format('%I.%I', $1::text, $2::text))::text AS ref
            `, [schema, table]);
            const ref = firstCell(exists);
            if (!ref) {
                throw new PgToolError(
                    PG_ERROR_CODES.invalidRequest,
                    `未找到表 ${schema}.${table}。先用 pg_inspect { action: "tables" } 确认表名与 schema。`,
                );
            }

            const columns = await this.queryRowsInTransaction(client, `
                SELECT c.ordinal_position::int AS position,
                       c.column_name AS name,
                       c.data_type AS type,
                       c.is_nullable AS nullable,
                       c.column_default AS default_value,
                       col_description(a.attrelid, a.attnum) AS comment
                FROM information_schema.columns c
                LEFT JOIN pg_attribute a
                       ON a.attrelid = to_regclass(format('%I.%I', c.table_schema, c.table_name))
                      AND a.attname = c.column_name
                      AND a.attnum > 0
                WHERE c.table_schema = $1 AND c.table_name = $2
                ORDER BY c.ordinal_position
            `, [schema, table]);

            const constraints = await this.queryRowsInTransaction(client, `
                SELECT con.conname AS name,
                       CASE con.contype
                            WHEN 'p' THEN 'primary key'
                            WHEN 'u' THEN 'unique'
                            WHEN 'f' THEN 'foreign key'
                            WHEN 'c' THEN 'check'
                            WHEN 'x' THEN 'exclusion'
                            ELSE con.contype::text
                       END AS kind,
                       pg_get_constraintdef(con.oid) AS definition
                FROM pg_constraint con
                WHERE con.conrelid = to_regclass(format('%I.%I', $1::text, $2::text))
                ORDER BY con.contype, con.conname
            `, [schema, table]);

            const indexes = await this.queryRowsInTransaction(client, `
                SELECT indexname AS name, indexdef AS definition
                FROM pg_indexes
                WHERE schemaname = $1 AND tablename = $2
                ORDER BY 1
            `, [schema, table]);

            const comment = await this.queryRowsInTransaction(client, `
                SELECT obj_description(cl.oid, 'pg_class') AS comment
                FROM pg_class cl
                WHERE cl.oid = to_regclass(format('%I.%I', $1::text, $2::text))
            `, [schema, table]);

            const sections: PgTableSection[] = [
                this.toSection('columns', columns, cellBudget),
                this.toSection('constraints', constraints, cellBudget),
                this.toSection('indexes', indexes, cellBudget),
            ];

            return {
                action: 'table',
                schema,
                table,
                comment: firstCell(comment) ?? null,
                sections,
                elapsedMs: Date.now() - startedAt,
            };
        });
    }

    private async queryRowsInTransaction(
        client: PgClientLike,
        text: string,
        values: unknown[] = [],
    ): Promise<PgResultLike> {
        const result = await client.query({ text: text.trim(), values, rowMode: 'array' });
        return {
            rows: Array.isArray(result?.rows) ? result.rows : [],
            fields: Array.isArray(result?.fields) ? result.fields : [],
            rowCount: typeof result?.rowCount === 'number' ? result.rowCount : null,
        } as PgResultLike;
    }

    private async queryObjectsInTransaction(
        client: PgClientLike,
        text: string,
        values: unknown[] = [],
    ): Promise<Record<string, unknown>[]> {
        const result = await client.query({ text: text.trim(), values });
        const rows = Array.isArray(result?.rows) ? result.rows : [];
        return rows.filter((row: unknown): row is Record<string, unknown> => Boolean(row) && typeof row === 'object');
    }

    private async select(timeoutMs: number, text: string, values: unknown[] = []): Promise<PgResultLike> {
        return await this.runInReadOnlyTransaction(timeoutMs, async (client) =>
            await this.queryRowsInTransaction(client, text, values));
    }

    private formatSelect(
        action: string,
        result: PgResultLike,
        startedAt: number,
        cellBudget: { truncated: number },
    ): unknown {
        const rows = result.rows as unknown[][];
        const truncated = rows.length > PG_LIMITS.inspectRowsMax;
        const kept = truncated ? rows.slice(0, PG_LIMITS.inspectRowsMax) : rows;
        return {
            action,
            columns: (result.fields ?? []).map((field) => field.name),
            rows: toWireRows(kept, cellBudget),
            rowCount: kept.length,
            truncated,
            cellsTruncated: cellBudget.truncated,
            elapsedMs: Date.now() - startedAt,
        };
    }

    private toSection(title: string, result: PgResultLike, cellBudget: { truncated: number }): PgTableSection {
        return {
            title,
            columns: (result.fields ?? []).map((field) => field.name),
            rows: toWireRows(result.rows as unknown[][], cellBudget),
            truncated: false,
        };
    }

    private async runInReadOnlyTransaction<T>(
        timeoutMs: number,
        work: (client: PgClientLike) => Promise<T>,
    ): Promise<T> {
        const client = await this.ensureClient();
        this.busy = true;
        try {
            await this.beginReadOnly(client, timeoutMs);
            return await work(client);
        } finally {
            this.busy = false;
            try {
                await client.query('ROLLBACK');
            } catch {
                // 连接已断开时无法回滚；ensureClient 会在下次调用时重连
            }
        }
    }

    private async beginReadOnly(client: PgClientLike, timeoutMs: number): Promise<void> {
        await client.query([
            'BEGIN TRANSACTION READ ONLY',
            `SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`,
            `SET LOCAL idle_in_transaction_session_timeout = ${Math.trunc(timeoutMs) + 5_000}`,
        ].join('; '));

        const check = await client.query({ text: 'SHOW transaction_read_only', rowMode: 'array' });
        if (String(firstCell(check)).toLowerCase() !== 'on') {
            throw new PgToolError(
                PG_ERROR_CODES.readOnlyViolation,
                '无法建立只读事务，已拒绝执行查询。',
                { hint: '请确认连接用户没有通过角色设置强制可写事务，或联系 DBA 检查。' },
            );
        }
    }

    private requireConnection(): PgConnectionConfig {
        if (!this.connection) {
            throw new PgToolError(PG_ERROR_CODES.notConnected, '会话尚未连接，请先调用 pg_open_session。');
        }
        return this.connection;
    }

    private async ensureClient(): Promise<PgClientLike> {
        if (this.client) return this.client;
        if (!this.connection) {
            throw new PgToolError(PG_ERROR_CODES.notConnected, '会话尚未连接，请先调用 pg_open_session。');
        }
        if (!this.connectPromise) {
            this.connectPromise = this.openConnection(this.connection).finally(() => {
                // 成功后也要清空：连接可能随后因 error/end 被丢弃，下次调用需要重新建立。
                this.connectPromise = undefined;
            });
        }
        await this.connectPromise;
        if (!this.client) {
            throw new PgToolError(PG_ERROR_CODES.connectFailed, '数据库连接未就绪。');
        }
        return this.client;
    }

    private async openConnection(connection: PgConnectionConfig): Promise<void> {
        const client = this.createClient(connection);
        client.on('error', (error: Error) => {
            this.options.log?.('warn', this.redact(`连接错误：${error.message}`, connection));
            if (this.client === client) this.client = undefined;
        });
        client.on('end', () => {
            if (this.client === client) this.client = undefined;
        });

        try {
            await client.connect();
            // 第 2 层防线：会话级默认只读，任何遗漏的写语句都会被 PG 拒绝。
            await client.query('SET default_transaction_read_only = on');
            const check = await client.query({ text: 'SHOW default_transaction_read_only', rowMode: 'array' });
            if (String(firstCell(check)).toLowerCase() !== 'on') {
                throw new PgToolError(
                    PG_ERROR_CODES.readOnlyViolation,
                    '无法将会话设置为只读，已拒绝连接。',
                );
            }
            if (connection.schema) {
                await client.query(`SET search_path TO ${quoteIdentifier(connection.schema)}`);
            }

            const info = await client.query({
                text: `SELECT current_database() AS database,
                              current_user AS db_user,
                              current_setting('server_version') AS version,
                              current_setting('search_path') AS search_path,
                              pg_backend_pid() AS backend_pid`,
                rowMode: 'array',
            });
            const row = Array.isArray(info?.rows) ? info.rows[0] ?? [] : [];
            this.serverVersion = row[2] ? String(row[2]) : undefined;
            this.searchPath = row[3] ? String(row[3]) : undefined;
            this.backendPid = row[4] !== undefined ? Number(row[4]) : undefined;
        } catch (error) {
            try {
                await client.end();
            } catch {
                // ignore
            }
            throw this.toConnectError(error, connection);
        }

        this.client = client;
        this.connectedAt = Date.now();
        this.options.log?.(
            'info',
            `connected ${connection.id} ${connection.host}:${connection.port}/${connection.database}`
            + ` backend_pid=${this.backendPid ?? '?'} server=${this.serverVersion ?? '?'}`,
        );
    }

    private createClient(connection: PgConnectionConfig): PgClientLike {
        const config: Record<string, unknown> = {
            host: connection.host,
            port: connection.port,
            database: connection.database,
            user: connection.user,
            password: connection.password,
            application_name: connection.applicationName || DEFAULT_APPLICATION_NAME,
            connectionTimeoutMillis: connection.connectTimeoutMs ?? PG_LIMITS.connectTimeoutDefaultMs,
            keepAlive: true,
            ssl: connection.ssl,
        };
        if (config.ssl === undefined) delete config.ssl;
        if (config.password === undefined) delete config.password;
        const factory = this.options.clientFactory ?? defaultClientFactory;
        return factory(config);
    }

    private normalizeConnection(value: unknown): PgConnectionConfig {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'connect 需要 connection 对象。');
        }
        const raw = value as Record<string, unknown>;
        const host = String(raw.host ?? '').trim();
        const database = String(raw.database ?? '').trim();
        const user = String(raw.user ?? '').trim();
        const schema = assertSafeIdentifier(raw.schema ?? 'public', 'schema');
        const port = clampInt(raw.port, 1, 65535, 5432);
        if (!host || !database || !user) {
            throw new PgToolError(
                PG_ERROR_CODES.invalidRequest,
                'connect 需要 host / database / user / schema（port 默认 5432）。',
            );
        }
        return {
            id: String(raw.id ?? database),
            host,
            port,
            database,
            schema,
            user,
            password: typeof raw.password === 'string' ? raw.password : undefined,
            ssl: raw.ssl as PgConnectionConfig['ssl'],
            applicationName: typeof raw.applicationName === 'string' ? raw.applicationName : undefined,
            maxRows: typeof raw.maxRows === 'number' ? raw.maxRows : undefined,
            statementTimeoutMs: typeof raw.statementTimeoutMs === 'number' ? raw.statementTimeoutMs : undefined,
            connectTimeoutMs: typeof raw.connectTimeoutMs === 'number' ? raw.connectTimeoutMs : undefined,
        };
    }

    private toPgError(error: unknown): PgToolError {
        if (error instanceof PgToolError) return error;
        const err = error as { code?: string; message?: string; detail?: string; hint?: string; position?: string };
        const message = this.redact(err?.message || String(error));
        return new PgToolError(PG_ERROR_CODES.pgError, message, {
            detail: err?.detail ? this.redact(err.detail) : undefined,
            hint: err?.hint ? this.redact(err.hint) : undefined,
            pgCode: err?.code,
        });
    }

    private toConnectError(error: unknown, connection: PgConnectionConfig): PgToolError {
        if (error instanceof PgToolError) return error;
        const err = error as { code?: string; message?: string; detail?: string };
        const message = this.redact(err?.message || String(error), connection);
        return new PgToolError(
            PG_ERROR_CODES.connectFailed,
            message,
            {
                detail: err?.detail ? this.redact(err.detail, connection) : undefined,
                pgCode: err?.code,
                hint: `目标 ${connection.host}:${connection.port}/${connection.database}；`
                    + '请检查网络、pg_hba.conf、用户与密码（密码不会出现在日志中）。',
            },
        );
    }

    private redact(text: string, connection?: PgConnectionConfig): string {
        return redactSecrets(text, [connection?.password ?? this.connection?.password]);
    }
}

// ─── pg_list_indexes 辅助：表模式解析、行映射与性能诊断 ──────────────

interface TableMeta {
    schema: string;
    name: string;
    kind: string;
    estimatedRows?: number;
    tableBytes?: number;
    indexesBytes?: number;
    totalBytes?: number;
}

interface IndexUsageStats {
    scans: number;
    tuplesRead: number;
    tuplesFetched: number;
}

interface IndexReportIndex extends Partial<IndexUsageStats> {
    name: string;
    method: string;
    unique: boolean;
    primary: boolean;
    valid: boolean;
    partial: boolean;
    expression: boolean;
    keyColumns: string[];
    includeColumns: string[];
    predicate: string;
    definition: string;
    sizeBytes?: number;
}

interface TableStats {
    seqScan: number;
    seqTupRead: number;
    idxScan: number;
    idxTupFetch: number;
    liveRows: number;
    deadRows: number;
    modifiedSinceAnalyze: number;
    lastVacuum: string | null;
    lastAnalyze: string | null;
}

interface IndexFinding {
    code: string;
    severity: 'critical' | 'warn' | 'info';
    message: string;
    index?: string;
}

interface TablePattern {
    raw: string;
    quoted: boolean;
    wildcard: boolean;
    regex: RegExp;
}

/** 解析 tables 参数：支持 table / schema.table / 通配 order* / 逗号分隔字符串。 */
function parseTablePatterns(value: unknown): { schema?: string; patterns: TablePattern[] } {
    const items = Array.isArray(value)
        ? value
        : typeof value === 'string'
            ? value.split(',')
            : [];
    const raws = items
        .map((item) => String(item ?? '').trim())
        .filter((item) => item.length > 0);
    if (raws.length > PG_LIMITS.indexesTablesMax) {
        throw new PgToolError(
            PG_ERROR_CODES.invalidRequest,
            `tables 最多 ${PG_LIMITS.indexesTablesMax} 项；表更多时省略 tables 覆盖整个 schema，或分批调用。`,
        );
    }

    let schema: string | undefined;
    const patterns: TablePattern[] = [];
    for (const raw of raws) {
        if (raw.length > 128) {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, `表名过长：${JSON.stringify(raw.slice(0, 32))}…`);
        }
        let name = raw;
        const dot = raw.indexOf('.');
        if (dot > 0) {
            const prefix = raw.slice(0, dot).replace(/"/g, '');
            if (!prefix) {
                throw new PgToolError(PG_ERROR_CODES.invalidRequest, `schema 前缀为空：${JSON.stringify(raw)}`);
            }
            if (schema === undefined) {
                schema = prefix;
            } else if (schema !== prefix) {
                throw new PgToolError(
                    PG_ERROR_CODES.invalidRequest,
                    'tables 中的 schema 前缀必须一致；需要跨 schema 时分别调用，用 schema 参数切换。',
                );
            }
            name = raw.slice(dot + 1);
        }
        patterns.push(compileTablePattern(name));
    }
    return schema === undefined ? { patterns } : { schema, patterns };
}

function compileTablePattern(raw: string): TablePattern {
    const quoted = raw.includes('"');
    const text = raw.replace(/"/g, '').trim();
    if (!text) {
        throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'tables 中存在空表名。');
    }
    const wildcard = text.includes('*') || text.includes('%');
    const body = text
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\*/g, '.*')
        .replace(/%/g, '.*');
    return {
        raw: text,
        quoted,
        wildcard,
        regex: new RegExp(`^${body}$`, quoted ? '' : 'i'),
    };
}

function selectTables(
    tables: TableMeta[],
    patternInfo: { patterns: TablePattern[] },
): { selected: TableMeta[]; missing: string[] } {
    if (!patternInfo.patterns.length) {
        return { selected: tables, missing: [] };
    }
    const selected: TableMeta[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const pattern of patternInfo.patterns) {
        const matched = tables.filter((table) => pattern.regex.test(table.name));
        if (!matched.length) {
            missing.push(pattern.raw);
            continue;
        }
        for (const table of matched) {
            if (seen.has(table.name)) continue;
            seen.add(table.name);
            selected.push(table);
        }
    }
    return { selected, missing };
}

function toTableMeta(row: Record<string, unknown>): TableMeta {
    return {
        schema: String(row.schema ?? ''),
        name: String(row.name ?? ''),
        kind: String(row.kind ?? 'table'),
        estimatedRows: toNumber(row.estimated_rows),
        tableBytes: toNumber(row.table_bytes),
        indexesBytes: toNumber(row.indexes_bytes),
        totalBytes: toNumber(row.total_bytes),
    };
}

function toIndexReport(row: Record<string, unknown>): IndexReportIndex {
    const definition = String(row.definition ?? '');
    return {
        name: String(row.index_name ?? ''),
        method: String(row.method ?? ''),
        unique: row.is_unique === true,
        primary: row.is_primary === true,
        valid: row.is_valid !== false,
        partial: row.is_partial === true,
        expression: row.is_expression === true,
        keyColumns: toStringArray(row.key_columns),
        includeColumns: toStringArray(row.include_columns),
        predicate: extractPredicate(definition),
        definition,
        sizeBytes: toNumber(row.size_bytes),
    };
}

function toStringArray(value: unknown): string[] {
    if (Array.isArray(value)) return value.map((item) => String(item ?? ''));
    if (typeof value === 'string' && value.startsWith('{') && value.endsWith('}')) {
        return value
            .slice(1, -1)
            .split(',')
            .map((item) => item.trim().replace(/^"|"$/g, ''))
            .filter((item) => item.length > 0);
    }
    return [];
}

function toNumber(value: unknown): number | undefined {
    if (value === null || value === undefined) return undefined;
    const parsed = typeof value === 'number' ? value : Number(String(value));
    return Number.isFinite(parsed) ? parsed : undefined;
}

function toIso(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    return String(value);
}

/** 从 indexdef 中提取部分索引的谓词，用于判重与展示。 */
function extractPredicate(definition: string): string {
    const match = /\sWHERE\s/i.exec(definition);
    return match ? definition.slice(match.index).replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

function sameColumns(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((column, index) => column === right[index]);
}

function isKeyPrefix(short: string[], long: string[]): boolean {
    if (!short.length || short.length >= long.length) return false;
    return short.every((column, index) => column === long[index]);
}

/**
 * 把索引与统计转成可执行的诊断结论。
 * 只输出与「慢查询定位」直接相关的项，避免淹没关键信息。
 */
function computeIndexFindings(
    table: TableMeta,
    indexes: IndexReportIndex[],
    stats: TableStats | null,
    statsAvailable: boolean,
): IndexFinding[] {
    const findings: IndexFinding[] = [];
    const push = (finding: IndexFinding): void => {
        if (findings.length < 12) findings.push(finding);
    };

    if (!indexes.length) {
        push({
            code: 'no_index',
            severity: 'warn',
            message: '该表没有任何索引：等值/范围过滤与 ORDER BY 都会退化为全表扫描，先按真实 WHERE 列建索引。',
        });
    }

    for (const index of indexes) {
        if (!index.valid) {
            push({
                code: 'invalid_index',
                severity: 'critical',
                index: index.name,
                message: `索引 ${index.name} 处于 invalid 状态（构建失败或中断），规划器不会使用；需要 REINDEX。`,
            });
        }
        if (index.expression) {
            push({
                code: 'expression_index',
                severity: 'info',
                index: index.name,
                message: `表达式索引 ${index.name}：查询须使用完全相同的表达式（如 lower(col)）才会命中。`,
            });
        }
        if (index.partial) {
            push({
                code: 'partial_index',
                severity: 'info',
                index: index.name,
                message: `部分索引 ${index.name}：仅当查询包含相同谓词时才可用，跨谓词查询无法命中。`,
            });
        }
        if (statsAvailable && !index.primary && !index.unique) {
            const scans = index.scans;
            if (scans === 0) {
                push({
                    code: 'unused_index',
                    severity: 'warn',
                    index: index.name,
                    message: `索引 ${index.name} 在统计窗口内从未被扫描（idx_scan=0），白占空间与写入成本；确认无查询依赖后可 DROP。`,
                });
            }
        }
    }

    // 完全重复：同方法、同列顺序、同谓词
    const duplicates = new Set<string>();
    for (let outer = 0; outer < indexes.length; outer += 1) {
        for (let inner = outer + 1; inner < indexes.length; inner += 1) {
            const left = indexes[outer];
            const right = indexes[inner];
            if (duplicates.has(right.name)) continue;
            if (left.method !== right.method) continue;
            if (!sameColumns(left.keyColumns, right.keyColumns)) continue;
            if (left.predicate !== right.predicate) continue;
            duplicates.add(right.name);
            push({
                code: 'duplicate_index',
                severity: 'warn',
                index: right.name,
                message: `索引 ${right.name} 与 ${left.name} 的列、方法与谓词完全相同，重复索引只增加写入与维护成本。`,
            });
        }
    }

    // 前缀冗余：短索引的列是另一个同谓词索引的前缀
    for (const short of indexes) {
        if (short.primary || short.unique || duplicates.has(short.name)) continue;
        const coveredBy = indexes.find((long) => long !== short
            && long.method === short.method
            && long.predicate === short.predicate
            && isKeyPrefix(short.keyColumns, long.keyColumns));
        if (coveredBy) {
            push({
                code: 'prefix_redundant',
                severity: 'warn',
                index: short.name,
                message: `索引 ${short.name} 的列 (${short.keyColumns.join(', ')}) 是 ${coveredBy.name} 的前缀，`
                    + '通常可被后者覆盖；只有在需要更小索引体积时才保留。',
            });
        }
    }

    if (stats) {
        if (stats.seqScan >= 100
            && stats.seqScan > stats.idxScan * 10
            && (table.estimatedRows ?? 0) > 1_000) {
            push({
                code: 'seq_scan_dominant',
                severity: 'warn',
                message: `顺序扫描远多于索引扫描（seq_scan=${stats.seqScan}，idx_scan=${stats.idxScan}）：`
                    + '检查过滤列是否缺索引、是否未命中索引首列，或范围本就大到该走顺序扫描。',
            });
        }
        if (stats.lastAnalyze === null && (table.estimatedRows ?? 0) > 0) {
            push({
                code: 'never_analyzed',
                severity: 'info',
                message: '该表没有 ANALYZE 记录，统计信息可能不准（行数估算偏差会误导执行计划）；先 ANALYZE。',
            });
        } else if (stats.modifiedSinceAnalyze > Math.max(1_000, stats.liveRows * 0.1)) {
            push({
                code: 'stale_stats',
                severity: 'info',
                message: `自上次 ANALYZE 以来约 ${stats.modifiedSinceAnalyze} 行变更，统计已过期，计划可能偏离。`,
            });
        }
        if (stats.deadRows > 0 && stats.liveRows > 0 && stats.deadRows > stats.liveRows * 0.2) {
            push({
                code: 'bloat',
                severity: 'info',
                message: `死元组偏高（n_dead_tup=${stats.deadRows} / n_live_tup=${stats.liveRows}），`
                    + '表膨胀会放大扫描成本，可考虑 VACUUM。',
            });
        }
    }

    return findings;
}

function isPathInside(root: string, candidate: string): boolean {
    const relative = path.relative(path.resolve(root), path.resolve(candidate));
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function publishCsvFile(temporaryPath: string, outputPath: string, overwrite: boolean): Promise<void> {
    if (overwrite) {
        // Windows 不允许可靠地 rename 到已存在文件；先备份再发布，失败时恢复旧文件。
        const backupPath = `${outputPath}.bak-${randomUUID()}`;
        let backedUp = false;
        try {
            await renameWithRetry(outputPath, backupPath);
            backedUp = true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        try {
            await renameWithRetry(temporaryPath, outputPath);
        } catch (error) {
            if (backedUp) await renameWithRetry(backupPath, outputPath).catch(() => undefined);
            throw error;
        }
        if (backedUp) await fs.rm(backupPath, { force: true }).catch(() => undefined);
        return;
    }
    // 硬链接能原子创建目标且绝不覆盖；临时文件与目标位于同一目录/卷。
    await fs.link(temporaryPath, outputPath);
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
}

async function renameWithRetry(source: string, target: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            await fs.rename(source, target);
            return;
        } catch (error) {
            lastError = error;
            const code = (error as NodeJS.ErrnoException).code;
            if (!['EPERM', 'EBUSY'].includes(String(code)) || attempt === 4) throw error;
            await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        }
    }
    throw lastError;
}
