import { putChatMessages, saveChatUiState, type ChatMessage, type ChatUiState } from '@/services/db';
const MESSAGE_FLUSH_INTERVAL_MS = 800;
const UI_STATE_FLUSH_INTERVAL_MS = 1200;
const MAX_RETRY_DELAYS_MS = [250, 500, 1000] as const;
/** 重试预算用尽后的兜底重试间隔：避免失败快照一直躺在内存里等到下次新消息。 */
const EXHAUSTED_RETRY_DELAY_MS = 5000;
interface MessageCommit {
    rows: ChatMessage[];
    onCommitted?: (messages: readonly ChatMessage[]) => void;
    attempt: number;
}
/** Per-session, serialized persistence with failure retention and bounded backoff. */
export class ChatPersistence {
    private pendingMessages = new Map<string, ChatMessage>();
    private messageCommit: MessageCommit | null = null;
    private messageRetryAttempt = 0;
    private messageRetryExhausted = false;
    private messageTimer: ReturnType<typeof setTimeout> | null = null;
    private pendingUiState: ChatUiState | null = null;
    private uiTimer: ReturnType<typeof setTimeout> | null = null;
    private writeChain: Promise<void> = Promise.resolve();
    private disposed = false;
    private sessionId: string | null;
    constructor(sessionId?: string) { this.sessionId = sessionId || null; }
    scheduleMessage(message: ChatMessage, options: { immediate?: boolean;
        onCommitted?: () => void;
    } = {}): void { if (this.disposed || !message?.id || !message.workspaceRoot)
            return;
        if (!this.messageCommit)
            this.messageRetryAttempt = 0;
        // 新消息代表新的用户操作：允许重新使用完整重试预算。
        this.messageRetryExhausted = false;
        if (this.sessionId && message.sessionId !== this.sessionId)
            return;
        const previous = this.pendingMessages.get(message.id);
        const previousCallback = (previous as (ChatMessage & { __onCommitted?: () => void;
        }) | undefined)?.__onCommitted;
        const next = { ...message } as ChatMessage & { __onCommitted?: () => void;
        };
        next.__onCommitted = options.onCommitted || previousCallback;
        this.pendingMessages.set(message.id, next);
        if (options.immediate)
            void this.flushMessages(); else
            this.armMessageTimer();
    }
    scheduleUiState(state: ChatUiState, options: { immediate?: boolean;
    } = {}): void { if (this.disposed || (!state?.workspaceKey && !state?.workspaceRoot))
            return;
        if (this.sessionId && state.sessionId !== this.sessionId)
            return;
        this.pendingUiState = state;
        if (options.immediate)
            void this.flushUiState(); else
            this.armUiTimer();
    }
    async flush(): Promise<void> { await Promise.all([this.flushMessages(), this.flushUiState()]); }
    clearPending(): void { if (this.messageTimer !== null)
            clearTimeout(this.messageTimer);
        if (this.uiTimer !== null)
            clearTimeout(this.uiTimer);
        this.messageTimer = this.uiTimer = null;
        this.pendingMessages.clear();
        this.pendingUiState = null;
    }
    async idle(): Promise<void> { await this.writeChain; }
    async dispose(): Promise<void> { this.disposed = true;
        this.clearPending();
        await this.idle();
    }
    private armMessageTimer(delay = MESSAGE_FLUSH_INTERVAL_MS): void {
        if (this.disposed || this.messageTimer !== null || this.pendingMessages.size === 0)
            return;
        this.messageTimer = setTimeout(() => { this.messageTimer = null;
            void this.flushMessages();
        }, delay);
    }
    private armUiTimer(): void { if (this.uiTimer !== null)
            return;
        this.uiTimer = setTimeout(() => { this.uiTimer = null; void this.flushUiState(); }, UI_STATE_FLUSH_INTERVAL_MS);
    }
    private flushMessages(): Promise<void> { if (this.messageTimer !== null)
            clearTimeout(this.messageTimer);
        this.messageTimer = null;
        // Keep newer snapshots pending until the active transaction finishes. Replacing
        // messageCommit here would make the queued run observe null and silently drop them.
        if (this.messageCommit)
            return this.writeChain.then(() => this.flushMessages());
        if (this.pendingMessages.size === 0)
            return this.writeChain;
        const rows = Array.from(this.pendingMessages.values());
        this.pendingMessages.clear();
        this.messageCommit = { rows, attempt: this.messageRetryAttempt };
        this.writeChain = this.writeChain.then(() => this.runMessageCommit());
        return this.writeChain;
    }
    private async runMessageCommit(): Promise<void> { const commit = this.messageCommit;
        if (!commit || this.disposed)
            return;
        try { await putChatMessages(commit.rows.map(row => { const clean = { ...row } as ChatMessage & {
                    __onCommitted?: () => void;
                };
                delete clean.__onCommitted;
                return clean;
            }));
            for (const message of commit.rows)
                (message as ChatMessage & { __onCommitted?: () => void;
                }).__onCommitted?.();
            this.messageRetryAttempt = 0;
            this.messageCommit = null;
            if (this.pendingMessages.size > 0)
                this.armMessageTimer(0);
        } catch (error) { console.error('[ChatPersistence] Failed to persist chat messages:', error);
            for (const row of commit.rows) { if (!this.pendingMessages.has(row.id))
                    this.pendingMessages.set(row.id, row);
            }
            this.messageCommit = null;
            if (commit.attempt < MAX_RETRY_DELAYS_MS.length && !this.disposed) { commit.attempt++;
                this.messageRetryAttempt = commit.attempt;
                this.messageCommit = commit;
                // Requeue the same transaction after backoff without losing newer scheduled snapshots.
                await new Promise(resolve => setTimeout(resolve, MAX_RETRY_DELAYS_MS[commit.attempt - 1]));
                if (this.disposed || this.messageCommit !== commit)
                    return;
                this.messageCommit = null;
                for (const row of commit.rows)
                    this.pendingMessages.delete(row.id);
                this.pendingMessages = new Map([...commit.rows.map(row => [row.id, row] as const), ...this.pendingMessages]);
                this.armMessageTimer(0);
            } else if (!this.messageRetryExhausted && !this.disposed) {
                // 重试预算用尽后仍安排一次延迟兜底：否则这批快照会一直留在内存里，
                // 直到下一条新消息或页面卸载才再次落库（期间进程崩溃即等于丢数据）。
                // 只兜底一次，持续失败（如配额不足）时不进入无限重试循环。
                this.messageRetryExhausted = true;
                this.messageRetryAttempt = 0;
                this.armMessageTimer(EXHAUSTED_RETRY_DELAY_MS);
            }
        }
    }
    private flushUiState(): Promise<void> { if (this.uiTimer !== null)
            clearTimeout(this.uiTimer);
        this.uiTimer = null;
        const state = this.pendingUiState;
        if (!state)
            return this.writeChain;
        this.pendingUiState = null;
        this.writeChain = this.writeChain.then(async () => { if (this.disposed)
                return;
            try { await saveChatUiState(state);
            } catch (error) { console.error('[ChatPersistence] Failed to persist chat UI state:', error);
                if (!this.pendingUiState)
                    this.pendingUiState = state;
            }
        });
        return this.writeChain;
    }
}
