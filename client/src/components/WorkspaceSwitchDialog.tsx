import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, FolderOpen, FolderSync, Loader2, X } from 'lucide-react';
import { electronBridge } from '@/services/electron-bridge';
import { switchWorkspace } from '@/services/WorkspaceSwitchService';
import { isWorkspaceAgentRunningError } from '@/services/workspaceSwitchGuard';
import { getRecentWorkspaces, removeRecentWorkspace, type RecentWorkspaceEntry } from '@/services/RecentWorkspaces';

export type WorkspaceSwitchInitialMode = 'confirm' | 'input' | 'switching';

interface WorkspaceSwitchDialogProps {
    initialMode: WorkspaceSwitchInitialMode;
    initialPath?: string;
    workspaceRoot: string | null;
    recentWorkspaces: RecentWorkspaceEntry[];
    onRecentWorkspacesChange: (entries: RecentWorkspaceEntry[]) => void;
    onClose: () => void;
    onSwitched: (workspaceRoot: string | null) => void | Promise<void>;
}

/**
 * 工作区切换弹窗：输入框/最近列表/切换流程状态都收敛在组件内部。
 * 旧实现把输入值放在 App 根状态里，每敲一个字都会让 FileTree / Editor / Terminal / Chat 整树重渲染。
 */
export const WorkspaceSwitchDialog: React.FC<WorkspaceSwitchDialogProps> = ({
    initialMode,
    initialPath = '',
    workspaceRoot,
    recentWorkspaces,
    onRecentWorkspacesChange,
    onClose,
    onSwitched,
}) => {
    const [mode, setMode] = useState<WorkspaceSwitchInitialMode>(initialMode);
    const [input, setInput] = useState(initialPath);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(initialMode === 'switching');
    const inputRef = useRef<HTMLInputElement>(null);
    const mountedRef = useRef(true);
    const switchStartedRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const performSwitch = useCallback(async (rawPath: string) => {
        setMode('switching');
        setBusy(true);
        setError(null);
        try {
            const result = await switchWorkspace(rawPath, workspaceRoot);
            if (!result || result.status !== 'success') {
                throw new Error('工作区切换未返回有效结果');
            }
            // 缓存键是工作区相对路径；不清空会让新工作区同路径文件误用旧内容。
            const { clearEditorWorkspaceCaches } = await import('@/components/FileEditor');
            clearEditorWorkspaceCaches();
            await onSwitched(result.workspaceRoot);
        } catch (e: unknown) {
            const errMsg = e instanceof Error ? e.message : String(e || '未知错误');
            console.error('[WorkspaceSwitch] 切换失败:', errMsg);
            if (!mountedRef.current) return;
            setMode('input');
            setError(isWorkspaceAgentRunningError(e) ? errMsg : `切换失败: ${errMsg}`);
        } finally {
            if (mountedRef.current) setBusy(false);
        }
    }, [onSwitched, workspaceRoot]);

    useEffect(() => {
        if (initialMode === 'switching' && !switchStartedRef.current) {
            switchStartedRef.current = true;
            void performSwitch(initialPath);
        }
    }, [initialMode, initialPath, performSwitch]);

    useEffect(() => {
        if (mode !== 'input') return;
        const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
        onRecentWorkspacesChange(getRecentWorkspaces());
        return () => window.clearTimeout(timer);
        // 仅在进入输入态时聚焦；recentWorkspaces 刷新不应重置焦点计时器。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mode]);

    const handleConfirm = () => {
        setMode('input');
        onRecentWorkspacesChange(getRecentWorkspaces());
    };

    const handleBrowse = () => {
        if (!electronBridge.isElectron) return;
        electronBridge.selectWorkspace().then((selectedPath) => {
            if (!selectedPath || !mountedRef.current) return;
            setInput(selectedPath);
            setError(null);
        }).catch(() => {});
    };

    return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm">
            <div className="bg-[#1a1a1a] border border-white/20 rounded-lg shadow-2xl w-[480px] max-w-[90vw] overflow-hidden">
                <div className="h-8 px-4 flex items-center border-b border-white/10 bg-[#111]">
                    <FolderSync size={14} className={`${mode === 'switching' ? 'animate-spin' : ''} text-white/70 mr-2`} />
                    <span className="text-xs font-semibold text-white/80">
                        {mode === 'switching' ? '正在切换工作区…' : '切换工作区'}
                    </span>
                </div>

                {mode === 'confirm' ? (
                    <>
                        <div className="p-5 text-sm text-white/80 leading-relaxed">
                            确定要切换工作区吗？<br />
                            <span className="text-white/50 text-xs">当前所有编辑器上下文将被重置。</span>
                        </div>
                        <div className="flex justify-end gap-2 px-5 pb-4">
                            <button
                                onClick={onClose}
                                className="px-4 py-1.5 text-xs rounded bg-white/10 hover:bg-white/20 text-white/70 transition-colors"
                            >
                                取消
                            </button>
                            <button
                                onClick={handleConfirm}
                                className="px-4 py-1.5 text-xs rounded bg-white/20 hover:bg-white/30 text-white transition-colors"
                            >
                                确定
                            </button>
                        </div>
                    </>
                ) : mode === 'switching' ? (
                    <div className="p-8 flex flex-col items-center gap-4">
                        <Loader2 size={32} className="animate-spin text-white/60" />
                        <p className="text-sm text-white/60">正在初始化新工作区，请稍候…</p>
                    </div>
                ) : (
                    <>
                        <div className="p-5">
                            <label className="block text-xs text-white/60 mb-2">
                                请输入新的工作区物理路径（留空将重置并返回引导页）:
                            </label>
                            <input
                                ref={inputRef}
                                type="text"
                                value={input}
                                onChange={(e) => { setInput(e.target.value); setError(null); }}
                                onKeyDown={(e) => { if (e.key === 'Enter') void performSwitch(input.trim()); }}
                                disabled={busy}
                                className="w-full px-3 py-2 text-sm bg-black border border-white/20 rounded text-white placeholder-white/30 focus:outline-none focus:border-white/50 transition-colors disabled:opacity-40"
                                placeholder="例如: D:\my-project"
                            />
                            {error && (
                                <p className="mt-2 text-xs text-red-400">{error}</p>
                            )}

                            {recentWorkspaces.length > 0 && (
                                <div className="mt-4">
                                    <div className="flex items-center gap-1.5 mb-2">
                                        <Clock size={11} className="text-white/35" />
                                        <span className="text-[10px] text-white/35 uppercase tracking-wider">最近打开的工作区</span>
                                    </div>
                                    <div className="max-h-[160px] overflow-y-auto space-y-0.5 custom-scrollbar-thin">
                                        {recentWorkspaces.map((entry) => (
                                            <div
                                                key={entry.path}
                                                className="flex items-center gap-2 px-2 py-1.5 rounded group hover:bg-white/5 cursor-pointer transition-colors"
                                                onClick={() => {
                                                    setInput(entry.path);
                                                    setError(null);
                                                }}
                                                title={entry.path}
                                            >
                                                <FolderOpen size={12} className="text-white/25 shrink-0 group-hover:text-white/50 transition-colors" />
                                                <span className="text-[11px] text-white/60 truncate flex-1 group-hover:text-white/80 transition-colors">
                                                    {entry.path}
                                                </span>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        removeRecentWorkspace(entry.path);
                                                        onRecentWorkspacesChange(getRecentWorkspaces());
                                                    }}
                                                    className="opacity-0 group-hover:opacity-60 hover:!opacity-100 p-0.5 rounded hover:bg-white/10 transition-all shrink-0"
                                                    title="从列表中移除"
                                                >
                                                    <X size={10} className="text-white/50" />
                                                </button>
                                            </div>
                                        ))}
                                    </div>
                                    <div className="mt-1.5 text-right">
                                        <button
                                            onClick={handleBrowse}
                                            className="text-[9px] text-white/30 hover:text-white/60 transition-colors uppercase tracking-wider"
                                        >
                                            浏览文件夹...
                                        </button>
                                    </div>
                                </div>
                            )}
                            {recentWorkspaces.length === 0 && (
                                <div className="mt-4">
                                    <div className="flex items-center gap-1.5 mb-1">
                                        <Clock size={11} className="text-white/20" />
                                        <span className="text-[10px] text-white/20 uppercase tracking-wider">暂无最近工作区记录</span>
                                    </div>
                                    {electronBridge.isElectron && (
                                        <button
                                            onClick={handleBrowse}
                                            className="text-[9px] text-white/30 hover:text-white/60 transition-colors uppercase tracking-wider"
                                        >
                                            浏览文件夹...
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                        <div className="flex justify-end gap-2 px-5 pb-4">
                            <button
                                onClick={onClose}
                                disabled={busy}
                                className="px-4 py-1.5 text-xs rounded bg-white/10 hover:bg-white/20 text-white/70 transition-colors disabled:opacity-30"
                            >
                                取消
                            </button>
                            <button
                                id="ws-switch-ok-btn"
                                disabled={busy}
                                onClick={() => void performSwitch(input.trim())}
                                className="px-4 py-1.5 text-xs rounded bg-white/20 hover:bg-white/30 text-white transition-colors disabled:opacity-30"
                            >
                                确定
                            </button>
                        </div>
                    </>
                )}
            </div>
        </div>
    );
};
