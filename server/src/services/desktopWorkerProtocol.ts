/**
 * 主进程 <-> agent-desktop MCP Worker 协议。
 *
 * 协议消息可 JSON 序列化，并由 Electron / child_process / 测试共用。
 * 每个进程与每条主到 worker 请求都绑定非空 Agent sessionId/sessionDir，
 * 防止监督器重建或共享宿主进程时跨会话复用连接。
 */

import * as path from 'node:path';

export const DESKTOP_WORKER_PROTOCOL_VERSION = 2;

export interface DesktopWorkerSessionScope {
    sessionId: string;
    sessionDir: string;
}

/** Worker 内启动 agent-desktop MCP CLI 所需的参数 */
export interface DesktopMcpLaunchConfig {
    command: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
}

interface DesktopWorkerRequestBase {
    requestId: string;
    scope: DesktopWorkerSessionScope;
}

export type DesktopWorkerConnectRequest = DesktopWorkerRequestBase & {
    type: 'mcp.connect';
    config: DesktopMcpLaunchConfig;
};

export type DesktopWorkerCallRequest = DesktopWorkerRequestBase & {
    type: 'mcp.call';
    name: string;
    args: Record<string, unknown>;
    timeoutMs: number;
};

export type DesktopWorkerCancelRequest = DesktopWorkerRequestBase & {
    type: 'mcp.cancel';
    targetRequestId: string;
};

export type DesktopWorkerRestartRequest = DesktopWorkerRequestBase & {
    type: 'mcp.restart';
    reason?: string;
};

export type DesktopWorkerDisposeRequest = DesktopWorkerRequestBase & {
    type: 'mcp.dispose';
};

export type DesktopWorkerPingRequest = {
    type: 'worker.ping';
    seq: number;
    scope: DesktopWorkerSessionScope;
};

export type MainToWorkerMessage =
    | DesktopWorkerConnectRequest
    | DesktopWorkerCallRequest
    | DesktopWorkerCancelRequest
    | DesktopWorkerRestartRequest
    | DesktopWorkerDisposeRequest
    | DesktopWorkerPingRequest;

export interface DesktopNativeToolDescriptor {
    name: string;
    description?: string;
    inputSchema: {
        type: 'object';
        properties?: Record<string, unknown>;
        required?: string[];
    };
}

export interface DesktopNativeResourceDescriptor {
    uri: string;
    name: string;
    description?: string;
    mimeType?: string;
}

export interface DesktopNativePromptDescriptor {
    name: string;
    description?: string;
    arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface DesktopWorkerConnectResult {
    tools: DesktopNativeToolDescriptor[];
    resources: DesktopNativeResourceDescriptor[];
    prompts: DesktopNativePromptDescriptor[];
    pid: number | null;
    durationMs: number;
}

export type DesktopWorkerErrorCode =
    | 'mcp_not_connected'
    | 'mcp_connect_failed'
    | 'tool_timeout'
    | 'tool_cancelled'
    | 'tool_error';

export type WorkerToMainMessage =
    | {
        type: 'worker.ready';
        protocolVersion: number;
        pid: number;
        sessionId?: string;
        sessionDir?: string;
    }
    | { type: 'worker.pong'; seq: number }
    | {
        type: 'mcp.result';
        requestId: string;
        ok: boolean;
        data?: unknown;
        error?: string;
        code?: DesktopWorkerErrorCode;
        durationMs: number;
    }
    | { type: 'mcp.state'; connected: boolean; reason?: string }
    | { type: 'worker.log'; level: 'info' | 'warn' | 'error'; message: string };

export interface DesktopWorkerHandle {
    readonly pid?: number;
    postMessage(message: MainToWorkerMessage): void;
    onMessage(listener: (message: WorkerToMainMessage) => void): () => void;
    onExit(listener: (code: number | null) => void): () => void;
    kill(): void;
}

export interface DesktopWorkerSpawnRequest extends DesktopWorkerSessionScope {
    userId: string;
    workspaceRoot: string;
}

export interface DesktopWorkerSpawner {
    spawn(request: DesktopWorkerSpawnRequest): DesktopWorkerHandle;
}

/** 每次 spawn 都重新绑定环境，不能沿用其他会话或首次启动时的身份。 */
export function buildDesktopWorkerEnv(
    request: DesktopWorkerSpawnRequest,
    baseEnv: NodeJS.ProcessEnv,
): Record<string, string> {
    const env = Object.fromEntries(
        Object.entries(baseEnv).filter(([, value]) => typeof value === 'string'),
    ) as Record<string, string>;
    const tempDir = path.join(request.sessionDir, 'tools', 'desktop', 'temp');
    env.AGENT_SESSION_ID = request.sessionId;
    env.AGENT_SESSION_DIR = request.sessionDir;
    env.DESKTOP_SESSION_ID = request.sessionId;
    env.DESKTOP_SESSION_DIR = request.sessionDir;
    env.DESKTOP_USER_ID = request.userId;
    env.DESKTOP_WORKSPACE_ROOT = request.workspaceRoot;
    env.TEMP = tempDir;
    env.TMP = tempDir;
    return env;
}

export function desktopWorkerServiceName(prefix: string, sessionId: string): string {
    const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    if (!safeSessionId) throw new Error('Desktop worker serviceName requires a non-empty sessionId');
    return `${prefix}-${safeSessionId}-${process.pid}`;
}

/** 仅为完全缺失身份的旧 worker.ready 补全字段；Worker 已上报的身份必须原样交给 Client 校验。 */
export function bindDesktopWorkerReadyScope(
    value: unknown,
    scope: DesktopWorkerSessionScope,
): unknown {
    if (!isObject(value) || value.type !== 'worker.ready') return value;
    if (value.sessionId !== undefined || value.sessionDir !== undefined) return value;
    return { ...value, sessionId: scope.sessionId, sessionDir: scope.sessionDir };
}

const MAIN_TO_WORKER_TYPES = new Set<MainToWorkerMessage['type']>([
    'mcp.connect', 'mcp.call', 'mcp.cancel', 'mcp.restart', 'mcp.dispose', 'worker.ping',
]);
const WORKER_TO_MAIN_TYPES = new Set<WorkerToMainMessage['type']>([
    'worker.ready', 'worker.pong', 'mcp.result', 'mcp.state', 'worker.log',
]);

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasSessionScope(value: unknown): value is DesktopWorkerSessionScope {
    return isObject(value)
        && typeof value.sessionId === 'string' && value.sessionId.trim().length > 0
        && typeof value.sessionDir === 'string' && value.sessionDir.trim().length > 0;
}

/** 在 worker 内把请求身份与实际 spawn env 比对；宿主共享进程不设置 DESKTOP_SESSION_*。 */
function matchesWorkerProcessScope(scope: DesktopWorkerSessionScope): boolean {
    const sessionId = String(process.env.DESKTOP_SESSION_ID || '').trim();
    const sessionDir = String(process.env.DESKTOP_SESSION_DIR || '').trim();
    if (!sessionId && !sessionDir) return true;
    return scope.sessionId === sessionId && scope.sessionDir === sessionDir;
}

export function isMainToWorkerMessage(value: unknown): value is MainToWorkerMessage {
    if (!isObject(value) || typeof value.type !== 'string') return false;
    const type = value.type;
    if (!MAIN_TO_WORKER_TYPES.has(type as MainToWorkerMessage['type']) || !hasSessionScope(value.scope)) return false;
    if (!matchesWorkerProcessScope(value.scope)) return false;
    switch (type) {
        case 'mcp.connect': {
            const config = isObject(value.config) ? value.config : null;
            return typeof value.requestId === 'string' && value.requestId.length > 0
                && Boolean(config)
                && typeof config!.command === 'string' && config!.command.trim().length > 0
                && Array.isArray(config!.args) && config!.args.every((arg) => typeof arg === 'string')
                && typeof config!.cwd === 'string'
                && isObject(config!.env);
        }
        case 'mcp.call':
            return typeof value.requestId === 'string' && value.requestId.length > 0
                && typeof value.name === 'string' && isObject(value.args)
                && typeof value.timeoutMs === 'number' && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0;
        case 'mcp.cancel':
            return typeof value.requestId === 'string' && value.requestId.length > 0
                && typeof value.targetRequestId === 'string';
        case 'mcp.restart':
        case 'mcp.dispose':
            return typeof value.requestId === 'string' && value.requestId.length > 0;
        case 'worker.ping':
            return typeof value.seq === 'number';
        default:
            return false;
    }
}

export function isWorkerToMainMessage(value: unknown): value is WorkerToMainMessage {
    if (!isObject(value) || typeof value.type !== 'string') return false;
    const type = value.type;
    if (!WORKER_TO_MAIN_TYPES.has(type as WorkerToMainMessage['type'])) return false;
    switch (type) {
        case 'worker.ready':
            return typeof value.protocolVersion === 'number'
                && (value.sessionId === undefined || typeof value.sessionId === 'string')
                && (value.sessionDir === undefined || typeof value.sessionDir === 'string');
        case 'worker.pong':
            return typeof value.seq === 'number';
        case 'mcp.result':
            return typeof value.requestId === 'string' && typeof value.ok === 'boolean';
        case 'mcp.state':
            return typeof value.connected === 'boolean';
        case 'worker.log':
            return typeof value.message === 'string';
        default:
            return false;
    }
}
