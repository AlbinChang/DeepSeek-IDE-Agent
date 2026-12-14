import { promises as fs } from 'node:fs';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

import type {
    WorkflowEvent,
    WorkflowRunInfo,
    WorkflowRunQuery,
    WorkflowRunStatus,
} from '@/workflow/types.js';

const RUNS_DIRECTORY = path.join('.workflow', '.runs');
const RUN_ID_PATTERN = /^wf-[a-z0-9]+-[a-z0-9]+$/;
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_KEYS = 100;

const SECRET_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function isSecretKey(key: string): boolean {
    if (/api[-_]?key|authorization|password|secret|cookie/i.test(key)) return true;
    const normalized = key.replace(/[-_]/g, '').toLowerCase();
    return ['token', 'accesstoken', 'refreshtoken', 'authtoken', 'idtoken', 'bearertoken'].includes(normalized);
}

export interface SanitizeForStoreResult {
    value: unknown;
    /** 脱敏/截断后与原值 JSON 序列化结果是否一致（用于恢复安全检查，避免重复 JSON.stringify）。 */
    preserved: boolean;
}

export function sanitizeForStoreWithPreservation(
    value: unknown,
    maxStringChars: number,
    depth = 0,
): SanitizeForStoreResult {
    if (typeof value === 'string') {
        const masked = value.replace(SECRET_PATTERN, 'sk-***');
        if (masked.length <= maxStringChars) {
            return { value: masked, preserved: masked === value };
        }
        return {
            value: `${masked.slice(0, maxStringChars)}…[truncated ${masked.length - maxStringChars} chars]`,
            preserved: false,
        };
    }
    if (value === null || value === undefined) return { value, preserved: true };
    if (typeof value !== 'object') {
        return {
            value,
            preserved: typeof value === 'number' || typeof value === 'boolean',
        };
    }
    if (depth >= MAX_SANITIZE_DEPTH) return { value: '[max-depth]', preserved: false };
    if (Array.isArray(value)) {
        const length = value.length;
        let preserved = length <= MAX_SANITIZE_KEYS;
        const limit = Math.min(length, MAX_SANITIZE_KEYS);
        const result = new Array<unknown>(limit);
        for (let index = 0; index < limit; index++) {
            const child = sanitizeForStoreWithPreservation(value[index], maxStringChars, depth + 1);
            result[index] = child.value;
            if (!child.preserved) preserved = false;
        }
        return { value: result, preserved };
    }

    const prototype = Object.getPrototypeOf(value);
    let preserved = prototype === Object.prototype || prototype === null;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > MAX_SANITIZE_KEYS) preserved = false;
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, entry] of entries.slice(0, MAX_SANITIZE_KEYS)) {
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            preserved = false;
            continue;
        }
        if (isSecretKey(key)) {
            if (entry && entry !== '******') preserved = false;
            result[key] = entry ? '******' : entry;
            continue;
        }
        const child = sanitizeForStoreWithPreservation(entry, maxStringChars, depth + 1);
        result[key] = child.value;
        if (!child.preserved) preserved = false;
    }
    return { value: result, preserved };
}

export function sanitizeForStore(value: unknown, maxStringChars: number, depth = 0): unknown {
    return sanitizeForStoreWithPreservation(value, maxStringChars, depth).value;
}

export function isValidRunId(runId: string): boolean {
    return typeof runId === 'string' && RUN_ID_PATTERN.test(runId);
}

function isSamePath(left: string, right: string): boolean {
    const a = path.resolve(left);
    const b = path.resolve(right);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export class WorkflowRunStore {
    private readonly preparedDirectories = new Set<string>();

    constructor(private readonly root: string) {}

    public get runsDirectory(): string {
        return path.join(this.root, RUNS_DIRECTORY);
    }

    public newRunId(): string {
        return `wf-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    }

    public getRunDirectory(runId: string): string {
        if (!isValidRunId(runId)) {
            throw new Error(`Invalid workflow runId: ${runId}`);
        }
        return path.join(this.runsDirectory, runId);
    }

    private async ensureRunDirectory(runId: string): Promise<string> {
        const directory = this.getRunDirectory(runId);
        if (!this.preparedDirectories.has(directory)) {
            await fs.mkdir(directory, { recursive: true });
            this.preparedDirectories.add(directory);
        }
        return directory;
    }

    public async create(snapshot: WorkflowRunInfo): Promise<void> {
        const directory = await this.ensureRunDirectory(snapshot.runId);
        await fs.mkdir(path.join(directory, 'artifacts'), { recursive: true });
        await this.writeSnapshot(snapshot);
    }

    public async save(snapshot: WorkflowRunInfo): Promise<void> {
        await this.ensureRunDirectory(snapshot.runId);
        await this.writeSnapshot(snapshot);
    }

    public async read(runId: string): Promise<WorkflowRunInfo | null> {
        let raw: string;
        try {
            raw = await fs.readFile(path.join(this.getRunDirectory(runId), 'run.json'), 'utf8');
        } catch (error: any) {
            if (error?.code === 'ENOENT') return null;
            throw error;
        }
        try {
            const parsed = JSON.parse(raw) as WorkflowRunInfo;
            if (!parsed || parsed.runId !== runId || parsed.schemaVersion !== 1) return null;
            return parsed;
        } catch {
            return null;
        }
    }

    public async list(query: WorkflowRunQuery = {}): Promise<WorkflowRunInfo[]> {
        let entries: Dirent[];
        try {
            entries = await fs.readdir(this.runsDirectory, { withFileTypes: true });
        } catch (error: any) {
            if (error?.code === 'ENOENT') return [];
            throw error;
        }

const candidates = entries
            .filter((entry) => entry.isDirectory() && isValidRunId(entry.name))
            .map((entry) => entry.name);

        // 串行读盘在 100 条记录时约 250ms；按批并行（上限 16）把 IO 等待重叠起来。
        const CONCURRENCY = 16;
        const loaded: (WorkflowRunInfo | null)[] = new Array(candidates.length).fill(null);
        for (let offset = 0; offset < candidates.length; offset += CONCURRENCY) {
            const batch = candidates.slice(offset, offset + CONCURRENCY);
            const results = await Promise.all(batch.map((runId) => this.read(runId)));
            results.forEach((run, index) => {
                loaded[offset + index] = run;
            });
        }

        const runs: WorkflowRunInfo[] = [];
        for (const run of loaded) {
            if (!run) continue;
            if (query.userId && run.userId !== query.userId) continue;
            if (query.root && !isSamePath(run.root, query.root)) continue;
            if (query.status && run.status !== query.status) continue;
            runs.push(run);
        }
        runs.sort((left, right) => right.createdAt - left.createdAt);
        return runs;
    }

    public async appendEvent(runId: string, event: WorkflowEvent): Promise<void> {
        const directory = await this.ensureRunDirectory(runId);
        await fs.appendFile(path.join(directory, 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8');
    }

    public async readEvents(runId: string, limit = 500): Promise<WorkflowEvent[]> {
        const keep = Math.max(1, Math.floor(limit));
        const filePath = path.join(this.getRunDirectory(runId), 'events.jsonl');
        let raw: string;
        try {
            const handle = await fs.open(filePath, 'r');
            try {
                const { size } = await handle.stat();
                if (size === 0) return [];
                // 只从文件尾部按块倒读，避免为最后几百条事件加载整份 events.jsonl。
                const chunkSize = 64 * 1024;
                const chunks: Buffer[] = [];
                let position = size;
                let newlines = 0;
                while (position > 0 && newlines <= keep) {
                    const length = Math.min(chunkSize, position);
                    position -= length;
                    const buffer = Buffer.alloc(length);
                    const { bytesRead } = await handle.read(buffer, 0, length, position);
                    const chunk = buffer.subarray(0, bytesRead);
                    chunks.unshift(chunk);
                    for (const byte of chunk) {
                        if (byte === 0x0a) newlines += 1;
                    }
                }
                raw = Buffer.concat(chunks).toString('utf8');
            } finally {
                await handle.close();
            }
        } catch (error: any) {
            if (error?.code === 'ENOENT') return [];
            throw error;
        }
        const lines = raw.split(/\r?\n/).filter(Boolean);
        const selected = lines.slice(-keep);
        const events: WorkflowEvent[] = [];
        for (const line of selected) {
            try {
                events.push(JSON.parse(line) as WorkflowEvent);
            } catch {
                // 单行损坏不影响其余事件
            }
        }
        return events;
    }

    /**
     * 清理已结束的 run：排队/运行中/等待审批的记录永不删除；
     * failed/cancelled/succeeded/interrupted 只保留最新的 maxRuns 条，避免中断记录无限增长。
     */
    public async prune(maxRuns: number): Promise<number> {
        const runs = await this.list();
        const active: WorkflowRunStatus[] = ['queued', 'running', 'waiting_approval'];
        const removable = runs
            .filter((run) => !active.includes(run.status))
            .sort((left, right) => right.createdAt - left.createdAt);
        const keep = new Set(runs.filter((run) => active.includes(run.status)).map((run) => run.runId));
        for (const run of removable.slice(0, Math.max(0, maxRuns - keep.size))) {
            keep.add(run.runId);
        }

let removed = 0;
        for (const run of runs) {
            if (keep.has(run.runId)) continue;
            // 删除前复核：清理期间该 run 可能被恢复或重启，活跃记录必须保留。
            const latest = await this.read(run.runId).catch(() => null);
            if (latest && active.includes(latest.status)) {
                keep.add(latest.runId);
                continue;
            }
            const directory = this.getRunDirectory(run.runId);
            await fs.rm(directory, { recursive: true, force: true });
            this.preparedDirectories.delete(directory);
            removed++;
        }
        return removed;
    }

    public async delete(runId: string): Promise<void> {
        const directory = this.getRunDirectory(runId);
        await fs.rm(directory, { recursive: true, force: true });
        this.preparedDirectories.delete(directory);
    }

    private async writeSnapshot(snapshot: WorkflowRunInfo): Promise<void> {
        const target = path.join(this.getRunDirectory(snapshot.runId), 'run.json');
        const temporary = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
        await fs.writeFile(temporary, JSON.stringify(snapshot), 'utf8');
        try {
            for (let attempt = 0; ; attempt++) {
                try {
                    await fs.rename(temporary, target);
                    break;
                } catch (error) {
                    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
                    if (attempt >= 2 || !['EPERM', 'EBUSY', 'EACCES'].includes(String(code))) throw error;
                    await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
                }
            }
        } catch (error) {
            try {
                await fs.rm(temporary, { force: true });
            } catch (cleanupError) {
                console.warn('[WorkflowRunStore] Failed to remove temporary snapshot:', cleanupError);
            }
            throw error;
        }
    }
}
