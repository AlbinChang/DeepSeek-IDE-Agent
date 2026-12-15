import Dexie, { type EntityTable } from 'dexie';
import { normalizeWorkspaceKey } from '@/utils/path';
import { getBeijingDateKey } from '@/utils/beijingDate';
import type { AgentSessionInfo } from '@/services/electron-bridge';
const DB_INLINE_STRING_LIMIT = 1200;
const DB_RENDERED_TEXT_LIMIT = 200000;
const DB_MAX_ARRAY_ITEMS = 80;
const DB_MAX_OBJECT_KEYS = 80;
const hiddenTextSummary = (chars: number, reason: string) => ({ hidden: true, chars, reason,
    note: '内容已在前端隐藏，仅保留字符计数以避免页面内存溢出。', });
const capRenderedText = (value: unknown, label: string): string => { if (typeof value !== 'string')
        return '';
    if (value.length <= DB_RENDERED_TEXT_LIMIT)
        return value;
    return `${value.slice(0, DB_RENDERED_TEXT_LIMIT)}\n\n[${label} 过长，前端已截断显示；原始字符数：${value.length}]`;
};
const sanitizePersistedValue = (value: any, depth = 0): any => { if (typeof value === 'string')
        return value.length > DB_INLINE_STRING_LIMIT ? hiddenTextSummary(value.length, 'large_string') : value;
    if (value === null || value === undefined || typeof value !== 'object')
        return value;
    if (depth >= 6)
        return { hidden: true, reason: 'max_depth' };
    if (Array.isArray(value)) {
        const visible = value.slice(0, DB_MAX_ARRAY_ITEMS).map(item => sanitizePersistedValue(item, depth + 1));
        if (value.length > DB_MAX_ARRAY_ITEMS)
            visible.push({ hidden: true, omittedItems: value.length - DB_MAX_ARRAY_ITEMS, reason: 'array_too_large' });
        return visible;
    }
    const entries = Object.entries(value);
    const next: Record<string, any> = {};
    for (const [key, entryValue] of entries.slice(0, DB_MAX_OBJECT_KEYS))
        next[key] = sanitizePersistedValue(entryValue, depth + 1);
    if (entries.length > DB_MAX_OBJECT_KEYS)
        next.__omittedKeys = entries.length - DB_MAX_OBJECT_KEYS;
    return next;
};
const sanitizePersistedWriteArgs = (toolName: string, args: any) => { if (!args || typeof args !== 'object')
        return args;
    if (toolName === 'write_file' || toolName === 'file_write') {
        const contentChars = typeof args.content === 'string' ? args.content.length : Number(args.content?.chars) || 0;
        return sanitizePersistedValue({ ...args, content: hiddenTextSummary(contentChars, 'file_content') });
    }
    return sanitizePersistedValue(args);
};
const sanitizePersistedAnnotationParams = (method?: string, params?: any): any => {
    if (!params || typeof params !== 'object')
        return params;
    if (method === 'tool/call') { const toolName = String(params.toolName || '');
        return { ...params, args: sanitizePersistedWriteArgs(toolName, params.args), argsMeta: params.argsMeta || { redacted: true } };
    }
    if (method === 'tool/result')
        return { ...params, result: sanitizePersistedValue(params.result) };
    return params;
};
const sanitizePersistedChatRow = (row: any) => { row.content = capRenderedText(row.content, '消息内容');
    row.reasoning_content = undefined;
    if (Array.isArray(row.parts))
        row.parts = row.parts.map((part: any) => ({ ...part,
            content: capRenderedText(part?.content, part?.type === 'reasoning' ? '推理文本' : '消息内容'),
            params: part?.type === 'annotation' ? sanitizePersistedAnnotationParams(part.method, part.params) : part?.params,
        }));
};
export interface ChatMessage {
    id: string;
    sessionId?: string;
    workspaceRoot: string;
    workspaceKey?: string;
    role: 'user' | 'assistant' | 'system' | 'data';
    content: string;
    reasoning_content?: string;
    parts: any[];
    timestamp: number;
    traceId?: string;
    streamId?: string;
    lastEventSeq?: number;
    isFinal?: boolean;
}
export interface ChatUiState {
    sessionId?: string;
    workspaceKey: string;
    workspaceRoot: string;
    todos: any[];
    stages: any[];
    input: string;
    updatedAt: number;
}
export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
}
export interface TokenUsageRecord extends TokenUsage {
    id: string;
    sessionId?: string;
    workspaceRoot: string;
    date: string;
    timestamp: number;
}
export interface WorkspaceTokenUsageSummary {
    daily: Array<{ date: string;
        totalTokens: number;
    }>;
    todayTokens: number;
    totalTokens: number;
}
export const TOKEN_USAGE_UPDATED_EVENT = 'ui:token-usage:updated';
export { getBeijingDateKey };
export const db = new Dexie('DeepSeekIDEAgentDB') as Dexie & { chatHistory: EntityTable<ChatMessage, 'id'>;
    tokenUsage: EntityTable<TokenUsageRecord, 'id'>;
    chatUiState: EntityTable<ChatUiState, 'sessionId'>;
    sessions: EntityTable<AgentSessionInfo, 'sessionId'>;
};
db.version(4).stores({ chatHistory: 'id, workspaceRoot, timestamp' });
db.version(5).stores({ chatHistory: 'id, workspaceRoot, timestamp, [workspaceRoot+timestamp]' }).upgrade(tx => tx.table('chatHistory').toCollection().modify(sanitizePersistedChatRow));
db.version(6).stores({ chatHistory: 'id, workspaceRoot, timestamp, [workspaceRoot+timestamp]',
    tokenUsage: 'id, workspaceRoot, date, [workspaceRoot+date]', });
db.version(7).stores({
    chatHistory: 'id, workspaceRoot, workspaceKey, timestamp, [workspaceRoot+timestamp], [workspaceKey+timestamp]',
    tokenUsage: 'id, workspaceRoot, date, [workspaceRoot+date]', chatUiState: 'workspaceKey',
}).upgrade(tx => tx.table('chatHistory').toCollection().modify((row: any) => {
    row.workspaceKey = normalizeWorkspaceKey(row.workspaceRoot);
}));
// v8 只增加会话索引；旧行由首个会话创建后调用 migrateWorkspaceLegacyData 认领。
db.version(8).stores({
    sessions: 'sessionId, userId, workspaceKey, createdAt, updatedAt, [userId+createdAt], [workspaceKey+createdAt]',
    chatHistory: 'id, sessionId, workspaceRoot, workspaceKey, timestamp, [sessionId+timestamp], [workspaceRoot+timestamp], [workspaceKey+timestamp]',
    tokenUsage: 'id, sessionId, workspaceRoot, date, [sessionId+date], [workspaceRoot+date]',
    sessionUiState: 'sessionId, workspaceKey, updatedAt', });
const toTokenCount = (value: number): number => Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
export const recordTokenUsage = async (record: Omit<TokenUsageRecord, 'date'>): Promise<void> => {
    if (!record.id || !record.workspaceRoot)
        return;
    const timestamp = Number.isFinite(record.timestamp) ? record.timestamp : Date.now();
    const normalized = { ...record, timestamp, date: getBeijingDateKey(timestamp), inputTokens: toTokenCount(record.inputTokens), outputTokens: toTokenCount(record.outputTokens), totalTokens: toTokenCount(record.totalTokens) };
    if (normalized.totalTokens === 0)
        return;
    await db.tokenUsage.put(normalized);
    if (typeof window !== 'undefined')
        window.dispatchEvent(new CustomEvent(TOKEN_USAGE_UPDATED_EVENT, { detail: { workspaceRoot: record.workspaceRoot, sessionId: record.sessionId } }));
};
export const getWorkspaceTokenUsageSummary = async (workspaceRoot: string): Promise<WorkspaceTokenUsageSummary> => {
    const dailyTotals = new Map<string, number>();
    let totalTokens = 0;
    // 逐行流式聚合（不把整张表实例化成数组）：用量行会随会话数长期增长，
    // 旧实现 toArray() 每次都把全部记录读进内存，长任务期间每秒刷新一次会明显卡顿。
    await db.tokenUsage.where('workspaceRoot').equals(workspaceRoot).each((record) => {
        const tokens = toTokenCount(record.totalTokens);
        const date = record.date || getBeijingDateKey(record.timestamp);
        dailyTotals.set(date, (dailyTotals.get(date) || 0) + tokens);
        totalTokens += tokens;
    });
    const today = getBeijingDateKey(Date.now());
    return {
        daily: Array.from(dailyTotals, ([date, tokens]) => ({ date, totalTokens: tokens })).sort((a, b) => a.date.localeCompare(b.date)),
        todayTokens: dailyTotals.get(today) || 0, totalTokens, };
};
const toPersistedChatRow = (message: ChatMessage): ChatMessage => {
    const row = { ...message, workspaceKey: message.workspaceKey || normalizeWorkspaceKey(message.workspaceRoot) };
    sanitizePersistedChatRow(row);
    return row;
};
export const putChatMessages = async (messages: ChatMessage[]): Promise<void> => {
    if (Array.isArray(messages) && messages.length)
        await db.chatHistory.bulkPut(messages.map(toPersistedChatRow));
};
export const loadSessionChatHistory = async (sessionId: string, limit = 80): Promise<ChatMessage[]> => { if (!sessionId)
        return [];
    const rows = await db.chatHistory.where('[sessionId+timestamp]').between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey]).reverse().limit(Math.max(1, Math.floor(limit))).toArray();
    return rows.sort((a, b) => a.timestamp - b.timestamp);
};
export const loadSessionChatHistoryPage = async (sessionId: string, limit = 200, offset = 0): Promise<ChatMessage[]> => {
    if (!sessionId)
        return [];
    return db.chatHistory.where('[sessionId+timestamp]').between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey])
        .offset(Math.max(0, offset)).limit(Math.max(1, Math.floor(limit))).toArray();
};
export const loadAllSessionChatHistory = async (sessionId: string, pageSize = 200): Promise<ChatMessage[]> => {
    const rows: ChatMessage[] = [];
    for (let offset = 0;; offset += pageSize) {
        const page = await loadSessionChatHistoryPage(sessionId, pageSize, offset);
        rows.push(...page);
        if (page.length < pageSize)
            break;
    }
    return rows.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
};
export const loadWorkspaceChatHistory = async (workspaceRoot: string, limit: number): Promise<ChatMessage[]> => {
    const workspaceKey = normalizeWorkspaceKey(workspaceRoot);
    if (!workspaceKey)
        return [];
    const rows = await db.chatHistory.where('[workspaceKey+timestamp]').between([workspaceKey, Dexie.minKey], [workspaceKey, Dexie.maxKey]).reverse().limit(limit).toArray();
    return rows.sort((a, b) => a.timestamp - b.timestamp);
};
export const saveSessionUiState = async (state: ChatUiState & { sessionId: string;
}): Promise<void> => { if (!state.sessionId)
        return;
    await db.table('sessionUiState').put({ ...state,
        workspaceKey: state.workspaceKey || normalizeWorkspaceKey(state.workspaceRoot),
        todos: Array.isArray(state.todos) ? state.todos.slice(0, 100) : [],
        stages: Array.isArray(state.stages) ? state.stages.slice(-120) : [],
        input: typeof state.input === 'string' ? state.input.slice(0, 100000) : '',
        updatedAt: Number.isFinite(state.updatedAt) ? state.updatedAt : Date.now(), });
};
export const loadSessionUiState = async (sessionId: string): Promise<ChatUiState | undefined> => sessionId ? db.table('sessionUiState').get(sessionId) : undefined;
export const saveChatUiState = async (state: ChatUiState): Promise<void> => { if (state.sessionId)
        return saveSessionUiState(state as ChatUiState & { sessionId: string;
        });
    const workspaceKey = state.workspaceKey || normalizeWorkspaceKey(state.workspaceRoot);
    if (workspaceKey)
        await db.chatUiState.put({ ...state, workspaceKey });
};
export const loadChatUiState = async (workspaceRoot: string): Promise<ChatUiState | undefined> => db.chatUiState.get(normalizeWorkspaceKey(workspaceRoot));
export const putSession = async (session: AgentSessionInfo): Promise<void> => { if (!session?.sessionId)
        return;
    await db.sessions.put({ ...session, workspaceKey: normalizeWorkspaceKey(session.workspaceRoot) } as AgentSessionInfo);
};
export const putSessions = async (sessions: AgentSessionInfo[]): Promise<void> => { if (sessions.length)
        await db.sessions.bulkPut(sessions.map(session => ({ ...session, workspaceKey: normalizeWorkspaceKey(session.workspaceRoot) } as AgentSessionInfo)));
};
export const listLocalSessions = async (userId?: string): Promise<AgentSessionInfo[]> => {
    const rows = userId ? await db.sessions.where('userId').equals(userId).toArray() : await db.sessions.toArray();
    return rows.sort((a, b) => a.createdAt - b.createdAt);
};
export const getLocalSession = async (sessionId: string): Promise<AgentSessionInfo | undefined> => db.sessions.get(sessionId);
export const removeLocalSession = async (sessionId: string): Promise<void> => { await db.sessions.delete(sessionId); };
/** 将旧工作区分区原子认领给首个会话，不覆盖已有会话数据。 */
export const migrateWorkspaceLegacyData = async (sessionId: string, workspaceRoot: string): Promise<void> => {
    const workspaceKey = normalizeWorkspaceKey(workspaceRoot);
    if (!sessionId || !workspaceKey)
        return;
    await db.transaction('rw', db.chatHistory, db.chatUiState, db.tokenUsage, db.table('sessionUiState'), async () => {
        await db.chatHistory.where('workspaceKey').equals(workspaceKey).modify((row: ChatMessage) => {
            if (!row.sessionId)
                row.sessionId = sessionId;
        });
        const legacyUi = await db.chatUiState.get(workspaceKey);
        if (legacyUi && !await db.table('sessionUiState').get(sessionId))
            await db.table('sessionUiState').put({ ...legacyUi, sessionId });
        await db.chatUiState.delete(workspaceKey);
        await db.tokenUsage.toCollection().modify((row: TokenUsageRecord) => {
            if (!row.sessionId && normalizeWorkspaceKey(row.workspaceRoot) === workspaceKey)
                row.sessionId = sessionId;
        });
    });
};
export const clearSessionChatHistory = async (sessionId: string): Promise<void> => { if (!sessionId)
        return;
    await db.transaction('rw', db.chatHistory, db.table('sessionUiState'), async () => {
        await db.chatHistory.where('sessionId').equals(sessionId).delete();
        await db.table('sessionUiState').delete(sessionId);
    });
};
/** 仅删除目标会话拥有的数据；绝不按 workspaceRoot 清理共享内容。 */
export const deleteSessionData = async (sessionId: string): Promise<void> => { if (!sessionId)
        return;
    await db.transaction('rw', db.sessions, db.chatHistory, db.tokenUsage, db.table('sessionUiState'), async () => {
        await db.chatHistory.where('sessionId').equals(sessionId).delete();
        await db.tokenUsage.where('sessionId').equals(sessionId).delete();
        await db.table('sessionUiState').delete(sessionId);
        await db.sessions.delete(sessionId);
    });
};
