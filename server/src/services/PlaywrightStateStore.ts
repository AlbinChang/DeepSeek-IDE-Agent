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

/**
 * 列目录时只读取文件头这么多字节（见 {@link listFormMemories}）。
 *
 * 第 52 轮基准实测：旧实现对每个记忆文件**整份读入 + `JSON.parse`**，只为拿一个 `fieldCount`
 * 数字与 `savedAt` 排序键。20 份满尺寸记忆（200 字段 ×2000 字符）listing 耗时 **221ms**，
 * 100 份 **269ms**、磁盘 **50MB**。而 `selectFormMemory` 只依赖 `host`/`label`/`savedAt`
 * 排序，字段正文只有被选中的那一份在回填时才需要——listing 的成本与记忆总量成正比，纯属浪费。
 *
 * `browser_form_remember` / `browser_form_recall` 每次调用都会先 listing，所以这 200+ms
 * 是直接加在用户可感知的工具时延上的。改为只读头部（`savedAt`、`fieldCount` 已在写入时前置到
 * `fields` 之前）后，listing 不再解析正文；旧格式文件（头部取不到）退化为 `fieldCount` 未知，
 * 只在展示选中的前 20 条时按需整读补齐。
 */
export const FORM_MEMORY_HEADER_BYTES = 1024;

/**
 * 表单记忆文件数量上限（按 mtime 保留最新，超出即淘汰最旧）。
 *
 * 第 52 轮基准：`.playwright/forms/<user>/<host>/<label>.json` 此前**数量完全无界**
 * （单文件有 512KiB 上限，但 host × label 没有），长期使用会稳定堆积、listing 线性变慢。
 * 该目录是应用自管的回填缓存（非用户撰写文件），留 200 份足够覆盖几十个业务系统 × 多套查询条件。
 */
export const MAX_FORM_MEMORY_FILES = 200;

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
    reason: 'empty' | 'bootstrap' | 'superset' | 'refreshed' | 'subset' | 'unchanged' | 'invalid';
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
    /**
     * 字段所在 frame 的下钻链（`>>` 分隔，口径同第 57 轮 frameSelector）；空/缺省=主文档。
     * 第 56 轮及更早的记忆文件没有该字段，回填时按主文档处理（向后兼容，不让存量记忆失效）。
     */
    frame?: string;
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
 * 登录态内容指纹：cookie 连值一起比，localStorage 按 `origin|name=值` 比。
 *
 * 第 59 轮实测（R59-1）：企业系统的 JSESSIONID / 令牌类 cookie **每次登录都换新值**，
 * key（domain|path|name）却完全不变。旧实现只比 key 集合，于是「重新登录后拿到有效新
 * token」与「什么都没变」被归为同一种情况，一律拒绝保存 —— 磁盘上永远留着第一个已经
 * 失效的 token，下次启动注入陈旧登录态，表现为「明明登录过却每次都要重新登录」。
 * 因此判定是否覆盖必须比到值；登出保护（空/子集拒绝）继续按 key 集合判定，不受影响。
 */
function storageFingerprints(snapshot: PlaywrightStorageSnapshot): Set<string> {
    const prints = new Set<string>();
    for (const cookie of snapshot.cookies) {
        prints.add(`${cookieKey(cookie)}=v=${cookie.value}`);
    }
    for (const origin of snapshot.origins) {
        for (const entry of origin.localStorage || []) {
            prints.add(`${origin.origin}|ls=${entry.name}=v=${entry.value}`);
        }
    }
    return prints;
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
 * 回灌给模型的登录态摘要里，域名数组的条数硬顶（第 62 轮）。
 *
 * 为什么必须有：宿主自定义工具的对象结果**不过第 49 轮模型输出预算**
 * （`boundPlaywrightModelText` 只处理字符串，第 61 轮实测单次 707364 字符）。
 * SSO/多子域系统里 cookie 域名可达上百个（`*.bank.example` 一类），
 * 文本摘要早已只显 8 个，对象里再塞整份数组属于纯浪费。
 * 计数以 `domainCount` 保留真值，绝不因为截断而谎报域名个数。
 */
export const MAX_SUMMARY_DOMAINS_INLINE = 20;

/** 收敛 `summarizeStorageState` 结果的模型侧形态（不改磁盘数据，只改回灌） */
export function limitStorageSummaryForModel<T extends { domains?: readonly string[] }>(
    summary: T | null | undefined,
): (T & { domainCount?: number }) | null | undefined {
    if (!summary) return summary;
    const domains = Array.isArray(summary.domains) ? (summary.domains as string[]) : [];
    return {
        ...summary,
        domains: domains.slice(0, MAX_SUMMARY_DOMAINS_INLINE),
        domainCount: domains.length,
    };
}

/**
 * 登录态可用性与新鲜度判定（第 60 轮 R60-2）。
 *
 * 关键区分：**文件存在 ≠ 登录态可用**。`normalizeStorageState` 读档时会丢掉已过期 cookie，
 * 因此一份全部过期的登录态读出来是空壳。旧实现（启动注入只看 `existsSync`、`cookie_status`
 * 只看能否读到文件）在这种情况下一律报「已保存/会自动加载」，模型据此以为登录态有效而跳过
 * 登录，实际页面仍未登录（真实浏览器实测：注入后 `document.cookie` 为空，status 却回
 * `saved:true` + 「cookie 0 个」）。
 *
 * 判据与 R59 的登出保护一致：**值非空才算数**（服务端置空 cookie 值也算失效）。
 */
export function evaluateStorageStateFreshness(
    snapshot: PlaywrightStorageSnapshot | null,
    options: { now?: number; warnBeforeMs?: number } = {},
): { usable: boolean; nearExpiry: boolean; expiresInMs: number | null } {
    const now = options.now ?? Date.now();
    const warnBeforeMs = options.warnBeforeMs ?? 24 * 60 * 60 * 1000;
    const liveCookies = snapshot
        ? snapshot.cookies.filter((cookie) => String(cookie.value || '').trim() !== '').length
        : 0;
    const liveStorage = snapshot
        ? snapshot.origins.reduce((sum, origin) => sum + (origin.localStorage || [])
            .filter((entry) => String(entry.value || '').trim() !== '').length, 0)
        : 0;

    let earliest: number | null = null;
    for (const cookie of snapshot?.cookies || []) {
        if (!cookie.expires || cookie.expires <= 0) continue;
        const at = cookie.expires * 1000;
        if (earliest === null || at < earliest) earliest = at;
    }
    const expiresInMs = earliest === null ? null : earliest - now;
    return {
        usable: liveCookies > 0 || liveStorage > 0,
        nearExpiry: expiresInMs !== null && expiresInMs <= warnBeforeMs,
        expiresInMs,
    };
}

/**
 * 自动覆盖守卫。
 *
 * 自动化测试里最常见的坑：脚本跑完停在登出页 / 登录页，此时导出的是空 cookie，
 * 若无条件覆盖，「登录一次就永久复用」会在第二次运行后失效。因此只有满足：
 * - 新状态里有非空值（服务端用「置空 cookie 值」实现登出时也算没有登录态）；
 * - 旧状态里的每个 cookie 仍然存在（不许把已保存的登录态缩成子集）；
 * 才允许自动覆盖。显式保存（用户主动调用工具）不受此限制。
 *
 * 第 59 轮补充：**判定必须比到值**。企业系统的 JSESSIONID / 令牌每次登录都换新值，
 * 而 `domain|path|name` 不变；只比 key 会把「拿到有效新 token」误判成「无变化」而拒绝保存，
 * 磁盘上永远留着第一个已失效的 token（真实浏览器实测见 R59-1）。因此 key 集合相同后再比
 * 内容指纹，值有变化即 `refreshed`（保存），连值都一致才 `unchanged`（不写盘）。
 */
export function shouldAdoptStorageState(
    next: PlaywrightStorageSnapshot,
    previous: PlaywrightStorageSnapshot | null,
): StorageAdoptionDecision {
    // 比到值：服务端「置空 cookie 值」实现登出时，虽然 key 还在，也算没有可用登录态。
    const hasLiveValue = next.cookies.some((cookie) => String(cookie.value || '').trim() !== '')
        || next.origins.some((origin) => (origin.localStorage || []).some((entry) => String(entry.value || '').trim() !== ''));
    if (!hasLiveValue) return { adopt: false, reason: 'empty' };
    if (!previous) return { adopt: true, reason: 'bootstrap' };

    const previousKeys = new Set(previous.cookies.map(cookieKey));
    const nextKeys = new Set(next.cookies.map(cookieKey));
    const missingKeys = Array.from(previousKeys).filter((key) => !nextKeys.has(key));
    if (missingKeys.length > 0) return { adopt: false, reason: 'subset', missingKeys };

    if (nextKeys.size > previousKeys.size) return { adopt: true, reason: 'superset' };

    // key 没有增加时**必须比到值**：token 轮换（同 key 换值）、纯 localStorage SPA 的
    // 令牌刷新都要保存；连值都一致才算「无变化」（省掉一次无意义的原子写盘）。
    // 旧实现在这里直接按 key 集合相等判 unchanged，且 `previousKeys.size === 0` 会早退成
    // bootstrap（纯 localStorage 页面每次调用都重写一遍，且真变化时也判不出 refreshed）。
    const previousPrints = storageFingerprints(previous);
    for (const print of storageFingerprints(next)) {
        if (!previousPrints.has(print)) return { adopt: true, reason: 'refreshed' };
    }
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

/**
 * 永不记录的 input 类型。
 * 注意：checkbox/radio 不再整体排除——企业页面的「多选/单选/机构树勾选」正是需要复用的输入，
 * 采集端把它们归并成 checkbox-group / radio 字段（值只含选中项），敏感字段仍由名称规则拦截。
 */
const SKIPPED_INPUT_TYPES = new Set([
    'password', 'file', 'hidden', 'submit', 'button', 'reset', 'image',
]);

/** 读取当前页面 URL（用于表单记忆按站点分桶）。 */
export const CURRENT_PAGE_URL_SCRIPT = `() => ({ href: String(location.href || '') })`;

/**
 * 选择要回填的表单记忆。
 *
 * 记忆按 host 分目录存放，同一 label（默认 `default`）在不同系统下各有一份。
 * 企业测试常同时跑 OA / 信贷 / 贸易背景审查等多个站点，若只按 label 取「最近一条」，
 * 会把 A 站点的条件填进 B 站点。因此：已知当前 host 时优先同 host 的记忆，
 * 只有同 host 没有记忆时才退回跨站点候选，并标记 `hostMatched: false` 供调用方告警。
 */
export function selectFormMemory<T extends { host: string; label: string }>(
    memories: readonly T[],
    options: { label: string; currentHost?: string | null },
): { memory: T | null; hostMatched: boolean } {
    if (memories.length === 0) return { memory: null, hostMatched: false };
    const host = options.currentHost && options.currentHost !== 'unknown-host' ? options.currentHost : '';
    if (host) {
        const sameHostSameLabel = memories.find((item) => item.host === host && item.label === options.label);
        if (sameHostSameLabel) return { memory: sameHostSameLabel, hostMatched: true };
        // 同站点的其它 label：仍是本站数据，比跨站点更安全（memories 已按 savedAt 倒序）
        const sameHost = memories.find((item) => item.host === host);
        if (sameHost) return { memory: sameHost, hostMatched: true };
    }
    const byLabel = memories.find((item) => item.label === options.label);
    const fallback = byLabel || (options.label === 'default' ? memories[0] : null);
    return { memory: fallback || null, hostMatched: false };
}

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
            // 子帧链必须留在记忆里，否则回填端回不到同一层文档（第 58 轮 R58-1）
            ...(asString(item.frame) ? { frame: asString(item.frame).slice(0, 200) } : {}),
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
    const savedAt = record.savedAt || Date.now();
    // 头部字段必须写在 `fields` **之前**：`listFormMemories` 只读文件头（见
    // FORM_MEMORY_HEADER_BYTES 注释），正文里 `url` 长度不可控（JSP 老系统常带超长 query），
    // 排后面会让头部取不到 savedAt/fieldCount，listing 退化成整读。
    const payload = {
        savedAt,
        fieldCount: sanitized.fields.length,
        host: record.host,
        url: record.url,
        fields: sanitized.fields,
    } satisfies FormMemoryRecord & { fieldCount: number };
    const content = JSON.stringify(payload, null, 2);
    const bytes = Buffer.byteLength(content, 'utf-8');
    if (bytes > MAX_FORM_MEMORY_BYTES) {
        throw new Error(`表单记忆过大（${bytes} 字节 > 上限 ${MAX_FORM_MEMORY_BYTES}），请减少字段数量`);
    }
    await withWriteQueue(filePath, () => writeFileAtomic(filePath, content));
    return { bytes, fieldCount: payload.fields.length };
}

/**
 * 只读文件头，取 listing 需要的元信息（不解析正文）。
 *
 * `readable=false` 用来区分「没有记忆」与「记忆存在但不可用」：第 52 轮实测旧实现把超限
 * （>512KiB）与损坏文件一律静默当成 `null`，listing 里显示 `0 字段`、回填时报
 * 「表单记忆为空」，用户完全看不出是文件坏了。
 */
async function readFormMemoryHeader(filePath: string): Promise<{
    savedAt: number;
    fieldCount: number | null;
    /** 文件头记录的原始 host（含端口）；取不到时由调用方回退目录名 */
    host: string | null;
    bytes: number;
    readable: boolean;
}> {
    let handle: fs.FileHandle | undefined;
    try {
        handle = await fs.open(filePath, 'r');
        const buffer = Buffer.alloc(FORM_MEMORY_HEADER_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, FORM_MEMORY_HEADER_BYTES, 0);
        const head = buffer.toString('utf8', 0, bytesRead);
        const { size } = await handle.stat();
        const savedMatch = /"savedAt"\s*:\s*(-?\d+)/.exec(head);
        const countMatch = /"fieldCount"\s*:\s*(-?\d+)/.exec(head);
        // 第 58 轮 R58-3：host 必须取文件头的原始值，不能用目录名 —— 目录名经 safeSegment
        // 把 `:` 换成 `_`（实测 listing host=`127.0.0.1_18758`），带端口地址（内网 8080/9090
        // 极常见）与 currentHost 恒不相等，跨站保护会误判成「非本站记忆」。
        const hostMatch = /"host"\s*:\s*"([^"]{1,200})"/.exec(head);
        return {
            savedAt: savedMatch ? Number(savedMatch[1]) : 0,
            fieldCount: countMatch ? Number(countMatch[1]) : null,
            host: hostMatch ? hostMatch[1] : null,
            bytes: size,
            // 只判「像 JSON 且不超整读上限」。savedAt 是否落在头部不能参与判定：
            // 旧格式把 host/url 写在前面，长 URL（JSP 老系统常见）会把 savedAt 挤出 1KB，
            // 若据此判坏就把可用记忆误报成损坏了。取不到时由调用方整读兜底。
            readable: head.trimStart().startsWith('{') && size <= MAX_FORM_MEMORY_BYTES,
        };
    } catch {
        return { savedAt: 0, fieldCount: null, host: null, bytes: 0, readable: false };
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

/**
 * 列出某工作区+用户下所有表单记忆（不含值）。
 *
 * 只读文件头（{@link FORM_MEMORY_HEADER_BYTES}），不整读正文：第 52 轮基准实测整读版本
 * 20 份满尺寸记忆 221ms、100 份 269ms，而调用方 `selectFormMemory` 只需要
 * `host`/`label`/`savedAt` 做选择与排序，`fieldCount` 仅用于展示。
 * 回填时用选中那一条的 `file` 再走 {@link readFormMemory} 整读，行为不变。
 *
 * `fieldCount` 为 `null` 表示旧格式文件（头部没写这个字段），展示层需要时再整读补齐；
 * `readable=false` 表示超限/损坏，不能当成「没有记忆」。
 */
export async function listFormMemories(
    workspaceRoot: string,
    userId: string,
): Promise<Array<{
    host: string;
    file: string;
    label: string;
    savedAt: number;
    fieldCount: number | null;
    bytes: number;
    readable: boolean;
}>> {
    const root = path.join(workspaceRoot, PLAYWRIGHT_STATE_DIR, 'forms', safeSegment(userId));
    const result: Array<{
        host: string;
        file: string;
        label: string;
        savedAt: number;
        fieldCount: number | null;
        bytes: number;
        readable: boolean;
    }> = [];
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
            const header = await readFormMemoryHeader(fullPath);
            let savedAt = header.savedAt;
            let fieldCount = header.fieldCount;
            let readable = header.readable;
            // 目录名只作兜底（R58-3）：无端口地址两者相同，带端口地址必须用原始 host
            let hostName = header.host || host;
            if (fieldCount === null || !savedAt) {
                // 旧格式（未写 fieldCount，或 savedAt 落在 1KB 之外）才整读兜底；
                // 下次 browser_form_remember 重写后即回到纯头部路径
                const record = await readFormMemory(fullPath);
                savedAt = record?.savedAt || savedAt;
                fieldCount = record ? record.fields.length : fieldCount;
                readable = readable && Boolean(record);
                hostName = record?.host || hostName;
            }
            result.push({
                host: hostName,
                file: fullPath,
                label: file.replace(/\.json$/i, ''),
                savedAt,
                fieldCount,
                bytes: header.bytes,
                readable,
            });
        }
    }
    return result.sort((left, right) => right.savedAt - left.savedAt);
}

/**
 * 淘汰超出数量上限的表单记忆（按 mtime 保留最新 {@link MAX_FORM_MEMORY_FILES} 份）。
 *
 * 单文件有 512KiB 上限，但 host × label 的数量此前完全无界（第 52 轮基准：100 份即 50MB，
 * listing 随总量线性变慢）。目录是本应用自管的回填缓存，不是用户撰写文件，可安全淘汰。
 * 返回被淘汰的条数，供调用方如实告知。
 */
export async function pruneFormMemories(
    workspaceRoot: string,
    userId: string,
    keep = MAX_FORM_MEMORY_FILES,
): Promise<number> {
    const root = path.join(workspaceRoot, PLAYWRIGHT_STATE_DIR, 'forms', safeSegment(userId));
    let hosts: string[] = [];
    try {
        hosts = (await fs.readdir(root, { withFileTypes: true }))
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch {
        return 0;
    }
    const files: Array<{ file: string; mtime: number }> = [];
    for (const host of hosts) {
        let names: string[] = [];
        try {
            names = (await fs.readdir(path.join(root, host))).filter((name) => name.endsWith('.json'));
        } catch {
            continue;
        }
        for (const name of names) {
            const fullPath = path.join(root, host, name);
            try {
                files.push({ file: fullPath, mtime: (await fs.stat(fullPath)).mtimeMs });
            } catch {
                // 刚被并发删除，跳过
            }
        }
    }
    if (files.length <= keep) return 0;
    const victims = files.sort((a, b) => b.mtime - a.mtime).slice(keep);
    for (const victim of victims) await fs.rm(victim.file, { force: true }).catch(() => undefined);
    // 顺带清掉因此变空的 host 目录，避免长期留下空壳
    for (const host of hosts) {
        const dir = path.join(root, host);
        const left = await fs.readdir(dir).catch(() => ['x']);
        if (left.length === 0) await fs.rmdir(dir).catch(() => undefined);
    }
    return victims.length;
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
 * 「逐层收集同源子帧文档」的共享片段，产出 `docs = [{ doc, frame }]`（docs[0] 恒为主文档）
 * 与 `unreachableFrames`（取不到 contentDocument 的子帧个数）。
 *
 * 采集与回填**必须共用这一份算法**：两边各自实现一旦链的拼法有差异（id/name 优先级、
 * 序号基准），回填时就找不到采集时记下的那个控件，等于把字段全判成「页面结构已变」。
 */
const FRAME_DOCS_SNIPPET = `
    const docs = [{ doc: document, frame: '' }];
    const pending = [0];
    let unreachableFrames = 0;
    let frameScanGuard = 0;
    while (pending.length && frameScanGuard < 64) {
        frameScanGuard += 1;
        const hostEntry = docs[pending.shift()];
        let kids = [];
        try { kids = Array.from(hostEntry.doc.querySelectorAll('iframe, frame')); } catch (e) { kids = []; }
        for (let ki = 0; ki < kids.length; ki += 1) {
            let kidDoc = null;
            try { kidDoc = kids[ki].contentDocument; } catch (e) { kidDoc = null; }
            if (!kidDoc || typeof kidDoc.querySelectorAll !== 'function') { unreachableFrames += 1; continue; }
            const segName = kids[ki].getAttribute('id') || kids[ki].getAttribute('name') || '';
            // 无 id/name 时用序号定位（两段脚本同源，链值可对上）
            const seg = segName ? '#' + segName : 'iframe:nth-of-type(' + (ki + 1) + ')';
            const framePath = hostEntry.frame ? hostEntry.frame + '>>' + seg : seg;
            docs.push({ doc: kidDoc, frame: framePath });
            pending.push(docs.length - 1);
        }
    }`;

/**
 * 采集当前页面可复用表单字段的浏览器端脚本。
 * 只取有值、可安全记忆的控件；敏感类型在服务端还会再过滤一次（双保险）。
 *
 * 第 58 轮（R58-1）：**必须连同源子帧一起扫**。真实 Chrome 实测（主帧 1 个查询框，同源
 * iframe 内另有客户名称/票据期限/业务种类多选共 4 个控件且全部已填值）：旧实现只扫
 * `document.querySelectorAll(...)`，`browser_form_remember` 回 `status=ok fieldCount=1`，
 * 记忆文件 keys 只剩 `["kw:text"]` —— 子帧字段整块**静默丢失**。信贷/贸易系统的业务表单
 * 常整块嵌在 iframe 内，只扫主帧等于没有表单记忆。
 * 每个字段带 `frame` 下钻链（`>>` 分隔，口径同第 57 轮 frameSelector），回填端据此回到同一层。
 */
export const COLLECT_FORM_FIELDS_SCRIPT = `() => {
    const out = [];
    const skippedTypes = new Set(['password','file','hidden','submit','button','reset','image']);
    const seen = new Set();
    // 多选/单选按 name 归并成一条记录（值=选中项），否则同名 10 个 checkbox 会被当成 10 个独立字段
    const groups = new Map();
${FRAME_DOCS_SNIPPET}
    // 展平成 (控件, 所属帧链) 平行数组，后面的处理逻辑与第 57 轮保持一致
    const nodes = [];
    const nodeFrames = [];
    for (const entry of docs) {
        let list = [];
        try { list = Array.from(entry.doc.querySelectorAll('input,textarea,select')); } catch (e) { list = []; }
        for (const el of list) { nodes.push(el); nodeFrames.push(entry.frame); }
    }
    for (let ni = 0; ni < nodes.length; ni += 1) {
        const el = nodes[ni];
        const frame = nodeFrames[ni];
        const rawType = (el.getAttribute('type') || '').toLowerCase();
        const type = el.tagName === 'TEXTAREA' ? 'textarea' : el.tagName === 'SELECT' ? 'select' : (rawType || 'text');
        if (skippedTypes.has(type)) continue;
        if (el.disabled) continue;
        const name = el.getAttribute('name') || '';
        const id = el.getAttribute('id') || '';
        const placeholder = el.getAttribute('placeholder') || '';
        if (type === 'checkbox' || type === 'radio') {
            // 单个裸 checkbox（无 name，如「同意条款」）用 id 归组
            const groupKey = name || id;
            if (!groupKey) continue;
            // 归组键带所属帧：主帧与子帧各有 bizType 时不能并成一组。
            // 前缀写帧链长度，避免「链尾 + key 头」拼接歧义；存出去的 key 仍是原值。
            const mapKey = frame.length + ':' + frame + groupKey;
            let group = groups.get(mapKey);
            if (!group) {
                group = { key: groupKey, frame, name, id, type: type === 'radio' ? 'radio' : 'checkbox-group', options: [], selected: [], label: '' };
                groups.set(mapKey, group);
            }
            const optionValue = typeof el.value === 'string' && el.value ? el.value : (el.checked ? 'on' : '');
            if (optionValue) group.options.push(optionValue);
            if (el.checked && optionValue) group.selected.push(optionValue);
            if (!group.label) {
                const labelEl = el.closest ? el.closest('label') : null;
                const text = labelEl ? (labelEl.textContent || '').trim() : '';
                if (text) group.label = text.slice(0, 128);
            }
            continue;
        }
        if (el.readOnly) continue;
        const key = name || id || placeholder;
        const scopeKey = frame.length + ':' + frame + key;
        if (!key || seen.has(scopeKey)) continue;
        const value = typeof el.value === 'string' ? el.value : '';
        if (!value) continue;
        let label = '';
        if (id) {
            const escaped = (window.CSS && CSS.escape) ? CSS.escape(id) : id.replace(/"/g, '\\\\"');
            // label 必须在控件自己的文档里找（子帧的 label 不在主文档，旧写法恒取不到）
            const labelEl = (el.ownerDocument || document).querySelector('label[for="' + escaped + '"]');
            if (labelEl) label = (labelEl.textContent || '').trim().slice(0, 128);
        }
        seen.add(scopeKey);
        out.push({ key, name, id, label, type, value, frame });
        if (out.length >= 300) break;
    }
    for (const group of groups.values()) {
        if (!group.selected.length) continue;
        // 单选值直接存；多选按逗号连接（回填端据此勾选多个）
        out.push({
            key: group.key, name: group.name, id: group.id, label: group.label,
            type: group.type, value: group.selected.join(','), frame: group.frame,
            options: group.options.slice(0, 200),
        });
        if (out.length >= 300) break;
    }
    // frameDocs/unreachableFrames：供宿主如实说明「子帧是否纳入、有几层打不开」，不再静默
    return { url: location.href, fields: out, frameDocs: docs.length, unreachableFrames };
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
        // 第 56 轮及更早的记忆没有 frame 字段，缺省即主文档（存量记忆不失效）
        frame: field.frame || '',
    })));
    return `() => {
    const payload = ${payload};
    const setNativeValue = (el, value) => {
        const proto = protoOf(el);
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
        if (desc && desc.set) desc.set.call(el, value);
        else el.value = value;
        const Ev = (viewOf(el).Event) || Event;
        el.dispatchEvent(new Ev('input', { bubbles: true }));
        el.dispatchEvent(new Ev('change', { bubbles: true }));
    };
    const applied = [];
    const missing = [];
    // 子帧链定位不到的字段单独计（旧实现一律并进 missing 并归因「可能页面结构已变」，
    // 实测第 58 轮 T2：iframe 内 3 个字段的真因是「没进那层文档」，提示误导模型去改选择器）
    const missingFrame = [];
    const viewOf = (el) => {
        try { return (el.ownerDocument && el.ownerDocument.defaultView) || window; } catch (e) { return window; }
    };
    // 跨 realm 元素用 instanceof 判类型恒为 false（子帧的 HTMLInputElement 与主帧不同源构造器），
    // 因此按 tagName 判，并取该元素自己 window 上的构造器原型与 Event —— 否则 setter 与事件
    // 派发都落到主帧 realm，React/Vue 受控组件收不到 input/change。
    const protoOf = (el) => {
        const view = viewOf(el);
        const tag = String(el.tagName || '').toUpperCase();
        const ctor = tag === 'TEXTAREA' ? (view.HTMLTextAreaElement || HTMLTextAreaElement)
            : tag === 'SELECT' ? (view.HTMLSelectElement || HTMLSelectElement)
                : (view.HTMLInputElement || HTMLInputElement);
        return ctor && ctor.prototype;
    };
${FRAME_DOCS_SNIPPET}
    const docByFrame = new Map();
    for (const entry of docs) docByFrame.set(entry.frame, entry.doc);
    const nodesCache = new Map();
    const scopesOf = (frame) => {
        const key = frame || '';
        if (nodesCache.has(key)) return nodesCache.get(key);
        const doc = docByFrame.get(key);
        if (!doc) { nodesCache.set(key, null); return null; }
        let list = [];
        try { list = Array.from(doc.querySelectorAll('input,textarea,select')); } catch (e) { list = []; }
        const scope = { doc, nodes: list };
        nodesCache.set(key, scope);
        return scope;
    };
    const setChecked = (el, checked) => {
        const desc = Object.getOwnPropertyDescriptor(protoOf(el) || HTMLInputElement.prototype, 'checked');
        if (desc && desc.set) desc.set.call(el, checked);
        else el.checked = checked;
        const Ev = (viewOf(el).Event) || Event;
        el.dispatchEvent(new Ev('input', { bubbles: true }));
        el.dispatchEvent(new Ev('change', { bubbles: true }));
    };
    for (const item of payload) {
        const scope = scopesOf(item.frame);
        if (!scope) { missingFrame.push(item.key); missing.push(item.key); continue; }
        const nodes = scope.nodes;
        // 多选/单选（含机构树勾选、审批意见单选）：必须逐个控件设置 checked，
        // 给 input.value 赋值不会改变勾选状态，回填后会「看起来填了、提交时还是空」。
        if (item.type === 'checkbox-group' || item.type === 'radio') {
            const wantSet = new Set(String(item.value || '').split(',').map((v) => v.trim()).filter(Boolean));
            const groupName = item.name || item.key;
            const expectType = item.type === 'radio' ? 'radio' : 'checkbox';
            let matched = 0;
            for (const el of nodes) {
                if ((el.getAttribute('type') || '').toLowerCase() !== expectType) continue;
                if ((el.getAttribute('name') || el.getAttribute('id') || '') !== groupName) continue;
                matched += 1;
                if (el.disabled) continue;
                const rawValue = typeof el.value === 'string' ? el.value : '';
                // 无显式 value 的裸 checkbox（如「同意条款」）浏览器 value 恒为 'on'：有期望值即勾选
                const bare = rawValue === 'on';
                const target = bare ? wantSet.size > 0 : wantSet.has(rawValue);
                if (!!el.checked !== target) setChecked(el, target);
            }
            if (matched === 0) { missing.push(item.key); continue; }
            applied.push(item.key);
            continue;
        }
        let el = null;
        // 用属性遍历而不是拼接选择器：字段名里出现引号/方括号时，选择器会直接抛错
        if (item.name) el = nodes.find((node) => node.getAttribute('name') === item.name) || null;
        // getElementById 必须在字段所属那层文档上调用（子帧控件的 id 主文档查不到）
        if (!el && item.id) el = scope.doc.getElementById(item.id);
        if (!el) {
            el = nodes.find((node) => (node.getAttribute('placeholder') || '') === item.key) || null;
        }
        if (!el) { missing.push(item.key); continue; }
        if (el.disabled || el.readOnly) { missing.push(item.key); continue; }
        setNativeValue(el, item.value);
        applied.push(item.key);
    }
    return { applied: applied.length, missing, appliedKeys: applied, missingFrame, frameDocs: docs.length, unreachableFrames };
}`;
}