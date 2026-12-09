/**
 * 会话级 Agent 控件偏好。
 *
 * provider/model/reasoningEffort/visionEnabled 都以 sessionId 为主键持久化。
 * 旧版本的全局 localStorage 仅在会话首次初始化时迁移一次；写入会话偏好后，
 * 后续读取不再受全局控件或其他会话影响。
 */

export type SessionReasoningEffort = 'default' | 'low' | 'high' | 'max';

export interface SessionControlPreferences {
    provider: string;
    model: string;
    reasoningEffort: SessionReasoningEffort;
    visionEnabled: boolean;
}

export type SessionControlDefaults = Partial<SessionControlPreferences>;
export type SessionControlPatch = Partial<SessionControlPreferences>;

const STORAGE_PREFIX = 'agent-session-controls:';
const memoryStore = new Map<string, SessionControlPreferences>();

export const sessionPreferencesStorageKey = (sessionId: string): string => `${STORAGE_PREFIX}${sessionId}`;

const isReasoningEffort = (value: unknown): value is SessionReasoningEffort =>
    value === 'default' || value === 'low' || value === 'high' || value === 'max';

const nonEmpty = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;

const readStored = (sessionId: string): Partial<SessionControlPreferences> | undefined => {
    if (!sessionId || typeof window === 'undefined') return undefined;
    try {
        const raw = window.localStorage.getItem(sessionPreferencesStorageKey(sessionId));
        if (!raw) return undefined;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
};

const readLegacy = (key: string): string | null => {
    if (typeof window === 'undefined') return null;
    try {
        return window.localStorage.getItem(key);
    } catch {
        return null;
    }
};

const writeStored = (sessionId: string, value: SessionControlPreferences): void => {
    memoryStore.set(sessionId, value);
    if (typeof window === 'undefined') return;
    try {
        window.localStorage.setItem(sessionPreferencesStorageKey(sessionId), JSON.stringify(value));
    } catch {
        // localStorage 不可用时仍保留当前 renderer 内的会话隔离。
    }
};

export function readSessionPreferences(
    sessionId: string,
    defaults: SessionControlDefaults = {},
): SessionControlPreferences {
    const stored = readStored(sessionId);
    const memory = memoryStore.get(sessionId);
    const scoped = stored || memory;
    const hasScoped = !!scoped;

    // 仅首次没有会话记录时继承旧全局值；已有会话记录缺字段时只使用 defaults。
    const legacyProvider = hasScoped ? undefined : nonEmpty(readLegacy('agent-provider'));
    const legacyModel = hasScoped ? undefined : nonEmpty(readLegacy('agent-model'));
    const legacyReasoning = hasScoped ? undefined : readLegacy('reasoning_effort');
    const legacyVisionRaw = hasScoped ? null : readLegacy('vision_enabled');

    const reasoningCandidate = isReasoningEffort(scoped?.reasoningEffort)
        ? scoped.reasoningEffort
        : isReasoningEffort(legacyReasoning)
            ? legacyReasoning
            : defaults.reasoningEffort;

    return {
        provider: nonEmpty(scoped?.provider) || legacyProvider || defaults.provider || '',
        model: nonEmpty(scoped?.model) || legacyModel || defaults.model || '',
        reasoningEffort: reasoningCandidate || 'high',
        visionEnabled: typeof scoped?.visionEnabled === 'boolean'
            ? scoped.visionEnabled
            : legacyVisionRaw !== null
                ? legacyVisionRaw === '1'
                : defaults.visionEnabled === true,
    };
}

/** 首次读取时固化会话默认值，避免之后全局 provider/model 变化反向污染已有会话。 */
export function ensureSessionPreferences(
    sessionId: string,
    defaults: SessionControlDefaults = {},
): SessionControlPreferences {
    const preferences = readSessionPreferences(sessionId, defaults);
    if (!readStored(sessionId) && !memoryStore.has(sessionId)) {
        writeStored(sessionId, preferences);
    } else {
        memoryStore.set(sessionId, preferences);
    }
    return preferences;
}

export function updateSessionPreferences(
    sessionId: string,
    patch: SessionControlPatch,
    defaults: SessionControlDefaults = {},
): SessionControlPreferences {
    const current = readSessionPreferences(sessionId, defaults);
    const next: SessionControlPreferences = {
        provider: nonEmpty(patch.provider) || current.provider,
        model: nonEmpty(patch.model) || current.model,
        reasoningEffort: isReasoningEffort(patch.reasoningEffort) ? patch.reasoningEffort : current.reasoningEffort,
        visionEnabled: typeof patch.visionEnabled === 'boolean' ? patch.visionEnabled : current.visionEnabled,
    };
    writeStored(sessionId, next);
    return next;
}

export function removeSessionPreferences(sessionId: string): void {
    memoryStore.delete(sessionId);
    if (typeof window === 'undefined') return;
    try {
        window.localStorage.removeItem(sessionPreferencesStorageKey(sessionId));
    } catch {
        // 内存已清理；存储不可用时不影响会话淘汰主流程。
    }
}

/** 测试隔离用：只清内存，不删除 localStorage。 */
export function resetSessionPreferencesMemory(): void {
    memoryStore.clear();
}
