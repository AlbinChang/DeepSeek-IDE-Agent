/**
 * ESB TCP 执行历史（`.esb-tcp/history.jsonl`，每行一条 JSON）。
 *
 * 每次单次/批量执行都会自动落一条记录（成功与失败都写），用于复盘与「上次怎么调的」恢复；
 * 写盘失败只记日志，绝不影响本次请求结果（SRS 7.8.9）。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { EsbTcpMode, EsbTcpProtocolConfig } from './esbTcpProtocol.js';
import type { EsbTcpHistoryConfig } from './esbTcpConfig.js';
import { ESB_TCP_HISTORY_DIR, ESB_TCP_HISTORY_FILE } from './esbTcpConfig.js';
import { ESB_TCP_TIMEZONE, formatBeijingTime } from './esbTcpUtil.js';

export interface EsbTcpHistoryRecord {
    savedAt: string;
    timezone: string;
    status: 'SUCCESS' | 'FAIL' | 'SKIPPED';
    kind: 'single' | 'batch';
    traceId?: string;
    caseId?: string;
    caseName?: string;
    sessionId: string;
    targetId?: string;
    target: string;
    mode: EsbTcpMode;
    protocol: EsbTcpProtocolConfig;
    requestText: string;
    requestChars: number;
    requestTruncated: boolean;
    requestBytes?: number;
    responseBytes?: number;
    responseText?: string;
    errorCode?: string;
    errorMessage?: string;
    costMs: number;
    assertFailed?: boolean;
}

export interface EsbTcpHistoryQuery {
    limit?: number;
    traceId?: string;
    includeRequest?: boolean;
}

export interface EsbTcpHistoryQueryResult {
    path: string;
    records: EsbTcpHistoryRecord[];
    total: number;
}

export function esbTcpHistoryPath(workspaceRoot: string): string {
    return path.join(path.resolve(workspaceRoot), ESB_TCP_HISTORY_DIR, ESB_TCP_HISTORY_FILE);
}

/** 单条记录最长保留的请求文本字符数（超长截断并标记）。 */
export function truncateRequest(text: string, maxChars: number): { text: string; truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    return { text: text.slice(0, maxChars), truncated: true };
}

export function buildHistoryRecord(
    input: Omit<EsbTcpHistoryRecord, 'savedAt' | 'timezone' | 'requestChars' | 'requestTruncated'>,
    maxRequestChars: number,
): EsbTcpHistoryRecord {
    const { text, truncated } = truncateRequest(input.requestText ?? '', maxRequestChars);
    return {
        ...input,
        requestText: text,
        requestChars: input.requestText?.length ?? 0,
        requestTruncated: truncated,
        savedAt: formatBeijingTime(),
        timezone: ESB_TCP_TIMEZONE,
    };
}

/**
 * 追加历史并裁剪到 maxRecords。
 *
 * 行数在进程内缓存（历史文件只由 Agent 进程写），因此常态只是一次 append；
 * 只有真正超限时才读回文件、保留最近 maxRecords 行并以 tmp+rename 原子替换。
 */
const historyLineCounts = new Map<string, number>();
/**
 * 上次由本进程写入后的文件字节数。
 *
 * 行数缓存只在「文件确实只由本进程追加」时可靠。工作区可能同时被多个 Agent 进程
 * （多个应用实例）写同一个历史文件，或被用户/清理工具截断；此时缓存会落后于真实内容，
 * `count <= maxRecords` 判断成立、裁剪永不触发，历史文件可以无限增长。
 * 每次追加后 stat 一次拿到真实大小，与「上次大小 + 本次写入字节」不一致就重新数行。
 */
const historyFileSizes = new Map<string, number>();

async function countRecordLines(filePath: string): Promise<number> {
    try {
        const text = await fs.readFile(filePath, 'utf8');
        return text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
    } catch {
        return 0;
    }
}

const historyWriteQueues = new Map<string, Promise<unknown>>();

/**
 * 同一历史文件的写入串行化。
 * 并发 append 会让行数缓存与裁剪互相踩（两个 append 都读到旧计数，实际行数超出缓存），
 * 固定 tmp 名 `*.tmp` 在并发裁剪时还会互相覆盖、可能丢记录。
 */
function withHistoryQueue<T>(filePath: string, task: () => Promise<T>): Promise<T> {
    const previous = historyWriteQueues.get(filePath) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.then(() => undefined, () => undefined);
    historyWriteQueues.set(filePath, tail);
    tail.finally(() => {
        if (historyWriteQueues.get(filePath) === tail) historyWriteQueues.delete(filePath);
    });
    return next;
}

export async function appendHistory(
    workspaceRoot: string,
    config: EsbTcpHistoryConfig,
    records: readonly EsbTcpHistoryRecord[],
): Promise<string> {
    const filePath = esbTcpHistoryPath(workspaceRoot);
    if (!records.length) return filePath;
    return withHistoryQueue(filePath, () => appendHistoryLocked(filePath, config, records));
}

async function appendHistoryLocked(
    filePath: string,
    config: EsbTcpHistoryConfig,
    records: readonly EsbTcpHistoryRecord[],
): Promise<string> {
await fs.mkdir(path.dirname(filePath), { recursive: true });
    const payload = records.map((record) => `${JSON.stringify(record)}\n`).join('');
    const expectedSize = historyFileSizes.get(filePath);
    await fs.appendFile(filePath, payload, 'utf8');

    const actualSize = await fs.stat(filePath).then((stats) => stats.size).catch(() => -1);
    const known = historyLineCounts.get(filePath);
    // 大小对不上（外部追加/截断/删除）时以文件为准，避免缓存落后导致永不裁剪
    const drifted = known === undefined
        || expectedSize === undefined
        || actualSize !== expectedSize + Buffer.byteLength(payload, 'utf8');
    const count = drifted ? await countRecordLines(filePath) : known + records.length;
    historyLineCounts.set(filePath, count);
    historyFileSizes.set(filePath, actualSize >= 0 ? actualSize : await fs.stat(filePath).then((stats) => stats.size).catch(() => 0));
    if (count <= config.maxRecords) return filePath;

    const text = await fs.readFile(filePath, 'utf8');
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
if (lines.length <= config.maxRecords) {
        historyLineCounts.set(filePath, lines.length);
        historyFileSizes.set(filePath, actualSize >= 0 ? actualSize : 0);
        return filePath;
    }
const kept = lines.slice(-config.maxRecords);
    const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
        await fs.writeFile(tmpPath, `${kept.join('\n')}\n`, 'utf8');
        await fs.rename(tmpPath, filePath);
    } finally {
        // 裁剪失败（目标被占用/只读）不能把 .tmp 留在工作区：历史文件按工作区长期存在，残留会累积。
        await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    }
historyLineCounts.set(filePath, kept.length);
    historyFileSizes.set(filePath, Buffer.byteLength(`${kept.join('\n')}\n`, 'utf8'));
    return filePath;
}

/** 读取历史（最新在前）。解析失败的行直接跳过，不让脏数据阻断查询。 */
export async function readHistory(
    workspaceRoot: string,
    query: EsbTcpHistoryQuery = {},
): Promise<EsbTcpHistoryQueryResult> {
    const filePath = esbTcpHistoryPath(workspaceRoot);
    const limit = Math.min(50, Math.max(1, Math.trunc(query.limit ?? 10)));
    let text: string;
    try {
        text = await fs.readFile(filePath, 'utf8');
    } catch {
        return { path: filePath, records: [], total: 0 };
    }

    const parsed: EsbTcpHistoryRecord[] = [];
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const record = JSON.parse(trimmed) as EsbTcpHistoryRecord;
            if (record && typeof record === 'object') parsed.push(record);
        } catch {
            // 忽略损坏行
        }
    }

    const filtered = query.traceId
        ? parsed.filter((record) => record.traceId === query.traceId)
        : parsed;
    const records = filtered.slice(-limit).reverse().map((record) => (query.includeRequest
        ? record
        : { ...record, requestText: '', responseText: record.responseText?.slice(0, 200) }));
    return { path: filePath, records, total: filtered.length };
}
