/**
 * 流式提交节奏回归测试（直接驱动 useAgentSSE，不经过 Virtuoso）。
 *
 * 覆盖：
 * 1. 第一个增量同步上屏（不再等 50ms 定时器 + 帧）；
 * 2. 同一帧窗口内的多个增量合并为极少量提交（不逐 chunk 重渲染）；
 * 3. 合并后文本不丢字、不重复；
 * 4. 后台会话不会被逐帧提交（降频）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentSSE } from '@/hooks/useAgentSSE';

interface StartParams {
    traceId: string;
    [key: string]: unknown;
}

const bridge = vi.hoisted(() => ({
    starts: [] as StartParams[],
    active: null as null | {
        streamId: string;
        traceId: string;
        onEvent: (chunk: Record<string, unknown>) => void;
        finish: () => void;
    },
}));

vi.mock('@/providers/AgentContext', () => ({
    useAgentContext: () => ({
        workspaceRoot: 'D:/workspace',
        locale: 'zh-CN',
        provider: 'test',
        model: 'model',
        settings: { providers: [{ id: 'test', name: 'Test', modelId: 'model', apiKey: 'key', baseURL: 'http://test' }] },
    }),
    useProblemContext: () => ({ addProblems: () => {} }),
}));

vi.mock('@/services/electron-bridge', () => ({
    electronBridge: {
        // 与真实桥一致：startAgentChat 在流结束（done/error）时才 resolve。
        startAgentChat: vi.fn((params: StartParams, onEvent: (chunk: Record<string, unknown>) => void) => {
            bridge.starts.push(params);
            const streamId = `stream-${bridge.starts.length}`;
            return new Promise<void>((resolve) => {
                bridge.active = { streamId, traceId: params.traceId, onEvent, finish: resolve };
            });
        }),
        cancelAgentChat: vi.fn(),
        onAgentEvent: vi.fn(() => () => {}),
        listAgentEventStreams: vi.fn(async () => ({ success: true, streams: [] })),
        readAgentStreamEvents: vi.fn(async () => ({ success: true, entries: [], latestSeq: 0, hasMore: false, active: false, terminal: true })),
        clearSession: vi.fn(async () => ({ success: true })),
        stageAgentImages: vi.fn(async () => ({ success: true, attachments: [] })),
    },
}));

vi.mock('@/services/db', () => ({
    loadSessionChatHistory: vi.fn(async () => []),
    loadSessionUiState: vi.fn(async () => undefined),
    clearSessionChatHistory: vi.fn(async () => undefined),
    recordTokenUsage: vi.fn(async () => undefined),
    putChatMessages: vi.fn(async () => undefined),
    saveChatUiState: vi.fn(async () => undefined),
}));

const SESSION_ID = 'stream-cadence-session';
let commitCount = 0;

const Harness = ({ active = true }: { active?: boolean }) => {
    const controller = useAgentSSE(SESSION_ID, active);
    // 统计 React 实际提交次数（effect 在每次提交后执行），而不是渲染函数执行次数。
    useEffect(() => { commitCount += 1; });
    const assistantText = controller.messages
        .filter(message => message.role === 'assistant')
        .map(message => message.content)
        .join('|');
    return (
        <div>
            <div data-testid="assistant-text">{assistantText}</div>
            <div data-testid="is-loading">{controller.isLoading ? '1' : '0'}</div>
            <button type="button" onClick={() => { void controller.append({ id: 'user-1', role: 'user', content: '开始' }); }}>
                send
            </button>
        </div>
    );
};

const startStream = async (active = true) => {
    render(<Harness active={active} />);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(bridge.starts).toHaveLength(1));
    await act(async () => { await Promise.resolve(); });
    const emit = async (event: Record<string, unknown>) => {
        await act(async () => {
            bridge.active!.onEvent({ traceId: bridge.active!.traceId, timestamp: Date.now(), ...event });
            await Promise.resolve();
        });
        if (event.type === 'done' || event.type === 'error') bridge.active!.finish();
    };
    return emit;
};

describe('useAgentSSE 流式提交节奏', () => {
    beforeEach(() => {
        bridge.starts = [];
        bridge.active = null;
        commitCount = 0;
    });

    afterEach(() => cleanup());

    it('首个增量同步上屏，burst 合并为极少量提交且不丢字', async () => {
        const emit = await startStream();

        // 流的第一条可见增量（此前没有任何提交）：同步上屏，不等待定时器/帧。
        const rendersBeforeText = commitCount;
        await emit({ type: 'text', content: '第一段' });
        expect(screen.getByTestId('assistant-text').textContent).toBe('第一段');
        expect(commitCount - rendersBeforeText).toBe(1);

        // 后续增量按帧提交（≤1 帧），不会攒到结束才显示。
        await emit({ type: 'init', traceId: bridge.starts[0].traceId });
        await emit({ type: 'text', content: '，第二段' });
        await waitFor(() => expect(screen.getByTestId('assistant-text').textContent).toBe('第一段，第二段'));

        // 同一帧窗口内 40 个增量：应合并为极少次提交，而不是 40 次重渲染。
        const rendersBeforeBurst = commitCount;
        for (let index = 0; index < 40; index += 1) {
            await emit({ type: 'text', content: '字' });
        }
        await waitFor(() => expect(screen.getByTestId('assistant-text').textContent).toBe(`第一段，第二段${'字'.repeat(40)}`));
        expect(commitCount - rendersBeforeBurst).toBeLessThanOrEqual(4);

        await emit({ type: 'done', content: '' });
        await waitFor(() => expect(screen.getByTestId('is-loading').textContent).toBe('0'));
        expect(screen.getByTestId('assistant-text').textContent).toBe(`第一段，第二段${'字'.repeat(40)}`);
    });

    it('非活动会话按后台节奏合并，不逐帧提交', async () => {
        const emit = await startStream(false);
        await emit({ type: 'text', content: '后台' });

        // 后台会话首个增量仍会同步上屏（保证切回来不是空白），
        // 后续增量走后台定时器，不做逐帧提交。
        expect(screen.getByTestId('assistant-text').textContent).toBe('后台');
        const rendersBefore = commitCount;
        for (let index = 0; index < 20; index += 1) {
            await emit({ type: 'text', content: '续' });
        }
        expect(commitCount - rendersBefore).toBe(0);
        await waitFor(
            () => expect(screen.getByTestId('assistant-text').textContent).toBe(`后台${'续'.repeat(20)}`),
            { timeout: 1500 },
        );
        expect(commitCount - rendersBefore).toBeLessThanOrEqual(2);
    });
});
