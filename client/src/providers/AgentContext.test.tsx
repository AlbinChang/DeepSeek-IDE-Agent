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

import { AgentProvider, useAgentContext, useProblemContext, useTodoContext } from './AgentContext';
import { USER_ID } from '@/config';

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

  it('hydrates workspace-scoped settings before syncing cached defaults back', async () => {
    localStorage.setItem('agent-workspace-root', 'C:\\restored-workspace');
    localStorage.setItem('agent-settings', JSON.stringify({
      providers: [{ id: 'deepseek', name: 'DeepSeek', type: 'openai-compatible', modelId: 'deepseek-reasoner', apiKey: '' }],
      activeProvider: 'deepseek',
      activeModel: 'deepseek-reasoner',
    }));
    let resolveSettings: (value: any) => void = () => {};
    mocks.getSettings.mockImplementation(() => new Promise((resolve) => { resolveSettings = resolve; }));

    let latest: ReturnType<typeof useAgentContext> | null = null;
    function SettingsProbe() {
      latest = useAgentContext();
      return <div data-testid="loaded">{String(latest.settingsLoaded)}:{latest.model}</div>;
    }

    render(<AgentProvider><SettingsProbe /></AgentProvider>);
    expect(mocks.getSettings).toHaveBeenCalledWith(USER_ID, 'C:\\restored-workspace');
    expect(screen.getByTestId('loaded')).toHaveTextContent('false:deepseek-reasoner');
    expect(mocks.syncSettings).not.toHaveBeenCalled();

    resolveSettings({
      success: true,
      settings: {
        providers: [{ id: 'deepseek', name: 'DeepSeek', type: 'openai-compatible', modelId: 'deepseek-flash', apiKey: 'key' }],
        activeProvider: 'deepseek',
        activeModel: 'deepseek-flash',
      },
    });

    await waitFor(() => expect(screen.getByTestId('loaded')).toHaveTextContent('true:deepseek-flash'));
    await waitFor(() => expect(mocks.syncSettings).toHaveBeenCalledWith(expect.objectContaining({
      userId: USER_ID,
      root: 'C:\\restored-workspace',
      settings: expect.objectContaining({ activeModel: 'deepseek-flash' }),
    })));
    expect(mocks.syncSettings).not.toHaveBeenCalledWith(expect.objectContaining({
      settings: expect.objectContaining({ activeModel: 'deepseek-reasoner' }),
    }));
  });

  it('keeps useAgentContext consumers stable when todos or problems update', () => {
    let agentRenders = 0;
    let latestContext: ReturnType<typeof useAgentContext> | null = null;

    function AgentProbe() {
      agentRenders += 1;
      latestContext = useAgentContext();
      return <div data-testid="agent-provider">{latestContext.provider}</div>;
    }

    function TodoDriver() {
      const { setTodos } = useTodoContext();
      return <button onClick={() => setTodos([{ id: 'todo-1' }])}>set todos</button>;
    }

    function ProblemDriver() {
      const { addProblems } = useProblemContext();
      return (
        <button onClick={() => addProblems([{
          filePath: 'src/app.ts',
          line: 1,
          message: 'error',
          severity: 'error',
          timestamp: 1,
        }])}>add problem
        </button>
      );
    }

    render(
      <AgentProvider>
        <AgentProbe />
        <TodoDriver />
        <ProblemDriver />
      </AgentProvider>,
    );

    const initialContext = latestContext;
    const initialRenders = agentRenders;
    expect(initialRenders).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'set todos' }));
    expect(agentRenders).toBe(initialRenders);
    expect(latestContext).toBe(initialContext);

    fireEvent.click(screen.getByRole('button', { name: 'add problem' }));
    expect(agentRenders).toBe(initialRenders);
    expect(latestContext).toBe(initialContext);
  });
});
