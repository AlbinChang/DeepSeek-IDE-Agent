/**
 * PlaywrightStateStore — 浏览器登录态（cookie/localStorage）与表单记忆的工作区级存储
 *
 * 为什么需要这一层：
 * - `@playwright/mcp` 的 `browser_storage_state` / `browser_set_storage_state` 属于
 *   `--caps=storage` 的 opt-in 工具，默认不注册；
 * - 即使能用，它的文件落在会话 output 目录，而会话目录每次自动化测试都不同，
 *   于是「登录一次、下次复用」在结构上就不可能；
 * - 持久 profile（`--user-data-dir`）看起来能跨会话，但同一 profile 只能被一个
 *   浏览器实例占用，多会话并发会直接冲突。
 *
 * 因此这里把状态收敛到**工作区级、按 userId 分桶**的固定路径：
 *   <workspace>/.playwright/state/<userId>/<label>.json     登录态（Playwright storageState 格式）
 *   <workspace>/.playwright/forms/<userId>/<host>/<label>.json  表单记忆
 *
 * 设计约束：
 * - cookie 值属于敏感数据：本模块只做落盘与统计，**不在日志/返回值里输出 cookie 值**；
 * - 自动覆盖必须有守卫（`shouldAdoptStorageState`），避免「登出页面的空状态」把登录态冲掉；
 * - 写入串行 + 原子（先写临时文件再 rename），避免并发半截文件；
 * - 所有输入都做大小与数量上限，避免被超大 storage state 拖死。
 */

import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';

// ============================================================
// 常量与类型
// ============================================================

/** 状态目录（相对工作区根） */
export const PLAYWRIGHT_STATE_DIR = '.playwright';

/** 登录态文件大小上限（4 MiB，正常站点远小于此） */
export const MAX_STORAGE_STATE_BYTES = 4 * 1024 * 1024;

/** 单个 cookie 数量上限，超出按「先保留 session cookie」裁剪 */
export const MAX_STORAGE_COOKIES = 2000;

/** 表单记忆文件大小上限 */
export const MAX_FORM_MEMORY_BYTES = 512 * 1024;

/** 单次表单记忆字段数上限 */
export const MAX_FORM_FIELDS = 200;

/** 单字段值长度上限 */
export const MAX_FORM_VALUE_LENGTH = 2000;

/** 持久化模式 */
export type PlaywrightPersistMode = 'storage' | 'profile' | 'off';

/** Playwright storageState cookie（expires 单位为秒，-1 表示会话 cookie） */
export interface PlaywrightCookieRecord {
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: string;
}

/** Playwright storageState origin */
export interface PlaywrightOriginRecord {
    origin: string;
    localStorage?: Array<{ name: string; value: string }>;
}

export interface PlaywrightStorageSnapshot {
    cookies: PlaywrightCookieRecord[];
    origins: PlaywrightOriginRecord[];
}

/** 登录态摘要：只含可安全输出的统计信息 */
export interface PlaywrightStorageSummary {
    cookieCount: number;
    sessionCookieCount: number;
    domains: string[];
    originCount: number;
    localStorageEntryCount: number;
    /** 最早过期的持久 cookie 时间戳（ms）；无持久 cookie 时为 null */
    earliestExpiry: number | null;
}

/** 自动覆盖决策 */
export interface StorageAdoptionDecision {
    adopt: boolean;
    reason: 'empty' | 'bootstrap' | 'superset' | 'subset' | 'unchanged' | 'invalid';
    /** subset 时缺失的 cookie 键（domain|path|name），便于诊断，不含值 */
    missingKeys?: string[];
}

/** 表单字段记录（password 等敏感字段永不记录） */
export interface FormFieldRecord {
    key: string;
    name?: string;
    id?: string;
    label?: string;
    type: string;
    value: string;
}

export interface FormMemoryRecord {
    host: string;
    url: string;
    savedAt: number;
    fields: FormFieldRecord[];
}

// ============================================================
// 模式解析
// ============================================================

/**
 * 解析持久化模式。
 * - `storage`（默认）：isolated 浏览器 + 工作区级 storageState 文件，
 *   加载登录态、并发安全（不占用 profile 锁），是本产品的主路径；
 * - `profile`：工作区级持久 profile，跨会话保留全部浏览器数据，
 *   但同一工作区同时只能有一个浏览器实例（并发会冲突）；
 * - `off`：会话级临时 profile，不跨会话（旧行为，保留兼容）。
 */
export function resolvePlaywrightPersistMode(env: NodeJS.ProcessEnv = process.env): PlaywrightPersistMode {
    const raw = String(env.BROWSER_MCP_PERSIST_MODE || '').trim().toLowerCase();
    if (raw === 'off' || raw === 'disabled' || raw === 'none') return 'off';
    if (raw === 'profile' || raw === 'persistent') return 'profile';
    if (raw === 'storage' || raw === 'state' || raw === 'storage-state') return 'storage';
    // 显式要求完全隔离（内存 profile、不加载任何登录态）时尊重旧开关
    if (String(env.BROWSER_MCP_ISOLATED || '').trim().toLowerCase() === 'true') return 'off';
    return 'storage';
}

/** 解析 `--caps` 追加值，保证 `storage` 一定在列表里（去重、保序） */
export function withStorageCapability(rawCaps: string | undefined, extra: string[] = []): string {
    const parsed = String(rawCaps || '')
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
    for (const item of ['storage', ...extra]) {
        if (!parsed.includes(item)) parsed.push(item);
    }
    return parsed.join(',');
}

// ============================================================
// 路径解析
// ============================================================

/** 把任意字符串压成安全的单段路径（保留 Unicode 字母数字，拒绝穿越） */
export function safeSegment(value: string | undefined, fallback = 'default'): string {
    const trimmed = String(value || '').trim();
    if (!trimmed) return fallback;
    const cleaned = trimmed
        .replace(/[^\p{L}\p{N}._@-]/gu, '_')
        // 即使不含分隔符，`..` 也容易被后续拼接误用：折叠成单点再去掉首尾点
        .replace(/\.{2,}/g, '.')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 64);
    return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

/** 工作区级状态根目录（跨会话稳定） */
export function playwrightStateRoot(workspaceRoot: string, userId: string): string {
    return path.join(workspaceRoot, PLAYWRIGHT_STATE_DIR, 'state', safeSegment(userId));
}

/** 登录态文件路径 */
export function storageStateFile(workspaceRoot: string, userId: string, label = 'default'): string {
    return path.join(playwrightStateRoot(workspaceRoot, userId), `${safeSegment(label, 'default')}.json`);
}

/** 表单记忆目录 */
export function formMemoryDir(workspaceRoot: string, userId: string, host: string): string {
    return path.join(workspaceRoot, PLAYWRIGHT_STATE_DIR, 'forms', safeSegment(userId), safeSegment(host, 'unknown-host'));
}

/** 表单记忆文件路径 */
export function formMemoryFile(workspaceRoot: string, userId: string, host: string, label = 'default'): string {
    return path.join(formMemoryDir(workspaceRoot, userId, host), `${safeSegment(label, 'default')}.json`);
}

/** 从 URL 取 host（用于表单分桶）；非法 URL 归到 unknown-host */
export function hostOfUrl(url: string | undefined): string {
    const raw = String(url || '').trim();
    if (!raw) return 'unknown-host';
    try {
        const parsed = new URL(raw);
        return parsed.host || 'unknown-host';
    } catch {
        return 'unknown-host';
    }
}

// ============================================================
// storageState 规范化与统计
// ============================================================

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/** cookie 键：同 domain/path/name 视为同一个 cookie */
export function cookieKey(cookie: PlaywrightCookieRecord): string {
    return `${cookie.domain}|${cookie.path}|${cookie.name}`;
}

/**
 * 规范化 storageState：
 * - 丢掉结构非法项、已过期 cookie、重复 cookie；
 * - 按时长/数量上限裁剪，超出时优先保留会话 cookie（保登录态）；
 * - 不做域名白名单过滤（由调用方决定），但会截断超长值。
 */
export function normalizeStorageState(
    raw: unknown,
    options: { now?: number; maxCookies?: number; maxValueLength?: number } = {},
): PlaywrightStorageSnapshot {
    const now = options.now ?? Date.now();
    const maxCookies = options.maxCookies ?? MAX_STORAGE_COOKIES;
    const maxValueLength = options.maxValueLength ?? 8192;

    const source = isObject(raw) ? raw : {};
    const rawCookies = Array.isArray(source.cookies) ? source.cookies : [];
    const rawOrigins = Array.isArray(source.origins) ? source.origins : [];

    const seen = new Set<string>();
    const sessionCookies: PlaywrightCookieRecord[] = [];
    const persistentCookies: PlaywrightCookieRecord[] = [];

    for (const item of rawCookies) {
        if (!isObject(item)) continue;
        const name = asString(item.name);
        const domain = asString(item.domain);
        const cookiePath = asString(item.path) || '/';
        if (!name || !domain) continue;

        const rawExpires = item.expires;
        const expires = typeof rawExpires === 'number' && Number.isFinite(rawExpires) ? rawExpires : -1;
        // expires 单位是秒；-1 或 0 表示会话 cookie
        const isSession = expires <= 0;
        if (!isSession && expires * 1000 <= now) continue;

        const cookie: PlaywrightCookieRecord = {
            name,
            value: asString(item.value).slice(0, maxValueLength),
            domain,
            path: cookiePath,
            expires,
        };
        if (typeof item.httpOnly === 'boolean') cookie.httpOnly = item.httpOnly;
        if (typeof item.secure === 'boolean') cookie.secure = item.secure;
        if (typeof item.sameSite === 'string' && item.sameSite) cookie.sameSite = item.sameSite;

        const key = cookieKey(cookie);
        if (seen.has(key)) continue;
        seen.add(key);
        (isSession ? sessionCookies : persistentCookies).push(cookie);
    }

    // 会话 cookie 优先保留（登录态通常就是会话 cookie）
    const cookies = [...sessionCookies, ...persistentCookies].slice(0, Math.max(0, maxCookies));

    const origins: PlaywrightOriginRecord[] = [];
    for (const item of rawOrigins) {
        if (!isObject(item)) continue;
        const origin = asString(item.origin);
        if (!origin) continue;
        const entries = Array.isArray(item.localStorage) ? item.localStorage : [];
        const localStorage: Array<{ name: string; value: string }> = [];
        for (const entry of entries) {
            if (!isObject(entry)) continue;
            const entryName = asString(entry.name);
            if (!entryName) continue;
            localStorage.push({ name: entryName, value: asString(entry.value).slice(0, maxValueLength) });
        }
        origins.push({ origin, localStorage });
    }

    return { cookies, origins };
}

/** 统计摘要（可用于展示与日志，绝不含 cookie 值） */
export function summarizeStorageState(snapshot: PlaywrightStorageSnapshot): PlaywrightStorageSummary {
    const domains = Array.from(new Set(snapshot.cookies.map((cookie) => cookie.domain))).sort();
    const sessionCookieCount = snapshot.cookies.filter((cookie) => !cookie.expires || cookie.expires <= 0).length;
    let earliestExpiry: number | null = null;
    for (const cookie of snapshot.cookies) {
        if (!cookie.expires || cookie.expires <= 0) continue;
        const at = cookie.expires * 1000;
        if (earliestExpiry === null || at < earliestExpiry) earliestExpiry = at;
    }
    return {
        cookieCount: snapshot.cookies.length,
        sessionCookieCount,
        domains,
        originCount: snapshot.origins.length,
        localStorageEntryCount: snapshot.origins.reduce(
            (sum, origin) => sum + (origin.localStorage?.length || 0),
            0,
        ),
        earliestExpiry,
    };
}

/**
 * 自动覆盖守卫。
 *
 * 自动化测试里最常见的坑：脚本跑完停在登出页 / 登录页，此时导出的是空 cookie，
 * 若无条件覆盖，「登录一次就永久复用」会在第二次运行后失效。因此只有满足：
 * - 新状态非空；
 * - 旧状态里的每个 cookie 仍然存在（超集）；
 * 才允许自动覆盖。显式保存（用户主动调用工具）不受此限制。
 */
export function shouldAdoptStorageState(
    next: PlaywrightStorageSnapshot,
    previous: PlaywrightStorageSnapshot | null,
): StorageAdoptionDecision {
    const nextNonEmpty = next.cookies.length > 0 || next.origins.some((origin) => (origin.localStorage?.length || 0) > 0);
    if (!nextNonEmpty) return { adopt: false, reason: 'empty' };
    if (!previous) return { adopt: true, reason: 'bootstrap' };

    const previousKeys = new Set(previous.cookies.map(cookieKey));
    if (previousKeys.size === 0) return { adopt: true, reason: 'bootstrap' };

    const nextKeys = new Set(next.cookies.map(cookieKey));
    const missingKeys = Array.from(previousKeys).filter((key) => !nextKeys.has(key));
    if (missingKeys.length > 0) return { adopt: false, reason: 'subset', missingKeys };

    if (nextKeys.size > previousKeys.size) return { adopt: true, reason: 'superset' };
    return { adopt: false, reason: 'unchanged' };
}

/** 摘要文本（供工具返回） */
export function formatStorageStateSummary(
    summary: PlaywrightStorageSummary,
    meta: { path?: string; savedAt?: number } = {},
): string {
    const parts: string[] = [];
    parts.push(`cookie ${summary.cookieCount} 个（其中会话型 ${summary.sessionCookieCount} 个）`);
    parts.push(`域名 ${summary.domains.length} 个${summary.domains.length ? `：${summary.domains.slice(0, 8).join(', ')}${summary.domains.length > 8 ? ' …' : ''}` : ''}`);
    if (summary.originCount > 0) {
        parts.push(`localStorage：${summary.originCount} 个来源 / ${summary.localStorageEntryCount} 条`);
    }
    if (summary.earliestExpiry) {
        parts.push(`最早过期：${new Date(summary.earliestExpiry).toISOString()}`);
    }
    if (meta.path) parts.push(`文件：${meta.path}`);
    if (meta.savedAt) parts.push(`保存于：${new Date(meta.savedAt).toISOString()}`);
    return parts.join('；');
}

// ============================================================
// 文件读写（串行 + 原子 + 上限）
// ============================================================

/** 同一路径的写入串行化，避免并发写出现半截文件 */
const writeQueues = new Map<string, Promise<unknown>>();

async function withWriteQueue<T>(filePath: string, task: () => Promise<T>): Promise<T> {
    const previous = writeQueues.get(filePath) || Promise.resolve();
    const next = previous.then(task, task);
    // 存的必须是同一个 Promise 引用，否则 finally 里的比较永远不成立，队列会泄漏
    const stored = next.catch(() => undefined);
    writeQueues.set(filePath, stored);
    try {
        return await next;
    } finally {
        if (writeQueues.get(filePath) === stored) writeQueues.delete(filePath);
    }
}

/** 原子写：临时文件 + rename（Windows 下目标存在时先删） */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
        await fs.writeFile(tempPath, content, { encoding: 'utf-8' });
        try {
            await fs.rename(tempPath, filePath);
        } catch {
            // Windows: rename 到已存在文件可能失败，退化为「删除后重命名」
            await fs.rm(filePath, { force: true }).catch(() => undefined);
            await fs.rename(tempPath, filePath);
        }
    } finally {
        // 两级 rename 都失败时（目标被占用/只读）不能留下 .tmp：登录态与表单记忆写入频率高，残留会累积。
        await fs.rm(tempPath, { force: true }).catch(() => undefined);
    }
}

/** 读取登录态文件；不存在或损坏返回 null（不抛错，让上层走「无登录态」路径） */
export async function readStorageStateFile(
    filePath: string,
    options: { now?: number } = {},
): Promise<PlaywrightStorageSnapshot | null> {
    try {
        const raw = await fs.readFile(filePath, 'utf-8');
        if (raw.length > MAX_STORAGE_STATE_BYTES) return null;
        return normalizeStorageState(JSON.parse(raw), { now: options.now });
    } catch {
        return null;
    }
}

/** 写登录态文件（串行 + 原子 + 上限校验） */
export async function writeStorageStateFile(
    filePath: string,
    snapshot: PlaywrightStorageSnapshot,
): Promise<{ bytes: number }> {
    const content = JSON.stringify(snapshot, null, 2);
    const bytes = Buffer.byteLength(content, 'utf-8');
    if (bytes > MAX_STORAGE_STATE_BYTES) {
        throw new Error(
            `登录态数据过大（${bytes} 字节 > 上限 ${MAX_STORAGE_STATE_BYTES}），`
            + '请减少域名范围或清理 localStorage 后重试',
        );
    }
    await withWriteQueue(filePath, () => writeFileAtomic(filePath, content));
    return { bytes };
}

/** 删除登录态文件 */
export async function removeStorageStateFile(filePath: string): Promise<boolean> {
    if (!existsSync(filePath)) return false;
    await fs.rm(filePath, { force: true });
    return true;
}

// ============================================================
// 表单记忆
// ============================================================

// 覆盖密码/令牌/验证码等常见命名（smsCode、verifyCode、vcode 在实际企业页面里很常见）
const SENSITIVE_FIELD_PATTERN =
    /pass(word)?|passwd|secret|token|otp|captcha|auth_?code|verify_?code|valid_?code|dynamic_?code|sms_?code|vcode|credit|card_?no|cvv/i;

/** 永不记录的 input 类型 */
const SKIPPED_INPUT_TYPES = new Set([
    'password', 'file', 'hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio',
]);

/**
 * 清理表单字段：剔除敏感字段、超长值、非法项，并做数量截断。
 * 默认不允许记录敏感字段；`allowSensitive` 仅供明确知情时使用。
 */
export function sanitizeFormFields(
    fields: unknown,
    options: { allowSensitive?: boolean; maxFields?: number; maxValueLength?: number } = {},
): { fields: FormFieldRecord[]; skippedSensitive: number; skippedInvalid: number } {
    const maxFields = options.maxFields ?? MAX_FORM_FIELDS;
    const maxValueLength = options.maxValueLength ?? MAX_FORM_VALUE_LENGTH;
    const list = Array.isArray(fields) ? fields : [];
    const output: FormFieldRecord[] = [];
    let skippedSensitive = 0;
    let skippedInvalid = 0;

    for (const item of list) {
        if (!isObject(item)) {
            skippedInvalid += 1;
            continue;
        }
        const name = asString(item.name);
        const id = asString(item.id);
        const key = asString(item.key) || name || id;
        const type = asString(item.type).toLowerCase() || 'text';
        const value = asString(item.value);
        if (!key || !value) {
            skippedInvalid += 1;
            continue;
        }
        if (!options.allowSensitive) {
            if (SKIPPED_INPUT_TYPES.has(type) || SENSITIVE_FIELD_PATTERN.test(key) || SENSITIVE_FIELD_PATTERN.test(name)) {
                skippedSensitive += 1;
                continue;
            }
        }
        output.push({
            key: key.slice(0, 128),
            ...(name ? { name: name.slice(0, 128) } : {}),
            ...(id ? { id: id.slice(0, 128) } : {}),
            ...(asString(item.label) ? { label: asString(item.label).slice(0, 128) } : {}),
            type,
            value: value.slice(0, maxValueLength),
        });
        if (output.length >= maxFields) break;
    }

    return { fields: output, skippedSensitive, skippedInvalid };
}

/** 读取表单记忆；不存在或损坏返回 null */
export async function readFormMemory(filePath: string): Promise<FormMemoryRecord | null> {
    try {
        const raw = await fs.readFile(filePath, 'utf-8');
        if (raw.length > MAX_FORM_MEMORY_BYTES) return null;
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!isObject(parsed)) return null;
        const sanitized = sanitizeFormFields(parsed.fields);
        return {
            host: asString(parsed.host) || 'unknown-host',
            url: asString(parsed.url),
            savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
            fields: sanitized.fields,
        };
    } catch {
        return null;
    }
}

/** 写表单记忆（串行 + 原子 + 上限） */
export async function writeFormMemory(
    filePath: string,
    record: FormMemoryRecord,
): Promise<{ bytes: number; fieldCount: number }> {
    const sanitized = sanitizeFormFields(record.fields);
    const payload: FormMemoryRecord = {
        host: record.host,
        url: record.url,
        savedAt: record.savedAt || Date.now(),
        fields: sanitized.fields,
    };
    const content = JSON.stringify(payload, null, 2);
    const bytes = Buffer.byteLength(content, 'utf-8');
    if (bytes > MAX_FORM_MEMORY_BYTES) {
        throw new Error(`表单记忆过大（${bytes} 字节 > 上限 ${MAX_FORM_MEMORY_BYTES}），请减少字段数量`);
    }
    await withWriteQueue(filePath, () => writeFileAtomic(filePath, content));
    return { bytes, fieldCount: payload.fields.length };
}

/** 列出某工作区+用户下所有表单记忆（不含值） */
export async function listFormMemories(
    workspaceRoot: string,
    userId: string,
): Promise<Array<{ host: string; file: string; label: string; savedAt: number; fieldCount: number }>> {
    const root = path.join(workspaceRoot, PLAYWRIGHT_STATE_DIR, 'forms', safeSegment(userId));
    const result: Array<{ host: string; file: string; label: string; savedAt: number; fieldCount: number }> = [];
    let hosts: string[] = [];
    try {
        hosts = (await fs.readdir(root, { withFileTypes: true }))
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch {
        return result;
    }
    for (const host of hosts) {
        let files: string[] = [];
        try {
            files = (await fs.readdir(path.join(root, host))).filter((name) => name.endsWith('.json'));
        } catch {
            continue;
        }
        for (const file of files) {
            const fullPath = path.join(root, host, file);
            const record = await readFormMemory(fullPath);
            result.push({
                host,
                file: fullPath,
                label: file.replace(/\.json$/i, ''),
                savedAt: record?.savedAt || 0,
                fieldCount: record?.fields.length || 0,
            });
        }
    }
    return result.sort((left, right) => right.savedAt - left.savedAt);
}

/** 表单记忆摘要文本 */
export function formatFormMemorySummary(record: FormMemoryRecord, filePath?: string): string {
    const types = Array.from(new Set(record.fields.map((field) => field.type))).sort();
    const parts = [
        `字段 ${record.fields.length} 个`,
        types.length ? `类型：${types.join(', ')}` : '',
        record.host !== 'unknown-host' ? `站点：${record.host}` : '',
        record.savedAt ? `保存于：${new Date(record.savedAt).toISOString()}` : '',
        filePath ? `文件：${filePath}` : '',
    ].filter(Boolean);
    return parts.join('；');
}

// ============================================================
// 采集 / 回填脚本（在页面上下文中执行）
// ============================================================

/**
 * 采集当前页面可复用表单字段的浏览器端脚本。
 * 只取有值、可安全记忆的控件；敏感类型在服务端还会再过滤一次（双保险）。
 */
export const COLLECT_FORM_FIELDS_SCRIPT = `() => {
    const out = [];
    const skippedTypes = new Set(['password','file','hidden','submit','button','reset','image','checkbox','radio']);
    const seen = new Set();
    const nodes = document.querySelectorAll('input,textarea,select');
    for (const el of nodes) {
        const rawType = (el.getAttribute('type') || '').toLowerCase();
        const type = el.tagName === 'TEXTAREA' ? 'textarea' : el.tagName === 'SELECT' ? 'select' : (rawType || 'text');
        if (skippedTypes.has(type)) continue;
        if (el.disabled || el.readOnly) continue;
        const name = el.getAttribute('name') || '';
        const id = el.getAttribute('id') || '';
        const placeholder = el.getAttribute('placeholder') || '';
        const key = name || id || placeholder;
        if (!key || seen.has(key)) continue;
        const value = typeof el.value === 'string' ? el.value : '';
        if (!value) continue;
        let label = '';
        if (id) {
            const escaped = (window.CSS && CSS.escape) ? CSS.escape(id) : id.replace(/"/g, '\\\\"');
            const labelEl = document.querySelector('label[for="' + escaped + '"]');
            if (labelEl) label = (labelEl.textContent || '').trim().slice(0, 128);
        }
        seen.add(key);
        out.push({ key, name, id, label, type, value });
        if (out.length >= 300) break;
    }
    return { url: location.href, fields: out };
}`;

/**
 * 回填表单字段的浏览器端脚本。
 * 关键点：直接用 el.value 赋值不会触发 React/Vue 的受控组件更新，必须用原生 setter
 * 再派发 input/change 事件，否则「看起来填了、提交时还是空」。
 */
export function buildApplyFormFieldsScript(fields: FormFieldRecord[]): string {
    const payload = JSON.stringify(fields.map((field) => ({
        key: field.key,
        name: field.name || '',
        id: field.id || '',
        type: field.type,
        value: field.value,
    })));
    return `() => {
    const payload = ${payload};
    const setNativeValue = (el, value) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
            : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
            : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const applied = [];
    const missing = [];
    const nodes = Array.from(document.querySelectorAll('input,textarea,select'));
    for (const item of payload) {
        let el = null;
        // 用属性遍历而不是拼接选择器：字段名里出现引号/方括号时，选择器会直接抛错
        if (item.name) el = nodes.find((node) => node.getAttribute('name') === item.name) || null;
        if (!el && item.id) el = document.getElementById(item.id);
        if (!el) {
            el = nodes.find((node) => (node.getAttribute('placeholder') || '') === item.key) || null;
        }
        if (!el) { missing.push(item.key); continue; }
        if (el.disabled || el.readOnly) { missing.push(item.key); continue; }
        setNativeValue(el, item.value);
        applied.push(item.key);
    }
    return { applied: applied.length, missing, appliedKeys: applied };
}`;
}