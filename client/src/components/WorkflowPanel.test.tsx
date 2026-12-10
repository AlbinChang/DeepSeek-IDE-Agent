import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react';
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
  get: vi.fn(),
  run: vi.fn(),
  onEvent: vi.fn(),
}));

vi.mock('@/providers/AgentContext', () => ({
  useAgentContext: () => mocks.context,
}));
vi.mock('@/services/electron-bridge', () => ({
  workflowBridge: {
    list: mocks.list,
    listRuns: mocks.listRuns,
    get: mocks.get,
    run: mocks.run,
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
    mocks.get.mockImplementation(async ({ name }) => ({
      success: true,
      workflow: {
        summary: { name: 'selected', path: name, title: 'selected', inputs: [], stepCount: 1 },
        yaml: '', validation: { ok: true, issues: [], validator: 'builtin' },
      },
    }));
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

  it('groups hierarchical assets, filters them and selects same-name leaves by full path', async () => {
    mocks.context.workspaceReady = true;
    const nested = (topic: string, scenario: string, file: string) => ({
      name: 'same-name', title: '同名资产', path: `.workflow/${topic}/${scenario}/${file}`,
      topic, scenario, layout: 'hierarchical', inputs: [], stepCount: 2,
    });
    mocks.list.mockResolvedValue({
      success: true,
      workflows: [
        nested('topic-a', 'scene-a', 'one.yaml'),
        nested('topic-b', 'scene-b', 'two.yaml'),
        { ...workflow, layout: 'legacy-directory' },
      ],
    });
    render(<WorkflowPanel />);

    expect(await screen.findByTestId('workflow-asset-tree')).toBeInTheDocument();
    expect(screen.getAllByTestId('workflow-topic')).toHaveLength(3);
    expect(screen.getAllByRole('button', { name: /同名资产/ })).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: /topic-a 2|topic-a/ }));
    fireEvent.change(screen.getByLabelText('筛选工作流'), { target: { value: 'scene-b' } });
    expect(screen.getAllByRole('button', { name: /同名资产/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /同名资产/ }));
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({
      name: '.workflow/topic-b/scene-b/two.yaml',
    }));

    fireEvent.change(screen.getByLabelText('筛选工作流'), { target: { value: '不存在' } });
    expect(screen.getByTestId('workflow-filter-empty')).toBeInTheDocument();
  });

  it('drops a stale workspace response instead of overwriting the new workspace', async () => {
    mocks.context.workspaceReady = true;
    const pending: Array<{ root: string; resolve: (value: any) => void }> = [];
    mocks.list.mockImplementation(({ root }: any) => new Promise(resolve => {
      pending.push({ root, resolve });
    }));
    const view = render(<WorkflowPanel />);
    await waitFor(() => expect(pending).toHaveLength(1));

    // 切换工作区：旧请求仍在飞行中
    mocks.context.workspaceRoot = 'C:\\other-workspace';
    view.rerender(<WorkflowPanel />);
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1].root).toBe('C:\\other-workspace');

    // 新工作区结果先落地
    await act(async () => {
      pending[1].resolve({ success: true, workflows: [{ ...workflow, name: 'new-ws', title: '新工作区工作流' }] });
    });
    expect(await screen.findByRole('button', { name: /新工作区工作流/ })).toBeInTheDocument();

    // 旧工作区的迟到响应必须被丢弃
    await act(async () => {
      pending[0].resolve({ success: true, workflows: [{ ...workflow, name: 'old-ws', title: '旧工作区工作流' }] });
    });
    expect(screen.queryByRole('button', { name: /旧工作区工作流/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /新工作区工作流/ })).toBeInTheDocument();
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
