/**
 * Electron Bridge Service
 *
 * 桌面应用专用桥接层 —— 通过 IPC 调用主进程能力。
 * 重构后已移除 Web HTTP/SSE/WS 回退路径，仅保留 IPC 直连。
 */
// ── 获取 preload 注入的 electronAPI ──
const api: any = (window as any).electronAPI || null;
console.log(`[ElectronBridge] IPC ready (api=${!!api})`);
/** 安全调用 IPC 方法 */
function getIpcApi(): any { const currentApi = api || (window as any).electronAPI;
    if (!currentApi) { throw new Error('[ElectronBridge] window.electronAPI 未注入。' +
            '请确认 preload 脚本已正确加载（DevTools → Sources → preload.cjs）。');
    }
    return currentApi;
}
async function callIpc(method: string, args: any[]): Promise<any> { const ipcApi = getIpcApi();
    const fn = ipcApi[method];
    if (typeof fn !== 'function') {
        throw new Error(`[ElectronBridge] electronAPI.${method} 不是函数。` +
            `可用方法: ${Object.keys(ipcApi).join(', ')}`);
    }
    return fn(...args);
}
import type { FileTreeComputeRequest, FileTreeComputeResult } from '../../../server/src/filetree/fileTreeWorkerProtocol';
import type { GitCommitMessageResult, GitDiffResult, GitDiffScope, GitStatusPageParams, GitStatusPageResult, GitStatusSnapshot, } from '../types/git';
async function callGit(method: string, params: unknown): Promise<any> {
    const response = await callIpc(method, [params]);
    if (!response?.success) { const error = new Error(response?.error || 'Git 操作失败') as Error & { code?: string;
        };
        error.code = response?.code;
        throw error;
    }
    return response.data;
}
// ── 事件类型 ──
export type AgentSSEEventType = 'init' | 'stage' | 'reasoning' | 'text' | 'attempt_reset' | 'annotation' | 'notice' | 'progress' | 'usage' | 'error' | 'done' | 'heartbeat';
/** token 用量载荷（与 server/src/utils/TokenUsage.ts 的 TokenUsage 对齐） */
export interface AgentTokenUsage {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
}
export interface AgentSessionInfo {
    sessionId: string;
    userId: string;
    workspaceRoot: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    status?: 'idle' | 'running' | 'error';
}
/** 视觉理解模式：主进程暂存（staging）后的图片附件元数据，字节本身不回传渲染进程。 */
export interface VisionAttachment {
    attachmentId: string;
    name: string;
    size: number;
    /** 仅渲染进程使用的字节指纹，用于跨 paste 事件去重，不进入后端协议。 */
    contentHash?: string;
    /** 本地 Blob URL，仅用于悬浮预览；发送和持久化时剔除。 */
    previewUrl?: string;
}
export interface StageAgentImagesParams {
    sessionId: string;
    images: { name: string;
        data: Uint8Array;
    }[];
}
export interface StageAgentImagesResult {
    success: boolean;
    attachments?: VisionAttachment[];
    error?: string;
}
export interface AgentSSEPayload {
    sessionId: string;
    streamId: string;
    /** Monotonic within one persisted stream, starting at 1. */
    seq?: number;
    type: AgentSSEEventType;
    content?: string;
    traceId?: string;
    model?: string;
    method?: string;
    /** 结构化事件码（如 notice 的 MODEL_SUBSTITUTION） */
    code?: string;
    params?: any;
    channel?: 'content' | 'reasoning' | 'tool_arguments' | 'complete';
    receivedChars?: number;
    contentChars?: number;
    reasoningChars?: number;
    toolArgumentChars?: number;
    deltaChars?: number;
    toolName?: string;
    turn?: number;
    timestamp: number;
    isFinal?: boolean;
    /** 每次模型调用结束的增量用量；done 事件上则为整轮汇总用量 */
    usage?: AgentTokenUsage;
}
export interface AgentStreamEvent extends AgentSSEPayload {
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
export interface AgentEventStreamListResult {
    success: boolean;
    streams?: AgentEventStreamInfo[];
    error?: string;
}
export interface AgentEventStreamReadResult {
    success: boolean;
    entries?: AgentEventStreamEntry[];
    latestSeq?: number;
    hasMore?: boolean;
    active?: boolean;
    terminal?: boolean;
    error?: string;
}
export interface AgentRecoveryInfo {
    requestIndex: number;
    userId: string;
    modelId: string;
    providerId?: string;
    agentStage: '主Agent' | '评估Agent' | '工作流步骤';
    timestamp: number;
    traceId?: string;
}
// ── Workflow ──
export type WorkflowRunStatus = 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type WorkflowStepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'waiting_approval' | 'cancelled';
export interface WorkflowInputDefinition {
    name: string;
    type?: string;
    description?: string;
    required?: boolean;
    default?: unknown;
}
export interface WorkflowSummary {
    name: string;
    path: string;
    title?: string;
    summary?: string;
    version?: string;
    namespace?: string;
    topic?: string;
    scenario?: string;
    layout?: 'hierarchical' | 'legacy-directory' | 'legacy-root';
    inputs: WorkflowInputDefinition[];
    stepCount: number;
}
export interface WorkflowValidationIssue {
    path: string;
    message: string;
    severity: 'error' | 'warning';
}
export interface WorkflowValidationResult {
    ok: boolean;
    issues: WorkflowValidationIssue[];
    validator: 'builtin';
}
export interface WorkflowDetail {
    summary: WorkflowSummary;
    yaml: string;
    validation: WorkflowValidationResult;
    graph?: { mermaid: string;
        truncated: boolean;
    };
}
export interface WorkflowStepInfo {
    path: string;
    name: string;
    status: WorkflowStepStatus;
    attempts: number;
    startedAt?: number;
    finishedAt?: number;
    output?: unknown;
    outputPreview?: string;
    error?: string;
    tolerated?: boolean;
    skipReason?: string;
    usage?: WorkflowUsage;
}
export interface WorkflowRunInfo {
    schemaVersion: 1;
    runId: string;
    workflow: { name: string;
        title?: string;
        version?: string;
        namespace?: string;
        path: string;
    };
    workflowName: string;
    workflowPath?: string;
    trigger?: { type: 'interval' | 'file';
        id: string;
    };
    userId: string;
    root: string;
    status: WorkflowRunStatus;
    inputs: Record<string, unknown>;
    resumeInputsRequired?: boolean;
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
    currentTask?: string;
    steps: WorkflowStepInfo[];
    checkpoint?: WorkflowCheckpoint;
    approval?: WorkflowApprovalState;
    usage?: WorkflowUsage;
    error?: string;
    position?: number;
    worker?: { workerId: string;
        pid?: number;
    };
    lastSeq?: number;
    events?: WorkflowEvent[];
}
export interface WorkflowUsage {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
}
export interface WorkflowApprovalState {
    stepPath: string;
    message?: string;
    risk?: string;
    requestedAt: number;
}
export interface WorkflowCheckpoint {
    nextStepIndex: number;
    context: Record<string, unknown>;
    completedPaths: string[];
    replayFromStep?: boolean;
    resumeError?: string;
}
export interface WorkflowEvent {
    runId: string;
    seq: number;
    type: string;
    timestamp: number;
    [key: string]: unknown;
}
export interface WorkflowWorkerStats {
    workerId: string;
    pid?: number;
    runId?: string;
    memMB?: number;
    cpu?: number;
}
export interface WorkflowRunParams {
    userId: string;
    root?: string;
    name: string;
    inputs?: Record<string, unknown>;
    provider?: string;
    model?: string;
    reasoningEffort?: 'default' | 'low' | 'high' | 'max';
    wait?: boolean;
    timeoutSeconds?: number;
    concurrencyGroup?: string;
}
export interface WorkflowRuntimeStats {
    active: number;
    queued: number;
    workers: WorkflowWorkerStats[];
}
// ── 统一接口（仅 IPC 路径） ──
export const electronBridge = {
    // 兼容旧代码的 isElectron 字段，始终为 true
    isElectron: true,
    // ═══ Agent Chat ═══
    async createAgentSession(params: { userId: string;
        root: string;
        title?: string;
        sessionId?: string;
    }): Promise<{ success: boolean;
        session?: AgentSessionInfo;
        evicted?: AgentSessionInfo[];
        error?: string;
    }> { return callIpc('createAgentSession', [params]);
    }, async listAgentSessions(params: { userId: string;
    }): Promise<{ success: boolean;
        sessions?: AgentSessionInfo[];
        error?: string;
    }> { return callIpc('listAgentSessions', [params]);
    }, async updateAgentSession(params: { sessionId: string;
        title?: string;
    }): Promise<{ success: boolean;
        session?: AgentSessionInfo;
        error?: string;
    }> { return callIpc('updateAgentSession', [params]);
    }, async deleteAgentSession(params: { sessionId: string;
    }): Promise<{ success: boolean;
        error?: string;
    }> { return callIpc('deleteAgentSession', [params]);
    }, async startAgentChat(params: { sessionId: string;
        userId: string;
        userInstruct: string;
        traceId: string;
        locale?: string;
        root?: string;
        reasoningEffort?: 'default' | 'low' | 'high' | 'max';
        provider?: string;
        model?: string;
        recoveryRequestIndex?: number;
        /** 视觉理解模式开关；默认模式不传，保持既有请求体不变。 */
        visionEnabled?: boolean;
        /** 已暂存图片的引用列表（只传 id，不传字节/base64）。 */
        imageAttachments?: { attachmentId: string;
        }[];
    }, onEvent: (event: AgentSSEPayload) => void, abortSignal?: AbortSignal): Promise<void> {
        return new Promise((resolve, reject) => { const ipcApi = getIpcApi();
            let streamId: string | null = null;
            let settled = false;
            let errorFallbackTimer: ReturnType<typeof setTimeout> | undefined;
            let removeAbortListener: () => void = () => { };
            let cleanupEvents: () => void = () => { };
            // startAgentChat resolve 之前事件可能已到；先缓存，拿到本流 ID 后再按序回放。
            const earlyEvents: any[] = [];
            const finish = () => { if (settled)
                    return;
                settled = true;
                if (errorFallbackTimer !== undefined) { clearTimeout(errorFallbackTimer);
                    errorFallbackTimer = undefined;
                }
                cleanupEvents();
                removeAbortListener();
                resolve();
            };
            const forward = (event: any) => { onEvent({ sessionId: event.sessionId, streamId: event.streamId,
                    seq: event.seq, type: event.type, content: event.content, usage: event.usage,
                    traceId: event.traceId, model: event.model, method: event.method, code: event.code,
                    params: event.params, channel: event.channel, receivedChars: event.receivedChars,
                    contentChars: event.contentChars, reasoningChars: event.reasoningChars,
                    toolArgumentChars: event.toolArgumentChars, deltaChars: event.deltaChars, toolName: event.toolName,
                    turn: event.turn, timestamp: event.timestamp, isFinal: event.isFinal, });
                if (event.type === 'error') {
                    console.error(`[ElectronBridge] Agent error: ${event.content || 'unknown'}`);
                    // 后端错误事件后总会紧跟同步合成的 terminal done；继续监听以接收它（用于终态刷新/落库）。
                    // 若旧协议只发了 error，则用短兜底定时器收敛 Promise，避免永久挂起。
                    if (errorFallbackTimer === undefined) {
                        errorFallbackTimer = setTimeout(() => { errorFallbackTimer = undefined;
                            finish();
                        }, 1000);
                    }
                    return;
                }
                if (event.type === 'done')
                    finish();
            };
            const adoptStream = (sid: string) => { if (!sid || settled)
                    return;
                if (streamId && streamId !== sid)
                    return;
                streamId = sid;
                const buffered = earlyEvents.splice(0);
                for (const event of buffered) {
                    if (event.sessionId === params.sessionId && event.streamId === streamId && (!event.traceId || event.traceId === params.traceId))
                        forward(event);
                    if (settled)
                        break;
                }
            };
            const receive = (event: any) => { if (settled)
                    return;
                if (abortSignal?.aborted) { if (streamId)
                        ipcApi.cancelAgentChat(streamId);
                    finish();
                    return;
                }
                if (event.sessionId !== params.sessionId)
                    return;
                if (!streamId) {
                    // 早到 init 必须同时匹配会话、流和前端 trace，禁止跨会话认领。
                    if (event.type === 'init' && event.traceId === params.traceId && event.streamId) {
                        adoptStream(event.streamId);
                        if (!settled)
                            forward(event);
                    } else { earlyEvents.push(event);
                        if (earlyEvents.length > 500)
                            earlyEvents.shift();
                    }
                    return;
                }
                if (event.streamId !== streamId || (event.traceId && event.traceId !== params.traceId))
                    return;
                forward(event);
            };
            cleanupEvents = ipcApi.onAgentEvent(receive) || (() => { });
            const onAbort = () => { if (streamId)
                    ipcApi.cancelAgentChat(streamId);
                finish();
            };
            if (abortSignal) { abortSignal.addEventListener('abort', onAbort, { once: true });
                removeAbortListener = () => abortSignal.removeEventListener('abort', onAbort);
                if (abortSignal.aborted)
                    onAbort();
            }
            callIpc('startAgentChat', [params]).then((sid: string) => { if (settled) {
                    // 启动竞态：取消可能早于 streamId 返回，拿到 ID 后仍须补发取消。
                    if (abortSignal?.aborted && sid)
                        ipcApi.cancelAgentChat(sid);
                    return;
                }
                adoptStream(sid);
            }).catch((err: any) => { if (settled)
                    return;
                settled = true;
                cleanupEvents();
                removeAbortListener();
                reject(err);
            });
        });
    },
    /** 视觉理解模式：把粘贴图片字节交给主进程暂存到 session 目录，返回附件引用。 */
    async stageAgentImages(params: StageAgentImagesParams): Promise<StageAgentImagesResult> {
        return callIpc('stageAgentImages', [params]);
    }, async listAgentEventStreams(params: { sessionId: string;
    }): Promise<AgentEventStreamListResult> { return callIpc('listAgentEventStreams', [params]);
    }, async readAgentStreamEvents(params: { sessionId: string;
        streamId: string;
        afterSeq?: number;
        limit?: number;
    }): Promise<AgentEventStreamReadResult> { return callIpc('readAgentStreamEvents', [params]);
    },
    /** Reattach to an existing stream without starting or cancelling model work. */
    subscribeAgentEventStream(params: { sessionId: string;
        streamId: string;
    }, onEvent: (event: AgentStreamEvent) => void, abortSignal?: AbortSignal): () => void { const ipcApi = getIpcApi();
        let subscribed = true;
        const receive = (event: AgentStreamEvent) => { if (!subscribed || abortSignal?.aborted)
                return;
            if (event.sessionId !== params.sessionId || event.streamId !== params.streamId)
                return;
            onEvent(event);
        };
        const unsubscribe = ipcApi.onAgentEvent(receive) || (() => { });
        const cleanup = () => { if (!subscribed)
                return;
            subscribed = false;
            unsubscribe();
            abortSignal?.removeEventListener('abort', cleanup);
        };
        abortSignal?.addEventListener('abort', cleanup, { once: true });
        if (abortSignal?.aborted)
            cleanup();
        return cleanup;
    },
    /** 清空会话（含 TODO 持久化清理） */
    async clearSession(params: { userId: string;
        sessionId: string;
        workspaceRoot?: string;
    }): Promise<{ success: boolean;
        error?: string;
    }> { return callIpc('clearSession', [params]);
    }, async getAgentRecovery(params: { userId: string;
        root: string;
        sessionId: string;
    }): Promise<{ success: boolean;
        recovery: AgentRecoveryInfo | null;
        error?: string;
    }> { return callIpc('getAgentRecovery', [params]);
    }, async discardAgentRecovery(params: { userId: string;
        root: string;
        sessionId: string;
        requestIndex: number;
    }): Promise<{ success: boolean;
        error?: string;
    }> { return callIpc('discardAgentRecovery', [params]);
    },
    // ═══ File Operations ═══
    async readFile(params: { filePath: string;
        startLine?: number;
        endLine?: number;
        root?: string;
    }) { return callIpc('readFile', [params]);
    }, async readFileBinary(params: { filePath: string;
        root?: string;
    }) { return callIpc('readFileBinary', [params]);
    }, async writeFile(params: { filePath: string;
        content: string;
        encoding?: string;
        root?: string;
    }) { return callIpc('writeFile', [params]);
    }, async createFile(params: { filePath: string;
        type?: 'file' | 'directory' | 'folder';
        root?: string;
    }) { return callIpc('createFile', [params]);
    }, async listFiles(params: { dirPath: string;
        depth?: number;
        root?: string;
        knownVersion?: string;
    }) { return callIpc('listFiles', [params]);
    }, async computeFileTree(params: FileTreeComputeRequest): Promise<{ success: boolean;
        result?: FileTreeComputeResult;
        error?: string;
    }> { return callIpc('computeFileTree', [params]);
    },
    /** 轻量存在性检查（Markdown 链接候选路径解析等场景） */
    async fileExists(params: { filePath: string;
        root?: string;
    }): Promise<{ success: boolean;
        exists?: boolean;
        error?: string;
    }> { return callIpc('fileExists', [params]);
    }, async searchFiles(params: { pattern: string;
        root?: string;
        maxResults?: number;
    }) { return callIpc('searchFiles', [params]);
    }, async deleteFile(params: { filePath: string;
        root?: string;
    }) { return callIpc('deleteFile', [params]);
    }, async renameFile(params: { oldPath: string;
        newPath: string;
        root?: string;
    }) { return callIpc('renameFile', [params]);
    }, async listJarContents(params: { jarPath: string;
        innerPath?: string;
        root?: string;
    }) { return callIpc('listJarContents', [params]);
    }, async readJarEntry(params: { jarPath: string;
        entryPath: string;
        root?: string;
    }) { return callIpc('readJarEntry', [params]);
    },
    // ═══ Terminal ═══
    async createTerminal(params: { userId: string;
        sessionId?: string;
        workDir?: string;
        cols?: number;
        rows?: number;
    }) { return callIpc('createTerminal', [params]);
    }, sendTerminalInput(sessionId: string, data: string) {
        callIpc('sendTerminalInput', [{ sessionId, data }]).catch(() => { });
    }, resizeTerminal(sessionId: string, cols: number, rows: number) {
        callIpc('resizeTerminal', [{ sessionId, cols, rows }]).catch(() => { });
    }, destroyTerminal(sessionId: string) { callIpc('destroyTerminal', [sessionId]).catch(() => { });
    }, onTerminalOutput(callback: (data: { sessionId: string;
        data: string;
        type: string;
        exitCode?: number;
    }) => void): () => void { if (api)
            return api.onTerminalOutput(callback);
        return () => { };
    },
    // ═══ Settings ═══
    async getSettings(userId: string, root?: string) { return callIpc('getSettings', [userId, root]);
    }, async saveSettings(params: { userId: string;
        settings: any;
        root?: string;
    }) { return callIpc('saveSettings', [params]);
    }, async syncSettings(params: { userId: string;
        settings: any;
        root?: string;
    }) { return callIpc('syncSettings', [params]);
    }, async testConnection(params: { userId: string;
        workspaceRoot?: string;
        provider: any;
    }) { return callIpc('testConnection', [params]);
    },
    // ═══ Git Operations ═══
    async gitInit(params: { root?: string;
    }) { return callGit('gitInit', params);
    }, async gitStatus(params: { root?: string;
        summaryOnly?: boolean;
    }): Promise<GitStatusSnapshot> { return callGit('gitStatus', params);
    }, async gitStatusPage(params: GitStatusPageParams): Promise<GitStatusPageResult> { const ipcApi = getIpcApi();
        if (typeof ipcApi.gitStatusPage === 'function') { return callGit('gitStatusPage', params);
        }
        // 旧 preload 没有分页 IPC 时保留原全量协议，由调用方继续走旧环境路径。
        const snapshot: GitStatusSnapshot = await callGit('gitStatus', { root: params.root,
            ...(params.summaryOnly ? { summaryOnly: true } : {}), });
        const changes = snapshot.changes || [];
        const groupCounts = snapshot.groupCounts || { conflicted: changes.filter(change => change.conflicted).length,
            staged: changes.filter(change => change.staged && !change.conflicted).length,
            unstaged: changes.filter(change => change.unstaged && !change.untracked && !change.conflicted).length,
            untracked: changes.filter(change => change.untracked && !change.conflicted).length, };
        const totalChanges = snapshot.totalChanges ?? changes.length;
        return { snapshot: { ...snapshot, structureRevision: snapshot.structureRevision || '', totalChanges,
                hasMore: false, groupCounts, }, page: { offset: params.offset, limit: params.limit, totalChanges,
                hasMore: false, }, };
    }, async gitLog(params: { root?: string;
        maxCount?: number;
    }) { return callGit('gitLog', params);
    }, async gitDiff(params: { root?: string;
        path?: string;
        file?: string;
        scope?: GitDiffScope;
        commitHash?: string;
        revision?: string;
    }): Promise<GitDiffResult> { return callGit('gitDiff', params);
    }, async gitDiffCompute(params: { workspaceRoot: string;
        sessionId?: string;
        operation: any;
    }): Promise<any> { return callGit('gitDiffCompute', params);
    }, async gitFileHistory(params: { root?: string;
        filePath: string;
    }) { return callGit('gitFileHistory', params);
    }, async gitStage(params: { root?: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { return callGit('gitStage', params);
    }, async gitUnstage(params: { root?: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { return callGit('gitUnstage', params);
    }, async gitDiscard(params: { root?: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { return callGit('gitDiscard', params);
    }, async gitCommit(params: { root?: string;
        message: string;
        expectedRevision: string;
    }): Promise<{ commit: string;
        status: GitStatusSnapshot;
    }> { return callGit('gitCommit', params);
    }, async gitGenerateCommitMessage(params: { root?: string;
        userId: string;
        provider?: string;
        model?: string;
        expectedRevision?: string;
    }): Promise<GitCommitMessageResult> { return callGit('gitGenerateCommitMessage', params);
    }, async gitBranches(params: { root?: string;
    }): Promise<{ all: string[];
        current: string | null;
    }> { return callGit('gitBranches', params);
    }, async gitMerge(params: { root?: string;
        branch: string;
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { return callGit('gitMerge', params);
    }, async gitAbortMerge(params: { root?: string;
    }): Promise<GitStatusSnapshot> { return callGit('gitAbortMerge', params);
    }, async gitResolveConflict(params: { root?: string;
        path: string;
        resolution: 'ours' | 'theirs' | 'worktree';
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { return callGit('gitResolveConflict', params);
    },
    // ═══ Workspace ═══
    async selectWorkspace(): Promise<string | null> { return callIpc('selectWorkspace', []);
    }, async initWorkspace(params: { userId: string;
        root: string;
    }) { return callIpc('initWorkspace', [params]);
    }, async getWorkspaceRoot(userId: string): Promise<string | null> { return callIpc('getWorkspaceRoot', [userId]);
    }, async getWorkspaceStatus(params: { userId: string;
    }) { return callIpc('getWorkspaceStatus', [params]);
    }, async resetWorkspace(params: { userId: string;
    }) { return callIpc('resetWorkspace', [params]);
    },
    // ═══ App Info ═══
    async getAppInfo() { return callIpc('getAppInfo', []);
    }, async revealInExplorer(filePath: string): Promise<{ success: boolean;
        error?: string;
    }> { return callIpc('revealInExplorer', [filePath]);
    }, onSystemEvent(callback: (event: { type: string;
        payload?: any;
    }) => void): () => void { if (api)
            return api.onSystemEvent(callback);
        return () => { };
    },
    // ═══ Utility ═══
    get isDesktop(): boolean { return true;
    },
    // ═══ Diagnostics ═══
    async getDiagnostics(params: { filePath: string;
        content?: string;
        root?: string;
    }) { return callIpc('getDiagnostics', [params]);
    }, async getDiagnosticsBatch(params: { filePaths: string[];
        root?: string;
    }) { return callIpc('getDiagnosticsBatch', [params]);
    }, };
// ═══ Workflow ═══
function getWorkflowApi(): any { const ipcApi = getIpcApi();
    if (!ipcApi.workflow) { throw new Error('[ElectronBridge] electronAPI.workflow 不可用，请确认 preload 脚本已更新。');
    }
    return ipcApi.workflow;
}
/**
 * Workflow 桥接：独立于 chat 的 `AgentSSEPayload`，事件按 runId 归属。
 */
export const workflowBridge = { async list(params: { userId: string;
        root?: string;
    }): Promise<{ success: boolean;
        workflows?: WorkflowSummary[];
        error?: string;
    }> { return getWorkflowApi().list(params);
    }, async get(params: { userId: string;
        root?: string;
        name: string;
    }): Promise<{ success: boolean;
        workflow?: WorkflowDetail;
        error?: string;
    }> { return getWorkflowApi().get(params);
    }, async validate(params: { userId: string;
        root?: string;
        name?: string;
    }): Promise<{ success: boolean;
        validation?: WorkflowValidationResult;
        error?: string;
    }> { return getWorkflowApi().validate(params);
    }, async run(params: WorkflowRunParams): Promise<{ success: boolean;
        runId?: string;
        status?: WorkflowRunStatus;
        position?: number;
        error?: string;
        validation?: WorkflowValidationResult;
        issues?: WorkflowValidationIssue[];
        run?: WorkflowRunInfo;
    }> { return getWorkflowApi().run(params);
    }, async getRun(params: { userId: string;
        root?: string;
        runId: string;
        includeEvents?: boolean;
    }): Promise<{ success: boolean;
        run?: WorkflowRunInfo;
        error?: string;
    }> { return getWorkflowApi().getRun(params);
    }, async listRuns(params: { userId: string;
        root?: string;
        status?: WorkflowRunStatus;
    }): Promise<{ success: boolean;
        runs?: WorkflowRunInfo[];
        error?: string;
    }> { return getWorkflowApi().listRuns(params);
    }, async cancel(params: { userId: string;
        root?: string;
        runId: string;
    }): Promise<{ success: boolean;
        cancelled?: boolean;
        error?: string;
    }> { return getWorkflowApi().cancel(params);
    }, async resume(params: { userId: string;
        root?: string;
        runId: string;
        decision?: unknown;
        inputs?: Record<string, unknown>;
    }): Promise<{ success: boolean;
        resumed?: boolean;
        error?: string;
    }> { return getWorkflowApi().resume(params);
    }, async workers(params?: { userId?: string;
        root?: string;
    }): Promise<{ success: boolean;
        active?: number;
        queued?: number;
        workers?: WorkflowWorkerStats[];
        error?: string;
    }> { return getWorkflowApi().workers(params);
    },
    /** 订阅主进程 workflow:event；返回取消订阅函数 */
    onEvent(callback: (event: WorkflowEvent) => void): () => void {
        const currentApi: any = api || (window as any).electronAPI;
        if (!currentApi?.onWorkflowEvent) { return () => { };
        }
        return currentApi.onWorkflowEvent(callback);
    }, };
