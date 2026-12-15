import { useCallback, useEffect, useRef } from 'react';
import { useProblemContext, type ProblemEntry } from '@/providers/AgentContext';
import { electronBridge } from '@/services/electron-bridge';
import { normalizeFilePath } from '@/utils/path';
export const EDITOR_DIAGNOSTICS_DEBOUNCE_MS = 350;
interface DiagnosticWorkerEntry {
    line?: number;
    column?: number;
    message: string;
    severity: 'error' | 'warning' | 'info';
    code?: string;
}
export interface DiagnosticModelSnapshot {
    getValue(): string;
    isDisposed?(): boolean;
}
interface PendingDiagnostic {
    generation: number;
    timer?: number;
}
/**
 * 编辑器诊断调度器：同步输入路径只记录代次，防抖后才读取全文并提交 Worker。
 * 每文件的旧响应不能覆盖新快照；组件卸载后也不会再更新问题面板。
 */
export function useEditorDiagnostics(workspaceRoot: string | null) {
    const { replaceFileProblems, removeFileProblems } = useProblemContext();
    const pendingRef = useRef(new Map<string, PendingDiagnostic>());
    const scheduleDiagnostics = useCallback((model: DiagnosticModelSnapshot, filePath: string) => {
        if (!filePath || model.isDisposed?.())
            return;
        const key = normalizeFilePath(filePath, workspaceRoot);
        const previous = pendingRef.current.get(key);
        if (previous?.timer !== undefined)
            window.clearTimeout(previous.timer);
        const generation = (previous?.generation ?? 0) + 1;
        const pending: PendingDiagnostic = { generation };
        pendingRef.current.set(key, pending);
        pending.timer = window.setTimeout(() => { void (async () => {
                if (pendingRef.current.get(key)?.generation !== generation || model.isDisposed?.())
                    return;
                // 关键性能边界：普通按键不读取全文，只在输入停顿后读取一次。
                const content = model.getValue();
                try { const result = await electronBridge.getDiagnostics({ filePath, content,
                        root: workspaceRoot || undefined, });
                    if (pendingRef.current.get(key)?.generation !== generation || result.checker === 'superseded')
                        return;
                    const timestamp = Date.now();
                    let entries: ProblemEntry[] = result.diagnostics.map((entry: DiagnosticWorkerEntry) => ({ ...entry,
                        filePath, checker: result.checker, timestamp, source: 'editor' as const, }));
                    if (!result.passed && entries.length === 0) { entries = [{ filePath, line: 1, column: 1,
                                message: result.summary || '诊断 Worker 执行失败', severity: 'error', checker: result.checker,
                                timestamp, source: 'editor', }];
                    }
                    replaceFileProblems(filePath, entries);
                } catch (error) { if (pendingRef.current.get(key)?.generation !== generation)
                        return;
                    replaceFileProblems(filePath, [{ filePath, line: 1, column: 1,
                            message: `诊断请求失败：${error instanceof Error ? error.message : String(error)}`,
                            severity: 'error', checker: 'diagnostics-ipc', timestamp: Date.now(), source: 'editor', }]);
                }
            })();
        }, EDITOR_DIAGNOSTICS_DEBOUNCE_MS);
    }, [replaceFileProblems, workspaceRoot]);
    const cancelFileDiagnostics = useCallback((filePath: string) => {
        const key = normalizeFilePath(filePath, workspaceRoot);
        const previous = pendingRef.current.get(key);
        if (previous?.timer !== undefined)
            window.clearTimeout(previous.timer);
        pendingRef.current.set(key, { generation: (previous?.generation ?? 0) + 1 });
        removeFileProblems(filePath);
    }, [removeFileProblems, workspaceRoot]);
    useEffect(() => { const pending = pendingRef.current;
        return () => { for (const [key, task] of pending) { if (task.timer !== undefined)
                    window.clearTimeout(task.timer);
                pending.set(key, { generation: task.generation + 1 });
            }
        };
    }, []);
    return { scheduleDiagnostics, cancelFileDiagnostics };
}
