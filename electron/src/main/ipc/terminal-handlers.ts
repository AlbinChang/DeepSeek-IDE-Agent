/**
 * Terminal IPC 适配层。
 *
 * 主进程只做 Renderer 路由和 Worker 监督；node-pty、PowerShell、输出缓冲、
 * 输入/resize、快照及空闲清理由 terminalWorker.cjs 独立进程执行。
 */
import { IpcMain, BrowserWindow, WebContents } from 'electron';
import { PROJECT_ROOT } from '../index.js';
import type { TerminalWorkerClient } from '../terminal/TerminalWorkerClient.js';
import { getTerminalWorkerClient } from '../terminal/terminal-runtime.js';

export function registerTerminalIpc(ipcMain: IpcMain, mainWindow: BrowserWindow) {
    const routes = new Map<string, WebContents>();
    const observedSenders = new WeakSet<WebContents>();
    let client: TerminalWorkerClient | undefined;

    const resolveClient = (): TerminalWorkerClient => {
        if (client) return client;
        client = getTerminalWorkerClient({
            defaultWorkDir: PROJECT_ROOT,
            onEvent: (event) => {
                const target = routes.get(event.sessionId)
                    || (!mainWindow.isDestroyed() ? mainWindow.webContents : undefined);
                if (target && !target.isDestroyed()) {
                    target.send('terminal:output', event.type === 'terminal.output'
                        ? { sessionId: event.sessionId, data: event.data, type: 'delta' }
                        : { sessionId: event.sessionId, data: '', type: 'exit', exitCode: event.exitCode });
                }
                if (event.type === 'terminal.exit') routes.delete(event.sessionId);
            },
            onError: (message) => console.error('[TerminalWorker]', message),
        });
        return client;
    };

    ipcMain.handle('terminal:create', async (event, params: {
        userId: string;
        sessionId?: string;
        workDir?: string;
        cols?: number;
        rows?: number;
    }) => {
        try {
            const worker = resolveClient();
            const result = await worker.create(params);
            if (result.success) {
                if (event.sender.isDestroyed()) {
                    worker.destroy(result.sessionId);
                    return { success: false, error: 'Renderer was destroyed' };
                }
                routes.set(result.sessionId, event.sender);
                if (!observedSenders.has(event.sender)) {
                    observedSenders.add(event.sender);
                    event.sender.once('destroyed', () => {
                        for (const [sessionId, sender] of Array.from(routes)) {
                            if (sender !== event.sender) continue;
                            routes.delete(sessionId);
                            client?.destroy(sessionId);
                        }
                    });
                }
            }
            return result;
        } catch (error) {
            console.error('[TerminalIPC] Error creating terminal:', error);
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });

    ipcMain.on('terminal:input', (_event, params: { sessionId: string; data: string }) => {
        try { resolveClient().input(params.sessionId, params.data); } catch (error) { console.error(error); }
    });

    ipcMain.on('terminal:resize', (_event, params: { sessionId: string; cols: number; rows: number }) => {
        try { resolveClient().resize(params.sessionId, params.cols, params.rows); } catch (error) { console.error(error); }
    });

    ipcMain.on('terminal:destroy', (_event, sessionId: string) => {
        routes.delete(sessionId);
        try { resolveClient().destroy(sessionId); } catch (error) { console.error(error); }
    });

    ipcMain.handle('terminal:snapshot', async (_event, sessionId: string) => {
        try { return await resolveClient().snapshot(sessionId); } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });

    console.log('[TerminalIPC] Terminal IPC handlers registered (utilityProcess worker)');
}
