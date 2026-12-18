import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Virtuoso } from 'react-virtuoso';
import { useAgentSSE } from '@/hooks/useAgentSSE';
import { Send, Loader2, Settings, Box, User, Cpu, Square, Trash2, Brain, Copy, ClipboardCheck, ChevronDown, Bot, AlertCircle, Image as ImageIcon } from 'lucide-react';
import { TodoList } from './TodoList';
import { SettingsModal } from '@/components/SettingsModal';
import { LazySyntaxHighlighter } from './LazySyntaxHighlighter';
import { MessagePartList } from './chat/MessagePartList';
import { VisionAttachmentChip } from './chat/VisionAttachmentChip';
import { useAgentContext } from '@/providers/AgentContext';
import type { Message, MessagePart, StreamProgress } from '@/hooks/useAgentSSE';
import { USER_ID } from '@/config';
import { electronBridge, type AgentRecoveryInfo } from '@/services/electron-bridge';
import { getLocalSession, putSession, loadAllSessionChatHistory, type ChatMessage } from '@/services/db';
import { instructHistoryStorageKey, isAgentSessionTombstoned } from '@/services/agentRuntimeLifecycle';
import {
    collectClipboardImageFiles,
    mergeAttachments,
    normalizeInstructHistory,
    instructHistoryEntryKey,
    releaseAttachmentPreview,
    removeAttachment,
    restoreHistoryAttachments,
    stageClipboardImages,
    toAttachmentRefs,
    type InstructHistoryEntry,
    type VisionAttachment,
    type VisionAttachmentRef,
} from '@/services/visionAttachments';
import {
    reconcileSessionPreferences,
    reconcileSessionSelection,
    updateSessionPreferences,
    type SessionControlPreferences,
} from '@/services/sessionPreferences';

export type AgentSessionController = ReturnType<typeof useAgentSSE>;
interface AgentChatProps {
    sessionId: string;
    controller: AgentSessionController;
    onTitleChange?: (sessionId: string, title: string) => void;
}


const RECOVERY_EXPIRED_MESSAGE = '上次未完成的请求已失效或仍在执行中，本次恢复已跳过。可直接发送新的指令继续任务。';
const RECOVERY_RETRY_DELAYS_MS = [600, 1600];
function isTransientRecoveryFailure(detail: unknown): boolean {
    const text = detail instanceof Error ? `${detail.name} ${detail.message}` : String(detail ?? '');
    return /timed?\s*out|timeout|超时|worker.*(?:start|init)|初始化/i.test(text);
}
function describeRecoveryLoadError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error ?? '');
    if (/timed?\s*out|timeout|超时/i.test(raw)) {
        return '读取恢复状态超时，Agent 可能仍在初始化或处理任务；请稍后重试或直接发送新指令。';
    }
    return raw || '读取上次未完成的 Agent 请求失败';
}

type ReasoningEffortValue = 'default' | 'low' | 'high' | 'max';
const REASONING_EFFORT_LABELS: Record<ReasoningEffortValue, string> = {
    default: 'Default',
    low: 'Low',
    high: 'High',
    max: 'Max',
};

interface ChatMessageItemProps {
    message: Message;
    isLastItem: boolean;
    isLoading: boolean;
    isThinkingExpanded: boolean;
    onToggleThinking: () => void;
    markdownComponentsWithCode: any;
    markdownComponentsTextOnly: any;
}

// ── 自动滚动常量 ──
// USER_GESTURE_WINDOW_MS：用户真实手势（wheel / touch / 滚动条拖动）标记的存活窗口，
// 用于在 scroll 事件中区分「用户滚动」与「程序化滚动」，根治一次性 flag 被冒名消费。
const USER_GESTURE_WINDOW_MS = 150;
// MAX_FOLLOW_ATTEMPTS：滚动后校验未到位时的自愈重试上限。
const MAX_FOLLOW_ATTEMPTS = 3;
// FOLLOW_MIN_INTERVAL_MS：两次自动跟随之间的最小间隔。
// scrollToIndex 会触发 Virtuoso 重新测量并重排，超长任务里每次流式提交都跟随
// 会让「测量 → 重排 → 再测量」占满主线程；但跟随太稀疏时，最新文字会先落在视口外
// 再整块跳上去，观感上等同于「打字变慢」。提交已经按帧（16ms）进行，这里取 60ms：
// 约 16 次/秒的跟随既不会打满测量，也不会让正文明显滞后于光标。
const FOLLOW_MIN_INTERVAL_MS = 60;

const ChatMessageItem: React.FC<ChatMessageItemProps> = React.memo(({
    message,
    isLastItem,
    isLoading,
    isThinkingExpanded,
    onToggleThinking,
    markdownComponentsWithCode,
    markdownComponentsTextOnly,
}) => {
    const parts = message.parts && message.parts.length > 0 ? message.parts : [];
    // 流式传输中且当前消息尚未完成 → 文本用纯文本渲染，避免 ReactMarkdown 每 16ms 重新解析整棵 AST
    const isStreaming = isLoading && isLastItem && !message.isFinal;
    // 当前这一轮是否正在流式输出（用于光标/脉冲等动态指示）
    const isActiveStream = isLoading && isLastItem;

    return (
        <div className={'message-item flex flex-col ' + (message.role === 'user' ? 'items-end' : 'items-start')}>
            <div className='flex items-center gap-2 mb-1 px-1'>
                {message.role === 'assistant' ? (
                    <div className='flex items-center gap-1.5'>
                        <div className='w-3 h-3 bg-emerald-600 rounded-sm flex items-center justify-center'>
                            <Cpu className='w-2 h-2 text-white' />
                        </div>
                        <Bot className='w-2.5 h-2.5 text-emerald-500' />
                    </div>
                ) : (
                    <div className='flex items-center gap-1.5'>
                        <div className='w-3 h-3 bg-white/10 rounded-sm flex items-center justify-center'>
                            <User className='w-2 h-2 text-white/60' />
                        </div>
                        <span className='text-[8pt] font-black uppercase tracking-[0.15em] text-white/40'>用户</span>
                    </div>
                )}
            </div>
            <div className={'max-w-[100%] w-full rounded-lg p-3 text-[8pt] ' + (message.role === 'user' ? 'bg-white/5 border border-white/10' : 'bg-transparent border-l border-emerald-500/20')}>
                {parts.length > 0 ? (
                    <MessagePartList
                        parts={parts}
                        role={message.role}
                        isStreaming={isStreaming}
                        isActiveStream={isActiveStream}
                        isThinkingExpanded={isThinkingExpanded}
                        hasMessageText={!!message.content}
                        onToggleThinking={onToggleThinking}
                        markdownComponentsWithCode={markdownComponentsWithCode}
                    />
                ) : (
                    message.role === 'user' ? (
                        <div className='text-white/85 leading-normal font-sans text-[8pt] whitespace-pre-wrap'>
                            {message.content || ''}
                        </div>
                    ) : isStreaming ? (
                        <div className='text-white/85 leading-normal font-sans text-[8pt] whitespace-pre-wrap break-words'>
                            {message.content || ''}
                        </div>
                    ) : (
                        <div className='prose prose-invert prose-emerald prose-sm max-w-none text-white/85 leading-normal font-sans text-[8pt]'>
                            <ReactMarkdown
                                remarkPlugins={[remarkGfm]}
                                components={markdownComponentsTextOnly}
                            >
                                {message.content || ''}
                            </ReactMarkdown>
                        </div>
                    )
                )}
            </div>
        </div>
    );
}, (prevProps, nextProps) => {
    // 自定义比较：避免已完成的 message 因数组引用变化而重渲染
    // 仅当以下条件之一满足时才重渲染：
    // 1. message id 变化（不同消息）
    if (prevProps.message.id !== nextProps.message.id) return false;
    // 2. isLastItem / isLoading 变化
    if (prevProps.isLastItem !== nextProps.isLastItem) return false;
    if (prevProps.isLoading !== nextProps.isLoading) return false;
    // 3. isThinkingExpanded / onToggleThinking 变化
    if (prevProps.isThinkingExpanded !== nextProps.isThinkingExpanded) return false;
    if (prevProps.onToggleThinking !== nextProps.onToggleThinking) return false;
    // 4. 对于已完成的消息 (isFinal)，永不重渲染
    if (nextProps.message.isFinal && prevProps.message.isFinal) return true;
    // 4b. isFinal 状态翻转（流式 → 完成）必须重渲染，否则纯文本不会切换为 Markdown
    if (prevProps.message.isFinal !== nextProps.message.isFinal) return false;
    // 5. 对于流式消息，比较 parts 长度和最后一个 part 的 content
    const prevLen = prevProps.message.parts?.length ?? 0;
    const nextLen = nextProps.message.parts?.length ?? 0;
    if (prevLen !== nextLen) return false;
    // 比较 content 摘要（对于长 content 来说很轻量）
    if (prevProps.message.content !== nextProps.message.content) return false;
    // 6. 关键：比较最后一个 part 的 content。
    // 推理（reasoning）流式追加时 message.content 始终为空、parts.length 不变，
    // 若不比较此项，React.memo 会一直跳过重渲染 → 表现为"吐字卡住，
    // 直到新 part 出现才蹦出一大段"。字符串比较在内容尾部追加场景下开销可控。
    const prevLastPart = prevProps.message.parts?.[prevLen - 1];
    const nextLastPart = nextProps.message.parts?.[nextLen - 1];
    if (prevLastPart?.id !== nextLastPart?.id) return false;
    if (prevLastPart?.content !== nextLastPart?.content) return false;
    // markdownComponents 引用比较（useMemo 保证了稳定性）
    if (prevProps.markdownComponentsWithCode !== nextProps.markdownComponentsWithCode) return false;
    if (prevProps.markdownComponentsTextOnly !== nextProps.markdownComponentsTextOnly) return false;
    return true;
});

const AgentChatInner: React.FC<AgentChatProps> = ({ sessionId, controller, onTitleChange }) => {
    const { messages, input, setInput, handleInputChange, handleSubmit, isLoading, stop, data, streamProgress, clearHistory, resume, todos, setTodos, queuedInstructions, queueNotice, clearQueuedInstructions, updateQueuedInstruction, removeQueuedInstruction } = controller;
    const { workspaceRoot, provider: defaultProvider, model: defaultModel, settings, settingsLoaded = true } = useAgentContext();
    const initialProviderConfig = settings?.providers?.find(item => item.id === defaultProvider) || settings?.providers?.[0];
    const defaultSessionReasoningEffort = initialProviderConfig?.defaultReasoningEffort || 'high';
    // 当前会话的 provider/model/reasoning/vision 使用同一存储；全局 Context 只提供首次默认值。
    // provider 保持会话隔离，model 必须按当前 provider 配置校正，UI 展示才与请求参数一致。
    const [sessionControls, setSessionControls] = useState<SessionControlPreferences>(() => reconcileSessionPreferences(sessionId, {
        provider: defaultProvider,
        model: defaultModel,
        reasoningEffort: defaultSessionReasoningEffort,
    }, settingsLoaded ? settings : null));
    const effectiveSessionControls = useMemo(
        () => reconcileSessionSelection(sessionControls, settingsLoaded ? settings : null),
        [sessionControls, settingsLoaded, settings],
    );
    const { provider, model, reasoningEffort, visionEnabled } = effectiveSessionControls;
    // 配置变化后只修复持久化缓存，不触发额外 setState：展示与请求参数均由派生值直接得到。
    useEffect(() => {
        reconcileSessionPreferences(sessionId, {
            provider: defaultProvider,
            model: defaultModel,
            reasoningEffort: defaultSessionReasoningEffort,
        }, settingsLoaded ? settings : null);
    }, [sessionId, settingsLoaded, settings, defaultProvider, defaultModel, defaultSessionReasoningEffort]);
    const updateSessionControls = useCallback((patch: Partial<SessionControlPreferences>) => {
        setSessionControls(updateSessionPreferences(sessionId, patch, {
            provider: defaultProvider,
            model: defaultModel,
        }));
    }, [sessionId, defaultProvider, defaultModel]);
    const [pendingRecovery, setPendingRecovery] = useState<AgentRecoveryInfo | null>(null);
    const [isRecoveryPromptOpen, setIsRecoveryPromptOpen] = useState(false);
    const [isRecoveryBusy, setIsRecoveryBusy] = useState(false);
    const [recoveryError, setRecoveryError] = useState<string | null>(null);
    const [isSettingsOpen, setIsSettingsOpen] = useState(false);
    const [isThinkingExpanded, setIsThinkingExpanded] = useState(true);
    const [isProviderMenuOpen, setIsProviderMenuOpen] = useState(false);
    const [copyState, setCopyState] = useState<'idle' | 'success' | 'error'>('idle');
    const [copyFeedback, setCopyFeedback] = useState('');
    const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
    const [editingQueueContent, setEditingQueueContent] = useState('');
    const providerMenuRef = useRef<HTMLDivElement>(null);
    const copyResetTimerRef = useRef<number | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    useEffect(() => {
        setEditingQueueId(null);
        setEditingQueueContent('');
    }, [sessionId]);

    const handleSaveQueuedInstruction = () => {
        if (!editingQueueId) return;
        if (updateQueuedInstruction(editingQueueId, editingQueueContent)) {
            setEditingQueueId(null);
            setEditingQueueContent('');
        }
    };

    const handleRemoveQueuedInstruction = (id: string) => {
        if (removeQueuedInstruction(id) && editingQueueId === id) {
            setEditingQueueId(null);
            setEditingQueueContent('');
        }
    };

    useEffect(() => {
        if (!workspaceRoot) {
            setPendingRecovery(null);
            setIsRecoveryPromptOpen(false);
            setRecoveryError(null);
            return;
        }
        // 对话执行期间不查询恢复记录：此时查询既无意义（当前 trace 处于活跃态），
        // 又会和 429 重试/上下文压缩争抢 worker；等本轮结束后再查，避免误报超时。
        if (isLoading) {
            setRecoveryError(null);
            return;
        }

        setPendingRecovery(null);
        setIsRecoveryPromptOpen(false);
        setRecoveryError(null);
        let cancelled = false;
        void (async () => {
            const maxAttempts = RECOVERY_RETRY_DELAYS_MS.length + 1;
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                if (attempt > 0) {
                    await new Promise((resolve) => setTimeout(resolve, RECOVERY_RETRY_DELAYS_MS[attempt - 1]));
                    if (cancelled) return;
                }
                try {
                    const result = await electronBridge.getAgentRecovery({ userId: USER_ID, root: workspaceRoot, sessionId });
                    if (cancelled) return;
                    if (!result.success) {
                        if (isTransientRecoveryFailure(result.error) && attempt + 1 < maxAttempts) continue;
                        setRecoveryError(result.error || '读取上次未完成的 Agent 请求失败');
                        return;
                    }
                    setPendingRecovery(result.recovery);
                    setIsRecoveryPromptOpen(!!result.recovery);
                    setRecoveryError(null);
                    return;
                } catch (error) {
                    if (cancelled) return;
                    if (isTransientRecoveryFailure(error) && attempt + 1 < maxAttempts) continue;
                    console.error('[AgentChat] Failed to load pending recovery:', error);
                    setRecoveryError(describeRecoveryLoadError(error));
                    return;
                }
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [workspaceRoot, sessionId, isLoading]);

    // 恢复弹窗里的数据来自一次快照，期间记录可能已被清理或被更早的流程标记完成。
    // 恢复/放弃前都以磁盘上的最新状态为准，避免拿着失效的序号反复失败。
    const fetchPendingRecovery = useCallback(async (): Promise<{ ok: boolean; recovery: AgentRecoveryInfo | null }> => {
        if (!workspaceRoot) return { ok: false, recovery: null };
        try {
            const result = await electronBridge.getAgentRecovery({ userId: USER_ID, root: workspaceRoot, sessionId });
            if (!result.success) {
                setRecoveryError(result.error || '读取上次未完成的 Agent 请求失败');
                return { ok: false, recovery: null };
            }
            return { ok: true, recovery: result.recovery };
        } catch (error) {
            console.error('[AgentChat] Failed to refresh pending recovery:', error);
            setRecoveryError(error instanceof Error ? error.message : String(error));
            return { ok: false, recovery: null };
        }
    }, [workspaceRoot, sessionId]);

    const closeExpiredRecovery = useCallback(() => {
        setPendingRecovery(null);
        setIsRecoveryPromptOpen(false);
        setRecoveryError(RECOVERY_EXPIRED_MESSAGE);
    }, []);

    const continueRecovery = useCallback(async () => {
        if (!pendingRecovery || isRecoveryBusy || isLoading) return;

        setIsRecoveryBusy(true);
        setIsRecoveryPromptOpen(false);
        setRecoveryError(null);
        try {
            const latest = await fetchPendingRecovery();
            if (!latest.ok) {
                setIsRecoveryPromptOpen(true);
                return;
            }
            if (!latest.recovery) {
                closeExpiredRecovery();
                return;
            }
            if (latest.recovery.requestIndex !== pendingRecovery.requestIndex) {
                setPendingRecovery(latest.recovery);
            }

            const success = await resume(latest.recovery);
            if (success) {
                setPendingRecovery(null);
                return;
            }

            // 恢复失败后按最新状态决定下一步：记录已失效就关闭弹窗，
            // 否则刷新为最新的可恢复请求，让用户可以重试或放弃。
            const after = await fetchPendingRecovery();
            if (after.ok && !after.recovery) {
                closeExpiredRecovery();
                return;
            }
            if (after.ok && after.recovery) {
                setPendingRecovery(after.recovery);
            }
            setRecoveryError('恢复未能完成。可重试恢复，或放弃本次恢复。');
            setIsRecoveryPromptOpen(true);
        } catch (error) {
            setRecoveryError(error instanceof Error ? error.message : String(error));
            setIsRecoveryPromptOpen(true);
        } finally {
            setIsRecoveryBusy(false);
        }
    }, [pendingRecovery, isRecoveryBusy, isLoading, resume, fetchPendingRecovery, closeExpiredRecovery]);

    const discardRecovery = useCallback(async () => {
        if (!pendingRecovery || !workspaceRoot || isRecoveryBusy) return;

        setIsRecoveryBusy(true);
        setRecoveryError(null);
        try {
            const result = await electronBridge.discardAgentRecovery({
                userId: USER_ID,
                root: workspaceRoot,
                sessionId,
                requestIndex: pendingRecovery.requestIndex,
            });
            if (!result.success) {
                // 放弃失败同样以磁盘状态为准：记录已不存在时直接关闭弹窗，避免永久卡死。
                const after = await fetchPendingRecovery();
                if (after.ok && !after.recovery) {
                    closeExpiredRecovery();
                    return;
                }
                if (after.ok && after.recovery) {
                    setPendingRecovery(after.recovery);
                }
                setRecoveryError(result.error || '放弃恢复失败');
                return;
            }
            setPendingRecovery(null);
            setIsRecoveryPromptOpen(false);
        } catch (error) {
            console.error('[AgentChat] Failed to discard pending recovery:', error);
            setRecoveryError(error instanceof Error ? error.message : String(error));
        } finally {
            setIsRecoveryBusy(false);
        }
    }, [pendingRecovery, workspaceRoot, sessionId, isRecoveryBusy, fetchPendingRecovery, closeExpiredRecovery]);

    // 2026.04: 思考强度控制（对齐 DeepSeek 官方 thinking mode：reasoning_effort = low | high | max）
    // default: 不发送思考强度字段，采用模型默认（官方默认 high）；low: 轻量档；
    // high: 平衡档；max: 最强推理（消耗更多 token）。
    // 按 sessionId 持久化；不再写全局 reasoning_effort，避免其他会话同步变化。
    const setReasoningEffort = (v: ReasoningEffortValue) => {
        updateSessionControls({ reasoningEffort: v });
    };

    // 窄 Composer 下横向思考强度按 CSS 容器查询折叠；这里只控制纵向悬浮菜单的开关。
    const [isThinkingMenuOpen, setIsThinkingMenuOpen] = useState(false);
    const thinkingMenuRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!isThinkingMenuOpen) return;

        const handlePointerDown = (event: MouseEvent) => {
            if (!thinkingMenuRef.current?.contains(event.target as Node)) {
                setIsThinkingMenuOpen(false);
            }
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setIsThinkingMenuOpen(false);
            }
        };

        window.addEventListener('mousedown', handlePointerDown);
        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener('mousedown', handlePointerDown);
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [isThinkingMenuOpen]);

    // 视觉理解开关按 sessionId 隔离；附件仍是当前会话组件实例级 state。
    // 关闭时：不捕获粘贴图片、不显示附件 chips、startAgentChat 请求体与默认模式完全一致。
    const [visionAttachments, setVisionAttachments] = useState<VisionAttachment[]>([]);
    const visionAttachmentsRef = useRef<VisionAttachment[]>([]);
    // 首次翻阅历史时暂存当前草稿附件；回到草稿时原样恢复（含预览 URL）。
    const tempVisionAttachmentsRef = useRef<VisionAttachment[]>([]);
    visionAttachmentsRef.current = visionAttachments;
    const [visionHint, setVisionHint] = useState<string | null>(null);
    const [isStagingImages, setIsStagingImages] = useState(false);
    const stagingQueueRef = useRef<Promise<void>>(Promise.resolve());
    const stagingCountRef = useRef(0);
    // 关闭视觉、清空或卸载时使旧暂存任务失效；迟到结果必须释放预览且不得重新挂载 chips。
    const visionStagingEpochRef = useRef(0);
    const visionHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const showVisionHint = useCallback((message: string) => {
        if (visionHintTimerRef.current !== null) {
            clearTimeout(visionHintTimerRef.current);
            visionHintTimerRef.current = null;
        }
        setVisionHint(message);
        visionHintTimerRef.current = setTimeout(() => {
            visionHintTimerRef.current = null;
            setVisionHint(null);
        }, 4000);
    }, []);

    useEffect(() => () => {
        // 卸载后到达的 staging 结果不再属于任何可见会话，必须失效并释放。
        visionStagingEpochRef.current += 1;
        stagingCountRef.current = 0;
        const released = new Set<string>();
        for (const attachment of [...visionAttachmentsRef.current, ...tempVisionAttachmentsRef.current]) {
            if (attachment.previewUrl && !released.has(attachment.previewUrl)) {
                released.add(attachment.previewUrl);
                releaseAttachmentPreview(attachment);
            }
        }
        tempVisionAttachmentsRef.current = [];
        if (visionHintTimerRef.current !== null) {
            clearTimeout(visionHintTimerRef.current);
            visionHintTimerRef.current = null;
        }
    }, []);

    const clearVisionAttachments = useCallback(() => {
        visionStagingEpochRef.current += 1;
        stagingCountRef.current = 0;
        setIsStagingImages(false);
        const released = new Set<string>();
        for (const attachment of [...visionAttachmentsRef.current, ...tempVisionAttachmentsRef.current]) {
            if (attachment.previewUrl && !released.has(attachment.previewUrl)) {
                released.add(attachment.previewUrl);
                releaseAttachmentPreview(attachment);
            }
        }
        visionAttachmentsRef.current = [];
        tempVisionAttachmentsRef.current = [];
        setVisionAttachments([]);
    }, []);

    const restoreVisionAttachments = useCallback((next: VisionAttachment[]) => {
        const preservedIds = new Set(tempVisionAttachmentsRef.current.map(attachment => attachment.attachmentId));
        visionAttachmentsRef.current.forEach(attachment => {
            if (!preservedIds.has(attachment.attachmentId)) releaseAttachmentPreview(attachment);
        });
        visionAttachmentsRef.current = next;
        setVisionAttachments(next);
    }, []);

    const toggleVision = useCallback(() => {
        const next = !visionEnabled;
        updateSessionControls({ visionEnabled: next });
        if (!next) {
            // 关闭视觉理解时丢弃当前会话未发送的附件，避免带着图片却按默认模式发送。
            clearVisionAttachments();
            setVisionHint(null);
        }
    }, [visionEnabled, updateSessionControls, clearVisionAttachments]);

    const handleVisionPaste = useCallback(async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const files = collectClipboardImageFiles(e.clipboardData);
        if (files.length === 0) return;
        if (!visionEnabled) {
            // 默认模式：完全保留原粘贴行为，只给一次轻量提示。
            showVisionHint('检测到剪贴板中的图片：请先开启视觉理解，再粘贴图片');
            return;
        }
        // 阻止默认粘贴，避免图片文件名/占位文本落进输入框。
        e.preventDefault();
        const epoch = visionStagingEpochRef.current;
        const runStaging = async () => {
            if (visionStagingEpochRef.current !== epoch) return;
            try {
                const knownHashes = new Set(
                    visionAttachmentsRef.current
                        .map(attachment => attachment.contentHash)
                        .filter((hash): hash is string => Boolean(hash)),
                );
                const staged = await stageClipboardImages(sessionId, files, knownHashes);
                if (visionStagingEpochRef.current !== epoch) {
                    // 关闭视觉/清空/卸载后迟到的结果：释放预览 URL，禁止回填 chips。
                    for (const attachment of staged) releaseAttachmentPreview(attachment);
                    return;
                }
                if (staged.length > 0) {
                    // runStaging 串行执行，直接基于 ref 同步合并，避免延迟执行的 updater 在清空后回填。
                    const merged = mergeAttachments(visionAttachmentsRef.current, staged);
                    visionAttachmentsRef.current = merged;
                    setVisionAttachments(merged);
                }
            } catch (error) {
                if (visionStagingEpochRef.current !== epoch) return;
                showVisionHint(`图片添加失败：${error instanceof Error ? error.message : String(error)}`);
            }
        };
        // 每次粘贴都进入 FIFO；重复内容由字节指纹去重，不再丢弃暂存期间的新图片。
        stagingCountRef.current += 1;
        setIsStagingImages(true);
        const queued = stagingQueueRef.current.then(runStaging, runStaging);
        stagingQueueRef.current = queued;
        try {
            await queued;
        } finally {
            // 旧代际任务不得递减新一轮粘贴的计数或错误清除 loading。
            if (visionStagingEpochRef.current === epoch) {
                stagingCountRef.current = Math.max(0, stagingCountRef.current - 1);
                setIsStagingImages(stagingCountRef.current > 0);
            }
        }
    }, [sessionId, showVisionHint, visionEnabled]);

    const handleRemoveVisionAttachment = useCallback((attachmentId: string) => {
        const target = visionAttachmentsRef.current.find(attachment => attachment.attachmentId === attachmentId);
        if (target) releaseAttachmentPreview(target);
        setVisionAttachments(prev => {
            const next = removeAttachment(prev, attachmentId);
            visionAttachmentsRef.current = next;
            return next;
        });
    }, []);

    const [instructHistory, setInstructHistory] = useState<InstructHistoryEntry[]>([]);
    const [historyIndex, setHistoryIndex] = useState<number>(-1);
    const [tempInput, setTempInput] = useState<string>('');

    // 输入历史严格按会话隔离；每项包含文本和可选附件引用，不保存 base64/Blob URL。
    const historyStorageKey = instructHistoryStorageKey(sessionId);

    const fetchInstructHistory = useCallback(async () => {
        if (!workspaceRoot) return;
        try {
            const raw = historyStorageKey ? localStorage.getItem(historyStorageKey) : null;
            const parsed = raw ? JSON.parse(raw) : [];
            setInstructHistory(normalizeInstructHistory(parsed));
        } catch {
            setInstructHistory([]);
        }
    }, [workspaceRoot, historyStorageKey]);

    // 存储顺序：[最新, ..., 最旧]，与 ArrowUp 从 index 0 开始匹配。
    const saveLocalInstruct = useCallback((content: string, imageAttachments: VisionAttachmentRef[] = []) => {
        const normalizedContent = content.trim();
        if (!historyStorageKey || (!normalizedContent && imageAttachments.length === 0)) return;
        try {
            const entry: InstructHistoryEntry = {
                content: normalizedContent,
                ...(imageAttachments.length > 0 ? {
                    imageAttachments: imageAttachments.map(attachment => ({
                        attachmentId: attachment.attachmentId,
                        name: attachment.name,
                        size: attachment.size || 0,
                    })),
                } : {}),
            };
            const existing = normalizeInstructHistory(JSON.parse(localStorage.getItem(historyStorageKey) || '[]'));
            if (existing.length > 0 && instructHistoryEntryKey(existing[0]) === instructHistoryEntryKey(entry)) return;
            const updated = [entry, ...existing].slice(0, 50);
            localStorage.setItem(historyStorageKey, JSON.stringify(updated));
        } catch { /* ignore */ }
    }, [historyStorageKey]);

    const handleVisionSend = useCallback(async (e?: React.FormEvent) => {
        e?.preventDefault();
        if (isStagingImages) return;
        const refs = toAttachmentRefs(visionAttachments);
        if (!input.trim() && refs.length === 0) return;
        await handleSubmit(e, refs, {
            // 请求被 append 接受后才写入历史并清空 chips；使用发送时的原始附件引用，
            // 不依赖后续为 UI 展示而剥离 imageAttachments 的消息对象。
            onAccepted: () => {
                saveLocalInstruct(input, refs);
                void fetchInstructHistory();
                clearVisionAttachments();
                setVisionHint(null);
            },
        });
    }, [
        handleSubmit,
        input,
        isStagingImages,
        visionAttachments,
        clearVisionAttachments,
        saveLocalInstruct,
        fetchInstructHistory,
    ]);

    useEffect(() => {
        void fetchInstructHistory();
    }, [fetchInstructHistory, messages.length, sessionId]);

    const titledMessageRef = useRef<string | null>(null);
    useEffect(() => {
        const firstUser = messages.find(message => message.role === 'user' && message.content.trim());
        if (!firstUser || titledMessageRef.current === firstUser.id) return;
        titledMessageRef.current = firstUser.id;
        const title = firstUser.content.split('\n')[0].trim().slice(0, 60) || '新会话';
        void (async () => {
            if (isAgentSessionTombstoned(sessionId)) return;
            const local = await getLocalSession(sessionId);
            if (isAgentSessionTombstoned(sessionId)) return;
            const response = await electronBridge.updateAgentSession({ sessionId, title }).catch(() => null);
            if (isAgentSessionTombstoned(sessionId)) return;
            const session = response?.success && response.session ? response.session : (local ? { ...local, title, updatedAt: Date.now() } : null);
            if (session && !isAgentSessionTombstoned(sessionId)) await putSession(session);
            if (!isAgentSessionTombstoned(sessionId)) onTitleChange?.(sessionId, title);
        })();
    }, [messages, sessionId, onTitleChange]);

    const applyHistoryEntry = (entry: InstructHistoryEntry) => {
        setInput(entry.content);
        restoreVisionAttachments(restoreHistoryAttachments(entry));
    };

    // 快捷键支持：Enter 发送，Shift+Enter 换行，上/下箭头滚动历史记录（含附件）。
    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            setHistoryIndex(-1);
            setTempInput('');
            void handleVisionSend(e as any);
        } else if (e.key === 'ArrowUp') {
            // 对于单行文本随时允许翻阅历史；对于多行文本，仅当光标位于最初始位置时允许翻阅
            const isFirstLine = !e.currentTarget.value.includes('\n') || e.currentTarget.selectionStart === 0;
            if (isFirstLine && instructHistory.length > 0) {
                e.preventDefault();
                const nextIndex = historyIndex + 1;
                if (nextIndex < instructHistory.length) {
                    if (historyIndex === -1) {
                        setTempInput(input);
                        tempVisionAttachmentsRef.current = visionAttachmentsRef.current;
                    }
                    setHistoryIndex(nextIndex);
                    applyHistoryEntry(instructHistory[nextIndex]);
                }
            }
        } else if (e.key === 'ArrowDown') {
            if (historyIndex > -1) {
                e.preventDefault();
                const nextIndex = historyIndex - 1;
                setHistoryIndex(nextIndex);
                if (nextIndex === -1) {
                    const draftAttachments = tempVisionAttachmentsRef.current;
                    tempVisionAttachmentsRef.current = [];
                    setInput(tempInput);
                    restoreVisionAttachments(draftAttachments);
                } else {
                    applyHistoryEntry(instructHistory[nextIndex]);
                }
            }
        }
    };

    const customHandleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        if (historyIndex !== -1) {
            tempVisionAttachmentsRef.current.forEach(releaseAttachmentPreview);
            tempVisionAttachmentsRef.current = [];
            setHistoryIndex(-1);
        }
        handleInputChange(e);
    };

    // 获取当前正在进行的 Stage 状态
    const currentStage = useMemo(() => {
        if (!isLoading) return null;
        const stages = data.filter(d => d.type === 'stage');
        return stages.length > 0 ? stages[stages.length - 1].message : null;
    }, [data, isLoading]);

    const numberFormatter = useMemo(() => new Intl.NumberFormat('zh-CN'), []);

    const formatProgressCount = useCallback((value: number) => {
        return numberFormatter.format(Math.max(0, Math.floor(value || 0)));
    }, [numberFormatter]);

    const getProgressLabel = useCallback((progress: StreamProgress | null) => {
        if (!progress) return null;
        if (progress.channel === 'tool_arguments') {
            return progress.toolName ? `工具参数 ${progress.toolName}` : '工具参数';
        }
        if (progress.channel === 'reasoning') return '推理文本';
        if (progress.channel === 'content') return '回复正文';
        return '模型输出';
    }, []);

    const currentProgressLabel = useMemo(() => getProgressLabel(streamProgress), [getProgressLabel, streamProgress]);

    const activeProviderConfig = useMemo(() => {
        return settings?.providers?.find(p => p.id === provider) || settings?.providers?.[0];
    }, [settings, provider]);

    const isConfigReady = useMemo(() => {
        if (!activeProviderConfig) return false;
        const hasModel = !!activeProviderConfig.modelId?.trim();
        const hasBaseURL = !!activeProviderConfig.baseURL?.trim();
        const hasApiKey = !!activeProviderConfig.apiKey?.trim();
        return hasModel && hasBaseURL && hasApiKey;
    }, [activeProviderConfig]);
    const thinkingEnabled = activeProviderConfig?.enableThinking !== false;

    // ── Virtuoso 虚拟滚动：用户手势标记 + 滚动后校验自愈 ──
    // userScrolledUpRef 仅由**用户真实手势**（wheel / touch / 滚动条拖动）触发的
    // scroll 事件更新；程序化 scrollToIndex 与布局抖动产生的 scroll 事件不携带手势
    // 标记 → 永不污染用户意图。彻底取代「一次性 programmaticScrollRef」方案，
    // 根除其被第三方 scroll 事件（TodoList 高度变化 / followOutput / Virtuoso 内部
    // 重测）冒名消费后导致永久卡死的竞态。
    const virtuosoRef = useRef<React.ComponentRef<typeof Virtuoso>>(null);
    const userScrolledUpRef = useRef<boolean>(false);
    const scrollerElementRef = useRef<HTMLDivElement | null>(null);
    // 用户真实手势标记：最近是否发生过 wheel / touchmove / pointerdown（滚动条拖动）
    const userGestureRef = useRef<boolean>(false);
    // 最近一次用户手势的时间戳：用于自愈校验判断「跟随期间用户是否又操作过」
    const lastGestureTimeRef = useRef<number>(-1);
    const userGestureTimerRef = useRef<number | null>(null);
    // 代际标记：使过期的自愈校验 rAF 链失效，避免与新一轮跟随冲突
    const followGenerationRef = useRef<number>(0);
    const lastMessagesSnapshotRef = useRef<Message[]>(messages);
    // 节流后的跟随排期：避免每个流式 chunk 都触发一次 scrollToIndex
    const pendingFollowTimerRef = useRef<number | null>(null);
    const lastFollowAtRef = useRef<number>(0);
    // 节流后的跟随回调可能晚于最新一次渲染执行，用 ref 读取最新消息数，
    // 避免排期回调持有过期的 messages.length（滚动到倒数第二条消息）。
    const messagesLengthRef = useRef<number>(messages.length);

    const normalizeExternalHref = useCallback((href?: string) => {
        const raw = String(href || '').trim();
        if (!raw) return '#';
        if (/^(https?:|mailto:|tel:)/i.test(raw)) return raw;
        if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('#')) return raw;
        return '#';
    }, []);

    const renderExternalLink = useCallback(({ href, children }: { href?: string; children: React.ReactNode }) => (
        <a
            href={normalizeExternalHref(href)}
            target='_blank'
            rel='noopener noreferrer nofollow'
            className='text-emerald-300/90 underline decoration-emerald-500/40 hover:decoration-emerald-300/80 transition-colors'
        >
            {children}
        </a>
    ), [normalizeExternalHref]);

    const markdownComponentsWithCode = useMemo(() => ({
        a: ({ href, children }: any) => renderExternalLink({ href, children }),
        code({ inline, className, children, ...props }: any) {
            const match = /language-(\w+)/.exec(className || '');
            return !inline && match ? (
                <LazySyntaxHighlighter
                    language={match[1]}
                    PreTag='div'
                    className='rounded border border-white/10 !bg-black/40 my-1 !p-1.5 !text-[8pt] font-mono'
                    codeTagProps={{ style: { lineHeight: '1.0', display: 'block' } }}
                    customStyle={{ lineHeight: '1.0' }}
                    {...props}
                >
                    {String(children).replace(/\n$/, '')}
                </LazySyntaxHighlighter>
            ) : (
                <code className='bg-white/10 px-1 py-0.5 rounded text-emerald-400 font-mono text-[8pt]' {...props}>{children}</code>
            );
        }
    }), [renderExternalLink]);

    const markdownComponentsTextOnly = useMemo(() => ({
        a: ({ href, children }: any) => renderExternalLink({ href, children })
    }), [renderExternalLink]);

    const toggleThinkingExpanded = useCallback(() => {
        setIsThinkingExpanded(prev => !prev);
    }, []);

    // ── Virtuoso 自动滚动：滚动后校验 + 自愈（方案 A） ──
    // 设计要点：
    // 1. 用户意图标记 userScrolledUpRef 仅由真实手势（wheel/touch/滚动条拖动）
    //    触发的 scroll 事件更新；程序化 scrollToIndex 与布局抖动永不污染它。
    // 2. 每次跟随后在后续帧重新同步校验是否真正到达底部；未到位且期间无新的
    //    用户手势时有限重试（自愈）——即使某次滚动落点偏短也会在下一帧恢复，
    //    不会永久卡死。
    // 3. 决策时用「同步判定」兜底：若用户当前实际就在底部附近，即便手势窗口期
    //    内误置了标记，也视为未滚离并继续跟随。
    const markUserGesture = useCallback(() => {
        userGestureRef.current = true;
        lastGestureTimeRef.current = Date.now();
        if (userGestureTimerRef.current !== null) {
            window.clearTimeout(userGestureTimerRef.current);
        }
        userGestureTimerRef.current = window.setTimeout(() => {
            userGestureRef.current = false;
            userGestureTimerRef.current = null;
        }, USER_GESTURE_WINDOW_MS);
    }, []);

    const followToBottom = useCallback((attempt: number = 0) => {
        const virtuoso = virtuosoRef.current;
        if (!virtuoso) return;

        // 记录发起跟随时的用户手势时间：自愈重试仅当期间没有新的用户手势时进行
        const gestureTimeAtFollow = lastGestureTimeRef.current;
        // 本次跟随的代际：使此前过期的自愈校验链失效
        const generation = ++followGenerationRef.current;
        lastFollowAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
        userScrolledUpRef.current = false;

        virtuoso.scrollToIndex({
            index: Math.max(0, messagesLengthRef.current - 1),
            align: 'end',
            behavior: 'auto',
        });

        // 滚动后校验 + 自愈：等浏览器完成 Layout→Paint 后确认是否真正到底
        if (attempt >= MAX_FOLLOW_ATTEMPTS) return;
        requestAnimationFrame(() => {
            if (followGenerationRef.current !== generation) return;
            requestAnimationFrame(() => {
                if (followGenerationRef.current !== generation) return;
                const el = scrollerElementRef.current;
                if (!el) return;
                const threshold = Math.max(5, el.clientHeight * 0.05);
                const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - threshold;
                // 跟随期间用户又进行了真实操作（滚动离开）→ 停止自愈，尊重用户意图
                if (lastGestureTimeRef.current > gestureTimeAtFollow) return;
                if (!atBottom) {
                    followToBottom(attempt + 1);
                }
            });
        });
        // 使用 messagesLengthRef 读取最新消息数，回调本身保持稳定，
        // 避免每次新增消息都重建跟随回调并触发依赖它的 effect 重跑。
    }, []);

    const cancelPendingFollow = useCallback(() => {
        if (pendingFollowTimerRef.current !== null) {
            window.clearTimeout(pendingFollowTimerRef.current);
            pendingFollowTimerRef.current = null;
        }
    }, []);

    // 节流排期：高频流式提交期间只在间隔窗口到期后跟随一次，
    // 而不是每次 messages 引用变化都触发 Virtuoso 重测 + 滚动。
    const scheduleFollowToBottom = useCallback(() => {
        if (pendingFollowTimerRef.current !== null) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const wait = Math.max(0, FOLLOW_MIN_INTERVAL_MS - (now - lastFollowAtRef.current));
        pendingFollowTimerRef.current = window.setTimeout(() => {
            pendingFollowTimerRef.current = null;
            if (userScrolledUpRef.current) return;
            // 第一帧：等浏览器完成当前帧的 Style/Layout
            requestAnimationFrame(() => {
                // 第二帧：确保 Paint 也完成，Virtuoso 内部尺寸测量为最新值
                requestAnimationFrame(() => {
                    if (userScrolledUpRef.current) return;
                    followToBottom(0);
                });
            });
        }, wait);
    }, [followToBottom]);

    useEffect(() => {
        if (messages.length === 0) return;

        // 用 messages 数组引用变化检测任何内容增长（而非仅 content 字段），
        // 覆盖 text delta、reasoning delta、tool annotation、error、新消息等所有路径。
        const prev = lastMessagesSnapshotRef.current;
        if (prev === messages) return;
        lastMessagesSnapshotRef.current = messages;
        messagesLengthRef.current = messages.length;

        // 同步判定（不信任异步 scroll 事件）：若用户当前实际就在底部附近，
        // 即便 userScrolledUpRef 因手势窗口期被误置，也视为未滚离并继续跟随。
        const el = scrollerElementRef.current;
        if (el) {
            const threshold = Math.max(5, el.clientHeight * 0.05);
            const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - threshold;
            if (atBottom) {
                userScrolledUpRef.current = false;
            }
        }
        if (userScrolledUpRef.current) {
            // 用户主动滚离 → 取消排期中的跟随
            cancelPendingFollow();
            return;
        }

        scheduleFollowToBottom();
    }, [messages, followToBottom, cancelPendingFollow, scheduleFollowToBottom]);

    // 卸载时清理手势/跟随定时器并失效所有未完成的自愈校验链
    useEffect(() => {
        return () => {
            if (userGestureTimerRef.current !== null) {
                window.clearTimeout(userGestureTimerRef.current);
                userGestureTimerRef.current = null;
            }
            if (pendingFollowTimerRef.current !== null) {
                window.clearTimeout(pendingFollowTimerRef.current);
                pendingFollowTimerRef.current = null;
            }
            followGenerationRef.current++;
        };
    }, []);

    // 流式结束：重置快照与用户滚离标记，为下一轮对话准备；
    // 并在用户当前未主动操作时补一次跟随，确保最终答复可见。
    // （修复：模型已生成最终答复，但视图停留在工具调用区域的「断流假象」）
    useEffect(() => {
        if (isLoading) return;
        lastMessagesSnapshotRef.current = messages;
        userScrolledUpRef.current = false;
        const idleMs = lastGestureTimeRef.current < 0
            ? Infinity
            : Date.now() - lastGestureTimeRef.current;
        if (messages.length > 0 && idleMs > 800) {
            cancelPendingFollow();
            followToBottom(0);
        }
    }, [isLoading, messages.length, followToBottom, cancelPendingFollow]);

    useEffect(() => {
        return () => {
            if (copyResetTimerRef.current) {
                window.clearTimeout(copyResetTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        if (!isProviderMenuOpen) return;

        const handlePointerDown = (event: MouseEvent) => {
            if (!providerMenuRef.current?.contains(event.target as Node)) {
                setIsProviderMenuOpen(false);
            }
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setIsProviderMenuOpen(false);
            }
        };

        window.addEventListener('mousedown', handlePointerDown);
        window.addEventListener('keydown', handleKeyDown);

        return () => {
            window.removeEventListener('mousedown', handlePointerDown);
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [isProviderMenuOpen]);

    const getWaterfallParts = (m: Message): MessagePart[] => {
        if (m.parts && m.parts.length > 0) return m.parts;
        return [];
    };

    const formatTimestamp = (timestamp?: number): string => {
        if (!timestamp) return 'N/A';
        try {
            return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
        } catch {
            return String(timestamp);
        }
    };

    const stringifyPayload = (value: unknown): string => {
        if (value === undefined) return 'undefined';
        if (typeof value === 'string') return value;
        try {
            return JSON.stringify(value, null, 2);
        } catch {
            return String(value);
        }
    };

    const formatMessagePart = (part: MessagePart): string => {
        switch (part.type) {
            case 'reasoning':
                return part.content ? `[REASONING]\n${part.content}` : '';
            case 'text':
                return part.content || '';
            case 'stage':
                return part.content ? `[STAGE]\n${part.content}` : '';
            case 'annotation': {
                const toolName = part.params?.toolName || 'unknown-tool';
                if (part.method === 'tool/call') {
                    return `[TOOL_CALL] ${toolName}\nARGS:\n${stringifyPayload(part.params?.args ?? {})}`;
                }
                if (part.method === 'tool/result') {
                    const hasError = !!part.params?.error || part.params?.result?.status === 'error';
                    const statusText = hasError ? 'ERROR' : 'OK';
                    const payload = hasError
                        ? (part.params?.error || part.params?.result || part.content)
                        : (part.params?.result ?? part.content);
                    return `[TOOL_RESULT:${statusText}] ${toolName}\n${stringifyPayload(payload)}`;
                }
                if (part.method === 'tool/error') {
                    return `[TOOL_RESULT:ERROR] ${toolName}\n${stringifyPayload(part.params?.error || part.content)}`;
                }
                return `[ANNOTATION:${part.method || 'unknown'}]\n${stringifyPayload(part.params ?? part.content)}`;
            }
            case 'error':
                return `[ERROR]\n${part.content || 'Unknown error'}`;
            case 'notice':
                return `[NOTICE:${part.method || 'notice'}]\n${part.content || ''}`;
            case 'meta':
                return `[META]\n${stringifyPayload(part.params ?? part.content)}`;
            default:
                return part.content || '';
        }
    };

    const setCopyFeedbackState = (status: 'success' | 'error', message: string) => {
        setCopyState(status);
        setCopyFeedback(message);
        if (copyResetTimerRef.current) {
            window.clearTimeout(copyResetTimerRef.current);
        }
        copyResetTimerRef.current = window.setTimeout(() => {
            setCopyState('idle');
            setCopyFeedback('');
        }, 2800);
    };

    const copyTextFallback = (text: string): boolean => {
        const previousActive = document.activeElement;
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        textarea.style.pointerEvents = 'none';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        const copied = document.execCommand('copy');
        document.body.removeChild(textarea);
        // 还原焦点到主输入框（避免副文本域移除后焦点丢失到 body）
        if (previousActive === textareaRef.current || document.activeElement === document.body) {
            textareaRef.current?.focus();
        }
        return copied;
    };

    const buildSessionTranscript = (exportedMessages: readonly (Message | ChatMessage)[]): string => {
        const hasTruncation = exportedMessages.some(message => /前端已(?:截断|停止追加)显示/.test(message.content || '')
            || (message.parts || []).some(part => /前端已(?:截断|停止追加)显示/.test(part.content || '') || JSON.stringify(part.params || {}).includes('"hidden":true')));
        const header = [
            '# Session Transcript',
            `ExportedAt: ${formatTimestamp(Date.now())}`,
            `SessionId: ${sessionId}`,
            `WorkspaceRoot: ${workspaceRoot || 'N/A'}`,
            `Provider: ${activeProviderConfig?.name || provider || 'N/A'}`,
            `Model: ${model || activeProviderConfig?.modelId || 'N/A'}`,
            `MessageCount: ${exportedMessages.length}`,
            'Source: IndexedDB 全量分页读取（不是内存最近 80 条）',
            hasTruncation ? 'ExportNotice: 部分内容此前已因前端安全上限被截断或隐藏，本导出无法恢复这些原始内容。' : '',
            '',
        ].filter((line, index) => line || index === 0 || index > 6).join('\n');

        const blocks = exportedMessages.map((message, index) => {
            const roleLabel = message.role === 'user' ? 'USER' : 'ASSISTANT';
            const parts = getWaterfallParts(message as Message);
            const partText = parts.map(formatMessagePart).filter(Boolean).join('\n\n').trim();
            const fallbackText = (message.content || '').trim();
            const body = partText || fallbackText || '(empty)';
            const traceLine = message.traceId ? `TraceId: ${message.traceId}` : '';

            return [
                `## ${index + 1}. ${roleLabel}`,
                `Timestamp: ${formatTimestamp(message.timestamp)}`,
                traceLine,
                '',
                body,
            ].filter(Boolean).join('\n');
        });

        return `${header}${blocks.join('\n\n')}`;
    };

    const handleCopySession = async () => {
        const exportedMessages = await loadAllSessionChatHistory(sessionId).catch(() => []);
        if (exportedMessages.length === 0) {
            setCopyFeedbackState('error', '当前无可复制会话');
            return;
        }
        const transcript = buildSessionTranscript(exportedMessages);

        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(transcript);
            } else {
                const copied = copyTextFallback(transcript);
                if (!copied) throw new Error('clipboard fallback failed');
            }
            setCopyFeedbackState('success', `已复制完整会话（${exportedMessages.length}条）`);
        } catch (error) {
            console.error('Failed to copy session transcript:', error);
            setCopyFeedbackState('error', '复制失败，请检查浏览器剪贴板权限');
        }
    };

    // 清空历史会话（自定义弹窗确认，替代原生 window.confirm：
    // Electron 中原生对话框关闭后会破坏窗口键盘焦点，导致输入框长时间无法聚焦）
    const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
    const [isClearing, setIsClearing] = useState(false);

    const handleClearHistory = useCallback(() => {
        if (isClearing)
            return;
        setIsClearConfirmOpen(true);
    }, [isClearing]);

    const confirmClearHistory = useCallback(async () => {
        if (isClearing)
            return;
        setIsClearConfirmOpen(false);
        setIsClearing(true);
        setCopyFeedbackState('success', '正在清空会话…');
        // 清空会话时一并丢弃未发送的图片附件（只清当前会话的组件实例状态）。
        clearVisionAttachments();
        try {
            await clearHistory();
            setCopyFeedbackState('success', '会话已清空');
        } catch (error) {
            setCopyFeedbackState('error', error instanceof Error ? `清空失败：${error.message}` : '清空失败，本地消息已保留');
        } finally {
            setIsClearing(false);
        }
        // 焦点恢复交给 useEffect 声明式处理
    }, [clearHistory, clearVisionAttachments, isClearing]);

    const cancelClearHistory = useCallback(() => {
        setIsClearConfirmOpen(false);
        textareaRef.current?.focus();
    }, []);

    // 清空历史后自动将焦点归还给输入框。
    // 使用 useEffect 而非 requestAnimationFrame：
    //   - useEffect 保证在 React DOM commit 之后执行，ref 处于稳定状态
    //   - 双层 setTimeout 将 focus 推迟到浏览器布局/绘制完成后
    const prevMessageCountRef = useRef(messages.length);
    const focusRestoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
        const wasNonEmpty = prevMessageCountRef.current > 0;
        prevMessageCountRef.current = messages.length;

        if (messages.length === 0 && wasNonEmpty && !isLoading) {
            // 第一层 setTimeout：等 React commit 微任务队列清空
            focusRestoreTimerRef.current = setTimeout(() => {
                // 第二层 setTimeout：确保浏览器布局/绘制完成
                focusRestoreTimerRef.current = setTimeout(() => {
                    textareaRef.current?.focus();
                    focusRestoreTimerRef.current = null;
                }, 0);
            }, 0);
        }

        return () => {
            if (focusRestoreTimerRef.current !== null) {
                clearTimeout(focusRestoreTimerRef.current);
                focusRestoreTimerRef.current = null;
            }
        };
    }, [messages.length, isLoading]);


    // ── Virtuoso item renderer（useCallback 保持引用稳定） ──
    const itemContent = useCallback((index: number, message: Message) => (
        <div className="px-4 py-2">
            <ChatMessageItem
                message={message}
                isLastItem={index === messages.length - 1}
                isLoading={isLoading}
                isThinkingExpanded={isThinkingExpanded}
                onToggleThinking={toggleThinkingExpanded}
                markdownComponentsWithCode={markdownComponentsWithCode}
                markdownComponentsTextOnly={markdownComponentsTextOnly}
            />
        </div>
    ), [messages.length, isLoading, isThinkingExpanded, toggleThinkingExpanded, markdownComponentsWithCode, markdownComponentsTextOnly]);

    const computeMessageKey = useCallback((_: number, item: Message) => item.id, []);

    // ── Virtuoso 自定义 Scroller：原生 scroll + 用户手势监听 ──
    // 接管 Virtuoso 的滚动容器，附加原生 scroll 事件监听器与手势监听器。
    // 仅「最近发生过用户真实手势（wheel/touch/滚动条拖动）」时的 scroll 事件
    // 才更新 userScrolledUpRef；程序化 scrollToIndex 与 TodoList 高度变化等
    // 布局抖动产生的 scroll 事件不携带手势标记 → 永不污染用户意图。
    // 使用 useMemo([]) 确保组件身份永不变，避免 Virtuoso 重挂载滚动容器。
    const Scroller = useMemo(() =>
        React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
            (props, forwardedRef) => {
                const forwardedRefHolder = useRef(forwardedRef);
                forwardedRefHolder.current = forwardedRef;

                const mergedRef = useCallback((el: HTMLDivElement | null) => {
                    scrollerElementRef.current = el;
                    const ref = forwardedRefHolder.current;
                    if (typeof ref === 'function') {
                        ref(el);
                    } else if (ref) {
                        (ref as React.MutableRefObject<HTMLDivElement | null>).current = el;
                    }
                }, []);

                useEffect(() => {
                    const el = scrollerElementRef.current;
                    if (!el) return;
                    const onScroll = () => {
                        // 仅当最近发生**用户真实手势**时才更新用户意图标记；
                        // 程序化 scrollToIndex 与布局抖动产生的 scroll 事件
                        // 不携带手势标记 → 永不污染 userScrolledUpRef。
                        if (!userGestureRef.current) return;
                        // 检测是否离开底部（5% 容差，抗布局抖动）
                        const threshold = Math.max(5, el.clientHeight * 0.05);
                        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - threshold;
                        userScrolledUpRef.current = !atBottom;
                    };
                    el.addEventListener('scroll', onScroll, { passive: true });
                    // 用户手势来源：鼠标滚轮 / 触屏滑动 / 原生滚动条拖动
                    el.addEventListener('wheel', markUserGesture, { passive: true });
                    el.addEventListener('touchmove', markUserGesture, { passive: true });
                    // 仅当按下发生在滚动条区域时才视为滚动意图：正文区域的点击
                    // （工具卡片 / 复制按钮 / 链接等）不得打开手势窗口，否则与布局
                    // 抖动（TodoList 高度变化 / isFinal markdown 转换）产生的非底部
                    // scroll 事件结合，会把用户误标为「已滚离」，导致流结束后的
                    // 最终答复永远不被自动跟随显示。
                    const onPointerDown = (ev: PointerEvent) => {
                        const rect = el.getBoundingClientRect();
                        const onScrollbar = ev.clientX >= rect.right - 26 || ev.clientY >= rect.bottom - 26;
                        if (onScrollbar) markUserGesture();
                    };
                    el.addEventListener('pointerdown', onPointerDown);
                    return () => {
                        el.removeEventListener('scroll', onScroll);
                        el.removeEventListener('wheel', markUserGesture);
                        el.removeEventListener('touchmove', markUserGesture);
                        el.removeEventListener('pointerdown', onPointerDown);
                    };
                }, []);

                return <div {...props} ref={mergedRef} />;
            }
        ),
    []);

    // ── Virtuoso Footer：流式期间显示阶段加载指示器 ──
    const Footer = useCallback(() => {
        if (!isLoading || !currentStage) return null;
        return (
            <div className={'flex items-center gap-3 px-4 py-3 bg-emerald-500/5 border border-emerald-500/10 rounded-lg mx-4 my-2 ' + (!isThinkingExpanded ? 'block' : 'hidden opacity-0')}>
                <div className='relative flex items-center justify-center'>
                    <Loader2 className='w-4 h-4 text-emerald-500 animate-spin' />
                    <div className='absolute inset-0 bg-emerald-500/20 blur-sm rounded-full animate-pulse' />
                </div>
                <div className='flex flex-col gap-0.5'>
                    <span className='text-[9px] font-black text-emerald-500/60 uppercase tracking-[0.2em]'>System Processor</span>
                    <span className='text-[11px] font-medium text-emerald-400 capitalize tracking-tight'>
                        {currentStage}
                        <span className='inline-flex ml-1'>
                            <span className='animate-[bounce_1.4s_infinite]'>.</span>
                            <span className='animate-[bounce_1.4s_infinite_0.2s]'>.</span>
                            <span className='animate-[bounce_1.4s_infinite_0.4s]'>.</span>
                        </span>
                    </span>
                </div>
            </div>
        );
    }, [isLoading, currentStage, isThinkingExpanded]);

    // Virtuoso 的 components 对象若每次渲染都新建，会触发其内部列表重渲染；
    // Scroller / Footer 本身已稳定，这里再把外层对象也固定下来。
    const virtuosoComponents = useMemo(() => ({ Scroller, Footer }), [Scroller, Footer]);

    return (
        <div className='flex flex-col h-full bg-black text-white font-sans'>
             <div className='flex items-center justify-between px-4 pt-px pb-1 border-b border-white/5 bg-black/50 backdrop-blur-md sticky top-0 z-10'>
                <div className='flex items-center gap-2'>
                    <div className='w-2 h-2 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.6)] animate-pulse' />
                    <span title='智能助手'>
                        <Bot className='w-3.5 h-3.5 text-emerald-500' />
                    </span>
                    {isLoading && currentStage && (
                        <div className="flex items-center gap-1.5 ml-2 px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/20">
                            <Loader2 className="w-2.5 h-2.5 text-emerald-500 animate-spin" />
                            <span className="text-[9px] text-emerald-400 font-medium whitespace-nowrap overflow-hidden text-ellipsis max-w-[120px]">
                                {currentStage}
                            </span>
                        </div>
                    )}
                    {isLoading && streamProgress && currentProgressLabel && (
                        <div className="flex items-center gap-1.5 ml-2 px-2 py-0.5 rounded-full bg-cyan-500/10 border border-cyan-400/20">
                            <div className="w-1.5 h-1.5 rounded-full bg-cyan-300/70 animate-pulse" />
                            <span className="text-[9px] text-cyan-200/80 font-medium whitespace-nowrap">
                                已接收 {formatProgressCount(streamProgress.receivedChars)} 字符
                            </span>
                        </div>
                    )}
                </div>
                <div className='flex items-center gap-2'>
                    {messages.length > 0 && (
                        <button
                            onClick={handleCopySession}
                            title='复制整次会话（含推理与工具记录）'
                            className='p-1.5 hover:bg-white/10 rounded-md transition-colors text-white/40 hover:text-emerald-300'
                        >
                            {copyState === 'success'
                                ? <ClipboardCheck className='w-3.5 h-3.5' />
                                : <Copy className='w-3.5 h-3.5' />}
                        </button>
                    )}
                    {isLoading && (
                        <button
                            onClick={stop}
                            title="停止生成"
                            className='p-1.5 hover:bg-white/10 rounded-md transition-colors text-red-500/60 hover:text-red-500'
                        >
                            <Square className='w-3.5 h-3.5 fill-current' />
                        </button>
                    )}
                    {messages.length > 0 && !isLoading && (
                        <button
                            onClick={handleClearHistory}
                            disabled={isClearing}
                            title={isClearing ? '正在清空会话' : '清空历史会话'}
                            className={`p-1.5 rounded-md transition-colors group ${isClearing ? 'text-sky-300/70 cursor-wait' : 'hover:bg-white/10 text-white/40 hover:text-red-400'}`}
                        >
                            {isClearing
                                ? <Loader2 className='w-3.5 h-3.5 animate-spin' />
                                : <Trash2 className='w-3.5 h-3.5 group-hover:animate-bounce' />}
                        </button>
                    )}
                     <button onClick={() => setIsSettingsOpen(true)} className='p-1.5 hover:bg-white/10 rounded-md transition-colors text-white/40 hover:text-white'>
                        <Settings className='w-3.5 h-3.5' />
                    </button>
                    {isClearing ? (
                        <span data-testid='clear-session-status' className='ml-1 text-[9px] font-black tracking-[0.08em] text-sky-300/80'>
                            清空中…
                        </span>
                    ) : copyFeedback && (
                        <span className={`ml-1 text-[9px] font-black tracking-[0.08em] ${copyState === 'success' ? 'text-emerald-400/80' : 'text-red-400/80'}`}>
                            {copyFeedback}
                        </span>
                    )}
                </div>
            </div>


            {/* 虚拟滚动消息列表：仅渲染可视区域内的消息，彻底解决长消息/多轮对话导致的 DOM 膨胀与卡顿 */}
            {messages.length === 0 ? (
                <div className='flex-1 flex flex-col items-center justify-center opacity-20 py-20'>
                    <Box className='w-8 h-8 mb-4 text-emerald-500/50' />
                    <h2 className='text-sm font-light tracking-widest text-white uppercase'>多模型推理式编码助手</h2>
                    <p className='text-[8px] text-white/60 mt-2 uppercase tracking-tighter'>当前节点: {(activeProviderConfig?.name || provider || 'N/A')} / {(model || activeProviderConfig?.modelId || 'N/A')}</p>
                </div>
            ) : (
<Virtuoso
                    ref={virtuosoRef}
                    data={messages}
                    // 用消息 id 作为稳定 key：历史裁剪从头部删条时避免整列表重挂载与滚动跳变。
                    computeItemKey={computeMessageKey}
                    itemContent={itemContent}
                    components={virtuosoComponents}
                    className='flex-1 scrollbar-thin scrollbar-thumb-white/10 scrollbar-track-transparent'
                />
            )}

            {recoveryError && !isRecoveryPromptOpen && (
                <div role='alert' className='mx-3 mb-2 flex items-center gap-2 rounded-lg border border-red-500/20 bg-red-950/30 px-3 py-2 text-[11px] text-red-300'>
                    <AlertCircle className='h-3.5 w-3.5 shrink-0' />
                    <span>{recoveryError}</span>
                </div>
            )}

            <form onSubmit={handleVisionSend} className='px-1.5 pt-1.5 pb-px bg-black border-t border-white/5'>
                {/* 2026.03: 实时 TODO 任务悬浮窗 (已解耦重构) */}
                <div className="mission-pipeline-container">
                    <TodoList sessionId={sessionId} todos={todos} setTodos={setTodos} />
                </div>

                {/* 2026.05: 视觉理解附件 chips（仅视觉模式开启且有暂存图片时渲染） */}
                {visionAttachments.length > 0 && (
                    <div data-testid='vision-attachments' className='max-w-4xl mx-auto mb-1.5 flex flex-wrap items-center gap-1.5 px-1 text-[10px]'>
                        {visionAttachments.map(attachment => (
                            <VisionAttachmentChip
                                key={attachment.attachmentId}
                                attachment={attachment}
                                onRemove={handleRemoveVisionAttachment}
                            />
                        ))}
                    </div>
                )}
                {visionHint && (
                    <div role='status' data-testid='vision-hint' className='max-w-4xl mx-auto mb-1 px-1 text-[10px] text-amber-300/90'>
                        {visionHint}
                    </div>
                )}

                {queueNotice && (
                    <div role='alert' data-testid='agent-queue-notice' className='max-w-4xl mx-auto mb-2 rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200'>
                        {queueNotice}
                    </div>
                )}
                {queuedInstructions.length > 0 && (
                    <section data-testid='agent-instruction-queue' aria-label='待执行指令队列' className='max-w-4xl mx-auto mb-2 rounded-lg border border-sky-500/20 bg-sky-500/5 px-3 py-2'>
                        <div className='flex items-center justify-between gap-3 text-[11px]'>
                            <span className='text-sky-200/90'>后续指令按顺序自动执行 · {queuedInstructions.length}/20</span>
                            <button type='button' onClick={clearQueuedInstructions} className='shrink-0 text-white/40 hover:text-red-300 transition-colors' title='仅清空尚未开始的指令，不影响当前任务'>
                                清空排队
                            </button>
                        </div>
                        <ol className='mt-1.5 max-h-56 space-y-1 overflow-y-auto pr-1 scrollbar-thin scrollbar-thumb-white/10'>
                            {queuedInstructions.map((instruction, index) => (
                                <li key={instruction.id} data-testid='queued-instruction' data-queue-id={instruction.id} className='flex items-center gap-2 text-[11px] text-white/55'>
                                    <span className='shrink-0 text-sky-300/70'>#{index + 1}</span>
                                    {editingQueueId === instruction.id ? (
                                        <div className='flex min-w-0 flex-1 items-start gap-1.5'>
                                            <textarea
                                                autoFocus
                                                data-testid='queued-instruction-editor'
                                                aria-label={`编辑排队指令 ${index + 1}`}
                                                value={editingQueueContent}
                                                onChange={event => setEditingQueueContent(event.target.value)}
                                                onKeyDown={event => {
                                                    if (event.key === 'Escape') {
                                                        event.preventDefault();
                                                        setEditingQueueId(null);
                                                        setEditingQueueContent('');
                                                    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                                                        event.preventDefault();
                                                        handleSaveQueuedInstruction();
                                                    }
                                                }}
                                                className='min-h-14 flex-1 resize-y rounded border border-sky-400/30 bg-black/40 px-2 py-1.5 text-[11px] text-white/80 focus:outline-none focus:border-sky-400/60'
                                            />
                                            <button type='button' disabled={!editingQueueContent.trim()} onClick={handleSaveQueuedInstruction} className='shrink-0 rounded px-2 py-1 text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-30' aria-label='保存排队指令修改' title='保存 (Ctrl+Enter)'>保存</button>
                                            <button type='button' onClick={() => { setEditingQueueId(null); setEditingQueueContent(''); }} className='shrink-0 rounded px-2 py-1 text-white/40 hover:bg-white/5 hover:text-white/70' aria-label='取消排队指令修改' title='取消 (Esc)'>取消</button>
                                        </div>
                                    ) : (
                                        <>
                                            <span className='min-w-0 flex-1 truncate' title={instruction.content}>{instruction.content}</span>
                                            {instruction.imageCount > 0 && (
                                                <span className='shrink-0 rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-200/80'>
                                                    含 {instruction.imageCount} 张图片
                                                </span>
                                            )}
                                            <button type='button' onClick={() => { setEditingQueueId(instruction.id); setEditingQueueContent(instruction.content); }} className='shrink-0 rounded px-1.5 py-0.5 text-white/35 hover:bg-white/5 hover:text-sky-200' aria-label={`修改排队指令 ${index + 1}`} title='修改文字，保留原位置和附件'>修改</button>
                                            <button type='button' onClick={() => handleRemoveQueuedInstruction(instruction.id)} className='flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-white/35 hover:bg-red-500/10 hover:text-red-300' aria-label={`删除排队指令 ${index + 1}`} title='仅删除此待执行指令，不影响当前任务'><Trash2 className='h-3 w-3' />删除</button>
                                        </>
                                    )}
                                </li>
                            ))}
                        </ol>
                    </section>
                )}

                <div className='agent-composer max-w-4xl mx-auto relative group'>
                    <div className='relative w-full bg-white/5 border border-white/10 rounded-xl transition-all focus-within:ring-1 focus-within:ring-emerald-500/20 focus-within:border-emerald-500/40'>
                        <textarea
                            ref={textareaRef}
                            data-testid="agent-chat-input"
                            value={input}
                            onChange={customHandleInputChange}
                            onKeyDown={handleKeyDown}
                            onPaste={handleVisionPaste}
                            placeholder={isConfigReady ? (visionEnabled ? `${activeProviderConfig?.name || provider} 正在待命... 视觉理解已开启，可直接粘贴图片` : `${activeProviderConfig?.name || provider} 正在待命...`) : '请先在设置中补全 API Key / Base URL / Model'}
                            className='w-full bg-transparent border-0 rounded-xl px-4 py-2.5 pr-24 focus:outline-none transition-all resize-none h-24 text-[12px] leading-relaxed text-white placeholder:text-white/20'
                        />
                        <div className='absolute right-2 bottom-2 flex items-center gap-2'>
                            {isStagingImages && <Loader2 className='w-3.5 h-3.5 animate-spin text-sky-300/70' />}
                            {isLoading && (
                                <button type='button' onClick={stop} title={queuedInstructions.length > 0 ? '停止当前指令并自动继续下一条' : '停止生成'} className='p-2 hover:bg-white/10 rounded-lg text-white/40 hover:text-red-400 transition-all'>
                                    <Square className='w-4 h-4 fill-current' />
                                </button>
                            )}
                            <button type='submit' disabled={!isConfigReady || isStagingImages || (!input.trim() && visionAttachments.length === 0)} title={isLoading ? '加入排队，前一条完成后自动执行' : '发送消息'} className='p-2 bg-emerald-600 hover:bg-emerald-500 disabled:bg-white/5 disabled:text-white/10 rounded-lg text-white transition-all shadow-lg shadow-emerald-900/10'>
                               <Send className='w-4 h-4' />
                            </button>
                        </div>
                    </div>
                    {/* 输入框下方工具条：与输入框共用父容器，不额外左右内缩，保证左右边缘对齐。 */}
                    <div data-testid='agent-chat-toolbar' className='flex flex-wrap items-center gap-2 mt-px px-0 text-[11px]'>
                        <div
                            data-testid='agent-thinking-inline'
                            className='agent-thinking-inline items-center gap-0.5 bg-white/5 border border-white/10 rounded-lg p-0.5'
                            title='思考强度：Default（不发送强度字段，采用模型默认）/ Low（轻量推理，省 Token）/ High（平衡）/ Max（最强推理，适合复杂 Agent 任务；会消耗更多 token）'
                        >
                            <Brain className='w-3 h-3 text-emerald-400/70 ml-1 mr-0.5' />
                            <span className='text-white/30 mr-1'>思考</span>
                            <button
                                type='button'
                                data-testid='agent-thinking-inline-default'
                                disabled={!thinkingEnabled}
                                onClick={() => setReasoningEffort('default')}
                                className={`px-2 py-0.5 rounded-md transition-all disabled:opacity-30 disabled:cursor-not-allowed ${reasoningEffort === 'default' ? 'bg-sky-600/80 text-white shadow-inner' : 'text-white/40 hover:text-white/70'}`}
                            >
                                Default
                            </button>
                            <button
                                type='button'
                                data-testid='agent-thinking-inline-low'
                                disabled={!thinkingEnabled}
                                onClick={() => setReasoningEffort('low')}
                                className={`px-2 py-0.5 rounded-md transition-all disabled:opacity-30 disabled:cursor-not-allowed ${reasoningEffort === 'low' ? 'bg-amber-600/80 text-white shadow-inner' : 'text-white/40 hover:text-white/70'}`}
                            >
                                Low
                            </button>
                            <button
                                type='button'
                                data-testid='agent-thinking-inline-high'
                                disabled={!thinkingEnabled}
                                onClick={() => setReasoningEffort('high')}
                                className={`px-2 py-0.5 rounded-md transition-all disabled:opacity-30 disabled:cursor-not-allowed ${reasoningEffort === 'high' ? 'bg-emerald-600/80 text-white shadow-inner' : 'text-white/40 hover:text-white/70'}`}
                            >
                                High
                            </button>
                            <button
                                type='button'
                                data-testid='agent-thinking-inline-max'
                                disabled={!thinkingEnabled}
                                onClick={() => setReasoningEffort('max')}
                                className={`px-2 py-0.5 rounded-md transition-all disabled:opacity-30 disabled:cursor-not-allowed ${reasoningEffort === 'max' ? 'bg-fuchsia-600/80 text-white shadow-inner' : 'text-white/40 hover:text-white/70'}`}
                            >
                                Max
                            </button>
                        </div>
                        <div
                            ref={thinkingMenuRef}
                            data-testid='agent-thinking-collapse'
                            className='agent-thinking-collapse'
                        >
                            <button
                                type='button'
                                data-testid='agent-thinking-compact-toggle'
                                disabled={!thinkingEnabled}
                                aria-haspopup='menu'
                                aria-expanded={isThinkingMenuOpen}
                                onClick={() => setIsThinkingMenuOpen(prev => !prev)}
                                title={`思考强度（当前：${REASONING_EFFORT_LABELS[reasoningEffort]}）。点击展开纵向菜单选择档位。`}
                                className='inline-flex items-center gap-1 bg-white/5 border border-white/10 rounded-lg px-2 py-1 text-white/70 transition-all hover:text-white hover:bg-white/[0.08] disabled:opacity-30 disabled:cursor-not-allowed'
                            >
                                <Brain className='w-3 h-3 text-emerald-400/70' />
                                <span>思考</span>
                                <span className={reasoningEffort === 'default' ? 'text-sky-300' : reasoningEffort === 'low' ? 'text-amber-300' : reasoningEffort === 'high' ? 'text-emerald-300' : 'text-fuchsia-300'}>
                                    {REASONING_EFFORT_LABELS[reasoningEffort]}
                                </span>
                                <ChevronDown className={`w-3 h-3 text-white/40 transition-transform duration-200 ${isThinkingMenuOpen ? 'rotate-180' : ''}`} />
                            </button>
                            {isThinkingMenuOpen && (
                                <div
                                    role='menu'
                                    aria-label='思考强度'
                                    data-testid='agent-thinking-menu'
                                    className='absolute bottom-full left-0 z-50 mb-2 w-44 overflow-hidden rounded-xl border border-white/10 bg-[#0b0b0b] shadow-[0_16px_60px_rgba(0,0,0,0.75)] backdrop-blur-xl'
                                >
                                    <div className='flex flex-col py-1'>
                                        {(Object.keys(REASONING_EFFORT_LABELS) as ReasoningEffortValue[]).map((value) => (
                                            <button
                                                key={value}
                                                type='button'
                                                role='menuitemradio'
                                                aria-checked={reasoningEffort === value}
                                                data-testid={`agent-thinking-menu-${value}`}
                                                onClick={() => {
                                                    setReasoningEffort(value);
                                                    setIsThinkingMenuOpen(false);
                                                }}
                                                className={`flex w-full items-center justify-between px-3 py-2 text-left text-[11px] transition-colors ${reasoningEffort === value ? 'bg-white/[0.08] text-white' : 'text-white/70 hover:bg-white/[0.06] hover:text-white'}`}
                                            >
                                                <span>{REASONING_EFFORT_LABELS[value]}</span>
                                                <span className='text-[10px] text-white/40'>
                                                    {reasoningEffort === value ? '当前' : ''}
                                                </span>
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )}
                        </div>
                        {/* 2026.05: 视觉理解开关（严格位于思考强度之后、模型选择器之前） */}
                        <button
                            type='button'
                            data-testid='vision-toggle'
                            aria-pressed={visionEnabled}
                            onClick={toggleVision}
                            title={visionEnabled
                                ? '视觉理解已开启：输入框内直接粘贴图片即可随指令一起发送（仅影响视觉能力）。点击关闭。'
                                : '视觉理解默认关闭。开启后可在输入框粘贴图片，让模型理解截图/图片内容。'}
                            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 transition-all ${visionEnabled ? 'bg-sky-600/70 border-sky-400/40 text-white shadow-inner' : 'bg-white/5 border-white/10 text-white/40 hover:text-white/70 hover:bg-white/[0.08]'}`}
                        >
                            <ImageIcon className={`w-3 h-3 ${visionEnabled ? 'text-white' : 'text-sky-400/70'}`} />
                            <span>视觉理解</span>
                            <span className={visionEnabled ? 'text-white/80' : 'text-white/25'}>{visionEnabled ? '开' : '关'}</span>
                        </button>
                        {settings?.providers && settings.providers.length > 0 && (
                            <div ref={providerMenuRef} data-testid='agent-provider-selector' className='relative min-w-[220px] max-w-[320px]'>
                                <button
                                    type='button'
                                    onClick={() => setIsProviderMenuOpen((prev) => !prev)}
                                    aria-haspopup='listbox'
                                    aria-expanded={isProviderMenuOpen}
                                    title='切换当前对话使用的模型节点'
                                    className='w-full flex items-center justify-between gap-3 bg-white/5 border border-white/10 rounded-lg py-1.5 pl-3 pr-3 text-[11px] text-white/85 outline-none focus:border-[#0088ff]/50 transition-all font-medium hover:bg-white/[0.08]'
                                >
                                    <span className='truncate'>
                                        {(settings.providers.find((item) => item.id === provider)?.name || provider)} / {model || settings.providers.find((item) => item.id === provider)?.modelId}
                                    </span>
                                    <ChevronDown className={`w-3.5 h-3.5 text-white/40 transition-transform duration-200 ${isProviderMenuOpen ? 'rotate-180' : ''}`} />
                                </button>

                                {isProviderMenuOpen && (
                                    <div
                                        role='listbox'
                                        className='absolute bottom-full left-0 z-50 mb-2 w-full overflow-hidden rounded-xl border border-white/10 bg-[#0b0b0b] shadow-[0_16px_60px_rgba(0,0,0,0.75)] backdrop-blur-xl'
                                    >
                                        <div className='max-h-72 overflow-y-auto py-1 custom-scrollbar'>
                                            {settings.providers.map((item) => {
                                                const isActive = item.id === provider;
                                                return (
                                                    <button
                                                        key={item.id}
                                                        type='button'
                                                        role='option'
                                                        aria-selected={isActive}
                                                        onClick={() => {
                                                            updateSessionControls({ provider: item.id, model: item.modelId });
                                                            setIsProviderMenuOpen(false);
                                                        }}
                                                        className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-[11px] transition-colors ${isActive ? 'bg-[#0088ff]/15 text-white' : 'text-white/80 hover:bg-white/[0.08] hover:text-white'}`}
                                                    >
                                                        <span className='min-w-0 truncate'>
                                                            {(item.name || item.id)}
                                                        </span>
                                                        <span className='min-w-0 max-w-[55%] truncate font-mono text-[10px] text-white/35'>
                                                            {item.modelId}
                                                        </span>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </form>

            <SettingsModal isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} />

            {isRecoveryPromptOpen && pendingRecovery && (
                <div className='fixed inset-0 z-[60] flex items-center justify-center bg-black/70 backdrop-blur-sm'>
                    <div
                        role='alertdialog'
                        aria-modal='true'
                        aria-labelledby='agent-recovery-title'
                        className='w-[400px] max-w-[90vw] rounded-xl border border-amber-500/20 bg-[#0b0b0b] p-5 shadow-[0_16px_60px_rgba(0,0,0,0.75)]'
                    >
                        <div id='agent-recovery-title' className='mb-3 flex items-center gap-2'>
                            <AlertCircle className='h-4 w-4 text-amber-400' />
                            <span className='text-xs font-bold text-white/90'>恢复上次未完成的对话？</span>
                        </div>
                        <p className='mb-3 text-[11px] leading-relaxed text-white/60'>
                            检测到上次程序未正常退出，且最近的模型请求上下文通过了 CRC 校验。继续将重放该请求并恢复 Agent 执行流程。
                        </p>
                        <div className='mb-4 space-y-1 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[10px] text-white/50'>
                            <div>请求：request-{pendingRecovery.requestIndex}.json</div>
                            <div>阶段：{pendingRecovery.agentStage}　模型：{pendingRecovery.modelId}</div>
                            <div>时间：{new Date(pendingRecovery.timestamp).toLocaleString()}</div>
                        </div>
                        {recoveryError && (
                            <p role='alert' className='mb-3 text-[11px] text-red-400'>{recoveryError}</p>
                        )}
                        <div className='flex items-center justify-end gap-2'>
                            <button
                                type='button'
                                disabled={isRecoveryBusy}
                                onClick={discardRecovery}
                                className='rounded-lg border border-white/10 px-3 py-1.5 text-[11px] text-white/60 transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40'
                            >
                                放弃本次恢复
                            </button>
                            <button
                                type='button'
                                autoFocus
                                disabled={isRecoveryBusy || isLoading}
                                onClick={continueRecovery}
                                className='flex items-center gap-1.5 rounded-lg bg-emerald-600/90 px-3 py-1.5 text-[11px] font-bold text-white transition-colors hover:bg-emerald-500 disabled:opacity-40'
                            >
                                {isRecoveryBusy ? <Loader2 className='h-3 w-3 animate-spin' /> : null}
                                继续完成任务
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* 清空历史确认弹窗（React 自定义弹窗，替代 Electron 下有焦点副作用的 window.confirm） */}
            {isClearConfirmOpen && (
                <div
                    className='fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm'
                    onClick={cancelClearHistory}
                    onKeyDown={(e) => { if (e.key === 'Escape') cancelClearHistory(); }}
                >
                    <div
                        role='alertdialog'
                        aria-modal='true'
                        aria-labelledby='clear-history-title'
                        className='w-[320px] rounded-xl border border-white/10 bg-[#0b0b0b] p-4 shadow-[0_16px_60px_rgba(0,0,0,0.75)]'
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div id='clear-history-title' className='flex items-center gap-2 mb-2'>
                            <Trash2 className='w-3.5 h-3.5 text-red-400' />
                            <span className='text-[11px] font-black tracking-[0.12em] text-white/90 uppercase'>清空历史会话</span>
                        </div>
                        <p className='text-[11px] text-white/50 leading-relaxed mb-4'>
                            确定清空当前会话的历史吗？此操作不可撤销，其他会话不受影响。
                        </p>
                        <div className='flex items-center justify-end gap-2'>
                            <button
                                type='button'
                                autoFocus
                                onClick={cancelClearHistory}
                                className='px-3 py-1.5 rounded-lg text-[11px] text-white/60 hover:text-white hover:bg-white/10 border border-white/10 transition-colors'
                            >
                                取消
                            </button>
                            <button
                                type='button'
                                onClick={confirmClearHistory}
                                className='px-3 py-1.5 rounded-lg text-[11px] font-bold text-white bg-red-600/80 hover:bg-red-500 transition-colors'
                            >
                                确认清空
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

// 父级（App）因诊断/面板等无关状态变化而重渲染时，聊天区无需跟着重渲染：
// 超长任务期间诊断结果、终端状态等更新非常频繁，避免把整棵聊天树拖入无谓协调。
export const AgentChat = React.memo(AgentChatInner);
