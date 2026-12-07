import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  copy: vi.fn(),
  clear: vi.fn(),
  problems: [{
    filePath: 'src/broken.ts', line: 3, column: 7, message: 'Expression expected',
    severity: 'error' as const, code: '1109', checker: 'ts-parse', timestamp: 1, source: 'editor' as const,
  }],
}));
vi.mock('@/providers/AgentContext', () => ({
  useAgentContext: () => ({ workspaceRoot: '/workspace' }),
  useProblemContext: () => ({ problems: mocks.problems, clearProblems: mocks.clear }),
}));
vi.mock('@/utils/clipboard', () => ({ copyTextToClipboard: mocks.copy }));

import { ProblemList } from './ProblemList';

describe('ProblemList copy', () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.copy.mockResolvedValue(undefined);
  });

  it('复制单条问题且不会触发文件跳转', async () => {
    const navigation = vi.fn();
    window.addEventListener('ui:file:open', navigation);
    render(<ProblemList />);
    fireEvent.click(screen.getByTestId('copy-problem'));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledTimes(1));
    expect(mocks.copy).toHaveBeenCalledWith('src/broken.ts:3:7 [error] 1109 Expression expected (ts-parse)');
    expect(navigation).not.toHaveBeenCalled();
    expect(await screen.findByRole('status')).toHaveTextContent('已复制');
    window.removeEventListener('ui:file:open', navigation);
  });

  it('复制全部问题并保留清空入口', async () => {
    render(<ProblemList />);
    fireEvent.click(screen.getByTestId('copy-all-problems'));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith(expect.stringContaining('Expression expected')));
    fireEvent.click(screen.getByRole('button', { name: '清空所有问题' }));
    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });
});
