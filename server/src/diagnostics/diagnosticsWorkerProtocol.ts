/** Electron 主进程与诊断 utilityProcess 之间的可序列化协议。 */
export const DIAGNOSTICS_WORKER_PROTOCOL_VERSION = 1;
export const MAX_DIAGNOSTIC_CONTENT_CHARS = 2000000;
export const MAX_DIAGNOSTIC_BATCH_FILES = 20;
export interface DiagnosticEntry {
    line?: number;
    column?: number;
    message: string;
    severity: 'error' | 'warning' | 'info';
    code?: string;
}
export interface DiagnosticsResult {
    success: boolean;
    filePath: string;
    extension: string;
    checker: string;
    passed: boolean;
    summary: string;
    diagnostics: DiagnosticEntry[];
    durationMs: number;
    /** 真实 Worker 进程 ID，供诊断与进程级 E2E 验证。 */
    workerPid?: number;
}
export interface DiagnosticsAnalyzeParams {
    /** 主进程解析后的绝对路径。 */
    filePath: string;
    /** 提供时检查未保存的编辑器快照；否则保留磁盘级检查语义。 */
    content?: string;
}
export type MainToDiagnosticsWorkerMessage = {
    type: 'diagnostics.analyze';
    requestId: string;
    params: DiagnosticsAnalyzeParams;
} | { type: 'diagnostics.shutdown';
};
export type DiagnosticsWorkerToMainMessage = {
    type: 'worker.ready';
    protocolVersion: typeof DIAGNOSTICS_WORKER_PROTOCOL_VERSION;
    pid: number;
} | { type: 'diagnostics.analyze.result';
    requestId: string;
    result: DiagnosticsResult;
} | { type: 'worker.error';
    requestId?: string;
    message: string;
};
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}
export function isMainToDiagnosticsWorkerMessage(value: unknown): value is MainToDiagnosticsWorkerMessage {
    if (!isRecord(value) || typeof value.type !== 'string')
        return false;
    if (value.type === 'diagnostics.shutdown')
        return true;
    if (value.type !== 'diagnostics.analyze')
        return false;
    if (typeof value.requestId !== 'string' || value.requestId.length === 0 || !isRecord(value.params))
        return false;
    return typeof value.params.filePath === 'string'
        && value.params.filePath.length > 0
        && (value.params.content === undefined || typeof value.params.content === 'string');
}
export function isDiagnosticsWorkerToMainMessage(value: unknown): value is DiagnosticsWorkerToMainMessage {
    if (!isRecord(value) || typeof value.type !== 'string')
        return false;
    if (value.type === 'worker.ready') {
        return value.protocolVersion === DIAGNOSTICS_WORKER_PROTOCOL_VERSION && typeof value.pid === 'number';
    }
    if (value.type === 'worker.error') { return typeof value.message === 'string'
            && (value.requestId === undefined || typeof value.requestId === 'string');
    }
    return value.type === 'diagnostics.analyze.result'
        && typeof value.requestId === 'string'
        && isRecord(value.result)
        && typeof value.result.filePath === 'string'
        && Array.isArray(value.result.diagnostics);
}
