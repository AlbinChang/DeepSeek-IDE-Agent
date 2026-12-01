/**
 * ESB TCP 目标配置文档（tcp-targets.json）的定位、解析与校验。
 *
 * 查找顺序：`$ESB_TCP_CONFIG_PATH` → `<工作区>/.esb-tcp/tcp-targets.json`
 *          → `<工作区>/esb-tcp-targets.json` → `~/.deepseek-ide-agent/esb-tcp-targets.json`。
 * 也允许不带配置文件：直接用 host/port 临时探测。
 */
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    ESB_TCP_ERROR_CODES,
    EsbTcpError,
    type EsbTcpMode,
    type EsbTcpProtocolConfig,
} from './esbTcpProtocol.js';
import {
    ESB_TCP_DEFAULT_PROTOCOL,
    ESB_TCP_LIMITS,
    normalizeMode,
    normalizeProtocol,
} from './esbTcpCodec.js';
import { clampInt } from './esbTcpUtil.js';

export interface EsbTcpTargetConfig {
    id: string;
    name?: string;
    description?: string;
    host: string;
    port: number;
    mode: EsbTcpMode;
    connectTimeoutMs: number;
    readTimeoutMs: number;
    protocol: EsbTcpProtocolConfig;
    tags?: string[];
}

export interface EsbTcpHistoryConfig {
    enabled: boolean;
    maxRecords: number;
    maxRequestChars: number;
}

export interface EsbTcpLimitsConfig {
    maxSessions: number;
    idleTimeoutMs: number;
    history: EsbTcpHistoryConfig;
}

export interface EsbTcpConfigDocument {
    /** 实际使用的配置文件；未找到时为 undefined（仅允许 host/port 临时探测） */
    path?: string;
    targets: EsbTcpTargetConfig[];
    limits: EsbTcpLimitsConfig;
    warnings: string[];
}

export const ESB_TCP_CONFIG_FILE = 'tcp-targets.json';
const WORKSPACE_CONFIG_DIR = '.esb-tcp';
const USER_CONFIG_DIR = '.deepseek-ide-agent';

export const ESB_TCP_DEFAULT_LIMITS: EsbTcpLimitsConfig = Object.freeze({
    maxSessions: 8,
    idleTimeoutMs: ESB_TCP_LIMITS.sessionIdleTimeoutDefaultMs,
    history: Object.freeze({ enabled: true, maxRecords: 200, maxRequestChars: 4_096 }),
});

/** 按优先级给出候选配置路径。 */
export function resolveEsbTcpConfigCandidates(
    workspaceRoot: string,
    env: NodeJS.ProcessEnv = process.env,
): string[] {
    const root = path.resolve(workspaceRoot);
    const candidates: string[] = [];
    if (env.ESB_TCP_CONFIG_PATH && env.ESB_TCP_CONFIG_PATH.trim()) {
        candidates.push(path.resolve(env.ESB_TCP_CONFIG_PATH.trim()));
    }
    candidates.push(path.join(root, WORKSPACE_CONFIG_DIR, ESB_TCP_CONFIG_FILE));
    candidates.push(path.join(root, ESB_TCP_CONFIG_FILE));
    candidates.push(path.join(root, 'esb-tcp-targets.json'));
    candidates.push(path.join(os.homedir(), USER_CONFIG_DIR, ESB_TCP_CONFIG_FILE));
    return candidates;
}

export async function resolveEsbTcpConfigPath(
    workspaceRoot: string,
    env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
    for (const candidate of resolveEsbTcpConfigCandidates(workspaceRoot, env)) {
        try {
            const stat = await fs.stat(candidate);
            if (stat.isFile()) return candidate;
        } catch {
            // 继续找下一个
        }
    }
    return undefined;
}

export const ESB_TCP_HISTORY_DIR = WORKSPACE_CONFIG_DIR;
export const ESB_TCP_HISTORY_FILE = 'history.jsonl';
export const ESB_TCP_EXPORT_DIR = `${WORKSPACE_CONFIG_DIR}/exports`;

function optionalString(value: unknown, label: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `${label} 必须是字符串。`);
    }
    const trimmed = value.trim();
    return trimmed.length ? trimmed : undefined;
}

function normalizePort(value: unknown, label: string): number {
    const num = typeof value === 'string' ? Number(value.trim()) : Number(value);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1 || num > 65_535) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `${label} 必须是 1~65535 的整数。`);
    }
    return num;
}

function normalizeTimeout(value: unknown, label: string, fallback: number, max: number): number {
    if (value === undefined || value === null || value === '') return fallback;
    const num = typeof value === 'string' ? Number(value.trim()) : Number(value);
    if (!Number.isFinite(num)) return fallback;
    const int = Math.trunc(num);
    if (int < 100 || int > max) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `${label} 必须在 100~${max} 毫秒之间，当前 ${int}。`);
    }
    return int;
}

function deriveTargetId(raw: Record<string, unknown>, host: string, port: number, index: number): string {
    const explicit = optionalString(raw.id ?? raw.name, `targets[${index}].id`);
    if (explicit) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(explicit)) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.configInvalid,
                `targets[${index}].id ${JSON.stringify(explicit)} 非法：只允许字母/数字/./_/-，长度 ≤64。`,
            );
        }
        return explicit;
    }
    const slug = `${host}-${port}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    return slug || `tcp-${index + 1}`;
}

function normalizeTarget(
    raw: unknown,
    index: number,
    defaults: { mode: EsbTcpMode; connectTimeoutMs: number; readTimeoutMs: number; protocol: EsbTcpProtocolConfig },
): EsbTcpTargetConfig {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `targets[${index}] 必须是对象。`);
    }
    const item = raw as Record<string, unknown>;
    const host = optionalString(item.host ?? item.ip ?? item.hostname, `targets[${index}].host`);
    if (!host) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `targets[${index}] 缺少 host（或 ip）。`);
    }
    const port = normalizePort(item.port ?? 9_000, `targets[${index}].port`);
    const tags = Array.isArray(item.tags)
        ? item.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0)
        : undefined;

    return {
        id: deriveTargetId(item, host, port, index),
        name: optionalString(item.name, `targets[${index}].name`),
        description: optionalString(item.description, `targets[${index}].description`),
        host,
        port,
        mode: normalizeMode(item.mode, defaults.mode),
        connectTimeoutMs: normalizeTimeout(
            item.connectTimeoutMs,
            `targets[${index}].connectTimeoutMs`,
            defaults.connectTimeoutMs,
            ESB_TCP_LIMITS.connectTimeoutMaxMs,
        ),
        readTimeoutMs: normalizeTimeout(
            item.readTimeoutMs,
            `targets[${index}].readTimeoutMs`,
            defaults.readTimeoutMs,
            ESB_TCP_LIMITS.readTimeoutMaxMs,
        ),
        protocol: normalizeProtocol(item.protocol, defaults.protocol),
        tags,
    };
}

function normalizeDefaults(raw: unknown): {
    mode: EsbTcpMode;
    connectTimeoutMs: number;
    readTimeoutMs: number;
    protocol: EsbTcpProtocolConfig;
} {
    const item = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    return {
        mode: normalizeMode(item.mode, 'SHORT'),
        connectTimeoutMs: normalizeTimeout(
            item.connectTimeoutMs,
            'defaults.connectTimeoutMs',
            ESB_TCP_LIMITS.connectTimeoutDefaultMs,
            ESB_TCP_LIMITS.connectTimeoutMaxMs,
        ),
        readTimeoutMs: normalizeTimeout(
            item.readTimeoutMs,
            'defaults.readTimeoutMs',
            ESB_TCP_LIMITS.readTimeoutDefaultMs,
            ESB_TCP_LIMITS.readTimeoutMaxMs,
        ),
        protocol: normalizeProtocol(item.protocol, ESB_TCP_DEFAULT_PROTOCOL),
    };
}

function normalizeLimits(raw: unknown): EsbTcpLimitsConfig {
    const item = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const historyRaw = (item.history && typeof item.history === 'object' && !Array.isArray(item.history)
        ? item.history
        : {}) as Record<string, unknown>;
    return {
        maxSessions: clampInt(item.maxSessions, 1, ESB_TCP_LIMITS.sessionsMax, ESB_TCP_DEFAULT_LIMITS.maxSessions),
        idleTimeoutMs: clampInt(
            item.idleTimeoutMs,
            30_000,
            3_600_000,
            ESB_TCP_DEFAULT_LIMITS.idleTimeoutMs,
        ),
        history: {
            enabled: historyRaw.enabled === undefined ? ESB_TCP_DEFAULT_LIMITS.history.enabled : historyRaw.enabled === true,
            maxRecords: clampInt(historyRaw.maxRecords, 1, 5_000, ESB_TCP_DEFAULT_LIMITS.history.maxRecords),
            maxRequestChars: clampInt(
                historyRaw.maxRequestChars,
                64,
                ESB_TCP_LIMITS.requestCharsMax,
                ESB_TCP_DEFAULT_LIMITS.history.maxRequestChars,
            ),
        },
    };
}

/** 读取并校验配置；文件缺失时返回空目标列表 + 提示（允许 host/port 临时探测）。 */
export async function loadEsbTcpConfig(
    workspaceRoot: string,
    options: { configPath?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<EsbTcpConfigDocument> {
    const env = options.env ?? process.env;
    const configPath = options.configPath
        ? path.resolve(options.configPath)
        : await resolveEsbTcpConfigPath(workspaceRoot, env);

    if (!configPath) {
        return {
            targets: [],
            limits: { ...ESB_TCP_DEFAULT_LIMITS, history: { ...ESB_TCP_DEFAULT_LIMITS.history } },
            warnings: [
                `未找到目标配置文档；在工作区创建 .esb-tcp/${ESB_TCP_CONFIG_FILE}，`
                + '或直接给 esb_tcp_send 传 host/port 做临时探测。格式见 docs/esb-tcp-worker.md。',
            ],
        };
    }

    let text: string;
    try {
        text = await fs.readFile(configPath, 'utf8');
    } catch (error) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.configInvalid,
            `读取配置文件失败：${configPath}`,
            { detail: (error as Error).message },
        );
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.configInvalid,
            `配置文件不是合法 JSON：${configPath}`,
            { detail: (error as Error).message },
        );
    }

    const warnings: string[] = [];
    let entries: unknown[];
    let defaultsRaw: unknown;
    let limitsRaw: unknown;
    let version = 1;

    if (Array.isArray(parsed)) {
        entries = parsed;
    } else if (parsed && typeof parsed === 'object') {
        const doc = parsed as Record<string, unknown>;
        version = Number(doc.version ?? 1) || 1;
        defaultsRaw = doc.defaults;
        limitsRaw = doc.limits;
        if (Array.isArray(doc.targets)) {
            entries = doc.targets;
        } else if (Array.isArray(doc.connections)) {
            entries = doc.connections;
        } else if (doc.host || doc.ip) {
            entries = [doc];
        } else {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.configInvalid,
                '配置文件缺少 targets 数组。',
                { detail: `path=${configPath}` },
            );
        }
    } else {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, '配置文件顶层必须是对象或数组。');
    }

    const defaults = normalizeDefaults(defaultsRaw);
    const limits = normalizeLimits(limitsRaw);
    const targets: EsbTcpTargetConfig[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < entries.length; index++) {
        const target = normalizeTarget(entries[index], index, defaults);
        const key = target.id.toLowerCase();
        if (seen.has(key)) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.configInvalid,
                `目标 id 重复：${target.id}（id 与 name 不区分大小写唯一）。`,
            );
        }
        seen.add(key);
        if (target.name) {
            const nameKey = target.name.toLowerCase();
            if (seen.has(nameKey)) {
                warnings.push(`目标名称与已有 id/name 重复：${target.name}（按 id 匹配时可能歧义）`);
            }
        }
        targets.push(target);
    }

    if (version !== 1) {
        warnings.push(`配置文档 version=${version}，当前实现按 v1 解析。`);
    }
    if (!targets.length) {
        warnings.push('配置文档里没有任何目标；请补充 targets，或直接给 esb_tcp_send 传 host/port。');
    }

    return { path: configPath, targets, limits, warnings };
}

/** 按 id 或 name（不区分大小写）定位目标；只有一个目标时允许省略。 */
export function findEsbTcpTarget(
    targets: readonly EsbTcpTargetConfig[],
    reference: unknown,
): EsbTcpTargetConfig {
    const ref = typeof reference === 'string' ? reference.trim() : '';
    const ids = targets.map((target) => target.id).join(', ');

    if (!ref) {
        if (targets.length === 1) return targets[0];
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.invalidRequest,
            targets.length
                ? `存在多个目标，必须指定 target。可选：${ids}`
                : '没有可用的 TCP 目标：请给 target 指定配置项，或传 host/port 临时探测。',
        );
    }

    const lower = ref.toLowerCase();
    const exact = targets.find((target) => target.id.toLowerCase() === lower);
    if (exact) return exact;
    const byName = targets.find((target) => target.name?.toLowerCase() === lower);
    if (byName) return byName;

    throw new EsbTcpError(
        ESB_TCP_ERROR_CODES.invalidRequest,
        `未找到目标 ${JSON.stringify(ref)}。可选：${ids || '(无，请先创建 .esb-tcp/tcp-targets.json)'}`,
    );
}

/** 目标摘要（用于工具输出，避免重复打印冗长字段）。 */
export function describeTarget(target: EsbTcpTargetConfig): string {
    return `${target.host}:${target.port} · mode=${target.mode}`
        + ` · connect=${target.connectTimeoutMs}ms · read=${target.readTimeoutMs}ms`;
}
