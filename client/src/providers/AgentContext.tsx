import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { USER_ID } from '@/config';
import { electronBridge } from '@/services/electron-bridge';
import { addRecentWorkspace } from '@/services/RecentWorkspaces';
import { ensureWorkspaceInitialized } from '@/services/WorkspaceSwitchService';
import { isSameFilePath, normalizeFilePath } from '@/utils/path';
import { safeStorage } from '@/utils/safeStorage';

/**
 * 前端诊断条目（与 electron.d.ts 中 DiagnosticEntry 对齐，
 * 额外携带文件路径和时间戳用于 Problems 面板展示）
 */
export interface ProblemEntry {
    filePath: string;       // 工作区相对路径
    line?: number;
    column?: number;
    message: string;
    severity: 'error' | 'warning' | 'info';
    code?: string;
    checker?: string;       // 检查器名称（如 "ts-program"、"json-parse"）
    timestamp: number;      // Date.now()
    source?: 'agent' | 'editor';
}

export interface ModelProviderConfig {
    id: string;
    name: string;
    type: 'openai-compatible';
    modelId: string;
    apiKey: string;
    baseURL?: string;
    enableThinking?: boolean;
    defaultReasoningEffort?: 'default' | 'low' | 'high' | 'max';
}

export interface UserSettings {
    providers: ModelProviderConfig[];
    activeProvider?: string;
    activeModel?: string;
    locale?: 'zh-CN' | 'en-US';
}

interface AgentContextType {
    provider: string;
    setProvider: (p: string) => void;
    model: string;
    setModel: (m: string) => void;
    locale: string;
    setLocale: (l: string) => void;
    settings: UserSettings | null;
    /** 后端工作区配置是否已恢复完成；加载完成前不得用本地缓存默认值覆盖后端配置。 */
    settingsLoaded: boolean;
    updateSettings: (newSettings: UserSettings) => Promise<void>;
    refreshSettings: () => Promise<void>;
    workspaceRoot: string | null;
    setWorkspaceRoot: (path: string | null) => void;
    workspaceReady: boolean;
    workspaceInitError: string | null;
    retryWorkspaceInitialization: () => void;
}

/** 任务清单上下文：高频更新（每秒可能多次），独立上下文避免拖累其他组件 */
interface TodoContextType {
    todos: any[];
    setTodos: (todos: any[]) => void;
}

/** 诊断问题上下文：中频更新，独立上下文 */
interface ProblemContextType {
    problems: ProblemEntry[];
    setProblems: (problems: ProblemEntry[]) => void;
    addProblems: (entries: ProblemEntry[]) => void;
    replaceFileProblems: (filePath: string, entries: ProblemEntry[]) => void;
    removeFileProblems: (filePath: string) => void;
    clearProblems: () => void;
}

const AgentContext = createContext<AgentContextType | undefined>(undefined);
const TodoContext = createContext<TodoContextType | undefined>(undefined);
const ProblemContext = createContext<ProblemContextType | undefined>(undefined);

const DEFAULT_PROVIDER: ModelProviderConfig = {
    id: 'deepseek',
    name: 'DeepSeek',
    type: 'openai-compatible',
    modelId: 'deepseek-reasoner',
    apiKey: '',
    baseURL: 'https://api.deepseek.com',
    enableThinking: true,
    defaultReasoningEffort: 'high',
};

function normalizeProvider(raw: Partial<ModelProviderConfig> | undefined, index: number): ModelProviderConfig {
    const fallbackId = index === 0 ? DEFAULT_PROVIDER.id : `provider-${index + 1}`;
    const normalizedId = (raw?.id || raw?.name || fallbackId)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || fallbackId;

    return {
        id: normalizedId,
        name: (raw?.name || normalizedId).trim() || normalizedId,
        type: 'openai-compatible',
        modelId: (raw?.modelId || DEFAULT_PROVIDER.modelId).trim() || DEFAULT_PROVIDER.modelId,
        apiKey: (raw?.apiKey || '').trim(),
        baseURL: (raw?.baseURL || DEFAULT_PROVIDER.baseURL || '').trim() || DEFAULT_PROVIDER.baseURL,
        enableThinking: raw?.enableThinking !== false,
        defaultReasoningEffort: raw?.defaultReasoningEffort === 'max' ? 'max'
            : raw?.defaultReasoningEffort === 'low' ? 'low'
            : raw?.defaultReasoningEffort === 'default' ? 'default'
            : 'high',
    };
}

function normalizeSettings(raw: UserSettings | null | undefined): UserSettings {
    const sourceProviders = Array.isArray(raw?.providers) && raw!.providers.length > 0
        ? raw!.providers
        : [DEFAULT_PROVIDER];

    const usedIds = new Set<string>();
    const providers = sourceProviders.map((p, index) => {
        const normalized = normalizeProvider(p, index);
        let finalId = normalized.id;
        let suffix = 2;
        while (usedIds.has(finalId)) {
            finalId = `${normalized.id}-${suffix++}`;
        }
        usedIds.add(finalId);
        return { ...normalized, id: finalId };
    });

    const requestedProvider = (raw?.activeProvider || '').trim().toLowerCase();
    const activeProvider = providers.find(p => p.id === requestedProvider)?.id || providers[0].id;
    const activeConfig = providers.find(p => p.id === activeProvider) || providers[0];
    const activeModel = (raw?.activeModel || activeConfig.modelId).trim() || activeConfig.modelId;

    return {
        providers,
        activeProvider,
        activeModel,
        locale: raw?.locale === 'en-US' ? 'en-US' : 'zh-CN',
    };
}

function readInitialSettings(): UserSettings {
    try {
        const saved = safeStorage.getItem('agent-settings');
        return normalizeSettings(saved ? JSON.parse(saved) : null);
    } catch {
        return normalizeSettings(null);
    }
}

export const AgentProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [settings, setSettings] = useState<UserSettings>(readInitialSettings);
    const [settingsLoadedRoot, setSettingsLoadedRoot] = useState<string | null>(null);
    const settingsRevisionRef = useRef(0);

    // 状态管理：首屏从 LocalStorage 恢复 (对齐 9.0 节)
    const [provider, setProviderState] = useState(settings.activeProvider || settings.providers[0].id);
    const [model, setModelState] = useState(settings.activeModel || settings.providers[0].modelId);
    const [locale, setLocaleState] = useState(settings.locale || safeStorage.getItem('agent-locale') || 'zh-CN');

    const [workspaceRoot, setWorkspaceRootState] = useState<string | null>(() => {
        // [E2E] 处理 Playwright 注入的固定路径
        if (typeof window !== 'undefined' && (window as any).__E2E_WORKSPACE_ROOT__) {
            return (window as any).__E2E_WORKSPACE_ROOT__;
        }

        // 对齐 15.0 节：URL 优先级最高 (Hot Reattach)
        const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
        const rootFromUrl = params.get('root');
        if (rootFromUrl) return rootFromUrl;

        return safeStorage.getItem('agent-workspace-root');
    });
    const workspaceSettingsKey = workspaceRoot || '';
    const settingsLoaded = settingsLoadedRoot !== null && settingsLoadedRoot === workspaceSettingsKey;
    const [initializedWorkspaceRoot, setInitializedWorkspaceRoot] = useState<string | null>(null);
    const [workspaceInitFailure, setWorkspaceInitFailure] = useState<{ root: string; message: string } | null>(null);
    const [workspaceInitAttempt, setWorkspaceInitAttempt] = useState(0);
    const workspaceReady = !!workspaceRoot && initializedWorkspaceRoot === workspaceRoot;
    const workspaceInitError = workspaceRoot && workspaceInitFailure?.root === workspaceRoot
        ? workspaceInitFailure.message
        : null;
    const retryWorkspaceInitialization = useCallback(() => {
        setWorkspaceInitAttempt((attempt) => attempt + 1);
    }, []);
    const [todos, setTodos] = useState<any[]>([]);
    const [problems, setProblemsState] = useState<ProblemEntry[]>([]);

    // URL/localStorage 只恢复 renderer 状态；主进程内存注册表必须在每次启动后重新绑定。
    // initializedWorkspaceRoot 与 root 派生 ready，切换 root 的当次渲染就会阻止旧 ready 状态泄漏。
    useEffect(() => {
        let active = true;
        setInitializedWorkspaceRoot(null);
        setWorkspaceInitFailure(null);
        if (!workspaceRoot) {
            return () => { active = false; };
        }

        void ensureWorkspaceInitialized(workspaceRoot).then(() => {
            if (active) setInitializedWorkspaceRoot(workspaceRoot);
        }).catch((error) => {
            if (!active) return;
            setWorkspaceInitFailure({
                root: workspaceRoot,
                message: error instanceof Error ? error.message : String(error),
            });
        });

        return () => { active = false; };
    }, [workspaceRoot, workspaceInitAttempt]);

    // 工作空间切换时，清除旧工作空间的 todos / problems 残留
    // 防止切换后短暂闪现上一个工作空间的任务列表和诊断信息。
    // 仅在「真正切换」时清空：首屏挂载时不重置，否则会把 useAgentSSE 刚从
    // IndexedDB 恢复的任务流水线立刻清掉（子组件 effect 先于父组件执行）。
    const previousWorkspaceRootRef = useRef(workspaceRoot);
    useEffect(() => {
        if (previousWorkspaceRootRef.current === workspaceRoot) return;
        previousWorkspaceRootRef.current = workspaceRoot;
        setTodos([]);
        setProblemsState([]);
    }, [workspaceRoot]);

    const setProblems = useCallback((entries: ProblemEntry[]) => {
        setProblemsState(entries);
    }, []);

    const addProblems = useCallback((entries: ProblemEntry[]) => {
        setProblemsState(prev => {
            // 去重：同一文件的同一行同一消息只保留一条
            const existing = new Map<string, ProblemEntry>();
            for (const p of prev) {
                const key = `${normalizeFilePath(p.filePath, workspaceRoot)}:${p.line ?? 0}:${p.message}`;
                existing.set(key, p);
            }
            for (const raw of entries) {
                const entry: ProblemEntry = {
                    ...raw,
                    filePath: normalizeFilePath(raw.filePath, workspaceRoot),
                    source: raw.source ?? 'agent',
                };
                const key = `${entry.filePath}:${entry.line ?? 0}:${entry.message}`;
                existing.set(key, entry); // 新条目覆盖旧的同位置条目
            }
            const next = Array.from(existing.values()).sort((a, b) => {
                const sevOrder = { error: 0, warning: 1, info: 2 };
                return (sevOrder[a.severity] ?? 2) - (sevOrder[b.severity] ?? 2);
            });
            // 内容与顺序都没变时返回原数组：否则每次工具回包都换身份，根组件跟着重渲染。
            if (next.length === prev.length && next.every((item, index) => item === prev[index])) return prev;
            return next;
        });
    }, [workspaceRoot]);

    /** 同文件实时诊断原子替换，不删除 Agent 或其他文件的问题。 */
    const replaceFileProblems = useCallback((filePath: string, entries: ProblemEntry[]) => {
        const normalizedPath = normalizeFilePath(filePath, workspaceRoot);
        setProblemsState(prev => {
            const retained = prev.filter(p =>
                !(p.source === 'editor' && isSameFilePath(p.filePath, normalizedPath, workspaceRoot))
            );
            const next = entries.map(entry => ({
                ...entry,
                filePath: normalizedPath,
                source: 'editor' as const,
            })).filter(entry => !retained.some(p =>
                isSameFilePath(p.filePath, normalizedPath, workspaceRoot)
                && p.line === entry.line && p.column === entry.column
                && p.message === entry.message && p.code === entry.code
            ));
            const merged = [...retained, ...next];
            if (merged.length === prev.length && merged.every((item, index) => item === prev[index])) return prev;
            return merged;
        });
    }, [workspaceRoot]);

    const removeFileProblems = useCallback((filePath: string) => {
        setProblemsState(prev => prev.filter(p =>
            !(p.source === 'editor' && isSameFilePath(p.filePath, filePath, workspaceRoot))
        ));
    }, [workspaceRoot]);

    const clearProblems = useCallback(() => {
        setProblemsState([]);
    }, []);

    const syncWorkspaceRootToUrl = useCallback((path: string | null) => {
        try {
            const url = new URL(window.location.href);
            if (path) {
                url.searchParams.set('root', path);
            } else {
                url.searchParams.delete('root');
            }
            window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
        } catch (e) {
            console.warn('[AgentContext] Failed to sync root query param:', e);
        }
    }, []);

    // 引用必须稳定：FileTree 的 effect 依赖 setWorkspaceRoot，若每次渲染都创建新函数，
    // 会导致监听器反复注册/注销并重复 refreshPath('.')，大仓库下直接表现为目录树持续卡顿。
    const setWorkspaceRoot = useCallback((path: string | null) => {
        const normalizedPath = path ? path.trim() : null;
        setWorkspaceRootState(normalizedPath);
        if (normalizedPath) {
            safeStorage.setItem('agent-workspace-root', normalizedPath);
        } else {
            safeStorage.removeItem('agent-workspace-root');
        }
        syncWorkspaceRootToUrl(normalizedPath);
    }, [syncWorkspaceRootToUrl]);

    // 统一的设置状态应用函数（Electron IPC 和 Web fetch 共用）
    const applySettingsState = useCallback((normalized: UserSettings) => {
        setSettings(normalized);
        setProviderState(normalized.activeProvider || normalized.providers[0]?.id || '');
        setModelState(normalized.activeModel || normalized.providers[0]?.modelId || '');
        if (normalized.locale) setLocaleState(normalized.locale);
        safeStorage.setItem('agent-settings', JSON.stringify(normalized));
        safeStorage.setItem('agent-provider', normalized.activeProvider || normalized.providers[0]?.id || '');
        safeStorage.setItem('agent-model', normalized.activeModel || normalized.providers[0]?.modelId || '');
    }, []);

    // 初始同步：从后端恢复当前工作区配置（优先级与 ProviderConfigResolver 一致：工作区 > 全局）。
    // 加载完成前禁止把本地缓存/默认值同步回后端，避免启动瞬间用默认 deepseek-reasoner 覆盖用户配置。
    useEffect(() => {
        let active = true;
        const revision = settingsRevisionRef.current;
        const initSettings = async () => {
            try {
                const result = await electronBridge.getSettings(USER_ID, workspaceRoot || undefined);
                if (!active || settingsRevisionRef.current !== revision) return;
                if (result?.success && result?.settings?.providers?.length > 0) {
                    const normalized = normalizeSettings(result.settings);
                    applySettingsState(normalized);
                    console.log('[Settings] Restored via Electron IPC');
                }
            } catch (e) {
                if (!active) return;
                console.warn('[Settings] Initial backend restore skipped:', e);
            } finally {
                if (active) setSettingsLoadedRoot(workspaceSettingsKey);
            }
        };
        void initSettings();
        return () => { active = false; };
    }, [workspaceRoot, workspaceSettingsKey, applySettingsState]);

    // 记录最近打开的工作区（仅在 workspaceRoot 有效时）
    useEffect(() => {
        if (workspaceRoot) {
            addRecentWorkspace(workspaceRoot);
        }
    }, [workspaceRoot]);

    // 同步配置到后端Agent助手服务
    const syncSettingsWithServer = useCallback(async (currentSettings: UserSettings) => {
        try {
            await electronBridge.syncSettings({
                userId: USER_ID,
                settings: currentSettings,
                root: workspaceRoot || undefined,
            });
        } catch (e) {
            console.error('[Settings] Persistence failed:', e);
        }
    }, [workspaceRoot]);

    // 触发同步：仅在工作区配置恢复完成后写回，防止启动竞态覆盖磁盘设置。
    useEffect(() => {
        if (settingsLoaded && settings) {
            void syncSettingsWithServer(settings);
        }
    }, [settings, settingsLoaded, syncSettingsWithServer]);

    const refreshSettings = useCallback(async () => {
        try {
            const result = await electronBridge.getSettings(USER_ID, workspaceRoot || undefined);
            if (result?.success && result?.settings?.providers?.length > 0) {
                const normalized = normalizeSettings(result.settings);
                applySettingsState(normalized);
                console.log('[Settings] Refreshed via Electron IPC:', normalized);
            }
        } catch (e) {
            console.error('Failed to fetching settings:', e);
        }
    }, [applySettingsState, workspaceRoot]);

    const updateSettings = useCallback(async (newSettings: UserSettings) => {
        try {
            const normalized = normalizeSettings(newSettings);
            settingsRevisionRef.current += 1;
            // 1. 持久化到浏览器缓存 (User Cache)
            safeStorage.setItem('agent-settings', JSON.stringify(normalized));
            safeStorage.setItem('agent-provider', normalized.activeProvider || normalized.providers[0].id);
            safeStorage.setItem('agent-model', normalized.activeModel || normalized.providers[0].modelId);
            setSettings(normalized);
            setProviderState(normalized.activeProvider || normalized.providers[0].id);
            setModelState(normalized.activeModel || normalized.providers[0].modelId);
        } catch (e) {
            console.error('Failed to update settings:', e);
        }
    }, []);

    const setProvider = useCallback((p: string) => {
        settingsRevisionRef.current += 1;
        setProviderState(p);
        safeStorage.setItem('agent-provider', p);

        setSettings(prev => {
            const normalized = normalizeSettings(prev);
            const activeProvider = normalized.providers.find(item => item.id === p)?.id || normalized.providers[0].id;
            const activeModel = normalized.providers.find(item => item.id === activeProvider)?.modelId || normalized.providers[0].modelId;
            const next = normalizeSettings({ ...normalized, activeProvider, activeModel });
            safeStorage.setItem('agent-settings', JSON.stringify(next));
            safeStorage.setItem('agent-model', next.activeModel || activeModel);
            setModelState(next.activeModel || activeModel);
            return next;
        });
    }, []);

    const setModel = useCallback((m: string) => {
        settingsRevisionRef.current += 1;
        setModelState(m);
        safeStorage.setItem('agent-model', m);

        setSettings(prev => {
            const normalized = normalizeSettings(prev);
            const activeProvider = normalized.activeProvider || normalized.providers[0].id;
            const providers = normalized.providers.map(item => item.id === activeProvider ? { ...item, modelId: m } : item);
            const next = normalizeSettings({ ...normalized, providers, activeModel: m });
            safeStorage.setItem('agent-settings', JSON.stringify(next));
            return next;
        });
    }, []);

    const setLocale = useCallback((l: string) => {
        settingsRevisionRef.current += 1;
        setLocaleState(l);
        safeStorage.setItem('agent-locale', l);
        setSettings(prev => normalizeSettings({ ...normalizeSettings(prev), locale: l === 'en-US' ? 'en-US' : 'zh-CN' }));
    }, []);

    // Provider value 每次渲染新建对象会让所有 useAgentContext 消费方跟着 todos/problems 等
    // 无关高频状态重渲染；全部字段与回调稳定后整体 memo。
    const agentValue = useMemo<AgentContextType>(() => ({
        provider, setProvider,
        model, setModel,
        locale, setLocale,
        settings, settingsLoaded, updateSettings, refreshSettings,
        workspaceRoot, setWorkspaceRoot,
        workspaceReady, workspaceInitError, retryWorkspaceInitialization,
    }), [
        provider, setProvider,
        model, setModel,
        locale, setLocale,
        settings, settingsLoaded, updateSettings, refreshSettings,
        workspaceRoot, setWorkspaceRoot,
        workspaceReady, workspaceInitError, retryWorkspaceInitialization,
    ]);

    const todoValue = useMemo(() => ({ todos, setTodos }), [todos]);
    const problemValue = useMemo(
        () => ({ problems, setProblems, addProblems, replaceFileProblems, removeFileProblems, clearProblems }),
        [problems, setProblems, addProblems, replaceFileProblems, removeFileProblems, clearProblems],
    );

    return (
        <AgentContext.Provider value={agentValue}>
            <TodoContext.Provider value={todoValue}>
                <ProblemContext.Provider value={problemValue}>
                    {children}
                </ProblemContext.Provider>
            </TodoContext.Provider>
        </AgentContext.Provider>
    );
};

export const useAgentContext = () => {
    const context = useContext(AgentContext);
    if (!context) {
        throw new Error('useAgentContext must be used within an AgentProvider');
    }
    return context;
};

export const useTodoContext = () => {
    const context = useContext(TodoContext);
    if (!context) {
        throw new Error('useTodoContext must be used within an AgentProvider');
    }
    return context;
};

export const useProblemContext = () => {
    const context = useContext(ProblemContext);
    if (!context) {
        throw new Error('useProblemContext must be used within an AgentProvider');
    }
    return context;
};

