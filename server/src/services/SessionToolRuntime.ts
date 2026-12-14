/**
 * Agent 会话的工具子进程统一清理。
 *
 * 一个 Agent worker 只服务一个 sessionId，这里只允许按该会话的完整 scope 清理；
 * 禁止使用 shutdownAll/disposeAll 等跨会话全局操作，避免清理 A 时误伤 B。
 */
export interface SessionToolRuntimeScope {
    userId: string;
    workspaceRoot: string;
    sessionId: string;
    sessionDir?: string;
}

export type SessionToolRuntimeKey =
    | 'workflow'
    | 'playwright'
    | 'desktop'
    | 'mcp'
    | 'image'
    | 'document'
    | 'office'
    | 'duckdb'
    | 'pg'
    | 'esbtcp'
    | 'powershell'
    | 'syntax';

export type SessionToolDisposer = (scope: SessionToolRuntimeScope) => void | Promise<unknown>;

function requireSessionDir(scope: SessionToolRuntimeScope): string {
    const sessionDir = String(scope.sessionDir || process.env.AGENT_SESSION_DIR || '').trim();
    if (!scope.sessionId || !sessionDir) {
        throw new Error(`工具运行时清理需要非空 sessionId/sessionDir（session=${scope.sessionId || '<empty>'}）`);
    }
    return sessionDir;
}

const DEFAULT_DISPOSERS: Record<SessionToolRuntimeKey, SessionToolDisposer> = {
    workflow: async (scope) => {
        const { WorkflowService } = await import('@/workflow/WorkflowService.js');
        await WorkflowService.getInstance().disposeSession(scope.sessionId);
    },
    playwright: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { BrowserMcpAdapter } = await import('@/services/BrowserMcpAdapter.js');
        await BrowserMcpAdapter.getInstance().disconnect(
            scope.userId,
            scope.workspaceRoot,
            { sessionId: scope.sessionId, sessionDir },
        );
    },
    desktop: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { DesktopMcpAdapter } = await import('@/services/DesktopMcpAdapter.js');
        await DesktopMcpAdapter.getInstance().disconnect(
            scope.userId,
            scope.workspaceRoot,
            { sessionId: scope.sessionId, sessionDir },
        );
    },
    mcp: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { McpService } = await import('@/services/McpService.js');
        await McpService.getInstance().disconnectAll(
            scope.userId,
            scope.workspaceRoot,
            { sessionId: scope.sessionId, sessionDir },
        );
    },
    image: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { ImageProcessClient } = await import('@/image/ImageProcessClient.js');
        await ImageProcessClient.getInstance({ sessionId: scope.sessionId, sessionDir }).shutdown();
    },
    document: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { DocumentProcessClient } = await import('@/document/DocumentProcessClient.js');
        await DocumentProcessClient.getInstance({ sessionId: scope.sessionId, sessionDir }).shutdown();
    },
    office: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { OfficeProcessClient } = await import('@/office/OfficeProcessClient.js');
        await OfficeProcessClient.getInstance({ sessionId: scope.sessionId, sessionDir }).shutdown();
    },
    duckdb: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { DuckDbProcessClient } = await import('@/duckdb/DuckDbProcessClient.js');
        await DuckDbProcessClient.getInstance().closeAgentSession({ sessionId: scope.sessionId, sessionDir });
    },
    pg: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { PgProcessClient } = await import('@/pg/PgProcessClient.js');
        await PgProcessClient.getInstance().closeAgentSession({ sessionId: scope.sessionId, sessionDir });
    },
    esbtcp: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { EsbTcpProcessClient } = await import('@/esbtcp/EsbTcpProcessClient.js');
        await EsbTcpProcessClient.getInstance().closeAgentSession({ sessionId: scope.sessionId, sessionDir });
    },
    powershell: async (scope) => {
        const sessionDir = requireSessionDir(scope);
        const { PowerShellSessionManager } = await import('@/services/PowerShellSessionManager.js');
        PowerShellSessionManager.getInstance().dispose({ sessionId: scope.sessionId, sessionDir });
    },
    // 第 65 轮：SyntaxCheck 的 TS worker 是按 sessionId 建的，会话结束不 terminate 会按
    // "写过文件的会话数"累积内存（每个 worker 数十 MB）。只按 sessionId 清理，无需 sessionDir。
    syntax: async (scope) => {
        const { shutdownSyntaxCheckSession } = await import('@/services/SyntaxCheckService.js');
        shutdownSyntaxCheckSession(scope.sessionId);
    },
};

/** 清理当前会话工具；单项失败不阻断其它项，最后聚合报告。 */
export async function disposeSessionToolRuntime(
    scope: SessionToolRuntimeScope,
    overrides: Partial<Record<SessionToolRuntimeKey, SessionToolDisposer>> = {},
): Promise<void> {
    const entries = Object.entries(DEFAULT_DISPOSERS) as Array<[SessionToolRuntimeKey, SessionToolDisposer]>;
    const results = await Promise.allSettled(entries.map(async ([key, dispose]) => {
        await (overrides[key] || dispose)(scope);
    }));
    const errors = results.flatMap((result, index) => {
        if (result.status !== 'rejected') return [];
        const key = entries[index][0];
        const reason = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
        return [new Error(`${key}: ${reason.message}`, { cause: reason })];
    });
    if (errors.length > 0) {
        throw new AggregateError(errors, `会话 ${scope.sessionId} 的部分工具 worker 清理失败`);
    }
}
