import type { AgentChatParams, AgentRecoveryDiscardParams, AgentRecoveryParams, AgentSessionInfo } from './types.js';
export interface AgentWorkerInitMessage {
    type: 'init';
    requestId: string;
    session: AgentSessionInfo;
    sessionDir: string;
    paths: { serverRoot: string;
        projectRoot: string;
        configRoot: string;
    };
}
export interface AgentWorkerChatMessage {
    type: 'chat';
    requestId: string;
    params: AgentChatParams;
}
export interface AgentWorkerCancelMessage {
    type: 'cancel';
    streamId: string;
}
export interface AgentWorkerRecoveryGetMessage {
    type: 'recovery:get';
    requestId: string;
    params: AgentRecoveryParams;
}
export interface AgentWorkerRecoveryDiscardMessage {
    type: 'recovery:discard';
    requestId: string;
    params: AgentRecoveryDiscardParams;
}
export interface AgentWorkerClearMessage {
    type: 'clear';
    requestId: string;
    userId: string;
    workspaceRoot?: string;
}
export interface AgentWorkerContextUpdateMessage {
    type: 'context:update';
    requestId: string;
    context: Record<string, unknown>;
}
export interface AgentWorkerContextGetMessage {
    type: 'context:get';
    requestId: string;
    userId: string;
    workspaceRoot?: string;
}
export interface AgentWorkerShutdownMessage {
    type: 'shutdown';
    requestId: string;
}
export interface AgentSessionToolExecutionParams {
    sessionId: string;
    userId: string;
    workspaceRoot: string;
    toolName: string;
    args: Record<string, unknown>;
    traceId: string;
    runId: string;
    stepPath: string;
}
export interface AgentWorkerToolExecuteMessage {
    type: 'tool:execute';
    requestId: string;
    params: AgentSessionToolExecutionParams;
}
export interface AgentWorkerToolCancelMessage {
    type: 'tool:cancel';
    requestId: string;
}
export type AgentMainToWorkerMessage = AgentWorkerInitMessage | AgentWorkerChatMessage | AgentWorkerCancelMessage | AgentWorkerRecoveryGetMessage | AgentWorkerRecoveryDiscardMessage | AgentWorkerClearMessage | AgentWorkerContextUpdateMessage | AgentWorkerContextGetMessage | AgentWorkerToolExecuteMessage | AgentWorkerToolCancelMessage | AgentWorkerShutdownMessage;
export interface AgentWorkerResponseMessage {
    type: 'response';
    requestId: string;
    success: boolean;
    result?: unknown;
    error?: string;
}
export interface AgentWorkerEventMessage {
    type: 'event';
    sessionId: string;
    streamId: string;
    event: Record<string, unknown>;
}
export type AgentWorkerToMainMessage = AgentWorkerResponseMessage | AgentWorkerEventMessage;
export interface AgentWorkerSpawnRequest {
    session: AgentSessionInfo;
    sessionDir: string;
    paths: { serverRoot: string;
        projectRoot: string;
        configRoot: string;
    };
    env?: NodeJS.ProcessEnv;
}
export interface AgentWorkerHandle {
    readonly workerId: string;
    readonly pid?: number;
    postMessage(message: AgentMainToWorkerMessage): void;
    /** Resolves only after the OS/Electron exit event; rejects if the hard timeout expires. */
    kill(): Promise<void>;
    onMessage(listener: (message: AgentWorkerToMainMessage) => void): () => void;
    onExit(listener: (code: number | null) => void): () => void;
    getLogTail?(): string;
}
export interface AgentWorkerSpawner {
    spawn(request: AgentWorkerSpawnRequest): AgentWorkerHandle;
}
