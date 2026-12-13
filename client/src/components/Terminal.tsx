/**
 * Terminal — xterm.js + node-pty 透明管道
 *
 * 架构原则：Terminal 组件只做三件事：
 *   1. 用户按键 → 原样转发 PTY（仅复制/粘贴快捷键不进入 shell）
 *   2. PTY 输出 → 原样写入 xterm（不缓冲、不回放、不重排）
 *   3. 容器 resize → 同步 cols/rows 到 PTY
 *
 * Agent 的输出（ui:terminal:data）直接写入 xterm，不做任何延迟/暂存。
 * 这才是真实终端的行为——不同来源的输出天然可能交叠，xterm 和 PTY 自己会处理。
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useAgentContext } from '@/providers/AgentContext';
import { USER_ID } from '@/config';
import { ClipboardPaste, Copy, Lock } from 'lucide-react';
import { electronBridge } from '@/services/electron-bridge';
import { copyTextToClipboard } from '@/utils/clipboard';

const XTERM_THEME = {
    background: '#000000',
    foreground: '#ffffff',
    cursor: '#10B981',
    selectionBackground: 'rgba(255,255,255,0.2)',
    black: '#000000', red: '#EF4444', green: '#10B981',
    yellow: '#F59E0B', blue: '#3B82F6', magenta: '#8B5CF6',
    cyan: '#06B6D4', white: '#FFFFFF',
} as const;

export const Terminal: React.FC = () => {
    const { workspaceRoot } = useAgentContext();
    const containerRef = useRef<HTMLDivElement>(null);
    const xtermRef = useRef<XTerm | null>(null);
    const fitAddonRef = useRef<FitAddon | null>(null);
    const sessionIdRef = useRef<string>('');
    const lastDimsRef = useRef<{ cols: number; rows: number } | null>(null);
    const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const reconnectAttemptsRef = useRef(0);
    const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);
    const [notice, setNotice] = useState('');

    const showNotice = useCallback((message: string) => {
        setNotice(message);
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = setTimeout(() => setNotice(''), 1800);
    }, []);

    const copySelection = useCallback(async (copyAll = false) => {
        setContextMenu(null);
        const term = xtermRef.current;
        if (!term) return false;
        if (copyAll) term.selectAll();
        const selected = term.getSelection();
        if (!selected) {
            showNotice(copyAll ? '暂无可复制的终端输出' : '请先选择要复制的文本');
            return false;
        }
        try {
            await copyTextToClipboard(selected);
            showNotice(`已复制 ${selected.length.toLocaleString()} 个字符`);
            if (copyAll) term.clearSelection();
            return true;
        } catch (error) {
            console.error('[Terminal] copy failed:', error);
            showNotice('复制失败，请重试');
            return false;
        }
    }, [showNotice]);

    const pasteFromClipboard = useCallback(async () => {
        setContextMenu(null);
        const term = xtermRef.current;
        if (!term || !sessionIdRef.current) return;
        try {
            if (!navigator.clipboard?.readText) throw new Error('Clipboard read is unavailable');
            const text = await navigator.clipboard.readText();
            if (!text) {
                showNotice('剪贴板为空');
                return;
            }
            // 走 xterm paste，保留 bracketed paste 等多行文本处理语义。
            term.paste(text);
            term.focus();
        } catch (error) {
            console.error('[Terminal] paste failed:', error);
            showNotice('无法读取剪贴板，请使用 Ctrl+V');
        }
    }, [showNotice]);

    useEffect(() => {
        if (!contextMenu) return;
        const dismiss = (event: PointerEvent) => {
            if (!(event.target as Element | null)?.closest('[data-testid="terminal-context-menu"]')) {
                setContextMenu(null);
            }
        };
        const onEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setContextMenu(null);
        };
        window.addEventListener('pointerdown', dismiss, true);
        window.addEventListener('keydown', onEscape);
        return () => {
            window.removeEventListener('pointerdown', dismiss, true);
            window.removeEventListener('keydown', onEscape);
        };
    }, [contextMenu]);

    useEffect(() => () => {
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    }, []);

    // 同步判断视口是否在底部（写入前调用，免疫异步 scroll 事件污染）
    const isAtBottom = (): boolean => {
        const t = xtermRef.current;
        if (!t) return true;
        const b = t.buffer.active;
        return b.viewportY >= b.baseY - 1;
    };

    useLayoutEffect(() => {
        const container = containerRef.current;
        if (!container || !workspaceRoot) return;

        // ── 1. 初始化 xterm ──
        const isWindows = /windows/i.test(navigator.userAgent);
        const term = new XTerm({
            theme: XTERM_THEME,
            cursorBlink: true,
            fontFamily: 'JetBrains Mono, Menlo, Monaco, "Courier New", monospace',
            fontSize: 12,
            lineHeight: 1.3,
            scrollback: 5000,
            windowsPty: isWindows ? { backend: 'conpty' } : undefined, // ConPTY 折行模型对齐
        });

        const fitAddon = new FitAddon();
        term.loadAddon(fitAddon);
        term.open(container);
        fitAddon.fit();

        xtermRef.current = term;
        fitAddonRef.current = fitAddon;

        const sessionId = `term-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
        sessionIdRef.current = sessionId;

        let disposed = false;

        // ── 2. 创建 Worker 中的 PTY ──
        const reportCreateFailure = (err: any) => {
            console.error('[Terminal] PTY create failed:', err);
            if (!disposed) {
                const message = err?.error || err?.message || String(err || '未知错误');
                term.write(`\r\n\x1b[31m[终端启动失败: ${message}]\x1b[0m\r\n`);
            }
        };
        const createPty = () => {
            if (disposed) return;
            electronBridge.createTerminal({
                userId: USER_ID,
                sessionId,
                workDir: workspaceRoot,
                cols: term.cols,
                rows: term.rows,
            }).then((result: any) => {
                // 创建期间组件可能已卸载；立即销毁迟到会话，避免遗留 PowerShell。
                if (disposed) {
                    if (result?.success) electronBridge.destroyTerminal(sessionId);
                    return;
                }
                if (result?.success) {
                    console.log('[Terminal] Worker PTY ready:', result.sessionId, 'workerPid:', result.workerPid);
                    // 尺寸幂等同步
                    const { cols, rows } = term;
                    if (cols >= 10 && rows >= 2 &&
                        (lastDimsRef.current?.cols !== cols || lastDimsRef.current?.rows !== rows)) {
                        lastDimsRef.current = { cols, rows };
                        electronBridge.resizeTerminal(sessionId, cols, rows);
                    }
                    term.focus();
                } else {
                    reportCreateFailure(result);
                }
            }).catch(reportCreateFailure);
        };

        createPty();

        // ── 3. PTY 输出 → xterm ──
        const outputUnsub = electronBridge.onTerminalOutput((output: any) => {
            if (disposed || output.sessionId !== sessionId) return;

if (output.type === 'exit') {
                term.write(`\r\n\x1b[33m[进程已退出，退出码: ${output.exitCode ?? '?'}]\x1b[0m\r\n`);
                // shell 每次拉起即退出（配置错误/目录异常）时不能每 500ms 无脑重建：
                // 指数退避到 30s，并纳入清理，避免刷屏与进程风暴。
                if (reconnectTimerRef.current) return;
                reconnectAttemptsRef.current += 1;
                const delay = Math.min(500 * 2 ** (reconnectAttemptsRef.current - 1), 30_000);
                if (reconnectAttemptsRef.current > 1) {
                    term.write(`\x1b[33m[${Math.round(delay / 1000)}s 后重试（第 ${reconnectAttemptsRef.current} 次）]\x1b[0m\r\n`);
                }
                reconnectTimerRef.current = setTimeout(() => {
                    reconnectTimerRef.current = null;
                    if (!disposed) createPty();
                }, delay);
                return;
            }

            // 收到正常输出说明会话可用，重置退避计数。
            reconnectAttemptsRef.current = 0;

            const wasAtBottom = isAtBottom();
            term.write(output.data, () => {
                if (wasAtBottom) term.scrollToBottom();
            });
        });

        // ── 4. 用户按键 → PTY；仅复制/粘贴快捷键不进入 shell ──
        const dataDisposer = term.onData((data: string) => {
            electronBridge.sendTerminalInput(sessionId, data);
        });
        term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
            if (event.type !== 'keydown') return true;
            const key = event.key.toLowerCase();
            const commandKey = event.ctrlKey || event.metaKey;
            const copyShortcut = !event.altKey && (
                (commandKey && key === 'c' && (event.shiftKey || term.hasSelection())) ||
                (event.ctrlKey && key === 'insert')
            );
            if (copyShortcut) {
                event.preventDefault();
                void copySelection();
                return false;
            }
            const pasteShortcut = !event.altKey && (
                (commandKey && event.shiftKey && key === 'v') ||
                (!event.ctrlKey && !event.metaKey && event.shiftKey && key === 'insert')
            );
            if (pasteShortcut) {
                event.preventDefault();
                void pasteFromClipboard();
                return false;
            }
            // 无选区 Ctrl+C 保持原样，继续向 shell 发送 ETX 中断信号。
            return true;
        });

        // ── 5. Agent 输出 → xterm（直接写入，无延迟） ──
        const onAgentEcho = (e: Event) => {
            if (disposed) return;
            const detail = (e as CustomEvent).detail;
            if (typeof detail === 'string' && detail.length > 0) {
                try { term.write(detail); } catch { /* ignore */ }
            }
        };
        window.addEventListener('ui:terminal:data', onAgentEcho);

        // ── 6. Resize 处理 ──
        const syncResize = () => {
            if (disposed) return;
            try {
                fitAddon.fit();
                const { cols, rows } = term;
                if (cols < 10 || rows < 2) return; // 尺寸安全阀
                if (lastDimsRef.current?.cols === cols && lastDimsRef.current?.rows === rows) return;

                lastDimsRef.current = { cols, rows };
                electronBridge.resizeTerminal(sessionId, cols, rows);

                // fit 后同步滚动位置
                if (isAtBottom()) term.scrollToBottom();
            } catch { /* ignore */ }
        };

        const onResize = () => {
            if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
            resizeTimerRef.current = setTimeout(syncResize, 150);
        };

        const resizeObserver = new ResizeObserver(onResize);
        resizeObserver.observe(container);

        // ── 7. 清理 ──
        return () => {
            disposed = true;
            outputUnsub();
            dataDisposer.dispose();
            resizeObserver.disconnect();
if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
            if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
            window.removeEventListener('ui:terminal:data', onAgentEcho);
            electronBridge.destroyTerminal(sessionId);
            term.dispose();
            xtermRef.current = null;
            fitAddonRef.current = null;
        };
    }, [workspaceRoot]);

    // ── 渲染 ──
    return (
        <div
            className="w-full h-full bg-black relative flex flex-col min-h-0"
            data-testid="terminal-container"
            onContextMenu={(event) => {
                if (!workspaceRoot) return;
                event.preventDefault();
                const term = xtermRef.current;
                term?.focus();
                setContextMenu({
                    x: Math.max(8, Math.min(event.clientX, window.innerWidth - 196)),
                    y: Math.max(8, Math.min(event.clientY, window.innerHeight - 220)),
                    hasSelection: term?.hasSelection() ?? false,
                });
            }}
        >
            {!workspaceRoot && (
                <div className="absolute inset-0 z-10 bg-black/80 flex flex-col items-center justify-center p-6">
                    <div className="w-12 h-12 border border-white/10 flex items-center justify-center mb-6 animate-pulse">
                        <Lock size={20} className="text-white/20" />
                    </div>
                    <h3 className="text-[10px] font-semibold uppercase tracking-[0.3em] text-white/30">
                        终端已锁定
                    </h3>
                    <p className="text-[8px] text-white/15 mt-3 tracking-wide">
                        请先初始化工作区
                    </p>
                </div>
            )}
            <div className="flex-1 w-full relative min-h-0">
                <div ref={containerRef} className="absolute inset-0" />
            </div>
            {contextMenu && (
                <div
                    role="menu"
                    aria-label="终端操作"
                    data-testid="terminal-context-menu"
                    className="fixed z-50 w-44 rounded-md border border-white/10 bg-[#1f1f1f] p-1 text-xs text-white/80 shadow-2xl"
                    style={{ left: contextMenu.x, top: contextMenu.y }}
                    onMouseDown={(event) => event.preventDefault()}
                >
                    <button
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                        disabled={!contextMenu.hasSelection}
                        onClick={() => void copySelection()}
                    >
                        <Copy size={13} /> 复制
                        <span className="ml-auto text-[10px] text-white/30">Ctrl+C</span>
                    </button>
                    <button
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-white/10"
                        onClick={() => void pasteFromClipboard()}
                    >
                        <ClipboardPaste size={13} /> 粘贴
                        <span className="ml-auto text-[10px] text-white/30">Ctrl+Shift+V</span>
                    </button>
                    <div className="my-1 border-t border-white/10" />
                    <button
                        type="button"
                        role="menuitem"
                        className="w-full rounded px-2 py-1.5 text-left hover:bg-white/10"
                        onClick={() => {
                            xtermRef.current?.selectAll();
                            xtermRef.current?.focus();
                            setContextMenu(null);
                        }}
                    >
                        全选终端内容
                    </button>
                    <button
                        type="button"
                        role="menuitem"
                        className="w-full rounded px-2 py-1.5 text-left hover:bg-white/10"
                        onClick={() => void copySelection(true)}
                    >
                        复制全部输出
                    </button>
                    <div className="px-2 pb-1 pt-2 text-[10px] leading-4 text-white/30">
                        有选区时 Ctrl+C 复制；无选区时仍中断命令
                    </div>
                </div>
            )}
            {notice && (
                <div
                    role="status"
                    data-testid="terminal-copy-status"
                    className="pointer-events-none absolute bottom-3 right-3 z-40 rounded border border-white/10 bg-black/85 px-2.5 py-1.5 text-[11px] text-white/70 shadow-lg"
                >
                    {notice}
                </div>
            )}
        </div>
    );
};
