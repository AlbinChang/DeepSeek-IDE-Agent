/**
 * Preload Script — 安全桥接层
 *
 * 通过 contextBridge 向渲染进程暴露有限的、安全的 API。
 * 渲染进程只能通过 window.electronAPI 访问主进程能力，
 * 无法直接访问 Node.js API 或文件系统。
 */
import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import * as os from 'node:os';
import type { GitDiffScope, GitStatusPageParams, GitStatusPageResult } from '@/types/git.js';
import type { FileTreeComputeRequest, FileTreeComputeResult } from '@/filetree/fileTreeWorkerProtocol.js';
import type { GitDiffWorkerOperation, GitDiffWorkerResult } from '@/git/gitDiffWorkerProtocol.js';
import type { LikeC4Snapshot } from '@/likec4/LikeC4Assets.js';
import type { AgentEventStreamEntry, AgentEventStreamInfo, StageAgentImagesAttachment, StageAgentImagesParams, } from '@/session/types.js';
// ── 注入 Electron 环境标记（供 electron-bridge.ts 多重检测兜底） ──
contextBridge.exposeInMainWorld('__IS_ELECTRON__', true);
// 与 app:info 使用同一来源，确保渲染进程生成的 userId 与后台 Agent 身份一致。
const electronUserId = process.env.USERNAME || os.userInfo().username || 'unknown';
contextBridge.exposeInMainWorld('__ELECTRON_USER_ID__', electronUserId);
// ── 类型定义 ──
export interface ElectronAPI {
    // Agent 会话与对话
    createAgentSession: (params: { userId: string;
        root: string;
        title?: string;
        sessionId?: string;
    }) => Promise<{ success: boolean;
        session?: AgentSessionInfo;
        evicted?: AgentSessionInfo[];
        error?: string;
    }>;
    listAgentSessions: (params: { userId: string;
    }) => Promise<{ success: boolean;
        sessions?: AgentSessionInfo[];
        error?: string;
    }>;
    updateAgentSession: (params: { sessionId: string;
        title?: string;
    }) => Promise<{ success: boolean;
        session?: AgentSessionInfo;
        error?: string;
    }>;
    deleteAgentSession: (params: { sessionId: string;
    }) => Promise<{ success: boolean;
        error?: string;
    }>;
    startAgentChat: (params: AgentChatParams) => Promise<string>; // 返回 streamId
    cancelAgentChat: (streamId: string) => void;
    stageAgentImages: (params: StageAgentImagesParams) => Promise<{ success: boolean;
        attachments?: StageAgentImagesAttachment[];
        error?: string;
    }>;
    clearSession: (params: { sessionId: string;
        userId: string;
        workspaceRoot?: string;
    }) => Promise<{ success: boolean;
        error?: string;
    }>;
    getAgentRecovery: (params: { sessionId: string;
        userId: string;
        root: string;
    }) => Promise<{ success: boolean;
        recovery: AgentRecoveryInfo | null;
        error?: string;
    }>;
    discardAgentRecovery: (params: { sessionId: string;
        userId: string;
        root: string;
        requestIndex: number;
    }) => Promise<{ success: boolean;
        error?: string;
    }>;
    listAgentEventStreams: (params: { sessionId: string;
    }) => Promise<{ success: boolean;
        streams?: AgentEventStreamInfo[];
        error?: string;
    }>;
    readAgentStreamEvents: (params: { sessionId: string;
        streamId: string;
        afterSeq?: number;
        limit?: number;
    }) => Promise<{ success: boolean;
        entries?: AgentEventStreamEntry[];
        latestSeq?: number;
        hasMore?: boolean;
        active?: boolean;
        terminal?: boolean;
        error?: string;
    }>;
    onAgentEvent: (callback: (event: AgentEvent) => void) => () => void; // 返回取消订阅函数
    // 文件操作（替换 REST /api/files/*）
    readFile: (params: FileReadParams) => Promise<FileReadResult>;
    readFileBinary: (params: { filePath: string;
        root?: string;
    }) => Promise<{ success: boolean;
        base64?: string;
        size?: number;
        mimeType?: string;
        error?: string;
    }>;
    writeFile: (params: FileWriteParams) => Promise<FileWriteResult>;
    createFile: (params: FileCreateParams) => Promise<FileCreateResult>;
    listFiles: (params: ListFilesParams) => Promise<ListFilesResult>;
    computeFileTree: (params: FileTreeComputeRequest) => Promise<{ success: boolean;
        result?: FileTreeComputeResult;
        error?: string;
    }>;
    searchFiles: (params: SearchFilesParams) => Promise<SearchFilesResult>;
    getFileMd5: (params: { filePath: string;
    }) => Promise<{ md5: string;
    }>;
    fileExists: (params: { filePath: string;
        root?: string;
    }) => Promise<{ success: boolean;
        exists?: boolean;
        resolvedPath?: string;
        error?: string;
    }>;
    deleteFile: (params: { filePath: string;
        root?: string;
    }) => Promise<{ success: boolean;
        error?: string;
    }>;
    renameFile: (params: { oldPath: string;
        newPath: string;
        root?: string;
    }) => Promise<{ success: boolean;
        newPath?: string;
        error?: string;
    }>;
    listJarContents: (params: { jarPath: string;
        innerPath?: string;
        root?: string;
    }) => Promise<{ success: boolean;
        files?: Array<{ name: string;
            type: 'file' | 'directory';
            path: string;
            isDirectory: boolean;
            isFile: boolean;
        }>;
        totalCount?: number;
        error?: string;
    }>;
    readJarEntry: (params: { jarPath: string;
        entryPath: string;
        root?: string;
    }) => Promise<{ success: boolean;
        content?: string;
        encoding?: string;
        lineCount?: number;
        isBinary?: boolean;
        entryPath?: string;
        error?: string;
    }>;
    // 终端（替换 terminal-server SSE/REST）
    createTerminal: (params: TerminalCreateParams) => Promise<TerminalCreateResult>;
    sendTerminalInput: (params: TerminalInputParams) => void;
    resizeTerminal: (params: TerminalResizeParams) => void;
    destroyTerminal: (sessionId: string) => void;
    onTerminalOutput: (callback: (data: TerminalOutputEvent) => void) => () => void;
    // Git 操作
    gitInit: (params: GitParams) => Promise<any>;
    gitStatus: (params: GitParams & { summaryOnly?: boolean;
    }) => Promise<any>;
    gitStatusPage: (params: Omit<GitStatusPageParams, 'root'> & GitParams) => Promise<GitIpcResult<GitStatusPageResult>>;
    gitLog: (params: GitParams & { maxCount?: number;
    }) => Promise<any>;
    gitDiff: (params: GitParams & { path?: string;
        file?: string;
        scope?: GitDiffScope;
        commitHash?: string;
        revision?: string;
    }) => Promise<any>;
    gitDiffCompute: (params: { workspaceRoot: string;
        sessionId?: string;
        operation: GitDiffWorkerOperation;
    }) => Promise<{ success: boolean;
        data?: GitDiffWorkerResult;
        error?: string;
        code?: string;
    }>;
    gitFileHistory: (params: GitParams & { filePath: string;
    }) => Promise<any>;
    gitStage: (params: GitParams & { paths: string[];
        expectedRevision: string;
    }) => Promise<any>;
    gitUnstage: (params: GitParams & { paths: string[];
        expectedRevision: string;
    }) => Promise<any>;
    gitDiscard: (params: GitParams & { paths: string[];
        expectedRevision: string;
    }) => Promise<any>;
    gitCommit: (params: GitParams & { message: string;
        expectedRevision: string;
    }) => Promise<any>;
    gitGenerateCommitMessage: (params: GitParams & { userId: string;
        provider?: string;
        model?: string;
        expectedRevision?: string;
    }) => Promise<any>;
    gitBranches: (params: GitParams) => Promise<any>;
    gitMerge: (params: GitParams & { branch: string;
        expectedRevision: string;
    }) => Promise<any>;
    gitAbortMerge: (params: GitParams) => Promise<any>;
    gitResolveConflict: (params: GitParams & { path: string;
        resolution: 'ours' | 'theirs' | 'worktree';
        expectedRevision: string;
    }) => Promise<any>;
    // 设置
    getSettings: (userId: string, root?: string) => Promise<any>;
    saveSettings: (params: SettingsParams) => Promise<any>;
    syncSettings: (params: SettingsSyncParams) => Promise<any>;
    testConnection: (params: any) => Promise<any>;
    // 编辑器上下文（替换 /ws/context WebSocket）
    updateContext: (context: EditorContext) => void;
    onContextBroadcast: (callback: (ctx: EditorContext) => void) => () => void;
    // 代码补全（替换 /ws/completion WebSocket）
    requestCompletion: (params: CompletionParams) => Promise<string>; // 返回 completionId
    cancelCompletion: (completionId: string) => void;
    onCompletionResult: (callback: (result: CompletionResult) => void) => () => void;
    // 工作区
    initWorkspace: (params: WorkspaceInitParams) => Promise<WorkspaceInitResult>;
    selectWorkspace: () => Promise<string | null>;
    getWorkspaceRoot: (userId: string) => Promise<string | null>;
    getWorkspaceStatus: (params: { userId: string;
    }) => Promise<{ initialized: boolean;
        workspaceRoot: string | null;
    }>;
    resetWorkspace: (params: { userId: string;
    }) => Promise<{ success: boolean;
        error?: string;
        code?: string;
    }>;
    // 应用
    getAppInfo: () => Promise<AppInfo>;
    revealInExplorer: (filePath: string) => Promise<{ success: boolean;
        error?: string;
    }>;
    onSystemEvent: (callback: (event: SystemEvent) => void) => () => void;
    // 诊断
    getDiagnostics: (params: { filePath: string;
        content?: string;
        root?: string;
    }) => Promise<DiagnosticsResult>;
    getDiagnosticsBatch: (params: { filePaths: string[];
        root?: string;
    }) => Promise<DiagnosticsResult[]>;
    // LikeC4 实时预览
    getLikeC4Snapshot: (root: string) => Promise<LikeC4Snapshot | null>;
    refreshLikeC4Preview: (root: string) => Promise<{ success: boolean;
    }>;
    onLikeC4Snapshot: (callback: (snapshot: LikeC4Snapshot) => void) => () => void;
    // Workflow
    workflow: WorkflowApi;
    onWorkflowEvent: (callback: (event: WorkflowEvent) => void) => () => void;
}
// ── 参数/结果类型 ──
interface AgentSessionInfo {
    sessionId: string;
    userId: string;
    workspaceRoot: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    status?: 'idle' | 'running' | 'error';
}
interface AgentChatParams {
    sessionId: string;
    userId: string;
    userInstruct: string;
    traceId: string;
    locale?: string;
    root?: string;
    reasoningEffort?: 'default' | 'low' | 'high' | 'max';
    provider?: string;
    model?: string;
    recoveryRequestIndex?: number;
    visionEnabled?: boolean;
    imageAttachments?: { attachmentId: string;
    }[];
}
interface AgentRecoveryInfo {
    requestIndex: number;
    userId: string;
    modelId: string;
    providerId?: string;
    agentStage: '主Agent' | '评估Agent';
    timestamp: number;
    traceId?: string;
}
interface AgentEvent {
    sessionId: string;
    streamId: string;
    seq: number;
    type: 'init' | 'stage' | 'reasoning' | 'text' | 'annotation' | 'progress' | 'usage' | 'error' | 'done' | 'heartbeat';
    content?: string;
    traceId?: string;
    model?: string;
    method?: string;
    params?: any;
    channel?: string;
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
    usage?: { inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
    };
}
interface FileReadParams {
    filePath: string;
    startLine?: number;
    endLine?: number;
    encoding?: string;
    root?: string;
}
interface FileReadResult {
    content: string;
    encoding: string;
    lineCount: number;
}
interface FileWriteParams {
    filePath: string;
    content: string;
    encoding?: string;
    root?: string;
}
interface FileWriteResult {
    success: boolean;
    filePath: string;
}
interface FileCreateParams {
    filePath: string;
    type?: 'file' | 'directory' | 'folder';
    root?: string;
}
interface FileCreateResult {
    success: boolean;
    filePath?: string;
    type?: 'file' | 'directory';
    error?: string;
}
interface ListFilesParams {
    dirPath: string;
    depth?: number;
    root?: string;
    knownVersion?: string;
}
interface ListFilesResult {
    success?: boolean;
    unchanged?: boolean;
    version?: string;
    totalCount?: number;
    files: Array<{ name: string;
        type: 'file' | 'directory';
        path: string;
        isDirectory?: boolean;
        isFile?: boolean;
    }>;
    error?: string;
}
interface SearchFilesParams {
    pattern: string;
    root?: string;
    maxResults?: number;
}
interface SearchFilesResult {
    results: Array<{ path: string;
        line: number;
        content: string;
    }>;
}
interface TerminalCreateParams {
    userId: string;
    sessionId?: string;
    workDir?: string;
    cols?: number;
    rows?: number;
}
interface TerminalCreateResult {
    sessionId: string;
    cwd: string;
}
interface TerminalInputParams {
    sessionId: string;
    data: string;
}
interface TerminalResizeParams {
    sessionId: string;
    cols: number;
    rows: number;
}
interface TerminalOutputEvent {
    sessionId: string;
    data: string;
    type: 'delta' | 'snapshot' | 'exit';
    exitCode?: number;
}
interface GitParams {
    root?: string;
}
type GitIpcResult<T> = {
    success: true;
    data: T;
} | { success: false;
    error: string;
    code: string | number;
};
interface SettingsParams {
    userId: string;
    settings: any;
    root?: string;
}
interface SettingsSyncParams {
    userId: string;
    settings: any;
    root?: string;
}
interface EditorContext {
    sessionId?: string;
    userId: string;
    currentFile?: string | null;
    selection?: { startLine: number;
        startColumn: number;
        endLine: number;
        endColumn: number;
    } | null;
    workspaceRoot?: string;
}
interface CompletionParams {
    userId: string;
    filePath: string;
    position: { line: number;
        column: number;
    };
    context?: string;
    root?: string;
}
interface CompletionResult {
    completionId: string;
    text: string;
    isFinal: boolean;
}
interface WorkspaceInitParams {
    userId: string;
    root: string;
}
interface WorkspaceInitResult {
    success: boolean;
    root?: string;
    error?: string;
    code?: string;
}
interface AppInfo {
    version: string;
    platform: string;
    arch: string;
    electronVersion: string;
    nodeVersion: string;
    isDev: boolean;
    username: string;
}
interface SystemEvent {
    type: 'workspace_ready' | 'workspace_changed' | 'settings_updated';
    payload?: any;
}
interface DiagnosticEntry {
    line?: number;
    column?: number;
    message: string;
    severity: 'error' | 'warning' | 'info';
    code?: string;
}
interface DiagnosticsResult {
    success: boolean;
    filePath: string;
    extension: string;
    checker: string;
    passed: boolean;
    summary: string;
    diagnostics: DiagnosticEntry[];
    durationMs: number;
    workerPid?: number;
}
// ── Workflow ──
type WorkflowRunStatus = 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
type WorkflowStepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'waiting_approval' | 'cancelled';
interface WorkflowInputDefinition {
    name: string;
    type?: string;
    description?: string;
    required?: boolean;
    default?: unknown;
}
interface WorkflowSummary {
    name: string;
    path: string;
    title?: string;
    summary?: string;
    version?: string;
    namespace?: string;
    inputs: WorkflowInputDefinition[];
    stepCount: number;
}
interface WorkflowValidationIssue {
    path: string;
    message: string;
    severity: 'error' | 'warning';
}
interface WorkflowValidationResult {
    ok: boolean;
    issues: WorkflowValidationIssue[];
    validator: 'builtin';
}
interface WorkflowDetail {
    summary: WorkflowSummary;
    yaml: string;
    validation: WorkflowValidationResult;
    graph?: { mermaid: string;
        truncated: boolean;
    };
}
interface WorkflowStepInfo {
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
interface WorkflowRunInfo {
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
interface WorkflowUsage {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
}
interface WorkflowApprovalState {
    stepPath: string;
    message?: string;
    risk?: string;
    requestedAt: number;
}
interface WorkflowCheckpoint {
    nextStepIndex: number;
    context: Record<string, unknown>;
    completedPaths: string[];
    replayFromStep?: boolean;
    resumeError?: string;
}
interface WorkflowEvent {
    runId: string;
    seq: number;
    type: string;
    timestamp: number;
    [key: string]: unknown;
}
interface WorkflowWorkerStats {
    workerId: string;
    pid?: number;
    runId?: string;
    memMB?: number;
    cpu?: number;
}
interface WorkflowApi {
    list: (params: { userId: string;
        root?: string;
    }) => Promise<{ success: boolean;
        workflows?: WorkflowSummary[];
        error?: string;
    }>;
    get: (params: { userId: string;
        root?: string;
        name: string;
    }) => Promise<{ success: boolean;
        workflow?: WorkflowDetail;
        error?: string;
    }>;
    validate: (params: { userId: string;
        root?: string;
        name?: string;
    }) => Promise<{ success: boolean;
        validation?: WorkflowValidationResult;
        error?: string;
    }>;
    run: (params: { userId: string;
        root?: string;
        name: string;
        inputs?: Record<string, unknown>;
        provider?: string;
        model?: string;
        reasoningEffort?: 'default' | 'low' | 'high' | 'max';
        wait?: boolean;
        timeoutSeconds?: number;
        concurrencyGroup?: string;
    }) => Promise<{ success: boolean;
        runId?: string;
        status?: WorkflowRunStatus;
        position?: number;
        error?: string;
        validation?: WorkflowValidationResult;
        issues?: WorkflowValidationIssue[];
        run?: WorkflowRunInfo;
    }>;
    getRun: (params: { userId: string;
        root?: string;
        runId: string;
        includeEvents?: boolean;
    }) => Promise<{ success: boolean;
        run?: WorkflowRunInfo;
        error?: string;
    }>;
    listRuns: (params: { userId: string;
        root?: string;
        status?: WorkflowRunStatus;
    }) => Promise<{ success: boolean;
        runs?: WorkflowRunInfo[];
        error?: string;
    }>;
    cancel: (params: { userId: string;
        root?: string;
        runId: string;
    }) => Promise<{ success: boolean;
        cancelled?: boolean;
        error?: string;
    }>;
    resume: (params: { userId: string;
        root?: string;
        runId: string;
        decision?: unknown;
        inputs?: Record<string, unknown>;
    }) => Promise<{ success: boolean;
        resumed?: boolean;
        error?: string;
    }>;
    workers: (params?: { userId?: string;
        root?: string;
    }) => Promise<{ success: boolean;
        active?: number;
        queued?: number;
        workers?: WorkflowWorkerStats[];
        error?: string;
    }>;
}
// ── 暴露 API 到渲染进程 ──
contextBridge.exposeInMainWorld('electronAPI', {
    // Agent 对话
    createAgentSession: (params: { userId: string;
        root: string;
        title?: string;
        sessionId?: string;
    }) => ipcRenderer.invoke('agent:session:create', params), listAgentSessions: (params: { userId: string;
    }) => ipcRenderer.invoke('agent:session:list', params), updateAgentSession: (params: { sessionId: string;
        title?: string;
    }) => ipcRenderer.invoke('agent:session:update', params), deleteAgentSession: (params: { sessionId: string;
    }) => ipcRenderer.invoke('agent:session:delete', params),
    startAgentChat: (params: AgentChatParams) => ipcRenderer.invoke('agent:chat', params),
    cancelAgentChat: (streamId: string) => ipcRenderer.send('agent:cancel', streamId),
    stageAgentImages: (params: StageAgentImagesParams) => ipcRenderer.invoke('agent:images:stage', params),
    clearSession: (params: { sessionId: string;
        userId: string;
        workspaceRoot?: string;
    }) => ipcRenderer.invoke('agent:clear', params), getAgentRecovery: (params: { sessionId: string;
        userId: string;
        root: string;
    }) => ipcRenderer.invoke('agent:recovery:get', params), discardAgentRecovery: (params: { sessionId: string;
        userId: string;
        root: string;
        requestIndex: number;
    }) => ipcRenderer.invoke('agent:recovery:discard', params), listAgentEventStreams: (params: { sessionId: string;
    }) => ipcRenderer.invoke('agent:events:list', params), readAgentStreamEvents: (params: { sessionId: string;
        streamId: string;
        afterSeq?: number;
        limit?: number;
    }) => ipcRenderer.invoke('agent:events:read', params), onAgentEvent: (callback: (event: AgentEvent) => void) => {
        const handler = (_event: IpcRendererEvent, data: AgentEvent) => callback(data);
        ipcRenderer.on('agent:event', handler);
        return () => ipcRenderer.removeListener('agent:event', handler);
    },
    // 文件操作
    readFile: (params: FileReadParams) => ipcRenderer.invoke('file:read', params), readFileBinary: (params: {
        filePath: string;
        root?: string;
    }) => ipcRenderer.invoke('file:readBinary', params),
    writeFile: (params: FileWriteParams) => ipcRenderer.invoke('file:write', params),
    createFile: (params: FileCreateParams) => ipcRenderer.invoke('file:create', params),
    listFiles: (params: ListFilesParams) => ipcRenderer.invoke('file:list', params),
    computeFileTree: (params: FileTreeComputeRequest) => ipcRenderer.invoke('filetree:compute', params),
    searchFiles: (params: SearchFilesParams) => ipcRenderer.invoke('file:search', params), getFileMd5: (params: {
        filePath: string;
    }) => ipcRenderer.invoke('file:md5', params), fileExists: (params: { filePath: string;
        root?: string;
    }) => ipcRenderer.invoke('file:exists', params), deleteFile: (params: { filePath: string;
        root?: string;
    }) => ipcRenderer.invoke('file:delete', params), renameFile: (params: { oldPath: string;
        newPath: string;
        root?: string;
    }) => ipcRenderer.invoke('file:rename', params), listJarContents: (params: { jarPath: string;
        innerPath?: string;
        root?: string;
    }) => ipcRenderer.invoke('file:listJar', params), readJarEntry: (params: { jarPath: string;
        entryPath: string;
        root?: string;
    }) => ipcRenderer.invoke('file:readJarEntry', params),
    // 终端
    createTerminal: (params: TerminalCreateParams) => ipcRenderer.invoke('terminal:create', params),
    sendTerminalInput: (params: TerminalInputParams) => ipcRenderer.send('terminal:input', params),
    resizeTerminal: (params: TerminalResizeParams) => ipcRenderer.send('terminal:resize', params),
    destroyTerminal: (sessionId: string) => ipcRenderer.send('terminal:destroy', sessionId),
    onTerminalOutput: (callback: (data: TerminalOutputEvent) => void) => {
        const handler = (_event: IpcRendererEvent, data: TerminalOutputEvent) => callback(data);
        ipcRenderer.on('terminal:output', handler);
        return () => ipcRenderer.removeListener('terminal:output', handler);
    },
    // Git
    gitInit: (params: GitParams) => ipcRenderer.invoke('git:init', params), gitStatus: (params: GitParams & {
        summaryOnly?: boolean;
    }) => ipcRenderer.invoke('git:status', params),
    gitStatusPage: (params: Omit<GitStatusPageParams, 'root'> & GitParams) => ipcRenderer.invoke('git:statusPage', params),
    gitLog: (params: GitParams & { maxCount?: number;
    }) => ipcRenderer.invoke('git:log', params), gitDiff: (params: GitParams & { path?: string;
        file?: string;
        scope?: GitDiffScope;
        commitHash?: string;
        revision?: string;
    }) => ipcRenderer.invoke('git:diff', params), gitDiffCompute: (params: { workspaceRoot: string;
        sessionId?: string;
        operation: GitDiffWorkerOperation;
    }) => ipcRenderer.invoke('git:diffCompute', params), gitFileHistory: (params: GitParams & { filePath: string;
    }) => ipcRenderer.invoke('git:fileHistory', params), gitStage: (params) => ipcRenderer.invoke('git:stage', params),
    gitUnstage: (params) => ipcRenderer.invoke('git:unstage', params),
    gitDiscard: (params) => ipcRenderer.invoke('git:discard', params),
    gitCommit: (params) => ipcRenderer.invoke('git:commit', params),
    gitGenerateCommitMessage: (params) => ipcRenderer.invoke('git:generateCommitMessage', params),
    gitBranches: (params: GitParams) => ipcRenderer.invoke('git:branches', params),
    gitMerge: (params) => ipcRenderer.invoke('git:merge', params),
    gitAbortMerge: (params: GitParams) => ipcRenderer.invoke('git:abortMerge', params),
    gitResolveConflict: (params) => ipcRenderer.invoke('git:resolveConflict', params),
    // 设置
    getSettings: (userId: string, root?: string) => ipcRenderer.invoke('settings:get', userId, root),
    saveSettings: (params: SettingsParams) => ipcRenderer.invoke('settings:set', params),
    syncSettings: (params: SettingsSyncParams) => ipcRenderer.invoke('settings:sync', params),
    testConnection: (params: any) => ipcRenderer.invoke('settings:test-connection', params),
    // 编辑器上下文
    updateContext: (context: EditorContext) => ipcRenderer.send('context:update', context),
    onContextBroadcast: (callback: (ctx: EditorContext) => void) => {
        const handler = (_event: IpcRendererEvent, ctx: EditorContext) => callback(ctx);
        ipcRenderer.on('context:broadcast', handler);
        return () => ipcRenderer.removeListener('context:broadcast', handler);
    },
    // 代码补全
    requestCompletion: (params: CompletionParams) => ipcRenderer.invoke('completion:request', params),
    cancelCompletion: (completionId: string) => ipcRenderer.send('completion:cancel', completionId),
    onCompletionResult: (callback: (result: CompletionResult) => void) => {
        const handler = (_event: IpcRendererEvent, result: CompletionResult) => callback(result);
        ipcRenderer.on('completion:result', handler);
        return () => ipcRenderer.removeListener('completion:result', handler);
    },
    // 工作区
    initWorkspace: (params: WorkspaceInitParams) => ipcRenderer.invoke('workspace:init', params),
    selectWorkspace: () => ipcRenderer.invoke('workspace:select'),
    getWorkspaceRoot: (userId: string) => ipcRenderer.invoke('workspace:getRoot', userId),
    getWorkspaceStatus: (params: { userId: string;
    }) => ipcRenderer.invoke('workspace:status', params), resetWorkspace: (params: { userId: string;
    }) => ipcRenderer.invoke('workspace:reset', params),
    // 应用
    getAppInfo: () => ipcRenderer.invoke('app:info'),
    revealInExplorer: (filePath: string) => ipcRenderer.invoke('app:revealInExplorer', filePath),
    onSystemEvent: (callback: (event: SystemEvent) => void) => {
        const handler = (_event: IpcRendererEvent, data: SystemEvent) => callback(data);
        ipcRenderer.on('system:event', handler);
        return () => ipcRenderer.removeListener('system:event', handler);
    },
    // 诊断
    getDiagnostics: (params: { filePath: string;
        content?: string;
        root?: string;
    }) => ipcRenderer.invoke('diagnostics:get', params), getDiagnosticsBatch: (params: { filePaths: string[];
        root?: string;
    }) => ipcRenderer.invoke('diagnostics:batch', params),
    // LikeC4 实时预览
    getLikeC4Snapshot: (root: string) => ipcRenderer.invoke('likec4:getSnapshot', root),
    refreshLikeC4Preview: (root: string) => ipcRenderer.invoke('likec4:refresh', root),
    onLikeC4Snapshot: (callback: (snapshot: LikeC4Snapshot) => void) => {
        const handler = (_event: IpcRendererEvent, snapshot: LikeC4Snapshot) => callback(snapshot);
        ipcRenderer.on('likec4:snapshot', handler);
        return () => ipcRenderer.removeListener('likec4:snapshot', handler);
    },
    // Workflow
    workflow: { list: (params: { userId: string;
            root?: string;
        }) => ipcRenderer.invoke('workflow:list', params), get: (params: { userId: string;
            root?: string;
            name: string;
        }) => ipcRenderer.invoke('workflow:get', params), validate: (params: { userId: string;
            root?: string;
            name?: string;
        }) => ipcRenderer.invoke('workflow:validate', params), run: (params: { userId: string;
            root?: string;
            name: string;
            inputs?: Record<string, unknown>;
            provider?: string;
            model?: string;
            reasoningEffort?: 'default' | 'low' | 'high' | 'max';
            wait?: boolean;
            timeoutSeconds?: number;
            concurrencyGroup?: string;
        }) => ipcRenderer.invoke('workflow:run', params), getRun: (params: { userId: string;
            root?: string;
            runId: string;
            includeEvents?: boolean;
        }) => ipcRenderer.invoke('workflow:getRun', params), listRuns: (params: { userId: string;
            root?: string;
            status?: string;
        }) => ipcRenderer.invoke('workflow:listRuns', params), cancel: (params: { userId: string;
            root?: string;
            runId: string;
        }) => ipcRenderer.invoke('workflow:cancel', params), resume: (params: { userId: string;
            root?: string;
            runId: string;
            decision?: unknown;
            inputs?: Record<string, unknown>;
        }) => ipcRenderer.invoke('workflow:resume', params), workers: (params?: { userId?: string;
            root?: string;
        }) => ipcRenderer.invoke('workflow:workers', params), },
    onWorkflowEvent: (callback: (event: WorkflowEvent) => void) => {
        const handler = (_event: IpcRendererEvent, data: WorkflowEvent) => callback(data);
        ipcRenderer.on('workflow:event', handler);
        return () => ipcRenderer.removeListener('workflow:event', handler);
    }, } satisfies ElectronAPI);
// TypeScript 类型声明：让渲染进程可以访问 window.electronAPI
// （实际声明在 client/src/types/electron.d.ts）
