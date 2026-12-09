/**
 * 聊天消息落库决策（纯函数，无 React / IndexedDB 依赖）。
 *
 * 抽出来的原因：这里是「重启后内容能不能恢复」的唯一决策点，历史上很容易写错——
 * 曾经只落库「最后一条 assistant 消息」，一旦末尾追加了提示/错误气泡，
 * 正在产出的回复就再也写不进 IndexedDB。
 */

export interface PersistableChatMessage {
    id: string;
    role: string;
    content?: string;
    reasoning_content?: string;
    parts?: any[];
    timestamp: number;
    traceId?: string;
    streamId?: string;
    lastEventSeq?: number;
    isFinal?: boolean;
}

export interface PersistableChatRow {
    id: string;
    sessionId?: string;
    workspaceRoot: string;
    workspaceKey: string;
    role: 'assistant';
    content: string;
    reasoning_content?: string;
    parts: any[];
    timestamp: number;
    traceId?: string;
    streamId?: string;
    lastEventSeq?: number;
    isFinal?: boolean;
}

const stableSerialize = (value: unknown, seen = new WeakSet<object>()): string => {
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    if (Array.isArray(value)) return `[${value.map(item => stableSerialize(item, seen)).join(',')}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableSerialize((value as Record<string, unknown>)[key], seen)}`).join(',')}}`;
};

/** 64-bit FNV-1a over every persisted field, including early parts and metadata. */
export const messagePersistSignature = (message: PersistableChatMessage): string => {
    const input = stableSerialize(message);
    let high = 0x811c9dc5;
    let low = 0x9dc5811c;
    for (let index = 0; index < input.length; index++) {
        const code = input.charCodeAt(index);
        high = Math.imul(high ^ code, 0x01000193) >>> 0;
        low = Math.imul(low ^ code, 0x01000193) >>> 0;
    }
    return `${high.toString(16).padStart(8, '0')}${low.toString(16).padStart(8, '0')}`;
};

export interface SelectMessagesToPersistOptions {
    workspaceRoot: string;
    workspaceKey: string;
    sessionId?: string;
    /** 已提交指纹；本函数只比较，提交成功后才由 ChatPersistence 推进。 */
    signatures: Map<string, string>;
    /** 从 IndexedDB 恢复出来的消息，禁止回写（否则每次重启都会被二次清洗，内容逐次退化） */
    skipIds?: ReadonlySet<string>;
}

export interface SelectMessagesToPersistResult {
    rows: PersistableChatRow[];
    /** 本次是否有终态消息需要立即 flush */
    finalized: boolean;
    /** 每行对应的待提交指纹 */
    rowSignatures: Map<string, string>;
}

// React 流式更新按不可变对象替换消息；未变化的历史消息可复用签名，避免每 50ms
// 对所有已完成消息重复稳定序列化和 FNV 遍历。
const messageSignatureCache = new WeakMap<PersistableChatMessage, string>();

/**
 * 选出本次需要落库的消息：所有「内容发生变化」的 assistant 消息（不限于最后一条）。
 * 用户消息由 append 的即时写入负责，这里跳过以免重复写。
 */
export const selectMessagesToPersist = (
    messages: readonly PersistableChatMessage[],
    options: SelectMessagesToPersistOptions,
): SelectMessagesToPersistResult => {
    const { workspaceRoot, workspaceKey, signatures, skipIds } = options;
    const rows: PersistableChatRow[] = [];
    const rowSignatures = new Map<string, string>();
    let finalized = false;

    for (const message of messages) {
        if (!message || message.role !== 'assistant') continue;
        if (skipIds?.has(message.id)) continue;

        let signature = messageSignatureCache.get(message);
        if (signature === undefined) {
            signature = messagePersistSignature(message);
            messageSignatureCache.set(message, signature);
        }
        if (signatures.get(message.id) === signature) continue;
        rowSignatures.set(message.id, signature);
        if (message.isFinal) finalized = true;

        rows.push({
            id: message.id,
            sessionId: options.sessionId,
            workspaceRoot,
            workspaceKey,
            role: 'assistant',
            content: typeof message.content === 'string' ? message.content : '',
            reasoning_content: message.reasoning_content,
            parts: Array.isArray(message.parts) ? message.parts : [],
            timestamp: message.timestamp,
            traceId: message.traceId,
            streamId: message.streamId,
            lastEventSeq: message.lastEventSeq,
            isFinal: message.isFinal,
        });
    }

    // 已从界面移除的消息不再保留指纹，避免 Map 无界增长
    if (signatures.size > messages.length) {
        const liveIds = new Set(messages.map((message) => message?.id));
        for (const id of Array.from(signatures.keys())) {
            if (!liveIds.has(id)) signatures.delete(id);
        }
    }

    return { rows, finalized, rowSignatures };
};

/**
 * 流结束时的终态快照：无论 SSE 正常结束、报错还是被中止，
 * 本轮 assistant 消息都要以 isFinal 立即落库，避免重启后本轮内容缺失。
 */
export const buildFinalizedRow = (
    message: PersistableChatMessage,
    workspaceRoot: string,
    workspaceKey: string,
): PersistableChatRow => ({
    id: message.id,
    workspaceRoot,
    workspaceKey,
    role: 'assistant',
    content: typeof message.content === 'string' ? message.content : '',
    reasoning_content: message.reasoning_content,
    parts: Array.isArray(message.parts) ? message.parts : [],
    timestamp: message.timestamp,
    traceId: message.traceId,
    streamId: message.streamId,
    lastEventSeq: message.lastEventSeq,
    isFinal: true,
});
