import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ getWorkspaceStatus: vi.fn(), initWorkspace: vi.fn(), resetWorkspace: vi.fn(),
    addRecentWorkspace: vi.fn(), }));
vi.mock('@/services/electron-bridge', () => ({ electronBridge: { getWorkspaceStatus: mocks.getWorkspaceStatus,
        initWorkspace: mocks.initWorkspace, resetWorkspace: mocks.resetWorkspace, }, }));
vi.mock('@/services/RecentWorkspaces', () => ({ addRecentWorkspace: mocks.addRecentWorkspace, }));
import { ensureWorkspaceInitialized, switchWorkspace } from './WorkspaceSwitchService';
import { clearAgentActivityRegistry, setAgentSessionRunning } from './agentActivityRegistry';
function mockMainProcess(initialRoot: string | null = null) { let registeredRoot = initialRoot;
    mocks.getWorkspaceStatus.mockImplementation(async () => ({ initialized: !!registeredRoot,
        workspaceRoot: registeredRoot, }));
    mocks.initWorkspace.mockImplementation(async ({ root }: { root: string;
    }) => { registeredRoot = root;
        return { success: true, root };
    });
    mocks.resetWorkspace.mockImplementation(async () => { registeredRoot = null;
        return { success: true };
    });
    return { get root() { return registeredRoot; }, };
}
describe('WorkspaceSwitchService initialization recovery', () => { beforeEach(() => { vi.clearAllMocks();
        clearAgentActivityRegistry();
    });
    it('rebinds when renderer and requested roots match but the main process is uninitialized', async () => {
        const main = mockMainProcess();
        const result = await switchWorkspace('C:\\workspace', 'C:\\workspace');
        expect(result).toEqual({ status: 'success', workspaceRoot: 'C:\\workspace' });
        expect(mocks.initWorkspace).toHaveBeenCalledTimes(1);
        expect(main.root).toBe('C:\\workspace');
    });
    it('does not reinitialize an already registered same root', async () => { mockMainProcess('C:\\workspace');
        const result = await switchWorkspace('c:/workspace/', 'C:\\workspace');
        expect(result.workspaceRoot).toBe('C:\\workspace');
        expect(mocks.initWorkspace).not.toHaveBeenCalled();
        expect(mocks.getWorkspaceStatus).toHaveBeenCalledTimes(1);
    });
    it('shares one in-flight initialization across concurrent restore callers', async () => {
        const main = mockMainProcess();
        let finishInit!: (value: { success: boolean;
            root: string;
        }) => void;
        mocks.initWorkspace.mockImplementationOnce(({ root }: { root: string;
        }) => { return new Promise<{ success: boolean;
                root: string;
            }>((resolve) => { finishInit = (value) => { main.root;
                    mocks.getWorkspaceStatus.mockImplementation(async () => ({ initialized: true, workspaceRoot: root }));
                    resolve(value);
                };
            });
        });
        const first = ensureWorkspaceInitialized('C:\\workspace');
        const second = ensureWorkspaceInitialized('c:/workspace/');
        await vi.waitFor(() => expect(mocks.initWorkspace).toHaveBeenCalledTimes(1));
        finishInit({ success: true, root: 'C:\\workspace' });
        await expect(first).resolves.toBe('C:\\workspace');
        await expect(second).resolves.toBe('C:\\workspace');
        expect(mocks.initWorkspace).toHaveBeenCalledTimes(1);
    });
    it('blocks switching and reset while the current workspace has running Agent work', async () => {
        const main = mockMainProcess('C:\\workspace');
        setAgentSessionRunning({ sessionId: 'busy', workspaceRoot: 'C:/workspace', title: '执行中' }, true);
        await expect(switchWorkspace('D:\\other', 'C:\\workspace')).rejects.toMatchObject({
            code: 'AGENT_TASKS_RUNNING', taskCount: 1, message: expect.stringContaining('停止任务并清空排队指令'), });
        await expect(switchWorkspace(null, 'C:\\workspace')).rejects.toMatchObject({
            code: 'AGENT_TASKS_RUNNING', taskCount: 1, });
        expect(mocks.initWorkspace).not.toHaveBeenCalled();
        expect(mocks.resetWorkspace).not.toHaveBeenCalled();
        expect(mocks.getWorkspaceStatus).not.toHaveBeenCalled();
        expect(main.root).toBe('C:\\workspace');
        setAgentSessionRunning({ sessionId: 'busy', workspaceRoot: 'C:/workspace' }, false);
        await expect(switchWorkspace('D:\\other', 'C:\\workspace')).resolves.toMatchObject({
            status: 'success', workspaceRoot: 'D:\\other', });
    });
    it('allows same-root recovery while running and ignores activity from another workspace', async () => {
        const main = mockMainProcess();
        setAgentSessionRunning({ sessionId: 'busy', workspaceRoot: 'C:/workspace' }, true);
        setAgentSessionRunning({ sessionId: 'other', workspaceRoot: 'D:/other' }, true);
        await expect(switchWorkspace('c:/workspace/', 'C:\\workspace')).resolves.toMatchObject({
            status: 'success', workspaceRoot: 'c:/workspace/', });
        // 当前工作区任务仍在时必须阻止；这里单独验证“只有其他工作区活动”不会误报。
        setAgentSessionRunning({ sessionId: 'busy', workspaceRoot: 'C:/workspace' }, false);
        await expect(switchWorkspace('D:\\next', 'C:\\workspace')).resolves.toMatchObject({
            status: 'success', workspaceRoot: 'D:\\next', });
        expect(main.root).toBe('D:\\next');
    });
    it('preserves the main-process final-gate error as the same friendly UX', async () => { mockMainProcess();
        mocks.initWorkspace.mockResolvedValue({ success: false, code: 'AGENT_TASKS_RUNNING',
            error: '当前工作区还有 2 个 Agent 对话正在执行或排队，已阻止切换。', });
        await expect(switchWorkspace('D:\\other', 'C:\\workspace')).rejects.toMatchObject({
            code: 'AGENT_TASKS_RUNNING', message: expect.stringContaining('已阻止切换'), });
    });
    it('does not cache a rejected initialization and allows retry', async () => { mockMainProcess();
        mocks.initWorkspace
            .mockResolvedValueOnce({ success: false, error: 'temporary failure' })
            .mockImplementationOnce(async ({ root }: { root: string;
        }) => { mocks.getWorkspaceStatus.mockResolvedValue({ initialized: true, workspaceRoot: root });
            return { success: true, root };
        });
        await expect(ensureWorkspaceInitialized('C:\\workspace')).rejects.toThrow('temporary failure');
        await expect(ensureWorkspaceInitialized('C:\\workspace')).resolves.toBe('C:\\workspace');
        expect(mocks.initWorkspace).toHaveBeenCalledTimes(2);
    });
});
