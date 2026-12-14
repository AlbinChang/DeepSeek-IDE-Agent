import { useState, useCallback, useEffect, useRef } from "react";
import { USER_ID } from "@/config";
import { useAgentContext, useProblemContext } from "@/providers/AgentContext";
import {
    clearSessionChatHistory,
    loadSessionChatHistory,
    loadSessionUiState,
    recordTokenUsage,
    type ChatMessage,
    type TokenUsage,
} from "@/services/db";
import { ChatPersistence } from "@/services/ChatPersistence";
import { recordTokenDelta } from "@/services/tokenRate";
import { createUsageRecorder } from "@/services/tokenUsageAccounting";
import {
    buildFinalizedRow,
    messagePersistSignature,
    selectMessagesToPersist,
} from "@/services/chatHistorySnapshot";
import { createClientId } from "@/utils/id";
import { normalizeWorkspaceKey } from "@/utils/path";
import { electronBridge, type AgentRecoveryInfo } from "@/services/electron-bridge";
import { rollbackCommittedAttempt, rollbackPendingAttempt } from "@/hooks/agentAttemptRollback";
import { StreamFlushScheduler } from "@/hooks/streamFlushScheduler";
import { buildAttachmentPlaceholder } from "@/services/visionAttachments";
import { ensureSessionPreferences, readSessionPreferences } from "@/services/sessionPreferences";

export interface MessagePart {
    id: string;
    type: 'reasoning' | 'text' | 'stage' | 'annotation' | 'error' | 'notice' | 'meta';
    content: string;
    method?: string;
    params?: any;
    timestamp: number;
}

export interface Message {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    reasoning_content?: string; 
    parts: MessagePart[];
    timestamp: number;
    traceId?: string;
    streamId?: string;
    lastEventSeq?: number;
    isFinal?: boolean;
}

export interface StreamProgress {
    receivedChars: number;
    contentChars: number;
    reasoningChars: number;
    toolArgumentChars: number;
    deltaChars: number;
    channel?: 'content' | 'reasoning' | 'tool_arguments' | 'complete';
    toolName?: string;
    turn?: number;
    updatedAt: number;
}

const MAX_HISTORY_MESSAGES = 80;
const MAX_STAGE_ITEMS = 120;
/**
 * 交互会话中两次流式提交的最小间隔（≈60fps）。
 *
 * 历史：早期每次 rAF 都提交，超长任务下整条消息协调成本高 → 改成 50ms 定时器节流（20fps）。
 * 但「50ms 定时器 + rAF」是两级等待：一个增量最坏要等 50ms 再等一帧才上屏（≈66ms，约 15fps），
 * 打字观感明显落后于按帧提交的其它 Agent。现在改为单跳帧调度（见 StreamFlushScheduler）：
 * 可见会话按帧提交，后台会话仍按 250ms 降频；同时把「落库扫描」从提交路径里移出去
 * （见 PERSIST_SCAN_INTERVAL_MS），所以无需再用低帧率换取主线程余量。
 */
const STREAM_FLUSH_INTERVAL_MS = 16;
const BACKGROUND_STREAM_FLUSH_INTERVAL_MS = 250;
/**
 * 落库扫描的最小间隔。
 *
 * 旧实现每次 messages 变化（即每次流式提交）都会对整条消息做持久化指纹
 * （stableSerialize + FNV 遍历全文，O(内容长度)）。渲染提到 ~60fps 后，这一步会成为
 * 主线程瓶颈并产生大量临时字符串。落库本身由 ChatPersistence 以 800ms 合并写入，
 * 因此把「指纹扫描」节流到 400ms 不改变恢复能力（终态消息仍立即落库）。
 */
const PERSIST_SCAN_INTERVAL_MS = 400;
const INLINE_STRING_LIMIT = 1200;
const RENDERED_TEXT_LIMIT = 200_000;
const LIVE_TEXT_PART_LIMIT = 120_000;
const LIVE_REASONING_PART_LIMIT = 60_000;
const MAX_ARRAY_ITEMS = 80;
const MAX_OBJECT_KEYS = 80;

/** Opt-in renderer timings used by the real Electron replay acceptance test. */
const measureAgentStage = (name: string, startedAt: number) => {
    if (typeof window === 'undefined' || (window as any).__AGENT_REPLAY_DIAGNOSTICS__ !== true) return;
    performance.measure(name, { start: startedAt, end: performance.now() });
};

type RedactionMeta = {
    redacted: boolean;
    redactedStringChars: number;
    truncatedItems: number;
    truncatedKeys: number;
    totalContentChars?: number;
    fileCount?: number;
};

type LiveTextMeta = {
    totalChars: number;
    visibleChars: number;
    truncated: boolean;
    limit: number;
    label: string;
};

const createRedactionMeta = (): RedactionMeta => ({
    redacted: false,
    redactedStringChars: 0,
    truncatedItems: 0,
    truncatedKeys: 0,
});

const hiddenTextSummary = (chars: number, reason: string) => ({
    hidden: true,
    chars,
    reason,
    note: '内容已在前端隐藏，仅保留字符计数以避免页面内存溢出。',
});

const trimMessagesForMemory = (items: Message[]): Message[] => {
    if (items.length <= MAX_HISTORY_MESSAGES) return items;
    return items.slice(-MAX_HISTORY_MESSAGES);
};

const liveTruncationNotice = (label: string, chars: number) =>
    `\n\n[${label}过长，前端已停止追加显示；已接收 ${chars.toLocaleString('zh-CN')} 字符，后续仅保留实时计数以避免页面内存溢出。]`;

const isSameLiveTextMeta = (
    a?: Partial<LiveTextMeta>,
    b?: Partial<LiveTextMeta>
): boolean => {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.totalChars === b.totalChars
        && a.visibleChars === b.visibleChars
        && !!a.truncated === !!b.truncated
        && a.limit === b.limit
        && a.label === b.label;
};

const appendLimitedLiveText = (
    currentContent: string,
    incoming: string,
    label: string,
    limit: number,
    previousMeta?: Partial<LiveTextMeta>
): { content: string; meta: LiveTextMeta } => {
    const delta = incoming || '';
    const previousTotal = Number(previousMeta?.totalChars);
    const totalChars = (Number.isFinite(previousTotal) && previousTotal > 0 ? previousTotal : currentContent.length) + delta.length;
    const previousVisible = Number(previousMeta?.visibleChars);
    const visibleChars = Number.isFinite(previousVisible) && previousVisible > 0
        ? previousVisible
        : Math.min(currentContent.length, limit);

    if (!delta) {
        return {
            content: currentContent,
            meta: {
                totalChars,
                visibleChars,
                truncated: !!previousMeta?.truncated,
                limit,
                label,
            },
        };
    }

    if (previousMeta?.truncated) {
        return {
            content: currentContent,
            meta: {
                totalChars,
                visibleChars,
                truncated: true,
                limit,
                label,
            },
        };
    }

    const remaining = Math.max(0, limit - currentContent.length);
    if (delta.length <= remaining) {
        const content = currentContent + delta;
        return {
            content,
            meta: {
                totalChars,
                visibleChars: Math.min(content.length, limit),
                truncated: false,
                limit,
                label,
            },
        };
    }

    const visibleDelta = remaining > 0 ? delta.slice(0, remaining) : '';
    return {
        content: currentContent + visibleDelta + liveTruncationNotice(label, totalChars),
        meta: {
            totalChars,
            visibleChars: Math.min(limit, currentContent.length + visibleDelta.length),
            truncated: true,
            limit,
            label,
        },
    };
};

const sanitizeValueForClient = (value: any, meta: RedactionMeta, depth = 0): any => {
    if (typeof value === 'string') {
        if (value.length > INLINE_STRING_LIMIT) {
            meta.redacted = true;
            meta.redactedStringChars += value.length;
            return hiddenTextSummary(value.length, 'large_string');
        }
        return value;
    }

    if (value === null || value === undefined || typeof value !== 'object') return value;

    if (depth >= 6) {
        meta.redacted = true;
        return { hidden: true, reason: 'max_depth' };
    }

    if (Array.isArray(value)) {
        const visible = value.slice(0, MAX_ARRAY_ITEMS).map(item => sanitizeValueForClient(item, meta, depth + 1));
        if (value.length > MAX_ARRAY_ITEMS) {
            meta.redacted = true;
            meta.truncatedItems += value.length - MAX_ARRAY_ITEMS;
            visible.push({ hidden: true, omittedItems: value.length - MAX_ARRAY_ITEMS, reason: 'array_too_large' });
        }
        return visible;
    }

    const entries = Object.entries(value);
    const next: Record<string, any> = {};
    for (const [key, entryValue] of entries.slice(0, MAX_OBJECT_KEYS)) {
        next[key] = sanitizeValueForClient(entryValue, meta, depth + 1);
    }
    if (entries.length > MAX_OBJECT_KEYS) {
        meta.redacted = true;
        meta.truncatedKeys += entries.length - MAX_OBJECT_KEYS;
        next.__omittedKeys = entries.length - MAX_OBJECT_KEYS;
    }
    return next;
};

const sanitizeWriteToolArgs = (toolName: string, args: any, meta: RedactionMeta): any | null => {
    if (!args || typeof args !== 'object') return null;

    // 兼容历史（宾+动）命名 file_write
    if (toolName === 'write_file' || toolName === 'file_write') {
        const contentChars = typeof args.content === 'string' ? args.content.length : Number(args.content?.chars) || 0;
        meta.redacted = true;
        meta.redactedStringChars += contentChars;
        meta.totalContentChars = contentChars;
        return sanitizeValueForClient({
            ...args,
            content: hiddenTextSummary(contentChars, 'file_content'),
        }, meta);
    }

    return null;
};

const sanitizeAnnotationParams = (method?: string, params?: any): any => {
    if (!params || typeof params !== 'object') return params;

    if (method === 'tool/call') {
        const toolName = String(params.toolName || '');
        const meta = createRedactionMeta();
        const args = sanitizeWriteToolArgs(toolName, params.args, meta) ?? sanitizeValueForClient(params.args, meta);
        const existingMeta = params.argsMeta && typeof params.argsMeta === 'object' ? params.argsMeta : null;
        return {
            ...params,
            args,
            argsMeta: existingMeta || meta,
        };
    }

    if (method === 'tool/result') {
        const meta = createRedactionMeta();
        const result = sanitizeValueForClient(params.result, meta);
        return {
            ...params,
            result,
            resultMeta: meta.redacted ? meta : params.resultMeta,
        };
    }

    return params;
};

const capRenderedText = (value: string | undefined, label: string): string => {
    if (!value || value.length <= RENDERED_TEXT_LIMIT) return value || '';
    return `${value.slice(0, RENDERED_TEXT_LIMIT)}\n\n[${label} 过长，前端已截断显示；原始字符数：${value.length}]`;
};

const sanitizeMessagePart = (part: MessagePart): MessagePart => ({
    ...part,
    content: capRenderedText(part.content, part.type === 'reasoning' ? '推理文本' : '消息内容'),
    params: part.type === 'annotation' ? sanitizeAnnotationParams(part.method, part.params) : part.params,
});

const sanitizeMessageForClient = (message: any): any => ({
    ...message,
    content: capRenderedText(message.content, '消息内容'),
    // 仅供前端内存/渲染节流：reasoning 文本已体现在 parts 中，顶层字段不再保留。
    // 客户端从不把消息回传给后端，API 回传链路（服务端 AgentTurnEngine）不受此处影响。
    reasoning_content: undefined,
    parts: Array.isArray(message.parts) ? message.parts.map(sanitizeMessagePart) : [],
});

export type AgentStreamRunOptions = {
    reattach?: import('@/services/electron-bridge').AgentEventStreamInfo;
    /**
     * 本轮请求已被 append 接受（通过全部前置判断、开始执行）时同步回调。
     * 视觉理解的附件 chips 依赖它做「已发送」清空 —— append 返回的 Promise
     * 要等整条流结束才 resolve，不能用来判断是否已接受。
     */
    onAccepted?: () => void;
};

/** 视觉理解模式：随用户消息一起发送的图片引用（不含字节/base64）。 */
export type VisionAttachmentRef = import('@/services/visionAttachments').VisionAttachmentRef;

type AgentUserMessage = { id: string; role: 'user'; content: string; imageAttachments?: VisionAttachmentRef[] };
type EditorContextSnapshot = {
    activeFile: string;
    hasSelection: boolean;
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
    selectedText: string;
};
type FrozenAgentInstruction = {
    id: string;
    msg: AgentUserMessage;
    runOptions: AgentStreamRunOptions;
    controls: ReturnType<typeof ensureSessionPreferences>;
    editorContext: EditorContextSnapshot;
    queuedAt: number;
};
export type QueuedInstructionView = { id: string; content: string; queuedAt: number; imageCount: number };
const MAX_QUEUED_INSTRUCTIONS = 20;

export function useAgentSSE(sessionId: string, active = true, workspaceRootOverride?: string) {
    const { locale, workspaceRoot: contextWorkspaceRoot, provider: defaultProvider, model: defaultModel, settings } = useAgentContext();
    const workspaceRoot = workspaceRootOverride ?? contextWorkspaceRoot;
    const [todos, setTodos] = useState<any[]>([]);
    const { addProblems } = useProblemContext();
    const [messages, setMessages] = useState<Message[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [input, setInput] = useState("");
    const [data, setData] = useState<any[]>([]); 
    const [streamProgress, setStreamProgress] = useState<StreamProgress | null>(null);
    const abortControllerRef = useRef<AbortController | null>(null);
    const attemptSequenceRef = useRef(0);
    const clearingRef = useRef(false);
    const activeRef = useRef(active);
    activeRef.current = active;
    const currentAttemptRef = useRef<{
        id: number;
        controller: AbortController;
        snapshot: Message | null;
        done: Promise<void>;
        finish: () => void;
        flush: () => void;
    } | null>(null);
    const pendingInstructionsRef = useRef<FrozenAgentInstruction[]>([]);
    const [queuedInstructions, setQueuedInstructions] = useState<QueuedInstructionView[]>([]);
    const [queueNotice, setQueueNotice] = useState<string | null>(null);
    const startNextQueuedRef = useRef<() => void>(() => {});
    // 本轮流式对话是否已通过 error 事件渲染过错误（防止 bridge 异常路径重复追加错误消息）
    const receivedErrorRef = useRef(false);
    /**
     * IndexedDB 后台持久化队列：用户消息、流式 assistant 快照、工具结果、错误提示
     * 都会在运行过程中异步落库，不再依赖 done 事件，关闭应用后重启可完整恢复。
     */
    const disposedRef = useRef(false);
    const persistenceRef = useRef<ChatPersistence | null>(null);
    useEffect(() => {
        if (active) currentAttemptRef.current?.flush();
    }, [active]);
    const tokenWriteChainRef = useRef<Promise<void>>(Promise.resolve());
    if (!persistenceRef.current) {
        persistenceRef.current = new ChatPersistence(sessionId);
    }
    /** 清空会话后短暂抑制写入，避免刚删除的数据又被旧状态写回。 */
    const suppressPersistUntilRef = useRef(0);
    /** 恢复完成前不写 UI 状态，避免用初始空值覆盖 IndexedDB 里的任务流水线/草稿。 */
    const restoreReadyRef = useRef(false);
    /** 最新输入草稿：恢复时用于判断用户是否已开始输入，避免覆盖。 */
    const inputRef = useRef(input);
    inputRef.current = input;
    /**
     * 本轮 assistant 消息的最新快照（由流式提交处维护）。
     * 流结束时用它做「终态兜底落库」：不依赖 React 副作用时序，
     * 保证最后一轮内容（含 isFinal）一定写入 IndexedDB。
     */
    const liveAssistantSnapshotRef = useRef<Message | null>(null);
    /** 已落库消息的内容指纹，避免同一条消息在每个流式分片都重复写库。 */
    const persistedSignatureRef = useRef<Map<string, string>>(new Map());
    /** 最近一次 messages 快照：落库扫描节流后仍使用最新内容。 */
    const latestMessagesRef = useRef<Message[]>([]);
    /** 落库指纹扫描的去抖定时器（与渲染提交解耦）。 */
    const persistScanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** 从 IndexedDB 恢复出来的消息：已是落库快照，不再回写（否则每次重启都会被二次清洗，内容逐次退化）。 */
    const restoredMessageIdsRef = useRef<Set<string>>(new Set());
    const reattachLatestStreamRef = useRef<(messages: Message[]) => Promise<void>>(async () => {});

    // 编辑器上下文：监听当前激活文件与选中范围，用于附加到用户指令
    const editorContextRef = useRef<{
        activeFile: string;
        hasSelection: boolean;
        startLine: number;
        startColumn: number;
        endLine: number;
        endColumn: number;
        selectedText: string;
    }>({
        activeFile: '',
        hasSelection: false,
        startLine: 0,
        startColumn: 0,
        endLine: 0,
        endColumn: 0,
        selectedText: '',
    });

    useEffect(() => {
        const handleFileActive = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            const nextFile = (detail?.activeFile || '').trim();
            editorContextRef.current = {
                ...editorContextRef.current,
                activeFile: nextFile,
                // 文件切换时重置选中状态与文本，避免旧文件的选中信息污染新文件
                hasSelection: false,
                startLine: 0,
                startColumn: 0,
                endLine: 0,
                endColumn: 0,
                selectedText: '',
            };
        };

        const handleCursorUpdate = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (!detail) return;
            editorContextRef.current = {
                ...editorContextRef.current,
                hasSelection: detail.hasSelection === true,
                startLine: detail.startLine ?? 0,
                startColumn: detail.startColumn ?? 0,
                endLine: detail.endLine ?? 0,
                endColumn: detail.endColumn ?? 0,
                selectedText: detail.selectedText || '',
            };
        };

        window.addEventListener('ui:file:active', handleFileActive);
        window.addEventListener('ui:cursor:update', handleCursorUpdate);

        return () => {
            window.removeEventListener('ui:file:active', handleFileActive);
            window.removeEventListener('ui:cursor:update', handleCursorUpdate);
        };
    }, []);

    useEffect(() => {
        const loadStartedAt = Date.now();
        const inputAtRestoreStart = inputRef.current;
        let cancelled = false;
        /** 是否已经把恢复结果应用到 messages（用于区分「加载前失败」与「已部分恢复」）。 */
        let appliedRestored = false;
        restoreReadyRef.current = false;
        const restore = async () => {
            try {
                // 放到微任务后执行：避免在 effect 内同步 setState 触发级联渲染告警
                await Promise.resolve();
                if (cancelled) return;

                if (!workspaceRoot) {
                    setMessages([]);
                    setData([]);
                    setStreamProgress(null);
                    setInput("");
                    restoreReadyRef.current = true;
                    return;
                }

                const indexedDbStartedAt = performance.now();
                const [history, uiState] = await Promise.all([
                    loadSessionChatHistory(sessionId, MAX_HISTORY_MESSAGES).catch((error) => {
                        console.error('[AgentChat] Failed to load chat messages:', error);
                        return [] as ChatMessage[];
                    }),
                    loadSessionUiState(sessionId).catch((error) => {
                        console.error('[AgentChat] Failed to load chat UI state:', error);
                        return undefined;
                    }),
                ]);
                if (cancelled) return;
                measureAgentStage('agent.restore.indexeddb', indexedDbStartedAt);

                const restoreApplyStartedAt = performance.now();
                const restoredMessages: Message[] = [];
                let unrestorable = 0;
                for (const row of history) {
                    if (row?.role !== 'user' && row?.role !== 'assistant') continue;
                    try {
                        restoredMessages.push(sanitizeMessageForClient({
                            ...row,
                            // 流式中的持久化快照通常没有 isFinal 字段；只有显式 true 才代表终态。
                            // 将 undefined 当成已完成会跳过重载后的 active stream 重附着。
                            isFinal: row.isFinal === true,
                            parts: Array.isArray(row.parts) && row.parts.length > 0
                                ? row.parts
                                : [{ id: createClientId(), type: 'text', content: row.content, timestamp: row.timestamp }],
                        } as any) as Message);
                    } catch (error) {
                        // 单条脏数据（历史版本写入的非字符串 content、异常 parts）不应拖垮整段历史恢复。
                        unrestorable += 1;
                        console.error('[AgentChat] Skipped an unrestorable chat message:', row?.id, error);
                    }
                }
                if (unrestorable > 0) {
                    console.warn(`[AgentChat] ${unrestorable} 条历史消息无法还原，已跳过以保证其余内容可恢复。`);
                }
                restoredMessageIdsRef.current = new Set(restoredMessages.map(m => m.id));
                persistedSignatureRef.current = new Map();

                // 恢复期间用户可能已经发送了新消息：保留加载开始后产生、且未在历史中的消息，
                // 避免异步恢复把刚输入的内容覆盖掉。
                setMessages(prev => {
                    const restoredIds = new Set(restoredMessages.map(m => m.id));
                    const inFlight = prev.filter(m => m.timestamp >= loadStartedAt && !restoredIds.has(m.id));
                    if (inFlight.length === 0) return trimMessagesForMemory(restoredMessages);
                    const merged = [...restoredMessages, ...inFlight]
                        .sort((left, right) => left.timestamp - right.timestamp);
                    return trimMessagesForMemory(merged);
                });
                appliedRestored = true;

                // 恢复 UI 状态；没有快照时清空旧工作区残留（data / 草稿）。
                setTodos(Array.isArray(uiState?.todos) ? uiState.todos : []);
                setData(Array.isArray(uiState?.stages) ? uiState.stages.slice(-MAX_STAGE_ITEMS) : []);
                setStreamProgress(null);
                setInput(current => (
                    current !== inputAtRestoreStart
                        ? current
                        : (typeof uiState?.input === 'string' ? uiState.input : '')
                ));
                measureAgentStage('agent.restore.apply', restoreApplyStartedAt);
                void reattachLatestStreamRef.current(restoredMessages);
            } catch (error) {
                if (cancelled) return;
                console.error('[AgentChat] Failed to restore chat history from IndexedDB:', error);
                // 已经恢复出部分消息时不要清空（否则一次脏数据就会让整段历史消失）。
                if (!appliedRestored) {
                    setMessages(prev => prev.filter(m => m.timestamp >= loadStartedAt));
                }
            } finally {
                if (!cancelled) restoreReadyRef.current = true;
            }
        };

        void restore();
        return () => {
            cancelled = true;
        };
    }, [workspaceRoot, sessionId]);

    // ── 流式过程中的异步持久化 ──
    // 按消息粒度做「指纹差异」落库：任意一条 assistant 消息内容变化都会入队，
    // 不再只写「最后一条」——否则一旦末尾追加了提示/错误气泡，正在产出的
    // assistant 消息就再也写不进 IndexedDB（重启后表现为该轮内容丢失）。
    // 队列按 800ms 合并落库；isFinal 时立即 flush。
    // 指纹扫描与渲染提交解耦：渲染可以跑到 ~60fps，但「整条消息做稳定序列化 + FNV」
    // 是 O(内容长度) 的操作，不能跟着每一帧跑，否则主线程会被持久化计算吃掉。
    const persistMessagesNow = useCallback(() => {
        if (disposedRef.current) return;
        if (Date.now() < suppressPersistUntilRef.current) return;
        const persistence = persistenceRef.current;
        if (!persistence) return;
        const snapshot = latestMessagesRef.current;
        if (!workspaceRoot || snapshot.length === 0) return;

        const { rows, finalized, rowSignatures } = selectMessagesToPersist(snapshot, {
            sessionId,
            workspaceRoot,
            workspaceKey: normalizeWorkspaceKey(workspaceRoot),
            signatures: persistedSignatureRef.current,
            skipIds: restoredMessageIdsRef.current,
        });

        for (const row of rows) {
            persistence.scheduleMessage(row as ChatMessage, {
                onCommitted: () => {
                    const signature = rowSignatures.get(row.id);
                    if (signature) persistedSignatureRef.current.set(row.id, signature);
                },
            });
        }
        if (finalized) {
            void persistence.flush();
        }
    }, [sessionId, workspaceRoot]);

    useEffect(() => {
        latestMessagesRef.current = messages;
        if (!workspaceRoot || messages.length === 0 || disposedRef.current) return;

        // 终态消息必须立刻落库（重启恢复的最后一道保障），不受节流窗口影响。
        if (messages[messages.length - 1]?.isFinal) {
            if (persistScanTimerRef.current !== null) {
                clearTimeout(persistScanTimerRef.current);
                persistScanTimerRef.current = null;
            }
            persistMessagesNow();
            return;
        }

        if (persistScanTimerRef.current !== null) return;
        persistScanTimerRef.current = setTimeout(() => {
            persistScanTimerRef.current = null;
            persistMessagesNow();
        }, PERSIST_SCAN_INTERVAL_MS);
    }, [messages, workspaceRoot, persistMessagesNow]);

    useEffect(() => () => {
        if (persistScanTimerRef.current !== null) {
            clearTimeout(persistScanTimerRef.current);
            persistScanTimerRef.current = null;
        }
    }, []);

    // 任务流水线 / 阶段提示 / 输入草稿与消息分开保存，重启后一并恢复。
    useEffect(() => {
        if (!workspaceRoot || !restoreReadyRef.current || disposedRef.current) return;
        if (Date.now() < suppressPersistUntilRef.current) return;
        const persistence = persistenceRef.current;
        if (!persistence) return;

        persistence.scheduleUiState({
            sessionId,
            workspaceKey: normalizeWorkspaceKey(workspaceRoot),
            workspaceRoot,
            todos,
            stages: data,
            input,
            updatedAt: Date.now(),
        });
    }, [workspaceRoot, todos, data, input, sessionId]);

    // 页面隐藏/关闭前尽力 flush，缩小“最后不到 1 秒内容”丢失的窗口。
    useEffect(() => {
        const persistence = persistenceRef.current;
        if (!persistence) return;

        const flush = () => { void persistence.flush(); };
        const handleVisibilityChange = () => {
            if (document.visibilityState === 'hidden') flush();
        };
        window.addEventListener('pagehide', flush);
        window.addEventListener('beforeunload', flush);
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            window.removeEventListener('pagehide', flush);
            window.removeEventListener('beforeunload', flush);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            void persistence.flush();
        };
    }, []);

    const resolveStreamControls = useCallback(() => {
        const selection = readSessionPreferences(sessionId, {
            provider: defaultProvider,
            model: defaultModel,
        });
        const activeProvider = settings?.providers?.find(p => p.id === selection.provider) || settings?.providers?.[0];
        const defaultEffort: 'default' | 'low' | 'high' | 'max' =
            activeProvider?.defaultReasoningEffort === 'max' ? 'max'
                : activeProvider?.defaultReasoningEffort === 'low' ? 'low'
                    : activeProvider?.defaultReasoningEffort === 'default' ? 'default'
                        : 'high';
        return ensureSessionPreferences(sessionId, {
            provider: selection.provider,
            model: selection.model,
            reasoningEffort: defaultEffort,
            visionEnabled: selection.visionEnabled,
        });
    }, [sessionId, defaultProvider, defaultModel, settings]);

    const commitQueuedInstructions = useCallback((instructions: FrozenAgentInstruction[]) => {
        pendingInstructionsRef.current = instructions;
        setQueuedInstructions(instructions.map(instruction => ({
            id: instruction.id,
            content: instruction.msg.content,
            queuedAt: instruction.queuedAt,
            imageCount: instruction.msg.imageAttachments?.length ?? 0,
        })));
    }, []);

    const clearQueuedInstructions = useCallback(() => {
        commitQueuedInstructions([]);
        setQueueNotice(null);
        if (!currentAttemptRef.current) setIsLoading(false);
    }, [commitQueuedInstructions]);

    /** Edit only a pending instruction. Stable id and frozen execution context are preserved. */
    const updateQueuedInstruction = useCallback((id: string, content: string): boolean => {
        if (disposedRef.current || clearingRef.current) return false;
        const nextContent = content.trim();
        if (!nextContent) {
            setQueueNotice('排队指令不能为空；如需移除，请使用删除按钮。');
            return false;
        }
        const current = pendingInstructionsRef.current;
        const index = current.findIndex(instruction => instruction.id === id);
        if (index < 0) {
            setQueueNotice('该指令已开始执行或已被移除，未修改队列。');
            return false;
        }
        const next = current.slice();
        next[index] = {
            ...current[index],
            msg: { ...current[index].msg, content: nextContent },
        };
        commitQueuedInstructions(next);
        setQueueNotice(null);
        return true;
    }, [commitQueuedInstructions]);

    /** Remove one pending instruction without stopping the active stream or reordering the rest. */
    const removeQueuedInstruction = useCallback((id: string): boolean => {
        if (disposedRef.current || clearingRef.current) return false;
        const current = pendingInstructionsRef.current;
        const index = current.findIndex(instruction => instruction.id === id);
        if (index < 0) {
            setQueueNotice('该指令已开始执行或已被移除，无需重复删除。');
            return false;
        }
        const next = current.slice(0, index).concat(current.slice(index + 1));
        commitQueuedInstructions(next);
        setQueueNotice(null);
        if (next.length === 0 && !currentAttemptRef.current) setIsLoading(false);
        return true;
    }, [commitQueuedInstructions]);

    const stop = useCallback(async () => {
        const attempt = currentAttemptRef.current;
        if (attempt) {
            attempt.controller.abort();
            if (currentAttemptRef.current === attempt) {
                currentAttemptRef.current = null;
                abortControllerRef.current = null;
                setIsLoading(false);
            }
        }
        // 停止只终止当前指令；待执行队列仍按 FIFO 自动接续。
        startNextQueuedRef.current();
        await persistenceRef.current?.flush();
    }, []);

    const append = useCallback(async (
        msg: AgentUserMessage,
        recovery?: Pick<AgentRecoveryInfo, 'requestIndex' | 'traceId'>,
        runOptions: AgentStreamRunOptions = {},
        frozen?: FrozenAgentInstruction,
    ): Promise<boolean> => {
        const reattach = runOptions.reattach;
        if (!workspaceRoot || disposedRef.current || clearingRef.current) return false;
        const hasActiveAttempt = Boolean(currentAttemptRef.current && !currentAttemptRef.current.controller.signal.aborted);
        const shouldQueue = !reattach && !recovery && !frozen
            && (hasActiveAttempt || pendingInstructionsRef.current.length > 0);
        if (shouldQueue) {
            if (pendingInstructionsRef.current.length >= MAX_QUEUED_INSTRUCTIONS) {
                setQueueNotice(`每个会话最多排队 ${MAX_QUEUED_INSTRUCTIONS} 条指令；请等待接续或先清空排队。`);
                return false;
            }
            const queued: FrozenAgentInstruction = {
                id: msg.id,
                msg: {
                    ...msg,
                    imageAttachments: msg.imageAttachments?.map(attachment => ({ ...attachment })),
                },
                runOptions: { ...runOptions, onAccepted: undefined },
                controls: resolveStreamControls(),
                editorContext: { ...editorContextRef.current },
                queuedAt: Date.now(),
            };
            commitQueuedInstructions([...pendingInstructionsRef.current, queued]);
            setQueueNotice(null);
            setIsLoading(true);
            setInput("");
            try { runOptions.onAccepted?.(); } catch { /* 回调异常不得中断入队 */ }
            if (!hasActiveAttempt) startNextQueuedRef.current();
            return true;
        }
        if (hasActiveAttempt) return false;
        // 视觉理解附件：reattach 不重发，只有真实新用户轮次才带图片。
        const imageAttachments = reattach ? undefined : (msg.imageAttachments && msg.imageAttachments.length > 0 ? msg.imageAttachments : undefined);
        const controller = new AbortController();
        const attemptId = ++attemptSequenceRef.current;
        let finishAttempt = () => {};
        const done = new Promise<void>(resolve => { finishAttempt = resolve; });
        const attempt = {
            id: attemptId, controller, snapshot: null as Message | null, done,
            finish: finishAttempt, flush: () => {},
        };
        currentAttemptRef.current = attempt;
        const isCurrentAttempt = () => !disposedRef.current && currentAttemptRef.current === attempt && !controller.signal.aborted;
        // 新指令在入队时已经清过附件和草稿；冻结指令开始执行时不得重复清理。
        if (!frozen) {
            try { runOptions.onAccepted?.(); } catch { /* 回调异常不得中断发送链路 */ }
        }

        setIsLoading(true);
        if (!frozen) setInput("");
        if (!reattach) setData([]);
        setStreamProgress(null);
        receivedErrorRef.current = false;
        liveAssistantSnapshotRef.current = null;

        abortControllerRef.current = controller;
        const currentTraceId = reattach?.traceId || recovery?.traceId || createClientId(); // 1. 前端强制生成 TraceID

        // 构建编辑器上下文（附加到用户消息，前端聊天窗口可见 + 后端 Agent 可感知）
        const ctx = frozen?.editorContext ?? editorContextRef.current;
        let editorContext = '';
        if (ctx.activeFile) {
            if (ctx.hasSelection && ctx.selectedText) {
                editorContext = [
                    '',
                    '[附加信息 — 编辑器上下文]',
                    `文件: ${ctx.activeFile}`,
                    `选中区域: 第${ctx.startLine}行第${ctx.startColumn}列 至 第${ctx.endLine}行第${ctx.endColumn}列`,
                    '选中文本:',
                    '```',
                    ctx.selectedText,
                    '```',
                ].join('\n');
            } else {
                editorContext = [
                    '',
                    '[附加信息 — 编辑器上下文]',
                    `文件: ${ctx.activeFile}`,
                    `光标位置: 第${ctx.startLine}行第${ctx.startColumn}列`,
                ].join('\n');
            }
        }
        const userInstruct = reattach ? '' : (recovery ? msg.content : msg.content + (editorContext || ''));

        // 视觉理解附件在界面上只以「[图片] 名称」占位，绝不渲染 base64；
        // userInstruct（发给后端）保持纯文本，可以为空字符串，由后端补默认提示。
        const attachmentPlaceholder = imageAttachments ? buildAttachmentPlaceholder(imageAttachments) : '';
        const visibleSource = attachmentPlaceholder
            ? (userInstruct ? `${userInstruct}\n${attachmentPlaceholder}` : attachmentPlaceholder)
            : userInstruct;
        const userVisibleContent = capRenderedText(visibleSource, '用户输入');
        const { imageAttachments: _ignoredAttachments, ...msgBase } = msg;
        const userMsg: Message = {
            ...msgBase,
            content: userVisibleContent,
            parts: [{ id: createClientId(), type: 'text', content: userVisibleContent, timestamp: Date.now() }],
            timestamp: Date.now(),
            traceId: currentTraceId // 关联本次链路
        };
        if (!reattach) setMessages(prev => trimMessagesForMemory([...prev, userMsg]));

        if (!reattach) persistenceRef.current?.scheduleMessage({
            sessionId,
            id: userMsg.id,
            workspaceRoot,
            workspaceKey: normalizeWorkspaceKey(workspaceRoot),
            role: 'user',
            content: userMsg.content,
            reasoning_content: userMsg.reasoning_content,
            parts: userMsg.parts,
            timestamp: userMsg.timestamp,
            traceId: userMsg.traceId,
            isFinal: true,
        }, { immediate: true });

        if (reattach) {
            // A replay always starts from a clean assistant shell. User turns stay intact.
            const shell: Message = {
                id: createClientId(), role: 'assistant', content: '', parts: [], timestamp: Date.now(),
                traceId: currentTraceId, streamId: reattach.streamId, lastEventSeq: 0,
            };
            setMessages(prev => trimMessagesForMemory([
                ...prev.filter(message => !(message.role === 'assistant' && message.traceId === currentTraceId)),
                shell,
            ]));
        }

        // ═══════════════════════════════════════════════════════════════
        // 【性能优化 v2】统一 rAF 批量提交：将所有类型的 chunk 合并到
        // 同一个 pending buffer，每个 rAF 周期内只触发一次 React 状态更新。
        // 消除之前 text/reasoning 与 annotation/init/error/done 之间的
        // 双重 setMessages + setData 调用，大幅减少重渲染次数。
        // ═══════════════════════════════════════════════════════════════
        const currentAssistantMsgId = createClientId();
        let accumulatedUsage: TokenUsage | null = null;
        let tokenUsagePersisted = false;
        let tokenUsageWriteQueue = Promise.resolve();
        const usageRecorder = createUsageRecorder({
            messageId: currentAssistantMsgId,
            workspaceRoot,
        });
        const persistTokenUsage = (usage: TokenUsage | null) => {
            if (disposedRef.current) return;
            if (!usage || !Number.isFinite(usage.totalTokens) || usage.totalTokens <= 0) return;

            // 落库的是增量、并按北京自然日分桶（见 tokenUsageAccounting）：
            // 时间取真实发生时刻——否则 23:45 开始、跨过零点的长任务会把 00:00 之后的
            // 全部用量都算进前一天，状态栏「今日」在第二天长时间显示 0。
            const write = usageRecorder.record(usage);
            if (!write) return;

            // 状态栏「T/s」速率：只统计**生成**（输出）token。
            // 用量里的 prompt token 每次调用都会把整个上下文重算一遍（实测输入:输出 ≈ 100:1），
            // 混进来会把速率放大两个数量级，看起来像「没有除以窗口秒数」。
            recordTokenDelta(write.deltaOutputTokens, write.timestamp);

            tokenUsagePersisted = true;
            const record = {
                sessionId,
                id: write.id,
                workspaceRoot: write.workspaceRoot,
                timestamp: write.timestamp,
                inputTokens: write.inputTokens,
                outputTokens: write.outputTokens,
                totalTokens: write.totalTokens,
            };
            tokenUsageWriteQueue = tokenUsageWriteQueue
                .then(() => recordTokenUsage(record))
                .catch(console.error);
            tokenWriteChainRef.current = tokenUsageWriteQueue;
        };
        const accumulateTokenUsage = (usage: TokenUsage) => {
            if (![usage.inputTokens, usage.outputTokens, usage.totalTokens].every(Number.isFinite)) return;
            accumulatedUsage = {
                inputTokens: (accumulatedUsage?.inputTokens || 0) + usage.inputTokens,
                outputTokens: (accumulatedUsage?.outputTokens || 0) + usage.outputTokens,
                totalTokens: (accumulatedUsage?.totalTokens || 0) + usage.totalTokens,
            };
            persistTokenUsage(accumulatedUsage);
        };

        // 统一的 pending 缓冲区：累积 text/reasoning delta、annotation、stage、progress、todo
        type PendingChunk =
            | { kind: 'text'; content: string; turn?: number }
            | { kind: 'reasoning'; content: string; turn?: number }
            | { kind: 'attempt_reset'; turn: number }
            | { kind: 'annotation'; content: string; method: string; params: any }
            | { kind: 'stage'; message: string }
            | { kind: 'progress'; progress: StreamProgress }
            | { kind: 'todo'; todos: any[] }
            | { kind: 'init'; traceId: string }
            | { kind: 'error'; content: string }
            | { kind: 'notice'; content: string; method: string; params: any }
            | { kind: 'doneText'; content: string }
            | { kind: 'usage'; usage: TokenUsage }
            | { kind: 'done'; usage: TokenUsage | null }
            | { kind: 'diagnostics'; entries: import('@/providers/AgentContext').ProblemEntry[] };

        /**
         * 消息 parts 操作流：严格保留事件到达顺序。
         * 历史上这里按「text/reasoning 先于 annotation」分组应用，导致同一批 buffer 中
         * 后到的工具 annotation 被排到先到的正文之前（或反之），长评估场景下评估报告
         * 与工具卡片渲染顺序颠倒，最终答复被工具卡片“截断”在消息末尾。
         */
        type PartOp =
            | { op: 'text'; content: string; turn?: number }
            | { op: 'reasoning'; content: string; turn?: number }
            | { op: 'attempt_reset'; turn: number }
            | { op: 'annotation'; content: string; method: string; params: any }
            | { op: 'notice'; content: string; method: string; params: any };

        const pendingBufferRef: { current: PendingChunk[] } = { current: [] };
        let currentStreamSeq: number | undefined;
        // 目录树刷新去抖计时器：命令类工具（如下载图片的 run_powershell_command）
        // 会在文件写入工具集之外创建/修改文件，需在工具结果流式到达期间
        // 批量收敛为少量 ui:file-tree:refresh 事件，避免高频触发 listFiles
        let treeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
        const scheduleTreeRefresh = (immediate = false) => {
            if (treeRefreshTimer !== null) {
                clearTimeout(treeRefreshTimer);
                treeRefreshTimer = null;
            }
            if (immediate) {
                window.dispatchEvent(new CustomEvent('ui:file-tree:refresh'));
                return;
            }
            treeRefreshTimer = setTimeout(() => {
                treeRefreshTimer = null;
                window.dispatchEvent(new CustomEvent('ui:file-tree:refresh'));
            }, 1200);
        };
        // 相邻同类增量合并：节流/后台（rAF 停摆）期间 pending 缓冲区可能堆积数万个
        // token 级 chunk。相邻 text/reasoning 直接拼成一个 chunk，progress/todo 只保留
        // 最后一条，既保持事件顺序，又让缓冲区大小与「类型切换次数」而非 token 数相关。
        const pushPendingChunk = (chunk: PendingChunk) => {
            const buffer = pendingBufferRef.current;
            const last = buffer.length > 0 ? buffer[buffer.length - 1] : null;
            if (last && last.kind === chunk.kind) {
                if ((chunk.kind === 'text' && last.kind === 'text') || (chunk.kind === 'reasoning' && last.kind === 'reasoning')) {
                    if (last.turn === chunk.turn) {
                        buffer[buffer.length - 1] = { ...last, content: last.content + chunk.content };
                        return;
                    }
                } else if (chunk.kind === 'progress' || chunk.kind === 'todo') {
                    buffer[buffer.length - 1] = chunk;
                    return;
                }
            }
            buffer.push(chunk);
        };

        const flushAllPending = (): boolean => {
            const buffer = pendingBufferRef.current;
            if (buffer.length === 0) return false;
            pendingBufferRef.current = [];
            const renderStartedAt = performance.now();

            // ── 分离非消息状态与消息 parts 操作流 ──
            const partOps: PartOp[] = [];
            const stages: { message: string }[] = [];
            let latestProgress: StreamProgress | null = null;
            let latestTodos: any[] | null = null;
            let initTraceId: string | null = null;
            let errorContent: string | null = null;
            let doneTextContent: string | null = null;
            let doneUsage: TokenUsage | null = null;
            let isDone = false;
            const diagnosticsEntries: import('@/providers/AgentContext').ProblemEntry[] = [];

            for (const chunk of buffer) {
                switch (chunk.kind) {
                    case 'text': partOps.push({ op: 'text', content: chunk.content, turn: chunk.turn }); break;
                    case 'reasoning': partOps.push({ op: 'reasoning', content: chunk.content, turn: chunk.turn }); break;
                    case 'attempt_reset': partOps.push({ op: 'attempt_reset', turn: chunk.turn }); break;
                    case 'annotation': partOps.push({ op: 'annotation', content: chunk.content, method: chunk.method, params: chunk.params }); break;
                    case 'notice': partOps.push({ op: 'notice', content: chunk.content, method: chunk.method, params: chunk.params }); break;
                    case 'stage': stages.push(chunk); break;
                    case 'progress': latestProgress = chunk.progress; break;
                    case 'todo': latestTodos = chunk.todos; break;
                    case 'init': initTraceId = chunk.traceId; break;
                    case 'error': errorContent = chunk.content; break;
                    case 'doneText': doneTextContent = chunk.content; break;
                    case 'usage': accumulateTokenUsage(chunk.usage); break;
                    case 'done':
                        isDone = true;
                        doneUsage = chunk.usage;
                        break;
                    case 'diagnostics': diagnosticsEntries.push(...chunk.entries); break;
                }
            }

            if (isDone && !tokenUsagePersisted) {
                persistTokenUsage(accumulatedUsage?.totalTokens ? accumulatedUsage : doneUsage);
            }

            // ── 提交 messages（严格按事件到达顺序合并 text/reasoning/annotation/init/error/done） ──
            const hasMessageChanges = partOps.length > 0
                || initTraceId !== null || errorContent !== null || isDone || doneTextContent !== null;

            if (hasMessageChanges) {
                setMessages(prev => {
                    const next = [...prev];
                    let lastIndex = next.length - 1;
                    let last = next[lastIndex];

                    // done 事件幂等：若最后一条 assistant 消息已处于终态，且本次
                    // 增量仅包含重复的 done 事件，则不再新建空白终态消息
                    // （避免重复 done 生成空消息气泡并污染历史记录）
                    if (isDone && last && last.role === "assistant" && last.isFinal
                        && partOps.length === 0 && errorContent === null
                        && initTraceId === null) {
                        return next;
                    }

                    if (!last || last.role !== "assistant" || last.isFinal) {
                        last = {
                            id: currentAssistantMsgId,
                            role: "assistant",
                            content: "",
                            parts: [],
                            timestamp: Date.now(),
                            traceId: reattach ? currentTraceId : undefined,
                            streamId: reattach?.streamId,
                            lastEventSeq: reattach ? 0 : undefined,
                        };
                        next.push(last);
                        lastIndex = next.length - 1;
                    } else {
                        last = { ...last, parts: [...(last.parts || [])] };
                        next[lastIndex] = last;
                    }

                    // init
                    if (initTraceId) last.traceId = initTraceId;
                    if (reattach) {
                        last.traceId = currentTraceId;
                        last.streamId = reattach.streamId;
                    }
                    if (currentStreamSeq !== undefined) {
                        last.lastEventSeq = Math.max(last.lastEventSeq || 0, currentStreamSeq);
                    }

                    // 单遍按事件顺序应用 parts：
                    // 仅当「当前最后一个 part」与 delta 同类型且同 turn 时才合并，
                    // 否则新建 part —— 这样 tool annotation 与正文的相对顺序
                    // 永远与后端 emit 顺序一致，不会出现分组重排导致的颠倒。
                    for (const op of partOps) {
                        if (op.op === 'attempt_reset') {
                            const rolledBack = rollbackCommittedAttempt(last as any, op.turn);
                            last.parts = rolledBack.parts;
                            last.content = rolledBack.content;
                            (last as any).contentMeta = undefined;
                        } else if (op.op === 'reasoning') {
                            const partIndex = last.parts.length - 1;
                            const currentPart = last.parts[partIndex];
                            if (!currentPart || currentPart.type !== 'reasoning' || (op.turn !== undefined && (currentPart as any).turn !== op.turn)) {
                                const limited = appendLimitedLiveText('', op.content, '推理文本', LIVE_REASONING_PART_LIMIT);
                                const nextPart: MessagePart = { id: createClientId(), type: 'reasoning', content: limited.content, params: { liveText: limited.meta }, timestamp: Date.now() };
                                (nextPart as any).turn = op.turn;
                                last.parts.push(nextPart);
                            } else {
                                const limited = appendLimitedLiveText(currentPart.content || '', op.content, '推理文本', LIVE_REASONING_PART_LIMIT, currentPart.params?.liveText);
                                last.parts[partIndex] = { ...currentPart, content: limited.content, params: { ...(currentPart.params || {}), liveText: limited.meta } };
                            }
                            last.reasoning_content = undefined;
                        } else if (op.op === 'text') {
                            const partIndex = last.parts.length - 1;
                            const currentPart = last.parts[partIndex];
                            const messageContent = last.content || '';
                            const messageMeta = (last as any).contentMeta;
                            if (!currentPart || currentPart.type !== 'text' || (op.turn !== undefined && (currentPart as any).turn !== op.turn)) {
                                const limited = appendLimitedLiveText('', op.content, '回复正文', LIVE_TEXT_PART_LIMIT);
                                const nextPart: MessagePart = { id: createClientId(), type: 'text', content: limited.content, params: { liveText: limited.meta }, timestamp: Date.now() };
                                (nextPart as any).turn = op.turn;
                                last.parts.push(nextPart);
                                if (messageContent === '' && isSameLiveTextMeta(messageMeta, undefined)) {
                                    last.content = limited.content;
                                    (last as any).contentMeta = { ...limited.meta };
                                } else {
                                    const contentLimited = appendLimitedLiveText(messageContent, op.content, '回复正文', LIVE_TEXT_PART_LIMIT, messageMeta);
                                    last.content = contentLimited.content;
                                    (last as any).contentMeta = contentLimited.meta;
                                }
                            } else {
                                const currentPartContent = currentPart.content || '';
                                const currentPartMeta = currentPart.params?.liveText;
                                const shared = currentPartContent === messageContent
                                    && isSameLiveTextMeta(currentPartMeta, messageMeta)
                                    ? appendLimitedLiveText(currentPartContent, op.content, '回复正文', LIVE_TEXT_PART_LIMIT, currentPartMeta)
                                    : null;
                                const limited = shared ?? appendLimitedLiveText(currentPartContent, op.content, '回复正文', LIVE_TEXT_PART_LIMIT, currentPartMeta);
                                last.parts[partIndex] = { ...currentPart, content: limited.content, params: { ...(currentPart.params || {}), liveText: limited.meta } };
                                if (shared) {
                                    last.content = shared.content;
                                    (last as any).contentMeta = { ...shared.meta };
                                } else {
                                    const contentLimited = appendLimitedLiveText(messageContent, op.content, '回复正文', LIVE_TEXT_PART_LIMIT, messageMeta);
                                    last.content = contentLimited.content;
                                    (last as any).contentMeta = contentLimited.meta;
                                }
                            }
                        } else if (op.op === 'notice') {
                            last.parts.push({
                                id: createClientId(),
                                type: 'notice',
                                content: op.content,
                                method: op.method,
                                params: op.params,
                                timestamp: Date.now(),
                            });
                        } else {
                            // annotation：按到达顺序插入 parts，避免被后续正文“插队”
                            // 预计算工具参数 JSON 字符串，避免 JSX render 中每帧重复 JSON.stringify
                            const precomputedArgsJson = op.method === 'tool/call' && op.params?.args
                                ? JSON.stringify(op.params.args, null, 2)
                                : undefined;
                            last.parts.push({
                                id: createClientId(),
                                type: 'annotation',
                                content: op.content,
                                method: op.method,
                                params: precomputedArgsJson !== undefined
                                    ? { ...op.params, _argsJson: precomputedArgsJson }
                                    : op.params,
                                timestamp: Date.now(),
                            });
                        }
                    }

                    // error
                    if (errorContent) {
                        last.parts.push({ id: createClientId(), type: 'error', content: errorContent, timestamp: Date.now() });
                        last.isFinal = true;
                    }

                    // 防御：若消息中尚未包含任何文本答复（例如全部步骤仅调用了工具），
                    // 采用 done 携带的结论正文作为兜底文本，避免前端展示空白气泡或让用户无法理解最终结果
                    if (doneTextContent && (!last.content || !last.content.trim()) && !last.parts.some(p => p.type === 'text')) {
                        const limited = appendLimitedLiveText('', doneTextContent, '回复正文', LIVE_TEXT_PART_LIMIT);
                        last.parts.push({
                            id: createClientId(),
                            type: 'text',
                            content: limited.content,
                            params: { liveText: limited.meta },
                            timestamp: Date.now(),
                        });
                        last.content = limited.content;
                        (last as any).contentMeta = limited.meta;
                    }

                    // done：持久化由 messages 副作用统一完成（最后一条 assistant 且 isFinal=true 时立即 flush），
                    // 不再在此直接写 IndexedDB，避免与流式快照写入互相覆盖。
                    if (isDone) {
                        last.isFinal = true;
                    }

                    // 记录本轮 assistant 消息的最新快照：流结束时用它做终态兜底落库，
                    // 不依赖 React 副作用是否已经执行（否则最后一段内容会丢在队列外）。
                    if (last.role === 'assistant') {
                        attempt.snapshot = {
                            ...last,
                            parts: Array.isArray(last.parts) ? [...last.parts] : [],
                        };
                        if (currentAttemptRef.current === attempt) liveAssistantSnapshotRef.current = attempt.snapshot;
                    }

                    return trimMessagesForMemory(next);
                });
            }

            // ── 提交 stages ──
            if (stages.length > 0) {
                setData(prev => {
                    const next = [...prev];
                    for (const s of stages) {
                        next.push({ type: 'stage', message: s.message, timestamp: Date.now() });
                    }
                    return next.slice(-MAX_STAGE_ITEMS);
                });
            }

            // ── 提交 progress ──
            if (latestProgress) {
                setStreamProgress(latestProgress);
            }

            // ── 提交 todos ──
            if (latestTodos) {
                setTodos(latestTodos);
            }

            // ── 提交 diagnostics ──
            if (diagnosticsEntries.length > 0) {
                addProblems(diagnosticsEntries);
            }
            measureAgentStage('agent.stream.react-flush', renderStartedAt);
            return true;
        };

        // 提交调度：交互会话按帧提交（首帧同步上屏），后台会话/隐藏窗口降频。
        const flushScheduler = new StreamFlushScheduler({
            flush: flushAllPending,
            isInteractive: () => activeRef.current,
            minIntervalMs: STREAM_FLUSH_INTERVAL_MS,
            backgroundIntervalMs: BACKGROUND_STREAM_FLUSH_INTERVAL_MS,
        });
        attempt.flush = () => {
            flushScheduler.flushNow();
        };

        // ── 统一的 Chunk 处理器（Electron IPC 和 Web SSE 共用） ──
        const processStreamChunk = (chunk: any, eventSeq?: number) => {
            if (!isCurrentAttempt()) return;
            currentStreamSeq = eventSeq;
            // terminal 事件：init / error / done → 立即刷新所有 pending + 本次数据
            const isTerminal = chunk.type === 'init' || chunk.type === 'error' || chunk.type === 'done';

            // ── 路由到 pending buffer ──
            if (chunk.type === 'stage') {
                pushPendingChunk({ kind: 'stage', message: chunk.content });
            } else if (chunk.method === 'todo/update' && chunk.params?.todos) {
                pushPendingChunk({ kind: 'todo', todos: chunk.params.todos });
            } else if (chunk.type === 'progress') {
                pushPendingChunk({
                    kind: 'progress',
                    progress: {
                        receivedChars: Number(chunk.receivedChars) || 0,
                        contentChars: Number(chunk.contentChars) || 0,
                        reasoningChars: Number(chunk.reasoningChars) || 0,
                        toolArgumentChars: Number(chunk.toolArgumentChars) || 0,
                        deltaChars: Number(chunk.deltaChars) || 0,
                        channel: chunk.channel,
                        toolName: chunk.toolName,
                        turn: chunk.turn,
                        updatedAt: chunk.timestamp || Date.now(),
                    },
                });
            } else if (chunk.type === 'text') {
                pushPendingChunk({ kind: 'text', content: chunk.content || '', turn: chunk.turn });
            } else if (chunk.type === 'reasoning') {
                pushPendingChunk({ kind: 'reasoning', content: chunk.content || '', turn: chunk.turn });
            } else if (chunk.type === 'attempt_reset' && Number.isFinite(chunk.turn)) {
                pendingBufferRef.current = rollbackPendingAttempt(pendingBufferRef.current, chunk.turn);
                pushPendingChunk({ kind: 'attempt_reset', turn: chunk.turn });
            } else if (chunk.type === 'notice') {
                pushPendingChunk({
                    kind: 'notice',
                    content: chunk.content || chunk.message || '',
                    method: chunk.code || chunk.method || 'notice',
                    params: chunk.params,
                });
            } else if (chunk.type === 'annotation') {
                const sanitized = sanitizeAnnotationParams(chunk.method, chunk.params);
                pushPendingChunk({
                    kind: 'annotation',
                    content: chunk.content || chunk.method || '',
                    method: chunk.method,
                    params: sanitized,
                });
                // 提取语法检查结果 → diagnostics
                if (chunk.method === 'tool/result' && sanitized?.result?.syntaxCheck) {
                    const sc = sanitized.result.syntaxCheck;
                    const diags = sc.diagnostics || [];
                    if (diags.length > 0) {
                        const entries = diags.map((d: any) => ({
                            filePath: sc.path || '',
                            line: d.line,
                            column: d.column,
                            message: d.message || '未知错误',
                            severity: (sc.status === 'ok' ? 'info' : 'error') as 'error' | 'warning' | 'info',
                            code: sc.checker,
                            checker: sc.checker,
                            timestamp: Date.now(),
                        }));
                        pushPendingChunk({ kind: 'diagnostics', entries });
                    }
                }
                // 文件写入/编辑工具执行成功后，通知编辑器刷新
                // detail 同时携带相对 path 与绝对 absolutePath，供 FileEditor 归一化匹配
                const fileWriteTools = new Set([
                    'write_file',
                    'replace_in_file',
                    'insert_in_file',
                    'replace_all_in_file',
                    'delete_path',
                    // 3D：create_3d_scene 通过结果 path 触发编辑器/查看器刷新
                    'create_3d_scene',
                    'render_3d_preview',
                    'register_3d_asset',
                    // 兼容历史（宾+动）命名与其他别名
                    'file_write',
                    'file_replace',
                    'file_insert',
                    'file_replace_all',
                    'create_file',
                    'apply_patch',
                ]);
                // 命令/终端类工具可能间接创建、下载、删除文件
                // （如 run_powershell_command 的 Invoke-WebRequest 下载图片到 docs/images/），
                // 其结果不携带 filePath，但仍必须触发目录树刷新
                const shellTools = new Set([
                    'run_powershell_command',
                    'run_cmd_command',
                    'execute_command',
                    'terminal_execute',
                    'run_terminal_command',
                ]);
                if (chunk.method === 'tool/result') {
                    const toolName = chunk.params?.toolName;
                    if (fileWriteTools.has(toolName)) {
                        const filePath = chunk.params?.filePath;
                        if (filePath && typeof filePath === 'string') {
                            window.dispatchEvent(new CustomEvent('ui:file:changed', {
                                detail: { path: filePath, absolutePath: chunk.params?.absolutePath },
                            }));
                        }
                        scheduleTreeRefresh();
                    } else if (shellTools.has(toolName)) {
                        scheduleTreeRefresh();
                    }
                }
            } else if (chunk.type === 'usage') {
                const usage = chunk.usage as TokenUsage | null;
                if (usage && typeof usage === 'object') {
                    pushPendingChunk({ kind: 'usage', usage });
                }
            } else if (chunk.type === 'init') {
                pushPendingChunk({ kind: 'init', traceId: chunk.traceId });
            } else if (chunk.type === 'error') {
                receivedErrorRef.current = true;
                pushPendingChunk({ kind: 'error', content: chunk.content || chunk.message || 'An internal error occurred' });
            } else if (chunk.type === 'done') {
                const doneText = typeof chunk.content === 'string' ? chunk.content.trim() : '';
                if (doneText && doneText !== 'Processing complete') {
                    pushPendingChunk({ kind: 'doneText', content: doneText });
                }
                pushPendingChunk({ kind: 'done', usage: chunk.usage || null });
                // 回合结束：无论工具类型，兜底刷新目录树，
                // 覆盖命令类工具（下载图片等）造成的文件系统变化
                scheduleTreeRefresh(true);
            }

            // ── 刷新策略 ──
            if (isTerminal) {
                // terminal 事件：立即刷新
                flushScheduler.flushNow();
            } else {
                // 非 terminal 事件：按帧（或后台降频）批量刷新
                flushScheduler.schedule();
            }
        };

        try {
            if (reattach) {
                let replaying = true;
                let lastAppliedSeq = 0;
                let terminalObserved = false;
                const liveBuffer = new Map<number, any>();
                let finishLive = () => {};
                let rejectLive = (_error: Error) => {};
                const liveDone = new Promise<void>((resolve, reject) => {
                    finishLive = resolve;
                    rejectLive = reject;
                });
                controller.signal.addEventListener('abort', () => finishLive(), { once: true });
                const incomplete = (detail: string) => new Error(`无法完整续接：${detail}`);
                const unsubscribe = electronBridge.subscribeAgentEventStream(
                    { sessionId, streamId: reattach.streamId },
                    (event) => {
                        const seq = Number(event.seq);
                        if (!Number.isSafeInteger(seq) || seq < 1) {
                            rejectLive(incomplete('live 事件缺少有效 seq'));
                            return;
                        }
                        if (seq <= lastAppliedSeq) return;
                        if (replaying) {
                            if (!liveBuffer.has(seq)) liveBuffer.set(seq, event);
                            return;
                        }
                        if (seq !== lastAppliedSeq + 1) {
                            rejectLive(incomplete(`live 事件序号不连续（期望 ${lastAppliedSeq + 1}，收到 ${seq}）`));
                            return;
                        }
                        processStreamChunk(event, seq);
                        lastAppliedSeq = seq;
                        if (event.type === 'done' || event.type === 'error') {
                            terminalObserved = true;
                            finishLive();
                        }
                    },
                    controller.signal,
                );
                try {
                    let afterSeq = 0;
                    let persistedTerminal = reattach.terminal;
                    let pageCount = 0;
                    // listAgentEventStreams 返回的是重附着开始时的快照。只读取到这个边界，
                    // 之后仍在写入的事件由已建立的 live 订阅接续；否则 hasMore 会让分页
                    // 一直追赶 active writer，历史恢复被整条流的结束时间阻塞。
                    const replayTargetSeq = Math.max(0, reattach.latestSeq || reattach.eventCount || 0);
                    while (afterSeq < replayTargetSeq) {
                        if (controller.signal.aborted) throw new DOMException('Reattach aborted', 'AbortError');
                        const readStartedAt = performance.now();
                        const page = await electronBridge.readAgentStreamEvents({
                            sessionId, streamId: reattach.streamId, afterSeq,
                            limit: Math.min(500, replayTargetSeq - afterSeq),
                        });
                        measureAgentStage('agent.reattach.page-read', readStartedAt);
                        if (!isCurrentAttempt()) throw new DOMException('Reattach aborted', 'AbortError');
                        if (!page.success) throw incomplete(page.error || '读取持久事件失败');
                        const processStartedAt = performance.now();
                        const entries = [...(page.entries || [])].sort((left, right) => left.seq - right.seq);
                        for (const entry of entries) {
                            if (entry.seq <= afterSeq) continue;
                            if (entry.seq > replayTargetSeq) break;
                            if (entry.seq !== afterSeq + 1) throw incomplete(`持久事件序号不连续（期望 ${afterSeq + 1}，收到 ${entry.seq}）`);
                            processStreamChunk(entry.event, entry.seq);
                            afterSeq = entry.seq;
                            lastAppliedSeq = entry.seq;
                            if (entry.event.type === 'done' || entry.event.type === 'error') terminalObserved = true;
                        }
                        measureAgentStage('agent.reattach.page-process', processStartedAt);
                        persistedTerminal = page.terminal ?? persistedTerminal;
                        if (++pageCount > 10000 || (afterSeq < replayTargetSeq && entries.length === 0)) {
                            throw incomplete('持久事件分页未能推进');
                        }
                    }
                    if ((reattach.eventCount > 0 || reattach.firstSeq > 0) && afterSeq === 0) throw incomplete('事件日志缺失');
                    if (reattach.firstSeq > 1) throw incomplete(`日志仅从 seq ${reattach.firstSeq} 开始`);

                    replaying = false;
                    const liveReplayStartedAt = performance.now();
                    const buffered = [...liveBuffer.values()].sort((left, right) => left.seq - right.seq);
                    for (const event of buffered) {
                        const seq = event.seq;
                        if (seq <= lastAppliedSeq) continue;
                        if (seq !== lastAppliedSeq + 1) throw incomplete(`live 缓冲与持久事件之间存在空洞（期望 ${lastAppliedSeq + 1}，收到 ${seq}）`);
                        processStreamChunk(event, seq);
                        lastAppliedSeq = seq;
                        if (event.type === 'done' || event.type === 'error') {
                            terminalObserved = true;
                            finishLive();
                        }
                    }
                    measureAgentStage('agent.reattach.live-buffer-process', liveReplayStartedAt);
                    if (persistedTerminal && !terminalObserved) throw incomplete('流已终止，但 done/error 事件缺失');
                    if (!terminalObserved) await liveDone;
                } finally {
                    replaying = false;
                    unsubscribe();
                }
            } else {
            // 普通指令读取当前会话偏好；排队指令使用入队时冻结的完整快照。
            const controls = frozen?.controls ?? resolveStreamControls();
            const activeProvider = settings?.providers?.find(p => p.id === controls.provider) || settings?.providers?.[0];
            const shouldEnableThinking = activeProvider?.enableThinking !== false;
            const reasoningEffortValue = shouldEnableThinking ? controls.reasoningEffort : undefined;

            // 视觉理解与思考强度均来自同一会话偏好；关闭时仍显式传 undefined。
            const visionEnabledValue = controls.visionEnabled;

            // ═══════════════════════════════════════
            // Electron IPC 路径
            // ═══════════════════════════════════════
            await electronBridge.startAgentChat(
                {
                    sessionId,
                    userId: USER_ID,
                    userInstruct,
                    root: workspaceRoot,
                    locale,
                    provider: controls.provider,
                    model: controls.model,
                    traceId: currentTraceId,
                    reasoningEffort: reasoningEffortValue,
                    recoveryRequestIndex: recovery?.requestIndex,
                    visionEnabled: visionEnabledValue ? true : undefined,
                    imageAttachments: imageAttachments ? imageAttachments.map(attachment => ({ attachmentId: attachment.attachmentId })) : undefined,
                },
                (chunk) => {
                    processStreamChunk(chunk);
                },
                controller.signal
            );
            
            // A newer attempt owns all visible state; old stream errors cannot overwrite it.
            if (currentAttemptRef.current && currentAttemptRef.current !== attempt) return false;
            // 流结束后刷新 pending
            if (!currentAttemptRef.current || currentAttemptRef.current === attempt) flushScheduler.flushNow();
            }
        } catch (e: any) { 
            // 异常时也刷新剩余的 pending
            flushScheduler.flushNow();
            // 异常终止同样兜底刷新目录树
            scheduleTreeRefresh(true);

            if (e.name === 'AbortError') {
                console.log("SSE Request Aborted");
            } else {
                console.error("SSE Connection Error:", e);
                // 若错误已通过流内 error 事件渲染过，则不再重复创建错误消息，
                // 避免同一错误在界面中出现两次。
                if (receivedErrorRef.current) return false;
                if (reattach && isCurrentAttempt()) {
                    processStreamChunk({ type: 'error', content: e.message || '无法完整续接' }, currentStreamSeq);
                    return false;
                }
                if (currentAttemptRef.current && currentAttemptRef.current !== attempt) return false;
                const errorMsg: Message = { 
                    id: createClientId(), 
                    role: 'assistant', 
                    content: "Error: " + e.message, 
                    parts: [{ id: createClientId(), type: 'error', content: e.message, timestamp: Date.now() }],
                    timestamp: Date.now(),
                    isFinal: true
                };
                setMessages(prev => trimMessagesForMemory([...prev, errorMsg]));
            }
            return false;
        } finally { 
            flushScheduler.cancel();
            const ownsVisibleAttempt = currentAttemptRef.current === attempt;
            if (ownsVisibleAttempt) {
                currentAttemptRef.current = null;
                abortControllerRef.current = null;
                startNextQueuedRef.current();
            }


            // ── 终态兜底落库（不依赖 React 副作用时序） ──
            // 流结束（正常/异常/中止）时把本轮 assistant 消息以 isFinal 立即写入 IndexedDB：
            // 1) React 的 setMessages 是异步提交，若此处只 flush 队列，最后一段内容还没入队就会丢；
            // 2) 应用紧接着被关闭时，未提交的快照会让重启后「本轮内容缺失」。
            const snapshot = attempt.snapshot;
            attempt.snapshot = null;
            if (ownsVisibleAttempt) liveAssistantSnapshotRef.current = null;
            // 用户刚点过「清空历史会话」时不要再把本轮快照写回（否则清空后数据重现）
            if (snapshot && Date.now() >= suppressPersistUntilRef.current) {
                const finalRow = buildFinalizedRow(
                    {
                        id: snapshot.id,
                        role: 'assistant',
                        content: snapshot.content,
                        reasoning_content: snapshot.reasoning_content,
                        parts: snapshot.parts,
                        timestamp: snapshot.timestamp,
                        traceId: snapshot.traceId,
                        streamId: snapshot.streamId,
                        lastEventSeq: snapshot.lastEventSeq,
                        isFinal: true,
                    },
                    workspaceRoot,
                    normalizeWorkspaceKey(workspaceRoot),
                );
                const finalSignature = messagePersistSignature(finalRow);
                persistenceRef.current?.scheduleMessage({ ...finalRow, sessionId } as ChatMessage, {
                    immediate: true,
                    onCommitted: () => persistedSignatureRef.current.set(finalRow.id, finalSignature),
                });
                // 只有仍持有可见 attempt 时才允许补终态，旧 finally 不得改新消息。
                if (ownsVisibleAttempt) setMessages(prev => prev.map(m => (
                    m.id === finalRow.id && !m.isFinal ? { ...m, isFinal: true } : m
                )));
            }

            // 兜底 flush：确保队列里剩余快照（含工具结果）全部落库。
            const persistStartedAt = performance.now();
            void persistenceRef.current?.flush().then(() => {
                measureAgentStage('agent.stream.persist-flush', persistStartedAt);
            });
            if (treeRefreshTimer !== null) {
                clearTimeout(treeRefreshTimer);
                treeRefreshTimer = null;
            }
            attempt.finish();
        }
        // 走到这里说明流式输出正常跑完（错误/被抢占的路径已在 catch 内提前 return false）。
        // 之前这里恒返回 false，导致「继续恢复」即使成功也弹「恢复未能完成」。
        return true;
    }, [workspaceRoot, locale, defaultProvider, defaultModel, settings, sessionId, resolveStreamControls, commitQueuedInstructions]);

    const startNextQueued = useCallback(() => {
        if (disposedRef.current || clearingRef.current) return;
        if (currentAttemptRef.current) {
            setIsLoading(true);
            return;
        }
        const scheduledId = pendingInstructionsRef.current[0]?.id;
        if (!scheduledId) {
            setIsLoading(false);
            return;
        }
        setIsLoading(true);
        queueMicrotask(() => {
            if (disposedRef.current || clearingRef.current || currentAttemptRef.current) return;
            const next = pendingInstructionsRef.current[0];
            if (!next) {
                setIsLoading(false);
                return;
            }
            // The user may have deleted the scheduled head before this microtask ran.
            // Never mistake the new array[0] for the item that was originally scheduled.
            if (next.id !== scheduledId) {
                startNextQueuedRef.current();
                return;
            }
            // Editing the same id before this point intentionally starts the latest text.
            commitQueuedInstructions(pendingInstructionsRef.current.slice(1));
            void append(next.msg, undefined, next.runOptions, next);
        });
    }, [append, commitQueuedInstructions]);
    startNextQueuedRef.current = startNextQueued;

    const reattachLatestStream = useCallback(async (restoredMessages: Message[]) => {
        if (disposedRef.current || clearingRef.current || currentAttemptRef.current) return;
        const latestTraceMessage = [...restoredMessages].reverse().find(message => message.traceId);
        if (!latestTraceMessage?.traceId) return;
        const traceId = latestTraceMessage.traceId;
        const needsRecovery = latestTraceMessage.role === 'user' || latestTraceMessage.isFinal !== true;
        if (!needsRecovery) return;
        const showIncomplete = (detail: string) => {
            if (disposedRef.current || clearingRef.current) return;
            const content = `无法完整续接：${detail}`;
            setMessages(prev => trimMessagesForMemory([...prev, {
                id: createClientId(), role: 'assistant', content,
                parts: [{ id: createClientId(), type: 'error', content, timestamp: Date.now() }],
                timestamp: Date.now(), traceId, isFinal: true,
            }]));
        };
        let response;
        const listStreamsStartedAt = performance.now();
        try {
            response = await electronBridge.listAgentEventStreams({ sessionId });
            measureAgentStage('agent.reattach.list-streams', listStreamsStartedAt);
        } catch (error) {
            showIncomplete(error instanceof Error ? error.message : String(error));
            return;
        }
        if (disposedRef.current || clearingRef.current || currentAttemptRef.current) return;
        if (!response.success) {
            showIncomplete(response.error || '读取事件流失败');
            return;
        }
        const streams = response.streams || [];
        const candidates = streams.filter(stream =>
            (stream.active && (!stream.traceId || stream.traceId === traceId))
            || (stream.terminal && stream.traceId === traceId),
        );
        const stream = candidates.sort((left, right) => (left.updatedAt || 0) - (right.updatedAt || 0)).at(-1);
        if (!stream) {
            showIncomplete('未找到对应的持久事件流');
            return;
        }
        await append({ id: createClientId(), role: 'user', content: '' }, undefined, { reattach: { ...stream, traceId } });
    }, [append, sessionId]);
    reattachLatestStreamRef.current = reattachLatestStream;

    const resume = useCallback(async (recovery: Pick<AgentRecoveryInfo, 'requestIndex' | 'traceId'>) => {
        return append({
            id: createClientId(),
            role: 'user',
            content: '继续完成上次未完成的对话任务',
        }, recovery);
    }, [append]);

    const clearHistory = useCallback(async () => {
        if (!workspaceRoot) return;
        // 注意：确认交互由 UI 层的自定义弹窗完成。
        // 禁止在此使用 window.confirm —— Electron 中原生对话框关闭后会破坏渲染窗口的
        // 键盘焦点状态，导致输入框长时间无法聚焦（Chromium 已知 bug）。

        clearingRef.current = true;
        commitQueuedInstructions([]);
        setQueueNotice(null);
        const attempt = currentAttemptRef.current;
        currentAttemptRef.current = null;
        setIsLoading(false);
        abortControllerRef.current = null;
        attempt?.controller.abort();
        suppressPersistUntilRef.current = Number.POSITIVE_INFINITY;
        liveAssistantSnapshotRef.current = null;
        restoredMessageIdsRef.current = new Set();
        persistedSignatureRef.current = new Map();
        const persistence = persistenceRef.current;
        if (persistence) persistence.clearPending();
        if (persistScanTimerRef.current !== null) {
            clearTimeout(persistScanTimerRef.current);
            persistScanTimerRef.current = null;
        }
        latestMessagesRef.current = [];
        await attempt?.done;
        if (persistence) await persistence.idle();

        let result;
        try {
            result = await electronBridge.clearSession({ userId: USER_ID, sessionId, workspaceRoot });
        } catch (e) {
            clearingRef.current = false;
            suppressPersistUntilRef.current = 0;
            throw new Error(e instanceof Error ? e.message : String(e));
        }
        if (!result?.success) {
            clearingRef.current = false;
            suppressPersistUntilRef.current = 0;
            throw new Error(result?.error || '后端清空失败，本地消息已保留');
        }

        try {
            // 清空本地 IndexedDB（消息 + UI 状态）
            await clearSessionChatHistory(sessionId);
        } catch (e) {
            console.error("Failed to clear local chat history:", e);
        } finally {
            // 无论 IndexedDB 删除是否成功，都先清空当前 UI（失败时数据会在下次启动时重现）
            setMessages([]);
            setInput("");
            setData([]);
            setStreamProgress(null);
            setTodos([]);
            // 清空本地缓存指纹，避免旧消息的落库记录影响新一轮写入
            restoredMessageIdsRef.current = new Set();
            persistedSignatureRef.current = new Map();
            liveAssistantSnapshotRef.current = null;
            suppressPersistUntilRef.current = 0;
            clearingRef.current = false;
        }
    }, [workspaceRoot, sessionId]);

    const dispose = useCallback(async (options: { flush?: boolean } = {}) => {
        if (options.flush) await persistenceRef.current?.flush();
        if (disposedRef.current) return;
        disposedRef.current = true;
        if (persistScanTimerRef.current !== null) {
            clearTimeout(persistScanTimerRef.current);
            persistScanTimerRef.current = null;
        }
        pendingInstructionsRef.current = [];
        restoreReadyRef.current = false;
        liveAssistantSnapshotRef.current = null;
        suppressPersistUntilRef.current = Number.POSITIVE_INFINITY;
        const attempt = currentAttemptRef.current;
        currentAttemptRef.current = null;
        abortControllerRef.current?.abort();
        abortControllerRef.current = null;
        await attempt?.done;
        await persistenceRef.current?.dispose();
        await tokenWriteChainRef.current;
    }, []);

    const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => {
        setInput(e.target.value);
    }, []);

    const handleSubmit = useCallback(async (
        e?: React.FormEvent,
        imageAttachments: VisionAttachmentRef[] = [],
        runOptions: AgentStreamRunOptions = {},
    ): Promise<boolean> => {
        if (e) e.preventDefault();
        // 视觉理解模式允许「只有图片、没有文字」：纯文本空 + 有附件同样可发送。
        if (!input.trim() && imageAttachments.length === 0) return false;
        return append(
            { id: createClientId(), role: 'user', content: input, imageAttachments: imageAttachments.length > 0 ? imageAttachments : undefined },
            undefined,
            runOptions,
        );
    }, [input, append]);

    return {
        messages,
        input,
        setInput,
        isLoading,
        queuedInstructions,
        queueNotice,
        clearQueuedInstructions,
        updateQueuedInstruction,
        removeQueuedInstruction,
        data,
        streamProgress,
        todos,
        setTodos,
        handleInputChange,
        handleSubmit,
        clearHistory,
        append,
        resume,
        stop,
        dispose
    };
}
