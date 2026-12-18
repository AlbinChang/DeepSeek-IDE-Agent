/**
 * Workflow 公共类型。
 *
 * 该文件不依赖 Electron/Fastify，可同时被 server、Electron 主进程、
 * utilityProcess Worker 与测试引用。
 */
export type WorkflowRunStatus = 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type WorkflowValidationSeverity = 'error' | 'warning' | 'info';
export interface WorkflowInputDefinition {
    name: string;
    type?: string;
    description?: string;
    required?: boolean;
    default?: unknown;
}
export interface WorkflowSummary {
    /** document.name（缺失时回退文件名） */
    name: string;
    /** 工作区相对路径，如 .workflow/feature-delivery.yaml */
    path: string;
    title?: string;
    summary?: string;
    version?: string;
    namespace?: string;
    /** 第一层资产主题；旧根目录资产归入“未分类”。 */
    topic?: string;
    /** 第二层场景；旧布局使用“默认场景”，不改变原路径。 */
    scenario?: string;
    /** 新三层结构或旧布局标记，供 UI 做兼容展示。 */
    layout?: 'hierarchical' | 'legacy-directory' | 'legacy-root';
    inputs: WorkflowInputDefinition[];
    stepCount: number;
}
export interface WorkflowValidationIssue {
    /** 近似 JSON Pointer，如 /document/name、/do/0 */
    path: string;
    message: string;
    severity: WorkflowValidationSeverity;
    /** 编译检查诊断码（结构校验问题没有 code） */
    code?: string;
}
export interface WorkflowValidationResult {
    ok: boolean;
    issues: WorkflowValidationIssue[];
    validator: 'builtin';
    /** info 级提示（不参与 ok 判定） */
    infos?: WorkflowValidationIssue[];
    errorCount?: number;
    warningCount?: number;
    infoCount?: number;
}
export interface WorkflowDetail {
    summary: WorkflowSummary;
    yaml: string;
    validation: WorkflowValidationResult;
    graph?: { mermaid: string;
        truncated: boolean;
    };
}
/** 已解析、可直接交给 WorkflowRunner 的定义 */
export interface WorkflowDefinition {
    summary: WorkflowSummary;
    /** 原始 YAML document 节点 */
    document: Record<string, unknown>;
    /** document.do：顶层任务数组 */
    steps: Record<string, any>[];
    yaml: string;
    validation: WorkflowValidationResult;
}
/** 执行器真正需要的最小定义；Worker IPC 只传这个，避免重复传 YAML。 */
export type WorkflowExecutableDefinition = Pick<WorkflowDefinition, 'summary' | 'steps'>;
export type WorkflowStepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'waiting_approval' | 'cancelled';
export interface WorkflowUsage {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
}
export interface WorkflowStepInfo {
    /** JSON Pointer 风格路径，如 /do/0/plan */
    path: string;
    /** 步骤名（do 项的 key） */
    name: string;
    status: WorkflowStepStatus;
    attempts: number;
    startedAt?: number;
    finishedAt?: number;
    /** 求值并脱敏后的步骤输入（with/run/set），供后续步骤表达式与恢复重放使用 */
    input?: unknown;
    /** 完整输出（受 maxStepOutputChars 截断），供后续步骤表达式使用 */
    output?: unknown;
    /** 面向 UI 的输出预览 */
    outputPreview?: string;
    /** 持久化时输入或输出被脱敏或截断，不能作为嵌套恢复的精确数据。 */
    replayOutputUnavailable?: boolean;
    error?: string;
    /** 步骤失败但通过 continueOnError 显式容忍；run 可以继续。 */
    tolerated?: boolean;
    /** when 条件为假时跳过该步骤的原因（原始条件表达式）。 */
    skipReason?: string;
    usage?: WorkflowUsage;
}
export interface WorkflowApprovalState {
    stepPath: string;
    message?: string;
    risk?: string;
    requestedAt: number;
}
export interface WorkflowCheckpoint {
    /** 恢复时从该顶层步骤开始 */
    nextStepIndex: number;
    /** set 步骤写入的上下文 */
    context: Record<string, unknown>;
    completedPaths: string[];
    /** 嵌套审批恢复时重建当前顶层容器，并跳过已完成的叶子步骤。 */
    replayFromStep?: boolean;
    /** 检查点包含无法精确恢复的数据时，禁止继续而不是静默改变语义。 */
    resumeError?: string;
    /** 本次暂停涉及的子工作流定义版本。 */
    definitionHashes?: Record<string, string>;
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
    /** 兼容字段：等价于 workflow.name */
    workflowName: string;
    /** 兼容字段：等价于 workflow.path */
    workflowPath?: string;
    workflowDefinitionHash?: string;
    userId: string;
    root: string;
    /** 会话作用域；旧记录缺省时归入 background 作用域。 */
    sessionId?: string;
    status: WorkflowRunStatus;
    inputs: Record<string, unknown>;
    /** 输入未原样持久化时，重启后恢复必须重新提供输入。 */
    resumeInputsRequired?: boolean;
    trigger?: { type: 'interval' | 'file';
        id: string;
    };
    execution?: { provider?: string;
        model?: string;
        reasoningEffort?: 'default' | 'low' | 'high' | 'max';
        locale?: string;
        concurrencyGroup?: string;
    };
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
    currentTask?: string;
    steps: WorkflowStepInfo[];
    checkpoint?: WorkflowCheckpoint;
    approval?: WorkflowApprovalState;
    usage?: WorkflowUsage;
    error?: string;
    /** 队列位置（queued 时） */
    position?: number;
    /** in-process 引擎用 workerId='in-process'；多 Worker 时填真实 worker */
    worker?: { workerId: string;
        pid?: number;
    };
    /** 事件序号（持久化用） */
    lastSeq?: number;
    /** includeEvents=true 时附带最近事件 */
    events?: WorkflowEvent[];
}
export interface WorkflowEvent {
    runId: string;
    /** 单调递增序号，便于 renderer 去重/排序 */
    seq: number;
    type: string;
    timestamp: number;
    [key: string]: unknown;
}
export interface WorkflowWorkerStats {
    workerId: string;
    pid?: number;
    runId?: string;
    sessionId?: string;
    idle?: boolean;
    memMB?: number;
    cpu?: number;
}
export interface WorkflowRuntimeStats {
    active: number;
    queued: number;
    workers: WorkflowWorkerStats[];
}
export interface WorkflowRunRequest {
    userId: string;
    root: string;
    /** 会话作用域；旧记录缺省时归入 background 作用域。 */
    sessionId?: string;
    name: string;
    /** 解析后的工作区相对路径（由 IPC 层补全） */
    path?: string;
    inputs?: Record<string, unknown>;
    provider?: string;
    model?: string;
    reasoningEffort?: 'default' | 'low' | 'high' | 'max';
    locale?: string;
    /** true 时同步等待 run 终态（受 timeoutSeconds 限制） */
    wait?: boolean;
    timeoutSeconds?: number;
    concurrencyGroup?: string;
    /** 仅由本地自动触发器填充，用于运行来源追踪。 */
    trigger?: { type: 'interval' | 'file';
        id: string;
    };
}
export interface WorkflowRunOptions {
    /** 中止 wait=true 的同步等待，同时取消对应的 workflow run。 */
    signal?: AbortSignal;
}
export interface WorkflowRunStartResult {
    ok: boolean;
    runId?: string;
    status?: WorkflowRunStatus;
    position?: number;
    error?: string;
    issues?: WorkflowValidationIssue[];
    run?: WorkflowRunInfo;
}
export interface WorkflowRunLookup {
    userId: string;
    root: string;
    /** 会话作用域；旧记录缺省时归入 background 作用域。 */
    sessionId?: string;
    runId: string;
    includeEvents?: boolean;
}
export interface WorkflowRunQuery {
    userId?: string;
    root?: string;
    sessionId?: string;
    status?: WorkflowRunStatus;
}
export interface WorkflowRunCancelRequest {
    userId: string;
    root: string;
    /** 会话作用域；旧记录缺省时归入 background 作用域。 */
    sessionId?: string;
    runId: string;
}
export interface WorkflowRunResumeRequest extends WorkflowRunCancelRequest {
    decision?: unknown;
    /** 原始输入未保存在磁盘时，允许调用方重新提供。 */
    inputs?: Record<string, unknown>;
}
/**
 * Workflow 执行引擎端口。
 * Phase 1 为 InProcessWorkflowEngine；Phase 1.5 为 ProcessWorkerWorkflowEngine。
 */
export interface WorkflowEngine {
    setEventBus?(bus: WorkflowEventBus): void;
    startRun(request: WorkflowRunRequest, options?: WorkflowRunOptions): Promise<WorkflowRunStartResult>;
    getRun(query: WorkflowRunLookup): Promise<WorkflowRunInfo | null>;
    listRuns?(query: WorkflowRunQuery): Promise<WorkflowRunInfo[]>;
    cancelRun(request: WorkflowRunCancelRequest): Promise<boolean>;
    resumeRun(request: WorkflowRunResumeRequest): Promise<boolean>;
    cancelUserRuns?(userId: string, root?: string): Promise<void>;
    disposeSession?(sessionId: string): Promise<void>;
    getStats(): WorkflowRuntimeStats;
    shutdown(): Promise<void>;
}
export interface WorkflowEventBus {
    publish(event: WorkflowEvent): void;
}
export const NULL_WORKFLOW_EVENT_BUS: WorkflowEventBus = { publish: () => { }, };
