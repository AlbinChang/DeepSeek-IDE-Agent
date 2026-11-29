import { describe, expect, it } from 'vitest';

import {
    detectSystemBrowserChannel,
    resolveBrowserChannel,
} from '@/utils/SystemBrowser.js';

const WIN_ENV = {
    PROGRAMFILES: 'C:\\Program Files',
    'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
} as NodeJS.ProcessEnv;

function installedOnly(...fragments: string[]) {
    const lowered = fragments.map((fragment) => fragment.toLowerCase());
    return (candidate: string) => lowered.some((fragment) => candidate.toLowerCase().includes(fragment));
}

describe('系统浏览器探测', () => {
    it('同时安装 Chrome 与 Edge 时优先 Chrome', () => {
        const channel = detectSystemBrowserChannel({
            platform: 'win32',
            env: WIN_ENV,
            exists: installedOnly('chrome.exe', 'msedge.exe'),
        });
        expect(channel).toBe('chrome');
    });

    it('Chrome 缺失时回退 Edge', () => {
        expect(detectSystemBrowserChannel({
            platform: 'win32',
            env: WIN_ENV,
            exists: installedOnly('msedge.exe'),
        })).toBe('msedge');

        expect(resolveBrowserChannel('chrome', {
            platform: 'win32',
            env: WIN_ENV,
            exists: installedOnly('msedge.exe'),
        })).toBe('msedge');
    });

    it('显式要求 Edge 但只装了 Chrome 时回退 Chrome', () => {
        expect(resolveBrowserChannel('msedge', {
            platform: 'win32',
            env: WIN_ENV,
            exists: installedOnly('chrome.exe'),
        })).toBe('chrome');
    });

    it('两个都没有时保留用户配置（由 Playwright 报原始错误）', () => {
        expect(resolveBrowserChannel('chrome', {
            platform: 'win32',
            env: WIN_ENV,
            exists: () => false,
        })).toBe('chrome');
        expect(detectSystemBrowserChannel({
            platform: 'win32',
            env: WIN_ENV,
            exists: () => false,
        })).toBeNull();
    });

    it('auto/空值按探测结果选择，非 Chromium 内核保持原样', () => {
        const options = { platform: 'win32' as const, env: WIN_ENV, exists: installedOnly('msedge.exe') };
        expect(resolveBrowserChannel(undefined, options)).toBe('msedge');
        expect(resolveBrowserChannel('auto', options)).toBe('msedge');
        expect(resolveBrowserChannel('firefox', options)).toBe('firefox');
        expect(resolveBrowserChannel(' WebKit ', options)).toBe('webkit');
    });
});
