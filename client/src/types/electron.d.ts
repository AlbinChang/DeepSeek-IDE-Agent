/**
 * Electron API 类型声明
 *
 * 为渲染进程提供 window.electronAPI 的 TypeScript 类型。
 * 与 electron/src/main/preload.ts 中的 contextBridge 暴露的 API 保持一致。
 */

import type { AgentEventStreamInfo, AgentEventStreamEntry, AgentRecoveryInfo, AgentSessionInfo, AgentSSEPayload } from '@/services/electron-bridge';
export type AgentEvent = AgentSSEPayload;
import type { GitDiffScope, GitStatusPageParams, GitStatusPageResult } from './git';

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
    /** 视觉理解模式开关；默认模式不传。 */
    visionEnabled?: boolean;
    /** 已暂存图片的引用列表（仅 id，不含字节/base64）。 */
    imageAttachments?: { attachmentId: string }[];
}

/** 视觉理解模式：粘贴图片暂存 IPC（与 electron/src/main/preload.ts 的 stageAgentImages 对齐）。 */
interface StageAgentImagesParams {
    sessionId: string;
    images: { name: string; data: Uint8Array }[];
}

interface StageAgentImagesAttachment {
    attachmentId: string;
    name: string;
    size: number;
}

interface StageAgentImagesResult {
    success: boolean;
    attachments?: StageAgentImagesAttachment[];
    error?: string;
}




interface FileReadParams {
    filePath: string;
    startLine?: number;
    endLine?: number;
    encoding?: string;
    root?: string;
}

interface FileReadResult {
    success: boolean;
    content?: string;
    encoding?: string;
    lineCount?: number;
    filePath?: string;
    error?: string;
}

interface FileWriteParams {
    filePath: string;
    content: string;
    encoding?: string;
    root?: string;
}

interface FileWriteResult {
    success: boolean;
    filePath?: string;
    error?: string;
}

interface ListFilesParams {
    dirPath: string;
    depth?: number;
    root?: string;
    /** 客户端已知的目录版本；命中时返回 unchanged，避免重复传输整份列表 */
    knownVersion?: string;
}

interface ListFilesResult {
    success: boolean;
    unchanged?: boolean;
    version?: string;
    totalCount?: number;
    files?: Array<{
        name: string;
        path: string;
        type: 'file' | 'directory';
        isDirectory: boolean;
        isFile: boolean;
    }>;
    error?: string;
}

interface SearchFilesParams {
    pattern: string;
    root?: string;
    maxResults?: number;
}

interface SearchFilesResult {
    success: boolean;
    results?: Array<{ path: string; line: number; content: string }>;
    error?: string;
}

interface TerminalCreateParams {
    userId: string;
    sessionId?: string;
    workDir?: string;
    cols?: number;
    rows?: number;
}

interface TerminalCreateResult {
    success: boolean;
    sessionId?: string;
    cwd?: string;
    error?: string;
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
    userId: string;
    sessionId?: string;
    root?: string;
    currentFile?: string | null;
    selection?: {
        startLine: number;
        startColumn: number;
        endLine: number;
        endColumn: number;
    } | null;
    workspaceRoot?: string;
}

interface CompletionParams {
    userId: string;
    filePath: string;
    position: { line: number; column: number };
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
    root: string;
    error?: string;
}

interface AppInfo {
    version: string;
    platform: string;
    arch: string;
    electronVersion: string;
    nodeVersion: string;
    isDev: boolean;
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
    topic?: string;
    scenario?: string;
    layout?: 'hierarchical' | 'legacy-directory' | 'legacy-root';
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
    graph?: { mermaid: string; truncated: boolean };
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
    workflow: {
        name: string;
        title?: string;
        version?: string;
        namespace?: string;
        path: string;
    };
    workflowName: string;
    workflowPath?: string;
    trigger?: { type: 'interval' | 'file'; id: string };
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
    worker?: { workerId: string; pid?: number };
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

interface WorkflowRunParams {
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

interface WorkflowApi {
    list: (params: { userId: string; root?: string }) => Promise<{ success: boolean; workflows?: WorkflowSummary[]; error?: string }>;
    get: (params: { userId: string; root?: string; name: string }) => Promise<{ success: boolean; workflow?: WorkflowDetail; error?: string }>;
    validate: (params: { userId: string; root?: string; name?: string }) => Promise<{ success: boolean; validation?: WorkflowValidationResult; error?: string }>;
    run: (params: WorkflowRunParams) => Promise<{
        success: boolean;
        runId?: string;
        status?: WorkflowRunStatus;
        position?: number;
        error?: string;
        validation?: WorkflowValidationResult;
        issues?: WorkflowValidationIssue[];
        run?: WorkflowRunInfo;
    }>;
    getRun: (params: { userId: string; root?: string; runId: string; includeEvents?: boolean }) => Promise<{ success: boolean; run?: WorkflowRunInfo; error?: string }>;
    listRuns: (params: { userId: string; root?: string; status?: WorkflowRunStatus }) => Promise<{ success: boolean; runs?: WorkflowRunInfo[]; error?: string }>;
    cancel: (params: { userId: string; root?: string; runId: string }) => Promise<{ success: boolean; cancelled?: boolean; error?: string }>;
    resume: (params: { userId: string; root?: string; runId: string; decision?: unknown; inputs?: Record<string, unknown> }) => Promise<{ success: boolean; resumed?: boolean; error?: string }>;
    workers: (params?: { userId?: string; root?: string }) => Promise<{
        success: boolean;
        active?: number;
        queued?: number;
        workers?: WorkflowWorkerStats[];
        error?: string;
    }>;
}

interface LikeC4PreviewSnapshot {
    root: string;
    updatedAt: number;
    views: any[];
    errors: Array<{ message: string; line?: number; sourceFsPath?: string }>;
}

interface ElectronAPI {
    // Agent
    startAgentChat: (params: AgentChatParams) => Promise<string>;
    stageAgentImages: (params: StageAgentImagesParams) => Promise<StageAgentImagesResult>;
    createAgentSession: (params: { userId: string; root: string; title?: string; sessionId?: string }) => Promise<{ success: boolean; session?: AgentSessionInfo; evicted?: AgentSessionInfo[]; error?: string }>;
    listAgentSessions: (params: { userId: string }) => Promise<{ success: boolean; sessions?: AgentSessionInfo[]; error?: string }>;
    updateAgentSession: (params: { sessionId: string; title?: string }) => Promise<{ success: boolean; session?: AgentSessionInfo; error?: string }>;
    deleteAgentSession: (params: { sessionId: string }) => Promise<{ success: boolean; error?: string }>;
    cancelAgentChat: (streamId: string) => void;
    listAgentEventStreams: (params: { sessionId: string }) => Promise<{ success: boolean; streams?: AgentEventStreamInfo[]; error?: string }>;
    readAgentStreamEvents: (params: { sessionId: string; streamId: string; afterSeq?: number; limit?: number }) => Promise<{ success: boolean; entries?: AgentEventStreamEntry[]; latestSeq?: number; hasMore?: boolean; active?: boolean; terminal?: boolean; error?: string }>;
    clearSession: (params: { userId: string; sessionId: string; workspaceRoot?: string }) => Promise<{ success: boolean; error?: string }>;
    getAgentRecovery: (params: { userId: string; root: string; sessionId: string }) => Promise<{ success: boolean; recovery: AgentRecoveryInfo | null; error?: string }>;
    discardAgentRecovery: (params: { userId: string; root: string; sessionId: string; requestIndex: number }) => Promise<{ success: boolean; error?: string }>;
    onAgentEvent: (callback: (event: AgentEvent) => void) => () => void;

    // Files
    readFile: (params: FileReadParams) => Promise<FileReadResult>;
    writeFile: (params: FileWriteParams) => Promise<FileWriteResult>;
    listFiles: (params: ListFilesParams) => Promise<ListFilesResult>;
    searchFiles: (params: SearchFilesParams) => Promise<SearchFilesResult>;
    getFileMd5: (params: { filePath: string }) => Promise<{ success: boolean; md5?: string; error?: string }>;
    fileExists: (params: { filePath: string; root?: string }) => Promise<{ success: boolean; exists?: boolean; resolvedPath?: string; error?: string }>;
    deleteFile: (params: { filePath: string; root?: string }) => Promise<{ success: boolean; error?: string }>;
    renameFile: (params: { oldPath: string; newPath: string; root?: string }) => Promise<{ success: boolean; newPath?: string; error?: string }>;

    // Terminal
    createTerminal: (params: TerminalCreateParams) => Promise<TerminalCreateResult>;
    sendTerminalInput: (params: TerminalInputParams) => void;
    resizeTerminal: (params: TerminalResizeParams) => void;
    destroyTerminal: (sessionId: string) => void;
    onTerminalOutput: (callback: (data: TerminalOutputEvent) => void) => () => void;

    // Git
    gitInit: (params: GitParams) => Promise<any>;
    gitStatus: (params: GitParams & { summaryOnly?: boolean }) => Promise<any>;
    /** 旧 preload 可能没有此方法；bridge 会回退到 gitStatus。 */
    gitStatusPage?: (params: GitStatusPageParams) => Promise<{ success: boolean; data?: GitStatusPageResult; error?: string; code?: string }>;
    gitLog: (params: GitParams & { maxCount?: number }) => Promise<any>;
    gitDiff: (params: GitParams & { path?: string; file?: string; scope?: GitDiffScope; commitHash?: string; revision?: string }) => Promise<any>;
    gitDiffCompute: (params: { workspaceRoot: string; sessionId?: string; operation: unknown }) => Promise<any>;
    gitFileHistory: (params: GitParams & { filePath: string }) => Promise<any>;
    gitStage: (params: GitParams & { paths: string[]; expectedRevision: string }) => Promise<any>;
    gitUnstage: (params: GitParams & { paths: string[]; expectedRevision: string }) => Promise<any>;
    gitDiscard: (params: GitParams & { paths: string[]; expectedRevision: string }) => Promise<any>;
    gitCommit: (params: GitParams & { message: string; expectedRevision: string }) => Promise<any>;
    gitGenerateCommitMessage: (params: GitParams & { userId: string; provider?: string; model?: string; expectedRevision?: string }) => Promise<any>;
    gitBranches: (params: GitParams) => Promise<any>;
    gitMerge: (params: GitParams & { branch: string; expectedRevision: string }) => Promise<any>;
    gitAbortMerge: (params: GitParams) => Promise<any>;
    gitResolveConflict: (params: GitParams & { path: string; resolution: 'ours' | 'theirs' | 'worktree'; expectedRevision: string }) => Promise<any>;

    // Settings
    getSettings: (userId: string, root?: string) => Promise<any>;
    saveSettings: (params: SettingsParams) => Promise<any>;
    syncSettings: (params: SettingsSyncParams) => Promise<any>;
    testConnection: (params: any) => Promise<any>;

    // Context
    updateContext: (context: EditorContext) => void;
    onContextBroadcast: (callback: (ctx: EditorContext) => void) => () => void;

    // Completion
    requestCompletion: (params: CompletionParams) => Promise<string>;
    cancelCompletion: (completionId: string) => void;
    onCompletionResult: (callback: (result: CompletionResult) => void) => () => void;

    // Workspace
    initWorkspace: (params: WorkspaceInitParams) => Promise<WorkspaceInitResult>;
    selectWorkspace: () => Promise<string | null>;
    getWorkspaceRoot: (userId: string) => Promise<string | null>;
    getWorkspaceStatus: (params: { userId: string }) => Promise<{ initialized: boolean; workspaceRoot: string | null }>;
    resetWorkspace: (params: { userId: string }) => Promise<{ success: boolean }>;

    // App
    getAppInfo: () => Promise<AppInfo>;
    revealInExplorer: (filePath: string) => Promise<{ success: boolean; error?: string }>;
    onSystemEvent: (callback: (event: SystemEvent) => void) => () => void;

    // Diagnostics
    getDiagnostics: (params: { filePath: string; content?: string; root?: string }) => Promise<DiagnosticsResult>;
    getDiagnosticsBatch: (params: { filePaths: string[]; root?: string }) => Promise<DiagnosticsResult[]>;

    // LikeC4 实时预览
    getLikeC4Snapshot: (root: string) => Promise<LikeC4PreviewSnapshot | null>;
    refreshLikeC4Preview: (root: string) => Promise<{ success: boolean }>;
    onLikeC4Snapshot: (callback: (snapshot: LikeC4PreviewSnapshot) => void) => () => void;

    // Workflow
    workflow: WorkflowApi;
    onWorkflowEvent: (callback: (event: WorkflowEvent) => void) => () => void;
}

declare global {
    interface Window {
        electronAPI?: ElectronAPI;
        __ELECTRON_USER_ID__?: string;
    }
}

export {};
