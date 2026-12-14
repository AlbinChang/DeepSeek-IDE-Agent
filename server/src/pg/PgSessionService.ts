/**
 * PostgreSQL 工具层：把 pg_* 工具参数翻译成 Worker 请求，并把结果压缩成
 * 适合模型上下文的文本（超限时落盘到 .pg/exports/）。
 *
 * 连接配置与密码只在本层与 Worker 之间传递：工具输出、日志、错误信息一律脱敏。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PgProcessClient } from './PgProcessClient.js';
import {
    PG_ERROR_CODES,
    PgToolError,
    type PgAgentSessionScope,
} from './pgProtocol.js';
import {
    findPgConnection,
    loadPgConfig,
    maskPgConnection,
    redactSecrets,
    resolvePgConfigCandidates,
    type PgConfigDocument,
    type PgConnectionConfig,
} from './pgConfig.js';
import { PG_LIMITS, clampInt } from './pgSqlGuard.js';
import { PathUtils } from '@/utils/PathUtils.js';

export interface PgToolContext extends Partial<PgAgentSessionScope> {
    abortSignal?: AbortSignal;
    userId?: string;
    traceId?: string;
}

interface PgQueryResult {
    columns: string[];
    rows: unknown[][];
    rowCount: number;
    truncated: boolean;
    cellsTruncated?: number;
    elapsedMs: number;
}

interface PgInspectResult extends PgQueryResult {
    action: 'schemas' | 'tables' | 'indexes';
}

interface PgTableInspectResult {
    action: 'table';
    schema: string;
    table: string;
    comment: string | null;
    sections: { title: string; columns: string[]; rows: unknown[][]; truncated: boolean }[];
    elapsedMs: number;
}

interface PgIndexUsageStats {
    scans: number;
    tuplesRead: number;
    tuplesFetched: number;
}

interface PgIndexReportIndex extends Partial<PgIndexUsageStats> {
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

interface PgTableStats {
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

interface PgIndexFinding {
    code: string;
    severity: 'critical' | 'warn' | 'info';
    message: string;
    index?: string;
}

interface PgIndexTableReport {
    schema: string;
    table: string;
    kind: string;
    estimatedRows: number | null;
    tableBytes: number | null;
    indexesBytes: number | null;
    totalBytes: number | null;
    stats: PgTableStats | null;
    indexes: PgIndexReportIndex[];
    findings: PgIndexFinding[];
}

interface PgListIndexesResult {
    action: 'indexes';
    schema: string;
    includeStats: boolean;
    statsAvailable: boolean;
    tableCount: number;
    indexCount: number;
    truncated: boolean;
    missingTables: string[];
    tables: PgIndexTableReport[];
    hints: string[];
    elapsedMs: number;
}

interface PgSessionStatusLike {
    connectionId?: string;
    connected?: boolean;
    workerPid?: number;
    backendPid?: number;
    connectedAt?: number;
    lastUsedAt?: number;
    queryCount?: number;
    errorCount?: number;
    serverVersion?: string;
    schema?: string;
}

const EXPORT_DIR = '.pg/exports';
const DEFAULT_MAX_BYTES = PG_LIMITS.resultBytesDefault;

/** PostgreSQL SQLSTATE → 面向模型的可执行建议。 */
const PG_ERROR_HINTS: Record<string, string> = {
    '42P01': '表不存在：先用 pg_inspect { action: "tables" } 确认 schema 与表名（区分大小写时可加双引号）。',
    '42703': '列不存在：用 pg_inspect { action: "table", table: "..." } 查看真实列名。',
    '42601': 'SQL 语法错误：检查引号、逗号、括号是否配对（只允许单条语句）。',
    '42883': '函数不存在或参数类型不匹配：确认函数名与参数类型。',
    '57014': '查询被取消或超时：加 WHERE / LIMIT 缩小范围，或调大 statementTimeoutMs。',
    '25006': '只读事务拒绝了写操作：pg_query 仅支持查询，这是预期保护。',
    '28P01': '认证失败：检查配置里的 user / password（密码不会出现在日志中）。',
    '28000': '认证被拒：检查 pg_hba.conf 是否允许该用户从当前地址连接。',
    '3D000': '数据库不存在：检查配置里的 database。',
    '42501': '权限不足：请联系 DBA 为只读账号授予 SELECT 权限。',
    '08001': '无法建立连接：检查网络、host/port 与 SSL 配置。',
    '08006': '连接中断：可能是网络抖动或会话被服务端终止，重试即可自动重连。',
    '53300': '数据库连接数已满：稍后重试，或让 DBA 调整 max_connections。',
    '22001': '值超长。',
    '22P02': '参数类型与列类型不匹配：检查 params 中传入的值。',
};

function requireAgentScope(context?: PgToolContext): PgAgentSessionScope {
    const sessionId = context?.sessionId?.trim() ?? '';
    const sessionDir = context?.sessionDir?.trim() ?? '';
    if (!sessionId || !sessionDir) {
        throw new PgToolError(
            PG_ERROR_CODES.sessionRequired,
            'pg_* 需要 ToolExecutionContext.sessionId/sessionDir；业务 connectionId 不能替代 Agent session。',
        );
    }
    return { sessionId, sessionDir: path.resolve(sessionDir) };
}

interface PgConfigCacheEntry {
    path: string;
    mtimeMs: number;
    size: number;
    doc: PgConfigDocument;
}

/**
 * 配置解析（读取 + JSON.parse + 逐连接 normalize + 密码文件读取）按工作区跨
 * PgSessionService 实例共享：AgentService 每次工具调用都会 new PgTools/PgSessionService，
 * 实例字段缓存在真实调用链上命中率为 0。命中时只做一次 stat 校验文件变更。
 */
const PG_CONFIG_CACHE_LIMIT = 32;
const pgConfigCache = new Map<string, PgConfigCacheEntry>();

function pgConfigCacheKey(workspaceRoot: string): string {
    const explicitPath = process.env.PG_CONFIG_PATH?.trim() ?? '';
    return `${workspaceRoot}\u0000${explicitPath}`;
}

async function statConfigFile(filePath: string): Promise<{ mtimeMs: number; size: number } | undefined> {
    try {
        const stat = await fs.stat(filePath);
        return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
        return undefined;
    }
}

export class PgSessionService {
    constructor(private readonly workspaceRoot: string, private readonly defaultAgentScope?: PgAgentSessionScope) {}

    private agentScope(context?: PgToolContext): PgAgentSessionScope {
        return requireAgentScope({
            ...context,
            sessionId: context?.sessionId ?? this.defaultAgentScope?.sessionId,
            sessionDir: context?.sessionDir ?? this.defaultAgentScope?.sessionDir,
        });
    }

    private get client(): PgProcessClient {
        return PgProcessClient.getInstance();
    }

    private get root(): string {
        return path.resolve(this.workspaceRoot);
    }

    // ─── 工具入口 ──────────────────────────────────────────

    public async listConnections(context?: PgToolContext): Promise<string> {
        const scope = this.agentScope(context);
        const doc = await this.currentConfig();
        const sessions = new Map(
            this.client.listSessions(scope, this.root).map((session) => [session.connectionId, session]),
        );

        const lines = [
            `[pg_list_connections] ${doc.connections.length} 个连接 · 配置：${this.toWorkspaceRelative(doc.path)}`,
        ];
        for (const connection of doc.connections) {
            const masked = maskPgConnection(connection);
            const session = sessions.get(masked.id);
            const state = session
                ? (session.running ? `会话运行中（worker pid ${session.pid ?? '?'}）` : '会话空闲（已回收，调用时自动重连）')
                : '未建立会话';
            lines.push(
                `- ${masked.id}${masked.name && masked.name !== masked.id ? `（${masked.name}）` : ''}`
                + `  ${masked.host}:${masked.port}/${masked.database}`
                + ` · schema=${masked.schema} · user=${masked.user}`
                + ` · 密码 ${masked.hasPassword ? '已配置（不显示）' : '未配置'}`
                + ` · ssl=${masked.ssl}`
                + ` · ${state}`,
            );
            if (masked.description) lines.push(`  ${masked.description}`);
        }
        for (const warning of doc.warnings) {
            lines.push(`提示：${warning}`);
        }
        lines.push(
            '',
            '说明：本工具只读；密码永远不会返回。用 pg_open_session 打开会话，用 pg_inspect 查看库结构。',
        );
        return lines.join('\n');
    }

    public async openSession(params: Record<string, unknown>, context?: PgToolContext): Promise<string> {
        const scope = this.agentScope(context);
        const connection = await this.resolveConnection(params.connection);
        const status = await this.client.openSession(scope, this.root, connection, {
            force: params.force === true,
            signal: context?.abortSignal,
            timeoutMs: this.connectTimeoutMs(connection),
        }) as PgSessionStatusLike;

        return [
            `[pg_open_session] ${connection.id} · PostgreSQL ${status.serverVersion || '?'} · 只读已启用`,
            `${connection.host}:${connection.port}/${connection.database}`
            + ` · schema=${connection.schema} · user=${connection.user}`
            + ` · backend_pid=${status.backendPid ?? '?'} · worker_pid=${status.workerPid ?? '?'}`,
            '会话已就绪：可直接 pg_query / pg_inspect；用 pg_list_sessions 查看状态，pg_close_session 关闭。',
        ].join('\n');
    }

    public async listSessions(context?: PgToolContext): Promise<string> {
        const scope = this.agentScope(context);
        const handles = this.client.listSessions(scope, this.root).filter((session) => session.running);
        if (!handles.length) {
            return [
                '[pg_list_sessions] 当前没有存活的 PostgreSQL 会话。',
                '提示：用 pg_open_session 打开，或直接 pg_query（会自动开会话）。',
            ].join('\n');
        }

        // 每个会话是独立 worker 进程：并行查状态，避免 N 个会话串行 N × RTT。
        const statuses = await Promise.all(handles.map(async (handle) => {
            if (handle.busy) return {} as PgSessionStatusLike;
            try {
                return await this.client.runExisting(
                    scope,
                    this.root,
                    handle.connectionId,
                    'status',
                    {},
                    { timeoutMs: 10_000 },
                ) as PgSessionStatusLike;
            } catch {
                // 状态查询失败时保留静态信息
                return {} as PgSessionStatusLike;
            }
        }));
        const now = Date.now();
        const rows: (string | number | null)[][] = [];
        for (let index = 0; index < handles.length; index += 1) {
            const handle = handles[index];
            const status = statuses[index];
            rows.push([
                handle.connectionId,
                handle.busy ? 'busy' : status.connected === false ? 'disconnected' : 'connected',
                status.backendPid ?? null,
                handle.pid ?? null,
                status.serverVersion ?? null,
                status.schema ?? null,
                status.queryCount ?? 0,
                status.errorCount ?? 0,
                formatDuration(now - (status.connectedAt ?? handle.startedAt ?? now)),
                formatDuration(now - handle.lastUsedAt),
            ]);
        }

        const idle = this.client.describeIdlePolicy(scope, this.root);
        const idleLabel = idle.idleTimeoutMs < 60_000
            ? `${Math.max(1, Math.round(idle.idleTimeoutMs / 1000))}s`
            : `${Math.round(idle.idleTimeoutMs / 60_000)}m`;
        return [
            `[pg_list_sessions] ${rows.length} 个会话 · 空闲回收 ${idleLabel}`,
            this.formatTable(
                ['connection', 'state', 'backend_pid', 'worker_pid', 'server', 'schema', 'queries', 'errors', 'uptime', 'idle'],
                rows,
            ),
        ].join('\n');
    }

    public async closeSession(params: Record<string, unknown>, context?: PgToolContext): Promise<string> {
        const scope = this.agentScope(context);
        if (params.all === true) {
            const closed = await this.client.closeSession(scope, this.root);
            return closed.length
                ? `[pg_close_session] 已关闭全部会话：${closed.join(', ')}`
                : '[pg_close_session] 当前没有会话。';
        }
        const connection = await this.resolveConnection(params.connection);
        const closed = await this.client.closeSession(scope, this.root, connection.id);
        return closed.length
            ? `[pg_close_session] 已关闭会话 ${connection.id}。`
            : `[pg_close_session] 会话 ${connection.id} 原本未打开。`;
    }

    public async query(params: Record<string, unknown>, context?: PgToolContext    ): Promise<string | (PgQueryResult & { connection: string })> {
        const scope = this.agentScope(context);
        const resultFormat = params.resultFormat ?? 'text';
        if (resultFormat !== 'text' && resultFormat !== 'json') {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'resultFormat 只支持 text 或 json。');
        }

        const sql = typeof params.sql === 'string' ? params.sql : '';
        if (!sql.trim()) {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'pg_query 需要 sql 参数。');
        }
        const connection = await this.resolveConnection(params.connection);
        const statementTimeoutMs = clampInt(
            params.timeoutMs,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
            connection.statementTimeoutMs ?? PG_LIMITS.statementTimeoutDefaultMs,
        );
        const maxRows = clampInt(
            params.maxRows,
            1,
            PG_LIMITS.queryRowsMax,
            connection.maxRows ?? PG_LIMITS.queryRowsDefault,
        );

        let result: PgQueryResult;
        try {
            result = await this.client.run(scope, this.root, connection, 'query', {
                sql,
                params: params.params,
                maxRows,
                timeoutMs: statementTimeoutMs,
            }, {
                signal: context?.abortSignal,
                timeoutMs: statementTimeoutMs + 15_000,
            }) as PgQueryResult;
        } catch (error) {
            throw this.enrichError(error, connection);
        }

        if (resultFormat === 'json') {
            return { ...result, connection: connection.id };
        }

        const header = `[pg_query] ${connection.id} · ${result.rowCount} 行`
            + `${result.truncated ? '（已达到 maxRows 上限，结果被截断）' : ''}`
            + ` · ${result.elapsedMs}ms · 只读事务`;
        let text = `${header}\n${this.formatTable(result.columns, result.rows)}`;

        if (result.truncated) {
            text += `\n提示：还有更多行未返回（maxRows=${maxRows}）；可提高 maxRows（≤${PG_LIMITS.queryRowsMax}）`
                + '或加 WHERE / LIMIT 缩小范围。';
        }
        if (result.cellsTruncated) {
            text += `\n提示：${result.cellsTruncated} 个超长单元格已截断，需要完整值请用 substring() 或缩小列范围。`;
        }
        if (!result.rowCount) {
            text += '\n提示：0 行通常是过滤条件过严、schema 不对或列值大小写不匹配；'
                + '可用 pg_inspect { action: "table" } 确认结构。';
        }
        return await this.finalize('pg_query', text, result, context);
    }

    public async exportCsv(params: Record<string, unknown>, context?: PgToolContext): Promise<Record<string, unknown>> {
        const scope = this.agentScope(context);
        const sql = typeof params.sql === 'string' ? params.sql : '';
        if (!sql.trim()) {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'pg_export_csv 需要 sql 参数。');
        }
        const connection = await this.resolveConnection(params.connection);
        const statementTimeoutMs = clampInt(
            params.timeoutMs,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
            connection.statementTimeoutMs ?? PG_LIMITS.statementTimeoutDefaultMs,
        );
        const exportTimeoutMs = clampInt(
            params.exportTimeoutMs,
            1_000,
            PG_LIMITS.exportTimeoutMaxMs,
            PG_LIMITS.exportTimeoutDefaultMs,
        );
        const batchSize = clampInt(
            params.batchSize,
            1,
            PG_LIMITS.exportBatchSizeMax,
            PG_LIMITS.exportBatchSizeDefault,
        );
        const maxRows = clampInt(params.maxRows, 1, PG_LIMITS.exportRowsMax, PG_LIMITS.exportRowsMax);
        const outputPath = await this.resolveCsvOutputPath(params.path, params.overwrite === true, scope);
        const exportId = randomUUID();

        try {
            const result = await this.client.run(scope, this.root, connection, 'exportCsv', {
                sql,
                params: params.params,
                outputPath,
                exportId,
                workspaceRoot: this.root,
                batchSize,
                maxRows,
                timeoutMs: statementTimeoutMs,
                delimiter: params.delimiter,
                includeHeader: params.includeHeader,
                bom: params.bom,
                nullValue: params.nullValue,
                quoteAll: params.quoteAll,
                lineEnding: params.lineEnding,
                overwrite: params.overwrite === true,
            }, {
                signal: context?.abortSignal,
                timeoutMs: exportTimeoutMs,
            }) as Record<string, unknown>;
            return {
                ...result,
                connection: connection.id,
                path: this.toWorkspaceRelative(outputPath),
            };
        } catch (error) {
            await fs.rm(`${outputPath}.tmp-${exportId}`, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
            throw this.enrichError(error, connection);
        }
    }

    public async inspect(params: Record<string, unknown>, context?: PgToolContext): Promise<string> {
        const scope = this.agentScope(context);

        const action = String(params.action ?? 'tables').trim().toLowerCase();
        const connection = await this.resolveConnection(params.connection);
        const statementTimeoutMs = clampInt(
            params.timeoutMs,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
            connection.statementTimeoutMs ?? PG_LIMITS.statementTimeoutDefaultMs,
        );

        let result: PgInspectResult | PgTableInspectResult;
        try {
            result = await this.client.run(scope, this.root, connection, 'inspect', {
                action,
                schema: params.schema,
                table: params.table,
                timeoutMs: statementTimeoutMs,
            }, {
                signal: context?.abortSignal,
                timeoutMs: statementTimeoutMs + 15_000,
            }) as PgInspectResult | PgTableInspectResult;
        } catch (error) {
            throw this.enrichError(error, connection);
        }

        if (result.action === 'table') {
            const lines = [
                `[pg_inspect] ${connection.id} · ${result.schema}.${result.table}`
                + `${result.comment ? ` · ${result.comment}` : ''} · ${result.elapsedMs}ms`,
            ];
            for (const section of result.sections) {
                lines.push('', `## ${section.title}`);
                lines.push(section.rows.length
                    ? this.formatTable(section.columns, section.rows)
                    : '(无)');
            }
            lines.push('', '提示：查询时用 schema.table 限定；列名区分大小写时用双引号包裹。');
return await this.finalize('pg_inspect', lines.join('\n'), result, context);
        }

        const lines = [
            `[pg_inspect] ${connection.id} · ${result.action} · ${result.rowCount} 行`
            + `${result.truncated ? `（已截断到 ${PG_LIMITS.inspectRowsMax} 行）` : ''}`
            + ` · ${result.elapsedMs}ms`,
            result.rows.length ? this.formatTable(result.columns, result.rows) : '(无)',
        ];
        if (result.truncated) {
            lines.push(`提示：结果超过 ${PG_LIMITS.inspectRowsMax} 行，请加 schema 过滤或缩小范围。`);
        }
        return await this.finalize('pg_inspect', lines.join('\n'), result, context);
    }

/**
     * 批量查看多个表的索引（面向 SQL 性能诊断）。
     *
     * 一次调用覆盖多表：列顺序、方法、唯一/主键/部分/表达式/是否有效、索引大小、idx_scan 使用统计，
     * 以及表级 seq_scan/idx_scan 对比与诊断结论。`resultFormat: "json"` 供 Workflow 直接消费。
     */
    public async indexes(
        params: Record<string, unknown>,
        context?: PgToolContext,
    ): Promise<string | (PgListIndexesResult & { connection: string })> {
        const scope = this.agentScope(context);
        const resultFormat = params.resultFormat ?? 'text';
        if (resultFormat !== 'text' && resultFormat !== 'json') {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'resultFormat 只支持 text 或 json。');
        }
        if (Array.isArray(params.tables) && params.tables.some((item) => typeof item !== 'string')) {
            throw new PgToolError(
                PG_ERROR_CODES.invalidRequest,
                'tables 必须是字符串数组（table / schema.table / 通配 order*）。',
            );
        }
        const connection = await this.resolveConnection(params.connection);
        const statementTimeoutMs = clampInt(
            params.timeoutMs,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
            connection.statementTimeoutMs ?? PG_LIMITS.statementTimeoutDefaultMs,
        );
        const maxTables = clampInt(params.maxTables, 1, PG_LIMITS.indexesTablesMax, PG_LIMITS.indexesTablesDefault);

        let result: PgListIndexesResult;
        try {
            result = await this.client.run(scope, this.root, connection, 'indexes', {
                schema: params.schema,
                tables: params.tables,
                includeStats: params.includeStats !== false,
                maxTables,
                timeoutMs: statementTimeoutMs,
            }, {
                signal: context?.abortSignal,
                timeoutMs: statementTimeoutMs + 15_000,
            }) as PgListIndexesResult;
        } catch (error) {
            throw this.enrichError(error, connection);
        }

        if (resultFormat === 'json') {
            return { ...result, connection: connection.id };
        }
        const text = this.renderIndexReport(connection.id, result);
        return await this.finalize('pg_list_indexes', text, result, context);
    }

    /** 把索引报表渲染成紧凑文本：每表一节，索引一行，诊断结论直接跟在表后。 */
    private renderIndexReport(connectionId: string, result: PgListIndexesResult): string {
        const statsLabel = result.includeStats
            ? (result.statsAvailable ? '统计可用' : '统计不可用')
            : '未取统计';
        const lines = [
            `[pg_list_indexes] ${connectionId} · ${result.schema} · ${result.tableCount} 表 / ${result.indexCount} 索引`
            + ` · ${statsLabel} · ${result.elapsedMs}ms`,
        ];
        if (!result.tables.length) {
            lines.push('(没有匹配的表)');
        }
        for (const table of result.tables) {
            const size = `est ${formatCount(table.estimatedRows)} 行`
                + ` · data ${formatBytesOrUnknown(table.tableBytes)} / idx ${formatBytesOrUnknown(table.indexesBytes)}`;
            const usage = table.stats
                ? ` · seq_scan ${formatCount(table.stats.seqScan)} / idx_scan ${formatCount(table.stats.idxScan)}`
                : '';
            lines.push('', `## ${table.schema}.${table.table}  ${table.kind} · ${size}${usage}`);

            if (!table.indexes.length) {
                lines.push('  (无索引)');
            } else {
                const rows = table.indexes.map((index) => [
                    index.name,
                    index.method,
                    indexColumnLabel(index),
                    formatBytesOrUnknown(index.sizeBytes),
                    index.scans === undefined ? '-' : formatCount(index.scans),
                    indexFlags(index),
                ]);
                lines.push(indent(
                    this.formatTable(['index', 'method', 'columns', 'size', 'scans', 'flags'], rows),
                    '  ',
                ));
            }
            for (const finding of table.findings) {
                lines.push(`  ${severityMark(finding.severity)} ${finding.message}`);
            }
        }
        if (result.hints.length) {
            lines.push('', ...result.hints.map((hint) => `提示：${hint}`));
        }
        return lines.join('\n');
    }

    // ─── 内部 ──────────────────────────────────────────────

    /** 配置在调用间可能被编辑：按 mtime/size 判断是否需要重新加载。 */
    private async currentConfig(): Promise<PgConfigDocument> {
        const root = this.root;
        const cacheKey = pgConfigCacheKey(root);
        const cached = pgConfigCache.get(cacheKey);
        if (cached) {
            const stat = await statConfigFile(cached.path);
            if (stat && stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
                // 还要挡住「更高优先级配置文件后来才出现」：只检查排在缓存路径之前的候选
                const candidates = resolvePgConfigCandidates(root, process.env);
                const cachedIndex = candidates.indexOf(cached.path);
                let shadowed = false;
                if (cachedIndex > 0) {
                    const higher = await Promise.all(candidates.slice(0, cachedIndex).map(statConfigFile));
                    shadowed = higher.some((item) => item !== undefined);
                }
                if (!shadowed) return cached.doc;
            }
            pgConfigCache.delete(cacheKey);
        }

        const doc = await loadPgConfig(root);
        const stat = await statConfigFile(doc.path);
        if (stat) {
            if (pgConfigCache.size >= PG_CONFIG_CACHE_LIMIT) {
                const oldest = pgConfigCache.keys().next().value;
                if (oldest !== undefined) pgConfigCache.delete(oldest);
            }
            pgConfigCache.set(cacheKey, { path: doc.path, mtimeMs: stat.mtimeMs, size: stat.size, doc });
        }
        return doc;
    }

    private async resolveConnection(reference: unknown): Promise<PgConnectionConfig> {
        const doc = await this.currentConfig();
        return findPgConnection(doc.connections, reference);
    }

    private connectTimeoutMs(connection: PgConnectionConfig): number {
        return Math.max(
            connection.connectTimeoutMs ?? PG_LIMITS.connectTimeoutDefaultMs,
            5_000,
        ) + 5_000;
    }

    private enrichError(error: unknown, connection: PgConnectionConfig): Error {
        const secret = connection.password;
        if (error instanceof PgToolError) {
            const hint = error.hint ?? (error.pgCode ? PG_ERROR_HINTS[error.pgCode] : undefined);
            return new PgToolError(
                error.code,
                redactSecrets(error.message, [secret]),
                {
                    detail: error.detail ? redactSecrets(error.detail, [secret]) : undefined,
                    hint,
                    pgCode: error.pgCode,
                },
            );
        }
        const message = error instanceof Error ? error.message : String(error);
        return new PgToolError(PG_ERROR_CODES.pgError, redactSecrets(message, [secret]));
    }

    private formatTable(columns: string[], rows: unknown[][]): string {
        if (!columns.length) return '(无列)';
        if (!rows.length) return '(0 行)';
        const columnCount = columns.length;
        let out = columns.join(' | ');
        for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
            const row = rows[rowIndex];
            let line = '';
            for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
                if (columnIndex > 0) line += ' | ';
                line += formatCell(row?.[columnIndex]);
            }
            out += `\n${line}`;
        }
        return out;
    }

    /** 超限结果落盘，返回预览 + 文件指针，保证不撑爆模型上下文。 */
    private async finalize(toolName: string, text: string, payload: unknown, context?: PgToolContext): Promise<string> {
        const byteLength = Buffer.byteLength(text, 'utf8');
        if (byteLength <= DEFAULT_MAX_BYTES) return text;
        const dir = path.join(this.agentScope(context).sessionDir, EXPORT_DIR);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filePath = path.join(dir, `${toolName}-${stamp}.json`);
        const preview = text.slice(0, 6_000);
        try {
            await fs.mkdir(dir, { recursive: true });
            await fs.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
        } catch (error) {
            // 磁盘满/无权限时不能把「超限结果」变成工具调用失败：退化为截断预览，查询结果至少可用。
            console.warn(`[Pg] 结果落盘失败：${(error as Error).message}`);
            return [
                preview,
                '',
                `…（结果共 ${formatBytes(byteLength)}，超出上下文预算且落盘失败，已截断）`,
                '提示：用 pg_query 加 WHERE/LIMIT 缩小结果后重试。',
            ].join('\n');
        }
        return [
            preview,
            '',
            `…（结果共 ${formatBytes(byteLength)}，超出上下文预算）`,
            `完整结果已写入：${this.toWorkspaceRelative(filePath)}`,
            '提示：用 pg_query 加 WHERE/LIMIT 精确取数，或配合 read_file 分段查看该 JSON。',
        ].join('\n');
    }

    private async resolveCsvOutputPath(reference: unknown, overwrite: boolean, scope: PgAgentSessionScope): Promise<string> {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const requested = typeof reference === 'string' && reference.trim() ? reference.trim() : '';
        let outputPath: string;
        let allowedRoot = this.root;
        try {
            if (requested) {
                outputPath = PathUtils.resolveWritePath(requested, this.root);
            } else {
                allowedRoot = scope.sessionDir;
                outputPath = path.join(scope.sessionDir, 'exports', `pg-export-${stamp}-${randomUUID().slice(0, 8)}.csv`);
            }
        } catch (error) {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, (error as Error).message);
        }
        if (path.extname(outputPath).toLowerCase() !== '.csv') {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'pg_export_csv 的 path 必须以 .csv 结尾。');
        }
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        const [realRoot, realParent] = await Promise.all([
            fs.realpath(allowedRoot),
            fs.realpath(path.dirname(outputPath)),
        ]);
        const relativeParent = path.relative(realRoot, realParent);
        if (relativeParent === '..' || relativeParent.startsWith(`..${path.sep}`) || path.isAbsolute(relativeParent)) {
            throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'CSV 输出目录不能通过符号链接跳出工作区。');
        }
        try {
            const stat = await fs.lstat(outputPath);
            if (stat.isDirectory()) {
                throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'CSV 输出路径不能是目录。');
            }
            if (!overwrite) {
                throw new PgToolError(PG_ERROR_CODES.invalidRequest, '目标 CSV 已存在；如需覆盖请显式设置 overwrite=true。');
            }
        } catch (error) {
            if (error instanceof PgToolError) throw error;
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        return outputPath;
    }

    private toWorkspaceRelative(filePath: string): string {
        const relative = PathUtils.getRelativePath(filePath, this.root);
        return relative.startsWith('..') ? filePath : relative;
    }
}

function formatCell(value: unknown): string {
    if (value === null || value === undefined) return 'NULL';
    let text = typeof value === 'string' ? value : String(value);
    if (typeof value === 'object') {
        try {
            text = JSON.stringify(value);
        } catch {
            text = String(value);
        }
    }
    if (text.indexOf('\n') !== -1 || text.indexOf('\r') !== -1) {
        text = text.replace(/\r?\n/g, '⏎');
    }
    if (text.length > PG_LIMITS.cellChars) {
        return `${text.slice(0, PG_LIMITS.cellChars)}…`;
    }
    return text;
}

function formatDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return '?';
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    return `${Math.round(minutes / 60)}h`;
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function formatBytesOrUnknown(bytes: number | null | undefined): string {
    return bytes === null || bytes === undefined ? '?' : formatBytes(bytes);
}

function formatCount(value: number | null | undefined): string {
    return value === null || value === undefined ? '?' : value.toLocaleString('en-US');
}

/** 索引列顺序标签：PK/UQ 前缀 + 键列 + INCLUDE 列。 */
function indexColumnLabel(index: PgIndexReportIndex): string {
    const prefix = index.primary ? 'PK ' : index.unique ? 'UQ ' : '';
    const keys = index.keyColumns.length ? index.keyColumns.join(', ') : '(表达式)';
    const include = index.includeColumns.length
        ? ` INCLUDE (${index.includeColumns.join(', ')})`
        : '';
    return `${prefix}(${keys})${include}`;
}

function indexFlags(index: PgIndexReportIndex): string {
    const flags: string[] = [];
    if (!index.valid) flags.push('invalid');
    if (index.partial) flags.push('partial');
    if (index.expression) flags.push('expression');
    if (index.scans === 0 && !index.primary && !index.unique) flags.push('unused');
    return flags.join(', ');
}

function severityMark(severity: PgIndexFinding['severity']): string {
    if (severity === 'critical') return '⛔';
    return severity === 'warn' ? '⚠' : '·';
}

function indent(text: string, prefix: string): string {
    return text.split('\n').map((line) => `${prefix}${line}`).join('\n');
}
