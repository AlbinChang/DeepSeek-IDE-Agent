import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitStatusSnapshot } from '@/types/git';
import { StatusBar } from './StatusBar';

const mocks = vi.hoisted(() => ({
  getAppInfo: vi.fn(),
  gitStatus: vi.fn(),
  getWorkspaceTokenUsageSummary: vi.fn(),
}));

vi.mock('@/services/electron-bridge', () => ({
  electronBridge: {
    getAppInfo: mocks.getAppInfo,
    gitStatus: mocks.gitStatus,
  },
}));

vi.mock('@/providers/AgentContext', () => ({
  useAgentContext: () => ({
    workspaceRoot: 'D:/repo',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
  }),
}));

vi.mock('@/services/db', () => ({
  getBeijingDateKey: () => '2026-12-05',
  getWorkspaceTokenUsageSummary: mocks.getWorkspaceTokenUsageSummary,
  TOKEN_USAGE_UPDATED_EVENT: 'token-usage-updated',
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function snapshot(branch = 'main', dirty = true): GitStatusSnapshot {
  return {
    repoRoot: 'D:/repo',
    branch,
    headHash: null,
    revision: '',
    changes: dirty
      ? [{ path: 'a.ts', index: 'M', workingTree: ' ', staged: true, unstaged: false, untracked: false, conflicted: false }]
      : [],
    ahead: 0,
    behind: 0,
    operation: 'none',
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.getAppInfo.mockResolvedValue({ username: 'tester' });
  mocks.getWorkspaceTokenUsageSummary.mockResolvedValue({ daily: [], todayTokens: 0, totalTokens: 0 });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('StatusBar Git polling and coalescing', () => {
  it('uses summaryOnly gitStatus, caches appInfo, and avoids overlapping polls', async () => {
    const first = deferred<GitStatusSnapshot>();
    const second = deferred<GitStatusSnapshot>();
    mocks.gitStatus
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    render(<StatusBar />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.getAppInfo).toHaveBeenCalledTimes(1);
    expect(mocks.gitStatus).toHaveBeenCalledTimes(1);
    expect(mocks.gitStatus).toHaveBeenCalledWith({ root: 'D:/repo', summaryOnly: true });

    // Advance past two 5s intervals while the first gitStatus call is still pending:
    // no second call should be launched concurrently.
    await act(async () => {
      vi.advanceTimersByTime(11_000);
      await Promise.resolve();
    });
    expect(mocks.gitStatus).toHaveBeenCalledTimes(1);

    // Resolve first call -> coalesced pending refresh runs once, without re-calling getAppInfo.
    await act(async () => {
      first.resolve(snapshot('feature/fast'));
      await first.promise;
      await Promise.resolve();
    });
    expect(mocks.gitStatus).toHaveBeenCalledTimes(2);
    expect(mocks.getAppInfo).toHaveBeenCalledTimes(1);
    expect(screen.getByText('feature/fast')).toBeInTheDocument();

    await act(async () => {
      second.resolve(snapshot('feature/fast', false));
      await second.promise;
    });
  });

  it('debounces bursty file-tree refresh events into a single gitStatus call', async () => {
    mocks.gitStatus.mockResolvedValue(snapshot('main', false));
    render(<StatusBar />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.gitStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      for (let i = 0; i < 10; i++) {
        window.dispatchEvent(new CustomEvent('ui:file-tree:refresh'));
      }
      vi.advanceTimersByTime(450);
      await Promise.resolve();
    });

    expect(mocks.gitStatus).toHaveBeenCalledTimes(2);
  });
});
