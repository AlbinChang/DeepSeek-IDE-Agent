import { normalizeWorkspaceKey } from '@/utils/path';

export interface AgentActivitySession {
    sessionId: string;
    workspaceRoot: string;
    title?: string;
}

export interface RunningAgentTask {
    sessionId: string;
    title: string;
}

const runningByWorkspace = new Map<string, Map<string, RunningAgentTask>>();

/**
 * Renderer 内按 workspace + session 登记真实 isLoading。
 * useAgentSSE 的 isLoading 覆盖流式、工具执行、恢复尝试和前端排队，而不是只看文字流。
 */
export function setAgentSessionRunning(session: AgentActivitySession, running: boolean): void {
    const workspaceKey = normalizeWorkspaceKey(session.workspaceRoot);
    if (!workspaceKey || !session.sessionId) return;
    let sessions = runningByWorkspace.get(workspaceKey);
    if (running) {
        if (!sessions) {
            sessions = new Map();
            runningByWorkspace.set(workspaceKey, sessions);
        }
        sessions.set(session.sessionId, {
            sessionId: session.sessionId,
            title: session.title?.trim() || '未命名会话',
        });
        return;
    }
    sessions?.delete(session.sessionId);
    if (sessions?.size === 0) runningByWorkspace.delete(workspaceKey);
}

export function getRunningAgentTasks(workspaceRoot: string | null | undefined): RunningAgentTask[] {
    const key = normalizeWorkspaceKey(workspaceRoot);
    if (!key) return [];
    return [...(runningByWorkspace.get(key)?.values() || [])]
        .sort((left, right) => left.title.localeCompare(right.title, 'zh-CN') || left.sessionId.localeCompare(right.sessionId));
}

/** 测试与整棵 Agent 工作区卸载时使用，避免陈旧状态造成永久误拦截。 */
export function clearAgentActivityRegistry(): void {
    runningByWorkspace.clear();
}
