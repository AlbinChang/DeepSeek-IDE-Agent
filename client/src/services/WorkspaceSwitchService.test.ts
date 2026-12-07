import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWorkspaceStatus: vi.fn(),
  initWorkspace: vi.fn(),
  resetWorkspace: vi.fn(),
  addRecentWorkspace: vi.fn(),
}));

vi.mock('@/services/electron-bridge', () => ({
  electronBridge: {
    getWorkspaceStatus: mocks.getWorkspaceStatus,
    initWorkspace: mocks.initWorkspace,
    resetWorkspace: mocks.resetWorkspace,
  },
}));
vi.mock('@/services/RecentWorkspaces', () => ({
  addRecentWorkspace: mocks.addRecentWorkspace,
}));

import { ensureWorkspaceInitialized, switchWorkspace } from './WorkspaceSwitchService';

function mockMainProcess(initialRoot: string | null = null) {
  let registeredRoot = initialRoot;
  mocks.getWorkspaceStatus.mockImplementation(async () => ({
    initialized: !!registeredRoot,
    workspaceRoot: registeredRoot,
  }));
  mocks.initWorkspace.mockImplementation(async ({ root }: { root: string }) => {
    registeredRoot = root;
    return { success: true, root };
  });
  mocks.resetWorkspace.mockImplementation(async () => {
    registeredRoot = null;
    return { success: true };
  });
  return {
    get root() { return registeredRoot; },
  };
}

describe('WorkspaceSwitchService initialization recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rebinds when renderer and requested roots match but the main process is uninitialized', async () => {
    const main = mockMainProcess();

    const result = await switchWorkspace('C:\\workspace', 'C:\\workspace');

    expect(result).toEqual({ status: 'success', workspaceRoot: 'C:\\workspace' });
    expect(mocks.initWorkspace).toHaveBeenCalledTimes(1);
    expect(main.root).toBe('C:\\workspace');
  });

  it('does not reinitialize an already registered same root', async () => {
    mockMainProcess('C:\\workspace');

    const result = await switchWorkspace('c:/workspace/', 'C:\\workspace');

    expect(result.workspaceRoot).toBe('C:\\workspace');
    expect(mocks.initWorkspace).not.toHaveBeenCalled();
    expect(mocks.getWorkspaceStatus).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight initialization across concurrent restore callers', async () => {
    const main = mockMainProcess();
    let finishInit!: (value: { success: boolean; root: string }) => void;
    mocks.initWorkspace.mockImplementationOnce(({ root }: { root: string }) => {
      return new Promise<{ success: boolean; root: string }>((resolve) => {
        finishInit = (value) => {
          main.root;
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

  it('does not cache a rejected initialization and allows retry', async () => {
    mockMainProcess();
    mocks.initWorkspace
      .mockResolvedValueOnce({ success: false, error: 'temporary failure' })
      .mockImplementationOnce(async ({ root }: { root: string }) => {
        mocks.getWorkspaceStatus.mockResolvedValue({ initialized: true, workspaceRoot: root });
        return { success: true, root };
      });

    await expect(ensureWorkspaceInitialized('C:\\workspace')).rejects.toThrow('temporary failure');
    await expect(ensureWorkspaceInitialized('C:\\workspace')).resolves.toBe('C:\\workspace');
    expect(mocks.initWorkspace).toHaveBeenCalledTimes(2);
  });
});
