/**
 * Electron 主进程与终端 utilityProcess 之间的可序列化协议。
 * 该模块不依赖 Electron 或 node-pty，可在普通 Node 测试中使用。
 */
export const TERMINAL_WORKER_PROTOCOL_VERSION = 1;

export interface TerminalCreateParams {
    userId: string;
    sessionId?: string;
    workDir?: string;
    cols?: number;
    rows?: number;
}

export type TerminalCreateResult =
    | {
        success: true;
        sessionId: string;
        cwd: string;
        workerPid: number;
        shellPid?: number;
    }
    | { success: false; error: string };

export interface TerminalOutputChunk {
    data: string;
    timestamp: number;
}

export type TerminalSnapshotResult =
    | {
        success: true;
        sessionId: string;
        cwd: string;
        outputBuffer: TerminalOutputChunk[];
    }
    | { success: false; error: string };

export type MainToTerminalWorkerMessage =
    | { type: 'terminal.create'; requestId: string; params: TerminalCreateParams }
    | { type: 'terminal.input'; sessionId: string; data: string }
    | { type: 'terminal.resize'; sessionId: string; cols: number; rows: number }
    | { type: 'terminal.destroy'; sessionId: string }
    | { type: 'terminal.snapshot'; requestId: string; sessionId: string }
    | { type: 'terminal.shutdown' };

export type TerminalWorkerToMainMessage =
    | {
        type: 'worker.ready';
        protocolVersion: typeof TERMINAL_WORKER_PROTOCOL_VERSION;
        pid: number;
    }
    | { type: 'terminal.create.result'; requestId: string; result: TerminalCreateResult }
    | { type: 'terminal.output'; sessionId: string; data: string }
    | { type: 'terminal.exit'; sessionId: string; exitCode: number }
    | { type: 'terminal.snapshot.result'; requestId: string; result: TerminalSnapshotResult }
    | { type: 'worker.error'; message: string; sessionId?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isRequest(value: Record<string, unknown>): boolean {
    return typeof value.requestId === 'string' && value.requestId.length > 0;
}

function isSession(value: Record<string, unknown>): boolean {
    return typeof value.sessionId === 'string' && value.sessionId.length > 0;
}

export function isMainToTerminalWorkerMessage(value: unknown): value is MainToTerminalWorkerMessage {
    if (!isRecord(value) || typeof value.type !== 'string') return false;
    switch (value.type) {
        case 'terminal.create':
            return isRequest(value) && isRecord(value.params) && typeof value.params.userId === 'string';
        case 'terminal.input':
            return isSession(value) && typeof value.data === 'string';
        case 'terminal.resize':
            return isSession(value) && typeof value.cols === 'number' && typeof value.rows === 'number';
        case 'terminal.destroy':
            return isSession(value);
        case 'terminal.snapshot':
            return isRequest(value) && isSession(value);
        case 'terminal.shutdown':
            return true;
        default:
            return false;
    }
}

export function isTerminalWorkerToMainMessage(value: unknown): value is TerminalWorkerToMainMessage {
    if (!isRecord(value) || typeof value.type !== 'string') return false;
    switch (value.type) {
        case 'worker.ready':
            return value.protocolVersion === TERMINAL_WORKER_PROTOCOL_VERSION && typeof value.pid === 'number';
        case 'terminal.create.result':
        case 'terminal.snapshot.result':
            return isRequest(value) && isRecord(value.result) && typeof value.result.success === 'boolean';
        case 'terminal.output':
            return isSession(value) && typeof value.data === 'string';
        case 'terminal.exit':
            return isSession(value) && typeof value.exitCode === 'number';
        case 'worker.error':
            return typeof value.message === 'string';
        default:
            return false;
    }
}
