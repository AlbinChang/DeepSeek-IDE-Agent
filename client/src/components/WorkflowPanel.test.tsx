import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  context: {
    workspaceRoot: 'C:\\workspace' as string | null,
    workspaceReady: false,
    workspaceInitError: null as string | null,
    retryWorkspaceInitialization: vi.fn(),
  },
  list: vi.fn(),
  listRuns: vi.fn(),
  onEvent: vi.fn(),
}));

vi.mock('@/providers/AgentContext', () => ({
  useAgentContext: () => mocks.context,
}));
vi.mock('@/services/electron-bridge', () => ({
  workflowBridge: {
    list: mocks.list,
    listRuns: mocks.listRuns,
    onEvent: mocks.onEvent,
  },
}));

import { WorkflowPanel } from './WorkflowPanel';

const workflow = {
  name: 'restore-smoke',
  path: 'examples/restore-smoke.workflow.yaml',
  title: '工作区恢复冒烟工作流',
  summary: '',
  stepCount: 2,
  enabled: true,
  inputs: [],
};

describe('WorkflowPanel workspace readiness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.context.workspaceRoot = 'C:\\workspace';
    mocks.context.workspaceReady = false;
    mocks.context.workspaceInitError = null;
    mocks.list.mockResolvedValue({ success: true, workflows: [workflow] });
    mocks.listRuns.mockResolvedValue({ success: true, runs: [] });
    mocks.onEvent.mockReturnValue(vi.fn());
  });

  afterEach(() => cleanup());

  it('does not issue workflow IPC before initialization and loads after ready', async () => {
    const view = render(<WorkflowPanel />);

    expect(screen.getByTestId('workflow-workspace-status')).toHaveTextContent('正在恢复工作区');
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.listRuns).not.toHaveBeenCalled();

    mocks.context.workspaceReady = true;
    view.rerender(<WorkflowPanel />);

    expect(await screen.findByRole('button', { name: /工作区恢复冒烟工作流/ })).toBeInTheDocument();
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.listRuns).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('workflow-error')).not.toBeInTheDocument();
  });

  it('shows initialization failure and exposes a retry without calling workflow IPC', () => {
    mocks.context.workspaceInitError = 'workspace unavailable';
    render(<WorkflowPanel />);

    expect(screen.getByRole('alert')).toHaveTextContent('workspace unavailable');
    expect(screen.getByTestId('workflow-workspace-status')).toHaveTextContent('初始化失败');
    fireEvent.click(screen.getByTitle('重试初始化工作区'));
    expect(mocks.context.retryWorkspaceInitialization).toHaveBeenCalledTimes(1);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.listRuns).not.toHaveBeenCalled();
  });
});
