/** Agent session IPC: main process routes metadata and worker messages only. */
import { IpcMain, BrowserWindow } from 'electron';
import type {
    AgentChatParams,
    AgentRecoveryDiscardParams,
    AgentRecoveryParams,
    CreateAgentSessionParams,
    StageAgentImagesParams,
} from '@/session/types.js';
import { configureAgentSessionRuntime } from '../agent/agent-runtime.js';
import { getLikeC4Runtime } from '../likec4/likec4-runtime.js';
import { sendToRenderer } from '../renderer-events.js';

function errorResult(error: unknown): { success: false; error: string } {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
}

export function registerAgentIpc(ipcMain: IpcMain, mainWindow: BrowserWindow) {
    const manager = configureAgentSessionRuntime((event) => {
        if (event?.type === 'annotation' && (event as any).method === 'likec4/preview') {
            const root = (event as any).params?.root;
            if (typeof root === 'string' && root.trim()) {
                void getLikeC4Runtime()?.openPreview(root).catch((error) => {
                    console.error('[LikeC4] Failed to open preview:', error);
                });
            }
        }
        // 动态读取当前窗口：注册期捕获的 mainWindow 在窗口重建后会失效。
        void mainWindow;
        sendToRenderer('agent:event', event);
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

    ipcMain.handle('agent:images:stage', async (_event, params: StageAgentImagesParams) => {
        try {
            const { attachments } = await manager.stageImages(params);
            return { success: true, attachments };
        } catch (error) { return errorResult(error); }
    });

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
