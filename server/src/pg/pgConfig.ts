/**
 * PostgreSQL 连接配置文档（pg-connections.json）的定位、校验与脱敏。
 *
 * 文档格式（对象或裸数组均可）：
 * {
 *   "version": 1,
 *   "connections": [
 *     { "id": "crm-prod", "host": "10.0.0.12", "port": 5432, "database": "crm",
 *       "schema": "public", "user": "crm_ro", "password": "${CRM_DB_PASSWORD}" }
 *   ]
 * }
 *
 * 密码只在本进程内展开，永远不会出现在工具输出、日志或错误信息里。
 */
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PG_ERROR_CODES, PgToolError } from './pgProtocol.js';
import { PG_LIMITS, assertConnectionId, assertSafeIdentifier } from './pgSqlGuard.js';

export type PgSslMode = 'disable' | 'prefer' | 'require' | 'no-verify' | 'verify-ca' | 'verify-full';

export interface PgSslConfig {
    rejectUnauthorized?: boolean;
    ca?: string;
    cert?: string;
    key?: string;
}

export interface PgConnectionConfig {
    id: string;
    name?: string;
    description?: string;
    host: string;
    port: number;
    database: string;
    schema: string;
    user: string;
    /** 已展开的真实密码；只存在于内存与 Worker 进程。 */
    password?: string;
    ssl?: boolean | PgSslMode | PgSslConfig;
    applicationName?: string;
    maxRows?: number;
    statementTimeoutMs?: number;
    connectTimeoutMs?: number;
    tags?: string[];
}

export interface PgMaskedConnection {
    id: string;
    name?: string;
    description?: string;
    host: string;
    port: number;
    database: string;
    schema: string;
    user: string;
    hasPassword: boolean;
    ssl: string;
    applicationName?: string;
    tags?: string[];
}

export interface PgConfigDocument {
    path: string;
    connections: PgConnectionConfig[];
    warnings: string[];
}

export interface PgConfigLoadOptions {
    /** 显式指定配置文件（优先级最高）。 */
    configPath?: string;
    env?: NodeJS.ProcessEnv;
}

const CONFIG_FILE_NAME = 'pg-connections.json';
const USER_CONFIG_DIR = '.deepseek-ide-agent';
const WORKSPACE_CONFIG_DIR = '.pg';

/** 配置查找顺序：显式路径 → 工作区 .pg/ → 工作区根 → 用户目录。 */
export function resolvePgConfigCandidates(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string[] {
    const root = path.resolve(workspaceRoot);
    const candidates: string[] = [];
    if (env.PG_CONFIG_PATH && env.PG_CONFIG_PATH.trim()) {
        candidates.push(path.resolve(env.PG_CONFIG_PATH.trim()));
    }
    candidates.push(path.join(root, WORKSPACE_CONFIG_DIR, CONFIG_FILE_NAME));
    candidates.push(path.join(root, CONFIG_FILE_NAME));
    candidates.push(path.join(os.homedir(), USER_CONFIG_DIR, CONFIG_FILE_NAME));
    return candidates;
}

export async function resolvePgConfigPath(
    workspaceRoot: string,
    env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
    for (const candidate of resolvePgConfigCandidates(workspaceRoot, env)) {
        try {
            const stat = await fs.stat(candidate);
            if (stat.isFile()) return candidate;
        } catch {
            // 继续找下一个
        }
    }
    return undefined;
}

function expandEnvRefs(value: string, env: NodeJS.ProcessEnv, label: string): string {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
        const resolved = env[name];
        if (resolved === undefined) {
            throw new PgToolError(
                PG_ERROR_CODES.configInvalid,
                `${label} 引用的环境变量 ${name} 未设置。`,
                { hint: '请先导出该环境变量，或把 password 改为明文 / passwordFile。' },
            );
        }
        return resolved;
    });
}

function optionalString(value: unknown, label: string, env: NodeJS.ProcessEnv): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, `${label} 必须是字符串。`);
    }
    const expanded = expandEnvRefs(value.trim(), env, label);
    return expanded.length ? expanded : undefined;
}

function normalizeSsl(value: unknown, label: string): boolean | PgSslConfig | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const mode = value.trim().toLowerCase();
        switch (mode) {
            case 'disable': return false;
            case 'prefer': return undefined;
            case 'require':
            case 'no-verify':
                return { rejectUnauthorized: false };
            case 'verify-ca':
            case 'verify-full':
                return { rejectUnauthorized: true };
            default:
                throw new PgToolError(
                    PG_ERROR_CODES.configInvalid,
                    `${label} 不支持 ${JSON.stringify(value)}；可用 disable / prefer / require / verify-ca / verify-full。`,
                );
        }
    }
    if (typeof value === 'object' && !Array.isArray(value)) {
        return value as PgSslConfig;
    }
    throw new PgToolError(PG_ERROR_CODES.configInvalid, `${label} 必须是布尔值、字符串或对象。`);
}

function describeSsl(value: PgConnectionConfig['ssl']): string {
    if (value === undefined) return 'prefer';
    if (value === false) return 'disable';
    if (value === true) return 'require';
    if (typeof value === 'string') return value;
    return value.rejectUnauthorized === false ? 'require(no-verify)' : 'verify-full';
}

function normalizeOptionalInt(value: unknown, label: string, min: number, max: number): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const num = Number(value);
    if (!Number.isFinite(num)) {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, `${label} 必须是数字。`);
    }
    const int = Math.trunc(num);
    if (int < min || int > max) {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, `${label} 必须在 ${min}~${max} 之间，当前 ${int}。`);
    }
    return int;
}

function deriveConnectionId(raw: Record<string, unknown>, database: string, index: number): string {
    const explicit = raw.id ?? raw.name;
    if (explicit !== undefined && explicit !== null && String(explicit).trim()) {
        return assertConnectionId(String(explicit));
    }
    const slug = database.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    return assertConnectionId(slug || `pg-${index + 1}`);
}

async function readPassword(
    raw: Record<string, unknown>,
    label: string,
    env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
    const inline = optionalString(raw.password, `${label}.password`, env);
    const envName = optionalString(raw.passwordEnv, `${label}.passwordEnv`, env);
    const filePath = optionalString(raw.passwordFile, `${label}.passwordFile`, env);

    const sources = [inline !== undefined, envName !== undefined, filePath !== undefined].filter(Boolean).length;
    if (sources > 1) {
        throw new PgToolError(
            PG_ERROR_CODES.configInvalid,
            `${label} 只能配置 password / passwordEnv / passwordFile 中的一种。`,
        );
    }
    if (envName) {
        const value = env[envName];
        if (value === undefined) {
            throw new PgToolError(
                PG_ERROR_CODES.configInvalid,
                `${label}.passwordEnv 指向的环境变量 ${envName} 未设置。`,
            );
        }
        return value;
    }
    if (filePath) {
        try {
            const content = await fs.readFile(path.resolve(filePath), 'utf8');
            return content.replace(/\r?\n$/, '');
        } catch (error) {
            throw new PgToolError(
                PG_ERROR_CODES.configInvalid,
                `${label}.passwordFile 读取失败：${(error as Error).message}`,
            );
        }
    }
    return inline;
}

async function normalizeConnection(
    raw: unknown,
    index: number,
    env: NodeJS.ProcessEnv,
): Promise<PgConnectionConfig> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, `connections[${index}] 必须是对象。`);
    }
    const item = raw as Record<string, unknown>;
    const label = `connections[${index}]`;

    const host = optionalString(item.host ?? item.ip ?? item.hostname, `${label}.host`, env);
    if (!host) {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, `${label} 缺少 host（或 ip）。`);
    }

    const port = normalizeOptionalInt(item.port, `${label}.port`, 1, 65535) ?? 5432;

    const database = optionalString(item.database ?? item.dbname ?? item.db, `${label}.database`, env);
    if (!database) {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, `${label} 缺少 database（或 dbname）。`);
    }

    const user = optionalString(item.user ?? item.username, `${label}.user`, env);
    if (!user) {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, `${label} 缺少 user。`);
    }

    const rawSchema = optionalString(item.schema, `${label}.schema`, env) ?? 'public';
    const schema = assertSafeIdentifier(rawSchema, `${label}.schema`);

    const id = deriveConnectionId(item, database, index);
    const password = await readPassword(item, label, env);

    const tags = Array.isArray(item.tags)
        ? item.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0)
        : undefined;

    return {
        id,
        name: optionalString(item.name, `${label}.name`, env),
        description: optionalString(item.description, `${label}.description`, env),
        host,
        port,
        database,
        schema,
        user,
        password,
        ssl: normalizeSsl(item.ssl, `${label}.ssl`),
        applicationName: optionalString(item.applicationName, `${label}.applicationName`, env),
        maxRows: normalizeOptionalInt(item.maxRows, `${label}.maxRows`, 1, PG_LIMITS.queryRowsMax),
        statementTimeoutMs: normalizeOptionalInt(
            item.statementTimeoutMs,
            `${label}.statementTimeoutMs`,
            1_000,
            PG_LIMITS.statementTimeoutMaxMs,
        ),
        connectTimeoutMs: normalizeOptionalInt(
            item.connectTimeoutMs,
            `${label}.connectTimeoutMs`,
            1_000,
            PG_LIMITS.connectTimeoutMaxMs,
        ),
        tags,
    };
}

/** 解析并校验配置文档；任何非法条目都会带上可读的定位信息。 */
export async function loadPgConfig(
    workspaceRoot: string,
    options: PgConfigLoadOptions = {},
): Promise<PgConfigDocument> {
    const env = options.env ?? process.env;
    const configPath = options.configPath
        ? path.resolve(options.configPath)
        : await resolvePgConfigPath(workspaceRoot, env);

    if (!configPath) {
        throw new PgToolError(
            PG_ERROR_CODES.configInvalid,
            '未找到 PostgreSQL 连接配置文档。',
            {
                hint: `在工作区创建 .pg/${CONFIG_FILE_NAME}（或工作区根目录的 ${CONFIG_FILE_NAME}），`
                    + '或设置 PG_CONFIG_PATH 指向配置文件。格式见 docs/pg-session-worker.md。',
            },
        );
    }

    let text: string;
    try {
        text = await fs.readFile(configPath, 'utf8');
    } catch (error) {
        throw new PgToolError(
            PG_ERROR_CODES.configInvalid,
            `读取配置文件失败：${configPath}`,
            { detail: (error as Error).message },
        );
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        throw new PgToolError(
            PG_ERROR_CODES.configInvalid,
            `配置文件不是合法 JSON：${configPath}`,
            { detail: (error as Error).message },
        );
    }

    const warnings: string[] = [];
    let entries: unknown[];
    let version = 1;

    if (Array.isArray(parsed)) {
        entries = parsed;
    } else if (parsed && typeof parsed === 'object') {
        const doc = parsed as Record<string, unknown>;
        version = Number(doc.version ?? 1) || 1;
        if (Array.isArray(doc.connections)) {
            entries = doc.connections;
        } else if (doc.host || doc.ip) {
            // 单连接速写：整个对象就是一条连接
            entries = [doc];
        } else {
            throw new PgToolError(
                PG_ERROR_CODES.configInvalid,
                '配置文件缺少 connections 数组。',
                { detail: `path=${configPath}` },
            );
        }
    } else {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, '配置文件顶层必须是对象或数组。');
    }

    if (!entries.length) {
        throw new PgToolError(PG_ERROR_CODES.configInvalid, '配置文件里没有任何连接。');
    }

    const connections: PgConnectionConfig[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < entries.length; index++) {
        const connection = await normalizeConnection(entries[index], index, env);
        const key = connection.id.toLowerCase();
        if (seen.has(key)) {
            throw new PgToolError(
                PG_ERROR_CODES.configInvalid,
                `连接 id 重复：${connection.id}（id 与 name 不区分大小写唯一）。`,
            );
        }
        seen.add(key);
        if (connection.name) {
            const nameKey = connection.name.toLowerCase();
            if (seen.has(nameKey)) {
                warnings.push(`连接名称与已有 id/name 重复：${connection.name}（按 id 匹配时可能歧义）`);
            }
        }
        if (!connection.password) {
            warnings.push(`连接 ${connection.id} 未配置密码，将依赖 .pgpass / trust / peer 认证。`);
        }
        connections.push(connection);
    }

    if (version !== 1) {
        warnings.push(`配置文档 version=${version}，当前实现按 v1 解析。`);
    }

    return { path: configPath, connections, warnings };
}

/** 按 id 或 name（不区分大小写）定位连接；只有一条时允许省略。 */
export function findPgConnection(
    connections: readonly PgConnectionConfig[],
    reference: unknown,
): PgConnectionConfig {
    const ref = typeof reference === 'string' ? reference.trim() : '';
    const ids = connections.map((connection) => connection.id).join(', ');

    if (!ref) {
        if (connections.length === 1) return connections[0];
        throw new PgToolError(
            PG_ERROR_CODES.invalidRequest,
            `存在多个连接，必须指定 connection。可选：${ids}`,
        );
    }

    const lower = ref.toLowerCase();
    const exact = connections.find((connection) => connection.id.toLowerCase() === lower);
    if (exact) return exact;

    const byName = connections.find((connection) => connection.name?.toLowerCase() === lower);
    if (byName) return byName;

    throw new PgToolError(
        PG_ERROR_CODES.invalidRequest,
        `未找到连接 ${JSON.stringify(ref)}。可选：${ids}`,
    );
}

export function maskPgConnection(connection: PgConnectionConfig): PgMaskedConnection {
    return {
        id: connection.id,
        name: connection.name,
        description: connection.description,
        host: connection.host,
        port: connection.port,
        database: connection.database,
        schema: connection.schema,
        user: connection.user,
        hasPassword: Boolean(connection.password),
        ssl: describeSsl(connection.ssl),
        applicationName: connection.applicationName,
        tags: connection.tags,
    };
}

const SECRET_PATTERNS: RegExp[] = [
    /\bpassword\s*=\s*(?:'[^']*'|"[^"]*"|[^\s,;]+)/gi,
    /\bPGPASSWORD\s*=\s*[^\s,;]+/gi,
    /("password"\s*:\s*")[^"]*(")/gi,
];

/** 把错误/日志文本里可能出现的密码彻底抹掉（含连接串形式）。 */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[] = []): string {
    let out = text;
    for (const secret of secrets) {
        if (!secret || secret.length < 3) continue;
        out = out.split(secret).join('***');
    }
    for (const pattern of SECRET_PATTERNS) {
        out = out.replace(pattern, (match) => {
            const index = match.indexOf('=');
            if (index > 0) return `${match.slice(0, index)}=***`;
            return '***';
        });
    }
    return out;
}

/** 工具输出用：host:port/database · schema · user。 */
export function describePgTarget(connection: PgConnectionConfig): string {
    return `${connection.host}:${connection.port}/${connection.database} · schema=${connection.schema} · user=${connection.user}`;
}
