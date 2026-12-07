/** 诊断 IPC：仅校验和转发，不在 Electron 主进程执行解析。 */
import type { IpcMain } from 'electron';
import * as path from 'path';
import {
    MAX_DIAGNOSTIC_BATCH_FILES,
    MAX_DIAGNOSTIC_CONTENT_CHARS,
    type DiagnosticsResult,
} from '@/diagnostics/diagnosticsWorkerProtocol.js';
import { getDiagnosticsWorkerClient } from '../diagnostics/diagnostics-runtime.js';

interface DiagnosticsRequest {
    filePath: string;
    content?: string;
    root?: string;
}

function resolvePath(params: DiagnosticsRequest): string {
    if (!params || typeof params.filePath !== 'string' || !params.filePath.trim()) {
        throw new Error('诊断文件路径不能为空');
    }
    if (path.isAbsolute(params.filePath)) return path.normalize(params.filePath);
    const root = typeof params.root === 'string' && path.isAbsolute(params.root) ? params.root : process.cwd();
    return path.resolve(root, params.filePath);
}

function errorResult(filePath: string, error: unknown): DiagnosticsResult {
    return {
        success: false,
        filePath,
        extension: path.extname(filePath).toLowerCase(),
        checker: 'diagnostics-worker',
        passed: false,
        summary: `诊断 Worker 执行失败：${error instanceof Error ? error.message : String(error)}`,
        diagnostics: [],
        durationMs: 0,
    };
}

export function registerDiagnosticsIpc(ipcMain: IpcMain): void {
    ipcMain.handle('diagnostics:get', async (_event, params: DiagnosticsRequest) => {
        try {
            if (params.content !== undefined && (typeof params.content !== 'string' || params.content.length > MAX_DIAGNOSTIC_CONTENT_CHARS)) {
                throw new Error(`诊断快照不能为空类型或超过 ${MAX_DIAGNOSTIC_CONTENT_CHARS} 字符`);
            }
            const filePath = resolvePath(params);
            const result = await getDiagnosticsWorkerClient().analyze({ filePath, content: params.content });
            console.log(`[DiagnosticsIPC] ${result.checker}: ${path.basename(filePath)} (${result.durationMs}ms)`);
            return result;
        } catch (error) {
            return errorResult(params?.filePath || '', error);
        }
    });

    ipcMain.handle('diagnostics:batch', async (_event, params: { filePaths: string[]; root?: string }) => {
        const filePaths = Array.isArray(params?.filePaths) ? params.filePaths.slice(0, MAX_DIAGNOSTIC_BATCH_FILES) : [];
        const results: DiagnosticsResult[] = [];
        for (const requestedPath of filePaths) {
            try {
                const filePath = resolvePath({ filePath: requestedPath, root: params.root });
                results.push(await getDiagnosticsWorkerClient().analyze({ filePath }));
            } catch (error) {
                results.push(errorResult(requestedPath, error));
            }
        }
        return results;
    });

    console.log('[DiagnosticsIPC] Diagnostics IPC handlers registered (utilityProcess backed)');
}
