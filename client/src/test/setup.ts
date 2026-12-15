import '@testing-library/jest-dom/vitest';
if (!globalThis.requestAnimationFrame) { globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
    globalThis.cancelAnimationFrame = (handle) => clearTimeout(handle);
}
if (!globalThis.ResizeObserver) { globalThis.ResizeObserver = class ResizeObserver { observe() { }
        unobserve() { }
        disconnect() { }
    };
}
