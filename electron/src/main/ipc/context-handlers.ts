/**
 * Context & Completion IPC Handlers
 *
 * 编辑器上下文同步 + AI 代码补全。
 * 编辑器上下文统一写入 AgentService.contextStore（LiveContextStore），
 * 主进程内不再维护第二份 userContexts 镜像，避免状态分叉。
 */
import { IpcMain, BrowserWindow } from 'electron';
import { CompletionService } from '@/services/CompletionService.js';
import { sendToRenderer } from '../renderer-events.js';

interface EditorContext {
    sessionId?: string;
    userId: string;
    currentFile?: string | null;
    selection?: {
        startLine: number;
        startColumn: number;
        endLine: number;
        endColumn: number;
    } | null;
    workspaceRoot?: string;
    timestamp: number;
}


export function registerContextIpc(ipcMain: IpcMain, _mainWindow: BrowserWindow) {

    // ── 更新编辑器上下文 ──
    ipcMain.on('context:update', (_event, context: EditorContext) => {
        void (async () => {
            if (!context.sessionId) {
                console.warn('[ContextIPC] Ignoring legacy context:update without sessionId');
                return;
            }
            const { getAgentSessionManager } = await import('../agent/agent-runtime.js');
            await getAgentSessionManager().updateContext(context.sessionId, context as unknown as Record<string, unknown>);
        })().catch((error: unknown) => {
            console.warn('[ContextIPC] Failed to update editor context:', error);
        });

// 广播给当前活跃窗口（窗口重建后注册期引用会失效）
        sendToRenderer('context:broadcast', context);
    });

    // ── 获取当前上下文 ──
    ipcMain.handle('context:get', async (_event, params: { sessionId?: string; userId: string; workspaceRoot?: string }) => {
        try {
            if (!params.sessionId) {
                console.warn('[ContextIPC] Returning empty context for legacy context:get without sessionId');
                return { success: true, context: null };
            }
            const { getAgentSessionManager } = await import('../agent/agent-runtime.js');
            return await getAgentSessionManager().getContext(params.sessionId, params.userId, params.workspaceRoot);
        } catch (error: any) {
            return { success: false, context: null, error: error?.message || String(error) };
        }
    });

    console.log('[ContextIPC] Context IPC handlers registered');
}

// ── 代码补全（对接 CompletionService） ──
export function registerCompletionIpc(ipcMain: IpcMain, _mainWindow: BrowserWindow) {
    
    const activeCompletions = new Map<string, AbortController>();

    // ── 请求代码补全 ──
    ipcMain.handle('completion:request', async (_event, params: {
        userId: string;
        filePath: string;
        position: { line: number; column: number };
        context?: string;
        root?: string;
    }) => {
        const completionId = `comp-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
        
        console.log(`[CompletionIPC] Completion requested: ${completionId}, file=${params.filePath}`);
        
        if (params.root) {
            const controller = new AbortController();
            activeCompletions.set(completionId, controller);
            (async () => {
                try {
const text = await CompletionService.getCompletion({
                        workspaceRoot: params.root,
                        userId: params.userId,
                        prefix: params.context || '',
                        suffix: '',
                        filePath: params.filePath,
                        // cancel 必须真正打断 HTTP 请求，而不是只丢弃结果
                        signal: controller.signal,
                    });
if (!controller.signal.aborted) {
                        sendToRenderer('completion:result', {
                            completionId,
                            text: text || '',
                            isFinal: true,
                        });
                    }
                } catch (err: any) {
                    console.error('[CompletionIPC] Completion error:', err);
if (!controller.signal.aborted) {
                        sendToRenderer('completion:result', {
                            completionId,
                            text: '',
                            error: err?.message || 'Completion failed',
                            isFinal: true,
                        });
                    }
                } finally {
                    activeCompletions.delete(completionId);
                }
            })();
        } else {
setTimeout(() => {
                sendToRenderer('completion:result', {
                    completionId,
                    text: '',
                    isFinal: true,
                });
            }, 50);
        }

        return completionId;
    });

    // ── 取消补全 ──
    ipcMain.on('completion:cancel', (_event, completionId: string) => {
        const controller = activeCompletions.get(completionId);
        if (controller) {
            controller.abort();
            activeCompletions.delete(completionId);
        }
    });

    console.log('[CompletionIPC] Completion IPC handlers registered');
}
