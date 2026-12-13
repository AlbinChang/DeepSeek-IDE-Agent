import { BrowserWindow } from 'electron';

/**
 * 事件统一发往当前活跃窗口。
 *
 * IPC 处理器注册时拿到的窗口实例在 macOS activate / 窗口重建后会失效；
 * 若继续用注册期闭包发送，事件会静默丢到已销毁窗口（新窗口收不到任何事件）。
 */
export function sendToRenderer(channel: string, payload: unknown): void {
    const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
    if (window) window.webContents.send(channel, payload);
}