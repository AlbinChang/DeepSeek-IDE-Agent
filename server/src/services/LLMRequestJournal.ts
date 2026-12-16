import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import * as zlib from "node:zlib";
import { getAgentSessionStateDir } from "@/utils/AgentSessionState.js";
import { redactSensitiveText } from "@/utils/LogRedaction.js";
export type AgentStage = "主Agent" | "评估Agent" | "工作流步骤";
export type LLMRequestStatus = "pending" | "completed" | "discarded" | "cancelled";
export interface LLMRequestRecoveryContext {
    userInstruction?: string;
    pinnedUserMessage?: string;
    mainAgentFinalReply?: string;
}
export interface LLMRequestMetadata {
    requestIndex: number;
    userId: string;
    modelId: string;
    providerId?: string;
    agentStage: AgentStage;
    timestamp: number;
    crc32: string;
    traceId?: string;
    status: LLMRequestStatus;
    recoveryContext?: LLMRequestRecoveryContext;
}
export interface LLMRequestRecord {
    requestIndex: number;
    metadata: LLMRequestMetadata;
    payload: Record<string, any>;
}
interface RecordRequestOptions {
    root: string;
    userId: string;
    modelId: string;
    providerId?: string;
    agentStage: AgentStage;
    traceId?: string;
    recoveryContext?: LLMRequestRecoveryContext;
    payload: Record<string, any>;
    timestamp?: number;
}
interface StoredLLMRequestRecord extends LLMRequestRecord {
    rawPayload: Buffer;
}
const MAX_REQUEST_FILES = 100;
const REQUEST_FILE_PATTERN = /^request-(\d+)\.json$/;
const VALID_STAGES = new Set<AgentStage>(["主Agent", "评估Agent", "工作流步骤"]);
const VALID_STATUSES = new Set<LLMRequestStatus>(["pending", "completed", "discarded", "cancelled"]);
const CRC_CHUNK_SIZE = 64 * 1024;
const METADATA_READ_CHUNK_SIZE = 16 * 1024;
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120];
const nativeCrc32 = (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32;
const crc32Table = new Uint32Array(256);
for (let index = 0; index < crc32Table.length; index++) { let value = index;
    for (let bit = 0; bit < 8; bit++) { value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    crc32Table[index] = value >>> 0;
}
export function calculateCrc32(value: string | Buffer): string { if (typeof nativeCrc32 === "function") {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
        return (nativeCrc32(bytes) >>> 0).toString(16).padStart(8, "0");
    }
    let crc = 0xffffffff;
    const update = (bytes: Buffer) => { for (const byte of bytes) { crc = crc32Table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
        }
    };
    if (Buffer.isBuffer(value)) { update(value);
    } else { for (let offset = 0; offset < value.length;) { let end = Math.min(offset + CRC_CHUNK_SIZE, value.length);
            const lastCodeUnit = value.charCodeAt(end - 1);
            if (end < value.length
                && lastCodeUnit >= 0xd800
                && lastCodeUnit <= 0xdbff) { end--;
            }
            update(Buffer.from(value.slice(offset, end), "utf8"));
            offset = end;
        }
    }
    return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}
function isNodeError(error: unknown): error is NodeJS.ErrnoException { return error instanceof Error && "code" in error;
}
export class LLMRequestJournal {
    private static instance: LLMRequestJournal;
    private readonly workspaceQueues = new Map<string, Promise<void>>();
    private readonly trackedDirectories = new Set<string>();
    private readonly nextRequestIndices = new Map<string, number>();
    /** 每个工作区最新一条 pending 记录的序号（-1 表示没有），用于清理时保护崩溃恢复候选 */
    private readonly latestPendingIndices = new Map<string, number>();
    /** 本进程内正在执行的 trace（工作区::traceId → 引用计数），这些请求不能被当成「上次未完成」重新恢复 */
    private readonly activeTraces = new Map<string, number>();
    public static getInstance(): LLMRequestJournal { if (!this.instance) { this.instance = new LLMRequestJournal();
        }
        return this.instance;
    }
    public trackWorkspace(root: string): void { this.trackedDirectories.add(this.getDirectory(root));
    }
    /**
     * 标记某个 trace 正在本进程执行。执行中的请求处于 pending 状态，
     * 但它不是「上次崩溃遗留的请求」：渲染进程重载（Ctrl+R/HMR）后再次弹出恢复提示，
     * 会导致同一条 trace 被并发恢复，其中一方结束时会把记录标记为 completed，
     * 另一方随后恢复就会报「请求已不存在或无法恢复」。
     */
    public markTraceActive(root: string, traceId?: string): void { if (!traceId)
            return;
        const key = this.getTraceKey(root, traceId);
        this.activeTraces.set(key, (this.activeTraces.get(key) ?? 0) + 1);
    }
    public clearTraceActive(root: string, traceId?: string): void { if (!traceId)
            return;
        const key = this.getTraceKey(root, traceId);
        const count = this.activeTraces.get(key);
        if (count === undefined)
            return;
        if (count <= 1) { this.activeTraces.delete(key);
        } else { this.activeTraces.set(key, count - 1);
        }
    }
    public async recordRequest(options: RecordRequestOptions): Promise<LLMRequestMetadata> {
        const directory = this.getDirectory(options.root);
        this.trackedDirectories.add(directory);
        return this.runExclusive(directory, async () => { await fs.mkdir(directory, { recursive: true });
            const sequenceKey = this.getQueueKey(directory);
            let requestIndex = this.nextRequestIndices.get(sequenceKey);
            if (requestIndex === undefined) { requestIndex = await this.restoreNextRequestIndex(directory);
            }
            // 诊断副本必须脱敏：payload 里可能带 apiKey/token，或 read_file 读到的密钥。
            const rawPayload = redactSensitiveText(JSON.stringify(options.payload));
            if (!rawPayload) { throw new Error("LLM request payload cannot be serialized to JSON");
            }
            const rawPayloadBuffer = Buffer.from(rawPayload, "utf8");
            const metadata: LLMRequestMetadata = { requestIndex, userId: options.userId, modelId: options.modelId,
                providerId: options.providerId, agentStage: options.agentStage,
                timestamp: options.timestamp ?? Date.now(), crc32: calculateCrc32(rawPayloadBuffer), traceId: options.traceId,
                status: "pending", recoveryContext: options.recoveryContext, };
            const filePath = path.join(directory, `request-${requestIndex}.json`);
            await this.writeRecordAtomically(filePath, metadata, rawPayloadBuffer);
            this.nextRequestIndices.set(sequenceKey, requestIndex + 1);
            this.latestPendingIndices.set(sequenceKey, requestIndex);
            await this.pruneOldRequests(directory);
            return metadata;
        });
    }
    public async getPendingRecovery(root: string, userId: string): Promise<LLMRequestRecord | null> {
        const directory = this.getDirectory(root);
        this.trackedDirectories.add(directory);
        return this.getPendingRecoveryFromDirectory(directory, userId,
            (traceId) => this.isTraceActive(directory, traceId));
    }
    /**
     * 读取指定 journal 目录中的待恢复记录。
     *
     * 恢复查询是只读且必须低延迟的：它不排进写入队列（原子重命名保证读到的总是完整快照），
     * 并且只解析元数据行；只有命中当前用户且需要校验完整性时才读 payload。
     */
    public async getPendingRecoveryFromDirectory(directory: string, userId: string, isTraceActive: (traceId?: string) => boolean = () => false): Promise<LLMRequestRecord | null> {
        const resolvedDirectory = path.resolve(directory);
        const stopFlagPath = path.join(resolvedDirectory, "stop-normal.flag");
        let normalShutdown = false;
        try { await fs.access(stopFlagPath);
            normalShutdown = true;
        } catch (error) { if (!isNodeError(error) || error.code !== "ENOENT")
                throw error;
        }
        if (normalShutdown) { return this.runExclusive(resolvedDirectory, async () => {
                await this.updateRequestStatuses(resolvedDirectory, () => true, "completed");
                await fs.unlink(stopFlagPath).catch((error) => { if (!isNodeError(error) || error.code !== "ENOENT")
                        throw error;
                });
                return null;
            });
        }
        const files = (await this.listRequestFiles(resolvedDirectory))
            .sort((left, right) => right.requestIndex - left.requestIndex);
        for (const file of files) { let candidateMetadata: LLMRequestMetadata | undefined;
            let acceptedCandidate = false;
            const record = await this.readRecordFile(file.filePath, file.requestIndex, false, (metadata) => {
                candidateMetadata = metadata;
                if (metadata.userId !== userId || metadata.status !== "pending")
                    return false;
                // 正在本进程执行的 trace 不是「上次未完成」，恢复它会造成同一任务并发执行
                if (isTraceActive(metadata.traceId))
                    return false;
                acceptedCandidate = true;
                return true;
            });
            if (record)
                return this.toRequestRecord(record, true);
            // 命中当前用户但明确是已完成/执行中的记录：直接返回 null（无需读取 payload 做 CRC）。
            if (candidateMetadata && candidateMetadata.userId === userId && !acceptedCandidate)
                return null;
            // acceptedCandidate 但 record 为空 = 候选记录 CRC/结构损坏：继续回退到更早的有效记录。
        }
        return null;
    }
    public async readPendingRequest(root: string, userId: string, requestIndex: number): Promise<LLMRequestRecord> {
        const directory = this.getDirectory(root);
        this.trackedDirectories.add(directory);
        if (!Number.isSafeInteger(requestIndex) || requestIndex < 0) {
            throw new Error("Invalid LLM request index");
        }
        const filePath = path.join(directory, `request-${requestIndex}.json`);
        const record = await this.readRecordFile(filePath, requestIndex);
        if (!record || record.metadata.userId !== userId || record.metadata.status !== "pending") {
            throw new Error(`Pending LLM request ${requestIndex} was not found or is no longer recoverable`);
        }
        if (this.isTraceActive(directory, record.metadata.traceId)) {
            throw new Error(`Pending LLM request ${requestIndex} is still running in this session`);
        }
        return this.toRequestRecord(record);
    }
    public async findLatestPendingRequestForTrace(root: string, userId: string, traceId: string, agentStage: AgentStage): Promise<LLMRequestRecord | null> {
        const directory = this.getDirectory(root);
        this.trackedDirectories.add(directory);
        const files = (await this.listRequestFiles(directory))
            .sort((left, right) => right.requestIndex - left.requestIndex);
        for (const file of files) { const record = await this.readRecordFile(file.filePath, file.requestIndex, true,
                (metadata) => metadata.userId === userId
                    && metadata.traceId === traceId
                    && metadata.agentStage === agentStage
                    && metadata.status === "pending");
            if (record)
                return this.toRequestRecord(record);
        }
        return null;
    }
    public async discardRecovery(root: string, userId: string, requestIndex: number): Promise<void> {
        const directory = this.getDirectory(root);
        this.trackedDirectories.add(directory);
        await this.discardRecoveryFromDirectory(directory, userId, requestIndex);
    }
    public async discardRecoveryFromDirectory(directory: string, userId: string, requestIndex: number): Promise<void> {
        const resolvedDirectory = path.resolve(directory);
        await this.runExclusive(resolvedDirectory, async () => { if (!Number.isSafeInteger(requestIndex) || requestIndex < 0) {
                throw new Error("Invalid LLM request index");
            }
            const filePath = path.join(resolvedDirectory, `request-${requestIndex}.json`);
            const record = await this.readRecordFile(filePath, requestIndex, false,
                (metadata) => metadata.userId === userId);
            // 记录可能已被清理/损坏/被更早的恢复流程终结。放弃恢复必须是幂等的：
            // 否则 UI 会一直停留在「恢复上次未完成的对话」弹窗里，既无法恢复也无法关闭。
            if (!record || record.metadata.status !== "pending") { return;
            }
            await this.updateRequestStatuses(resolvedDirectory, (candidate) => candidate.metadata.userId === userId
                && (record.metadata.traceId
                    ? candidate.metadata.traceId === record.metadata.traceId
                    : candidate.requestIndex === requestIndex), "discarded");
        });
    }
    public async completeTrace(root: string, userId: string, traceId: string): Promise<void> { if (!traceId)
            return;
        const directory = this.getDirectory(root);
        this.trackedDirectories.add(directory);
        await this.runExclusive(directory, async () => {
            await this.updateRequestStatuses(directory, (record) => record.metadata.userId === userId && record.metadata.traceId === traceId, "completed");
        });
    }
    public async cancelTrace(root: string, userId: string, traceId: string): Promise<void> { if (!traceId)
            return;
        const directory = this.getDirectory(root);
        this.trackedDirectories.add(directory);
        await this.runExclusive(directory, async () => {
            await this.updateRequestStatuses(directory, (record) => record.metadata.userId === userId && record.metadata.traceId === traceId, "cancelled");
        });
    }
    public async discardPendingForUser(root: string, userId: string): Promise<void> {
        const directory = this.getDirectory(root);
        this.trackedDirectories.add(directory);
        await this.runExclusive(directory, async () => {
            await this.updateRequestStatuses(directory, (record) => record.metadata.userId === userId, "discarded");
        });
    }
    public async markNormalShutdown(): Promise<void> { const directories = [...this.trackedDirectories];
        const failures: Error[] = [];
        for (const directory of directories) { try { await this.runExclusive(directory, async () => {
                    await fs.mkdir(directory, { recursive: true });
                    await fs.writeFile(path.join(directory, "stop-normal.flag"), `${new Date().toISOString()}\n`, "utf8");
                });
            } catch (error) { const failure = error instanceof Error ? error : new Error(String(error));
                console.error(`[LLMRequestJournal] Failed to mark normal shutdown in ${directory}:`, failure);
                failures.push(failure);
            }
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, "Failed to mark one or more workspaces for normal shutdown");
        }
    }
    private getDirectory(root: string): string { const sessionDir = getAgentSessionStateDir('journal');
        if (sessionDir)
            return sessionDir;
        if (typeof root !== "string" || !root.trim() || !path.isAbsolute(root)) {
            throw new Error("A valid absolute workspace path is required for LLM request recovery");
        }
        return path.join(path.resolve(root), ".llm-request");
    }
    private async restoreNextRequestIndex(directory: string): Promise<number> {
        const files = await this.listRequestFiles(directory);
        const latestIndex = files.reduce((max, file) => Math.max(max, file.requestIndex), -1);
        const sequenceKey = this.getQueueKey(directory);
        const nextIndex = Math.max(this.nextRequestIndices.get(sequenceKey) ?? 0, latestIndex + 1);
        this.nextRequestIndices.set(sequenceKey, nextIndex);
        return nextIndex;
    }
    private getQueueKey(directory: string): string {
        return process.platform === "win32" ? directory.toLowerCase() : directory;
    }
    private getTraceKey(root: string, traceId: string): string {
        return `${this.getQueueKey(this.getDirectory(root))}::${traceId}`;
    }
    private isTraceActive(directory: string, traceId?: string): boolean { if (!traceId)
            return false;
        return this.activeTraces.has(`${this.getQueueKey(directory)}::${traceId}`);
    }
    private async runExclusive<T>(directory: string, operation: () => Promise<T>): Promise<T> {
        const key = this.getQueueKey(directory);
        const previous = this.workspaceQueues.get(key) ?? Promise.resolve();
        const current = previous.then(operation, operation);
        const settled = current.then(() => undefined, () => undefined);
        this.workspaceQueues.set(key, settled);
        try { return await current;
        } finally { if (this.workspaceQueues.get(key) === settled) { this.workspaceQueues.delete(key);
            }
        }
    }
    private async listRequestFiles(directory: string): Promise<Array<{ requestIndex: number;
        filePath: string;
    }>> { let entries;
        try { entries = await fs.readdir(directory, { withFileTypes: true });
        } catch (error) { if (isNodeError(error) && error.code === "ENOENT")
                return [];
            throw error;
        }
        return entries.flatMap((entry) => { if (!entry.isFile())
                return [];
            const match = REQUEST_FILE_PATTERN.exec(entry.name);
            if (!match)
                return [];
            const requestIndex = Number(match[1]);
            if (!Number.isSafeInteger(requestIndex))
                return [];
            return [{ requestIndex, filePath: path.join(directory, entry.name) }];
        });
    }
    private async readRecordFile(filePath: string, expectedIndex: number, parsePayload = true, acceptMetadata?: (metadata: LLMRequestMetadata) => boolean): Promise<StoredLLMRequestRecord | null> {
        let handle: FileHandle | undefined;
        try {
            try { handle = await fs.open(filePath, "r");
            } catch (error) { if (isNodeError(error) && error.code === "ENOENT")
                    return null;
                throw error;
            }
            const fileSize = (await handle.stat()).size;
            const headerChunks: Buffer[] = [];
            const scratch = Buffer.allocUnsafe(METADATA_READ_CHUNK_SIZE);
            let headerBytes = 0;
            let newlineOffset = -1;
            while (headerBytes <= MAX_METADATA_BYTES && headerBytes < fileSize) {
                const toRead = Math.min(scratch.length, fileSize - headerBytes);
                const { bytesRead } = await handle.read(scratch, 0, toRead, headerBytes);
                if (bytesRead <= 0)
                    break;
                const slice = scratch.subarray(0, bytesRead);
                const newline = slice.indexOf(10);
                if (newline >= 0) { if (newline > 0) { headerChunks.push(Buffer.from(slice.subarray(0, newline)));
                        headerBytes += newline;
                    }
                    newlineOffset = headerBytes;
                    break;
                }
                headerChunks.push(Buffer.from(slice));
                headerBytes += bytesRead;
            }
            if (newlineOffset < 0) {
                console.warn(`[LLMRequestJournal] Ignoring malformed request file: ${filePath}`);
                return null;
            }
            let parsedMetadata: Partial<LLMRequestMetadata>;
            try { parsedMetadata = JSON.parse(Buffer.concat(headerChunks).toString("utf8"));
            } catch (error) {
                console.warn(`[LLMRequestJournal] Ignoring request with invalid metadata: ${filePath}`, error);
                return null;
            }
            if (parsedMetadata.requestIndex !== expectedIndex
                || typeof parsedMetadata.userId !== "string"
                || typeof parsedMetadata.modelId !== "string"
                || !VALID_STAGES.has(parsedMetadata.agentStage as AgentStage)
                || !Number.isFinite(parsedMetadata.timestamp)
                || typeof parsedMetadata.crc32 !== "string") {
                console.warn(`[LLMRequestJournal] Ignoring request with invalid metadata or CRC: ${filePath}`);
                return null;
            }
            const status = VALID_STATUSES.has(parsedMetadata.status as LLMRequestStatus)
                ? parsedMetadata.status as LLMRequestStatus
                : "pending";
            const metadata: LLMRequestMetadata = { requestIndex: expectedIndex, userId: parsedMetadata.userId,
                modelId: parsedMetadata.modelId, providerId: parsedMetadata.providerId,
                agentStage: parsedMetadata.agentStage as AgentStage, timestamp: parsedMetadata.timestamp!,
                crc32: parsedMetadata.crc32, traceId: parsedMetadata.traceId, status,
                recoveryContext: parsedMetadata.recoveryContext, };
            if (acceptMetadata && !acceptMetadata(metadata))
                return null;
            const payloadOffset = newlineOffset + 1;
            const payloadSize = Math.max(0, fileSize - payloadOffset);
            let rawPayload: Buffer;
            if (payloadSize === 0) { rawPayload = Buffer.alloc(0);
            } else { rawPayload = Buffer.allocUnsafe(payloadSize);
                let readOffset = 0;
                while (readOffset < payloadSize) {
                    const { bytesRead } = await handle.read(rawPayload, readOffset, payloadSize - readOffset, payloadOffset + readOffset);
                    if (bytesRead <= 0)
                        break;
                    readOffset += bytesRead;
                }
                if (readOffset < payloadSize)
                    rawPayload = rawPayload.subarray(0, readOffset);
            }
            if (calculateCrc32(rawPayload) !== metadata.crc32.toLowerCase()) {
                console.warn(`[LLMRequestJournal] Ignoring request with invalid metadata or CRC: ${filePath}`);
                return null;
            }
            let payload: Record<string, any> = {};
            if (parsePayload) { try { payload = JSON.parse(rawPayload.toString("utf8"));
                } catch (error) {
                    console.warn(`[LLMRequestJournal] Ignoring request with invalid JSON payload: ${filePath}`, error);
                    return null;
                }
                if (!payload
                    || typeof payload !== "object"
                    || Array.isArray(payload)
                    || !Array.isArray(payload.messages)
                    || typeof payload.model !== "string"
                    || payload.model !== parsedMetadata.modelId
                    || payload.stream !== true) {
                    console.warn(`[LLMRequestJournal] Ignoring request without a valid streamed chat payload: ${filePath}`);
                    return null;
                }
            }
            return { requestIndex: expectedIndex, metadata, payload, rawPayload };
        } finally { if (handle) { await handle.close().catch(() => undefined);
            }
        }
    }
    private async updateRequestStatuses(directory: string, matches: (record: LLMRequestRecord) => boolean, status: LLMRequestStatus): Promise<void> {
        const files = (await this.listRequestFiles(directory))
            .sort((left, right) => right.requestIndex - left.requestIndex);
        for (const file of files) { const record = await this.readRecordFile(file.filePath, file.requestIndex, false,
                (metadata) => metadata.status === "pending"
                    && matches({ requestIndex: file.requestIndex, metadata, payload: {} }));
            if (!record)
                continue;
            const metadata = { ...record.metadata, status };
            await this.writeRecordAtomically(file.filePath, metadata, record.rawPayload);
        }
        // 状态可能发生变化（例如最新一条 pending 记录已完成），下一次清理重新计算保护目标
        this.latestPendingIndices.delete(this.getQueueKey(directory));
    }
    private async pruneOldRequests(directory: string): Promise<void> {
        const files = (await this.listRequestFiles(directory))
            .sort((left, right) => left.requestIndex - right.requestIndex);
        let excess = files.length - MAX_REQUEST_FILES;
        if (excess <= 0)
            return;
        // 最新一条 pending 记录是崩溃恢复的唯一候选，绝不能因为后续请求变多而被清理掉，
        // 否则恢复弹窗会指向一个已删除的文件，表现为「请求已不存在或无法恢复」。
        const protectedIndex = await this.getLatestPendingRequestIndex(directory);
        for (const file of files) { if (excess <= 0)
                break;
            if (file.requestIndex === protectedIndex)
                continue;
            await fs.unlink(file.filePath);
            excess--;
        }
    }
    private async getLatestPendingRequestIndex(directory: string): Promise<number> {
        const key = this.getQueueKey(directory);
        const cached = this.latestPendingIndices.get(key);
        if (cached !== undefined)
            return cached;
        const files = (await this.listRequestFiles(directory))
            .sort((left, right) => right.requestIndex - left.requestIndex);
        let latestPending = -1;
        for (const file of files) { if (await this.readMetadataStatus(file.filePath) === "pending") {
                latestPending = file.requestIndex;
                break;
            }
        }
        this.latestPendingIndices.set(key, latestPending);
        return latestPending;
    }
    /**
     * 只读取文件头部（元数据行就在首行）判断状态，避免为了清理而把每个请求体（可能数百 KB）全部读入内存。
     * 读取失败或无法判定时返回 null（视为可清理的历史文件）。
     */
    private async readMetadataStatus(filePath: string): Promise<LLMRequestStatus | null> {
        let handle: FileHandle | undefined;
        try { handle = await fs.open(filePath, "r");
            const buffer = Buffer.alloc(16 * 1024);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            if (bytesRead <= 0)
                return null;
            const match = /"status"\s*:\s*"(pending|completed|discarded|cancelled)"/.exec(buffer.subarray(0, bytesRead).toString("utf8"));
            return match ? match[1] as LLMRequestStatus : null;
        } catch (error) { if (!isNodeError(error) || error.code !== "ENOENT") {
                console.warn(`[LLMRequestJournal] Failed to read request metadata: ${filePath}`, error);
            }
            return null;
        } finally { if (handle) { await handle.close().catch(() => undefined);
            }
        }
    }
    private toRequestRecord(record: StoredLLMRequestRecord, lazyPayload = false): LLMRequestRecord {
        if (!lazyPayload) { return { requestIndex: record.requestIndex, metadata: record.metadata, payload: record.payload };
        }
        // 恢复查询的大多数调用方（worker/IPC 元数据、活跃 trace 判定）只读 metadata；
        // payload 按需解析，避免为了查一条记录把数 MB 的请求体 JSON.parse 一遍。
        const rawPayload = record.rawPayload;
        let parsedPayload: Record<string, any> | undefined;
        const result: LLMRequestRecord = { requestIndex: record.requestIndex, metadata: record.metadata, payload: {} };
        Object.defineProperty(result, "payload", { enumerable: true, configurable: true,
            get: () => { if (parsedPayload === undefined) { try { parsedPayload = JSON.parse(rawPayload.toString("utf8"));
                    } catch { parsedPayload = {};
                    }
                }
                return parsedPayload;
            } });
        return result;
    }
    private async writeRecordAtomically(filePath: string, metadata: LLMRequestMetadata, rawPayload: string | Buffer): Promise<void> {
        const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
        const payloadBuffer = Buffer.isBuffer(rawPayload) ? rawPayload : Buffer.from(rawPayload, "utf8");
        const headerBuffer = Buffer.from(`${JSON.stringify(metadata)}\n`, "utf8");
        const handle = await fs.open(temporaryPath, "wx");
        let closed = false;
        try {
            await handle.writeFile(headerBuffer);
            await handle.writeFile(payloadBuffer);
            // 日志用于进程崩溃恢复，原子重命名已保证进程存活期间的可见性；
            // 每次请求都 fsync 会在机械盘/杀毒扫描环境下造成秒级停顿，拖死恢复查询与重试。
            await handle.close();
            closed = true;
            // 读查询不再和写入共用队列：Windows 上并发读句柄/杀毒扫描可能短暂占用目标文件，
            // 对 EPERM/EBUSY/EACCES 做短暂退避重试，避免状态更新偶发失败。
            for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
                try { await fs.rename(temporaryPath, filePath);
                    break;
                } catch (renameError) { if (!isNodeError(renameError)
                        || !['EPERM', 'EBUSY', 'EACCES'].includes(renameError.code || '')
                        || attempt === RENAME_RETRY_DELAYS_MS.length)
                        throw renameError;
                    await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
                }
            }
        } catch (error) { if (!closed) { try { await handle.close();
                } catch (closeError) {
                    console.error(`[LLMRequestJournal] Failed to close temporary file ${temporaryPath}:`, closeError);
                }
            }
            try { await fs.unlink(temporaryPath);
            } catch (cleanupError) { if (!isNodeError(cleanupError) || cleanupError.code !== "ENOENT") {
                    console.error(`[LLMRequestJournal] Failed to clean up temporary file ${temporaryPath}:`, cleanupError);
                }
            }
            throw error;
        }
    }
}
