import { getRunningAgentTasks } from '@/services/agentActivityRegistry';
export const WORKSPACE_SWITCH_AGENT_RUNNING = 'AGENT_TASKS_RUNNING';
export class WorkspaceAgentRunningError extends Error {
    readonly code = WORKSPACE_SWITCH_AGENT_RUNNING;
    readonly taskCount: number;
    constructor(taskCount: number, message?: string) { super(message || buildWorkspaceAgentRunningMessage(taskCount));
        this.name = 'WorkspaceAgentRunningError';
        this.taskCount = taskCount;
    }
}
export function buildWorkspaceAgentRunningMessage(taskCount: number): string {
    const suffix = taskCount === 1 ? '个 Agent 对话' : `个 Agent 对话`;
    return `当前工作区还有 ${taskCount} ${suffix}正在执行或排队，已阻止切换。请先停止任务并清空排队指令，或等待全部对话结束后再切换；当前工作区和已打开内容保持不变。`;
}
export function isWorkspaceAgentRunningError(error: unknown): boolean { return Boolean(error) && (error as {
        code?: unknown;
    }).code === WORKSPACE_SWITCH_AGENT_RUNNING;
}
export function assertWorkspaceSwitchAllowed(currentWorkspaceRoot: string | null, requestedPath: string, normalizeRoot: (value: string | null) => string): void {
    if (!currentWorkspaceRoot)
        return;
    // 同根只是重绑定/恢复，不是切换；即使正在运行也不能阻止初始化。
    if (requestedPath && normalizeRoot(requestedPath) === normalizeRoot(currentWorkspaceRoot))
        return;
    const tasks = getRunningAgentTasks(currentWorkspaceRoot);
    if (tasks.length > 0)
        throw new WorkspaceAgentRunningError(tasks.length);
}
