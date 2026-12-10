import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { USER_ID } from '@/config';
import { useAgentContext } from '@/providers/AgentContext';
import { electronBridge, type AgentSessionInfo } from '@/services/electron-bridge';
import { deleteSessionData, listLocalSessions, migrateWorkspaceLegacyData, putSessions } from '@/services/db';
import { activeSessionStorageKey, selectSessionsToEvict } from '@/services/AgentSessionManager';
import { instructHistoryStorageKey, selectMountedRuntimeIds, tombstoneAgentSession, isAgentSessionTombstoned } from '@/services/agentRuntimeLifecycle';
import { useAgentSSE } from '@/hooks/useAgentSSE';
import { AgentChat } from '@/components/AgentChat';
import { createClientId } from '@/utils/id';
import { normalizeWorkspaceKey } from '@/utils/path';
import { removeSessionPreferences } from '@/services/sessionPreferences';
import { clearAgentActivityRegistry, setAgentSessionRunning } from '@/services/agentActivityRegistry';

type RuntimeDispose = (options?: { flush?: boolean }) => Promise<void>;
interface RuntimeProps {
    session: AgentSessionInfo;
    active: boolean;
    registerDispose: (sessionId: string, dispose: RuntimeDispose) => () => void;
    onRunningChange: (sessionId: string, running: boolean) => void;
    onTitleChange: (sessionId: string, title: string) => void;
}

const AgentSessionRuntime: React.FC<RuntimeProps> = ({ session, active, registerDispose, onRunningChange, onTitleChange }) => {
    const controller = useAgentSSE(session.sessionId, active, session.workspaceRoot);
    const dispose = controller.dispose;
    const running = controller.isLoading;
    useEffect(() => registerDispose(session.sessionId, dispose), [session.sessionId, dispose, registerDispose]);
    useEffect(() => { onRunningChange(session.sessionId, running); }, [session.sessionId, running, onRunningChange]);
    useEffect(() => {
        setAgentSessionRunning(session, running);
        return () => setAgentSessionRunning(session, false);
    }, [session, running]);
    if (!active) return null;
            return <AgentChat key={session.sessionId} sessionId={session.sessionId} controller={controller} onTitleChange={onTitleChange} />;
};

export const AgentSessionWorkspace: React.FC = () => {
    const { workspaceRoot } = useAgentContext();
    const [allSessions, setAllSessions] = useState<AgentSessionInfo[]>([]);
    const [activeSessionId, setActiveSessionId] = useState('');
    const [mountedIds, setMountedIds] = useState<Set<string>>(new Set());
    const [runningIds, setRunningIds] = useState<Set<string>>(new Set());
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const disposersRef = useRef(new Map<string, RuntimeDispose>());
    const operationRef = useRef(Promise.resolve());
    const workspaceEpochRef = useRef(0);
    const sessionsRef = useRef<AgentSessionInfo[]>([]);
    const runningRef = useRef(runningIds);
    const visitedRef = useRef<string[]>([]);
    runningRef.current = runningIds;
    sessionsRef.current = allSessions;
    const workspaceKey = normalizeWorkspaceKey(workspaceRoot || '');
    const sessions = useMemo(() => allSessions
        .filter(session => normalizeWorkspaceKey(session.workspaceRoot) === workspaceKey)
        .sort((a, b) => b.createdAt - a.createdAt), [allSessions, workspaceKey]);

    const registerDispose = useCallback((sessionId: string, dispose: RuntimeDispose) => {
        disposersRef.current.set(sessionId, dispose);
        return () => {
            if (disposersRef.current.get(sessionId) === dispose) disposersRef.current.delete(sessionId);
        };
    }, []);
    const demountIdleRuntimes = useCallback(() => {
        const selection = selectMountedRuntimeIds(visitedRef.current, runningRef.current, activeSessionId);
        setMountedIds(selection.mounted);
        for (const id of selection.demount) {
            const dispose = disposersRef.current.get(id);
            if (dispose) void dispose({ flush: true }).finally(() => {
                disposersRef.current.delete(id);
                visitedRef.current = visitedRef.current.filter(visitedId => visitedId !== id);
            });
        }
    }, [activeSessionId]);
    const onRunningChange = useCallback((sessionId: string, running: boolean) => {
        runningRef.current = new Set(runningRef.current);
        if (running) runningRef.current.add(sessionId); else runningRef.current.delete(sessionId);
        setRunningIds(runningRef.current);
        if (!running) demountIdleRuntimes();
    }, [demountIdleRuntimes]);
    const onTitleChange = useCallback((sessionId: string, title: string) => {
        if (isAgentSessionTombstoned(sessionId)) return;
        setAllSessions(previous => previous.map(session => session.sessionId === sessionId ? { ...session, title } : session));
    }, []);

    const purgeSessions = useCallback(async (ids: Iterable<string>) => {
        for (const sessionId of new Set(ids)) {
            tombstoneAgentSession(sessionId);
            await disposersRef.current.get(sessionId)?.();
            disposersRef.current.delete(sessionId);
            await deleteSessionData(sessionId);
            localStorage.removeItem(instructHistoryStorageKey(sessionId));
            localStorage.removeItem(`instruct_history_session_${sessionId.replace(/[^a-zA-Z0-9\-_]/g, '_')}`);
            removeSessionPreferences(sessionId);
            visitedRef.current = visitedRef.current.filter(id => id !== sessionId);
            setMountedIds(previous => { const next = new Set(previous); next.delete(sessionId); return next; });
            setRunningIds(previous => { const next = new Set(previous); next.delete(sessionId); return next; });
        }
    }, []);

    const enforceLimit = useCallback(async (input: AgentSessionInfo[], reportedEvicted: AgentSessionInfo[] = []) => {
        const reportedIds = reportedEvicted.map(session => session.sessionId);
        await purgeSessions(reportedIds);
        const localEvicted = selectSessionsToEvict(input.filter(session => !reportedIds.includes(session.sessionId)), USER_ID);
        const deletedIds: string[] = [];
        for (const session of localEvicted) {
            let response;
            try { response = await electronBridge.deleteAgentSession({ sessionId: session.sessionId }); }
            catch (cause) { throw new Error(`会话 ${session.title || session.sessionId} 远端淘汰失败，本地数据已保留：${cause instanceof Error ? cause.message : String(cause)}`); }
            if (!response?.success) throw new Error(`会话 ${session.title || session.sessionId} 远端淘汰失败，本地数据已保留：${response?.error || '未知错误'}`);
            deletedIds.push(session.sessionId);
        }
        await purgeSessions(deletedIds);
        const evicted = new Set([...reportedIds, ...deletedIds]);
        return input.filter(session => !evicted.has(session.sessionId));
    }, [purgeSessions]);

    const createSession = useCallback(async (title = '新会话') => {
        if (!workspaceRoot) return null;
        const epoch = workspaceEpochRef.current;
        const root = workspaceRoot;
        const response = await electronBridge.createAgentSession({ userId: USER_ID, root, title, sessionId: createClientId() });
        if (!response.success || !response.session) throw new Error(response.error || '创建 Agent 会话失败');
        if (epoch !== workspaceEpochRef.current || root !== workspaceRoot) return null;
        const remaining = await enforceLimit([...sessionsRef.current, response.session], response.evicted || []);
        if (epoch !== workspaceEpochRef.current) return null;
        await putSessions(remaining);
        if (epoch !== workspaceEpochRef.current) return null;
        sessionsRef.current = remaining;
        setAllSessions(remaining);
        return response.session;
    }, [workspaceRoot, enforceLimit]);

    useEffect(() => {
        const epoch = ++workspaceEpochRef.current;
        const root = workspaceRoot;
        setActiveSessionId('');
        setError(null);
        if (!root) return;
        const isCurrent = () => epoch === workspaceEpochRef.current && normalizeWorkspaceKey(workspaceRoot || '') === workspaceKey;
        void (async () => {
            try {
                const local = await listLocalSessions(USER_ID);
                const response = await electronBridge.listAgentSessions({ userId: USER_ID });
                if (!isCurrent()) return;
                if (!response.success) throw new Error(response.error || '读取 Agent 会话列表失败');
                const remoteIds = new Set((response.sessions || []).map(session => session.sessionId));
                await purgeSessions(local.filter(session => !remoteIds.has(session.sessionId)).map(session => session.sessionId));
                if (!isCurrent()) return;
                let next = await enforceLimit(response.sessions || []);
                if (!isCurrent()) return;
                let current = next.filter(session => normalizeWorkspaceKey(session.workspaceRoot) === workspaceKey);
                if (current.length === 0) {
                    const created = await electronBridge.createAgentSession({ userId: USER_ID, root, title: '默认会话', sessionId: createClientId() });
                    if (!isCurrent()) return;
                    if (!created.success || !created.session) throw new Error(created.error || '创建默认 Agent 会话失败');
                    next = await enforceLimit([...next, created.session], created.evicted || []);
                    if (!isCurrent()) return;
                    current = next.filter(session => normalizeWorkspaceKey(session.workspaceRoot) === workspaceKey);
                }
                // 可重入迁移：即使默认会话早已创建，也始终扫描未认领 legacy 行。
                if (current[0]) await migrateWorkspaceLegacyData(current[0].sessionId, root);
                if (!isCurrent()) return;
                await putSessions(next);
                if (!isCurrent()) return;
                sessionsRef.current = next;
                setAllSessions(next);
                const saved = localStorage.getItem(activeSessionStorageKey(USER_ID, workspaceKey));
                const active = current.find(session => session.sessionId === saved) || [...current].sort((a, b) => b.updatedAt - a.updatedAt)[0];
                if (active) {
                    setActiveSessionId(active.sessionId);
                    visitedRef.current = [...visitedRef.current.filter(id => id !== active.sessionId), active.sessionId];
                    setMountedIds(previous => new Set(previous).add(active.sessionId));
                }
            } catch (cause) {
                if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause));
            }
        })();
        return () => {
            if (workspaceEpochRef.current === epoch) workspaceEpochRef.current++;
        };
    }, [workspaceRoot, workspaceKey, enforceLimit, purgeSessions]);

    const selectSession = useCallback((sessionId: string) => {
        localStorage.setItem(activeSessionStorageKey(USER_ID, workspaceKey), sessionId);
        visitedRef.current = [...visitedRef.current.filter(id => id !== sessionId), sessionId];
        setActiveSessionId(sessionId);
        setMountedIds(previous => new Set(previous).add(sessionId));
    }, [workspaceKey]);
    useEffect(() => { if (activeSessionId) demountIdleRuntimes(); }, [activeSessionId, demountIdleRuntimes]);

    const handleCreate = useCallback(() => {
        if (busy || !workspaceRoot) return;
        const epoch = workspaceEpochRef.current;
        setBusy(true);
        setError(null);
        operationRef.current = operationRef.current.catch(() => undefined).then(async () => {
            if (epoch !== workspaceEpochRef.current) return;
            const created = await createSession();
            if (created && epoch === workspaceEpochRef.current) selectSession(created.sessionId);
        }).catch(cause => {
            if (epoch === workspaceEpochRef.current) setError(cause instanceof Error ? cause.message : String(cause));
        }).finally(() => { if (epoch === workspaceEpochRef.current) setBusy(false); });
    }, [busy, workspaceRoot, createSession, selectSession]);

    useEffect(() => () => {
        workspaceEpochRef.current++;
        for (const dispose of disposersRef.current.values()) void dispose({ flush: true });
        disposersRef.current.clear();
        clearAgentActivityRegistry();
    }, []);

    return (
        <section className="flex h-full min-h-0 flex-col bg-black" data-testid="agent-session-workspace">
            <div className="flex h-8 shrink-0 items-center gap-1 border-b border-white/10 bg-[#080808] px-2">
                <select aria-label="Agent 会话" data-testid="session-select" value={activeSessionId} onChange={event => selectSession(event.target.value)} className="min-w-0 flex-1 rounded border border-white/10 bg-black px-2 py-1 text-[11px] text-white/80 outline-none focus:border-emerald-500/50">
                    {sessions.map(session => <option key={session.sessionId} value={session.sessionId} data-testid="session-option">{session.title || '未命名会话'}{runningIds.has(session.sessionId) || session.status === 'running' ? ' · 运行中' : ''}</option>)}
                </select>
                <button type="button" data-testid="new-session-button" aria-label="新建会话" title="新建会话" disabled={busy || !workspaceRoot} onClick={handleCreate} className="rounded p-1.5 text-white/60 hover:bg-white/10 hover:text-white disabled:opacity-30"><Plus size={14} /></button>
            </div>

            {error && <div role="alert" className="shrink-0 border-b border-red-500/20 bg-red-950/20 px-3 py-2 text-[11px] text-red-300">{error}</div>}
            <div className="min-h-0 flex-1">
                {allSessions.filter(session => mountedIds.has(session.sessionId)).map(session => (
                    <div key={session.sessionId} className={session.sessionId === activeSessionId ? 'h-full' : 'hidden'} data-testid={`session-runtime-${session.sessionId}`} data-active={session.sessionId === activeSessionId}>
                        <AgentSessionRuntime session={session} active={session.sessionId === activeSessionId} registerDispose={registerDispose} onRunningChange={onRunningChange} onTitleChange={onTitleChange} />
                    </div>
                ))}
            </div>
        </section>
    );
};
