import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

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

/** `.c4` 顶层文件签名：文件增删改都会改变它，用于缓存命中判定。 */
export async function likeC4FilesSignature(root: string): Promise<string> {
    const directory = likeC4Directory(root);
    const names = await fs.readdir(directory).catch(() => [] as string[]);
    const relevant = names.filter((name) => /\.(c4|json)$/i.test(name)).sort();
    if (relevant.length === 0) return 'empty';
    const parts: string[] = [];
    for (const name of relevant) {
        const stat = await fs.stat(path.join(directory, name)).catch(() => null);
        if (!stat) continue;
        parts.push(`${name}:${Math.round(stat.mtimeMs)}:${stat.size}`);
    }
    return parts.join('|') || 'empty';
}

interface SnapshotCacheEntry {
    signature: string;
    snapshot: LikeC4Snapshot;
    at: number;
}

const snapshotCache = new Map<string, SnapshotCacheEntry>();

/** 写入模型后调用：让下一次读取必然重新解析（跨进程的改动靠签名变化兜底）。 */
export function invalidateLikeC4Snapshot(root: string): void {
    snapshotCache.delete(workspaceQueueKey(root));
}

export function clearLikeC4SnapshotCache(): void {
    snapshotCache.clear();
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
    const signature = await likeC4FilesSignature(root);
    const cacheKey = workspaceQueueKey(root);
    const startedAt = Date.now();

    if (!options.fresh) {
        const cached = snapshotCache.get(cacheKey);
        if (cached && cached.signature === signature && Date.now() - cached.at < SNAPSHOT_CACHE_TTL_MS) {
            return { ...cached.snapshot, cached: true, elapsedMs: Date.now() - startedAt };
        }
    }

    const timeoutMs = resolveTimeout(options.timeoutMs, DEFAULT_LOAD_TIMEOUT_MS);
    return await runLikeC4Exclusive(root, async () => {
        const { LikeC4 } = await import('likec4');
        const instancePromise = LikeC4.fromWorkspace(directory, { logger: false });
        let instance: Awaited<typeof instancePromise>;
        try {
            instance = await withLikeC4Timeout(instancePromise, timeoutMs, 'LikeC4 解析');
        } catch (error) {
            // 超时后底层解析仍会继续；等它落定并 dispose，避免下一次解析撞上未释放的 LanguageServices。
            await withLikeC4Timeout(instancePromise, timeoutMs, 'LikeC4 清理')
                .then((late) => late?.dispose?.())
                .catch(() => undefined);
            throw error;
        }
        try {
            const errors: LikeC4ErrorInfo[] = [];
            let views: any[] = [];
            let modelData: any;
            try {
                const model = await withLikeC4Timeout(instance.layoutedModel(), timeoutMs, 'LikeC4 视图布局');
                modelData = model.$data;
                const rawViews = modelData?.views;
                views = Array.isArray(rawViews) ? rawViews : Object.values(rawViews || {});
            } catch (error: any) {
                errors.push({ message: error?.message || String(error) });
            }
            errors.push(...mapErrors(instance));
            const snapshot: LikeC4Snapshot = {
                root,
                updatedAt: Date.now(),
                views,
                modelData,
                errors,
                missing: signature === 'empty',
                elapsedMs: Date.now() - startedAt,
            };
            if (errors.length === 0) {
                snapshotCache.set(cacheKey, { signature, snapshot, at: Date.now() });
            } else {
                // 有错也缓存：同一份坏模型反复解析只会白烧 CPU；内容一变签名就失效
                snapshotCache.set(cacheKey, { signature, snapshot, at: Date.now() });
            }
            return snapshot;
        } finally {
            await instance.dispose().catch(() => undefined);
        }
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
    const templates: LikeC4TemplateInfo[] = [];
    for (const name of names.filter((item) => item.toLowerCase().endsWith('.c4')).sort()) {
        const absolute = path.join(directory, name);
        const stat = await fs.stat(absolute).catch(() => null);
        if (!stat?.isFile()) continue;
        let hint: string | undefined;
        try {
            const head = (await fs.readFile(absolute, 'utf8')).split(/\r?\n/).slice(0, 3).join('\n');
            const match = head.match(/^\s*\/\/\s*(用途|hint)\s*[:：]\s*(.+)$/im);
            hint = match?.[2]?.trim();
        } catch {
            hint = undefined;
        }
        templates.push({
            name: name.replace(/\.c4$/i, ''),
            relativePath: `${LIKEC4_TEMPLATES_DIRECTORY}/${name}`,
            bytes: stat.size,
            hint,
        });
    }
    return templates;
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