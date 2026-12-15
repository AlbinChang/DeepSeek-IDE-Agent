/**
 * DuckDB Worker 核心：所有数据库读写都发生在这里（独立子进程内）。
 *
 * 设计要点：
 * - 模型永远拿不到数据库连接，只能通过 kg_* 工具 → IPC → 本类。
 * - schema 固定（kg_nodes / kg_edges / kg_metrics / kg_meta），读写都走参数化 SQL。
 * - 面向百万级图：批量 upsert 用一条 JSON→json_each 语句，遍历用递归 CTE，
 *   分析算法用迭代式聚合（PageRank / 标签传播），全部在 DuckDB 内完成。
 */
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import {
    DUCKDB_ERROR_CODES,
    DuckDbToolError,
} from './duckdbProtocol.js';
import {
    KG_LIMITS,
    assertReadOnlySql,
    assertSafeIdentifier,
    clampInt,
    jsonListParam,
    normalizeStringArray,
} from './sqlGuard.js';
import {
    assertAttrKey,
    assertAttrScope,
    assertAttrType,
    buildAttrPredicateSql,
    normalizePredicates,
    normalizePropKeys,
    type AttrPredicate,
    type AttrScope,
    type AttrType,
    type SqlParam,
} from './attributePredicates.js';
import {
    assertVocabKind,
    assertVocabName,
    buildEffectivePropertyRules,
    buildTypeClosure,
    normalizeTypeList,
    type EffectivePropertyRule,
    type VocabDefinition,
    type VocabKind,
} from './semanticVocabulary.js';
import { OntologyCompiler } from '../ontology/OntologyCompiler.js';
import {
    OntologyReasoner,
    OntologyReasonerError,
    type OntologyReasonerStats,
} from './OntologyReasoner.js';

export const KG_SCHEMA_VERSION = '4';
const ONTOLOGY_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;

const NODE_PROPS_DDL = `CREATE TABLE IF NOT EXISTS kg_node_props (
        node_id VARCHAR NOT NULL,
        key VARCHAR NOT NULL,
        val_text VARCHAR,
        val_num DOUBLE,
        PRIMARY KEY (node_id, key)
    )`;
const EDGE_PROPS_DDL = `CREATE TABLE IF NOT EXISTS kg_edge_props (
        src VARCHAR NOT NULL,
        dst VARCHAR NOT NULL,
        type VARCHAR NOT NULL,
        key VARCHAR NOT NULL,
        val_text VARCHAR,
        val_num DOUBLE,
        PRIMARY KEY (src, dst, type, key)
    )`;
const IDENTITY_DDL = `CREATE TABLE IF NOT EXISTS kg_identity (
        key_hash VARCHAR PRIMARY KEY,
        node_id VARCHAR NOT NULL,
        keys_json VARCHAR,
        updated_at TIMESTAMP NOT NULL DEFAULT now()
    )`;

const SCHEMA_DDL = [
    `CREATE TABLE IF NOT EXISTS kg_meta (
        key VARCHAR PRIMARY KEY,
        value VARCHAR
    )`,
    `CREATE TABLE IF NOT EXISTS kg_nodes (
        id VARCHAR PRIMARY KEY,
        type VARCHAR NOT NULL,
        name VARCHAR,
        props JSON,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS kg_edges (
        src VARCHAR NOT NULL,
        dst VARCHAR NOT NULL,
        type VARCHAR NOT NULL,
        weight DOUBLE NOT NULL DEFAULT 1.0,
        props JSON,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now(),
        PRIMARY KEY (src, dst, type)
    )`,
    `CREATE TABLE IF NOT EXISTS kg_metrics (
        node_id VARCHAR NOT NULL,
        metric VARCHAR NOT NULL,
        value DOUBLE,
        label VARCHAR,
        updated_at TIMESTAMP NOT NULL DEFAULT now(),
        PRIMARY KEY (metric, node_id)
    )`,
    `CREATE TABLE IF NOT EXISTS kg_attr_defs (
        scope VARCHAR NOT NULL,
        key VARCHAR NOT NULL,
        value_type VARCHAR NOT NULL,
        description VARCHAR,
        required BOOLEAN NOT NULL DEFAULT false,
        indexed BOOLEAN NOT NULL DEFAULT false,
        enum_values JSON,
        domain JSON,
        unique_value BOOLEAN NOT NULL DEFAULT false,
        identity BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now(),
        PRIMARY KEY (scope, key)
    )`,
    `CREATE TABLE IF NOT EXISTS kg_vocab_defs (
        kind VARCHAR NOT NULL,
        name VARCHAR NOT NULL,
        parent VARCHAR,
        domain_types JSON,
        range_types JSON,
        is_symmetric BOOLEAN NOT NULL DEFAULT false,
        is_transitive BOOLEAN NOT NULL DEFAULT false,
        description VARCHAR,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now(),
        PRIMARY KEY (kind, name)
    )`,
    `CREATE TABLE IF NOT EXISTS kg_identity (
        key_hash VARCHAR PRIMARY KEY,
        node_id VARCHAR NOT NULL,
        keys_json VARCHAR,
        updated_at TIMESTAMP NOT NULL DEFAULT now()
    )`,
    NODE_PROPS_DDL,
    EDGE_PROPS_DDL,
    `CREATE TABLE IF NOT EXISTS kg_ontology_models (
        model_id VARCHAR PRIMARY KEY,
        source_json JSON NOT NULL,
        content_hash VARCHAR NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS kg_ontology_builds (
        build_id VARCHAR PRIMARY KEY,
        model_id VARCHAR NOT NULL,
        ontology_hash VARCHAR NOT NULL,
        compiled_json JSON NOT NULL,
        diagnostics_json JSON NOT NULL,
        graph_revision BIGINT NOT NULL,
        status VARCHAR NOT NULL,
        stats_json JSON,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS kg_reason_types (
        build_id VARCHAR NOT NULL,
        node_id VARCHAR NOT NULL,
        type VARCHAR NOT NULL,
        is_inferred BOOLEAN NOT NULL,
        rule_id VARCHAR,
        PRIMARY KEY (build_id, node_id, type)
    )`,
    `CREATE TABLE IF NOT EXISTS kg_reason_triples (
        build_id VARCHAR NOT NULL,
        src VARCHAR NOT NULL,
        dst VARCHAR NOT NULL,
        type VARCHAR NOT NULL,
        is_inferred BOOLEAN NOT NULL,
        rule_id VARCHAR,
        PRIMARY KEY (build_id, src, dst, type)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_kg_edges_src ON kg_edges(src)',
    'CREATE INDEX IF NOT EXISTS idx_kg_edges_dst ON kg_edges(dst)',
    'CREATE INDEX IF NOT EXISTS idx_kg_edges_type ON kg_edges(type)',
    'CREATE INDEX IF NOT EXISTS idx_kg_nodes_type ON kg_nodes(type)',
    'CREATE INDEX IF NOT EXISTS idx_kg_metrics_metric ON kg_metrics(metric)',
    'CREATE INDEX IF NOT EXISTS idx_kg_node_props_text ON kg_node_props(key, val_text)',
    'CREATE INDEX IF NOT EXISTS idx_kg_node_props_num ON kg_node_props(key, val_num)',
    'CREATE INDEX IF NOT EXISTS idx_kg_edge_props_text ON kg_edge_props(key, val_text)',
    'CREATE INDEX IF NOT EXISTS idx_kg_edge_props_num ON kg_edge_props(key, val_num)',
    'CREATE INDEX IF NOT EXISTS idx_kg_identity_node ON kg_identity(node_id)',
    'CREATE INDEX IF NOT EXISTS idx_kg_vocab_parent ON kg_vocab_defs(kind, parent)',
    'CREATE INDEX IF NOT EXISTS idx_kg_ontology_builds_model ON kg_ontology_builds(model_id)',
    'CREATE INDEX IF NOT EXISTS idx_kg_reason_types_node ON kg_reason_types(build_id, node_id)',
    'CREATE INDEX IF NOT EXISTS idx_kg_reason_types_type ON kg_reason_types(build_id, type)',
    'CREATE INDEX IF NOT EXISTS idx_kg_reason_triples_src ON kg_reason_triples(build_id, src)',
    'CREATE INDEX IF NOT EXISTS idx_kg_reason_triples_dst ON kg_reason_triples(build_id, dst)',
    'CREATE INDEX IF NOT EXISTS idx_kg_reason_triples_type ON kg_reason_triples(build_id, type)',
];

/** v2 → v3：属性规范扩展语义唯一性字段（幂等）。 */
const SCHEMA_MIGRATIONS = [
    'ALTER TABLE kg_attr_defs ADD COLUMN IF NOT EXISTS domain JSON',
    'ALTER TABLE kg_attr_defs ADD COLUMN IF NOT EXISTS unique_value BOOLEAN DEFAULT false',
    'ALTER TABLE kg_attr_defs ADD COLUMN IF NOT EXISTS identity BOOLEAN DEFAULT false',
];

const NODE_UPSERT_SQL = `
    INSERT INTO kg_nodes (id, type, name, props)
    SELECT
        json_extract_string(j.value, '$.id'),
        json_extract_string(j.value, '$.type'),
        COALESCE(json_extract_string(j.value, '$.name'), ''),
        CAST(json_extract_string(j.value, '$.props') AS JSON)
    FROM json_each(?::JSON) AS j
    ON CONFLICT (id) DO UPDATE SET
        type = excluded.type,
        name = excluded.name,
        props = COALESCE(excluded.props, kg_nodes.props),
        updated_at = now()
`;

const EDGE_UPSERT_SQL = `
    INSERT INTO kg_edges (src, dst, type, weight, props)
    SELECT
        json_extract_string(j.value, '$.src'),
        json_extract_string(j.value, '$.dst'),
        json_extract_string(j.value, '$.type'),
        COALESCE(CAST(json_extract_string(j.value, '$.weight') AS DOUBLE), 1.0),
        CAST(json_extract_string(j.value, '$.props') AS JSON)
    FROM json_each(?::JSON) AS j
    ON CONFLICT (src, dst, type) DO UPDATE SET
        weight = excluded.weight,
        props = COALESCE(excluded.props, kg_edges.props),
        updated_at = now()
`;

const ID_LIST_PREDICATE = `IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`;

export interface DuckDbOpenOptions {
    dbPath: string;
    workspaceRoot: string;
    agentSessionDir?: string;
    tempDir: string;
    memoryLimitMb?: number;
    threads?: number;
}

export interface DuckDbQueryResult {
    columns: string[];
    rows: Record<string, unknown>[];
    rowCount: number;
    truncated: boolean;
    elapsedMs: number;
}

interface CachedGraph {
    ids: string[];
    idToIndex: Map<string, number>;
    typeCode: Map<string, number>;
    typeNames: string[];
    outStart: Int32Array;
    outTarget: Int32Array;
    outType: Int32Array;
    inStart: Int32Array;
    inTarget: Int32Array;
    inType: Int32Array;
    undirStart: Int32Array;
    undirTarget: Int32Array;
    edgeCount: number;
    hasOrphanEdges: boolean;
}

export interface DuckDbTraverseResult {
    startIds: string[];
    depth: number;
    direction: 'out' | 'in' | 'both';
    nodes: Record<string, unknown>[];
    edges: Record<string, unknown>[];
    totalNodes: number;
    walkNodes: number;
    totalEdges: number;
    truncated: boolean;
    elapsedMs: number;
}

export interface AttributeDefinition {
    scope: AttrScope;
    key: string;
    value_type: AttrType;
    description?: string | null;
    required?: boolean;
    indexed?: boolean;
    enum_values?: string[] | null;
    /** RDFS domain：只允许这些实体类型携带该属性。 */
    domain?: string[] | null;
    /** owl:InverseFunctionalProperty：同一值只能属于一个实体。 */
    unique_value?: boolean;
    /** 组成节点自然键（实体同一性判定）。 */
    identity?: boolean;
}

export interface SemanticDiagnostic {
    code: string;
    severity: 'error' | 'warning' | 'info';
    count: number;
    message: string;
    hint?: string;
    sample?: Record<string, unknown>[];
}

/** 一次写入最多展示多少条校验违规，超出只给数量。 */
const UPSERT_VIOLATION_LIMIT = 20;

/**
 * 把写入前校验的违规合并成一条错误。
 *
 * 逐条抛错会让模型「改一条 → 重试 → 撞下一条」：实测 3 个节点 4 个属性域违规
 * 被拆成 4 次 kg_upsert 往返（每次 ~15s）。这里一次给全，模型可以一轮改完。
 */
function formatUpsertViolations(violations: string[]): string {
    const shown = violations.slice(0, UPSERT_VIOLATION_LIMIT);
    const rest = violations.length - shown.length;
    const lines = [
        `写入前校验未通过（${violations.length} 项，本次未写入任何数据）：`,
        ...shown.map((item) => `- ${item}`),
    ];
    if (rest > 0) lines.push(`- …另有 ${rest} 项同类问题未列出`);
    lines.push(violations.some((item) => item.includes('strictProps=true'))
        ? '修复后重试。'
        : '修复后重试；批量写入可传 strictProps:true，让未声明属性在写入前直接报错。');
    return lines.join('\n');
}

export class DuckDbWorkerCore {
    private instance?: DuckDBInstance;
    private connection?: DuckDBConnection;
    private openOptions?: DuckDbOpenOptions;
    private openedAt = 0;
    private activeReasonAbort?: AbortController;
    private graphCache: CachedGraph | null = null;
    private graphCacheOversized = false;
    private attrDefsCache: AttributeDefinition[] | null = null;
    private vocabDefsCache: VocabDefinition[] | null = null;
    private semanticRulesCache: {
        vocab: VocabDefinition[];
        classes: ReturnType<typeof buildTypeClosure>;
        properties: ReturnType<typeof buildTypeClosure>;
        rules: Map<string, EffectivePropertyRule>;
        attrDefs: AttributeDefinition[];
    } | null = null;
    private validationChecksCache: { checks: Record<string, unknown>[]; issues: string[]; ok: boolean } | null = null;
    private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

    constructor(options: { log?: (level: 'info' | 'warn' | 'error', message: string) => void } = {}) {
        this.log = options.log || (() => undefined);
    }

    public get isOpen(): boolean {
        return Boolean(this.connection);
    }

    public get dbPath(): string | undefined {
        return this.openOptions?.dbPath;
    }

    /** 由 Worker 主循环在超时/取消时调用。 */
    public interrupt(): void {
        this.activeReasonAbort?.abort();
        try {
            this.connection?.interrupt();
        } catch (error) {
            this.log('warn', `interrupt failed: ${(error as Error).message}`);
        }
    }

    public async open(options: DuckDbOpenOptions): Promise<Record<string, unknown>> {
        const dbPath = this.assertDbPath(options.dbPath, options.workspaceRoot, options.agentSessionDir);
        const tempDir = path.resolve(options.tempDir);
        await fs.mkdir(path.dirname(dbPath), { recursive: true });
        await fs.mkdir(tempDir, { recursive: true });

        if (this.connection && this.openOptions?.dbPath === dbPath) {
            return await this.stats();
        }
        await this.close();

        const memoryLimitMb = clampInt(options.memoryLimitMb, 128, 65536, 2048);
        const threads = clampInt(options.threads, 1, 64, 4);
        this.instance = await DuckDBInstance.create(dbPath, {
            memory_limit: `${memoryLimitMb}MB`,
            threads: String(threads),
            temp_directory: tempDir,
            preserve_insertion_order: 'false',
        });
        this.connection = await this.instance.connect();
        // 进度条属于 session setting，不是 create config option。
        await this.connection.run('SET enable_progress_bar = false');
        await this.connection.run('SET enable_progress_bar_print = false');
        this.openOptions = { ...options, dbPath, tempDir };
        this.openedAt = Date.now();

        await this.bootstrapSchema();
        this.log('info', `opened ${dbPath} (memory=${memoryLimitMb}MB, threads=${threads})`);
        return await this.stats();
    }

    public async close(): Promise<void> {
        this.invalidateGraphCache();
        try {
            this.connection?.closeSync();
        } catch {
            // ignore
        }
        try {
            this.instance?.closeSync();
        } catch {
            // ignore
        }
        this.connection = undefined;
        this.instance = undefined;
        this.openOptions = undefined;
        this.invalidateGraphCache();
        this.invalidateMetadataCaches();
    }

    public async handle(op: string, payload: Record<string, unknown> = {}): Promise<unknown> {
        switch (op) {
            case 'ping': return { pong: true, pid: process.pid, opened: this.isOpen };
            case 'open': return await this.open(payload as unknown as DuckDbOpenOptions);
            case 'stats': return await this.stats();
            case 'schema': return await this.schema();
            case 'query': return await this.query(payload);
            case 'export': return await this.exportData(payload);
            case 'upsert': return await this.upsert(payload);
            case 'delete': return await this.deleteData(payload);
            case 'traverse': return await this.traverse(payload);
            case 'path': return await this.findPaths(payload);
            case 'analyze': return await this.analyze(payload);
            case 'import': return await this.importData(payload);
            case 'find': return await this.findItems(payload);
            case 'attr_define': return await this.defineAttribute(payload);
            case 'attr_list': return await this.listAttributes(payload);
            case 'attr_delete': return await this.deleteAttribute(payload);
            case 'attr_reindex': return await this.rebuildAttributeIndexes();
            case 'vocab_define': return await this.defineVocab(payload);
            case 'vocab_list': return await this.listVocab(payload);
            case 'vocab_delete': return await this.deleteVocab(payload);
            case 'lint': return await this.lint(payload);
            case 'merge': return await this.mergeEntities(payload);
            case 'validate': return await this.validate();
            case 'checkpoint': return await this.checkpoint();
            case 'model': return await this.model(payload);
            case 'compile': return await this.compile(payload);
            case 'reason': return await this.reason(payload);
            default:
                throw new DuckDbToolError(
                    DUCKDB_ERROR_CODES.invalidRequest,
                    `未知的 DuckDB 操作：${op}`,
                );
        }
    }

    // ─── 生命周期与元信息 ──────────────────────────────────

    private assertDbPath(dbPath: string, workspaceRoot: string, agentSessionDir?: string): string {
        const abs = path.resolve(String(dbPath || ''));
        const root = path.resolve(String(workspaceRoot || ''));
        const sessionDir = agentSessionDir ? path.resolve(agentSessionDir) : '';
        const top = path.dirname(abs);
        const inside = abs === root || abs.startsWith(`${root}${path.sep}`);
        const insideSession = Boolean(sessionDir) && (abs === sessionDir || abs.startsWith(`${sessionDir}${path.sep}`));
        if (!inside && !insideSession) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.pathRejected,
                '数据库文件必须位于当前工作区或当前 Agent sessionDir 内。',
            );
        }
        if (path.basename(top) !== '.duckdb') {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.pathRejected,
                '数据库文件必须放在 .duckdb 目录下。',
            );
        }
        if (!/\.duckdb$/i.test(abs)) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.pathRejected,
                '数据库文件扩展名必须是 .duckdb。',
            );
        }
        return abs;
    }

    private requireConnection(): DuckDBConnection {
        if (!this.connection) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.notOpen, 'DuckDB 尚未打开。');
        }
        return this.connection;
    }

    private async bootstrapSchema(): Promise<void> {
        const con = this.requireConnection();
        await con.run('BEGIN TRANSACTION');
        try {
            for (const ddl of SCHEMA_DDL) {
                await con.run(ddl);
            }
            for (const ddl of SCHEMA_MIGRATIONS) {
                await con.run(ddl);
            }
            const previousVersion = await this.scalar(
                `SELECT value FROM kg_meta WHERE key = 'schema_version'`,
            );
            if (previousVersion && String(previousVersion) !== KG_SCHEMA_VERSION) {
                // v1 的 upsert 会把 props 二次编码成 JSON 字符串，v2 起统一为对象。
                await con.run(
                    `UPDATE kg_nodes SET props = CAST(json_extract_string(props, '$') AS JSON)
                     WHERE props IS NOT NULL AND json_type(props) = 'VARCHAR'`,
                );
                await con.run(
                    `UPDATE kg_edges SET props = CAST(json_extract_string(props, '$') AS JSON)
                     WHERE props IS NOT NULL AND json_type(props) = 'VARCHAR'`,
                );
                this.log('info', `migrated props encoding from schema v${previousVersion} to v${KG_SCHEMA_VERSION}`);
            }            await con.run(
                `INSERT INTO kg_meta (key, value) VALUES ('schema_version', ?)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
                [KG_SCHEMA_VERSION],
            );
            await con.run(
                `INSERT INTO kg_meta (key, value) VALUES ('created_at', ?)
                 ON CONFLICT (key) DO NOTHING`,
                [new Date().toISOString()],
            );
            await con.run(
                `INSERT INTO kg_meta (key, value) VALUES ('graph_revision', '0')
                 ON CONFLICT (key) DO NOTHING`,
            );
            await con.run('COMMIT');
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }

    public async stats(): Promise<Record<string, unknown>> {
        this.requireConnection();
        const rows = await this.rows(
            `SELECT (SELECT count(*)::BIGINT FROM kg_nodes) AS nodes,
                    (SELECT count(*)::BIGINT FROM kg_edges) AS edges,
                    (SELECT count(*)::BIGINT FROM kg_metrics) AS metrics,
                    (SELECT count(*)::BIGINT FROM kg_attr_defs) AS attr_defs,
                    (SELECT count(*)::BIGINT FROM kg_attr_defs WHERE indexed) AS indexed_attrs,
                    current_setting('memory_limit') AS memory_limit,
                    current_setting('threads') AS threads,
                    current_setting('temp_directory') AS temp_directory,
                    version() AS duckdb_version,
                    COALESCE((SELECT value FROM kg_meta WHERE key = 'graph_revision'), '0') AS graph_revision`,
        );
        const row = rows[0] ?? {};
        const revision = Number(row.graph_revision ?? '0');
        if (!Number.isSafeInteger(revision) || revision < 0) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.duckdbError, 'kg_meta.graph_revision 非法。');
        }
        const dbPath = this.openOptions?.dbPath || '';
        const [fileBytes, walBytes] = await Promise.all([
            this.fileSize(dbPath),
            this.fileSize(`${dbPath}.wal`),
        ]);
        return {
            duckdbVersion: String(row.duckdb_version ?? 'unknown'),
            dbPath,
            dbBytes: fileBytes,
            walBytes,
            schemaVersion: KG_SCHEMA_VERSION,
            graphRevision: revision,
            nodes: row.nodes ?? '0',
            edges: row.edges ?? '0',
            metrics: row.metrics ?? '0',
            attrDefs: row.attr_defs ?? '0',
            indexedAttrs: row.indexed_attrs ?? '0',
            memoryLimit: row.memory_limit ?? null,
            threads: row.threads ?? null,
            tempDirectory: row.temp_directory ?? null,
            uptimeMs: this.openedAt ? Date.now() - this.openedAt : 0,
            pid: process.pid,
        };
    }

    public async schema(): Promise<Record<string, unknown>> {
        const tableNames = [
            'kg_nodes', 'kg_edges', 'kg_metrics', 'kg_attr_defs', 'kg_node_props', 'kg_edge_props',
            'kg_ontology_models', 'kg_ontology_builds', 'kg_reason_types', 'kg_reason_triples',
        ];
        const tables: Record<string, Record<string, unknown>[]> = {};
        for (const table of tableNames) tables[table] = await this.rows(`DESCRIBE ${table}`);
        const indexes = await this.rows(
            `SELECT index_name, table_name, is_unique, expressions
             FROM duckdb_indexes()
             WHERE table_name IN (${tableNames.map((name) => `'${name}'`).join(',')})
             ORDER BY table_name, index_name`,
        );
        return {
            schemaVersion: KG_SCHEMA_VERSION,
            graphRevision: await this.graphRevision(),
            tables,
            indexes,
            ddl: SCHEMA_DDL,
        };
    }

    public async checkpoint(): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const started = Date.now();
        await con.run('CHECKPOINT');
        const dbPath = this.openOptions?.dbPath || '';
        return {
            elapsedMs: Date.now() - started,
            dbBytes: await this.fileSize(dbPath),
            walBytes: await this.fileSize(`${dbPath}.wal`),
        };
    }

    public async validate(): Promise<Record<string, unknown>> {
        const started = Date.now();
        if (this.validationChecksCache) {
            return {
                ok: this.validationChecksCache.ok,
                issues: [...this.validationChecksCache.issues],
                checks: this.validationChecksCache.checks.map((item) => ({ ...item })),
                stats: await this.stats(),
                elapsedMs: Date.now() - started,
            };
        }
        const defs = await this.loadAttrDefs();
        const indexCounts = new Map<string, number>();
        for (const row of await this.rows(
            `SELECT 'node' AS scope, key, count(*)::BIGINT AS c FROM kg_node_props GROUP BY key
             UNION ALL
             SELECT 'edge', key, count(*)::BIGINT AS c FROM kg_edge_props GROUP BY key`,
        )) {
            indexCounts.set(`${(row as any).scope}:${(row as any).key}`, Number((row as any).c) || 0);
        }
        const withAlias = (expr: string, alias: string): string => expr.replace(/\bprops\b/g, `${alias}.props`);
        type PendingCheck = { alias: string; check: string; hint: string };
        type DefPlan = {
            def: AttributeDefinition;
            scope: AttrScope;
            pending: PendingCheck[];
            indexAlias?: string;
        };
        const plans: DefPlan[] = [];
        const scopeSelects: Record<AttrScope, string[]> = { node: [], edge: [] };
        const scopeParams: Record<AttrScope, SqlParam[]> = { node: [], edge: [] };
        const aliasPrefix = (index: number) => `d${index}`;
        for (let index = 0; index < defs.length; index++) {
            const def = defs[index];
            const scope = def.scope;
            const alias = scope === 'node' ? 'n' : 'e';
            const prefix = aliasPrefix(index);
            const path = `'$."${def.key}"'`;
            const presence = `json_extract_string(${alias}.props, ${path})`;
            const plan: DefPlan = { def, scope, pending: [] };
            const addPending = (field: string, check: string, hint: string, sql: string, params: SqlParam[] = []) => {
                const fieldAlias = `${prefix}_${field}`;
                scopeSelects[scope].push(`${sql} AS ${fieldAlias}`);
                scopeParams[scope].push(...params);
                plan.pending.push({ alias: fieldAlias, check, hint });
            };
            const label = `${scope}_attr_${def.key}`;
            if (def.required) {
                addPending(
                    'required',
                    `${label}_required_missing`,
                    `必填属性 ${def.key}（${def.value_type}）缺失`,
                    `count(CASE WHEN ${presence} IS NULL THEN 1 END)::BIGINT`,
                );
            }
            if (def.value_type === 'number') {
                addPending(
                    'type_invalid',
                    `${label}_type_invalid`,
                    'number 类型属性无法转换为数字',
                    `count(CASE WHEN ${presence} IS NOT NULL AND TRY_CAST(${presence} AS DOUBLE) IS NULL THEN 1 END)::BIGINT`,
                );
            } else if (def.value_type === 'boolean') {
                addPending(
                    'type_invalid',
                    `${label}_type_invalid`,
                    'boolean 类型属性不是 true/false',
                    `count(CASE WHEN ${presence} IS NOT NULL AND lower(${presence}) NOT IN ('true', 'false') THEN 1 END)::BIGINT`,
                );
            } else if (def.value_type === 'date') {
                addPending(
                    'type_invalid',
                    `${label}_type_invalid`,
                    'date 类型属性不是可解析的 ISO 时间',
                    `count(CASE WHEN ${presence} IS NOT NULL AND TRY_CAST(${presence} AS TIMESTAMP) IS NULL THEN 1 END)::BIGINT`,
                );
            }
            if (def.enum_values?.length) {
                addPending(
                    'enum_invalid',
                    `${label}_enum_invalid`,
                    `属性值不在枚举范围内：${def.enum_values.join(', ')}`,
                    `count(CASE WHEN ${presence} IS NOT NULL AND ${presence} NOT IN (
                        SELECT json_extract_string(value, '$') FROM json_each(?::JSON)
                    ) THEN 1 END)::BIGINT`,
                    [JSON.stringify(def.enum_values)],
                );
            }
            if (def.indexed) {
                const expressions = this.attrIndexExpressions(def);
                const presentExpr = withAlias(expressions.present, alias);
                const fieldAlias = `${prefix}_index_present`;
                scopeSelects[scope].push(`count(CASE WHEN ${presentExpr} THEN 1 END)::BIGINT AS ${fieldAlias}`);
                plan.indexAlias = fieldAlias;
            }
            plans.push(plan);
        }

        const nodeSelects = [
            `count(CASE WHEN n.id IS NULL OR n.id = '' OR n.type IS NULL OR n.type = '' THEN 1 END)::BIGINT AS invalid_nodes`,
            `count(CASE WHEN a.id IS NULL THEN 1 END)::BIGINT AS isolated_nodes`,
            ...scopeSelects.node,
            `list_distinct(flatten(list(json_keys(COALESCE(n.props, CAST('{}' AS JSON)))))) AS undeclared_keys`,
        ];
        const nodeRow = ((await this.rows(
            `WITH active AS (SELECT src AS id FROM kg_edges UNION SELECT dst FROM kg_edges)
             SELECT ${nodeSelects.join(', ')}
             FROM kg_nodes n LEFT JOIN active a ON a.id = n.id`,
            scopeParams.node,
        ))[0] ?? {}) as Record<string, any>;

        const edgeSelects = [
            `count(CASE WHEN s.id IS NULL THEN 1 END)::BIGINT AS orphan_src`,
            `count(CASE WHEN d.id IS NULL THEN 1 END)::BIGINT AS orphan_dst`,
            `count(CASE WHEN e.src IS NULL OR e.src = '' OR e.dst IS NULL OR e.dst = ''
                              OR e.type IS NULL OR e.type = '' THEN 1 END)::BIGINT AS invalid_edges`,
            `count(CASE WHEN e.src = e.dst THEN 1 END)::BIGINT AS self_loops`,
            ...scopeSelects.edge,
            `list_distinct(flatten(list(json_keys(COALESCE(e.props, CAST('{}' AS JSON)))))) AS undeclared_keys`,
        ];
        const edgeRow = ((await this.rows(
            `SELECT ${edgeSelects.join(', ')}
             FROM kg_edges e
             LEFT JOIN kg_nodes s ON s.id = e.src
             LEFT JOIN kg_nodes d ON d.id = e.dst`,
            scopeParams.edge,
        ))[0] ?? {}) as Record<string, any>;

        const results: Record<string, unknown>[] = [
            { check: 'orphan_edges_src', value: Number(edgeRow.orphan_src ?? 0), hint: '边的 src 指向不存在的节点' },
            { check: 'orphan_edges_dst', value: Number(edgeRow.orphan_dst ?? 0), hint: '边的 dst 指向不存在的节点' },
            { check: 'invalid_node_rows', value: Number(nodeRow.invalid_nodes ?? 0), hint: '节点缺少 id / type' },
            { check: 'invalid_edge_rows', value: Number(edgeRow.invalid_edges ?? 0), hint: '边缺少 src / dst / type' },
            { check: 'self_loops', value: Number(edgeRow.self_loops ?? 0), hint: '自环边数量（不一定是错误）' },
            { check: 'isolated_nodes', value: Number(nodeRow.isolated_nodes ?? 0), hint: '没有任何连接的孤立节点数量' },
        ];
        for (const plan of plans) {
            const row = plan.scope === 'node' ? nodeRow : edgeRow;
            for (const item of plan.pending) {
                results.push({
                    check: item.check,
                    value: Number(row[item.alias] ?? 0),
                    hint: item.hint,
                });
            }
            if (plan.indexAlias) {
                results.push({
                    check: `${plan.scope}_attr_${plan.def.key}_index_drift`,
                    value: (indexCounts.get(`${plan.scope}:${plan.def.key}`) || 0) - Number(row[plan.indexAlias] ?? 0),
                    hint: '属性索引行数 - 应有行数；≠0 时执行 kg_admin reindex',
                });
            }
        }

        for (const scope of ['node', 'edge'] as AttrScope[]) {
            const defined = new Set(defs.filter((def) => def.scope === scope).map((def) => def.key));
            const rawKeys = scope === 'node' ? nodeRow.undeclared_keys : edgeRow.undeclared_keys;
            const extra = (Array.isArray(rawKeys) ? rawKeys : [])
                .map((key: unknown) => String(key))
                .filter((key: string) => !defined.has(key))
                .sort();
            results.push({
                check: `${scope}_undeclared_attrs`,
                value: extra.length ? extra.slice(0, 50).join(', ') : '0',
                hint: `未声明的属性 ${extra.length} 个；建议先 kg_define_attr 再写入`,
            });
        }

        const nodePropRow = ((await this.rows(
            `SELECT count(CASE WHEN n.id IS NULL THEN 1 END)::BIGINT AS orphans,
                    count(DISTINCT p.key) FILTER (WHERE p.key NOT IN (
                        SELECT key FROM kg_attr_defs WHERE scope = 'node' AND indexed
                    ))::BIGINT AS undefined_keys
             FROM kg_node_props p LEFT JOIN kg_nodes n ON n.id = p.node_id`,
        ))[0] ?? {}) as Record<string, any>;
        const edgePropRow = ((await this.rows(
            `SELECT count(CASE WHEN e.src IS NULL THEN 1 END)::BIGINT AS orphans,
                    count(DISTINCT p.key) FILTER (WHERE p.key NOT IN (
                        SELECT key FROM kg_attr_defs WHERE scope = 'edge' AND indexed
                    ))::BIGINT AS undefined_keys
             FROM kg_edge_props p
             LEFT JOIN kg_edges e ON e.src = p.src AND e.dst = p.dst AND e.type = p.type`,
        ))[0] ?? {}) as Record<string, any>;
        results.push({
            check: 'node_prop_index_orphans',
            value: Number(nodePropRow.orphans ?? 0),
            hint: '节点属性索引中存在已删除节点',
        });
        results.push({
            check: 'edge_prop_index_orphans',
            value: Number(edgePropRow.orphans ?? 0),
            hint: '边属性索引中存在已删除边',
        });
        results.push({
            check: 'node_prop_index_undefined_keys',
            value: Number(nodePropRow.undefined_keys ?? 0),
            hint: '属性索引中存在无对应规范的 key；执行 kg_admin reindex 清理',
        });
        results.push({
            check: 'edge_prop_index_undefined_keys',
            value: Number(edgePropRow.undefined_keys ?? 0),
            hint: '属性索引中存在无对应规范的 key；执行 kg_admin reindex 清理',
        });

        const infoChecks = new Set(['self_loops', 'isolated_nodes']);
        for (const item of results) {
            const name = String(item.check);
            item.severity = infoChecks.has(name) || name.endsWith('_undeclared_attrs') ? 'info' : 'error';
        }

        const counts = await this.stats();
        const issues = results
            .filter((item) => item.severity === 'error' && Number(item.value) !== 0)
            .map((item) => String(item.check));
        const ok = issues.length === 0;
        this.validationChecksCache = { checks: results, issues, ok };
        return {
            ok,
            issues,
            checks: results,
            stats: counts,
            elapsedMs: Date.now() - started,
        };
    }
    // ─── 读查询 ────────────────────────────────────────────

    public async query(payload: Record<string, unknown>): Promise<DuckDbQueryResult> {
        const con = this.requireConnection();
        const { sql } = assertReadOnlySql(String(payload.sql ?? ''));
        const maxRows = clampInt(
            payload.maxRows,
            1,
            KG_LIMITS.queryRowsMax,
            KG_LIMITS.queryRowsDefault,
        );
        const params = this.normalizeParams(payload.params);
        const started = Date.now();

        const reader = await con.streamAndReadUntil(sql, maxRows + 1, params);
        try {
            const columns = reader.deduplicatedColumnNames();
            const allRows = reader.getRowObjectsJson() as Record<string, unknown>[];
            const truncated = allRows.length > maxRows;
            const rows = truncated ? allRows.slice(0, maxRows) : allRows;
            return {
                columns,
                rows,
                rowCount: rows.length,
                truncated,
                elapsedMs: Date.now() - started,
            };
        } finally {
            reader.closeSync();
        }
    }

    public async exportData(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const { sql } = assertReadOnlySql(String(payload.sql ?? ''));
        const outputPath = this.resolveWorkspaceFile(payload.outputPath, 'outputPath');
        const format = this.normalizeFormat(payload.format, ['csv', 'json', 'parquet']);
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        const options = format === 'csv' ? 'FORMAT CSV, HEADER' : `FORMAT ${format.toUpperCase()}`;
        const started = Date.now();
        await con.run(`COPY (${sql}) TO '${this.escapeLiteral(outputPath)}' (${options})`);
        return {
            outputPath,
            format,
            bytes: await this.fileSize(outputPath),
            elapsedMs: Date.now() - started,
        };
    }

    // ─── 写入 ──────────────────────────────────────────────

    public async upsert(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        this.invalidateGraphCache();
        const con = this.requireConnection();
        const nodes = this.validateNodes(payload.nodes);
        const edges = this.validateEdges(payload.edges);
        if (!nodes.length && !edges.length) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'kg_upsert 至少需要 nodes 或 edges 之一。',
            );
        }
        if (nodes.length > KG_LIMITS.upsertBatchMax || edges.length > KG_LIMITS.upsertBatchMax) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.limitExceeded,
                `单次最多 ${KG_LIMITS.upsertBatchMax} 个节点 / 边；大批量请用 kg_import。`,
            );
        }

        const nodeDefs = nodes.length ? await this.loadAttrDefs('node') : [];
        const edgeDefs = edges.length ? await this.loadAttrDefs('edge') : [];
        const strict = payload.strictProps === true;
        const warnings: string[] = [];
        const violations: string[] = [];
        nodes.forEach((node: any, index: number) => {
            warnings.push(...this.validateItemProps('node', node.props, nodeDefs, `nodes[${index}]`, strict, violations));
        });
        edges.forEach((edge: any, index: number) => {
            warnings.push(...this.validateItemProps('edge', edge.props, edgeDefs, `edges[${index}]`, strict, violations));
        });
        warnings.push(...await this.validateVocabulary(nodes, edges, payload.strictSchema === true, violations));
        if (violations.length) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, formatUpsertViolations(violations));
        }
        await this.assertUniqueness(nodes, edges, nodeDefs.concat(edgeDefs));

        const started = Date.now();
        await con.run('BEGIN TRANSACTION');
        try {
            let changedNodes = 0;
            let changedEdges = 0;
            if (nodes.length) {
                const nodesJson = JSON.stringify(nodes);
                const result = await con.run(NODE_UPSERT_SQL, [nodesJson]);
                changedNodes = result.rowsChanged;
                const allPropsProvided = nodes.every((node: any) => node.props !== null);
                await this.syncNodeAttrIndex(
                    nodes.map((node: any) => node.id),
                    nodeDefs,
                    allPropsProvided ? nodesJson : undefined,
                );
                await this.syncIdentityIndex(nodes.map((node: any) => String(node.id)), nodeDefs);
            }
            if (edges.length) {
                const result = await con.run(EDGE_UPSERT_SQL, [JSON.stringify(edges)]);
                changedEdges = result.rowsChanged;
                await this.syncEdgeAttrIndex(
                    edges.map((edge: any) => ({ src: edge.src, dst: edge.dst, type: edge.type })),
                    edgeDefs,
                );
            }
            const graphRevision = await this.bumpGraphRevision();
            await con.run('COMMIT');
            return {
                nodes: nodes.length,
                edges: edges.length,
                changedNodes,
                changedEdges,
                graphRevision,
                warnings: warnings.slice(0, 10),
                elapsedMs: Date.now() - started,
            };
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }

    public async deleteData(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        this.invalidateGraphCache();
        const con = this.requireConnection();
        const nodeIds = normalizeStringArray(payload.nodeIds, 'nodeIds', KG_LIMITS.upsertBatchMax);
        const nodeTypes = normalizeStringArray(payload.nodeTypes, 'nodeTypes');
        const edgeTypes = normalizeStringArray(payload.edgeTypes, 'edgeTypes');
        const edgeKeys = Array.isArray(payload.edgeKeys) ? payload.edgeKeys : [];
        const deleteAll = payload.all === true;
        const cascade = payload.cascade !== false;
        const confirm = payload.confirm === true;

        if (deleteAll && !confirm) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                '清空图谱需要 confirm: true。',
            );
        }
        if (!deleteAll && !nodeIds.length && !nodeTypes.length && !edgeTypes.length && !edgeKeys.length) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'kg_delete 需要 nodeIds / nodeTypes / edgeTypes / edgeKeys 之一，或 all:true + confirm:true。',
            );
        }

        let changedNodes = 0;
        let changedEdges = 0;
        let graphRevision = await this.graphRevision();
        const started = Date.now();
        await con.run('BEGIN TRANSACTION');
        try {
            if (deleteAll) {
                await con.run('DELETE FROM kg_node_props');
                await con.run('DELETE FROM kg_edge_props');
                await con.run('DELETE FROM kg_identity');
                changedEdges = (await con.run('DELETE FROM kg_edges')).rowsChanged;
                changedNodes = (await con.run('DELETE FROM kg_nodes')).rowsChanged;
            } else {
                if (nodeIds.length) {
                    const json = jsonListParam(nodeIds);
                    await con.run(
                        `DELETE FROM kg_node_props WHERE node_id ${ID_LIST_PREDICATE}`,
                        [json],
                    );
                    await con.run(
                        `DELETE FROM kg_identity WHERE node_id ${ID_LIST_PREDICATE}`,
                        [json],
                    );
                    if (cascade) {
                        changedEdges += (await con.run(
                            `DELETE FROM kg_edges WHERE src ${ID_LIST_PREDICATE} OR dst ${ID_LIST_PREDICATE}`,
                            [json, json],
                        )).rowsChanged;
                    }
                    changedNodes += (await con.run(
                        `DELETE FROM kg_nodes WHERE id ${ID_LIST_PREDICATE}`,
                        [json],
                    )).rowsChanged;
                }
                if (nodeTypes.length) {
                    const json = jsonListParam(nodeTypes);
                    await con.run(
                        `DELETE FROM kg_node_props WHERE node_id IN (
                            SELECT id FROM kg_nodes WHERE type ${ID_LIST_PREDICATE}
                         )`,
                        [json],
                    );
                    await con.run(
                        `DELETE FROM kg_identity WHERE node_id IN (
                            SELECT id FROM kg_nodes WHERE type ${ID_LIST_PREDICATE}
                         )`,
                        [json],
                    );
                    if (cascade) {
                        changedEdges += (await con.run(
                            `DELETE FROM kg_edges WHERE src IN (
                                SELECT id FROM kg_nodes WHERE type ${ID_LIST_PREDICATE}
                             ) OR dst IN (
                                SELECT id FROM kg_nodes WHERE type ${ID_LIST_PREDICATE}
                             )`,
                            [json, json],
                        )).rowsChanged;
                    }
                    changedNodes += (await con.run(
                        `DELETE FROM kg_nodes WHERE type ${ID_LIST_PREDICATE}`,
                        [json],
                    )).rowsChanged;
                }
                if (edgeTypes.length) {
                    const json = jsonListParam(edgeTypes);
                    await con.run(
                        `DELETE FROM kg_edge_props WHERE type ${ID_LIST_PREDICATE}`,
                        [json],
                    );
                    changedEdges += (await con.run(
                        `DELETE FROM kg_edges WHERE type ${ID_LIST_PREDICATE}`,
                        [json],
                    )).rowsChanged;
                }
                if (edgeKeys.length) {
                    const normalized = edgeKeys.map((item: any, index: number) => {
                        if (!item || typeof item !== 'object') {
                            throw new DuckDbToolError(
                                DUCKDB_ERROR_CODES.invalidRequest,
                                `edgeKeys[${index}] 必须是 {src,dst,type} 对象。`,
                            );
                        }
                        return {
                            src: this.requireString(item.src, `edgeKeys[${index}].src`),
                            dst: this.requireString(item.dst, `edgeKeys[${index}].dst`),
                            type: this.requireString(item.type, `edgeKeys[${index}].type`),
                        };
                    });
                    const keyJson = JSON.stringify(normalized);
                    const matchedKeys = `SELECT json_extract_string(value, '$.src') AS src,
                                                json_extract_string(value, '$.dst') AS dst,
                                                json_extract_string(value, '$.type') AS type
                                         FROM json_each(?::JSON)`;
                    await con.run(
                        `DELETE FROM kg_edge_props p WHERE EXISTS (
                            SELECT 1 FROM (${matchedKeys}) k
                            WHERE p.src = k.src AND p.dst = k.dst AND p.type = k.type
                         )`,
                        [keyJson],
                    );
                    changedEdges += (await con.run(
                        `DELETE FROM kg_edges WHERE EXISTS (
                            SELECT 1 FROM (
                                SELECT json_extract_string(value, '$.src') AS src,
                                       json_extract_string(value, '$.dst') AS dst,
                                       json_extract_string(value, '$.type') AS type
                                FROM json_each(?::JSON)
                            ) k
                            WHERE kg_edges.src = k.src
                              AND kg_edges.dst = k.dst
                              AND kg_edges.type = k.type
                         )`,
                        [keyJson],
                    )).rowsChanged;
                }
            }
            graphRevision = changedNodes + changedEdges > 0
                ? await this.bumpGraphRevision()
                : await this.graphRevision();
            await con.run('COMMIT');
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }

        return { changedNodes, changedEdges, graphRevision, elapsedMs: Date.now() - started };
    }

    // ─── Ontology model / compile / reason ─────────────────

    public async model(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const action = String(payload.action || '').trim().toLowerCase();
        if (!['put', 'get', 'list', 'delete'].includes(action)) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'model action 只支持 put / get / list / delete。');
        }
        if (action === 'list') {
            const models = await this.rows(
                `SELECT model_id, content_hash, created_at, updated_at
                 FROM kg_ontology_models ORDER BY model_id`,
            );
            return { ok: true, action, models, count: models.length };
        }
        const modelId = this.requireString(payload.modelId, 'modelId');
        const existing = await this.rows(
            'SELECT model_id, source_json, content_hash, created_at, updated_at FROM kg_ontology_models WHERE model_id = ?',
            [modelId],
        );
        if (action === 'get') {
            if (!existing.length) {
                throw new DuckDbToolError('MODEL_NOT_FOUND', `Ontology model 不存在：${modelId}`);
            }
            const row = existing[0];
            return {
                ok: true, action, modelId, contentHash: row.content_hash,
                document: this.parseJsonValue(row.source_json),
                createdAt: row.created_at, updatedAt: row.updated_at,
            };
        }
        if (action === 'delete') {
            if (payload.confirm !== true) {
                throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, '删除 ontology model 及其派生结果需要 confirm:true。');
            }
            await con.run('BEGIN TRANSACTION');
            try {
                const builds = Number(await this.scalar(
                    'SELECT count(*)::BIGINT FROM kg_ontology_builds WHERE model_id = ?', [modelId],
                ) || 0);
                const derivedTypes = Number(await this.scalar(
                    `SELECT count(*)::BIGINT FROM kg_reason_types WHERE build_id IN (
                         SELECT build_id FROM kg_ontology_builds WHERE model_id = ?)`, [modelId],
                ) || 0);
                const derivedTriples = Number(await this.scalar(
                    `SELECT count(*)::BIGINT FROM kg_reason_triples WHERE build_id IN (
                         SELECT build_id FROM kg_ontology_builds WHERE model_id = ?)`, [modelId],
                ) || 0);
                await con.run(
                    `DELETE FROM kg_reason_types WHERE build_id IN (
                         SELECT build_id FROM kg_ontology_builds WHERE model_id = ?)`, [modelId],
                );
                await con.run(
                    `DELETE FROM kg_reason_triples WHERE build_id IN (
                         SELECT build_id FROM kg_ontology_builds WHERE model_id = ?)`, [modelId],
                );
                await con.run('DELETE FROM kg_ontology_builds WHERE model_id = ?', [modelId]);
                await con.run('DELETE FROM kg_ontology_models WHERE model_id = ?', [modelId]);
                await con.run('COMMIT');
                return {
                    ok: true, action, modelId, deleted: existing.length > 0,
                    deletedBuilds: builds, deletedTypes: derivedTypes, deletedTriples: derivedTriples,
                };
            } catch (error) {
                await con.run('ROLLBACK').catch(() => undefined);
                throw error;
            }
        }

        if (existing.length && payload.confirm !== true) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, '覆盖已有 ontology model 需要 confirm:true。');
        }
        const document = payload.document;
        if (document === undefined || typeof document !== 'object' || document === null || Array.isArray(document)) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'document 必须是 JSON 对象；语法/语义错误由 compile 诊断。');
        }
        const sourceJson = JSON.stringify(document);
        const bytes = Buffer.byteLength(sourceJson, 'utf8');
        if (bytes > ONTOLOGY_DOCUMENT_MAX_BYTES) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.limitExceeded,
                `ontology document 为 ${bytes} bytes，超过 2MB 限制。`,
            );
        }
        const contentHash = createHash('sha256').update(sourceJson, 'utf8').digest('hex');
        await con.run(
            `INSERT INTO kg_ontology_models (model_id, source_json, content_hash)
             VALUES (?, ?::JSON, ?)
             ON CONFLICT (model_id) DO UPDATE SET
                 source_json = excluded.source_json,
                 content_hash = excluded.content_hash,
                 updated_at = now()`,
            [modelId, sourceJson, contentHash],
        );
        return {
            ok: true, action: 'put', modelId, contentHash, bytes,
            overwritten: existing.length > 0,
        };
    }

    public async compile(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const modelId = this.requireString(payload.modelId, 'modelId');
        const rows = await this.rows(
            'SELECT source_json, content_hash FROM kg_ontology_models WHERE model_id = ?', [modelId],
        );
        if (!rows.length) throw new DuckDbToolError('MODEL_NOT_FOUND', `Ontology model 不存在：${modelId}`);
        const document = this.parseJsonValue(rows[0].source_json);
        const ir = new OntologyCompiler().compile(document);
        const errors = ir.diagnostics.filter((item) => item.severity === 'error').length;
        const warnings = ir.diagnostics.filter((item) => item.severity === 'warning').length;
        const strict = payload.strict === true;
        const ok = errors === 0 && (!strict || warnings === 0);
        const buildId = randomUUID();
        const graphRevision = await this.graphRevision();
        const status = ok ? 'compiled' : 'failed';
        await con.run(
            `INSERT INTO kg_ontology_builds (
                 build_id, model_id, ontology_hash, compiled_json, diagnostics_json,
                 graph_revision, status, stats_json
             ) VALUES (?, ?, ?, ?::JSON, ?::JSON, ?, ?, NULL)`,
            [
                buildId, modelId, ir.contentHash, JSON.stringify(ir),
                JSON.stringify(ir.diagnostics), graphRevision, status,
            ],
        );
        return {
            ok, modelId, buildId, status, strict,
            ontologyHash: ir.contentHash, hash: ir.contentHash,
            sourceHash: rows[0].content_hash,
            graphRevision, diagnostics: ir.diagnostics, capabilities: ir.capabilities,
            profile: ir.profile, errorCount: errors, warningCount: warnings,
        };
    }

    public async reason(
        payload: Record<string, unknown>,
        externalSignal?: AbortSignal,
    ): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const buildId = this.requireString(payload.buildId, 'buildId');
        const builds = await this.rows(
            `SELECT build_id, model_id, ontology_hash, compiled_json, graph_revision, status, stats_json
             FROM kg_ontology_builds WHERE build_id = ?`, [buildId],
        );
        if (!builds.length) throw new DuckDbToolError('BUILD_NOT_FOUND', `Ontology build 不存在：${buildId}`);
        const build = builds[0];
        if (build.status !== 'compiled' && build.status !== 'materialized') {
            throw new DuckDbToolError('BUILD_NOT_OK', `Build ${buildId} 状态为 ${build.status}，只能推理编译成功的 build。`);
        }
        const graphRevision = await this.graphRevision();
        const buildRevision = Number(build.graph_revision);
        if (buildRevision !== graphRevision) {
            throw new DuckDbToolError(
                'STALE_BUILD',
                `Build ${buildId} 基于 graph_revision=${buildRevision}，当前为 ${graphRevision}；请重新 compile。`,
            );
        }
        let cacheHit = build.status === 'materialized';
        let stats: OntologyReasonerStats;
        if (cacheHit) {
            stats = this.parseJsonValue(build.stats_json) as OntologyReasonerStats;
        } else {
            const controller = new AbortController();
            const onExternalAbort = (): void => controller.abort();
            if (externalSignal?.aborted) controller.abort();
            externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
            this.activeReasonAbort = controller;
            try {
                stats = await new OntologyReasoner(con).materialize({
                    buildId,
                    ontology: this.parseJsonValue(build.compiled_json),
                    maxIterations: payload.maxIterations as number | undefined,
                    maxTotalTypes: payload.maxTotalTypes as number | undefined,
                    maxTotalTriples: payload.maxTotalTriples as number | undefined,
                    maxElapsedMs: payload.maxElapsedMs as number | undefined,
                    signal: controller.signal,
                });
                await con.run(
                    `UPDATE kg_ontology_builds
                     SET status = 'materialized', stats_json = ?::JSON, updated_at = now()
                     WHERE build_id = ?`,
                    [JSON.stringify(stats), buildId],
                );
            } catch (error) {
                if (error instanceof OntologyReasonerError) {
                    throw new DuckDbToolError(error.code, error.message);
                }
                throw error;
            } finally {
                if (this.activeReasonAbort === controller) this.activeReasonAbort = undefined;
                externalSignal?.removeEventListener('abort', onExternalAbort);
            }
        }
        const facts = await this.queryReasonFacts(buildId, payload);
        return {
            ok: true, buildId, modelId: build.model_id, ontologyHash: build.ontology_hash,
            graphRevision, cacheHit, stats, ...facts,
        };
    }

    private async queryReasonFacts(
        buildId: string,
        payload: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
        const maxRows = clampInt(payload.maxRows, 1, KG_LIMITS.queryRowsMax, KG_LIMITS.queryRowsDefault);
        const includeAsserted = payload.includeAsserted !== false;
        const includeInferred = payload.includeInferred !== false;
        if (!includeAsserted && !includeInferred) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'includeAsserted 与 includeInferred 不能同时为 false。',
            );
        }
        const nodeIds = normalizeStringArray(payload.nodeIds, 'nodeIds', KG_LIMITS.upsertBatchMax);
        const types = normalizeStringArray(payload.types, 'types');
        const srcIds = normalizeStringArray(payload.srcIds, 'srcIds', KG_LIMITS.upsertBatchMax);
        const dstIds = normalizeStringArray(payload.dstIds, 'dstIds', KG_LIMITS.upsertBatchMax);
        const edgeTypes = normalizeStringArray(payload.edgeTypes, 'edgeTypes');
        const inferenceSql = includeAsserted
            ? (includeInferred ? '' : ' AND NOT is_inferred')
            : ' AND is_inferred';
        const listSql = "IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))";

        const typeParams: SqlParam[] = [buildId];
        let typeWhere = `build_id = ?${inferenceSql}`;
        if (nodeIds.length) {
            typeWhere += ` AND node_id ${listSql}`;
            typeParams.push(jsonListParam(nodeIds));
        }
        if (types.length) {
            typeWhere += ` AND type ${listSql}`;
            typeParams.push(jsonListParam(types));
        }
        const totalTypes = Number(await this.scalar(
            `SELECT count(*)::BIGINT FROM kg_reason_types WHERE ${typeWhere}`, typeParams,
        ) || 0);
        const typeRows = await this.rows(
            `SELECT node_id AS nodeId, type, is_inferred AS inferred, rule_id
             FROM kg_reason_types WHERE ${typeWhere}
             ORDER BY is_inferred, node_id, type LIMIT ?`,
            [...typeParams, maxRows],
        );

        const tripleParams: SqlParam[] = [buildId];
        let tripleWhere = `build_id = ?${inferenceSql}`;
        if (nodeIds.length) {
            tripleWhere += ` AND (src ${listSql} OR dst ${listSql})`;
            tripleParams.push(jsonListParam(nodeIds), jsonListParam(nodeIds));
        }
        if (srcIds.length) {
            tripleWhere += ` AND src ${listSql}`;
            tripleParams.push(jsonListParam(srcIds));
        }
        if (dstIds.length) {
            tripleWhere += ` AND dst ${listSql}`;
            tripleParams.push(jsonListParam(dstIds));
        }
        if (edgeTypes.length) {
            tripleWhere += ` AND type ${listSql}`;
            tripleParams.push(jsonListParam(edgeTypes));
        }
        const totalTriples = Number(await this.scalar(
            `SELECT count(*)::BIGINT FROM kg_reason_triples WHERE ${tripleWhere}`, tripleParams,
        ) || 0);
        const tripleRows = await this.rows(
            `SELECT src, dst, type, is_inferred AS inferred, rule_id
             FROM kg_reason_triples WHERE ${tripleWhere}
             ORDER BY is_inferred, src, dst, type LIMIT ?`,
            [...tripleParams, maxRows],
        );
        return {
            types: typeRows,
            triples: tripleRows,
            filtered: { types: totalTypes, triples: totalTriples },
            maxRows,
            truncated: {
                types: totalTypes > typeRows.length,
                triples: totalTriples > tripleRows.length,
            },
            filters: {
                nodeIds, types, srcIds, dstIds, edgeTypes, includeAsserted, includeInferred,
            },
        };
    }

    private async graphRevision(): Promise<number> {
        const value = Number(await this.scalar(
            `SELECT COALESCE(value, '0') FROM kg_meta WHERE key = 'graph_revision'`,
        ) ?? 0);
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.duckdbError, 'kg_meta.graph_revision 非法。');
        }
        return value;
    }

    /** 调用方必须已开启包含 nodes/edges 变更的事务。 */
    private async bumpGraphRevision(): Promise<number> {
        const con = this.requireConnection();
        const rows = await this.rows(
            `UPDATE kg_meta
             SET value = CAST(CAST(value AS HUGEINT) + 1 AS VARCHAR)
             WHERE key = 'graph_revision'
             RETURNING CAST(value AS BIGINT) AS v`,
        );
        if (!rows.length) {
            await con.run(
                `INSERT INTO kg_meta (key, value) VALUES ('graph_revision', '1')
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
            );
            return 1;
        }
        const next = Number((rows[0] as any).v);
        if (!Number.isSafeInteger(next)) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.limitExceeded, 'graph_revision 超出安全整数范围。');
        }
        return next;
    }

    private parseJsonValue(value: unknown): any {
        return typeof value === 'string' ? JSON.parse(value) : value;
    }

    // ─── 图遍历与路径 ──────────────────────────────────────


    public async traverse(payload: Record<string, unknown>): Promise<DuckDbTraverseResult> {
        const con = this.requireConnection();
        const startIds = normalizeStringArray(payload.startIds, 'startIds', 200);
        if (!startIds.length) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'kg_traverse 需要 startIds。');
        }
        const depth = clampInt(
            payload.depth,
            1,
            KG_LIMITS.traverseDepthMax,
            KG_LIMITS.traverseDepthDefault,
        );
        const direction = this.normalizeDirection(payload.direction);
        const edgeTypes = normalizeStringArray(payload.edgeTypes, 'edgeTypes');
        const nodeTypes = normalizeStringArray(payload.nodeTypes, 'nodeTypes');
        const nodeFilterPredicates = normalizePredicates(payload.nodeFilter, 'nodeFilter');
        const edgeFilterPredicates = normalizePredicates(payload.edgeFilter, 'edgeFilter');
        const nodePropKeys = normalizePropKeys(payload.nodePropKeys, 'nodePropKeys');
        const edgePropKeys = normalizePropKeys(payload.edgePropKeys, 'edgePropKeys');
        const maxNodes = clampInt(
            payload.maxNodes,
            1,
            KG_LIMITS.traverseNodesMax,
            KG_LIMITS.traverseNodesDefault,
        );
        const maxEdges = clampInt(
            payload.maxEdges,
            1,
            KG_LIMITS.traverseEdgesMax,
            KG_LIMITS.traverseEdgesDefault,
        );
        const started = Date.now();

        // 参数必须按 SQL 文本中 ? 的出现顺序入队。
        const params: SqlParam[] = [];
        const edgeFiltersSql = (alias: string): string => {
            let sql = '';
            if (edgeTypes.length) {
                params.push(jsonListParam(edgeTypes));
                sql += ` AND ${alias}.type IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`;
            }
            const attrSql = buildAttrPredicateSql(edgeFilterPredicates, alias, params);
            if (attrSql) sql += ` AND (${attrSql})`;
            return sql;
        };
        const nodeFilterSql = (alias: string): string => {
            const attrSql = buildAttrPredicateSql(nodeFilterPredicates, alias, params);
            return attrSql ? ` AND (${attrSql})` : '';
        };

        const buildWalkCte = (name: 'walk_out' | 'walk_in'): string => {
            const outward = name === 'walk_out';
            params.push(jsonListParam(startIds));
            const filters = edgeFiltersSql('e') + nodeFilterSql('nn');
            const nextExpr = outward ? 'e.dst' : 'e.src';
            const joinColumn = outward ? 'e.src' : 'e.dst';
            const nodeJoin = nodeFilterPredicates.length ? `JOIN kg_nodes nn ON nn.id = ${nextExpr}` : '';
            return `${name}(id, depth) AS (
                SELECT json_extract_string(value, '$') AS id, 0 AS depth FROM json_each(?::JSON)
                UNION
                SELECT ${nextExpr}, ${name}.depth + 1
                FROM ${name} JOIN kg_edges e ON ${joinColumn} = ${name}.id
                ${nodeJoin}
                WHERE ${name}.depth < ${depth}${filters}
            )`;
        };

        let cteSql: string;
        let unionSql: string;
        if (direction === 'both') {
            // 真正的无向可达性：同一层内既走 src→dst 也走 dst→src，
            // LATERAL + 两个索引友好的分支比 OR 连接更快（1M 边实测约 100ms/3 跳）。
            params.push(jsonListParam(startIds));
            const outFilters = edgeFiltersSql('e');
            const inFilters = edgeFiltersSql('e');
            const nodeJoin = nodeFilterPredicates.length ? 'JOIN kg_nodes nn ON nn.id = nb.next_id' : '';
            const nodeFilters = nodeFilterSql('nn');
            cteSql = `WITH RECURSIVE walk(id, depth) AS (
                SELECT json_extract_string(value, '$') AS id, 0 AS depth FROM json_each(?::JSON)
                UNION
                SELECT nb.next_id, walk.depth + 1
                FROM walk, LATERAL (
                    SELECT e.dst AS next_id FROM kg_edges e WHERE e.src = walk.id${outFilters}
                    UNION ALL
                    SELECT e.src AS next_id FROM kg_edges e WHERE e.dst = walk.id${inFilters}
                ) nb
                ${nodeJoin}
                WHERE walk.depth < ${depth}${nodeFilters}
            )`;
            unionSql = 'SELECT id, depth FROM walk';
        } else if (direction === 'out') {
            cteSql = `WITH RECURSIVE ${buildWalkCte('walk_out')}`;
            unionSql = 'SELECT id, depth FROM walk_out';
        } else {
            cteSql = `WITH RECURSIVE ${buildWalkCte('walk_in')}`;
            unionSql = 'SELECT id, depth FROM walk_in';
        }

        const cachedWalk = this.graphCache
            && !nodeFilterPredicates.length && !edgeFilterPredicates.length
            && !this.graphCache.hasOrphanEdges
            ? this.computeCachedWalk(this.graphCache, startIds, depth, direction, edgeTypes)
            : null;
        try {
            if (cachedWalk) {
                await con.run('CREATE OR REPLACE TEMP TABLE kg_walk (id VARCHAR, depth INTEGER)');
                if (cachedWalk.length) {
                    await con.run(
                        `INSERT INTO kg_walk
                         SELECT json_extract_string(value, '$.id'),
                                CAST(json_extract_string(value, '$.depth') AS INTEGER)
                         FROM json_each(?::JSON)`,
                        [JSON.stringify(cachedWalk)],
                    );
                }
            } else {
                await con.run(
                    `CREATE OR REPLACE TEMP TABLE kg_walk AS
                     ${cteSql}
                     SELECT id, MIN(depth) AS depth FROM (${unionSql}) w GROUP BY id`,
                    params,
                );
            }

            let viewName = 'kg_walk';
            if (nodeTypes.length) {
                await con.run(
                    `CREATE OR REPLACE TEMP TABLE kg_walk_view AS
                     SELECT w.id, w.depth FROM kg_walk w
                     JOIN kg_nodes n ON n.id = w.id
                     WHERE n.type IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`,
                    [jsonListParam(nodeTypes)],
                );
                viewName = 'kg_walk_view';
            }

            // 用窗口计数随分页结果一次取回总数：无 nodeTypes 时连 kg_walk_view
            // 临时表和两次 count(*) 全扫都省掉。
            const walkNodes = nodeTypes.length
                ? Number(await this.scalar('SELECT count(*)::BIGINT AS c FROM kg_walk') || 0)
                : null;
            const nodePropsExpr = this.buildPropsProjection('n', nodePropKeys);
            const nodeResult = await this.rows(
                `SELECT n.id, n.type, n.name${nodePropsExpr}, w.depth,
                        count(*) OVER () AS __kg_total
                 FROM ${viewName} w JOIN kg_nodes n ON n.id = w.id
                 ORDER BY w.depth, n.id
                 LIMIT ?`,
                [maxNodes],
            );
            const viewNodes = nodeResult.length > 0
                ? Number((nodeResult[0] as any).__kg_total ?? 0)
                : 0;
            for (const row of nodeResult) delete (row as Record<string, unknown>).__kg_total;
            const nodeRows = this.parsePropsRows(nodeResult);
            const totalNodes = walkNodes ?? viewNodes;

            const edgeResultParams: SqlParam[] = [];
            let edgeResultFilter = '';
            if (edgeTypes.length) {
                edgeResultParams.push(jsonListParam(edgeTypes));
                edgeResultFilter += ` AND e.type IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`;
            }
            const edgeAttrSql = buildAttrPredicateSql(edgeFilterPredicates, 'e', edgeResultParams);
            if (edgeAttrSql) edgeResultFilter += ` AND (${edgeAttrSql})`;

            const edgePropsExpr = this.buildPropsProjection('e', edgePropKeys);
            const edgeResult = await this.rows(
                `SELECT e.src, e.dst, e.type, e.weight${edgePropsExpr},
                        count(*) OVER () AS __kg_total
                 FROM kg_edges e
                 JOIN ${viewName} s ON s.id = e.src
                 JOIN ${viewName} t ON t.id = e.dst
                 WHERE 1 = 1${edgeResultFilter}
                 ORDER BY e.src, e.dst, e.type
                 LIMIT ?`,
                [...edgeResultParams, maxEdges],
            );
            const totalEdges = edgeResult.length > 0
                ? Number((edgeResult[0] as any).__kg_total ?? 0)
                : 0;
            for (const row of edgeResult) delete (row as Record<string, unknown>).__kg_total;
            const edgeRows = this.parsePropsRows(edgeResult);

            return {
                startIds,
                depth,
                direction,
                nodes: nodeRows,
                edges: edgeRows,
                totalNodes: viewNodes,
                walkNodes: totalNodes,
                totalEdges,
                truncated: viewNodes > nodeRows.length || totalEdges > edgeRows.length,
                elapsedMs: Date.now() - started,
            };
        } finally {
            await con.run('DROP TABLE IF EXISTS kg_walk').catch(() => undefined);
            await con.run('DROP TABLE IF EXISTS kg_walk_view').catch(() => undefined);
        }
    }

    private computeCachedWalk(
        cache: CachedGraph,
        startIds: string[],
        depth: number,
        direction: 'out' | 'in' | 'both',
        edgeTypes: string[],
    ): { id: string; depth: number }[] | null {
        const startIndices: number[] = [];
        for (const id of startIds) {
            const index = cache.idToIndex.get(id);
            if (index === undefined) return null;
            startIndices.push(index);
        }
        let allowedTypes: Uint8Array | null = null;
        if (edgeTypes.length) {
            allowedTypes = new Uint8Array(cache.typeNames.length);
            for (const type of edgeTypes) {
                const code = cache.typeCode.get(type);
                if (code !== undefined) allowedTypes[code] = 1;
            }
        }
        const n = cache.ids.length;
        const visitedDepth = new Int32Array(n);
        visitedDepth.fill(-1);
        const result: { id: string; depth: number }[] = [];
        let frontier: number[] = [];
        for (const index of startIndices) {
            if (visitedDepth[index] === -1) {
                visitedDepth[index] = 0;
                result.push({ id: cache.ids[index], depth: 0 });
                frontier.push(index);
            }
        }
        for (let layer = 1; layer <= depth && frontier.length; layer++) {
            const next: number[] = [];
            for (const node of frontier) {
                if (direction !== 'in') {
                    const start = cache.outStart[node];
                    const end = cache.outStart[node + 1];
                    for (let p = start; p < end; p++) {
                        if (allowedTypes && !allowedTypes[cache.outType[p]]) continue;
                        const nb = cache.outTarget[p];
                        if (visitedDepth[nb] !== -1) continue;
                        visitedDepth[nb] = layer;
                        result.push({ id: cache.ids[nb], depth: layer });
                        next.push(nb);
                    }
                }
                if (direction !== 'out') {
                    const start = cache.inStart[node];
                    const end = cache.inStart[node + 1];
                    for (let p = start; p < end; p++) {
                        if (allowedTypes && !allowedTypes[cache.inType[p]]) continue;
                        const nb = cache.inTarget[p];
                        if (visitedDepth[nb] !== -1) continue;
                        visitedDepth[nb] = layer;
                        result.push({ id: cache.ids[nb], depth: layer });
                        next.push(nb);
                    }
                }
            }
            frontier = next;
        }
        return result;
    }

    private buildPropsProjection(alias: string, keys: string[]): string {
        if (!keys.length) return '';
        const pairs = keys.map((key) => `'${key}', json_extract(${alias}.props, '$."${key}"')`);
        return `, json_strip_nulls(json_object(${pairs.join(', ')})) AS props`;
    }

    /** DuckDB 的 JSON 列以 VARCHAR 返回，这里统一转成对象，避免工具层拿到 JSON 文本。 */
    private parsePropsRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
        for (const row of rows) {
            if (typeof row.props !== 'string') continue;
            try {
                row.props = JSON.parse(row.props);
            } catch {
                // 非 JSON 文本（历史脏数据）保持原样
            }
        }
        return rows;
    }

    public async findPaths(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const from = this.requireString(payload.from, 'from');
        const to = this.requireString(payload.to, 'to');
        const maxDepth = clampInt(
            payload.maxDepth,
            1,
            KG_LIMITS.pathDepthMax,
            KG_LIMITS.pathDepthDefault,
        );
        const maxPaths = clampInt(
            payload.maxPaths,
            1,
            KG_LIMITS.pathResultsMax,
            KG_LIMITS.pathResultsDefault,
        );
        const direction = this.normalizeDirection(payload.direction ?? 'out');
        const edgeTypes = normalizeStringArray(payload.edgeTypes, 'edgeTypes');
        const globalNodeFilter = normalizePredicates(payload.nodeFilter, 'nodeFilter');
        const globalEdgeFilter = normalizePredicates(payload.edgeFilter, 'edgeFilter');
        const hopFilters = this.normalizeHopFilters(payload.hopFilters);
        const nodePropKeys = normalizePropKeys(payload.nodePropKeys, 'nodePropKeys');
        const edgePropKeys = normalizePropKeys(payload.edgePropKeys, 'edgePropKeys');
        const started = Date.now();

        if (from === to) {
            return {
                from, to, direction,
                paths: [{ nodes: [from], edges: [], length: 0 }],
                nodes: await this.nodeDetails([from], nodePropKeys),
                edges: [],
                truncated: false,
                elapsedMs: Date.now() - started,
            };
        }

        if (this.graphCache && !hopFilters.length && !globalNodeFilter.length && !globalEdgeFilter.length
            && !this.graphCache.hasOrphanEdges) {
            const cached = await this.findPathsCached(
                this.graphCache, from, to, maxDepth, maxPaths, direction,
                edgeTypes, nodePropKeys, edgePropKeys, started,
            );
            if (cached) return cached;
        }

        try {
            await con.run(
                `CREATE OR REPLACE TEMP TABLE kg_path_visited (
                    id VARCHAR, depth INTEGER, parent VARCHAR,
                    via_src VARCHAR, via_dst VARCHAR, via_type VARCHAR
                 )`,
            );
            await con.run('CREATE OR REPLACE TEMP TABLE kg_path_frontier AS SELECT ?::VARCHAR AS id', [from]);
            await con.run(
                'INSERT INTO kg_path_visited VALUES (?, 0, NULL, NULL, NULL, NULL)',
                [from],
            );

            let frontierTable = 'kg_path_frontier';
            let nextTable = 'kg_path_next';
            let foundDepth = -1;
            for (let depth = 1; depth <= maxDepth; depth++) {
                const hop = hopFilters[depth - 1];
                const nodePredicates = [...globalNodeFilter, ...(hop?.nodeFilter || [])];
                const edgePredicates = [...globalEdgeFilter, ...(hop?.edgeFilter || [])];
                const params: SqlParam[] = [];

                let nextExpr: string;
                let viaSelect: string;
                let fromSql: string;
                let filters = '';
                if (direction === 'both') {
                    const outFilters = this.buildEdgeFilterClause(edgeTypes, edgePredicates, 'e', params);
                    const inFilters = this.buildEdgeFilterClause(edgeTypes, edgePredicates, 'e', params);
                    nextExpr = 'nb.next_id';
                    viaSelect = 'nb.via_src AS via_src, nb.via_dst AS via_dst, nb.via_type AS via_type';
                    fromSql = `${frontierTable} f, LATERAL (
                        SELECT e.dst AS next_id, e.src AS via_src, e.dst AS via_dst, e.type AS via_type
                        FROM kg_edges e WHERE e.src = f.id${outFilters}
                        UNION ALL
                        SELECT e.src AS next_id, e.src AS via_src, e.dst AS via_dst, e.type AS via_type
                        FROM kg_edges e WHERE e.dst = f.id${inFilters}
                    ) nb`;
                    if (nodePredicates.length) {
                        fromSql += ' JOIN kg_nodes nn ON nn.id = nb.next_id';
                    }
                    filters += this.buildNodeFilterClause(nodePredicates, 'nn', params);
                } else {
                    const outward = direction === 'out';
                    nextExpr = outward ? 'e.dst' : 'e.src';
                    viaSelect = 'e.src AS via_src, e.dst AS via_dst, e.type AS via_type';
                    fromSql = `${frontierTable} f JOIN kg_edges e ON ${outward ? 'e.src' : 'e.dst'} = f.id`;
                    if (nodePredicates.length) {
                        fromSql += ` JOIN kg_nodes nn ON nn.id = ${nextExpr}`;
                    }
                    filters += this.buildEdgeFilterClause(edgeTypes, edgePredicates, 'e', params);
                    filters += this.buildNodeFilterClause(nodePredicates, 'nn', params);
                }

                const createResult = await con.run(
                    `CREATE OR REPLACE TEMP TABLE ${nextTable} AS
                     SELECT DISTINCT ${nextExpr} AS id, f.id AS parent, ${viaSelect}
                     FROM ${fromSql}
                     WHERE ${nextExpr} IS NOT NULL${filters}
                       AND NOT EXISTS (
                           SELECT 1 FROM kg_path_visited v WHERE v.id = ${nextExpr}
                       )`,
                    params,
                );
                // CREATE TABLE AS 的 rowsChanged 即新增节点数，省掉一次 count(*) 扫描。
                const added = Number(createResult.rowsChanged || 0);
                if (added === 0) break;
                await con.run(
                    `INSERT INTO kg_path_visited
                     SELECT id, ${depth}, parent, via_src, via_dst, via_type FROM ${nextTable}`,
                );
                const hit = await this.rows(
                    `SELECT 1 AS hit FROM ${nextTable} WHERE id = ? LIMIT 1`,
                    [to],
                );
                if (hit.length > 0) {
                    foundDepth = depth;
                    break;
                }
                const swap = frontierTable;
                frontierTable = nextTable;
                nextTable = swap;
            }

            if (foundDepth < 0) {
                return {
                    from, to, direction, paths: [], nodes: [], edges: [],
                    maxDepth, truncated: false, elapsedMs: Date.now() - started,
                };
            }

            const visitedRows = await this.rows(
                `SELECT id, depth, parent, via_src, via_dst, via_type
                 FROM kg_path_visited WHERE depth <= ?`,
                [foundDepth],
            );
            type Step = { parent: string; via_src: string; via_dst: string; via_type: string };
            const steps = new Map<string, Map<number, Step[]>>();
            for (const row of visitedRows) {
                const id = String((row as any).id);
                const depth = Number((row as any).depth);
                const parent = (row as any).parent == null ? null : String((row as any).parent);
                if (!parent) continue;
                if (!steps.has(id)) steps.set(id, new Map());
                const byDepth = steps.get(id)!;
                if (!byDepth.has(depth)) byDepth.set(depth, []);
                byDepth.get(depth)!.push({
                    parent,
                    via_src: String((row as any).via_src),
                    via_dst: String((row as any).via_dst),
                    via_type: String((row as any).via_type),
                });
            }

            const paths: { nodes: string[]; edges: { src: string; dst: string; type: string }[]; length: number }[] = [];
            const reconstruct = (
                node: string,
                depth: number,
                nodesSuffix: string[],
                edgesSuffix: { src: string; dst: string; type: string }[],
            ) => {
                if (paths.length >= maxPaths) return;
                if (depth === 0) {
                    paths.push({ nodes: [node, ...nodesSuffix], edges: edgesSuffix, length: foundDepth });
                    return;
                }
                const candidates = steps.get(node)?.get(depth);
                if (!candidates) return;
                for (const step of candidates) {
                    reconstruct(
                        step.parent,
                        depth - 1,
                        [node, ...nodesSuffix],
                        [{ src: step.via_src, dst: step.via_dst, type: step.via_type }, ...edgesSuffix],
                    );
                    if (paths.length >= maxPaths) return;
                }
            };
            reconstruct(to, foundDepth, [], []);

            const ids = Array.from(new Set(paths.flatMap((item) => item.nodes)));
            const allEdges = paths.flatMap((item) => item.edges);
            return {
                from, to, direction, maxDepth,
                paths,
                nodes: await this.nodeDetails(ids, nodePropKeys),
                edges: await this.edgeDetails(allEdges, edgePropKeys),
                truncated: paths.length >= maxPaths,
                elapsedMs: Date.now() - started,
            };
        } finally {
            await con.run('DROP TABLE IF EXISTS kg_path_visited').catch(() => undefined);
            await con.run('DROP TABLE IF EXISTS kg_path_frontier').catch(() => undefined);
            await con.run('DROP TABLE IF EXISTS kg_path_next').catch(() => undefined);
        }
    }

    private async findPathsCached(
        cache: CachedGraph,
        from: string,
        to: string,
        maxDepth: number,
        maxPaths: number,
        direction: 'out' | 'in' | 'both',
        edgeTypes: string[],
        nodePropKeys: string[],
        edgePropKeys: string[],
        started: number,
    ): Promise<Record<string, unknown> | null> {
        const fromIdx = cache.idToIndex.get(from);
        const toIdx = cache.idToIndex.get(to);
        if (fromIdx === undefined || toIdx === undefined) return null;
        const n = cache.ids.length;
        let allowedTypes: Uint8Array | null = null;
        if (edgeTypes.length) {
            allowedTypes = new Uint8Array(cache.typeNames.length);
            for (const type of edgeTypes) {
                const code = cache.typeCode.get(type);
                if (code !== undefined) allowedTypes[code] = 1;
            }
        }
        const depth = new Int32Array(n);
        depth.fill(-1);
        depth[fromIdx] = 0;
        type ParentStep = { parent: number; src: number; dst: number; type: number };
        const parents: (ParentStep[] | undefined)[] = new Array(n);
        let frontier: number[] = [fromIdx];
        let foundDepth = -1;
        const visit = (
            node: number,
            layer: number,
            next: number[],
            nb: number,
            src: number,
            dst: number,
            type: number,
        ): void => {
            if (allowedTypes && !allowedTypes[type]) return;
            if (depth[nb] === -1) {
                depth[nb] = layer;
                parents[nb] = [{ parent: node, src, dst, type }];
                next.push(nb);
            } else if (depth[nb] === layer) {
                parents[nb]!.push({ parent: node, src, dst, type });
            }
        };
        for (let layer = 1; layer <= maxDepth && frontier.length; layer++) {
            const next: number[] = [];
            for (const node of frontier) {
                if (direction !== 'in') {
                    const start = cache.outStart[node];
                    const end = cache.outStart[node + 1];
                    for (let p = start; p < end; p++) {
                        visit(node, layer, next, cache.outTarget[p], node, cache.outTarget[p], cache.outType[p]);
                    }
                }
                if (direction !== 'out') {
                    const start = cache.inStart[node];
                    const end = cache.inStart[node + 1];
                    for (let p = start; p < end; p++) {
                        const src = cache.inTarget[p];
                        if (direction === 'both' && src === node) continue;
                        visit(node, layer, next, src, src, node, cache.inType[p]);
                    }
                }
            }
            if (!next.length) break;
            if (depth[toIdx] === layer) {
                foundDepth = layer;
                break;
            }
            frontier = next;
        }
        if (foundDepth < 0) {
            return {
                from, to, direction, maxDepth,
                paths: [], nodes: [], edges: [],
                truncated: false,
                elapsedMs: Date.now() - started,
            };
        }
        const paths: { nodes: string[]; edges: { src: string; dst: string; type: string }[]; length: number }[] = [];
        const reconstruct = (
            nodeIdx: number,
            layer: number,
            nodesSuffix: string[],
            edgesSuffix: { src: string; dst: string; type: string }[],
        ): void => {
            if (paths.length >= maxPaths) return;
            if (layer === 0) {
                paths.push({ nodes: [cache.ids[nodeIdx], ...nodesSuffix], edges: edgesSuffix, length: foundDepth });
                return;
            }
            const candidates = parents[nodeIdx] || [];
            for (const step of candidates) {
                reconstruct(
                    step.parent,
                    layer - 1,
                    [cache.ids[nodeIdx], ...nodesSuffix],
                    [{
                        src: cache.ids[step.src],
                        dst: cache.ids[step.dst],
                        type: cache.typeNames[step.type],
                    }, ...edgesSuffix],
                );
                if (paths.length >= maxPaths) return;
            }
        };
        reconstruct(toIdx, foundDepth, [], []);
        const ids = Array.from(new Set(paths.flatMap((item) => item.nodes)));
        const allEdges = paths.flatMap((item) => item.edges);
        return {
            from, to, direction, maxDepth,
            paths,
            nodes: await this.nodeDetails(ids, nodePropKeys),
            edges: await this.edgeDetails(allEdges, edgePropKeys),
            truncated: paths.length >= maxPaths,
            elapsedMs: Date.now() - started,
        };
    }

    private normalizeHopFilters(
        value: unknown,
    ): { nodeFilter: AttrPredicate[]; edgeFilter: AttrPredicate[] }[] {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value)) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'hopFilters 必须是数组（按跳顺序）。');
        }
        if (value.length > KG_LIMITS.pathDepthMax) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.limitExceeded,
                `hopFilters 最多 ${KG_LIMITS.pathDepthMax} 项。`,
            );
        }
        return value.map((item: any, index: number) => ({
            nodeFilter: normalizePredicates(item?.nodeFilter, `hopFilters[${index}].nodeFilter`),
            edgeFilter: normalizePredicates(item?.edgeFilter, `hopFilters[${index}].edgeFilter`),
        }));
    }

    private buildEdgeFilterClause(
        edgeTypes: string[],
        predicates: AttrPredicate[],
        alias: string,
        params: SqlParam[],
    ): string {
        let sql = '';
        if (edgeTypes.length) {
            params.push(jsonListParam(edgeTypes));
            sql += ` AND ${alias}.type IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`;
        }
        const attrSql = buildAttrPredicateSql(predicates, alias, params);
        if (attrSql) sql += ` AND (${attrSql})`;
        return sql;
    }

    private buildNodeFilterClause(
        predicates: AttrPredicate[],
        alias: string,
        params: SqlParam[],
    ): string {
        const sql = buildAttrPredicateSql(predicates, alias, params);
        return sql ? ` AND (${sql})` : '';
    }

    // ─── 分析算法 ──────────────────────────────────────────

    public async analyze(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const algorithm = String(payload.algorithm || '').trim().toLowerCase();
        const topN = clampInt(
            payload.topN,
            1,
            KG_LIMITS.analysisTopMax,
            KG_LIMITS.analysisTopDefault,
        );
        const iterations = clampInt(
            payload.iterations,
            1,
            KG_LIMITS.iterationsMax,
            KG_LIMITS.iterationsDefault,
        );
        const persist = payload.persist === true;

        switch (algorithm) {
            case 'summary': return await this.analyzeSummary(topN);
            case 'degree': return await this.analyzeDegree(topN, persist);
            case 'pagerank': return await this.analyzePageRank(topN, iterations, persist, payload);
            case 'components': return await this.analyzeComponents(topN, iterations, persist);
            case 'communities': return await this.analyzeCommunities(topN, iterations, persist);
            default:
                throw new DuckDbToolError(
                    DUCKDB_ERROR_CODES.invalidRequest,
                    'algorithm 只支持 summary / degree / pagerank / components / communities。',
                );
        }
    }

    private async analyzeSummary(topN: number): Promise<Record<string, unknown>> {
        const overview = await this.rows(
            `SELECT (SELECT count(*)::BIGINT FROM kg_nodes) AS nodes,
                    (SELECT count(*)::BIGINT FROM kg_edges) AS edges,
                    (SELECT count(*)::BIGINT FROM (
                        SELECT src AS id FROM kg_edges UNION SELECT dst FROM kg_edges
                    )) AS active_nodes`,
        );
        const nodeTypes = await this.rows(
            `SELECT type, count(*)::BIGINT AS count FROM kg_nodes
             GROUP BY type ORDER BY count DESC, type LIMIT ?`,
            [topN],
        );
        const edgeTypes = await this.rows(
            `SELECT type, count(*)::BIGINT AS count FROM kg_edges
             GROUP BY type ORDER BY count DESC, type LIMIT ?`,
            [topN],
        );
        const nodes = Number(overview[0]?.nodes ?? 0);
        const edges = Number(overview[0]?.edges ?? 0);
        const activeNodes = Number(overview[0]?.active_nodes ?? 0);
        return {
            nodes,
            edges,
            activeNodes,
            isolatedNodes: Math.max(0, nodes - activeNodes),
            avgDegree: nodes > 0 ? (2 * edges) / nodes : 0,
            nodeTypes,
            edgeTypes,
            stats: await this.stats(),
        };
    }

    private async analyzeDegree(topN: number, persist: boolean): Promise<Record<string, unknown>> {
        const started = Date.now();
        const rows = await this.rows(
            `WITH deg AS (
                SELECT src AS id, count(*)::BIGINT AS out_degree, 0::BIGINT AS in_degree
                FROM kg_edges GROUP BY src
                UNION ALL
                SELECT dst, 0::BIGINT, count(*)::BIGINT FROM kg_edges GROUP BY dst
             )
             SELECT n.id, n.type, n.name,
                    sum(deg.out_degree)::BIGINT AS out_degree,
                    sum(deg.in_degree)::BIGINT AS in_degree,
                    (sum(deg.out_degree) + sum(deg.in_degree))::BIGINT AS degree
             FROM kg_nodes n JOIN deg ON deg.id = n.id
             GROUP BY n.id, n.type, n.name
             ORDER BY degree DESC, n.id
             LIMIT ?`,
            [topN],
        );
        if (persist) {
            const all = await this.rows(
                `WITH deg AS (
                    SELECT src AS id, count(*)::BIGINT AS out_degree, 0::BIGINT AS in_degree
                    FROM kg_edges GROUP BY src
                    UNION ALL
                    SELECT dst, 0::BIGINT, count(*)::BIGINT FROM kg_edges GROUP BY dst
                 )
                 SELECT id, (sum(out_degree) + sum(in_degree))::DOUBLE AS value
                 FROM deg GROUP BY id`,
            );
            await this.persistMetric(
                'degree',
                all.map((row: any) => ({ id: String(row.id), value: Number(row.value) || 0 })),
            );
        }
        return { algorithm: 'degree', top: rows, persisted: persist, elapsedMs: Date.now() - started };
    }

    private invalidateGraphCache(): void {
        this.graphCache = null;
        this.graphCacheOversized = false;
        this.validationChecksCache = null;
    }

    private invalidateMetadataCaches(): void {
        this.attrDefsCache = null;
        this.vocabDefsCache = null;
        this.semanticRulesCache = null;
        this.validationChecksCache = null;
    }

    /**
     * 分析算法（连通分量 / 社区 / PageRank）在 20k 节点 / 100k 边上反复做全表 join，
     * 字符串 ID 的哈希与排序成本远高于紧凑数组。这里按需构建一次 CSR 邻接缓存，
     * 让后续多轮迭代在 JS 紧凑整数数组上完成；写入图谱时失效。
     */
    private async ensureGraphCache(): Promise<CachedGraph | null> {
        if (this.graphCache) return this.graphCache;
        if (this.graphCacheOversized) return null;
        this.requireConnection();
        const counts = await this.rows(
            `SELECT (SELECT count(*)::BIGINT FROM kg_nodes) AS nodes,
                    (SELECT count(*)::BIGINT FROM kg_edges) AS edges`,
        );
        const nodeCount = Number(counts[0]?.nodes ?? 0);
        const edgeCount = Number(counts[0]?.edges ?? 0);
        if (nodeCount > 200_000 || edgeCount > 2_000_000) {
            this.graphCacheOversized = true;
            return null;
        }
        try {
            const idRows = await this.rows(
                `SELECT to_json(list(id)) AS j FROM (SELECT id FROM kg_nodes ORDER BY id) t`,
            );
            const rawIds = idRows[0]?.j;
            const parsedIds = typeof rawIds === 'string' && rawIds ? JSON.parse(rawIds) : [];
            const ids: string[] = Array.isArray(parsedIds) ? parsedIds.map((value: unknown) => String(value)) : [];
            const n = ids.length;
            const idToIndex = new Map<string, number>();
            for (let i = 0; i < n; i++) idToIndex.set(ids[i], i);

            const adjRows = await this.rows(
                `WITH ids AS (
                    SELECT id, (row_number() OVER (ORDER BY id) - 1)::INTEGER AS nid FROM kg_nodes
                 )
                 SELECT to_json(list(x)) AS j FROM (
                    SELECT a.nid AS s, list(b.nid) AS d, list(e.type) AS t
                    FROM kg_edges e
                    JOIN ids a ON a.id = e.src
                    JOIN ids b ON b.id = e.dst
                    GROUP BY a.nid
                 ) x`,
            );
            const rawAdj = adjRows[0]?.j;
            const parsedAdj = typeof rawAdj === 'string' && rawAdj ? JSON.parse(rawAdj) : [];
            const adj: { s: number; d: number[]; t: string[] }[] = Array.isArray(parsedAdj) ? parsedAdj : [];

            const outCount = new Int32Array(n);
            const inCount = new Int32Array(n);
            let validEdges = 0;
            for (const row of adj) {
                const deg = Array.isArray(row.d) ? row.d.length : 0;
                outCount[row.s] += deg;
                for (let i = 0; i < deg; i++) inCount[row.d[i]]++;
                validEdges += deg;
            }
            const outStart = new Int32Array(n + 1);
            const inStart = new Int32Array(n + 1);
            for (let i = 0; i < n; i++) {
                outStart[i + 1] = outStart[i] + outCount[i];
                inStart[i + 1] = inStart[i] + inCount[i];
            }
            const outTarget = new Int32Array(validEdges);
            const outType = new Int32Array(validEdges);
            const inTarget = new Int32Array(validEdges);
            const inType = new Int32Array(validEdges);
            const outPos = outStart.slice(0, n);
            const inPos = inStart.slice(0, n);
            const typeCode = new Map<string, number>();
            for (const row of adj) {
                const src = row.s;
                const dArr = row.d || [];
                const tArr = row.t || [];
                for (let i = 0; i < dArr.length; i++) {
                    const dst = dArr[i];
                    const type = String(tArr[i] ?? '');
                    let code = typeCode.get(type);
                    if (code === undefined) {
                        code = typeCode.size;
                        typeCode.set(type, code);
                    }
                    const op = outPos[src]++;
                    outTarget[op] = dst;
                    outType[op] = code;
                    const ip = inPos[dst]++;
                    inTarget[ip] = src;
                    inType[ip] = code;
                }
            }
            const undirStart = new Int32Array(n + 1);
            for (let i = 0; i < n; i++) undirStart[i + 1] = undirStart[i] + outCount[i] + inCount[i];
            const undirTarget = new Int32Array(validEdges * 2);
            const undirPos = undirStart.slice(0, n);
            for (let s = 0; s < n; s++) {
                for (let p = outStart[s]; p < outStart[s + 1]; p++) undirTarget[undirPos[s]++] = outTarget[p];
                for (let p = inStart[s]; p < inStart[s + 1]; p++) undirTarget[undirPos[s]++] = inTarget[p];
            }
            const typeNames = Array.from(typeCode.entries())
                .sort((a, b) => a[1] - b[1])
                .map(([name]) => name);
            const cache: CachedGraph = {
                ids,
                idToIndex,
                typeCode,
                typeNames,
                outStart,
                outTarget,
                outType,
                inStart,
                inTarget,
                inType,
                undirStart,
                undirTarget,
                edgeCount: validEdges,
                hasOrphanEdges: validEdges !== edgeCount,
            };
            this.graphCache = cache;
            return cache;
        } catch (error) {
            this.log('warn', `build graph cache failed, falling back to SQL: ${(error as Error).message}`);
            return null;
        }
    }

    private async analyzePageRank(
        topN: number,
        iterations: number,
        persist: boolean,
        payload: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const damping = Math.min(0.99, Math.max(0.1, Number(payload.damping) || 0.85));
        const tolerance = Math.min(1, Math.max(1e-12, Number(payload.tolerance) || 1e-6));
        const started = Date.now();
        if (this.graphCache && !this.graphCache.hasOrphanEdges) {
            return await this.analyzePageRankCached(
                this.graphCache, topN, iterations, persist, damping, tolerance, started,
            );
        }
        const nodeCount = Number(await this.scalar('SELECT count(*)::BIGINT AS c FROM kg_nodes') || 0);
        if (nodeCount === 0) {
            return { algorithm: 'pagerank', top: [], iterations: 0, converged: true, elapsedMs: 0 };
        }

        // 出度全程不变：直接作为列放进当前迭代表，省掉每轮与出度表的一次 join。
        await con.run(
            `CREATE OR REPLACE TEMP TABLE kg_pr AS
             SELECT n.id, 1.0::DOUBLE / ${nodeCount} AS value, COALESCE(d.c, 0)::DOUBLE AS deg
             FROM kg_nodes n
             LEFT JOIN (SELECT src AS id, count(*)::DOUBLE AS c FROM kg_edges GROUP BY src) d
               ON d.id = n.id`,
        );

        let completed = 0;
        let converged = false;
        let maxDelta = Number.POSITIVE_INFINITY;
        let current = 'kg_pr';
        let next = 'kg_pr_next';
        try {
            for (let i = 0; i < iterations; i++) {
                await con.run(
                    `CREATE OR REPLACE TEMP TABLE ${next} AS
                     WITH dangling AS (
                        SELECT COALESCE(sum(value), 0)::DOUBLE AS s
                        FROM ${current} WHERE deg = 0
                     ),
                     contrib AS (
                        SELECT e.dst AS id, sum(p.value / p.deg)::DOUBLE AS s
                        FROM kg_edges e
                        JOIN ${current} p ON p.id = e.src
                        WHERE p.deg > 0
                        GROUP BY e.dst
                     ),
                     vals AS (
                        SELECT p.id, p.deg, p.value AS old_value,
                               (1.0 - ${damping}) / ${nodeCount}
                               + ${damping} * (COALESCE(c.s, 0) + (SELECT s FROM dangling) / ${nodeCount}) AS value
                        FROM ${current} p LEFT JOIN contrib c ON c.id = p.id
                     )
                     SELECT id, value, deg, abs(value - old_value) AS delta FROM vals`,
                );
                maxDelta = Number(await this.scalar(
                    `SELECT COALESCE(max(delta), 0)::DOUBLE AS d FROM ${next}`,
                ) || 0);
                completed = i + 1;
                if (maxDelta <= tolerance) converged = true;
                [current, next] = [next, current];
                if (converged) break;
            }

            const top = await this.rows(
                `SELECT p.id, n.type, n.name, round(p.value, 10) AS score
                 FROM ${current} p LEFT JOIN kg_nodes n ON n.id = p.id
                 ORDER BY p.value DESC, p.id LIMIT ?`,
                [topN],
            );
            if (persist) {
                const all = await this.rows(`SELECT id, value FROM ${current}`);
                await this.persistMetric(
                    'pagerank',
                    all.map((row: any) => ({ id: String(row.id), value: Number(row.value) || 0 })),
                );
            }
            return {
                algorithm: 'pagerank',
                top,
                iterations: completed,
                converged,
                maxDelta,
                damping,
                persisted: persist,
                elapsedMs: Date.now() - started,
            };
        } finally {
            await con.run('DROP TABLE IF EXISTS kg_pr').catch(() => undefined);
            await con.run('DROP TABLE IF EXISTS kg_pr_next').catch(() => undefined);
        }
    }

    private async analyzePageRankCached(
        cache: CachedGraph,
        topN: number,
        iterations: number,
        persist: boolean,
        damping: number,
        tolerance: number,
        started: number,
    ): Promise<Record<string, unknown>> {
        const n = cache.ids.length;
        if (n === 0) {
            return { algorithm: 'pagerank', top: [], iterations: 0, converged: true, elapsedMs: 0 };
        }
        let rank = new Float64Array(n);
        let next = new Float64Array(n);
        const initial = 1 / n;
        for (let i = 0; i < n; i++) rank[i] = initial;
        const base = (1 - damping) / n;
        let completed = 0;
        let converged = false;
        let maxDelta = Number.POSITIVE_INFINITY;
        for (let round = 0; round < iterations; round++) {
            let dangling = 0;
            for (let node = 0; node < n; node++) {
                if (cache.outStart[node] === cache.outStart[node + 1]) dangling += rank[node];
            }
            next.fill(base + damping * dangling / n);
            for (let node = 0; node < n; node++) {
                const start = cache.outStart[node];
                const end = cache.outStart[node + 1];
                const deg = end - start;
                if (deg === 0) continue;
                const share = damping * rank[node] / deg;
                for (let p = start; p < end; p++) next[cache.outTarget[p]] += share;
            }
            maxDelta = 0;
            for (let i = 0; i < n; i++) {
                const delta = Math.abs(next[i] - rank[i]);
                if (delta > maxDelta) maxDelta = delta;
            }
            const swap = rank;
            rank = next;
            next = swap;
            completed = round + 1;
            if (maxDelta <= tolerance) {
                converged = true;
                break;
            }
        }
        const order = Array.from({ length: n }, (_, index) => index);
        order.sort((a, b) => (rank[b] - rank[a]) || (a - b));
        const topIndices = order.slice(0, topN);
        const detailRows = await this.nodeDetails(topIndices.map((index) => cache.ids[index]), []);
        const detailById = new Map(detailRows.map((row: any) => [String(row.id), row]));
        const top = topIndices.map((index) => {
            const id = cache.ids[index];
            const detail: any = detailById.get(id) || {};
            return {
                id,
                type: detail.type ?? null,
                name: detail.name ?? null,
                score: Math.round(rank[index] * 1e10) / 1e10,
            };
        });
        if (persist) {
            const entries = new Array<{ id: string; value: number }>(n);
            for (let i = 0; i < n; i++) entries[i] = { id: cache.ids[i], value: rank[i] };
            await this.persistMetric('pagerank', entries);
        }
        return {
            algorithm: 'pagerank',
            top,
            iterations: completed,
            converged,
            maxDelta,
            damping,
            persisted: persist,
            elapsedMs: Date.now() - started,
        };
    }

    private async analyzeComponents(
        topN: number,
        iterations: number,
        persist: boolean,
    ): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const started = Date.now();
        const cache = await this.ensureGraphCache();
        if (cache) {
            return await this.analyzeComponentsCached(cache, topN, iterations, persist, started);
        }
        const nodeCount = Number(await this.scalar('SELECT count(*)::BIGINT AS c FROM kg_nodes') || 0);
        if (nodeCount === 0) {
            return { algorithm: 'components', components: 0, top: [], iterations: 0, elapsedMs: 0 };
        }
        await con.run(
            'CREATE OR REPLACE TEMP TABLE kg_comp AS SELECT id, id AS label FROM kg_nodes',
        );
        let completed = 0;
        let changed = 0;
        try {
            for (let i = 0; i < iterations; i++) {
                // 同步一轮标签传播：直接 UPDATE 临时表（子查询按语句前快照计算），
                // rowsChanged 就是收敛计数，省掉旧实现的「建 next 表 + 计数 + 整表复制」三重开销。
                const update = await con.run(
                    `UPDATE kg_comp c SET label = m.label
                     FROM (
                        WITH nb AS (
                            SELECT e.src AS id, c2.label AS label
                            FROM kg_edges e JOIN kg_comp c2 ON c2.id = e.dst
                            UNION ALL
                            SELECT e.dst AS id, c2.label AS label
                            FROM kg_edges e JOIN kg_comp c2 ON c2.id = e.src
                        )
                        SELECT id, min(label) AS label FROM nb GROUP BY id
                     ) m
                     WHERE c.id = m.id AND m.label < c.label`,
                );
                changed = Number(update.rowsChanged || 0);
                completed = i + 1;
                if (changed === 0) break;
            }
            const top = await this.rows(
                `SELECT label AS component_id, count(*)::BIGINT AS size
                 FROM kg_comp GROUP BY label ORDER BY size DESC, label LIMIT ?`,
                [topN],
            );
            const componentCount = Number(await this.scalar(
                'SELECT count(DISTINCT label)::BIGINT AS c FROM kg_comp',
            ) || 0);
            if (persist) {
                const all = await this.rows('SELECT id, label FROM kg_comp');
                await this.persistMetric(
                    'component',
                    all.map((row: any) => ({ id: String(row.id), label: String(row.label) })),
                );
            }
            return {
                algorithm: 'components',
                components: componentCount,
                top,
                iterations: completed,
                converged: changed === 0,
                persisted: persist,
                elapsedMs: Date.now() - started,
            };
        } finally {
            await con.run('DROP TABLE IF EXISTS kg_comp').catch(() => undefined);
        }
    }

    private async analyzeCommunities(
        topN: number,
        iterations: number,
        persist: boolean,
    ): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const started = Date.now();
        const cache = await this.ensureGraphCache();
        if (cache) {
            return await this.analyzeCommunitiesCached(cache, topN, iterations, persist, started);
        }
        const nodeCount = Number(await this.scalar('SELECT count(*)::BIGINT AS c FROM kg_nodes') || 0);
        if (nodeCount === 0) {
            return { algorithm: 'communities', communities: 0, top: [], iterations: 0, elapsedMs: 0 };
        }
        await con.run(
            'CREATE OR REPLACE TEMP TABLE kg_comm AS SELECT id, id AS label FROM kg_nodes',
        );
        let completed = 0;
        let changed = 0;
        try {
            for (let i = 0; i < iterations; i++) {
                const update = await con.run(
                    `UPDATE kg_comm c SET label = m.label
                     FROM (
                        WITH nb AS (
                            SELECT e.src AS id, c2.label AS label
                            FROM kg_edges e JOIN kg_comm c2 ON c2.id = e.dst
                            UNION ALL
                            SELECT e.dst AS id, c2.label AS label
                            FROM kg_edges e JOIN kg_comm c2 ON c2.id = e.src
                        ),
                        cnt AS (
                            SELECT id, label, count(*)::BIGINT AS weight,
                                   row_number() OVER (PARTITION BY id ORDER BY count(*) DESC, label) AS rn
                            FROM nb GROUP BY id, label
                        )
                        SELECT id, label FROM cnt WHERE rn = 1
                     ) m
                     WHERE c.id = m.id AND m.label <> c.label`,
                );
                changed = Number(update.rowsChanged || 0);
                completed = i + 1;
                if (changed === 0) break;
            }
            const top = await this.rows(
                `SELECT label AS community_id, count(*)::BIGINT AS size
                 FROM kg_comm GROUP BY label ORDER BY size DESC, label LIMIT ?`,
                [topN],
            );
            const communityCount = Number(await this.scalar(
                'SELECT count(DISTINCT label)::BIGINT AS c FROM kg_comm',
            ) || 0);
            if (persist) {
                const all = await this.rows('SELECT id, label FROM kg_comm');
                await this.persistMetric(
                    'community',
                    all.map((row: any) => ({ id: String(row.id), label: String(row.label) })),
                );
            }
            return {
                algorithm: 'communities',
                communities: communityCount,
                top,
                iterations: completed,
                converged: changed === 0,
                persisted: persist,
                elapsedMs: Date.now() - started,
            };
        } finally {
            await con.run('DROP TABLE IF EXISTS kg_comm').catch(() => undefined);
        }
    }

    private async analyzeComponentsCached(
        cache: CachedGraph,
        topN: number,
        iterations: number,
        persist: boolean,
        started: number,
    ): Promise<Record<string, unknown>> {
        const n = cache.ids.length;
        if (n === 0) {
            return { algorithm: 'components', components: 0, top: [], iterations: 0, elapsedMs: 0 };
        }
        let labels = new Int32Array(n);
        for (let i = 0; i < n; i++) labels[i] = i;
        let next = new Int32Array(n);
        let completed = 0;
        let changed = 0;
        for (let round = 0; round < iterations; round++) {
            completed = round + 1;
            next.set(labels);
            changed = 0;
            for (let node = 0; node < n; node++) {
                let best = labels[node];
                const end = cache.undirStart[node + 1];
                for (let p = cache.undirStart[node]; p < end; p++) {
                    const candidate = labels[cache.undirTarget[p]];
                    if (candidate < best) best = candidate;
                }
                if (best !== labels[node]) {
                    next[node] = best;
                    changed++;
                }
            }
            const swap = labels;
            labels = next;
            next = swap;
            if (changed === 0) break;
        }
        const sizes = new Int32Array(n);
        let componentCount = 0;
        for (let i = 0; i < n; i++) {
            const label = labels[i];
            if (sizes[label] === 0) componentCount++;
            sizes[label]++;
        }
        const ranked: { label: number; size: number }[] = [];
        for (let label = 0; label < n; label++) {
            if (sizes[label] > 0) ranked.push({ label, size: sizes[label] });
        }
        ranked.sort((a, b) => (b.size - a.size) || (a.label - b.label));
        const top = ranked.slice(0, topN).map((item) => ({
            component_id: cache.ids[item.label],
            size: String(item.size),
        }));
        if (persist) {
            const entries = new Array<{ id: string; label: string }>(n);
            for (let i = 0; i < n; i++) {
                entries[i] = { id: cache.ids[i], label: cache.ids[labels[i]] };
            }
            await this.persistMetric('component', entries);
        }
        return {
            algorithm: 'components',
            components: componentCount,
            top,
            iterations: completed,
            converged: changed === 0,
            persisted: persist,
            elapsedMs: Date.now() - started,
        };
    }

    private async analyzeCommunitiesCached(
        cache: CachedGraph,
        topN: number,
        iterations: number,
        persist: boolean,
        started: number,
    ): Promise<Record<string, unknown>> {
        const n = cache.ids.length;
        if (n === 0) {
            return { algorithm: 'communities', communities: 0, top: [], iterations: 0, elapsedMs: 0 };
        }
        let labels = new Int32Array(n);
        for (let i = 0; i < n; i++) labels[i] = i;
        let next = new Int32Array(n);
        const stamp = new Int32Array(n);
        const counts = new Int32Array(n);
        let completed = 0;
        let changed = 0;
        for (let round = 0; round < iterations; round++) {
            completed = round + 1;
            next.set(labels);
            changed = 0;
            for (let node = 0; node < n; node++) {
                const mark = node + 1;
                let bestLabel = -1;
                let bestCount = 0;
                const end = cache.undirStart[node + 1];
                for (let p = cache.undirStart[node]; p < end; p++) {
                    const label = labels[cache.undirTarget[p]];
                    let count: number;
                    if (stamp[label] !== mark) {
                        stamp[label] = mark;
                        counts[label] = 1;
                        count = 1;
                    } else {
                        count = ++counts[label];
                    }
                    if (count > bestCount || (count === bestCount && (bestLabel < 0 || label < bestLabel))) {
                        bestCount = count;
                        bestLabel = label;
                    }
                }
                if (bestLabel >= 0 && bestLabel !== labels[node]) {
                    next[node] = bestLabel;
                    changed++;
                }
            }
            const swap = labels;
            labels = next;
            next = swap;
            if (changed === 0) break;
        }
        const sizes = new Int32Array(n);
        let communityCount = 0;
        for (let i = 0; i < n; i++) {
            const label = labels[i];
            if (sizes[label] === 0) communityCount++;
            sizes[label]++;
        }
        const ranked: { label: number; size: number }[] = [];
        for (let label = 0; label < n; label++) {
            if (sizes[label] > 0) ranked.push({ label, size: sizes[label] });
        }
        ranked.sort((a, b) => (b.size - a.size) || (a.label - b.label));
        const top = ranked.slice(0, topN).map((item) => ({
            community_id: cache.ids[item.label],
            size: String(item.size),
        }));
        if (persist) {
            const entries = new Array<{ id: string; label: string }>(n);
            for (let i = 0; i < n; i++) {
                entries[i] = { id: cache.ids[i], label: cache.ids[labels[i]] };
            }
            await this.persistMetric('community', entries);
        }
        return {
            algorithm: 'communities',
            communities: communityCount,
            top,
            iterations: completed,
            converged: changed === 0,
            persisted: persist,
            elapsedMs: Date.now() - started,
        };
    }

    private async persistMetric(
        metric: string,
        entries: { id: string; value?: number; label?: string }[],
    ): Promise<void> {
        const con = this.requireConnection();
        await con.run('BEGIN TRANSACTION');
        try {
            await con.run('DELETE FROM kg_metrics WHERE metric = ?', [metric]);
            for (let i = 0; i < entries.length; i += KG_LIMITS.upsertChunkSize) {
                const chunk = entries.slice(i, i + KG_LIMITS.upsertChunkSize);
                await con.run(
                    `INSERT INTO kg_metrics (node_id, metric, value, label)
                     SELECT json_extract_string(j.value, '$.id'), ?,
                            CAST(json_extract_string(j.value, '$.value') AS DOUBLE),
                            json_extract_string(j.value, '$.label')
                     FROM json_each(?::JSON) AS j`,
                    [metric, JSON.stringify(chunk)],
                );
            }
            await con.run('COMMIT');
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }

    // ─── 属性规范与索引 ────────────────────────────────────

    private async loadAttrDefs(scope?: AttrScope): Promise<AttributeDefinition[]> {
        if (!this.attrDefsCache) {
            const columns = 'scope, key, value_type, description, required, indexed, enum_values, domain, unique_value, identity';
            const rows = await this.rows(
                `SELECT ${columns} FROM kg_attr_defs ORDER BY scope, key`,
            );
            this.attrDefsCache = rows.map((row: any) => ({
                scope: String(row.scope) as AttrScope,
                key: String(row.key),
                value_type: String(row.value_type) as AttrType,
                description: row.description == null ? null : String(row.description),
                required: Boolean(row.required),
                indexed: Boolean(row.indexed),
                unique_value: Boolean(row.unique_value),
                identity: Boolean(row.identity),
                domain: row.domain == null
                    ? null
                    : (typeof row.domain === 'string' ? JSON.parse(row.domain) : row.domain) as string[],
                enum_values: row.enum_values == null
                    ? null
                    : (typeof row.enum_values === 'string'
                        ? JSON.parse(row.enum_values)
                        : row.enum_values) as string[],
            }));
        }
        return scope
            ? this.attrDefsCache.filter((def) => def.scope === scope)
            : this.attrDefsCache;
    }

    private attrIndexExpressions(def: AttributeDefinition): { text: string; num: string; present: string } {
        const path = `'$."${def.key}"'`;
        const text = `json_extract_string(props, ${path})`;
        switch (def.value_type) {
            case 'number':
                return {
                    text,
                    num: `TRY_CAST(${text} AS DOUBLE)`,
                    present: `TRY_CAST(${text} AS DOUBLE) IS NOT NULL`,
                };
            case 'boolean':
                return {
                    text: `lower(${text})`,
                    num: `CASE lower(${text}) WHEN 'true' THEN 1.0 WHEN 'false' THEN 0.0 END`,
                    present: `lower(${text}) IN ('true', 'false')`,
                };
            case 'date':
                return {
                    text,
                    num: `epoch_ms(TRY_CAST(${text} AS TIMESTAMP))`,
                    present: `TRY_CAST(${text} AS TIMESTAMP) IS NOT NULL`,
                };
            default:
                return { text, num: 'NULL::DOUBLE', present: `${text} IS NOT NULL` };
        }
    }

    private attrIndexTable(scope: AttrScope): string {
        return scope === 'node' ? 'kg_node_props' : 'kg_edge_props';
    }

    /**
     * 整表重建某 scope 的属性索引。
     *
     * 逐 key `DELETE + INSERT` 会在带主键/二级索引的表上产生海量行级墓碑，commit 时
     * 触发全库 checkpoint（百万级实测单属性 20s+）。这里改为「删表 → 建表 → 单次
     * 批量 INSERT」，只写一次、无墓碑，百万级可降到秒级。
     */
    private async rebuildScopeIndex(scope: AttrScope): Promise<number> {
        const con = this.requireConnection();
        const defs = (await this.loadAttrDefs(scope))
            .filter((def) => def.indexed && def.value_type !== 'json');
        const table = this.attrIndexTable(scope);
        const ddl = scope === 'node' ? NODE_PROPS_DDL : EDGE_PROPS_DDL;
        const indexDdl = scope === 'node'
            ? [
                'CREATE INDEX IF NOT EXISTS idx_kg_node_props_text ON kg_node_props(key, val_text)',
                'CREATE INDEX IF NOT EXISTS idx_kg_node_props_num ON kg_node_props(key, val_num)',
            ]
            : [
                'CREATE INDEX IF NOT EXISTS idx_kg_edge_props_text ON kg_edge_props(key, val_text)',
                'CREATE INDEX IF NOT EXISTS idx_kg_edge_props_num ON kg_edge_props(key, val_num)',
            ];
        const selects = defs.map((def) => {
            const expressions = this.attrIndexExpressions(def);
            const keyLiteral = `'${this.escapeLiteral(def.key)}'`;
            return scope === 'node'
                ? `SELECT id AS node_id, ${keyLiteral} AS key, ${expressions.text} AS val_text,
                          ${expressions.num} AS val_num FROM kg_nodes WHERE ${expressions.present}`
                : `SELECT src, dst, type, ${keyLiteral} AS key, ${expressions.text} AS val_text,
                          ${expressions.num} AS val_num FROM kg_edges WHERE ${expressions.present}`;
        });

        await con.run('BEGIN TRANSACTION');
        try {
            await con.run(`DROP TABLE IF EXISTS ${table}`);
            await con.run(ddl);
            for (const ddlIndex of indexDdl) await con.run(ddlIndex);
            let rows = 0;
            if (selects.length) {
                rows = (await con.run(
                    `INSERT INTO ${table} ${selects.join(' UNION ALL ')}`,
                )).rowsChanged;
            }
            await con.run('COMMIT');
            return rows;
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }

    public async defineAttribute(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const scope = assertAttrScope(payload.scope);
        const key = assertAttrKey(payload.key);
        const existing = (await this.loadAttrDefs(scope)).find((item) => item.key === key);

        const valueType = assertAttrType(
            payload.type ?? payload.value_type ?? existing?.value_type,
        );
        const uniqueValue = payload.unique === undefined
            ? Boolean(existing?.unique_value)
            : payload.unique === true;
        const identity = payload.identity === undefined
            ? Boolean(existing?.identity)
            : payload.identity === true;
        if (identity && scope !== 'node') {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                '只有节点属性可声明 identity（实体自然键）；关系唯一性由 (src,dst,type) 主键保证。',
            );
        }
        const indexedRequested = payload.indexed === undefined
            ? Boolean(existing?.indexed)
            : payload.indexed === true;
        // 唯一性/身份键必须可检索，否则无法在写入时校验。
        const indexed = indexedRequested || uniqueValue || identity;
        if (indexed && valueType === 'json') {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'json 类型属性不支持索引；如需检索请改用 string/number/boolean/date。',
            );
        }
        const required = payload.required === undefined
            ? Boolean(existing?.required)
            : payload.required === true;
        const description = payload.description === undefined
            ? (existing?.description ?? null)
            : (payload.description == null ? null : String(payload.description).slice(0, 500));
        const enumValues = payload.enum === undefined
            ? (existing && existing.value_type === valueType ? existing.enum_values ?? null : null)
            : this.normalizeEnumValues(payload.enum, valueType);
        const domain = payload.domain === undefined
            ? (existing?.domain ?? null)
            : normalizeTypeList(payload.domain, 'domain');

        if (existing && existing.value_type !== valueType && payload.confirm !== true) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                `属性 ${scope}.${key} 已定义为 ${existing.value_type}，改为 ${valueType} 会破坏既有数据；确认请传 confirm:true。`,
            );
        }
        const uniqueChanged = Boolean(existing) && Boolean(existing?.unique_value) !== uniqueValue;
        const identityChanged = Boolean(existing) && Boolean(existing?.identity) !== identity;
        if ((uniqueChanged || identityChanged) && payload.confirm !== true) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                `变更 ${scope}.${key} 的唯一性/身份键会影响既有数据语义；确认请传 confirm:true。`,
            );
        }

        await con.run('BEGIN TRANSACTION');
        try {
            await con.run(
                `INSERT INTO kg_attr_defs
                    (scope, key, value_type, description, required, indexed, enum_values, domain, unique_value, identity)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (scope, key) DO UPDATE SET
                    value_type = excluded.value_type,
                    description = excluded.description,
                    required = excluded.required,
                    indexed = excluded.indexed,
                    enum_values = excluded.enum_values,
                    domain = excluded.domain,
                    unique_value = excluded.unique_value,
                    identity = excluded.identity,
                    updated_at = now()`,
                [
                    scope, key, valueType, description, required, indexed,
                    enumValues ? JSON.stringify(enumValues) : null,
                    domain ? JSON.stringify(domain) : null,
                    uniqueValue, identity,
                ],
            );
            await con.run('COMMIT');
            this.invalidateMetadataCaches();
            const needIndexRebuild = !existing
                || Boolean(existing.indexed) !== indexed
                || existing.value_type !== valueType;
            const indexRows = needIndexRebuild
                ? await this.rebuildScopeIndex(scope)
                : Number(await this.scalar(
                    `SELECT count(*)::BIGINT AS c FROM ${this.attrIndexTable(scope)} WHERE key = ?`,
                    [key],
                ) || 0);
            const needIdentityRebuild = scope === 'node'
                && (identityChanged || (!existing && identity) || (Boolean(existing) && existing!.value_type !== valueType));
            const identityRows = needIdentityRebuild ? await this.rebuildIdentityIndex() : 0;
            return {
                scope, key, type: valueType, required, indexed, unique: uniqueValue, identity,
                domain,
                enumValues,
                indexRows,
                indexRebuilt: needIndexRebuild,
                identityRows,
                indexedRows: indexRows,
                typeChanged: Boolean(existing && existing.value_type !== valueType),
            };
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }

    public async listAttributes(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const scopeParam = String(payload.scope || 'all').toLowerCase();
        const scope = scopeParam === 'all' ? undefined : assertAttrScope(scopeParam);
        const includeStats = payload.includeStats === true;
        const topValues = clampInt(payload.topValues, 0, 10, 0);
        const defs = await this.loadAttrDefs(scope);

        const indexCounts = await this.rows(
            `SELECT 'node' AS scope, key, count(*)::BIGINT AS c FROM kg_node_props GROUP BY key
             UNION ALL
             SELECT 'edge', key, count(*)::BIGINT AS c FROM kg_edge_props GROUP BY key`,
        );
        const countMap = new Map<string, number>(
            indexCounts.map((row: any) => [`${row.scope}:${row.key}`, Number(row.c)]),
        );

        const stats = new Map<string, Record<string, unknown>>();
        if (includeStats) {
            for (const currentScope of ['node', 'edge'] as AttrScope[]) {
                const scopeDefs = defs.filter((def) => def.scope === currentScope);
                if (!scopeDefs.length) continue;
                const selects = scopeDefs.map((def, index) => {
                    const path = `'$."${def.key}"'`;
                    return `count(json_extract_string(props, ${path})) AS p${index},
                            approx_count_distinct(json_extract_string(props, ${path})) AS d${index}`;
                });
                const table = currentScope === 'node' ? 'kg_nodes' : 'kg_edges';
                const row = (await this.rows(
                    `SELECT count(*)::BIGINT AS total, ${selects.join(', ')} FROM ${table}`,
                ))[0] as any;
                scopeDefs.forEach((def, index) => {
                    stats.set(`${def.scope}:${def.key}`, {
                        totalRows: Number(row.total),
                        presentRows: Number(row[`p${index}`]),
                        distinctValues: Number(row[`d${index}`]),
                    });
                });
            }
        }

        if (topValues > 0) {
            for (const def of defs.slice(0, 10)) {
                const path = `'$."${def.key}"'`;
                const table = def.scope === 'node' ? 'kg_nodes' : 'kg_edges';
                const rows = await this.rows(
                    `SELECT json_extract_string(props, ${path}) AS value, count(*)::BIGINT AS count
                     FROM ${table}
                     WHERE json_extract_string(props, ${path}) IS NOT NULL
                     GROUP BY value ORDER BY count DESC, value LIMIT ?`,
                    [topValues],
                );
                const entry = stats.get(`${def.scope}:${def.key}`) || {};
                entry.topValues = rows;
                stats.set(`${def.scope}:${def.key}`, entry);
            }
        }

        return {
            definitions: defs.map((def) => ({
                ...def,
                indexRows: countMap.get(`${def.scope}:${def.key}`) || 0,
                ...(stats.get(`${def.scope}:${def.key}`) || {}),
            })),
        };
    }

    public async deleteAttribute(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const scope = assertAttrScope(payload.scope);
        const key = assertAttrKey(payload.key);
        const existing = (await this.loadAttrDefs(scope)).some((def) => def.key === key);
        const before = Number(await this.scalar(
            `SELECT count(*)::BIGINT AS c FROM ${this.attrIndexTable(scope)} WHERE key = ?`,
            [key],
        ) || 0);
        await con.run('DELETE FROM kg_attr_defs WHERE scope = ? AND key = ?', [scope, key]);
        this.invalidateMetadataCaches();
        const indexedRows = await this.rebuildScopeIndex(scope);
        return {
            scope,
            key,
            deleted: existing,
            removedIndexRows: existing ? before : 0,
            indexedRows,
            note: '仅删除属性规范与索引；节点/边 props 中的历史值保留。',
        };
    }

    public async rebuildAttributeIndexes(): Promise<Record<string, unknown>> {
        this.validationChecksCache = null;
        const started = Date.now();
        const defs = (await this.loadAttrDefs()).filter((def) => def.indexed);
        let indexedRows = 0;
        for (const scope of ['node', 'edge'] as AttrScope[]) {
            if (!defs.some((def) => def.scope === scope)) {
                // 没有任何索引属性时也要清空历史索引行
                await this.requireConnection().run(`DELETE FROM ${this.attrIndexTable(scope)}`);
                continue;
            }
            const scopeStarted = Date.now();
            const rows = await this.rebuildScopeIndex(scope);
            indexedRows += rows;
            this.log('info', `reindexed ${scope} attr index in ${Date.now() - scopeStarted}ms (${rows} rows)`);
        }
        const identityRows = await this.rebuildIdentityIndex();
        return { rebuiltAttributes: defs.length, indexedRows, identityRows, elapsedMs: Date.now() - started };
    }

    // ─── 语义层：词表 / 身份键 / 编译检查 / 合并 ──────────────

    private async loadVocabDefs(kind?: VocabKind): Promise<VocabDefinition[]> {
        if (!this.vocabDefsCache) {
            const rows = await this.rows('SELECT * FROM kg_vocab_defs ORDER BY kind, name');
            const parseList = (value: unknown): string[] | null => (value == null
                ? null
                : (typeof value === 'string' ? JSON.parse(value) : value) as string[]);
            this.vocabDefsCache = rows.map((row: any) => ({
                kind: String(row.kind) as VocabKind,
                name: String(row.name),
                parent: row.parent == null ? null : String(row.parent),
                domain: parseList(row.domain_types),
                range: parseList(row.range_types),
                symmetric: Boolean(row.is_symmetric),
                transitive: Boolean(row.is_transitive),
                description: row.description == null ? null : String(row.description),
            }));
        }
        return kind
            ? this.vocabDefsCache.filter((def) => def.kind === kind)
            : this.vocabDefsCache;
    }

    private async loadSemanticRules(): Promise<{
        vocab: VocabDefinition[];
        classes: ReturnType<typeof buildTypeClosure>;
        properties: ReturnType<typeof buildTypeClosure>;
        rules: Map<string, EffectivePropertyRule>;
        attrDefs: AttributeDefinition[];
    }> {
        if (this.semanticRulesCache) return this.semanticRulesCache;
        const vocab = await this.loadVocabDefs();
        const classes = buildTypeClosure(vocab, 'class');
        const properties = buildTypeClosure(vocab, 'property');
        const rules = buildEffectivePropertyRules(vocab, classes.descendants);
        this.semanticRulesCache = {
            vocab,
            classes,
            properties,
            rules,
            attrDefs: await this.loadAttrDefs(),
        };
        return this.semanticRulesCache;
    }

    /** 把 domain 中的类型展开成「自身 + 子类」，语义与 RDFS domain 一致。 */
    private expandTypes(types: string[], classes: Map<string, Set<string>>): Set<string> {
        const set = new Set<string>();
        for (const type of types) {
            set.add(type);
            for (const member of classes.get(type) || []) set.add(member);
        }
        return set;
    }

    public async defineVocab(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const kind = assertVocabKind(payload.kind);
        const name = assertVocabName(payload.name);
        const existing = (await this.loadVocabDefs(kind)).find((def) => def.name === name);
        const parent = payload.parent === undefined
            ? (existing?.parent ?? null)
            : (payload.parent == null ? null : assertVocabName(payload.parent, 'parent'));
        const domain = kind === 'class'
            ? null
            : (payload.domain === undefined ? (existing?.domain ?? null) : normalizeTypeList(payload.domain, 'domain'));
        const range = kind === 'class'
            ? null
            : (payload.range === undefined ? (existing?.range ?? null) : normalizeTypeList(payload.range, 'range'));
        const symmetric = kind === 'class'
            ? false
            : (payload.symmetric === undefined ? Boolean(existing?.symmetric) : payload.symmetric === true);
        const transitive = kind === 'class'
            ? false
            : (payload.transitive === undefined ? Boolean(existing?.transitive) : payload.transitive === true);
        const description = payload.description === undefined
            ? (existing?.description ?? null)
            : (payload.description == null ? null : String(payload.description).slice(0, 500));

        if (kind === 'class' && (payload.domain !== undefined || payload.range !== undefined
            || payload.symmetric !== undefined || payload.transitive !== undefined)) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'class 只支持 parent/description；domain/range/symmetric/transitive 属于 property。',
            );
        }
        if (parent === name) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'parent 不能是自身。');
        }
        if (parent) {
            const byName = new Map((await this.loadVocabDefs(kind)).map((def) => [def.name, def]));
            let cursor: string | null = parent;
            const seen = new Set<string>([name]);
            while (cursor) {
                if (seen.has(cursor)) {
                    throw new DuckDbToolError(
                        DUCKDB_ERROR_CODES.invalidRequest,
                        `parent 链形成环：${name} → ${parent}（会破坏类型层级语义）。`,
                    );
                }
                seen.add(cursor);
                cursor = byName.get(cursor)?.parent ?? null;
            }
        }

        await con.run(
            `INSERT INTO kg_vocab_defs (kind, name, parent, domain_types, range_types, is_symmetric, is_transitive, description)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (kind, name) DO UPDATE SET
                parent = excluded.parent,
                domain_types = excluded.domain_types,
                range_types = excluded.range_types,
                is_symmetric = excluded.is_symmetric,
                is_transitive = excluded.is_transitive,
                description = excluded.description,
                updated_at = now()`,
            [
                kind, name, parent,
                domain ? JSON.stringify(domain) : null,
                range ? JSON.stringify(range) : null,
                symmetric, transitive, description,
            ],
        );
        this.invalidateMetadataCaches();
        const rules = await this.loadSemanticRules();
        return {
            kind, name, parent, domain, range, symmetric, transitive,
            created: !existing,
            effective: rules.rules.get(name)
                ? {
                    domain: Array.from(rules.rules.get(name)?.domain || []),
                    range: Array.from(rules.rules.get(name)?.range || []),
                }
                : undefined,
        };
    }

    public async listVocab(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const kindParam = payload.kind === undefined || payload.kind === null || payload.kind === ''
            ? undefined
            : assertVocabKind(payload.kind);
        const vocab = await this.loadVocabDefs(kindParam);
        const includeUsage = payload.includeUsage !== false;
        const classNames = new Set(vocab.filter((def) => def.kind === 'class').map((def) => def.name));
        const propertyNames = new Set(vocab.filter((def) => def.kind === 'property').map((def) => def.name));

        const nodeUsage = new Map<string, number>();
        const edgeUsage = new Map<string, number>();
        if (includeUsage) {
            for (const row of await this.rows('SELECT type, count(*)::BIGINT AS c FROM kg_nodes GROUP BY type')) {
                nodeUsage.set(String((row as any).type), Number((row as any).c));
            }
            for (const row of await this.rows('SELECT type, count(*)::BIGINT AS c FROM kg_edges GROUP BY type')) {
                edgeUsage.set(String((row as any).type), Number((row as any).c));
            }
        }

        const rules = await this.loadSemanticRules();
        return {
            definitions: vocab.map((def) => {
                const effective = def.kind === 'property' ? rules.rules.get(def.name) : undefined;
                return {
                    ...def,
                    usage: includeUsage
                        ? (def.kind === 'class'
                            ? nodeUsage.get(def.name) || 0
                            : edgeUsage.get(def.name) || 0)
                        : undefined,
                    effectiveDomain: effective?.domain ? Array.from(effective.domain) : null,
                    effectiveRange: effective?.range ? Array.from(effective.range) : null,
                };
            }),
            undeclaredNodeTypes: includeUsage
                ? Array.from(nodeUsage.keys()).filter((type) => !classNames.has(type)).slice(0, 50)
                : undefined,
            undeclaredEdgeTypes: includeUsage
                ? Array.from(edgeUsage.keys()).filter((type) => !propertyNames.has(type)).slice(0, 50)
                : undefined,
        };
    }

    public async deleteVocab(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const con = this.requireConnection();
        const kind = assertVocabKind(payload.kind);
        const name = assertVocabName(payload.name);
        const existing = (await this.loadVocabDefs(kind)).some((def) => def.name === name);
        await con.run('DELETE FROM kg_vocab_defs WHERE kind = ? AND name = ?', [kind, name]);
        this.invalidateMetadataCaches();
        const usage = kind === 'class'
            ? Number(await this.scalar('SELECT count(*)::BIGINT AS c FROM kg_nodes WHERE type = ?', [name]) || 0)
            : Number(await this.scalar('SELECT count(*)::BIGINT AS c FROM kg_edges WHERE type = ?', [name]) || 0);
        return {
            kind, name, deleted: existing,
            usage,
            note: '仅删除词表声明；数据中的类型名保留，重新声明即可恢复约束。',
        };
    }

    // ─── 身份键（实体同一性） ───────────────────────────────

    private async identityDefs(): Promise<AttributeDefinition[]> {
        const defs = await this.loadAttrDefs('node');
        return defs
            .filter((def) => def.identity && def.value_type !== 'json')
            .sort((a, b) => a.key.localeCompare(b.key));
    }

    /**
     * 身份键适用类型（RDFS domain 语义）。
     *
     * 多类型图谱（company / org / industry）里，`code` 通常只属于 company；
     * 若不做 domain 收敛，`identity_incomplete` 会把所有其他类型都算成缺键。
     * 返回 null 表示未声明 domain，适用于全部节点。
     */
    private async identityScope(
        defs: AttributeDefinition[],
        classDescendants?: Map<string, Set<string>>,
    ): Promise<Set<string> | null> {
        const constrained = defs.filter((def) => def.domain?.length);
        if (!constrained.length) return null;
        const classes = classDescendants ?? (await this.loadSemanticRules()).classes.descendants;
        let allowed: Set<string> | null = null;
        for (const def of constrained) {
            const expanded = this.expandTypes(def.domain as string[], classes);
            allowed = allowed
                ? new Set(Array.from<string>(allowed).filter((type) => expanded.has(type)))
                : expanded;
        }
        return allowed;
    }

    /** 身份键 SQL 类型过滤（空字符串表示不过滤；domain 交集为空则永不为真）。 */
    private identityTypeFilter(scope: Set<string> | null): string {
        if (!scope) return '';
        if (!scope.size) return '1 = 0';
        const list = Array.from(scope).map((type) => `'${this.escapeLiteral(type)}'`).join(', ');
        return `type IN (${list})`;
    }

    /** 属性的 domain 作用域（展开子类）；null 表示不限类型。 */
    private async attrDomainScope(
        def: AttributeDefinition,
        classDescendants?: Map<string, Set<string>>,
    ): Promise<Set<string> | null> {
        if (!def.domain?.length) return null;
        const classes = classDescendants ?? (await this.loadSemanticRules()).classes.descendants;
        return this.expandTypes(def.domain as string[], classes);
    }

    /** props 可能是 null / 'null' / 对象 / JSON 文本，统一成普通对象。 */
    private parsePropsObject(value: unknown): Record<string, unknown> {
        if (value === null || value === undefined) return {};
        try {
            const parsed = typeof value === 'string' ? JSON.parse(value) : value;
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? parsed as Record<string, unknown>
                : {};
        } catch {
            return {};
        }
    }

    /** 与 SQL 侧 md5(concat_ws(chr(31), ...)) 完全一致的哈希。 */
    private identityHash(defs: AttributeDefinition[], propsJson: string | null): { hash: string; keys: Record<string, unknown> } | null {
        if (!defs.length) return null;
        const props = this.parsePropsObject(propsJson);
        const parts: string[] = [];
        const keys: Record<string, unknown> = {};
        for (const def of defs) {
            const value = props[def.key];
            if (value === undefined || value === null || value === '') return null;
            parts.push(String(value));
            keys[def.key] = value;
        }
        return { hash: createHash('md5').update(parts.join('\x1f'), 'utf8').digest('hex'), keys };
    }

    private identitySqlExprs(defs: AttributeDefinition[]): { select: string; aliased: string; present: string } {
        const exprs = defs.map((def) => `json_extract_string(props, '$."${def.key}"')`);
        const nullChecks = exprs.map((expr) => `${expr} IS NOT NULL AND ${expr} <> ''`);
        return {
            select: exprs.join(', '),
            aliased: exprs.map((expr, index) => `${expr} AS k${index}`).join(', '),
            present: nullChecks.join(' AND '),
        };
    }

    private async rebuildIdentityIndex(): Promise<number> {
        const con = this.requireConnection();
        const defs = await this.identityDefs();
        await con.run('BEGIN TRANSACTION');
        try {
            await con.run('DROP TABLE IF EXISTS kg_identity');
            await con.run(IDENTITY_DDL);
            await con.run('CREATE INDEX IF NOT EXISTS idx_kg_identity_node ON kg_identity(node_id)');
            if (!defs.length) {
                await con.run('COMMIT');
                return 0;
            }
            const exprs = this.identitySqlExprs(defs);
            const keysJson = `json_object(${defs.map((def) => `'${def.key}', json_extract(props, '$."${def.key}"')`).join(', ')})::VARCHAR`;
            const typeFilter = this.identityTypeFilter(await this.identityScope(defs));
            const result = await con.run(
                `INSERT INTO kg_identity (key_hash, node_id, keys_json)
                 SELECT md5(concat_ws(chr(31), ${exprs.select})), id, ${keysJson}
                 FROM kg_nodes WHERE ${exprs.present}${typeFilter ? ` AND ${typeFilter}` : ''}
                 ON CONFLICT (key_hash) DO NOTHING`,
            );
            await con.run('COMMIT');
            return result.rowsChanged;
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }

    /** 写入后维护身份键索引（删除旧行 → 重新计算本批节点）。 */
    private async syncIdentityIndex(ids: string[], nodeDefs?: AttributeDefinition[]): Promise<number> {
        if (!ids.length) return 0;
        const defs = (nodeDefs || await this.identityDefs())
            .filter((def) => def.identity && def.value_type !== 'json')
            .sort((a, b) => a.key.localeCompare(b.key));
        if (!defs.length && nodeDefs) return 0;
        const con = this.requireConnection();
        const idJson = jsonListParam(ids);
        await con.run(
            `DELETE FROM kg_identity WHERE node_id IN (
                SELECT json_extract_string(value, '$') FROM json_each(?::JSON)
             )`,
            [idJson],
        );
        if (!defs.length) return 0;
        const exprs = this.identitySqlExprs(defs);
        const keysJson = `json_object(${defs.map((def) => `'${def.key}', json_extract(props, '$."${def.key}"')`).join(', ')})::VARCHAR`;
        const typeFilter = this.identityTypeFilter(await this.identityScope(defs));
        const result = await con.run(
            `INSERT INTO kg_identity (key_hash, node_id, keys_json)
             SELECT md5(concat_ws(chr(31), ${exprs.select})), id, ${keysJson}
             FROM kg_nodes
             WHERE id IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))
               AND ${exprs.present}${typeFilter ? ` AND ${typeFilter}` : ''}`,
            [idJson],
        );
        return result.rowsChanged;
    }

    /**
     * 写入前校验语义唯一性：
     * - `unique` 属性值全局唯一（owl:InverseFunctionalProperty）；
     * - `identity` 组合键唯一（自然键），批内与库内都检查。
     */
    private async assertUniqueness(
        nodes: Record<string, unknown>[],
        edges: Record<string, unknown>[],
        attrDefs: AttributeDefinition[],
    ): Promise<void> {
        for (const scope of ['node', 'edge'] as AttrScope[]) {
            const items = scope === 'node' ? nodes : edges;
            if (!items.length) continue;
            const defs = attrDefs.filter((def) => def.scope === scope && def.unique_value);
            if (!defs.length) continue;
            const propsList = items.map((item) => this.parsePropsObject(item.props));
            const classDescendants = defs.some((def) => def.domain?.length)
                ? (await this.loadSemanticRules()).classes.descendants
                : undefined;
            for (const def of defs) {
                const domainScope = await this.attrDomainScope(def, classDescendants);
                if (domainScope && !domainScope.size) continue;
                const allowedList = domainScope
                    ? Array.from(domainScope).map((type) => `'${this.escapeLiteral(type)}'`).join(', ')
                    : '';
                const entries = items
                    .map((item, index) => ({ item, index }))
                    .filter(({ item }) => !domainScope || domainScope.has(String(item.type)))
                    .map(({ item, index }) => ({
                        id: scope === 'node'
                            ? String(item.id)
                            : `${item.src}\u001f${item.dst}\u001f${item.type}`,
                        value: propsList[index][def.key],
                    }))
                    .filter((entry) => entry.value !== undefined && entry.value !== null);
                if (!entries.length) continue;

                const seen = new Map<string, string>();
                for (const entry of entries) {
                    const key = String(entry.value);
                    const previous = seen.get(key);
                    if (previous && previous !== entry.id) {
                        throw new DuckDbToolError(
                            DUCKDB_ERROR_CODES.invalidRequest,
                            `${scope === 'node' ? '节点' : '关系'}属性 ${def.key} 声明为唯一（unique），批次内值 ${JSON.stringify(entry.value)} 同时出现在 ${previous} 与 ${entry.id}。`,
                        );
                    }
                    seen.set(key, entry.id);
                }

                const numeric = def.value_type === 'number';
                const valueColumn = numeric ? 'val_num' : 'val_text';
                const payload = JSON.stringify(entries.map((entry) => ({
                    id: entry.id,
                    v: numeric ? Number(entry.value) : (def.value_type === 'boolean'
                        ? String(entry.value).toLowerCase()
                        : String(entry.value)),
                })));
                const indexTable = this.attrIndexTable(scope);
                const keyExpr = scope === 'node'
                    ? 'p.node_id'
                    : `concat_ws(chr(31), p.src, p.dst, p.type)`;
                const domainJoin = allowedList
                    ? (scope === 'node'
                        ? ' JOIN kg_nodes dn ON dn.id = p.node_id'
                        : '')
                    : '';
                const domainWhere = allowedList
                    ? ` AND ${scope === 'node' ? 'dn.type' : 'p.type'} IN (${allowedList})`
                    : '';
                const conflict = await this.rows(
                    `SELECT ${keyExpr} AS id, p.${valueColumn} AS value
                     FROM ${indexTable} p${domainJoin}
                     JOIN (
                        SELECT json_extract_string(value, '$.id') AS id,
                               ${numeric ? 'TRY_CAST(json_extract_string(value, \'$.v\') AS DOUBLE)' : 'json_extract_string(value, \'$.v\')'} AS v
                        FROM json_each(?::JSON)
                     ) b ON p.${valueColumn} = b.v
                     WHERE p.key = ? AND ${keyExpr} <> b.id${domainWhere}
                     LIMIT 3`,
                    [payload, def.key],
                );
                if (conflict.length) {
                    throw new DuckDbToolError(
                        DUCKDB_ERROR_CODES.invalidRequest,
                        `${scope === 'node' ? '节点' : '关系'}属性 ${def.key} 声明为唯一（unique），值 ${JSON.stringify(conflict[0].value)} 已被 ${conflict[0].id} 占用。`,
                    );
                }
            }
        }

        const identityDefs = attrDefs.filter((def) => def.scope === 'node' && def.identity);
        if (!identityDefs.length || !nodes.length) return;
        const ordered = identityDefs.slice().sort((a, b) => a.key.localeCompare(b.key));
        const identityScope = await this.identityScope(ordered);
        const batchHashes = new Map<string, string>();
        const rows: { id: string; hash: string; keys: Record<string, unknown> }[] = [];
        for (const node of nodes) {
            if (identityScope && !identityScope.has(String(node.type))) continue;
            const tuple = this.identityHash(ordered, String(node.props ?? 'null'));
            if (!tuple) continue;
            const id = String(node.id);
            const owner = batchHashes.get(tuple.hash);
            if (owner && owner !== id) {
                throw new DuckDbToolError(
                    DUCKDB_ERROR_CODES.invalidRequest,
                    `实体身份键（${ordered.map((def) => def.key).join(' + ')}）冲突：${owner} 与 ${id} 相同值为 ${JSON.stringify(tuple.keys)}。同一实体请先用 kg_merge 合并。`,
                );
            }
            batchHashes.set(tuple.hash, id);
            rows.push({ id, hash: tuple.hash, keys: tuple.keys });
        }
        if (!rows.length) return;
        const existing = await this.rows(
            `SELECT i.key_hash, i.node_id, i.keys_json FROM kg_identity i
             WHERE i.key_hash IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`,
            [JSON.stringify(rows.map((row) => row.hash))],
        );
        const batchIds = new Set(rows.map((row) => row.id));
        const conflict = existing.find((row: any) => !batchIds.has(String(row.node_id)));
        if (conflict) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                `实体身份键冲突：节点 ${conflict.node_id} 已占用相同身份值 ${conflict.keys_json}。同一实体请先用 kg_merge 合并。`,
            );
        }
    }

    /**
     * 写入前校验词表约束：类型声明、关系 domain/range、属性 domain。
     * `strictSchema` 时未声明的节点/关系类型直接拒绝。
     * 所有违规都写入 `violations`，由调用方一次性抛出（不在这里逐条 throw）。
     */
    private async validateVocabulary(
        nodes: Record<string, unknown>[],
        edges: Record<string, unknown>[],
        strictSchema: boolean,
        violations: string[],
    ): Promise<string[]> {
        const rules = await this.loadSemanticRules();
        const warnings: string[] = [];
        const classNames = new Set(rules.vocab.filter((def) => def.kind === 'class').map((def) => def.name));
        const propertyNames = new Set(rules.vocab.filter((def) => def.kind === 'property').map((def) => def.name));

        if (classNames.size) {
            const undeclared = Array.from(new Set(nodes
                .map((node) => String(node.type))
                .filter((type) => !classNames.has(type))));
            if (undeclared.length) {
                const message = `节点类型未在词表声明：${undeclared.slice(0, 5).join(', ')}${undeclared.length > 5 ? ' …' : ''}`;
                if (strictSchema) {
                    violations.push(`${message}。先 kg_vocab define kind:class 声明，或去掉 strictSchema`);
                } else {
                    warnings.push(message);
                }
            }
        }
        if (propertyNames.size) {
            const undeclared = Array.from(new Set(edges
                .map((edge) => String(edge.type))
                .filter((type) => !propertyNames.has(type))));
            if (undeclared.length) {
                const message = `关系类型未在词表声明：${undeclared.slice(0, 5).join(', ')}${undeclared.length > 5 ? ' …' : ''}`;
                if (strictSchema) {
                    violations.push(`${message}。先 kg_vocab define kind:property 声明，或去掉 strictSchema`);
                } else {
                    warnings.push(message);
                }
            }
        }

        if (edges.length) {
            const nodeTypeById = new Map(nodes.map((node) => [String(node.id), String(node.type)]));
            const missingIds = Array.from(new Set(edges
                .flatMap((edge) => [String(edge.src), String(edge.dst)])
                .filter((id) => !nodeTypeById.has(id))));
            if (missingIds.length) {
                const rows = await this.rows(
                    `SELECT id, type FROM kg_nodes
                     WHERE id IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`,
                    [jsonListParam(missingIds)],
                );
                for (const row of rows as any[]) nodeTypeById.set(String(row.id), String(row.type));
            }
            for (let index = 0; index < edges.length; index += 1) {
                const edge = edges[index];
                const rule = rules.rules.get(String(edge.type));
                if (!rule) continue;
                const srcType = nodeTypeById.get(String(edge.src));
                const dstType = nodeTypeById.get(String(edge.dst));
                if (rule.domain && srcType && !rule.domain.has(srcType)) {
                    violations.push(
                        `edges[${index}] 违反 rdfs:domain：${edge.type} 的起点应为 ${Array.from(rule.domain).join(' / ')}，实际 ${edge.src} 是 ${srcType}`,
                    );
                }
                if (rule.range && dstType && !rule.range.has(dstType)) {
                    violations.push(
                        `edges[${index}] 违反 rdfs:range：${edge.type} 的终点应为 ${Array.from(rule.range).join(' / ')}，实际 ${edge.dst} 是 ${dstType}`,
                    );
                }
            }
        }

        const domainDefs = rules.attrDefs.filter((def) => def.domain?.length);
        if (domainDefs.length) {
            const parsed = {
                node: nodes.map((item) => this.parsePropsObject(item.props)),
                edge: edges.map((item) => this.parsePropsObject(item.props)),
            };
            for (const def of domainDefs) {
                const items = def.scope === 'node' ? nodes : edges;
                const propsList = def.scope === 'node' ? parsed.node : parsed.edge;
                const allowed = this.expandTypes(def.domain as string[], rules.classes.descendants);
                for (let index = 0; index < items.length; index += 1) {
                    const value = propsList[index][def.key];
                    if (value === undefined || value === null) continue;
                    if (allowed.has(String(items[index].type))) continue;
                    violations.push(
                        `${def.scope === 'node' ? `nodes[${index}]` : `edges[${index}]`} 违反属性域：${def.key} 只允许 ${(def.domain as string[]).join(' / ')}，实际类型 ${items[index].type}`,
                    );
                }
            }
        }

        return warnings;
    }

    // ─── 编译式语义检查（kg_lint） ──────────────────────────

    /**
     * 一次扫描同时取违规总数与样例：窗口函数在 LIMIT 前统计完整结果集。
     * 旧 lint 对每条约束先 count(*) 再跑一次 LIMIT 样例查询（有违规时双倍扫描）。
     */
    private async countWithSample(
        baseSql: string,
        params: SqlParam[],
        sampleLimit: number,
        orderBy = '',
    ): Promise<{ count: number; rows: Record<string, unknown>[] }> {
        const limit = Math.max(sampleLimit, 1);
        const rows = await this.rows(
            `SELECT q.*, count(*) OVER () AS __kg_total
             FROM (${baseSql}) q
             ${orderBy ? `ORDER BY ${orderBy}` : ''}
             LIMIT ?`,
            [...params, limit],
        );
        if (!rows.length) return { count: 0, rows: [] };
        const count = Number((rows[0] as any).__kg_total ?? 0);
        for (const row of rows) delete (row as Record<string, unknown>).__kg_total;
        return { count, rows };
    }

    public async lint(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const started = Date.now();
        const strict = payload.strict === true;
        const deep = payload.deep === true;
        const maxIssues = clampInt(payload.maxIssues, 1, 200, 50);
        const sampleLimit = clampInt(payload.sampleLimit, 0, 10, 3);
        const only = normalizeStringArray(payload.codes, 'codes');
        const diagnostics: SemanticDiagnostic[] = [];
        const push = (item: SemanticDiagnostic) => {
            if (only.length && !only.includes(item.code)) return;
            if (!item.count) return;
            diagnostics.push(item);
        };
        const sqlList = (values: string[]) => values
            .map((value) => `'${this.escapeLiteral(value)}'`)
            .join(', ');

        const rules = await this.loadSemanticRules();

        for (const [kind, closure] of [['class', rules.classes], ['property', rules.properties]] as const) {
            push({
                code: 'vocab_unknown_parent',
                severity: 'error',
                count: closure.unknownParents.length,
                message: `${kind} 的父类型未声明`,
                hint: '先用 kg_vocab define 声明父类型，或修正 parent。',
                sample: closure.unknownParents.slice(0, sampleLimit).map((chain) => ({ kind, chain })),
            });
            push({
                code: 'vocab_cycle',
                severity: 'error',
                count: closure.cycles.length,
                message: `${kind} 层级存在环`,
                hint: '类型层级必须是 DAG；用 kg_vocab define 改 parent 打断环。',
                sample: closure.cycles.slice(0, sampleLimit).map((chain) => ({ kind, chain })),
            });
        }

        const classNames = new Set(rules.vocab.filter((def) => def.kind === 'class').map((def) => def.name));
        const propertyNames = new Set(rules.vocab.filter((def) => def.kind === 'property').map((def) => def.name));
        const nodeTypeRows = await this.rows(
            'SELECT type, count(*)::BIGINT AS c FROM kg_nodes GROUP BY type ORDER BY c DESC',
        );
        const edgeTypeRows = await this.rows(
            'SELECT type, count(*)::BIGINT AS c FROM kg_edges GROUP BY type ORDER BY c DESC',
        );
        if (classNames.size) {
            const missing: any[] = nodeTypeRows.filter((row) => !classNames.has(String((row as any).type)));
            push({
                code: 'vocab_undeclared_node_type',
                severity: strict ? 'error' : 'warning',
                count: missing.reduce((total, row) => total + Number((row as any).c), 0),
                message: `${missing.length} 个节点类型未在词表声明`,
                hint: 'kg_vocab define kind:class 声明后，domain/range 与子类推断才会生效。',
                sample: missing.slice(0, sampleLimit).map((row) => ({
                    type: String((row as any).type), nodes: Number((row as any).c),
                })),
            });
        }
        if (propertyNames.size) {
            const missing: any[] = edgeTypeRows.filter((row) => !propertyNames.has(String((row as any).type)));
            push({
                code: 'vocab_undeclared_edge_type',
                severity: strict ? 'error' : 'warning',
                count: missing.reduce((total, row) => total + Number((row as any).c), 0),
                message: `${missing.length} 个关系类型未在词表声明`,
                hint: 'kg_vocab define kind:property 可声明 domain/range。',
                sample: missing.slice(0, sampleLimit).map((row) => ({
                    type: String((row as any).type), edges: Number((row as any).c),
                })),
            });
        }

        for (const rule of rules.rules.values()) {
            if (rule.domain) {
                const allowed = sqlList(Array.from(rule.domain));
                const merged = await this.countWithSample(
                    `SELECT e.src, n.type AS src_type, e.type
                     FROM kg_edges e JOIN kg_nodes n ON n.id = e.src
                     WHERE e.type = ? AND n.type NOT IN (${allowed})`,
                    [rule.name],
                    sampleLimit,
                );
                if (merged.count) {
                    push({
                        code: 'edge_domain_violation',
                        severity: 'error',
                        count: merged.count,
                        message: `关系 ${rule.name} 的起点类型超出 rdfs:domain`,
                        hint: `允许：${Array.from(rule.domain).join(', ')}。修正数据或调整 kg_vocab 声明。`,
                        sample: sampleLimit ? merged.rows : undefined,
                    });
                }
            }
            if (rule.range) {
                const allowed = sqlList(Array.from(rule.range));
                const merged = await this.countWithSample(
                    `SELECT e.src, e.dst, n.type AS dst_type, e.type
                     FROM kg_edges e JOIN kg_nodes n ON n.id = e.dst
                     WHERE e.type = ? AND n.type NOT IN (${allowed})`,
                    [rule.name],
                    sampleLimit,
                );
                if (merged.count) {
                    push({
                        code: 'edge_range_violation',
                        severity: 'error',
                        count: merged.count,
                        message: `关系 ${rule.name} 的终点类型超出 rdfs:range`,
                        hint: `允许：${Array.from(rule.range).join(', ')}。`,
                        sample: sampleLimit ? merged.rows : undefined,
                    });
                }
            }
            if (rule.symmetric && sampleLimit >= 0) {
                const merged = await this.countWithSample(
                    `SELECT e.src, e.dst, e.type FROM kg_edges e
                     WHERE e.type = ? AND NOT EXISTS (
                        SELECT 1 FROM kg_edges r
                        WHERE r.src = e.dst AND r.dst = e.src AND r.type = e.type
                     )`,
                    [rule.name],
                    sampleLimit,
                );
                if (merged.count) {
                    push({
                        code: 'symmetric_missing_inverse',
                        severity: 'warning',
                        count: merged.count,
                        message: `对称关系 ${rule.name} 存在缺少反向边的情况`,
                        hint: `补齐反向边，或用 kg_vocab define symmetric:false 取消对称声明。`,
                        sample: sampleLimit ? merged.rows : undefined,
                    });
                }
            }
            if (deep && rule.transitive) {
                const merged = await this.countWithSample(
                    `SELECT DISTINCT e1.src, e2.dst, e1.type
                     FROM kg_edges e1
                     JOIN kg_edges e2 ON e2.src = e1.dst AND e2.type = e1.type
                     WHERE e1.type = ? AND e1.src <> e2.dst
                       AND NOT EXISTS (
                         SELECT 1 FROM kg_edges s
                         WHERE s.src = e1.src AND s.dst = e2.dst AND s.type = e1.type
                       )`,
                    [rule.name],
                    sampleLimit,
                );
                if (merged.count) {
                    push({
                        code: 'transitive_missing_shortcut',
                        severity: 'warning',
                        count: merged.count,
                        message: `传递关系 ${rule.name} 缺少传递闭包捷径边`,
                        hint: '补齐捷径边，或用 kg_vocab define transitive:false 取消传递声明。',
                        sample: sampleLimit ? merged.rows : undefined,
                    });
                }
            }
        }

        for (const def of rules.attrDefs) {
            if (!def.domain?.length) continue;
            const allowed = sqlList(Array.from(this.expandTypes(def.domain, rules.classes.descendants)));
            const table = def.scope === 'node' ? 'kg_nodes' : 'kg_edges';
            const present = `json_extract_string(props, '$."${def.key}"') IS NOT NULL`;
            const merged = await this.countWithSample(
                `SELECT ${def.scope === 'node' ? 'id' : 'src, dst'}, type FROM ${table}
                 WHERE ${present} AND type NOT IN (${allowed})`,
                [],
                sampleLimit,
            );
            if (merged.count) {
                push({
                    code: 'attr_domain_violation',
                    severity: 'error',
                    count: merged.count,
                    message: `属性 ${def.key} 出现在未授权类型上（rdfs:domain）`,
                    hint: `允许类型：${def.domain.join(', ')}。`,
                    sample: sampleLimit ? merged.rows : undefined,
                });
            }
        }

        for (const def of rules.attrDefs.filter((item) => item.unique_value)) {
            const indexTable = this.attrIndexTable(def.scope);
            const valueColumn = def.value_type === 'number' ? 'val_num' : 'val_text';
            const domainScope = await this.attrDomainScope(def, rules.classes.descendants);
            if (domainScope && !domainScope.size) continue;
            const allowed = domainScope
                ? Array.from(domainScope).map((type) => `'${this.escapeLiteral(type)}'`).join(', ')
                : '';
            const domainJoin = allowed && def.scope === 'node'
                ? ' JOIN kg_nodes dn ON dn.id = p.node_id'
                : '';
            const domainWhere = allowed
                ? ` AND ${def.scope === 'node' ? 'dn.type' : 'p.type'} IN (${allowed})`
                : '';
            const merged = await this.countWithSample(
                `SELECT p.${valueColumn} AS value, count(*)::BIGINT AS c
                 FROM ${indexTable} p${domainJoin}
                 WHERE p.key = ? AND p.${valueColumn} IS NOT NULL${domainWhere}
                 GROUP BY 1 HAVING count(*) > 1`,
                [def.key],
                Math.max(sampleLimit, 1),
                'c DESC',
            );
            if (merged.count) {
                push({
                    code: 'attr_unique_duplicate',
                    severity: 'error',
                    count: merged.count,
                    message: `唯一属性 ${def.key} 存在重复值${allowed ? '（按 domain 统计）' : ''}`,
                    hint: '用 kg_merge 合并实体，或修正重复值后 kg_admin reindex。',
                    sample: merged.rows,
                });
            }
        }

        const identityDefs = rules.attrDefs
            .filter((def) => def.scope === 'node' && def.identity)
            .sort((a, b) => a.key.localeCompare(b.key));
        if (identityDefs.length) {
            const exprs = this.identitySqlExprs(identityDefs);
            const scope = await this.identityScope(identityDefs, rules.classes.descendants);
            const scopeFilter = this.identityTypeFilter(scope);
            const scoped = (predicate: string) => (scopeFilter ? `${predicate} AND ${scopeFilter}` : predicate);
            const merged = await this.countWithSample(
                `WITH t AS (SELECT ${exprs.aliased} FROM kg_nodes WHERE ${scoped(exprs.present)})
                 SELECT *, count(*)::BIGINT AS c FROM t GROUP BY ALL HAVING count(*) > 1`,
                [],
                Math.max(sampleLimit, 1),
                'c DESC',
            );
            if (merged.count) {
                push({
                    code: 'identity_duplicate',
                    severity: 'error',
                    count: merged.count,
                    message: `实体身份键（${identityDefs.map((def) => def.key).join(' + ')}）存在重复`,
                    hint: '同一实体请用 kg_merge 合并；合并后 kg_lint 应归零。',
                    sample: merged.rows,
                });
            }
            const incomplete = Number(await this.scalar(
                `SELECT count(*)::BIGINT AS c FROM kg_nodes WHERE ${scoped(`NOT (${exprs.present})`)}`,
            ) || 0);
            push({
                code: 'identity_incomplete',
                severity: 'warning',
                count: incomplete,
                message: `节点缺少完整身份键（${identityDefs.map((def) => def.key).join(' + ')}）`
                    + `${scope ? `（仅统计 ${Array.from(scope).join('/')}）` : ''}`,
                hint: '补齐身份属性；不属于身份域的类型不参与判定。',
            });
            const orphans = Number(await this.scalar(
                `SELECT count(*)::BIGINT AS c FROM kg_identity i
                 LEFT JOIN kg_nodes n ON n.id = i.node_id WHERE n.id IS NULL`,
            ) || 0);
            push({
                code: 'identity_index_orphans',
                severity: 'error',
                count: orphans,
                message: '身份键索引存在已删除节点',
                hint: '执行 kg_admin reindex 重建身份索引。',
            });
            const drift = Number(await this.scalar(
                `WITH t AS (SELECT id, md5(concat_ws(chr(31), ${exprs.select})) AS h
                            FROM kg_nodes WHERE ${scoped(exprs.present)})
                 SELECT count(*)::BIGINT AS c FROM kg_identity i
                 LEFT JOIN t ON t.id = i.node_id
                 WHERE t.h IS NULL OR t.h <> i.key_hash`,
            ) || 0);
            push({
                code: 'identity_index_drift',
                severity: 'error',
                count: drift,
                message: '身份键索引与数据不一致',
                hint: '执行 kg_admin reindex 重建身份索引。',
            });
        }

        const normalizedIds = await this.rows(
            `SELECT lower(trim(id)) AS key, count(*)::BIGINT AS c FROM kg_nodes
             GROUP BY 1 HAVING count(*) > 1 ORDER BY c DESC LIMIT ?`,
            [Math.max(sampleLimit, 1)],
        );
        if (normalizedIds.length) {
            push({
                code: 'id_normalized_duplicate',
                severity: 'warning',
                count: normalizedIds.length,
                message: '存在仅大小写/空白不同的节点 ID（很可能是同一实体）',
                hint: '统一 ID 规范后合并；ID 是实体唯一标识，不应存在近重复。',
                sample: normalizedIds,
            });
        }

        const base = await this.validate() as any;
        for (const check of base.checks || []) {
            const numeric = Number(check.value);
            const isNumeric = Number.isFinite(numeric);
            push({
                code: String(check.check),
                severity: check.severity === 'info' ? 'info' : 'error',
                count: isNumeric ? numeric : 0,
                message: String(check.hint || check.check),
                hint: check.severity === 'info' ? '参考项，不影响合规判定。' : '执行 kg_admin validate / reindex 修复后复检。',
            });
        }

        const severityRank: Record<string, number> = { error: 0, warning: 1, info: 2 };
        diagnostics.sort((a, b) => (severityRank[a.severity] - severityRank[b.severity]) || (b.count - a.count));
        const errors = diagnostics.filter((item) => item.severity === 'error');
        const warnings = diagnostics.filter((item) => item.severity === 'warning');
        const infos = diagnostics.filter((item) => item.severity === 'info');
        return {
            ok: errors.length === 0 && (!strict || warnings.length === 0),
            strict,
            deep,
            errorCount: errors.length,
            warningCount: warnings.length,
            infoCount: infos.length,
            errorRows: errors.reduce((total, item) => total + item.count, 0),
            warningRows: warnings.reduce((total, item) => total + item.count, 0),
            diagnostics: diagnostics.slice(0, maxIssues),
            vocab: {
                classes: classNames.size,
                properties: propertyNames.size,
                identityKeys: identityDefs.map((def) => def.key),
            },
            elapsedMs: Date.now() - started,
        };
    }

    // ─── 实体合并（owl:sameAs 归一） ─────────────────────────

    public async mergeEntities(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        this.invalidateGraphCache();
        const con = this.requireConnection();
        const source = this.requireString(payload.source, 'source');
        const target = this.requireString(payload.target, 'target');
        if (source === target) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'source 与 target 不能相同。');
        }
        if (payload.confirm !== true) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'kg_merge 会删除 source 并改接关系，需要 confirm: true。',
            );
        }
        const keep = String(payload.keepProps || 'merge').trim().toLowerCase();
        if (!['target', 'source', 'merge'].includes(keep)) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'keepProps 只支持 target / source / merge。');
        }
        const started = Date.now();
        const rows = await this.rows(
            'SELECT id, type, name, props FROM kg_nodes WHERE id IN (?, ?)',
            [source, target],
        ) as any[];
        const sourceRow = rows.find((row) => String(row.id) === source);
        const targetRow = rows.find((row) => String(row.id) === target);
        if (!sourceRow || !targetRow) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                `source/target 必须都已存在：source=${sourceRow ? '存在' : '缺失'}，target=${targetRow ? '存在' : '缺失'}。`,
            );
        }
        const parseProps = (value: unknown): Record<string, unknown> => this.parsePropsObject(value);
        const sourceProps = parseProps(sourceRow.props);
        const targetProps = parseProps(targetRow.props);
        const mergedProps = keep === 'target'
            ? { ...targetProps }
            : keep === 'source'
                ? { ...targetProps, ...sourceProps }
                : { ...sourceProps, ...targetProps };

        const movingEdges = await this.rows(
            'SELECT src, dst, type FROM kg_edges WHERE src = ? OR dst = ?',
            [source, source],
        ) as any[];
        const selfLoops = movingEdges.filter((edge) => (
            (String(edge.src) === source ? target : String(edge.src)) === (String(edge.dst) === source ? target : String(edge.dst))
        )).length;

        await con.run('BEGIN TRANSACTION');
        try {
            await con.run(
                `UPDATE kg_nodes SET props = CAST(? AS JSON), updated_at = now() WHERE id = ?`,
                [JSON.stringify(mergedProps), target],
            );
            await con.run(
                `INSERT INTO kg_edges (src, dst, type, weight, props)
                 SELECT ?, dst, type, weight, props FROM kg_edges
                 WHERE src = ? AND dst <> ?
                 ON CONFLICT (src, dst, type) DO NOTHING`,
                [target, source, target],
            );
            await con.run(
                `INSERT INTO kg_edges (src, dst, type, weight, props)
                 SELECT src, ?, type, weight, props FROM kg_edges
                 WHERE dst = ? AND src <> ?
                 ON CONFLICT (src, dst, type) DO NOTHING`,
                [target, source, target],
            );
            await con.run('DELETE FROM kg_edge_props WHERE src = ? OR dst = ?', [source, source]);
            const deletedEdges = (await con.run(
                'DELETE FROM kg_edges WHERE src = ? OR dst = ?',
                [source, source],
            )).rowsChanged;
            await con.run('DELETE FROM kg_node_props WHERE node_id = ?', [source]);
            await con.run('DELETE FROM kg_identity WHERE node_id IN (?, ?)', [source, target]);
            await con.run('DELETE FROM kg_nodes WHERE id = ?', [source]);

            const nodeDefs = await this.loadAttrDefs('node');
            await this.syncNodeAttrIndex([target], nodeDefs);
            const edgeDefs = await this.loadAttrDefs('edge');
            const affected = await this.rows(
                'SELECT src, dst, type FROM kg_edges WHERE src = ? OR dst = ?',
                [target, target],
            ) as any[];
            await this.syncEdgeAttrIndex(
                affected.map((edge) => ({ src: String(edge.src), dst: String(edge.dst), type: String(edge.type) })),
                edgeDefs,
            );
            const identityRows = await this.syncIdentityIndex([target]);
            const graphRevision = await this.bumpGraphRevision();
            await con.run('COMMIT');
            return {
                source, target, keepProps: keep,
                graphRevision,
                movedEdges: movingEdges.length,
                deletedEdges,
                droppedSelfLoops: selfLoops,
                identityRows,
                props: Object.keys(mergedProps),
                elapsedMs: Date.now() - started,
            };
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }

    private normalizeEnumValues(value: unknown, type: AttrType): string[] | null {
        if (value === undefined || value === null) return null;
        if (!Array.isArray(value) || value.length === 0) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'enum 需要非空数组。');
        }
        if (value.length > 200) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.limitExceeded, 'enum 最多 200 个值。');
        }
        if (type === 'json') {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'json 类型不支持 enum。');
        }
        if (type === 'number' && !value.every((item) => Number.isFinite(Number(item)))) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'number 类型的 enum 必须全是数字。');
        }
        if (type === 'boolean' && !value.every((item) => typeof item === 'boolean')) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'boolean 类型的 enum 必须全是布尔值。');
        }
        return Array.from(new Set(value.map((item) => String(item))));
    }

    private validateItemProps(
        scope: AttrScope,
        propsJson: string | null,
        defs: AttributeDefinition[],
        label: string,
        strict: boolean,
        violations: string[],
    ): string[] {
        const props = propsJson ? JSON.parse(propsJson) as Record<string, unknown> : {};
        const defMap = new Map(defs.map((def) => [def.key, def]));
        for (const def of defs) {
            const has = Object.prototype.hasOwnProperty.call(props, def.key) && props[def.key] !== null;
            if (!has) {
                if (def.required) {
                    violations.push(`${label} 缺少必填属性 "${def.key}"（${def.value_type}）`);
                }
                continue;
            }
            const value = props[def.key];
            if (!this.attrValueMatchesType(value, def.value_type)) {
                violations.push(
                    `${label}.${def.key} 类型应为 ${def.value_type}，实际为 ${JSON.stringify(value)}`,
                );
                continue;
            }
            if (def.enum_values && !def.enum_values.includes(String(value))) {
                violations.push(
                    `${label}.${def.key} 必须是枚举值之一：${def.enum_values.join(', ')}；实际为 ${JSON.stringify(value)}`,
                );
            }
        }

        const unknownKeys = Object.keys(props).filter((key) => !defMap.has(key));
        if (unknownKeys.length && strict) {
            violations.push(`${label} 含未声明属性（strictProps=true）：${unknownKeys.join(', ')}。请先用 kg_define_attr 声明`);
        }
        if (unknownKeys.length && !strict) {
            const preview = unknownKeys.slice(0, 5).join(', ');
            return [`${label} 含未声明属性：${preview}${unknownKeys.length > 5 ? ' …' : ''}`];
        }
        return [];
    }

    private attrValueMatchesType(value: unknown, type: AttrType): boolean {
        switch (type) {
            case 'string': return typeof value === 'string';
            case 'number': return typeof value === 'number' && Number.isFinite(value);
            case 'boolean': return typeof value === 'boolean';
            case 'date': return typeof value === 'string' && !Number.isNaN(Date.parse(value));
            case 'json': return true;
            default: return false;
        }
    }

    private async syncNodeAttrIndex(
        ids: string[],
        defs: AttributeDefinition[],
        sourceNodesJson?: string,
    ): Promise<void> {
        const indexed = defs.filter((def) => def.indexed && def.value_type !== 'json');
        if (!indexed.length || !ids.length) return;
        const con = this.requireConnection();
        const idJson = jsonListParam(ids);
        const keyJson = JSON.stringify(indexed.map((def) => def.key));
        await con.run(
            `DELETE FROM kg_node_props
             WHERE key IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))
               AND node_id IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`,
            [keyJson, idJson],
        );
        const selects = indexed.map((def) => {
            const expressions = this.attrIndexExpressions(def);
            const keyLiteral = `'${this.escapeLiteral(def.key)}'`;
            return `SELECT id AS node_id, ${keyLiteral} AS key, ${expressions.text} AS val_text,
                           ${expressions.num} AS val_num
                    FROM updated WHERE ${expressions.present}`;
        });
        // 按 scope 批量写入：一次重建全部索引属性，避免 N 个属性 N 次扫描。
        // 若本批节点都显式带了 props，直接复用写入载荷，省掉再扫一次 kg_nodes。
        const sourceCte = sourceNodesJson !== undefined
            ? `updated AS MATERIALIZED (
                    SELECT json_extract_string(j.value, '$.id') AS id,
                           CAST(json_extract_string(j.value, '$.props') AS JSON) AS props
                    FROM json_each(?::JSON) j
                )`
            : `updated AS MATERIALIZED (
                    SELECT id, props FROM kg_nodes
                    WHERE id IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))
                )`;
        await con.run(
            `INSERT INTO kg_node_props (node_id, key, val_text, val_num)
             SELECT * FROM (
                WITH ${sourceCte}
                ${selects.join(' UNION ALL ')}
             ) q`,
            [sourceNodesJson !== undefined ? sourceNodesJson : idJson],
        );
    }

    private async syncEdgeAttrIndex(
        edgeKeys: { src: string; dst: string; type: string }[],
        defs: AttributeDefinition[],
    ): Promise<void> {
        const indexed = defs.filter((def) => def.indexed && def.value_type !== 'json');
        if (!indexed.length || !edgeKeys.length) return;
        const con = this.requireConnection();
        const keyJson = JSON.stringify(edgeKeys);
        const indexKeysJson = JSON.stringify(indexed.map((def) => def.key));
        const matchedKeys = `SELECT json_extract_string(value, '$.src') AS src,
                                    json_extract_string(value, '$.dst') AS dst,
                                    json_extract_string(value, '$.type') AS type
                             FROM json_each(?::JSON)`;
        await con.run(
            `DELETE FROM kg_edge_props p
             WHERE p.key IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))
               AND EXISTS (
                    SELECT 1 FROM (${matchedKeys}) k
                    WHERE p.src = k.src AND p.dst = k.dst AND p.type = k.type
               )`,
            [indexKeysJson, keyJson],
        );
        const selects = indexed.map((def) => {
            const expressions = this.attrIndexExpressions(def);
            const keyLiteral = `'${this.escapeLiteral(def.key)}'`;
            return `SELECT src, dst, type, ${keyLiteral} AS key, ${expressions.text} AS val_text,
                           ${expressions.num} AS val_num
                    FROM matched WHERE ${expressions.present}`;
        });
        await con.run(
            `INSERT INTO kg_edge_props (src, dst, type, key, val_text, val_num)
             SELECT * FROM (
                WITH matched AS MATERIALIZED (
                    SELECT e.src, e.dst, e.type, e.props
                    FROM kg_edges e
                    WHERE EXISTS (
                        SELECT 1 FROM (${matchedKeys}) k
                        WHERE e.src = k.src AND e.dst = k.dst AND e.type = k.type
                    )
                )
                ${selects.join(' UNION ALL ')}
             ) q`,
            [keyJson],
        );
    }

    // ─── 批量导入 ──────────────────────────────────────────

    public async importData(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        this.invalidateGraphCache();
        const con = this.requireConnection();
        const target = String(payload.target || '').trim().toLowerCase();
        if (target !== 'nodes' && target !== 'edges') {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'target 必须是 nodes 或 edges。',
            );
        }
        const filePath = this.resolveWorkspaceFile(payload.path, 'path');
        const format = this.normalizeFormat(
            payload.format || this.inferFormat(filePath),
            ['json', 'csv', 'parquet'],
        );
        const sourceSql = this.buildScanSql(filePath, format);
        const columnMap = (payload.columnMap && typeof payload.columnMap === 'object')
            ? payload.columnMap as Record<string, unknown>
            : {};
        const mode = String(payload.mode || 'merge').toLowerCase();
        if (mode !== 'merge' && mode !== 'replace') {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'mode 只支持 merge / replace。');
        }
        if (mode === 'replace' && payload.confirm !== true) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'replace 模式会先清空目标表，需要 confirm: true。',
            );
        }

        const description = await this.rows(`DESCRIBE SELECT * FROM ${sourceSql}`);
        const available = new Map<string, string>(
            description.map((row: any) => [String(row.column_name), String(row.column_type)]),
        );
        const required = target === 'nodes' ? ['id', 'type'] : ['src', 'dst', 'type'];
        for (const key of required) {
            const column = typeof columnMap[key] === 'string' ? String(columnMap[key]) : key;
            assertSafeIdentifier(column, `columnMap.${key}`);
            if (!available.has(column)) {
                throw new DuckDbToolError(
                    DUCKDB_ERROR_CODES.invalidRequest,
                    `源文件缺少列 ${column}（${target}.${key}）。可用列：${Array.from(available.keys()).join(', ')}`,
                );
            }
        }

        const columnExpr = (key: string, fallback: string): string => {
            const mapped = typeof columnMap[key] === 'string' ? String(columnMap[key]) : key;
            if (!available.has(mapped)) return fallback;
            assertSafeIdentifier(mapped, `columnMap.${key}`);
            return mapped;
        };
        const stringExpr = (key: string, fallback: string): string => {
            const mapped = columnExpr(key, '');
            if (!mapped) return fallback;
            const type = available.get(mapped) || '';
            if (/^json$/i.test(type)) {
                return `json_extract_string(${mapped}, '$')`;
            }
            return `CAST(${mapped} AS VARCHAR)`;
        };
        const propsExpr = (key: string): string => {
            const mapped = columnExpr(key, '');
            if (!mapped) return 'NULL::JSON';
            const type = available.get(mapped) || '';
            if (/^(json|struct|map)\b/i.test(type) || /\[\]$/.test(type)) {
                return `to_json(${mapped})`;
            }
            return `CAST(${mapped} AS JSON)`;
        };

        const started = Date.now();
        await con.run('BEGIN TRANSACTION');
        try {
            if (mode === 'replace') {
                await con.run(target === 'nodes' ? 'DELETE FROM kg_nodes' : 'DELETE FROM kg_edges');
            }
            let result;
            if (target === 'nodes') {
                const select = `
                    SELECT ${stringExpr('id', 'NULL')} AS id,
                           ${stringExpr('type', 'NULL')} AS type,
                           ${stringExpr('name', 'NULL')} AS name,
                           ${propsExpr('props')} AS props
                    FROM ${sourceSql}`;
                result = await con.run(`
                    INSERT INTO kg_nodes (id, type, name, props)
                    SELECT id, type, COALESCE(name, ''), props FROM (${select}) s
                    WHERE id IS NOT NULL AND type IS NOT NULL
                    ON CONFLICT (id) DO UPDATE SET
                        type = excluded.type,
                        name = excluded.name,
                        props = COALESCE(excluded.props, kg_nodes.props),
                        updated_at = now()`);
            } else {
                const select = `
                    SELECT ${stringExpr('src', 'NULL')} AS src,
                           ${stringExpr('dst', 'NULL')} AS dst,
                           ${stringExpr('type', 'NULL')} AS type,
                           COALESCE(CAST(${columnExpr('weight', 'NULL')} AS DOUBLE), 1.0) AS weight,
                           ${propsExpr('props')} AS props
                    FROM ${sourceSql}`;
                result = await con.run(`
                    INSERT INTO kg_edges (src, dst, type, weight, props)
                    SELECT src, dst, type, weight, props FROM (${select}) s
                    WHERE src IS NOT NULL AND dst IS NOT NULL AND type IS NOT NULL
                    ON CONFLICT (src, dst, type) DO UPDATE SET
                        weight = excluded.weight,
                        props = COALESCE(excluded.props, kg_edges.props),
                        updated_at = now()`);
            }
            const attrScope: AttrScope = target === 'nodes' ? 'node' : 'edge';
            const graphRevision = await this.bumpGraphRevision();
            await con.run('COMMIT');
            const indexedRows = await this.rebuildScopeIndex(attrScope);
            const identityRows = target === 'nodes' ? await this.rebuildIdentityIndex() : 0;
            return {
                target,
                mode,
                format,
                path: filePath,
                columns: Array.from(available.keys()),
                changed: result.rowsChanged,
                graphRevision,
                indexedRows,
                identityRows,
                elapsedMs: Date.now() - started,
            };
        } catch (error) {
            await con.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }

    public async findItems(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
        const scopeParam = String(payload.scope || 'nodes').trim().toLowerCase();
        if (scopeParam !== 'nodes' && scopeParam !== 'edges') {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'scope 只支持 nodes / edges。');
        }
        const isNode = scopeParam === 'nodes';
        const started = Date.now();
        const predicates = normalizePredicates(payload.filter, 'filter');
        const propKeys = normalizePropKeys(payload.propKeys);
        const types = normalizeStringArray(payload.types, 'types');
        const limit = clampInt(payload.limit, 1, 500, 50);
        const defs = await this.loadAttrDefs(isNode ? 'node' : 'edge');
        const defMap = new Map(defs.map((def) => [def.key, def]));
        const undeclaredKeys = [...new Set(predicates.map((predicate) => predicate.key))]
            .filter((key) => !defMap.has(key));
        const params: SqlParam[] = [];
        const where: string[] = [];
        let usedIndex = false;

        for (const predicate of predicates) {
            const def = defMap.get(predicate.key);
            const candidate = def?.indexed
                ? this.buildIndexCandidateSql(isNode, def, predicate, params)
                : null;
            if (candidate) {
                where.push(candidate);
                usedIndex = true;
                continue;
            }
            const sql = buildAttrPredicateSql([predicate], isNode ? 'n' : 'e', params);
            if (sql) where.push(`(${sql})`);
        }

        if (types.length) {
            params.push(jsonListParam(types));
            where.push(`${isNode ? 'n' : 'e'}.type IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`);
        }
        if (!isNode) {
            const srcIds = normalizeStringArray(payload.srcIds, 'srcIds', 200);
            const dstIds = normalizeStringArray(payload.dstIds, 'dstIds', 200);
            if (srcIds.length) {
                params.push(jsonListParam(srcIds));
                where.push(`e.src IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`);
            }
            if (dstIds.length) {
                params.push(jsonListParam(dstIds));
                where.push(`e.dst IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`);
            }
        }

        const alias = isNode ? 'n' : 'e';
        const table = isNode ? 'kg_nodes n' : 'kg_edges e';
        const columns = isNode
            ? 'n.id, n.type, n.name'
            : 'e.src, e.dst, e.type, e.weight';
        const propsExpr = propKeys.length
            ? `, json_strip_nulls(json_object(${propKeys.map((key) => `'${key}', json_extract(${alias}.props, '$."${key}"')`).join(', ')})) AS props`
            : '';
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const order = isNode ? 'n.id' : 'e.src, e.dst, e.type';

        // 单次扫描同时拿到分页行与过滤后总数（窗口函数在 LIMIT 前计算），
        // 旧实现 count(*) + SELECT 各扫一遍 WHERE（属性过滤时是双倍开销）。
        const resultRows = await this.rows(
            `SELECT ${columns}${propsExpr}, count(*) OVER () AS __kg_total
             FROM ${table} ${whereSql} ORDER BY ${order} LIMIT ?`,
            [...params, limit],
        );
        const total = resultRows.length > 0 ? Number((resultRows[0] as any).__kg_total ?? 0) : 0;
        if (resultRows.length > 0) {
            for (const row of resultRows) delete (row as Record<string, unknown>).__kg_total;
        }
        const items = this.parsePropsRows(resultRows);
        return {
            scope: scopeParam,
            items,
            total,
            limit,
            truncated: total > items.length,
            usedIndex,
            undeclaredKeys,
            elapsedMs: Date.now() - started,
        };
    }

    private buildIndexCandidateSql(
        isNode: boolean,
        def: AttributeDefinition,
        predicate: AttrPredicate,
        params: SqlParam[],
    ): string | null {
        const value = predicate.value;
        const start = params.length;
        let condition: string | null = null;
        const numeric = def.value_type === 'number' || def.value_type === 'boolean' || def.value_type === 'date';

        switch (predicate.op) {
            case 'eq': {
                if (value === null || value === undefined) return null;
                if (def.value_type === 'number') {
                    params.push(Number(value));
                    condition = 'val_num = ?';
                } else if (def.value_type === 'boolean') {
                    params.push(value === true || value === 'true' ? 1 : 0);
                    condition = 'val_num = ?';
                } else if (def.value_type === 'date') {
                    const epoch = Date.parse(String(value));
                    if (!Number.isFinite(epoch)) return null;
                    params.push(epoch);
                    condition = 'val_num = ?';
                } else {
                    params.push(String(value));
                    condition = 'val_text = ?';
                }
                break;
            }
            case 'gt':
            case 'gte':
            case 'lt':
            case 'lte': {
                if (!numeric) return null;
                const operator = predicate.op === 'gt' ? '>'
                    : predicate.op === 'gte' ? '>='
                        : predicate.op === 'lt' ? '<' : '<=';
                if (def.value_type === 'date') {
                    const epoch = Date.parse(String(value));
                    if (!Number.isFinite(epoch)) return null;
                    params.push(epoch);
                } else if (def.value_type === 'boolean') {
                    params.push(value === true || value === 'true' ? 1 : 0);
                } else {
                    params.push(Number(value));
                }
                condition = `val_num ${operator} ?`;
                break;
            }
            case 'in': {
                const values = Array.isArray(value) ? value : [];
                if (!values.length) return null;
                if (def.value_type === 'boolean') {
                    params.push(jsonListParam(values.map((item) => (
                        item === true || item === 'true' ? '1' : '0'
                    ))));
                    condition = `val_num IN (SELECT CAST(json_extract_string(value, '$') AS DOUBLE) FROM json_each(?::JSON))`;
                } else if (def.value_type === 'number') {
                    params.push(jsonListParam(values.map((item) => String(item))));
                    condition = `val_num IN (SELECT CAST(json_extract_string(value, '$') AS DOUBLE) FROM json_each(?::JSON))`;
                } else if (def.value_type === 'date') {
                    params.push(jsonListParam(values.map((item) => String(item))));
                    condition = `val_num IN (SELECT epoch_ms(TRY_CAST(json_extract_string(value, '$') AS TIMESTAMP)) FROM json_each(?::JSON))`;
                } else {
                    params.push(jsonListParam(values.map((item) => String(item))));
                    condition = `val_text IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`;
                }
                break;
            }
            default:
                return null;
        }
        if (!condition) {
            params.length = start;
            return null;
        }
        // key 的 ? 在 SQL 中最先出现，需插到条件参数之前。
        params.splice(start, 0, def.key);

        return isNode
            ? `n.id IN (SELECT node_id FROM kg_node_props WHERE key = ? AND ${condition})`
            : `EXISTS (SELECT 1 FROM kg_edge_props p
                       WHERE p.src = e.src AND p.dst = e.dst AND p.type = e.type
                         AND p.key = ? AND ${condition})`;
    }

    // ─── 内部工具 ──────────────────────────────────────────

    private normalizeParams(value: unknown): SqlParam[] {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value)) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                'params 必须是标量数组（string/number/boolean/null）。',
            );
        }
        return value.map((item, index) => {
            if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
            if (typeof item === 'number' && Number.isFinite(item)) return item;
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                `params[${index}] 只支持标量；数组/对象请改写成 JSON 字符串再用 ?::JSON 解析。`,
            );
        });
    }

    private normalizeDirection(value: unknown): 'out' | 'in' | 'both' {
        const direction = String(value || 'both').trim().toLowerCase();
        if (direction === 'out' || direction === 'in' || direction === 'both') {
            return direction;
        }
        throw new DuckDbToolError(
            DUCKDB_ERROR_CODES.invalidRequest,
            'direction 只支持 out / in / both。',
        );
    }

    private normalizeFormat(value: unknown, allowed: string[]): string {
        const format = String(value || '').trim().toLowerCase();
        if (!allowed.includes(format)) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                `format 只支持 ${allowed.join(' / ')}。`,
            );
        }
        return format;
    }

    private inferFormat(filePath: string): string {
        const ext = path.extname(filePath).toLowerCase();
        if (ext === '.json' || ext === '.ndjson' || ext === '.jsonl') return 'json';
        if (ext === '.csv' || ext === '.tsv') return 'csv';
        if (ext === '.parquet') return 'parquet';
        throw new DuckDbToolError(
            DUCKDB_ERROR_CODES.invalidRequest,
            '无法从扩展名推断格式，请显式传 format。',
        );
    }

    private buildScanSql(filePath: string, format: string): string {
        const literal = this.escapeLiteral(filePath);
        if (format === 'json') return `read_json_auto('${literal}')`;
        if (format === 'csv') return `read_csv_auto('${literal}')`;
        return `read_parquet('${literal}')`;
    }

    private resolveWorkspaceFile(value: unknown, label: string): string {
        const workspaceRoot = this.openOptions?.workspaceRoot;
        if (!workspaceRoot) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.notOpen, 'DuckDB 尚未打开。');
        }
        const raw = this.requireString(value, label);
        const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceRoot, raw);
        const rel = path.relative(path.resolve(workspaceRoot), abs);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.pathRejected,
                `${label} 必须位于工作区内。`,
            );
        }
        if (/\.(duckdb|wal)(\.|$)/i.test(abs)) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.pathRejected,
                `禁止直接读写数据库文件（${path.basename(abs)}）。请通过 kg_* 工具操作。`,
            );
        }
        return abs;
    }

    private validateNodes(value: unknown): Record<string, unknown>[] {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value)) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'nodes 必须是数组。');
        }
        return value.map((item: any, index: number) => {
            if (!item || typeof item !== 'object') {
                throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, `nodes[${index}] 必须是对象。`);
            }
            const id = this.requireString(item.id, `nodes[${index}].id`);
            const type = this.requireString(item.type, `nodes[${index}].type`);
            const name = item.name === undefined || item.name === null
                ? ''
                : this.requireString(item.name, `nodes[${index}].name`);
            return { id, type, name, props: this.normalizeProps(item.props, `nodes[${index}].props`) };
        });
    }

    private validateEdges(value: unknown): Record<string, unknown>[] {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value)) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, 'edges 必须是数组。');
        }
        return value.map((item: any, index: number) => {
            if (!item || typeof item !== 'object') {
                throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, `edges[${index}] 必须是对象。`);
            }
            const src = this.requireString(item.src, `edges[${index}].src`);
            const dst = this.requireString(item.dst, `edges[${index}].dst`);
            const type = this.requireString(item.type, `edges[${index}].type`);
            const weight = item.weight === undefined || item.weight === null ? 1 : Number(item.weight);
            if (!Number.isFinite(weight)) {
                throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, `edges[${index}].weight 必须是数字。`);
            }
            return { src, dst, type, weight, props: this.normalizeProps(item.props, `edges[${index}].props`) };
        });
    }

    private normalizeProps(value: unknown, label: string): string | null {
        if (value === undefined || value === null) return null;
        let json: string;
        if (typeof value === 'string') {
            json = value;
        } else {
            json = JSON.stringify(value);
        }
        if (json.length > 64 * 1024) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.limitExceeded, `${label} 超过 64KB 限制。`);
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(json);
        } catch {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, `${label} 不是合法 JSON。`);
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new DuckDbToolError(
                DUCKDB_ERROR_CODES.invalidRequest,
                `${label} 必须是 JSON 对象（key-value），不支持数组或标量。`,
            );
        }
        return json;
    }

    private requireString(value: unknown, label: string): string {
        if (typeof value !== 'string' || !value.trim()) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.invalidRequest, `${label} 必须是非空字符串。`);
        }
        if (value.length > 512) {
            throw new DuckDbToolError(DUCKDB_ERROR_CODES.limitExceeded, `${label} 超过 512 字符限制。`);
        }
        return value.trim();
    }

    private escapeLiteral(value: string): string {
        return value.replace(/'/g, "''");
    }

    private async nodeDetails(ids: string[], propKeys: string[] = []): Promise<Record<string, unknown>[]> {
        if (!ids.length) return [];
        const propsExpr = this.buildPropsProjection('n', propKeys);
        return this.parsePropsRows(await this.rows(
            `SELECT n.id, n.type, n.name${propsExpr} FROM kg_nodes n
             WHERE n.id IN (SELECT json_extract_string(value, '$') FROM json_each(?::JSON))`,
            [jsonListParam(ids)],
        ));
    }

    private async edgeDetails(
        keys: { src: string; dst: string; type: string }[],
        propKeys: string[] = [],
    ): Promise<Record<string, unknown>[]> {
        const unique = Array.from(new Map(
            keys.map((key) => [`${key.src}\u001f${key.dst}\u001f${key.type}`, key]),
        ).values());
        if (!unique.length) return [];
        const propsExpr = this.buildPropsProjection('e', propKeys);
        return this.parsePropsRows(await this.rows(
            `SELECT e.src, e.dst, e.type, e.weight${propsExpr} FROM kg_edges e
             WHERE (e.src, e.dst, e.type) IN (
                SELECT json_extract_string(value, '$.src'),
                       json_extract_string(value, '$.dst'),
                       json_extract_string(value, '$.type')
                FROM json_each(?::JSON)
             )`,
            [JSON.stringify(unique)],
        ));
    }

    private async rows(sql: string, params: SqlParam[] = []): Promise<Record<string, unknown>[]> {
        const con = this.requireConnection();
        const reader = await con.runAndReadAll(sql, params);
        return reader.getRowObjectsJson() as Record<string, unknown>[];
    }

    private async scalar(sql: string, params: SqlParam[] = []): Promise<unknown> {
        const rows = await this.rows(sql, params);
        if (!rows.length) return undefined;
        return Object.values(rows[0])[0];
    }

    private async duckdbVersion(): Promise<string> {
        const value = await this.scalar('SELECT version() AS v');
        return String(value ?? 'unknown');
    }

    private async fileSize(filePath: string): Promise<number> {
        try {
            const stat = await fs.stat(filePath);
            return stat.size;
        } catch {
            return 0;
        }
    }
}

