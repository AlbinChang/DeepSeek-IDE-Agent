import type { AgentSessionInfo } from '@/services/electron-bridge';

export const MAX_AGENT_SESSIONS_PER_USER = 100;

/** 按 createdAt 升序返回需要淘汰的最旧会话；新会话优先保留。 */
export function selectSessionsToEvict(
    sessions: readonly AgentSessionInfo[],
    userId: string,
    limit = MAX_AGENT_SESSIONS_PER_USER,
): AgentSessionInfo[] {
    const owned = sessions
        .filter(session => session.userId === userId)
        .sort((left, right) => left.createdAt - right.createdAt || left.sessionId.localeCompare(right.sessionId));
    return owned.slice(0, Math.max(0, owned.length - limit));
}

export function activeSessionStorageKey(userId: string, workspaceKey: string): string {
    return `agent-active-session:${userId}:${workspaceKey}`;
}
