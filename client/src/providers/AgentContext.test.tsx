import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWorkspaceStatus: vi.fn(),
  initWorkspace: vi.fn(),
  resetWorkspace: vi.fn(),
  getSettings: vi.fn(),
  syncSettings: vi.fn(),
  addRecentWorkspace: vi.fn(),
}));

vi.mock('@/services/electron-bridge', () => ({
  electronBridge: {
    getWorkspaceStatus: mocks.getWorkspaceStatus,
    initWorkspace: mocks.initWorkspace,
    resetWorkspace: mocks.resetWorkspace,
    getSettings: mocks.getSettings,
    syncSettings: mocks.syncSettings,
  },
}));
vi.mock('@/services/RecentWorkspaces', () => ({
  addRecentWorkspace: mocks.addRecentWorkspace,
}));

import { AgentProvider, useAgentContext } from './AgentContext';

function WorkspaceStateProbe() {
  const {
    workspaceRoot,
    workspaceReady,
    workspaceInitError,
    retryWorkspaceInitialization,
  } = useAgentContext();
  return (
    <div>
      <span data-testid="workspace-root">{workspaceRoot || 'none'}</span>
      <span data-testid="workspace-ready">{String(workspaceReady)}</span>
      <span data-testid="workspace-error">{workspaceInitError || ''}</span>
      <button onClick={retryWorkspaceInitialization}>retry workspace</button>
    </div>
  );
}

describe('AgentProvider workspace restoration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    window.history.replaceState({}, '', '/');
    mocks.getSettings.mockResolvedValue({ success: false });
    mocks.syncSettings.mockResolvedValue({ success: true });
    mocks.resetWorkspace.mockResolvedValue({ success: true });
  });

  afterEach(() => cleanup());

  it('registers a localStorage-restored root in the main process before becoming ready', async () => {
    localStorage.setItem('agent-workspace-root', 'C:\\restored-workspace');
    let registeredRoot: string | null = null;
    mocks.getWorkspaceStatus.mockImplementation(async () => ({
      initialized: !!registeredRoot,
      workspaceRoot: registeredRoot,
    }));
    mocks.initWorkspace.mockImplementation(async ({ root }: { root: string }) => {
      registeredRoot = root;
      return { success: true, root };
    });

    render(<AgentProvider><WorkspaceStateProbe /></AgentProvider>);

    expect(screen.getByTestId('workspace-root')).toHaveTextContent('C:\\restored-workspace');
    expect(screen.getByTestId('workspace-ready')).toHaveTextContent('false');
    await waitFor(() => expect(screen.getByTestId('workspace-ready')).toHaveTextContent('true'));
    expect(mocks.initWorkspace).toHaveBeenCalledTimes(1);
    expect(mocks.initWorkspace).toHaveBeenCalledWith(expect.objectContaining({ root: 'C:\\restored-workspace' }));
    expect(screen.getByTestId('workspace-error')).toHaveTextContent('');
  });

  it('surfaces initialization failure and retries without losing the restored root', async () => {
    localStorage.setItem('agent-workspace-root', 'C:\\restored-workspace');
    let shouldFail = true;
    let registeredRoot: string | null = null;
    mocks.getWorkspaceStatus.mockImplementation(async () => ({
      initialized: !!registeredRoot,
      workspaceRoot: registeredRoot,
    }));
    mocks.initWorkspace.mockImplementation(async ({ root }: { root: string }) => {
      if (shouldFail) return { success: false, error: 'workspace unavailable' };
      registeredRoot = root;
      return { success: true, root };
    });

    render(<AgentProvider><WorkspaceStateProbe /></AgentProvider>);
    await waitFor(() => expect(screen.getByTestId('workspace-error')).toHaveTextContent('workspace unavailable'));
    expect(screen.getByTestId('workspace-ready')).toHaveTextContent('false');
    expect(screen.getByTestId('workspace-root')).toHaveTextContent('C:\\restored-workspace');

    shouldFail = false;
    fireEvent.click(screen.getByRole('button', { name: 'retry workspace' }));

    await waitFor(() => expect(screen.getByTestId('workspace-ready')).toHaveTextContent('true'));
    expect(screen.getByTestId('workspace-error')).toHaveTextContent('');
    expect(mocks.initWorkspace).toHaveBeenCalledTimes(2);
  });
});
