import React, { useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, Check, Copy, Info, X, ChevronDown, FileText } from 'lucide-react';
import { useAgentContext, useProblemContext, type ProblemEntry } from '@/providers/AgentContext';
import { copyTextToClipboard } from '@/utils/clipboard';

const SEVERITY_ICON: Record<ProblemEntry['severity'], React.ReactNode> = {
    error: <AlertCircle size={12} className="text-red-400 shrink-0" />,
    warning: <AlertTriangle size={12} className="text-yellow-400 shrink-0" />,
    info: <Info size={12} className="text-blue-400 shrink-0" />,
};

const SEVERITY_ORDER: Record<ProblemEntry['severity'], number> = { error: 0, warning: 1, info: 2 };

function getFileName(filePath: string): string {
    const parts = filePath.replace(/\\/g, '/').split('/');
    return parts[parts.length - 1] || filePath;
}

function getDirName(filePath: string): string {
    const parts = filePath.replace(/\\/g, '/').split('/');
    parts.pop();
    return parts.join('/') || '.';
}

export function formatProblemForCopy(entry: ProblemEntry): string {
    const location = `${entry.filePath}:${entry.line ?? 1}:${entry.column ?? 1}`;
    const code = entry.code ? ` ${entry.code}` : '';
    const checker = entry.checker ? ` (${entry.checker})` : '';
    return `${location} [${entry.severity}]${code} ${entry.message}${checker}`;
}

/** 纯展示组件：诊断在 Worker 中执行，这里只负责展示、跳转和复制。 */
export const ProblemList: React.FC = () => {
    const { workspaceRoot } = useAgentContext();
    const { problems, clearProblems } = useProblemContext();
    const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const [copyError, setCopyError] = useState<string | null>(null);

    const grouped = useMemo(() => {
        const map = new Map<string, ProblemEntry[]>();
        for (const problem of problems) {
            const list = map.get(problem.filePath) || [];
            list.push(problem);
            map.set(problem.filePath, list);
        }
        for (const list of map.values()) {
            list.sort((a, b) => {
                const severity = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
                if (severity !== 0) return severity;
                const line = (a.line ?? 0) - (b.line ?? 0);
                return line !== 0 ? line : (a.column ?? 0) - (b.column ?? 0);
            });
        }
        return map;
    }, [problems]);

    const counts = useMemo(() => ({
        errors: problems.filter(problem => problem.severity === 'error').length,
        warnings: problems.filter(problem => problem.severity === 'warning').length,
    }), [problems]);

    const copy = async (text: string, key: string) => {
        try {
            await copyTextToClipboard(text);
            setCopiedKey(key);
            setCopyError(null);
        } catch (error) {
            setCopyError(error instanceof Error ? error.message : String(error));
        }
    };

    const toggleGroup = (filePath: string) => {
        setCollapsedGroups(previous => {
            const next = new Set(previous);
            if (next.has(filePath)) next.delete(filePath);
            else next.add(filePath);
            return next;
        });
    };

    const handleFileClick = (filePath: string, line?: number, column?: number) => {
        if (!workspaceRoot) return;
        const fullPath = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '') + '/' + filePath.replace(/\\/g, '/');
        window.dispatchEvent(new CustomEvent('ui:file:open', {
            detail: { filePath: fullPath, line: line ?? 1, column: column ?? 1 },
        }));
    };

    return (
        <div className="flex flex-col h-full bg-[#0a0a0a] select-none" data-testid="problems-panel">
            <div className="h-[22px] bg-[#0d0d0d] flex items-center px-2 border-b border-white/5 shrink-0 gap-1">
                <span className="text-[9px] font-semibold text-white/60 uppercase tracking-wider">问题</span>
                {problems.length > 0 && <span className="text-[9px] text-white/40 ml-1">({problems.length})</span>}
                {counts.errors > 0 && <span className="text-[9px] text-red-400/80 ml-1">{counts.errors} 错误</span>}
                {counts.warnings > 0 && <span className="text-[9px] text-yellow-400/80 ml-1">{counts.warnings} 警告</span>}
                <div className="ml-auto flex items-center gap-0.5">
                    {problems.length > 0 && (
                        <>
                            <button
                                type="button"
                                onClick={() => void copy(problems.map(formatProblemForCopy).join('\n'), 'all')}
                                className="p-0.5 hover:bg-white/10 rounded transition-colors"
                                title="复制全部问题"
                                aria-label="复制全部问题"
                                data-testid="copy-all-problems"
                            >
                                {copiedKey === 'all' ? <Check size={10} className="text-green-400" /> : <Copy size={10} className="text-white/30 hover:text-white/60" />}
                            </button>
                            <button
                                type="button"
                                onClick={clearProblems}
                                className="p-0.5 hover:bg-white/10 rounded transition-colors"
                                title="清空所有问题"
                                aria-label="清空所有问题"
                            >
                                <X size={10} className="text-white/30 hover:text-white/60" />
                            </button>
                        </>
                    )}
                </div>
            </div>

            <div className="flex-1 overflow-y-auto custom-scrollbar-thin">
                {problems.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full gap-2 opacity-30">
                        <Info size={20} className="text-white" />
                        <span className="text-[9px] text-white/50 uppercase tracking-wider">暂无问题</span>
                    </div>
                ) : (
                    <div className="py-0.5">
                        {Array.from(grouped.entries()).map(([filePath, entries]) => {
                            const isCollapsed = collapsedGroups.has(filePath);
                            const groupErrors = entries.filter(entry => entry.severity === 'error').length;
                            const groupWarnings = entries.filter(entry => entry.severity === 'warning').length;
                            return (
                                <div key={filePath} className="mb-0.5">
                                    <div
                                        className="flex items-center gap-1 px-2 py-1 cursor-pointer hover:bg-white/[0.03] transition-colors group"
                                        onClick={() => toggleGroup(filePath)}
                                    >
                                        <ChevronDown size={10} className={`text-white/30 transition-transform shrink-0 ${isCollapsed ? '-rotate-90' : ''}`} />
                                        <FileText size={11} className="text-white/25 shrink-0" />
                                        <span className="text-[10px] text-white/70 truncate flex-1 font-medium">{getFileName(filePath)}</span>
                                        <span className="text-[8px] text-white/25 shrink-0 hidden group-hover:inline">{getDirName(filePath)}</span>
                                        {groupErrors > 0 && <span className="text-[8px] text-red-400/70 shrink-0">×{groupErrors}</span>}
                                        {groupWarnings > 0 && <span className="text-[8px] text-yellow-400/70 shrink-0">×{groupWarnings}</span>}
                                    </div>
                                    {!isCollapsed && entries.map((entry, index) => {
                                        const entryKey = `${entry.filePath}-${entry.line}-${entry.column}-${index}`;
                                        return (
                                            <div
                                                key={entryKey}
                                                className="flex items-start gap-1.5 px-3 py-0.5 hover:bg-white/[0.04] cursor-pointer transition-colors group"
                                                onClick={() => handleFileClick(entry.filePath, entry.line, entry.column)}
                                                title={entry.message}
                                                data-testid="problem-item"
                                            >
                                                <span className="mt-[3px]">{SEVERITY_ICON[entry.severity]}</span>
                                                <span className="text-[9px] text-white/50 font-mono shrink-0 mt-[1px] min-w-[40px]">
                                                    {entry.line ? `L${entry.line}` : ''}{entry.column ? `:${entry.column}` : ''}
                                                </span>
                                                <span className="text-[10px] text-white/75 truncate flex-1 leading-[1.4]">{entry.message}</span>
                                                {entry.code && <span className="text-[8px] text-white/25 shrink-0 mt-[2px] font-mono">{entry.code}</span>}
                                                <button
                                                    type="button"
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        void copy(formatProblemForCopy(entry), entryKey);
                                                    }}
                                                    className="p-0.5 rounded hover:bg-white/10 opacity-40 group-hover:opacity-100 focus:opacity-100 shrink-0"
                                                    title="复制问题"
                                                    aria-label={`复制问题：${entry.message}`}
                                                    data-testid="copy-problem"
                                                >
                                                    {copiedKey === entryKey ? <Check size={10} className="text-green-400" /> : <Copy size={10} className="text-white/50" />}
                                                </button>
                                            </div>
                                        );
                                    })}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {(problems.length > 0 || copyError) && (
                <div className="h-[18px] bg-[#0d0d0d] border-t border-white/5 flex items-center px-2 gap-2 shrink-0">
                    {copyError ? (
                        <span className="text-[8px] text-red-400 truncate" role="alert">复制失败：{copyError}</span>
                    ) : (
                        <>
                            <span className="text-[8px] text-white/30">{grouped.size} 个文件</span>
                            <span className="text-[8px] text-white/20">·</span>
                            <span className="text-[8px] text-white/30">{problems.length} 个问题</span>
                            {copiedKey && <span className="text-[8px] text-green-400/70 ml-auto" role="status">已复制</span>}
                        </>
                    )}
                </div>
            )}
        </div>
    );
};
