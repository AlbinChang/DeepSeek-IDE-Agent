import path from 'node:path';

export const WORKSPACE_SWITCH_AGENT_RUNNING = 'AGENT_TASKS_RUNNING';

export function normalizeWorkspaceRootForCompare(root: string | null | undefined): string {
    if (!root) return '';
    const normalized = path.resolve(root);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isSameWorkspaceRoot(left: string | null | undefined, right: string | null | undefined): boolean {
    const normalizedLeft = normalizeWorkspaceRootForCompare(left);
    return normalizedLeft !== '' && normalizedLeft === normalizeWorkspaceRootForCompare(right);
}

export function workspaceAgentRunningMessage(taskCount: number): string {
    return `当前工作区还有 ${taskCount} 个 Agent 对话正在执行或排队，已阻止切换。请先停止任务并清空排队指令，或等待全部对话结束后再切换；当前工作区和已打开内容保持不变。`;
}

export class WorkspaceAgentRunningError extends Error {
    readonly code = WORKSPACE_SWITCH_AGENT_RUNNING;
    constructor(readonly taskCount: number) {
        super(workspaceAgentRunningMessage(taskCount));
        this.name = 'WorkspaceAgentRunningError';
    }
}
