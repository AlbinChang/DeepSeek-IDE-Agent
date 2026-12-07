/** Agent session IPC: main process routes metadata and worker messages only. */
import { IpcMain, BrowserWindow } from 'electron';
import type {
    AgentChatParams,
    AgentRecoveryDiscardParams,
    AgentRecoveryParams,
    CreateAgentSessionParams,
} from '@/session/types.js';
import { configureAgentSessionRuntime } from '../agent/agent-runtime.js';

function errorResult(error: unknown): { success: false; error: string } {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
}

export function registerAgentIpc(ipcMain: IpcMain, mainWindow: BrowserWindow) {
    const manager = configureAgentSessionRuntime((event) => {
        if (!mainWindow.isDestroyed()) mainWindow.webContents.send('agent:event', event);
    });

    ipcMain.handle('agent:session:create', async (_event, params: CreateAgentSessionParams) => {
        try {
            const { session, evicted } = await manager.createSession(params);
            return { success: true, session, evicted };
        } catch (error) { return errorResult(error); }
    });

    ipcMain.handle('agent:session:list', async (_event, params: { userId: string }) => {
        try { return { success: true, sessions: await manager.listSessions(params.userId) }; }
        catch (error) { return errorResult(error); }
    });

    ipcMain.handle('agent:session:update', async (_event, params: { sessionId: string; title?: string }) => {
        try { return { success: true, session: await manager.updateSession(params.sessionId, params.title) }; }
        catch (error) { return errorResult(error); }
    });

    ipcMain.handle('agent:session:delete', async (_event, params: { sessionId: string }) => {
        try {
            await manager.deleteSession(params.sessionId);
            return { success: true };
        } catch (error) { return errorResult(error); }
    });

    ipcMain.handle('agent:events:list', async (_event, params: { sessionId: string }) => {
        try { return { success: true, streams: await manager.listEventStreams(params.sessionId) }; }
        catch (error) { return errorResult(error); }
    });

    ipcMain.handle('agent:events:read', async (_event, params: {
        sessionId: string;
        streamId: string;
        afterSeq?: number;
        limit?: number;
    }) => {
        try {
            const result = await manager.readEventStream(params.sessionId, params.streamId, params.afterSeq, params.limit);
            return { success: true, ...result };
        } catch (error) { return errorResult(error); }
    });

    ipcMain.handle('agent:chat', async (_event, params: AgentChatParams) => {
        return manager.startChat(params);
    });

    ipcMain.on('agent:cancel', (_event, streamId: string) => manager.cancel(streamId));

    ipcMain.handle('agent:clear', async (_event, params: { sessionId: string; userId: string; workspaceRoot?: string }) => {
        try {
            await manager.clearSession(params);
            return { success: true };
        } catch (error) { return errorResult(error); }
    });

    ipcMain.handle('agent:recovery:get', async (_event, params: AgentRecoveryParams) => {
        try { return await manager.getRecovery(params); }
        catch (error) { return { ...errorResult(error), recovery: null }; }
    });

    ipcMain.handle('agent:recovery:discard', async (_event, params: AgentRecoveryDiscardParams) => {
        try { return await manager.discardRecovery(params); }
        catch (error) { return errorResult(error); }
    });

    console.log('[AgentIPC] Session-scoped Agent worker IPC handlers registered');
}
