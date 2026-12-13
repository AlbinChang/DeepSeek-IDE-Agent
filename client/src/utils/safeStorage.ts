/**
 * localStorage 安全封装。
 *
 * 背景：`localStorage` 并非永远可用——隐私模式/禁用存储/存储被策略拒绝时，
 * 读取与写入都会抛出 SecurityError；配额耗尽时写入抛 QuotaExceededError。
 * 若在 useState 初始化器或 effect 里直接调用，异常会直接冒泡成白屏，
 * 因此统一收敛到本模块：失败退化为「无值 / 未持久化」。
 */

const getStore = (): Storage | null => {
    try {
        if (typeof window === 'undefined') return null;
        return window.localStorage;
    } catch {
        return null;
    }
};

export const safeStorage = {
    getItem(key: string): string | null {
        try {
            return getStore()?.getItem(key) ?? null;
        } catch {
            return null;
        }
    },
    setItem(key: string, value: string): boolean {
        try {
            const store = getStore();
            if (!store) return false;
            store.setItem(key, value);
            return true;
        } catch {
            return false;
        }
    },
    removeItem(key: string): boolean {
        try {
            const store = getStore();
            if (!store) return false;
            store.removeItem(key);
            return true;
        } catch {
            return false;
        }
    },
};