/**
 * sendToRenderer 的容错回归（第 81 轮 R81-1）。
 *
 * 背景：窗口实例“活着”不代表 webContents 可用——renderer 崩溃/重载期间 webContents 已销毁，
 * 此时 send 抛 "Object has been destroyed"；而 sendToRenderer 是 worker 消息回调，
 * 异常会直接冒到主进程。本用例锁住：跳过已销毁窗口、跳过已销毁 webContents、send 抛错不外泄。
 */
import { BrowserWindow } from 'electron';

import { sendToRenderer } from './renderer-events.js';

function fakeWindow(options: { windowDestroyed?: boolean; contentsDestroyed?: boolean; sendThrows?: boolean } = {}) {
    const send = vi.fn(() => {
        if (options.sendThrows) throw new Error('Object has been destroyed');
    });
    return {
        send,
        isDestroyed: () => Boolean(options.windowDestroyed),
        webContents: { isDestroyed: () => Boolean(options.contentsDestroyed), send },
    } as any;
}

describe('sendToRenderer 容错（R81-1）', () => {
    beforeEach(() => {
        BrowserWindow.stubWindows = [];
    });

    it('正常窗口把事件发给 webContents', () => {
        const window = fakeWindow();
        BrowserWindow.stubWindows = [window];
        sendToRenderer('agent:event', { type: 'delta' });
        expect(window.send).toHaveBeenCalledWith('agent:event', { type: 'delta' });
    });

    it('窗口已销毁时不发送也不抛', () => {
        const window = fakeWindow({ windowDestroyed: true });
        BrowserWindow.stubWindows = [window];
        expect(() => sendToRenderer('agent:event', {})).not.toThrow();
        expect(window.send).not.toHaveBeenCalled();
    });

    it('窗口活着但 webContents 已销毁时不发送也不抛', () => {
        const window = fakeWindow({ contentsDestroyed: true });
        BrowserWindow.stubWindows = [window];
        expect(() => sendToRenderer('agent:event', {})).not.toThrow();
        expect(window.send).not.toHaveBeenCalled();
    });

    it('send 抛错被吞掉，不冒到主进程', () => {
        const window = fakeWindow({ sendThrows: true });
        BrowserWindow.stubWindows = [window];
        expect(() => sendToRenderer('agent:event', {})).not.toThrow();
        expect(window.send).toHaveBeenCalledTimes(1);
    });

    it('多个窗口时选第一个可用窗口', () => {
        const destroyed = fakeWindow({ windowDestroyed: true });
        const alive = fakeWindow();
        BrowserWindow.stubWindows = [destroyed, alive];
        sendToRenderer('system:event', { ok: true });
        expect(destroyed.send).not.toHaveBeenCalled();
        expect(alive.send).toHaveBeenCalledWith('system:event', { ok: true });
    });
});