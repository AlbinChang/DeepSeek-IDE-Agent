import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  copy: vi.fn(),
  readClipboard: vi.fn(),
  createTerminal: vi.fn(),
  sendInput: vi.fn(),
  resizeTerminal: vi.fn(),
  destroyTerminal: vi.fn(),
  onTerminalOutput: vi.fn(),
  term: null as any,
}));

vi.mock('@/providers/AgentContext', () => ({
  useAgentContext: () => ({ workspaceRoot: 'D:/workspace' }),
}));
vi.mock('@/utils/clipboard', () => ({ copyTextToClipboard: mocks.copy }));
vi.mock('@/services/electron-bridge', () => ({
  electronBridge: {
    createTerminal: mocks.createTerminal,
    sendTerminalInput: mocks.sendInput,
    resizeTerminal: mocks.resizeTerminal,
    destroyTerminal: mocks.destroyTerminal,
    onTerminalOutput: mocks.onTerminalOutput,
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class { fit = vi.fn(); },
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    buffer = { active: { viewportY: 0, baseY: 0 } };
    selection = '';
    keyHandler: ((event: KeyboardEvent) => boolean) | undefined;
    dataHandler: ((data: string) => void) | undefined;
    paste = vi.fn();
    focus = vi.fn();
    open = vi.fn();
    loadAddon = vi.fn();
    dispose = vi.fn();
    scrollToBottom = vi.fn();

    constructor() { mocks.term = this; }
    write(_data: string, callback?: () => void) { callback?.(); }
    onData(callback: (data: string) => void) {
      this.dataHandler = callback;
      return { dispose: vi.fn() };
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }
    hasSelection() { return this.selection.length > 0; }
    getSelection() { return this.selection; }
    selectAll() { this.selection = 'LINE_ONE\nLINE_TWO'; }
    clearSelection() { this.selection = ''; }
  },
}));

import { Terminal } from './Terminal';

function keyEvent(key: string, init: KeyboardEventInit = {}) {
  return new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
}

describe('Terminal clipboard interactions', () => {
  beforeEach(() => {
    mocks.copy.mockResolvedValue(undefined);
    mocks.createTerminal.mockResolvedValue({ success: true, sessionId: 'session', workerPid: 2 });
    mocks.onTerminalOutput.mockReturnValue(vi.fn());
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: mocks.readClipboard },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('有选区时 Ctrl+C 复制，无选区时保留 shell 中断输入', async () => {
    render(<Terminal />);
    mocks.term.selection = 'UI_E2E_OK';
    let allowed = true;
    await act(async () => {
      allowed = mocks.term.keyHandler(keyEvent('c', { ctrlKey: true }));
    });
    expect(allowed).toBe(false);
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith('UI_E2E_OK'));
    expect(mocks.sendInput).not.toHaveBeenCalled();
    expect(await screen.findByRole('status')).toHaveTextContent('已复制');

    mocks.term.selection = '';
    expect(mocks.term.keyHandler(keyEvent('c', { ctrlKey: true }))).toBe(true);
    act(() => mocks.term.dataHandler('\x03'));
    expect(mocks.sendInput).toHaveBeenCalledWith(expect.any(String), '\x03');
  });

  it('Ctrl+Shift+C 复制且 Ctrl+Shift+V 通过 xterm 粘贴', async () => {
    render(<Terminal />);
    mocks.term.selection = 'COPY_SHORTCUT';
    expect(mocks.term.keyHandler(keyEvent('C', { ctrlKey: true, shiftKey: true }))).toBe(false);
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith('COPY_SHORTCUT'));

    mocks.readClipboard.mockResolvedValue("Write-Output 'PASTED'");
    expect(mocks.term.keyHandler(keyEvent('V', { ctrlKey: true, shiftKey: true }))).toBe(false);
    await waitFor(() => expect(mocks.term.paste).toHaveBeenCalledWith("Write-Output 'PASTED'"));
    expect(mocks.term.focus).toHaveBeenCalled();
  });

  it('右键菜单支持复制选区、全选和复制全部输出', async () => {
    render(<Terminal />);
    const container = screen.getByTestId('terminal-container');
    mocks.term.selection = 'RIGHT_CLICK_SELECTION';
    fireEvent.contextMenu(container, { clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByRole('menuitem', { name: /^复制\s*Ctrl\+C$/ }));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith('RIGHT_CLICK_SELECTION'));

    fireEvent.contextMenu(container);
    fireEvent.click(screen.getByRole('menuitem', { name: '全选终端内容' }));
    expect(mocks.term.selection).toBe('LINE_ONE\nLINE_TWO');

    fireEvent.contextMenu(container);
    fireEvent.click(screen.getByRole('menuitem', { name: '复制全部输出' }));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith('LINE_ONE\nLINE_TWO'));
    expect(mocks.term.selection).toBe('');
  });
});
