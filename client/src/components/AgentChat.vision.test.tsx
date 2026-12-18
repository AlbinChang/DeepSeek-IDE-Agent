/**
 * 视觉理解模式（Vision Mode）前端链路测试。
 *
 * 覆盖：工具条开关位置/默认态/持久化、默认模式参数零变化、
 * 粘贴图片 → stageAgentImages IPC → chips → startAgentChat 参数、
 * 以及「只有图片、没有文字」的可发送路径。
 *
 * 会话隔离说明：附件 chips 是 AgentChat 组件实例 state，而 AgentChat 由
 * AgentSessionRuntime 为每个会话各挂一份实例（见 AgentSessionWorkspace.tsx），
 * 因此切换会话/清空会话天然按会话隔离；本文件最后一条用例验证清空会话后 chips 被丢弃。
 */
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentSSE } from '@/hooks/useAgentSSE';
import { AgentChat } from '@/components/AgentChat';
import { clearSessionChatHistory, loadSessionChatHistory } from '@/services/db';
import { instructHistoryStorageKey } from '@/services/agentRuntimeLifecycle';
import {
    readSessionPreferences,
    resetSessionPreferencesMemory,
    sessionPreferencesStorageKey,
} from '@/services/sessionPreferences';

const state = vi.hoisted(() => ({
    starts: [] as any[],
    listeners: new Set<(event: any) => void>(),
    stageCalls: [] as any[],
    stageResult: undefined as any,
}));

// settings 必须是稳定引用：SettingsModal 的 useEffect 以 settings 为依赖并会 setState，
// 每次渲染都新建对象会触发无限重渲染（测试直接挂死，而不是报错）。
const ctx = vi.hoisted(() => ({
    settings: { providers: [{ id: 'test', name: 'Test', modelId: 'model', apiKey: 'key', baseURL: 'http://test' }] },
    addProblems: () => {},
    setProvider: () => {},
    setModel: () => {},
    updateSettings: () => {},
    setLocale: () => {},
}));

vi.mock('@/providers/AgentContext', () => ({
    useAgentContext: () => ({
        workspaceRoot: 'D:/workspace',
        locale: 'zh-CN',
        provider: 'test',
        model: 'model',
        settings: ctx.settings,
        setProvider: ctx.setProvider,
        setModel: ctx.setModel,
        updateSettings: ctx.updateSettings,
        setLocale: ctx.setLocale,
    }),
    useProblemContext: () => ({ addProblems: ctx.addProblems }),
}));

const SESSION_ID = 'vision-session';

function installApi() {
    (window as any).electronAPI = {
        getAgentRecovery: vi.fn(async () => ({ success: true, recovery: null })),
        updateAgentSession: vi.fn(async ({ title }: any) => ({
            success: true,
            session: { sessionId: SESSION_ID, userId: 'u', workspaceRoot: 'D:/workspace', title, createdAt: 1, updatedAt: 1 },
        })),
        startAgentChat: vi.fn(async (params: any) => {
            state.starts.push(params);
            return `stream-${state.starts.length}`;
        }),
        cancelAgentChat: vi.fn(),
        onAgentEvent: vi.fn((callback: (event: any) => void) => {
            state.listeners.add(callback);
            return () => { state.listeners.delete(callback); };
        }),
        listAgentEventStreams: vi.fn(async () => ({ success: true, streams: [] })),
        readAgentStreamEvents: vi.fn(async () => ({ success: true, entries: [], latestSeq: 0, hasMore: false, active: false, terminal: true })),
        clearSession: vi.fn(async () => ({ success: true })),
        stageAgentImages: vi.fn(async (params: any) => {
            state.stageCalls.push(params);
            if (state.stageResult) return state.stageResult;
            return {
                success: true,
                attachments: params.images.map((image: any, index: number) => ({
                    attachmentId: `att-${state.stageCalls.length}-${index + 1}`,
                    name: image.name,
                    size: image.data.byteLength,
                })),
            };
        }),
    };
}

const Harness = ({ sessionId }: { sessionId: string }) => {
    const controller = useAgentSSE(sessionId);
    return <AgentChat sessionId={sessionId} controller={controller} />;
};

const renderChat = (sessionId = SESSION_ID) => render(<Harness sessionId={sessionId} />);

const pasteImage = (name = 'shot.png', bytes = [1, 2, 3, 4]) => {
    const file = new File([new Uint8Array(bytes)], name, { type: 'image/png' });
    fireEvent.paste(screen.getByTestId('agent-chat-input'), {
        clipboardData: {
            files: [file],
            items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
        },
    });
    return file;
};

const sendCurrent = async () => {
    const before = state.starts.length;
    fireEvent.click(screen.getByTitle('发送消息'));
    await waitFor(() => expect(state.starts.length).toBeGreaterThan(before));
};

/** 结束当前流，避免 isLoading 悬挂影响后续断言/卸载。 */
const finishStream = async () => {
    const start = state.starts.at(-1);
    if (!start) return;
    const streamId = `stream-${state.starts.length}`;
    await act(async () => {
        for (const listener of state.listeners) {
            listener({ sessionId: start.sessionId || SESSION_ID, streamId, traceId: start.traceId, type: 'init', timestamp: Date.now() });
        }
        for (const listener of state.listeners) {
            listener({ sessionId: start.sessionId || SESSION_ID, streamId, traceId: start.traceId, type: 'done', timestamp: Date.now() });
        }
        await Promise.resolve();
    });
};

beforeEach(async () => {
    localStorage.clear();
    resetSessionPreferencesMemory();
    let previewId = 0;
    (URL as any).createObjectURL = vi.fn(() => `blob:vision-${++previewId}`);
    (URL as any).revokeObjectURL = vi.fn();
    // fake-indexeddb 在模块级持久化，用例间必须清掉同一 sessionId 的历史消息。
    await Promise.all([SESSION_ID, 'controls-a', 'controls-b', 'model-refresh', 'stale-pref'].map(sessionId => clearSessionChatHistory(sessionId)));
    state.starts = [];
    state.stageCalls = [];
    state.stageResult = undefined;
    state.listeners.clear();
    ctx.settings.providers = [
        { id: 'test', name: 'Test', modelId: 'model', apiKey: 'key', baseURL: 'http://test' },
        { id: 'other', name: 'Other', modelId: 'other-model', apiKey: 'key2', baseURL: 'http://other' },
    ];
    installApi();
});

afterEach(async () => {
    cleanup();
    await Promise.resolve();
    vi.restoreAllMocks();
});

describe('AgentChat 视觉理解模式', () => {
    it('a. 开关位于思考强度与模型选择器之间，默认关闭，点击切换 aria-pressed 并写 localStorage', async () => {
        renderChat();
        const toggle = await screen.findByTestId('vision-toggle');

        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(localStorage.getItem('vision_enabled')).toBeNull();
        expect(readSessionPreferences(SESSION_ID).visionEnabled).toBe(false);

        // 位置：Max（思考强度） → 视觉理解 → 模型选择器
        const maxButton = screen.getByRole('button', { name: 'Max' });
        const modelButton = screen.getByRole('button', { name: /Test \/ model/ });
        expect(maxButton.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(toggle.compareDocumentPosition(modelButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.queryByTestId('vision-attachments')).toBeNull();

        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-pressed', 'true');
        expect(readSessionPreferences(SESSION_ID).visionEnabled).toBe(true);
        expect(localStorage.getItem('vision_enabled')).toBeNull();

        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(readSessionPreferences(SESSION_ID).visionEnabled).toBe(false);
        expect(localStorage.getItem(sessionPreferencesStorageKey(SESSION_ID))).not.toBeNull();
    });

    it('b. 默认关闭时 startAgentChat 不携带 visionEnabled:true / imageAttachments', async () => {
        renderChat();
        await screen.findByTestId('vision-toggle');

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '你好，普通提问' } });
        await sendCurrent();

        const params = state.starts[0];
        expect(params.userInstruct).toBe('你好，普通提问');
        expect(params.visionEnabled).toBeUndefined();
        expect(params.imageAttachments).toBeUndefined();
        expect(state.stageCalls).toHaveLength(0);
        await finishStream();
    });

    it('c. 开启后粘贴图片：调用 stageAgentImages、展示 chips、发送携带 visionEnabled 与 attachmentId', async () => {
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));

        await act(async () => { pasteImage('shot.png'); });

        const container = await screen.findByTestId('vision-attachments');
        expect(container).toBeInTheDocument();
        const chips = screen.getAllByTestId('vision-attachment');
        expect(chips).toHaveLength(1);
        expect(chips[0].textContent).toContain('shot.png');
        expect(chips[0].textContent).toContain('4 B');

        // 字节只在 staging IPC 中传递一次，且是 Uint8Array。
        expect(state.stageCalls).toHaveLength(1);
        expect(state.stageCalls[0].sessionId).toBe(SESSION_ID);
        expect(state.stageCalls[0].images[0].name).toBe('shot.png');
        expect(state.stageCalls[0].images[0].data).toBeInstanceOf(Uint8Array);
        expect(Array.from(state.stageCalls[0].images[0].data)).toEqual([1, 2, 3, 4]);

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '这张图在说什么？' } });
        await sendCurrent();

        const params = state.starts[0];
        expect(params.visionEnabled).toBe(true);
        expect(params.imageAttachments).toEqual([{ attachmentId: 'att-1-1' }]);
        expect(params.userInstruct).toContain('这张图在说什么？');
        expect(params.userInstruct).not.toContain('base64');

        // 用户消息以「[图片] 名称」文本占位落库（界面渲染同一字符串），不含 base64。
        await waitFor(async () => {
            const rows = await loadSessionChatHistory(SESSION_ID);
            const userRow = rows.find(row => row.role === 'user');
            expect(userRow?.content).toContain('这张图在说什么？');
            expect(userRow?.content).toContain('[图片] shot.png');
            expect(String(userRow?.content)).not.toMatch(/[A-Za-z0-9+/]{200,}/);
        });

        // 说明：消息列表由 Virtuoso 渲染，jsdom 下视口高度为 0 不会真正挂载消息项，
        // 因此「界面占位文本」以落库内容（渲染源同一字符串）作为证据。

        // 发送被接受后 chips 清空。
        await waitFor(() => expect(screen.queryByTestId('vision-attachments')).toBeNull());
        await finishStream();
    });

    it('d. 只有图片、没有文字也能发送', async () => {
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));
        await act(async () => { pasteImage('only-image.png'); });
        await screen.findByTestId('vision-attachments');

        const sendButton = screen.getByTitle('发送消息') as HTMLButtonElement;
        expect(sendButton.disabled).toBe(false);
        expect(screen.getByTestId('agent-chat-input')).toHaveValue('');

        await sendCurrent();
        const params = state.starts[0];
        expect(params.userInstruct).toBe('');
        expect(params.visionEnabled).toBe(true);
        expect(params.imageAttachments).toEqual([{ attachmentId: 'att-1-1' }]);
        // 纯图片轮次的可见内容只剩占位文本。
        await waitFor(async () => {
            const rows = await loadSessionChatHistory(SESSION_ID);
            expect(rows.find(row => row.role === 'user')?.content).toBe('[图片] only-image.png');
        });
        await waitFor(() => expect(screen.queryByTestId('vision-attachments')).toBeNull());
        await finishStream();
    });

    it('e. 视觉关闭时粘贴图片：只提示，不调用 staging IPC', async () => {
        renderChat();
        await screen.findByTestId('vision-toggle');

        await act(async () => { pasteImage('ignored.png'); });

        const hint = await screen.findByTestId('vision-hint');
        expect(hint.textContent).toContain('请先开启视觉理解');
        expect(state.stageCalls).toHaveLength(0);
        expect(screen.queryByTestId('vision-attachments')).toBeNull();
    });

    it('f. 移除附件 chips 后不再携带该图片', async () => {
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));
        await act(async () => { pasteImage('remove-me.png'); });
        await screen.findByTestId('vision-attachments');

        fireEvent.click(screen.getByRole('button', { name: '移除图片 remove-me.png' }));
        expect(screen.queryByTestId('vision-attachments')).toBeNull();

        // 移除后无文字 → 回到不可发送状态。
        expect((screen.getByTitle('发送消息') as HTMLButtonElement).disabled).toBe(true);
    });

    it('g. staging 失败时给出提示且不产生 chips', async () => {
        state.stageResult = { success: false, error: '磁盘写入失败' };
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));

        await act(async () => { pasteImage('fail.png'); });

        const hint = await screen.findByTestId('vision-hint');
        expect(hint.textContent).toContain('图片添加失败');
        expect(hint.textContent).toContain('磁盘写入失败');
        expect(screen.queryByTestId('vision-attachments')).toBeNull();
    });

    it('h. 清空会话时丢弃未发送的附件（附件状态随会话实例重置）', async () => {
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));

        // 先发一轮，让「清空历史会话」按钮出现。
        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '第一轮' } });
        await sendCurrent();
        await finishStream();
        await waitFor(() => expect(screen.getByTitle('清空历史会话')).toBeInTheDocument());

        // 未发送的附件在清空后不能残留。
        await act(async () => { pasteImage('pending.png'); });
        await screen.findByTestId('vision-attachments');

        fireEvent.click(screen.getByTitle('清空历史会话'));
        fireEvent.click(await screen.findByRole('button', { name: '确认清空' }));

        await waitFor(() => expect(screen.queryByTestId('vision-attachments')).toBeNull());
        expect(screen.getByTestId('agent-chat-input')).toHaveValue('');
    });

    it('h1. 暂停后清空会话给出进行中反馈，后端完成后清空 UI', async () => {
        renderChat();
        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '长任务' } });
        await sendCurrent();
        await waitFor(() => expect(screen.getAllByTitle('停止生成').length).toBeGreaterThan(0));

        fireEvent.click(screen.getAllByTitle('停止生成')[0]);
        await waitFor(() => expect(screen.getByTitle('清空历史会话')).toBeInTheDocument());
        expect((window as any).electronAPI.cancelAgentChat).toHaveBeenCalled();

        let resolveClear!: (value: { success: boolean }) => void;
        const clearPromise = new Promise<{ success: boolean }>((resolve) => { resolveClear = resolve; });
        (window as any).electronAPI.clearSession.mockImplementationOnce(() => clearPromise);

        fireEvent.click(screen.getByTitle('清空历史会话'));
        fireEvent.click(await screen.findByRole('button', { name: '确认清空' }));

        expect(await screen.findByTestId('clear-session-status')).toHaveTextContent('清空中');
        expect(screen.getByTitle('正在清空会话')).toBeDisabled();

        await act(async () => {
            resolveClear({ success: true });
            await Promise.resolve();
        });

        await waitFor(() => expect(screen.queryByTestId('clear-session-status')).toBeNull());
        await waitFor(() => expect(screen.getByTestId('agent-chat-input')).toHaveValue(''));
        expect(screen.queryByTitle('清空历史会话')).toBeNull();
        expect(screen.getByText('会话已清空')).toBeInTheDocument();
    });

    it('h1b. 清空失败时显示错误反馈并恢复清空按钮', async () => {
        renderChat();
        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '第一轮' } });
        await sendCurrent();
        await finishStream();
        await waitFor(() => expect(screen.getByTitle('清空历史会话')).toBeInTheDocument());

        (window as any).electronAPI.clearSession.mockRejectedValueOnce(new Error('后台未响应'));
        fireEvent.click(screen.getByTitle('清空历史会话'));
        fireEvent.click(await screen.findByRole('button', { name: '确认清空' }));

        expect(await screen.findByText('清空失败：后台未响应')).toBeInTheDocument();
        expect(screen.getByTitle('清空历史会话')).toBeEnabled();
        expect(screen.queryByTestId('clear-session-status')).toBeNull();
    });

    it('h2. 清空会话并重新挂载后，方向键上召回文本与附件，再发送仍携带 attachmentId', async () => {
        const first = renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));
        await act(async () => { pasteImage('recall.png', [9, 8, 7]); });
        await screen.findByTestId('vision-attachments');
        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '请阅读这张图片' } });
        await sendCurrent();
        await finishStream();

        const historyKey = instructHistoryStorageKey(SESSION_ID);
        await waitFor(() => expect(localStorage.getItem(historyKey)).toContain('att-1-1'));
        const stored = localStorage.getItem(historyKey) || '';
        expect(stored).toContain('请阅读这张图片');
        expect(stored).toContain('recall.png');
        expect(stored).not.toContain('base64');
        expect(stored).not.toContain('blob:');

        fireEvent.click(screen.getByTitle('清空历史会话'));
        fireEvent.click(await screen.findByRole('button', { name: '确认清空' }));
        await waitFor(() => expect(screen.getByTestId('agent-chat-input')).toHaveValue(''));
        expect(localStorage.getItem(historyKey)).toBe(stored);

        // 模拟关闭后重新打开：指令历史从 localStorage 恢复，附件 chips 由引用重建。
        first.unmount();
        renderChat();
        const recalledInput = await screen.findByTestId('agent-chat-input');
        await act(async () => { await Promise.resolve(); });
        fireEvent.keyDown(recalledInput, { key: 'ArrowUp' });

        const attachments = await screen.findByTestId('vision-attachments');
        expect(attachments.textContent).toContain('recall.png');
        expect(recalledInput).toHaveValue('请阅读这张图片');

        await sendCurrent();
        expect(state.starts).toHaveLength(2);
        expect(state.starts[1].visionEnabled).toBe(true);
        expect(state.starts[1].userInstruct).toContain('请阅读这张图片');
        expect(state.starts[1].imageAttachments).toEqual([{ attachmentId: 'att-1-1' }]);
        await finishStream();
    });

    it('h3. 当前任务运行中，粘贴图片的新指令可加入队列并保留附件', async () => {
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '当前长任务' } });
        await sendCurrent();
        expect(state.starts).toHaveLength(1);

        await act(async () => { pasteImage('queued.png'); });
        await screen.findByTestId('vision-attachments');
        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '排队读取这张图' } });

        fireEvent.click(screen.getByTitle('加入排队，前一条完成后自动执行'));
        const queue = await screen.findByTestId('agent-instruction-queue', {}, { timeout: 5000 });
        expect(queue.textContent).toContain('排队读取这张图');
        expect(queue.textContent).toContain('含 1 张图片');
        expect(screen.queryByTestId('vision-attachments')).toBeNull();
        expect(state.starts).toHaveLength(1);

        await finishStream();
        await waitFor(() => expect(state.starts).toHaveLength(2));
        expect(state.starts[1].userInstruct).toContain('排队读取这张图');
        expect(state.starts[1].visionEnabled).toBe(true);
        expect(state.starts[1].imageAttachments).toEqual([{ attachmentId: 'att-1-1' }]);
        await finishStream();
    });

    it('h4. 可修改/删除任一排队项，顺序与图片附件保持不变，第 4 项也可操作', async () => {
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));
        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '当前长任务' } });
        await sendCurrent();

        await act(async () => { pasteImage('queued.png'); });
        // 等待暂存完成；否则发送按钮仍 disabled，点击会被正确丢弃。
        await screen.findByTestId('vision-attachments');
        await waitFor(() => expect(screen.getByTitle('加入排队，前一条完成后自动执行')).toBeEnabled());
        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '原始排队文字' } });
        fireEvent.click(screen.getByTitle('加入排队，前一条完成后自动执行'));
        let queue = await screen.findByTestId('agent-instruction-queue', {}, { timeout: 1500 });
        const firstQueuedId = screen.getByTestId('queued-instruction').getAttribute('data-queue-id');
        fireEvent.click(screen.getByRole('button', { name: '修改排队指令 1' }));
        fireEvent.change(screen.getByTestId('queued-instruction-editor'), { target: { value: '  修改后的排队文字  ' } });
        fireEvent.keyDown(screen.getByTestId('queued-instruction-editor'), { key: 'Enter', ctrlKey: true });
        expect(queue.textContent).toContain('修改后的排队文字');
        expect(queue.textContent).toContain('含 1 张图片');
        expect(screen.getByTestId('queued-instruction').getAttribute('data-queue-id')).toBe(firstQueuedId);

        for (const text of ['排队二', '排队三', '排队四']) {
            fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: text } });
            fireEvent.click(screen.getByTitle('加入排队，前一条完成后自动执行'));
        }
        expect(screen.getAllByTestId('queued-instruction')).toHaveLength(4);
        expect(screen.getByRole('button', { name: '修改排队指令 4' })).toBeVisible();
        const remainingIds = screen.getAllByTestId('queued-instruction').map(item => item.getAttribute('data-queue-id'));
        fireEvent.click(screen.getByRole('button', { name: '删除排队指令 4' }));
        expect(screen.getAllByTestId('queued-instruction').map(item => item.getAttribute('data-queue-id'))).toEqual(remainingIds.slice(0, 3));
        expect(queue.textContent).not.toContain('排队四');
        expect(state.starts).toHaveLength(1);

        await finishStream();
        await waitFor(() => expect(state.starts).toHaveLength(2));
        expect(state.starts[1].userInstruct).toContain('修改后的排队文字');
        expect(state.starts[1].imageAttachments).toEqual([{ attachmentId: 'att-1-1' }]);
        await finishStream();
        await waitFor(() => expect(state.starts).toHaveLength(3));
        await finishStream();
        await waitFor(() => expect(state.starts).toHaveLength(4));
        expect(state.starts.map(start => start.userInstruct)).toEqual(['当前长任务', '修改后的排队文字', '排队二', '排队三']);
        await finishStream();
    });

    it('h5. 关闭视觉后迟到的 staging 结果被丢弃并释放预览', async () => {
        let resolveStage!: (value: any) => void;
        state.stageResult = new Promise(resolve => { resolveStage = resolve; });
        renderChat();
        const toggle = await screen.findByTestId('vision-toggle');
        fireEvent.click(toggle);

        pasteImage('late.png');
        await waitFor(() => expect(state.stageCalls).toHaveLength(1));
        fireEvent.click(toggle);

        await act(async () => {
            resolveStage({
                success: true,
                attachments: [{ attachmentId: 'late-1', name: 'late.png', size: 4 }],
            });
            await Promise.resolve();
        });

        await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:vision-1'));
        expect(screen.queryByTestId('vision-attachments')).toBeNull();

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '默认模式发送' } });
        await sendCurrent();
        expect(state.starts[0].imageAttachments).toBeUndefined();
        await finishStream();
    });

    it('h6. 组件卸载后迟到的 staging 结果也会释放预览', async () => {
        let resolveStage!: (value: any) => void;
        state.stageResult = new Promise(resolve => { resolveStage = resolve; });
        const view = renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));

        pasteImage('unmounted.png');
        await waitFor(() => expect(state.stageCalls).toHaveLength(1));
        view.unmount();

        await act(async () => {
            resolveStage({
                success: true,
                attachments: [{ attachmentId: 'late-2', name: 'unmounted.png', size: 4 }],
            });
            await Promise.resolve();
        });

        await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:vision-1'));
    });

    it('i. 工具条与输入框共用左右边界，模型选择器左对齐，输入框增加一行高度', async () => {
        renderChat();
        const input = await screen.findByTestId('agent-chat-input');
        const toolbar = screen.getByTestId('agent-chat-toolbar');
        const inputFrame = input.parentElement;
        const provider = screen.getByTestId('agent-provider-selector');

        // 输入框外框与工具条是同一 max-w-4xl 容器的直接子节点；工具条不得再内缩 4px。
        expect(inputFrame?.parentElement).toBe(toolbar.parentElement);
        expect(toolbar).toHaveClass('px-0');
        expect(toolbar).not.toHaveClass('px-1');

        // 用户反馈模型右对齐不好看：去掉 ml-auto，按工具条自然顺序靠左。
        expect(provider).not.toHaveClass('ml-auto');

        // h-20(80px) -> h-24(96px)，为输入区增加约一行文本的视觉空间。
        expect(input).toHaveClass('h-24');
        expect(input).not.toHaveClass('h-20');
    });

    it('j. Composer 变窄时思考强度折叠为纵向悬浮菜单，支持选择、外部点击和 Escape 关闭', async () => {
        renderChat();
        await screen.findByTestId('agent-chat-input');

        // 结构契约：横向组与折叠按钮同时存在，可见性由 Electron E2E 的容器查询实测。
        const composer = screen.getByTestId('agent-chat-toolbar').parentElement!;
        expect(composer).toHaveClass('agent-composer');
        expect(screen.getByTestId('agent-thinking-inline')).toHaveClass('agent-thinking-inline');
        expect(screen.getByTestId('agent-thinking-collapse')).toHaveClass('agent-thinking-collapse');

        const trigger = screen.getByTestId('agent-thinking-compact-toggle');
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(trigger).toHaveTextContent('High');

        // 展开纵向菜单；四档顺序稳定，当前档位为 High。
        fireEvent.click(trigger);
        const menu = screen.getByTestId('agent-thinking-menu');
        expect(menu).toHaveAttribute('role', 'menu');
        expect(menu.querySelector('.flex-col')).toHaveClass('flex-col');
        const options = ['default', 'low', 'high', 'max'].map(
            value => within(menu).getByTestId(`agent-thinking-menu-${value}`),
        );
        for (let index = 1; index < options.length; index += 1) {
            expect(options[index - 1].compareDocumentPosition(options[index]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        }
        expect(within(menu).getByTestId('agent-thinking-menu-high')).toHaveAttribute('aria-checked', 'true');

        // 选择 Low：持久化、更新当前档位并关闭菜单。
        fireEvent.click(within(menu).getByTestId('agent-thinking-menu-low'));
        expect(readSessionPreferences(SESSION_ID).reasoningEffort).toBe('low');
        expect(localStorage.getItem('reasoning_effort')).toBeNull();
        expect(screen.queryByTestId('agent-thinking-menu')).toBeNull();
        expect(trigger).toHaveTextContent('Low');

        // 外部点击关闭。
        fireEvent.click(trigger);
        expect(screen.getByTestId('agent-thinking-menu')).toBeInTheDocument();
        fireEvent.mouseDown(screen.getByTestId('agent-chat-input'));
        await waitFor(() => expect(screen.queryByTestId('agent-thinking-menu')).toBeNull());

        // Escape 关闭。
        fireEvent.click(trigger);
        fireEvent.keyDown(window, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByTestId('agent-thinking-menu')).toBeNull());
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
    });

    it('k. A/B 会话分别恢复自己的视觉、思考和模型选择，后端请求不串会话', async () => {
        const first = renderChat('controls-a');
        const visionA = await screen.findByTestId('vision-toggle');
        fireEvent.click(visionA);
        fireEvent.click(screen.getByTestId('agent-thinking-inline-low'));
        fireEvent.click(screen.getByRole('button', { name: /Test \/ model/ }));
        fireEvent.click(screen.getByRole('option', { name: /Other/ }));
        expect(visionA).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('agent-thinking-inline-low')).toHaveClass('bg-amber-600/80');
        expect(screen.getByRole('button', { name: /Other \/ other-model/ })).toBeInTheDocument();

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: 'request-a' } });
        await sendCurrent();
        expect(state.starts[0]).toMatchObject({
            sessionId: 'controls-a', provider: 'other', model: 'other-model', reasoningEffort: 'low', visionEnabled: true,
        });
        await finishStream();
        first.unmount();

        const second = renderChat('controls-b');
        const visionB = await screen.findByTestId('vision-toggle');
        expect(visionB).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByTestId('agent-thinking-inline-high')).toHaveClass('bg-emerald-600/80');
        expect(screen.getByRole('button', { name: /Test \/ model/ })).toBeInTheDocument();

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: 'request-b' } });
        await sendCurrent();
        expect(state.starts[1]).toMatchObject({
            sessionId: 'controls-b', provider: 'test', model: 'model', reasoningEffort: 'high',
        });
        expect(state.starts[1].visionEnabled).toBeUndefined();
        await finishStream();
        second.unmount();

        // 同会话重新挂载（刷新/重新激活等价路径）后仍恢复自己的偏好。
        renderChat('controls-a');
        const restoredVisionA = await screen.findByTestId('vision-toggle');
        expect(restoredVisionA).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('agent-thinking-inline-low')).toHaveClass('bg-amber-600/80');
        expect(screen.getByRole('button', { name: /Other \/ other-model/ })).toBeInTheDocument();

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: 'request-a-again' } });
        await sendCurrent();
        expect(state.starts[2]).toMatchObject({
            sessionId: 'controls-a', provider: 'other', model: 'other-model', reasoningEffort: 'low', visionEnabled: true,
        });
        await finishStream();
        expect(localStorage.getItem('vision_enabled')).toBeNull();
        expect(localStorage.getItem('reasoning_effort')).toBeNull();
    });

    it('k2. 设置里切换模型后，当前会话选择器与请求同步使用新模型', async () => {
        ctx.settings = {
            providers: [
                { id: 'test', name: 'Test', modelId: 'model-reasoner', apiKey: 'key', baseURL: 'http://test' },
                { id: 'other', name: 'Other', modelId: 'other-model', apiKey: 'key2', baseURL: 'http://other' },
            ],
        };
        const view = renderChat('model-refresh');
        await screen.findByTestId('vision-toggle');
        expect(screen.getByRole('button', { name: /Test \/ model-reasoner/ })).toBeInTheDocument();

        ctx.settings = {
            providers: [
                { id: 'test', name: 'Test', modelId: 'flash-model', apiKey: 'key', baseURL: 'http://test' },
                { id: 'other', name: 'Other', modelId: 'other-model', apiKey: 'key2', baseURL: 'http://other' },
            ],
        };
        view.rerender(<Harness sessionId='model-refresh' />);
        await waitFor(() => expect(screen.getByRole('button', { name: /Test \/ flash-model/ })).toBeInTheDocument());

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '继续' } });
        await sendCurrent();
        expect(state.starts[0]).toMatchObject({ sessionId: 'model-refresh', provider: 'test', model: 'flash-model' });
        expect(readSessionPreferences('model-refresh').model).toBe('flash-model');
        await finishStream();
    });

    it('k3. 旧会话缓存了过期模型时，渲染和发送均按当前 provider 配置修复', async () => {
        localStorage.setItem(sessionPreferencesStorageKey('stale-pref'), JSON.stringify({
            provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high', visionEnabled: false,
        }));
        ctx.settings = {
            providers: [
                { id: 'deepseek', name: 'DeepSeek', modelId: 'deepseek-flash', apiKey: 'key', baseURL: 'http://test' },
            ],
        };
        renderChat('stale-pref');
        await screen.findByTestId('vision-toggle');
        expect(screen.getByRole('button', { name: /DeepSeek \/ deepseek-flash/ })).toBeInTheDocument();
        expect(readSessionPreferences('stale-pref').model).toBe('deepseek-flash');

        fireEvent.change(screen.getByTestId('agent-chat-input'), { target: { value: '继续' } });
        await sendCurrent();
        expect(state.starts[0]).toMatchObject({ sessionId: 'stale-pref', provider: 'deepseek', model: 'deepseek-flash' });
        await finishStream();
    });

    it('l. 同一截图跨重复 paste 事件只生成一张卡片，悬浮预览可打开关闭并在删除时释放', async () => {
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));

        await act(async () => { pasteImage('image.png', [1, 2, 3, 4]); });
        await screen.findByTestId('vision-attachment');
        await act(async () => { pasteImage('image.png', [1, 2, 3, 4]); });

        expect(screen.getAllByTestId('vision-attachment')).toHaveLength(1);
        expect(state.stageCalls).toHaveLength(1);
        const chip = screen.getByTestId('vision-attachment');
        fireEvent.mouseEnter(chip);
        expect(screen.getByTestId('vision-attachment-preview')).toHaveAttribute('role', 'tooltip');
        expect(screen.getByTestId('vision-attachment-preview-image')).toHaveAttribute('src', 'blob:vision-1');
        fireEvent.mouseLeave(chip);
        expect(screen.queryByTestId('vision-attachment-preview')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: '移除图片 image.png' }));
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:vision-1');
        expect(screen.queryByTestId('vision-attachment')).toBeNull();
    });

    it('m. 同名同大小但字节不同的截图仍分别保留', async () => {
        renderChat();
        fireEvent.click(await screen.findByTestId('vision-toggle'));
        await act(async () => { pasteImage('image.png', [1, 2, 3, 4]); });
        await screen.findByTestId('vision-attachment');
        await act(async () => { pasteImage('image.png', [5, 6, 7, 8]); });

        await waitFor(() => expect(screen.getAllByTestId('vision-attachment')).toHaveLength(2));
        await waitFor(() => expect(state.stageCalls).toHaveLength(2));
    });

    it('n. recovery:get 瞬时超时自动重试成功，不显示红色超时错误条', async () => {
        const api = (window as any).electronAPI;
        api.getAgentRecovery.mockRejectedValueOnce(new Error('Agent worker recovery:get request timed out after 10000ms'));
        renderChat();
        await waitFor(() => expect(api.getAgentRecovery).toHaveBeenCalledTimes(2), { timeout: 3000 });
        await waitFor(() => expect(screen.queryByText(/recovery:get request timed out/i)).toBeNull());
        expect(screen.queryByText(/读取恢复状态超时/)).toBeNull();
    });
});
