import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ replace: vi.fn(), remove: vi.fn(), getDiagnostics: vi.fn(), }));
vi.mock('@/providers/AgentContext', () => ({
    useProblemContext: () => ({ replaceFileProblems: mocks.replace, removeFileProblems: mocks.remove }), }));
vi.mock('@/services/electron-bridge', () => ({ electronBridge: { getDiagnostics: mocks.getDiagnostics } }));
import { EDITOR_DIAGNOSTICS_DEBOUNCE_MS, useEditorDiagnostics } from './useEditorDiagnostics';
const errorResult = (message = 'Expression expected') => ({ success: true, filePath: '/workspace/a.ts',
    extension: '.ts', checker: 'ts-parse', passed: false, summary: message,
    diagnostics: [{ line: 1, column: 27, message, severity: 'error', code: '1109' }], durationMs: 2, });
describe('useEditorDiagnostics', () => { beforeEach(() => { vi.useFakeTimers();
        vi.clearAllMocks();
    });
    afterEach(() => vi.useRealTimers());
    it('快速输入不同步读取全文，停顿后只提交最后快照', async () => { mocks.getDiagnostics.mockResolvedValue(errorResult());
        const { result } = renderHook(() => useEditorDiagnostics('/workspace'));
        const model = { getValue: vi.fn(() => 'const value = ;') };
        act(() => { for (let index = 0; index < 100; index++)
                result.current.scheduleDiagnostics(model, '/workspace/a.ts');
        });
        expect(model.getValue).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(EDITOR_DIAGNOSTICS_DEBOUNCE_MS - 1); });
        expect(model.getValue).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(model.getValue).toHaveBeenCalledTimes(1);
        expect(mocks.getDiagnostics).toHaveBeenCalledTimes(1);
        expect(mocks.replace).toHaveBeenCalledWith('/workspace/a.ts', [expect.objectContaining({ message: 'Expression expected', source: 'editor' })]);
    });
    it('旧请求后返回时不能覆盖新结果', async () => { let resolveOld!: (value: ReturnType<typeof errorResult>) => void;
        mocks.getDiagnostics
            .mockImplementationOnce(() => new Promise<ReturnType<typeof errorResult>>(resolve => { resolveOld = resolve; }))
            .mockResolvedValueOnce({ ...errorResult('new'), diagnostics: [], passed: true });
        const { result } = renderHook(() => useEditorDiagnostics('/workspace'));
        const model = { getValue: vi.fn(() => 'snapshot') };
        act(() => result.current.scheduleDiagnostics(model, '/workspace/a.ts'));
        await act(async () => { await vi.advanceTimersByTimeAsync(EDITOR_DIAGNOSTICS_DEBOUNCE_MS); });
        act(() => result.current.scheduleDiagnostics(model, '/workspace/a.ts'));
        await act(async () => { await vi.advanceTimersByTimeAsync(EDITOR_DIAGNOSTICS_DEBOUNCE_MS); });
        expect(mocks.replace).toHaveBeenCalledWith('/workspace/a.ts', []);
        await act(async () => { resolveOld(errorResult('stale')); await Promise.resolve(); });
        expect(mocks.replace).toHaveBeenCalledTimes(1);
    });
    it('关闭文件会取消未触发任务并移除实时问题', () => { const { result } = renderHook(() => useEditorDiagnostics('/workspace'));
        const model = { getValue: vi.fn(() => 'snapshot') };
        act(() => result.current.scheduleDiagnostics(model, '/workspace/a.ts'));
        act(() => result.current.cancelFileDiagnostics('/workspace/a.ts'));
        vi.advanceTimersByTime(EDITOR_DIAGNOSTICS_DEBOUNCE_MS);
        expect(model.getValue).not.toHaveBeenCalled();
        expect(mocks.getDiagnostics).not.toHaveBeenCalled();
        expect(mocks.remove).toHaveBeenCalledWith('/workspace/a.ts');
    });
});
