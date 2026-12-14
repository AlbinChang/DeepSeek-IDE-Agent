import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PathUtils } from '@/utils/PathUtils.js';

export const LIKEC4_DIRECTORY = '.c4';
/** 企业模板（样例图）目录：只读，Agent 通过工具发现后按结构生成。 */
export const LIKEC4_TEMPLATES_DIRECTORY = '.c4/templates';
/** 企业约束规则文件（单文件 JSON，随工作区走版本控制）。 */
export const LIKEC4_RULES_FILE = '.c4/likec4.rules.json';
/**
 * 导出目录放在 `.c4` **之外**：`.c4` 被预览 worker 以 watch:true 监听，
 * 每导出一次会产生一串文件事件与 "Unknown file change" 警告，还会挤占模型刷新队列。
 */
export const LIKEC4_EXPORT_DIRECTORY = 'likec4-exports';

const MAX_MODEL_BYTES = 1024 * 1024;
/** 解析/布局/导出的默认超时（毫秒）；病态 DSL 不能无限占用会话 worker。 */
const DEFAULT_LOAD_TIMEOUT_MS = 60_000;
const DEFAULT_EXPORT_TIMEOUT_MS = 120_000;
/** 快照缓存有效期：签名（文件 mtime+size）变化立即失效，TTL 只是兜底。 */
const SNAPSHOT_CACHE_TTL_MS = 30_000;

export interface LikeC4ErrorInfo {
    message: string;
    line?: number;
    /** 1-based 列号（来自 likec4 的 range.start.character） */
    column?: number;
    endLine?: number;
    sourceFsPath?: string;
}

export interface LikeC4Snapshot {
    root: string;
    updatedAt: number;
    views: any[];
    /** 可序列化的 LayoutedLikeC4ModelData，renderer 用它重建 LikeC4ModelProvider。 */
    modelData?: any;
    errors: LikeC4ErrorInfo[];
    /** `.c4` 目录不存在或没有任何模型文件 */
    missing?: boolean;
    /** 来自缓存（同一签名在 TTL 内复用解析结果） */
    cached?: boolean;
    elapsedMs?: number;
}

export interface LikeC4LoadOptions {
    timeoutMs?: number;
    /** 跳过缓存（导出前等需要绝对新鲜的场景） */
    fresh?: boolean;
    /**
     * 是否计算 Graphviz 布局（默认 true）。
     * 只做校验 / 规则检查 / 视图清单 / 标题读取时不需要布局，设为 false 可省掉整轮视图布局。
     */
    layout?: boolean;
}

// ─── 路径收敛 ─────────────────────────────────────────────

/** LikeC4 资产统一限定为 .c4 顶层的一个模型文件，避免路径逃逸和资产散落。 */
export function likeC4ModelRelativePath(input: string): string {
    const raw = String(input || '').trim().replace(/\\/g, '/')
        .replace(/^\.c4\//, '')
        .replace(/\.c4$/i, '');
    if (!raw || raw.includes('/') || raw.includes('..')) {
        throw new Error('LikeC4 模型名只能包含文件名，不能包含目录或 ..');
    }
    // 允许 Unicode 字母/数字：中文模型名（"订单系统"）不再被清空拒绝
    const base = raw
        .normalize('NFKC')
        .replace(/[^\p{L}\p{N}._-]+/gu, '-')
        .replace(/^[-.]+|[-.]+$/g, '');
    if (!base) throw new Error('LikeC4 模型名不能为空');
    return `${LIKEC4_DIRECTORY}/${base}.c4`;
}

export function likeC4Directory(root: string): string {
    return path.resolve(root, LIKEC4_DIRECTORY);
}

export function likeC4TemplatesDirectory(root: string): string {
    return path.resolve(root, LIKEC4_TEMPLATES_DIRECTORY);
}

export function likeC4RulesRelativePath(): string {
    return LIKEC4_RULES_FILE;
}

export function likeC4ExportRelativeDirectory(format: 'svg' | 'png'): string {
    return `${LIKEC4_EXPORT_DIRECTORY}/${format}`;
}

export function resolveLikeC4ReadPath(root: string, name: string): string {
    const relative = likeC4ModelRelativePath(name);
    return PathUtils.resolveReadPath(relative, root);
}

export function resolveLikeC4WritePath(root: string, name: string): string {
    const relative = likeC4ModelRelativePath(name);
    return PathUtils.resolveWritePath(relative, root);
}

export async function ensureLikeC4Directory(root: string): Promise<void> {
    await fs.mkdir(likeC4Directory(root), { recursive: true });
}

export async function readLikeC4Model(root: string, name: string): Promise<string> {
    return fs.readFile(resolveLikeC4ReadPath(root, name), 'utf8');
}

// ─── 串行化 / 超时 ─────────────────────────────────────────

const workspaceQueues = new Map<string, Promise<unknown>>();

function workspaceQueueKey(root: string): string {
    // Windows 大小写不敏感，同一工作区不能出现两条队列
    const resolved = path.resolve(root);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 同一工作区的 likec4 解析/导出串行执行。
 *
 * 为什么必须串行：likec4 库按 workspace 缓存实例，`dispose()` 会拆掉共享的 LanguageServices。
 * 两个工具调用并发（工具执行不进入聊天队列，确实会并发）时，后完成的 dispose 会让另一个
 * 正在跑的解析随机失败（document not found / 空快照），且被 catch 吞成一条 message。
 */
export function runLikeC4Exclusive<T>(root: string, task: () => Promise<T>): Promise<T> {
    const key = workspaceQueueKey(root);
    const previous = workspaceQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    // 队列里只保留"已结算"的引用，避免异常让后续任务永远被拒
    workspaceQueues.set(key, next.catch(() => undefined));
    return next;
}

export function withLikeC4Timeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`${label} 超时（${ms}ms）：模型可能过大或 DSL 存在循环引用/病态嵌套，请拆分模型后重试`));
        }, ms);
        timer.unref?.();
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });
}

function resolveTimeout(explicit: number | undefined, fallback: number): number {
    if (Number.isFinite(explicit) && Number(explicit) > 0) return Number(explicit);
    const fromEnv = Number(process.env.LIKEC4_TIMEOUT_MS);
    if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
    return fallback;
}

// ─── 快照签名与缓存 ───────────────────────────────────────

interface ScannedLikeC4Files {
    signature: string;
    modelFingerprint: string;
    jsonFingerprint: string;
    c4Files: string[];
}

async function scanLikeC4TopLevel(root: string): Promise<ScannedLikeC4Files> {
    const directory = likeC4Directory(root);
    const names = await fs.readdir(directory).catch(() => [] as string[]);
    const relevant = names.filter((name) => /\.(c4|json)$/i.test(name)).sort();
    if (relevant.length === 0) {
        return { signature: 'empty', modelFingerprint: '', jsonFingerprint: '', c4Files: [] };
    }
    const entries = await Promise.all(relevant.map(async (name) => {
        const absolute = path.join(directory, name);
        const stat = await fs.stat(absolute).catch(() => null);
        return stat?.isFile() ? { name, absolute, mtimeMs: Math.round(stat.mtimeMs), size: stat.size } : null;
    }));
    const files = entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    if (files.length === 0) {
        return { signature: 'empty', modelFingerprint: '', jsonFingerprint: '', c4Files: [] };
    }
    const token = (entry: { name: string; mtimeMs: number; size: number }) => `${entry.name}:${entry.mtimeMs}:${entry.size}`;
    const c4Files = files.filter((entry) => /\.c4$/i.test(entry.name));
    const configFiles = files.filter((entry) => /\.json$/i.test(entry.name)
        && entry.name.toLowerCase() !== 'likec4.rules.json');
    return {
        signature: files.map(token).join('|') || 'empty',
        modelFingerprint: c4Files.map(token).join('|'),
        jsonFingerprint: configFiles.map(token).join('|'),
        c4Files: c4Files.map((entry) => entry.absolute),
    };
}

/** `.c4` 顶层文件签名：文件增删改都会改变它，用于缓存命中判定。 */
export async function likeC4FilesSignature(root: string): Promise<string> {
    return (await scanLikeC4TopLevel(root)).signature;
}

interface SnapshotCacheEntry {
    signature: string;
    snapshot: LikeC4Snapshot;
    at: number;
}

const snapshotCache = new Map<string, SnapshotCacheEntry>();

function snapshotCacheKey(root: string, layouted: boolean): string {
    return `${workspaceQueueKey(root)}|${layouted ? 'layouted' : 'computed'}`;
}

/** 写入模型后调用：让下一次读取必然重新解析（跨进程的改动靠签名变化兜底）。 */
export function invalidateLikeC4Snapshot(root: string): void {
    snapshotCache.delete(snapshotCacheKey(root, true));
    snapshotCache.delete(snapshotCacheKey(root, false));
}

export function clearLikeC4SnapshotCache(): void {
    snapshotCache.clear();
}

// ─── 持久 LikeC4 实例池 ───────────────────────────────────
//
// 每次工具调用都 LikeC4.fromWorkspace + dispose 会重新初始化整套 LanguageServices（~150-250ms），
// 而一次模型改写只需要 DocumentBuilder.update（~20-30ms）。这里在**当前进程内**复用实例
// （不是新建 Worker 进程，也不与预览窗口的 likeC4Worker 冲突），并用顶层文件签名驱动增量刷新。
// 所有访问仍由 runLikeC4Exclusive 串行化，避免 LikeC4 dispose/update 竞态。

interface PooledLikeC4Instance {
    instance: any;
    signature: string;
    modelFingerprint: string;
    jsonFingerprint: string;
    busy: boolean;
    lastUsedAt: number;
}

const pooledLikeC4Instances = new Map<string, PooledLikeC4Instance>();
const MAX_POOLED_LIKE_C4_INSTANCES = 4;

function normalizeFsPathKey(value: string): string {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function disposePooledInstance(entry: PooledLikeC4Instance): Promise<void> {
    try {
        await entry.instance?.dispose?.();
    } catch {
        // 实例已损坏时 dispose 可能抛错，清理阶段忽略
    }
}

async function trimPooledLikeC4Instances(limit: number): Promise<void> {
    while (pooledLikeC4Instances.size > limit) {
        let victimKey: string | null = null;
        let victim: PooledLikeC4Instance | null = null;
        for (const [key, entry] of pooledLikeC4Instances) {
            if (entry.busy) continue;
            if (!victim || entry.lastUsedAt < victim.lastUsedAt) {
                victimKey = key;
                victim = entry;
            }
        }
        if (!victimKey || !victim) break;
        pooledLikeC4Instances.delete(victimKey);
        await disposePooledInstance(victim);
    }
}

let likeC4ModulePromise: Promise<{ LikeC4: any }> | null = null;

function loadLikeC4Module(): Promise<{ LikeC4: any }> {
    if (!likeC4ModulePromise) {
        likeC4ModulePromise = import('likec4').catch((error) => {
            likeC4ModulePromise = null;
            throw error;
        });
    }
    return likeC4ModulePromise;
}

/** 预热 LikeC4 模块加载（~470ms 动态 import 开销）；agent worker 启动时调用，避免首个工具调用再等模块加载。 */
export function preloadLikeC4(): void {
    void loadLikeC4Module().catch(() => undefined);
}

async function createPooledLikeC4Instance(root: string, timeoutMs: number): Promise<any> {
    const directory = likeC4Directory(root);
    const { LikeC4 } = await loadLikeC4Module();
    const instancePromise = LikeC4.fromWorkspace(directory, { logger: false, watch: false });
    try {
        return await withLikeC4Timeout(instancePromise, timeoutMs, 'LikeC4 解析');
    } catch (error) {
        await withLikeC4Timeout(instancePromise, timeoutMs, 'LikeC4 清理')
            .then((late: any) => late?.dispose?.())
            .catch(() => undefined);
        throw error;
    }
}

async function syncPooledLikeC4Instance(
    root: string,
    entry: PooledLikeC4Instance,
    scan: ScannedLikeC4Files,
    timeoutMs: number,
    force = false,
): Promise<void> {
    if (!force && entry.signature === scan.signature) return;
    if (entry.jsonFingerprint !== scan.jsonFingerprint) {
        // 配置文件变化需要重建项目/服务，交给上层回退到全新实例
        throw new Error('LikeC4 配置变更需要重建实例');
    }
    if (!force && entry.modelFingerprint === scan.modelFingerprint) {
        // 仅 likec4.rules.json 等非模型文件变化：无需重解析
        entry.signature = scan.signature;
        return;
    }
    const langium = entry.instance?.langium;
    const documents = langium?.shared?.workspace?.LangiumDocuments;
    const builder = langium?.shared?.workspace?.DocumentBuilder;
    if (!documents || !builder || typeof builder.update !== 'function') {
        throw new Error('LikeC4 实例不支持增量刷新');
    }
    const allDocs = typeof documents.allExcludingBuiltin?.toArray === 'function'
        ? documents.allExcludingBuiltin.toArray()
        : [];
    const fileDocs = allDocs.filter((doc: any) => doc?.uri && String(doc.uri).startsWith('file:'));
    const changedUris: any[] = [];
    const deletedUris: any[] = [];
    const knownPaths = new Set<string>();
    for (const doc of fileDocs) {
        const fsPath = String(doc.uri?.fsPath ?? '');
        if (!fsPath) continue;
        knownPaths.add(normalizeFsPathKey(fsPath));
        if (existsSync(fsPath)) changedUris.push(doc.uri);
        else deletedUris.push(doc.uri);
    }
    let baseUri: any = allDocs.find((doc: any) => doc?.uri)?.uri ?? fileDocs[0]?.uri;
    for (const absolute of scan.c4Files) {
        if (knownPaths.has(normalizeFsPathKey(absolute))) continue;
        if (!baseUri) throw new Error('LikeC4 实例缺少文档 URI，无法增量刷新');
        const UriCtor = baseUri.constructor as any;
        let uri: any = null;
        if (typeof UriCtor?.file === 'function') uri = UriCtor.file(absolute);
        else if (typeof UriCtor?.parse === 'function') uri = UriCtor.parse(pathToFileURL(absolute).toString());
        if (!uri) throw new Error('LikeC4 实例无法构造新文件 URI');
        changedUris.push(uri);
    }
    if (changedUris.length > 0 || deletedUris.length > 0) {
        await withLikeC4Timeout(
            Promise.resolve().then(() => builder.update(changedUris, deletedUris)),
            timeoutMs,
            'LikeC4 模型刷新',
        );
    }
    entry.signature = scan.signature;
    entry.modelFingerprint = scan.modelFingerprint;
    entry.jsonFingerprint = scan.jsonFingerprint;
}

async function withPooledLikeC4Instance<T>(
    root: string,
    scan: ScannedLikeC4Files,
    timeoutMs: number,
    task: (instance: any) => Promise<T> | T,
    forceSync = false,
): Promise<T> {
    const key = workspaceQueueKey(root);
    let entry = pooledLikeC4Instances.get(key);
    if (entry) {
        entry.busy = true;
        entry.lastUsedAt = Date.now();
        try {
            await syncPooledLikeC4Instance(root, entry, scan, timeoutMs, forceSync);
        } catch (error: any) {
            entry.busy = false;
            pooledLikeC4Instances.delete(key);
            await disposePooledInstance(entry);
            if (String(error?.message || '').includes('超时')) throw error;
            entry = undefined;
        }
    }
    if (!entry) {
        if (pooledLikeC4Instances.size >= MAX_POOLED_LIKE_C4_INSTANCES) {
            await trimPooledLikeC4Instances(MAX_POOLED_LIKE_C4_INSTANCES - 1);
        }
        const instance = await createPooledLikeC4Instance(root, timeoutMs);
        entry = {
            instance,
            signature: scan.signature,
            modelFingerprint: scan.modelFingerprint,
            jsonFingerprint: scan.jsonFingerprint,
            busy: true,
            lastUsedAt: Date.now(),
        };
        pooledLikeC4Instances.set(key, entry);
    }
    try {
        return await task(entry.instance);
    } finally {
        entry.busy = false;
        entry.lastUsedAt = Date.now();
        if (pooledLikeC4Instances.get(key) === entry && pooledLikeC4Instances.size > MAX_POOLED_LIKE_C4_INSTANCES) {
            await trimPooledLikeC4Instances(MAX_POOLED_LIKE_C4_INSTANCES);
        }
    }
}

/**
 * 在持久 LikeC4 实例池上执行一段操作（调用方必须已持有同一工作区的 runLikeC4Exclusive 队列）。
 * 适用于导出等需要直接访问 LikeC4 内部服务、又不希望每次 fromWorkspace 的场景。
 */
export async function withLikeC4Instance<T>(
    root: string,
    timeoutMs: number,
    task: (instance: any) => Promise<T> | T,
): Promise<T> {
    const scan = await scanLikeC4TopLevel(root);
    return await withPooledLikeC4Instance(root, scan, timeoutMs, task);
}

/** 超时/异常后丢弃当前工作区的持久实例，下一次调用会重新 fromWorkspace。 */
export async function invalidateLikeC4Instance(root: string): Promise<void> {
    const key = workspaceQueueKey(root);
    const entry = pooledLikeC4Instances.get(key);
    if (!entry) return;
    pooledLikeC4Instances.delete(key);
    await disposePooledInstance(entry);
}

// ─── 写入 ─────────────────────────────────────────────────

export async function writeLikeC4Model(
    root: string,
    name: string,
    content: string,
    options: { overwrite: boolean; expectedMtimeMs?: number },
): Promise<string> {
    if (typeof content !== 'string' || !content.trim()) throw new Error('LikeC4 模型内容不能为空');
    if (Buffer.byteLength(content, 'utf8') > MAX_MODEL_BYTES) throw new Error('LikeC4 模型超过 1MiB 限制');
    const absolute = resolveLikeC4WritePath(root, name);
    return await runLikeC4Exclusive(root, async () => {
        const stat = await fs.stat(absolute).catch(() => null);
        const exists = Boolean(stat);
        if (!exists && options.expectedMtimeMs !== undefined && options.overwrite) {
            // 调用方读到的版本已消失（被别的会话删除/改名），不要静默重建
            throw new Error(`LikeC4 模型已不存在（可能被其它会话移动或删除）: ${absolute}`);
        }
        if (exists && !options.overwrite) {
            throw new Error(`LikeC4 模型已存在，请使用 update_likec4_model: ${absolute}`);
        }
        if (exists && options.expectedMtimeMs !== undefined
            && Math.round(stat!.mtimeMs) !== Math.round(options.expectedMtimeMs)) {
            // 乐观锁：读后写之间被其它会话改过 → 报冲突，避免后写者静默覆盖前者全部内容
            throw new Error(`LikeC4 模型在读取后被其它会话修改（可能是并行的 Agent/工作流），请重新读取后再写: ${absolute}`);
        }
        // update 允许第一次创建，便于 Agent 以幂等方式保存资产。
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        const temp = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${process.pid}-${randomUUID()}.tmp`);
        try {
            await fs.writeFile(temp, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
            await fs.rename(temp, absolute);
        } finally {
            await fs.rm(temp, { force: true }).catch(() => undefined);
        }
        invalidateLikeC4Snapshot(root);
        return likeC4ModelRelativePath(name);
    });
}

/** 读取模型时同时返回 mtime，供 update 做乐观锁校验。 */
export async function statLikeC4Model(root: string, name: string): Promise<{ mtimeMs: number; bytes: number } | null> {
    const stat = await fs.stat(resolveLikeC4ReadPath(root, name)).catch(() => null);
    return stat ? { mtimeMs: Math.round(stat.mtimeMs), bytes: stat.size } : null;
}

// ─── 快照 ─────────────────────────────────────────────────

function mapErrors(instance: any): LikeC4ErrorInfo[] {
    const errors: LikeC4ErrorInfo[] = [];
    let raw: any[] = [];
    try {
        raw = instance.getErrors() || [];
    } catch {
        raw = [];
    }
    for (const error of raw) {
        const start = error?.range?.start;
        errors.push({
            message: String(error?.message ?? '未知错误'),
            line: typeof error?.line === 'number' ? error.line : (typeof start?.line === 'number' ? start.line + 1 : undefined),
            column: typeof start?.character === 'number' ? start.character + 1 : undefined,
            endLine: typeof error?.range?.end?.line === 'number' ? error.range.end.line + 1 : undefined,
            sourceFsPath: error?.sourceFsPath,
        });
    }
    return errors;
}

/**
 * 解析 LikeC4 工作区并生成布局视图。
 *
 * 行为要点：
 * - `.c4` 不存在时**不创建目录**，直接返回 missing 快照（只读工具不该产生副作用）；
 * - 带签名缓存：同一内容在 TTL 内复用，避免 create→validate→export 反复全量布局；
 * - 带超时：病态 DSL 不会无限占用会话 worker；
 * - 串行：与导出共用同一工作区队列，避免 dispose 竞态。
 */
export async function loadLikeC4Snapshot(root: string, options: LikeC4LoadOptions = {}): Promise<LikeC4Snapshot> {
    const directory = likeC4Directory(root);
    const dirStat = await fs.stat(directory).catch(() => null);
    if (!dirStat || !dirStat.isDirectory()) {
        return { root, updatedAt: Date.now(), views: [], errors: [], missing: true, elapsedMs: 0 };
    }
    const startedAt = Date.now();
    const wantLayout = options.layout !== false;
    const cacheKey = snapshotCacheKey(root, wantLayout);
    const initialScan = await scanLikeC4TopLevel(root);

    if (!options.fresh) {
        const cached = snapshotCache.get(cacheKey);
        if (cached && cached.signature === initialScan.signature
            && Date.now() - cached.at < SNAPSHOT_CACHE_TTL_MS) {
            return { ...cached.snapshot, cached: true, elapsedMs: Date.now() - startedAt };
        }
    }

    const timeoutMs = resolveTimeout(options.timeoutMs, DEFAULT_LOAD_TIMEOUT_MS);
    return await runLikeC4Exclusive(root, async () => {
        const scan = await scanLikeC4TopLevel(root);
        if (!options.fresh) {
            const cached = snapshotCache.get(cacheKey);
            if (cached && cached.signature === scan.signature
                && Date.now() - cached.at < SNAPSHOT_CACHE_TTL_MS) {
                return { ...cached.snapshot, cached: true, elapsedMs: Date.now() - startedAt };
            }
        }
        return await withPooledLikeC4Instance(root, scan, timeoutMs, async (instance) => {
            const errors: LikeC4ErrorInfo[] = [];
            let views: any[] = [];
            let modelData: any;
            let timedOut = false;
            try {
                if (wantLayout) {
                    const model = await withLikeC4Timeout(instance.layoutedModel(), timeoutMs, 'LikeC4 视图布局') as any;
                    modelData = model?.$data;
                } else {
                    const computed = await withLikeC4Timeout(
                        Promise.resolve().then(() => instance.computedModel()),
                        timeoutMs,
                        'LikeC4 模型计算',
                    ) as any;
                    modelData = computed?.$data;
                }
                const rawViews = modelData?.views;
                views = Array.isArray(rawViews) ? rawViews : Object.values(rawViews || {});
            } catch (error: any) {
                errors.push({ message: error?.message || String(error) });
                if (String(error?.message || '').includes('超时')) timedOut = true;
            }
            errors.push(...mapErrors(instance));
            if (timedOut) await invalidateLikeC4Instance(root);
            const snapshot: LikeC4Snapshot = {
                root,
                updatedAt: Date.now(),
                views,
                modelData,
                errors,
                missing: scan.signature === 'empty',
                elapsedMs: Date.now() - startedAt,
            };
            // 有错也缓存：同一份坏模型反复解析只会白烧 CPU；内容一变签名就失效
            snapshotCache.set(cacheKey, { signature: scan.signature, snapshot, at: Date.now() });
            return snapshot;
        }, options.fresh === true);
    });
}

// ─── 企业模板（样例图） ────────────────────────────────────

export interface LikeC4TemplateInfo {
    name: string;
    relativePath: string;
    bytes: number;
    /** 模板首行注释里可写 `// 用途: ...`，这里原样带出 */
    hint?: string;
}

/** 列出 `.c4/templates/*.c4`（企业样例图），供 Agent 按既有结构生成。 */
export async function listLikeC4Templates(root: string): Promise<LikeC4TemplateInfo[]> {
    const directory = likeC4TemplatesDirectory(root);
    const names = await fs.readdir(directory).catch(() => [] as string[]);
    const entries = await Promise.all(
        names.filter((item) => item.toLowerCase().endsWith('.c4')).sort().map(async (name): Promise<LikeC4TemplateInfo | null> => {
            const absolute = path.join(directory, name);
            const stat = await fs.stat(absolute).catch(() => null);
            if (!stat?.isFile()) return null;
            let hint: string | undefined;
            try {
                const head = (await fs.readFile(absolute, 'utf8')).split(/\r?\n/).slice(0, 3).join('\n');
                const match = head.match(/^\s*\/\/\s*(用途|hint)\s*[:：]\s*(.+)$/im);
                hint = match?.[2]?.trim();
            } catch {
                hint = undefined;
            }
            return {
                name: name.replace(/\.c4$/i, ''),
                relativePath: `${LIKEC4_TEMPLATES_DIRECTORY}/${name}`,
                bytes: stat.size,
                hint,
            };
        }),
    );
    return entries.filter((item): item is LikeC4TemplateInfo => item !== null);
}

/** 读取模板原文（大小受限，防止把巨型样例灌进上下文）。 */
export async function readLikeC4Template(root: string, name: string): Promise<{ relativePath: string; content: string }> {
    const raw = String(name || '').trim().replace(/\\/g, '/').replace(/^\.c4\/templates\//, '').replace(/\.c4$/i, '');
    if (!raw || raw.includes('/') || raw.includes('..')) {
        throw new Error('模板名只能是 .c4/templates 下的文件名');
    }
    const absolute = PathUtils.resolveReadPath(`${LIKEC4_TEMPLATES_DIRECTORY}/${raw}.c4`, root);
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat?.isFile()) throw new Error(`模板不存在: ${raw}`);
    if (stat.size > MAX_MODEL_BYTES) throw new Error('模板超过 1MiB，拒绝读取');
    return { relativePath: `${LIKEC4_TEMPLATES_DIRECTORY}/${raw}.c4`, content: await fs.readFile(absolute, 'utf8') };
}

// ─── 摘要 ─────────────────────────────────────────────────

export interface LikeC4SummaryOptions {
    /** 最多输出多少条错误（默认 12），超出给出截断提示 */
    maxErrors?: number;
}

export function formatLikeC4Summary(snapshot: LikeC4Snapshot, options: LikeC4SummaryOptions = {}): string {
    if (snapshot.missing) {
        return '[likec4] 尚无模型：.c4 目录为空或不存在。用 create_likec4_model 新建模型后再校验。';
    }
    const maxErrors = Math.max(1, options.maxErrors ?? 12);
    const lines = [
        `[likec4] ${snapshot.views.length} view(s), ${snapshot.errors.length} error(s)`
            + (snapshot.cached ? ' [cached]' : '')
            + (snapshot.elapsedMs ? ` ${snapshot.elapsedMs}ms` : ''),
        ...snapshot.views.map((view: any) => `- ${view.id}: ${view.title || view.id}`),
    ];
    if (snapshot.errors.length > 0) {
        const shown = snapshot.errors.slice(0, maxErrors);
        lines.push(...shown.map((error) => {
            const where = [
                error.sourceFsPath || '',
                error.line ? `:${error.line}${error.column ? `:${error.column}` : ''}` : '',
            ].join('');
            return `ERROR ${where} ${error.message}`;
        }));
        if (snapshot.errors.length > shown.length) {
            lines.push(`… 还有 ${snapshot.errors.length - shown.length} 条错误未显示（错误过多通常意味着模型结构性问题，先修最前面的）`);
        }
    }
    return lines.join('\n');
}

export function likeC4StatusOf(snapshot: LikeC4Snapshot): 'ok' | 'error' | 'missing' {
    if (snapshot.missing) return 'missing';
    return snapshot.errors.length > 0 ? 'error' : 'ok';
}

// 模块被 agent worker 加载时即开始预热；这里只用动态 import 并吞掉失败（主进程 ESM bundle 无 require，导出路径仍保持懒加载）。
preloadLikeC4();