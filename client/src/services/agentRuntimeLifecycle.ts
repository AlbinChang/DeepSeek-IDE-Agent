/** Renderer-side tombstones prevent late IPC completions from recreating evicted sessions. */
const tombstonedSessions = new Set<string>();

export function tombstoneAgentSession(sessionId: string): void {
    if (sessionId) tombstonedSessions.add(sessionId);
}

export function isAgentSessionTombstoned(sessionId: string): boolean {
    return tombstonedSessions.has(sessionId);
}

export function instructHistoryStorageKey(sessionId: string): string {
    return `instruct_history_session_${encodeURIComponent(sessionId)}`;
}

export const MAX_MOUNTED_IDLE_RUNTIMES = 8;

/** Keep active/running runtimes; demount least-recently visited idle runtimes. */
export function selectMountedRuntimeIds(
    visited: readonly string[],
    running: ReadonlySet<string>,
    activeSessionId: string,
    limit = MAX_MOUNTED_IDLE_RUNTIMES,
): { mounted: Set<string>; demount: string[] } {
    const protectedIds = new Set([...running, activeSessionId]);
    const mounted = new Set(visited.filter(id => protectedIds.has(id)));
    for (const id of [...visited].reverse()) {
        if (mounted.size >= Math.max(limit, protectedIds.size)) break;
        mounted.add(id);
    }
    return { mounted, demount: visited.filter(id => !mounted.has(id)) };
}
