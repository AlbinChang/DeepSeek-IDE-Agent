import { USER_ID } from '@/config';
import { electronBridge } from '@/services/electron-bridge';
import { addRecentWorkspace } from '@/services/RecentWorkspaces';
import {
    assertWorkspaceSwitchAllowed,
    isWorkspaceAgentRunningError,
    WorkspaceAgentRunningError,
} from '@/services/workspaceSwitchGuard';

// All workspace mutations share one queue so a delayed restore cannot overwrite a newer selection.
let workspaceOperationQueue: Promise<void> = Promise.resolve();
const pendingWorkspaceInits = new Map<string, Promise<string>>();
let latestSwitchToken = 0;

interface SwitchResult {
    status: 'success';
    workspaceRoot: string | null;
}

interface SwitchWorkspaceOptions {
    forceRebind?: boolean;
}

function enqueueWorkspaceOperation<T>(operation: () => Promise<T>): Promise<T> {
    const task = workspaceOperationQueue.then(operation, operation);
    workspaceOperationQueue = task.then(() => undefined, () => undefined);
    return task;
}

async function waitForWorkspaceStatus(expectedRoot: string | null, timeoutMs = 6000) {
    const start = Date.now();
    const normalizedExpected = normalizeRootForCompare(expectedRoot);

    while (Date.now() - start < timeoutMs) {
        try {
            const status = await electronBridge.getWorkspaceStatus({ userId: USER_ID });
            const initialized = status.initialized;
            const serverRoot = status.workspaceRoot;
            const normalizedServer = normalizeRootForCompare(serverRoot);

            if (!expectedRoot) {
                if (!initialized || !serverRoot) return null;
            } else if (initialized && normalizedServer === normalizedExpected) {
                return serverRoot;
            }
        } catch {
            // Keep polling until timeout; transient failures are expected during switch.
        }

        await new Promise((resolve) => setTimeout(resolve, 120));
    }

    throw new Error('Workspace status convergence timeout');
}

function normalizeRootForCompare(value: string | null): string {
    if (!value) return '';
    let normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    normalized = normalized.replace(/^([A-Z]):/, (m) => m.toLowerCase());
    return normalized;
}

/**
 * Ensure the renderer-restored path is also registered in the Electron main process.
 * Concurrent callers for the same root share one IPC initialization.
 */
export async function ensureWorkspaceInitialized(
    workspacePath: string,
    options: SwitchWorkspaceOptions = {},
): Promise<string> {
    const requestedPath = workspacePath.trim();
    if (!requestedPath) throw new Error('Workspace path is required');

    const normalizedRequested = normalizeRootForCompare(requestedPath);
    const pending = pendingWorkspaceInits.get(normalizedRequested);
    if (pending) return pending;

    const task = enqueueWorkspaceOperation(async () => {
        if (!options.forceRebind) {
            try {
                const status = await electronBridge.getWorkspaceStatus({ userId: USER_ID });
                if (status.initialized && normalizeRootForCompare(status.workspaceRoot) === normalizedRequested) {
                    return status.workspaceRoot || requestedPath;
                }
            } catch {
                // A status failure must not leave a restored workspace permanently unbound; try init below.
            }
        }

        const result = await electronBridge.initWorkspace({ userId: USER_ID, root: requestedPath });
        if (!result.success) {
            const error = new Error(result.error || 'Workspace init failed') as Error & { code?: string };
            if (result.code) error.code = result.code;
            throw error;
        }
        const root = result.root || requestedPath;
        const confirmedRoot = await waitForWorkspaceStatus(root);
        const finalRoot = confirmedRoot || root;
        addRecentWorkspace(finalRoot);
        return finalRoot;
    });

    pendingWorkspaceInits.set(normalizedRequested, task);
    try {
        return await task;
    } finally {
        if (pendingWorkspaceInits.get(normalizedRequested) === task) {
            pendingWorkspaceInits.delete(normalizedRequested);
        }
    }
}

export async function switchWorkspace(
    nextPath: string | null,
    _currentWorkspaceRoot: string | null,
    options: SwitchWorkspaceOptions = {}
): Promise<SwitchResult> {
    const requestedPath = typeof nextPath === 'string' ? nextPath.trim() : '';
    // 在进入切换队列和创建 token 前拦截：未结束任务下不产生任何切换副作用。
    assertWorkspaceSwitchAllowed(_currentWorkspaceRoot, requestedPath, normalizeRootForCompare);
    const token = ++latestSwitchToken;

    // The main-process registry is authoritative even when the renderer path is unchanged.
    const task: Promise<SwitchResult> = requestedPath
        ? ensureWorkspaceInitialized(requestedPath, options).then((workspaceRoot) => ({
            status: 'success',
            workspaceRoot,
        }))
        : enqueueWorkspaceOperation(async () => {
            const result = await electronBridge.resetWorkspace({ userId: USER_ID });
            if (!result.success) {
                const error = new Error(result.error || 'Workspace reset failed') as Error & { code?: string };
                if (result.code) error.code = result.code;
                throw error;
            }
            await waitForWorkspaceStatus(null);
            return { status: 'success', workspaceRoot: null };
        });

    let result: SwitchResult;
    try {
        result = await task;
    } catch (error) {
        // 主进程是最终防竞态门禁；统一转换为同一友好错误，避免不同入口文案分叉。
        if (isWorkspaceAgentRunningError(error)) {
            throw new WorkspaceAgentRunningError(0, (error as Error).message);
        }
        throw error;
    }
    if (token !== latestSwitchToken) {
        throw new Error('Workspace switch superseded by a newer request.');
    }

    return result;
}
