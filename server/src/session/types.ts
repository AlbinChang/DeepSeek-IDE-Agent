export type AgentSessionStatus = 'idle' | 'running' | 'error';

export interface AgentSessionInfo {
    sessionId: string;
    userId: string;
    workspaceRoot: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    status?: AgentSessionStatus;
}

export interface CreateAgentSessionParams {
    userId: string;
    root: string;
    title?: string;
    sessionId?: string;
}

export interface AgentChatParams {
    sessionId: string;
    userId: string;
    userInstruct: string;
    traceId: string;
    locale?: string;
    root?: string;
    reasoningEffort?: 'default' | 'low' | 'high' | 'max';
    provider?: string;
    model?: string;
    recoveryRequestIndex?: number;
    streamId?: string;
}

export interface AgentStreamEvent {
    sessionId: string;
    streamId: string;
    seq: number;
    type: string;
    timestamp: number;
    [key: string]: unknown;
}

export interface AgentEventStreamInfo {
    sessionId: string;
    streamId: string;
    traceId?: string;
    active: boolean;
    terminal: boolean;
    eventCount: number;
    firstSeq: number;
    latestSeq: number;
    startedAt?: number;
    updatedAt?: number;
}

export interface AgentEventStreamEntry {
    seq: number;
    event: AgentStreamEvent;
}

export interface AgentEventStreamReadResult {
    entries: AgentEventStreamEntry[];
    latestSeq: number;
    hasMore: boolean;
    active: boolean;
    terminal: boolean;
}

export interface AgentRecoveryParams {
    sessionId: string;
    userId: string;
    root: string;
}

export interface AgentRecoveryDiscardParams extends AgentRecoveryParams {
    requestIndex: number;
}
