import { afterEach, describe, expect, it } from 'vitest';
import { safeStorage } from './safeStorage';

/**
 * 回归：localStorage 抛错（禁用存储 / 隐私模式 / 配额耗尽）时，
 * 读写必须静默降级，不得把异常抛给调用方（否则 useState 初始化器会白屏）。
 */
const storageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');

const installThrowingStorage = (mode: 'get' | 'set' | 'remove' | 'accessor') => {
    if (mode === 'accessor') {
        Object.defineProperty(window, 'localStorage', {
            configurable: true,
            get() {
                throw new DOMException('denied', 'SecurityError');
            },
        });
        return;
    }
    const deny = () => {
        throw new DOMException(mode === 'set' ? 'quota' : 'denied', mode === 'set' ? 'QuotaExceededError' : 'SecurityError');
    };
    Object.defineProperty(window, 'localStorage', {
        configurable: true,
        value: {
            getItem: mode === 'get' ? deny : () => null,
            setItem: mode === 'set' ? deny : () => undefined,
            removeItem: mode === 'remove' ? deny : () => undefined,
            clear: () => undefined,
            key: () => null,
            length: 0,
        },
    });
};

describe('safeStorage', () => {
    afterEach(() => {
        if (storageDescriptor) Object.defineProperty(window, 'localStorage', storageDescriptor);
    });

    it('正常读写删与原生保持一致', () => {
        window.localStorage.clear();
        expect(safeStorage.setItem('k', 'v')).toBe(true);
        expect(safeStorage.getItem('k')).toBe('v');
        expect(safeStorage.removeItem('k')).toBe(true);
        expect(safeStorage.getItem('k')).toBeNull();
    });

    it('getItem 抛 SecurityError 时返回 null', () => {
        installThrowingStorage('get');
        expect(safeStorage.getItem('k')).toBeNull();
    });

    it('setItem 抛 QuotaExceededError 时返回 false 且不抛出', () => {
        installThrowingStorage('set');
        expect(() => safeStorage.setItem('k', 'v')).not.toThrow();
        expect(safeStorage.setItem('k', 'v')).toBe(false);
    });

    it('removeItem 抛 SecurityError 时返回 false', () => {
        installThrowingStorage('remove');
        expect(safeStorage.removeItem('k')).toBe(false);
    });

    it('localStorage 访问器本身抛错时也降级', () => {
        installThrowingStorage('accessor');
        expect(safeStorage.getItem('k')).toBeNull();
        expect(safeStorage.setItem('k', 'v')).toBe(false);
        expect(safeStorage.removeItem('k')).toBe(false);
    });
});