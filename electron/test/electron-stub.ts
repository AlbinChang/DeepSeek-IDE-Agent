/**
 * vitest 用的 electron 模块替身（第 79 轮）。
 *
 * LikeC4Runtime 顶部 `import { BrowserWindow, utilityProcess, shell } from 'electron'`：
 * 单测环境没有真实 electron，因此由 vitest.config.ts 把 'electron' 别名指向本文件。
 * 单测自己通过 createWindow / fork 注入假窗口与假 worker，这里的默认实现只保证“可导入”。
 */
export class BrowserWindow {
    /** 单测可替换的窗口列表（sendToRenderer 通过 getAllWindows 取活跃窗口）。 */
    static stubWindows: unknown[] = [];

    static getAllWindows(): any[] {
        return BrowserWindow.stubWindows as any[];
    }

    constructor(_options?: unknown) {
        throw new Error('单测应通过 createWindow 注入假窗口，不应构造真实 BrowserWindow');
    }
}

export const utilityProcess = {
    fork: () => {
        throw new Error('单测应通过 fork 注入假 worker，不应 fork 真实 utilityProcess');
    },
};

export const shell = {
    openExternal: async (_url: string) => undefined,
};

export const app = {
    getAppMetrics: () => [] as Array<Record<string, unknown>>,
};