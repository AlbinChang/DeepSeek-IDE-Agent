/**
 * 会话级 Agent 控件偏好。
 *
 * provider/model/reasoningEffort/visionEnabled 都以 sessionId 为主键持久化。
 * 旧版本的全局 localStorage 仅在会话首次初始化时迁移一次；provider/effort/vision 写入后
 * 不再受全局控件或其他会话影响。
 *
 * 注意：会话不提供独立于 provider 配置的自定义 modelId（模型选择器每个条目对应一个
 * provider 配置）。因此 model 必须按当前 provider 配置的 modelId 校正；否则开发者在设置里
 * 切换模型后，旧会话仍会把过期的 modelId 发给后端。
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
export interface SessionProviderSnapshot {
    id: string;
    modelId?: string;
    defaultReasoningEffort?: SessionReasoningEffort;
}
export interface SessionSettingsSnapshot {
    providers?: SessionProviderSnapshot[];
    activeProvider?: string;
    activeModel?: string;
}
const STORAGE_PREFIX = 'agent-session-controls:';
const memoryStore = new Map<string, SessionControlPreferences>();
export const sessionPreferencesStorageKey = (sessionId: string): string => `${STORAGE_PREFIX}${sessionId}`;
const isReasoningEffort = (value: unknown): value is SessionReasoningEffort => value === 'default' || value === 'low' || value === 'high' || value === 'max';
const nonEmpty = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const readStored = (sessionId: string): Partial<SessionControlPreferences> | undefined => {
    if (!sessionId || typeof window === 'undefined')
        return undefined;
    try { const raw = window.localStorage.getItem(sessionPreferencesStorageKey(sessionId));
        if (!raw)
            return undefined;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
    } catch { return undefined;
    }
};
const readLegacy = (key: string): string | null => { if (typeof window === 'undefined')
        return null;
    try { return window.localStorage.getItem(key);
    } catch { return null;
    }
};
const writeStored = (sessionId: string, value: SessionControlPreferences): void => { memoryStore.set(sessionId, value);
    if (typeof window === 'undefined')
        return;
    try { window.localStorage.setItem(sessionPreferencesStorageKey(sessionId), JSON.stringify(value));
    } catch {
        // localStorage 不可用时仍保留当前 renderer 内的会话隔离。
    }
};
export function readSessionPreferences(sessionId: string, defaults: SessionControlDefaults = {}): SessionControlPreferences {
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
    return { provider: nonEmpty(scoped?.provider) || legacyProvider || defaults.provider || '',
        model: nonEmpty(scoped?.model) || legacyModel || defaults.model || '',
        reasoningEffort: reasoningCandidate || 'high', visionEnabled: typeof scoped?.visionEnabled === 'boolean'
            ? scoped.visionEnabled
            : legacyVisionRaw !== null
                ? legacyVisionRaw === '1'
                : defaults.visionEnabled === true, };
}
/** 首次读取时固化会话默认值；后续 provider 选择保持会话隔离，model 由 reconcileSessionPreferences 校正。 */
export function ensureSessionPreferences(sessionId: string, defaults: SessionControlDefaults = {}): SessionControlPreferences {
    const preferences = readSessionPreferences(sessionId, defaults);
    if (!readStored(sessionId) && !memoryStore.has(sessionId)) { writeStored(sessionId, preferences);
    } else { memoryStore.set(sessionId, preferences);
    }
    return preferences;
}
const normalizeProviderKey = (value: unknown): string | undefined => nonEmpty(value)?.toLowerCase();
/** 纯函数：把会话选择校正到当前 provider 配置（provider 选择保持隔离，model 跟随配置）。 */
export function reconcileSessionSelection(current: SessionControlPreferences, settings?: SessionSettingsSnapshot | null): SessionControlPreferences {
    const providers = (settings?.providers || []).filter((provider) => nonEmpty(provider?.id));
    if (providers.length === 0) {
        return current;
    }
    const requestedProvider = normalizeProviderKey(current.provider);
    const activeProvider = normalizeProviderKey(settings?.activeProvider);
    const pickedProvider = providers.find((provider) => normalizeProviderKey(provider.id) === requestedProvider)
        || providers.find((provider) => normalizeProviderKey(provider.id) === activeProvider)
        || providers[0];
    const pickedProviderKey = normalizeProviderKey(pickedProvider.id);
    const configuredModel = nonEmpty(pickedProvider.modelId)
        || (pickedProviderKey === activeProvider ? nonEmpty(settings?.activeModel) : undefined);
    const provider = nonEmpty(pickedProvider.id) || current.provider;
    const model = configuredModel || current.model;
    return provider === current.provider && model === current.model ? current : { ...current, provider, model };
}
/**
 * 解析会话的有效控件并落盘修复：provider/effort/vision 保持会话隔离，model 始终跟随所选 provider 的当前配置。
 * settings 为 null 表示后端配置尚未加载完成，此时只补全会话偏好，不改写用户/服务端配置。
 */
export function reconcileSessionPreferences(sessionId: string, defaults: SessionControlDefaults = {}, settings?: SessionSettingsSnapshot | null): SessionControlPreferences {
    if (!settings?.providers?.length) {
        return ensureSessionPreferences(sessionId, defaults);
    }
    const providers = settings.providers.filter((provider) => nonEmpty(provider?.id));
    if (providers.length === 0) {
        return ensureSessionPreferences(sessionId, defaults);
    }
    const current = readSessionPreferences(sessionId, defaults);
    const selected = reconcileSessionSelection(current, { ...settings, providers });
    const pickedProvider = providers.find((provider) => normalizeProviderKey(provider.id) === normalizeProviderKey(selected.provider)) || providers[0];
    const scoped = readStored(sessionId) || memoryStore.get(sessionId);
    const legacyReasoning = scoped ? null : readLegacy('reasoning_effort');
    const providerDefaultEffort = isReasoningEffort(pickedProvider?.defaultReasoningEffort)
        ? pickedProvider.defaultReasoningEffort
        : undefined;
    const reasoningEffort = isReasoningEffort(scoped?.reasoningEffort)
        ? scoped!.reasoningEffort
        : isReasoningEffort(legacyReasoning)
            ? legacyReasoning
            : providerDefaultEffort || current.reasoningEffort;
    const next: SessionControlPreferences = {
        ...selected,
        reasoningEffort,
        visionEnabled: current.visionEnabled,
    };
    const hadScoped = !!readStored(sessionId) || memoryStore.has(sessionId);
    const changed = next.provider !== current.provider || next.model !== current.model
        || next.reasoningEffort !== current.reasoningEffort || next.visionEnabled !== current.visionEnabled;
    if (!hadScoped || changed) {
        writeStored(sessionId, next);
    } else {
        memoryStore.set(sessionId, next);
    }
    return next;
}
export function updateSessionPreferences(sessionId: string, patch: SessionControlPatch, defaults: SessionControlDefaults = {}): SessionControlPreferences {
    const current = readSessionPreferences(sessionId, defaults);
    const next: SessionControlPreferences = { provider: nonEmpty(patch.provider) || current.provider,
        model: nonEmpty(patch.model) || current.model,
        reasoningEffort: isReasoningEffort(patch.reasoningEffort) ? patch.reasoningEffort : current.reasoningEffort,
        visionEnabled: typeof patch.visionEnabled === 'boolean' ? patch.visionEnabled : current.visionEnabled, };
    writeStored(sessionId, next);
    return next;
}
export function removeSessionPreferences(sessionId: string): void { memoryStore.delete(sessionId);
    if (typeof window === 'undefined')
        return;
    try { window.localStorage.removeItem(sessionPreferencesStorageKey(sessionId));
    } catch {
        // 内存已清理；存储不可用时不影响会话淘汰主流程。
    }
}
/** 测试隔离用：只清内存，不删除 localStorage。 */
export function resetSessionPreferencesMemory(): void { memoryStore.clear();
}
