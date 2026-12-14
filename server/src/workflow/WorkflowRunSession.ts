import { sanitizeForStore, WorkflowRunStore } from '@/workflow/WorkflowRunStore.js';
import { WorkflowPersistenceError } from '@/workflow/errors.js';
import type {
    WorkflowEvent,
    WorkflowRunInfo,
    WorkflowStepInfo,
    WorkflowUsage,
} from '@/workflow/types.js';

const EVENT_STRING_LIMIT = 2000;

export interface WorkflowRunCommit {
    patch?: Partial<WorkflowRunInfo>;
    steps?: WorkflowStepInfo[];
    events?: Array<{ type: string; data?: Record<string, unknown> }>;
}

export interface WorkflowRunChannel {
    readonly snapshot: WorkflowRunInfo;
    readonly runId: string;
    patch(patch: Partial<WorkflowRunInfo>): Promise<void>;
    upsertStep(step: WorkflowStepInfo): Promise<void>;
    addUsage(usage: WorkflowUsage): Promise<void>;
    emit(type: string, data?: Record<string, unknown>): Promise<void>;
    sanitizeOutput(value: unknown): unknown;
    previewOutput(value: unknown): string;
    /** 把同一阶段的 patch/step/event 合并成一次快照落盘（可选；缺失时逐个调用）。 */
    commit?(update: WorkflowRunCommit): Promise<void>;
}

export function sanitizeOutputValue(value: unknown, maxOutputChars: number): unknown {
    const sanitized = sanitizeForStore(value, maxOutputChars);
    try {
        const serialized = JSON.stringify(sanitized);
        if (typeof serialized === 'string' && serialized.length > maxOutputChars) {
            return `${serialized.slice(0, maxOutputChars)}…[truncated ${serialized.length - maxOutputChars} chars]`;
        }
    } catch {
        return String(sanitized);
    }
    return sanitized;
}

export function previewOutputValue(value: unknown, maxOutputChars: number): string {
    const sanitized = sanitizeForStore(value, maxOutputChars);
    let preview: string;
    if (typeof sanitized === 'string') {
        preview = sanitized;
    } else {
        try {
            preview = JSON.stringify(sanitized);
        } catch {
            preview = String(sanitized);
        }
    }
    const limit = Math.max(0, maxOutputChars);
    if (preview.length <= limit) return preview;
    return limit > 0 ? `${preview.slice(0, limit - 1)}…` : '';
}

interface PendingSnapshot {
    snapshot: WorkflowRunInfo;
    waiters: Array<{
        resolve: () => void;
        reject: (error: WorkflowPersistenceError) => void;
    }>;
}

function cloneSnapshotForPersistence(snapshot: WorkflowRunInfo): WorkflowRunInfo {
    const clone: WorkflowRunInfo = {
        ...snapshot,
        workflow: { ...snapshot.workflow },
        inputs: { ...snapshot.inputs },
        steps: snapshot.steps.map((step) => ({
            ...step,
            ...(step.usage ? { usage: { ...step.usage } } : {}),
        })),
    };
    if (snapshot.trigger) clone.trigger = { ...snapshot.trigger };
    if (snapshot.execution) clone.execution = { ...snapshot.execution };
    if (snapshot.usage) clone.usage = { ...snapshot.usage };
    if (snapshot.approval) clone.approval = { ...snapshot.approval };
    if (snapshot.worker) clone.worker = { ...snapshot.worker };
    if (snapshot.events) clone.events = snapshot.events.slice();
    if (snapshot.checkpoint) {
        clone.checkpoint = {
            ...snapshot.checkpoint,
            ...(snapshot.checkpoint.context && typeof snapshot.checkpoint.context === 'object'
                ? { context: { ...snapshot.checkpoint.context } }
                : {}),
            ...(Array.isArray(snapshot.checkpoint.completedPaths)
                ? { completedPaths: snapshot.checkpoint.completedPaths.slice() }
                : {}),
            ...(snapshot.checkpoint.definitionHashes
                ? { definitionHashes: { ...snapshot.checkpoint.definitionHashes } }
                : {}),
        };
    }
    return clone;
}


/**
 * 单次 run 的内存快照 + 持久化会话。
 * 所有写入串行化，避免 run.json 并发覆盖。
 */
export class WorkflowRunSession implements WorkflowRunChannel {
    private pendingSnapshot?: PendingSnapshot;
    private snapshotWriter?: Promise<void>;
    private persistScheduled = false;
    private eventChain: Promise<void> = Promise.resolve();
    private closed = false;
    private readonly stepIndexByPath = new Map<string, number>();
    private indexedSteps: WorkflowStepInfo[];
    private indexedStepCount: number;

    constructor(
        private readonly store: WorkflowRunStore,
        public readonly snapshot: WorkflowRunInfo,
        private readonly publish: (event: WorkflowEvent) => void,
        private readonly maxOutputChars: number,
    ) {
        this.indexedSteps = snapshot.steps;
        this.indexedStepCount = snapshot.steps.length;
        this.rebuildStepIndex();
    }

    public get runId(): string {
        return this.snapshot.runId;
    }

    public async patch(patch: Partial<WorkflowRunInfo>): Promise<void> {
        Object.assign(this.snapshot, patch);
        if (patch.steps) this.rebuildStepIndex();
        await this.persist();
    }

    public async upsertStep(step: WorkflowStepInfo): Promise<void> {
        this.upsertStepMemory(step);
        await this.persist();
    }

    private upsertStepMemory(step: WorkflowStepInfo): void {
        if (this.indexedSteps !== this.snapshot.steps
            || this.indexedStepCount !== this.snapshot.steps.length) {
            this.rebuildStepIndex();
        }
        let index = this.stepIndexByPath.get(step.path);
        if (index !== undefined && this.snapshot.steps[index]?.path !== step.path) {
            this.rebuildStepIndex();
            index = this.stepIndexByPath.get(step.path);
        }
        if (index !== undefined) {
            this.snapshot.steps[index] = step;
        } else {
            this.stepIndexByPath.set(step.path, this.snapshot.steps.length);
            this.snapshot.steps.push(step);
            this.indexedStepCount = this.snapshot.steps.length;
        }
    }

    public async commit(update: WorkflowRunCommit): Promise<void> {
        if (update.patch) {
            Object.assign(this.snapshot, update.patch);
            if (update.patch.steps) this.rebuildStepIndex();
        }
        if (update.steps) {
            for (const step of update.steps) this.upsertStepMemory(step);
        }
        if (this.closed) return;
        if (!update.events || update.events.length === 0) {
            await this.persist();
            return;
        }
        const operation = this.eventChain.then(async () => {
            for (const spec of update.events!) {
                const seq = (this.snapshot.lastSeq || 0) + 1;
                this.snapshot.lastSeq = seq;
                const sanitizedData = sanitizeForStore(spec.data || {}, EVENT_STRING_LIMIT) as Record<string, unknown>;
                const event: WorkflowEvent = {
                    ...sanitizedData,
                    runId: this.snapshot.runId,
                    seq,
                    type: spec.type,
                    timestamp: Date.now(),
                };
                try {
                    await this.store.appendEvent(this.snapshot.runId, event);
                } catch (error) {
                    this.snapshot.lastSeq = seq - 1;
                    throw error;
                }
                try {
                    this.publish(event);
                } catch (error) {
                    console.warn(`[WorkflowRun] Event bus publish failed for ${this.snapshot.runId}:`, error);
                }
            }
            await this.persist();
        });
        this.eventChain = operation.catch((error) => {
            console.warn(`[WorkflowRun] Failed to record event for ${this.snapshot.runId}:`, error);
        });
        try {
            await operation;
        } catch (error) {
            if (error instanceof WorkflowPersistenceError) throw error;
            throw new WorkflowPersistenceError(
                `Failed to record workflow event: ${error instanceof Error ? error.message : String(error)}`,
                error,
            );
        }
    }

    private rebuildStepIndex(): void {
        this.stepIndexByPath.clear();
        this.indexedSteps = this.snapshot.steps;
        this.indexedStepCount = this.snapshot.steps.length;
        for (let index = 0; index < this.snapshot.steps.length; index++) {
            this.stepIndexByPath.set(this.snapshot.steps[index].path, index);
        }
    }

    public async addUsage(usage: WorkflowUsage): Promise<void> {
        const current = this.snapshot.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        this.snapshot.usage = {
            inputTokens: current.inputTokens + (usage.inputTokens || 0),
            outputTokens: current.outputTokens + (usage.outputTokens || 0),
            totalTokens: current.totalTokens + (usage.totalTokens || 0),
        };
        await this.persist();
    }

    public async emit(type: string, data: Record<string, unknown> = {}): Promise<void> {
        if (this.closed) return;
        const operation = this.eventChain.then(async () => {
            const seq = (this.snapshot.lastSeq || 0) + 1;
            this.snapshot.lastSeq = seq;
            const sanitizedData = sanitizeForStore(data, EVENT_STRING_LIMIT) as Record<string, unknown>;
            const event: WorkflowEvent = {
                ...sanitizedData,
                runId: this.snapshot.runId,
                seq,
                type,
                timestamp: Date.now(),
            };
            try {
                await this.store.appendEvent(this.snapshot.runId, event);
            } catch (error) {
                this.snapshot.lastSeq = seq - 1;
                throw error;
            }
            try {
                this.publish(event);
            } catch (error) {
                console.warn(`[WorkflowRun] Event bus publish failed for ${this.snapshot.runId}:`, error);
            }
            await this.persist();
        });
        this.eventChain = operation.catch((error) => {
            console.warn(`[WorkflowRun] Failed to record event ${type} for ${this.snapshot.runId}:`, error);
        });
        try {
            await operation;
        } catch (error) {
            if (error instanceof WorkflowPersistenceError) throw error;
            throw new WorkflowPersistenceError(
                `Failed to record workflow event: ${error instanceof Error ? error.message : String(error)}`,
                error,
            );
        }
    }

    public sanitizeOutput(value: unknown): unknown {
        return sanitizeOutputValue(value, this.maxOutputChars);
    }

    public previewOutput(value: unknown): string {
        return previewOutputValue(value, this.maxOutputChars);
    }

    public async persist(): Promise<void> {
        if (this.closed) return;
        const snapshot = cloneSnapshotForPersistence(this.snapshot);
        return new Promise<void>((resolve, reject) => {
            const waiter = { resolve, reject };
            if (this.pendingSnapshot) {
                // 后到的完整快照包含先前调用者的状态，合并为同一个待写代际。
                this.pendingSnapshot.snapshot = snapshot;
                this.pendingSnapshot.waiters.push(waiter);
            } else {
                this.pendingSnapshot = { snapshot, waiters: [waiter] };
            }
            if (!this.snapshotWriter && !this.persistScheduled) {
                // 同一轮事件循环内的连续状态更新合并成一次落盘。
                this.persistScheduled = true;
                queueMicrotask(() => {
                    this.persistScheduled = false;
                    if (!this.snapshotWriter && this.pendingSnapshot) {
                        this.snapshotWriter = this.writePendingSnapshots();
                    }
                });
            }
        });
    }

    private async writePendingSnapshots(): Promise<void> {
        try {
            while (this.pendingSnapshot) {
                const generation = this.pendingSnapshot;
                this.pendingSnapshot = undefined;
                try {
                    await this.store.save(generation.snapshot);
                    for (const waiter of generation.waiters) waiter.resolve();
                } catch (error) {
                    console.warn(`[WorkflowRun] Failed to persist run ${this.snapshot.runId}:`, error);
                    const persistenceError = new WorkflowPersistenceError(
                        `Failed to save workflow run: ${error instanceof Error ? error.message : String(error)}`,
                        error,
                    );
                    // 只拒绝本次实际保存的代际；等待中的新代际继续写入。
                    for (const waiter of generation.waiters) waiter.reject(persistenceError);
                }
            }
        } finally {
            this.snapshotWriter = undefined;
        }
    }


    public async close(): Promise<void> {
        await this.eventChain;
        await this.persist();
        this.closed = true;
    }
}
