/**
 * 系统浏览器探测。
 *
 * 生产环境离线部署时不可能再执行 `playwright install`：
 * - 3D 无头渲染优先用 Playwright 自带 Chromium，缺失时回退到系统 Chrome/Edge；
 * - Playwright MCP 的 `--browser chrome` 只认已安装的 Chrome，缺失时回退 Edge，
 *   否则浏览器工具会在目标机器上整体不可用（Windows 10/11 默认带 Edge）。
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';

export type SystemBrowserChannel = 'chrome' | 'msedge';

export interface SystemBrowserDetectOptions {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    exists?: (candidate: string) => boolean;
}

function candidatePaths(channel: SystemBrowserChannel, options: SystemBrowserDetectOptions): string[] {
    const platform = options.platform || process.platform;
    const env = options.env || process.env;

    if (platform === 'win32') {
        const programFiles = env.PROGRAMFILES || 'C:\\Program Files';
        const programFilesX86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
        const localAppData = env.LOCALAPPDATA || '';
        const relative = channel === 'chrome'
            ? 'Google\\Chrome\\Application\\chrome.exe'
            : 'Microsoft\\Edge\\Application\\msedge.exe';
        return [
            path.join(programFiles, relative),
            path.join(programFilesX86, relative),
            localAppData ? path.join(localAppData, relative) : '',
        ].filter((candidate) => candidate && path.isAbsolute(candidate));
    }

    if (platform === 'darwin') {
        return channel === 'chrome'
            ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
            : ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
    }

    return channel === 'chrome'
        ? ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']
        : ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'];
}

function isInstalled(channel: SystemBrowserChannel, options: SystemBrowserDetectOptions): boolean {
    const exists = options.exists || existsSync;
    return candidatePaths(channel, options).some((candidate) => exists(candidate));
}

/** 探测本机可用浏览器，优先 Chrome，其次 Edge；都没有返回 null */
export function detectSystemBrowserChannel(options: SystemBrowserDetectOptions = {}): SystemBrowserChannel | null {
    for (const channel of ['chrome', 'msedge'] as const) {
        if (isInstalled(channel, options)) return channel;
    }
    return null;
}

/**
 * 解析要传给 Playwright 的 browser channel。
 *
 * - 空值 / auto：按本机探测结果选择；
 * - chrome / msedge：本机缺失时互相回退（避免离线机器上浏览器工具直接失效）；
 * - firefox / webkit 等需要 Playwright 自带浏览器的值：原样返回，由调用方决定。
 */
export function resolveBrowserChannel(
    requested: string | undefined,
    options: SystemBrowserDetectOptions = {},
): string {
    const normalized = String(requested ?? '').trim().toLowerCase();
    if (!normalized || normalized === 'auto') {
        return detectSystemBrowserChannel(options) || 'chrome';
    }
    if (normalized !== 'chrome' && normalized !== 'msedge') {
        return normalized;
    }
    if (isInstalled(normalized, options)) return normalized;
    const fallback: SystemBrowserChannel = normalized === 'chrome' ? 'msedge' : 'chrome';
    return isInstalled(fallback, options) ? fallback : normalized;
}
