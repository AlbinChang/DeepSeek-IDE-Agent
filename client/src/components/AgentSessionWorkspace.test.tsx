import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSessionInfo } from '@/services/electron-bridge';

const state = vi.hoisted(() => ({
    sessions: [] as AgentSessionInfo[], listeners: new Set<(event: any) => void>(), starts: [] as any[], blockStarts: false, workspaceRoot: 'D:/workspace',
    streams: [] as any[], events: {} as Record<string, any[]>, beforeRead: undefined as undefined | ((streamId: string) => Promise<void>),
    controllers: {} as Record<string, any>,
}));

vi.mock('@/providers/AgentContext', () => ({
    useAgentContext: () => ({
        workspaceRoot: state.workspaceRoot, locale: 'zh-CN', provider: 'test', model: 'model',
        settings: { providers: [{ id: 'test', name: 'Test', modelId: 'model', apiKey: 'key', baseURL: 'http://test' }] },
    }),
    useProblemContext: () => ({ addProblems: vi.fn() }),
}));
vi.mock('@/components/AgentChat', () => ({
    AgentChat: ({ sessionId, controller }: any) => {
        state.controllers[sessionId] = controller;
        return (
            <div data-testid="chat-view" data-session={sessionId}>
                <div data-testid="running">{String(controller.isLoading)}</div>
                <textarea data-testid="draft" value={controller.input} onChange={event => controller.setInput(event.target.value)} />
                <button onClick={() => controller.append({ id: `user-${sessionId}-${Math.random()}`, role: 'user', content: controller.input || `hello-${sessionId}` })}>send</button>
                <button onClick={() => controller.clearHistory()}>clear</button>
                <button onClick={() => controller.stop()}>stop</button>
                <button onClick={() => controller.clearQueuedInstructions()}>clear-queue</button>
                <div data-testid="queued">{controller.queuedInstructions.map((instruction: any) => instruction.content).join('|')}</div>
                <div data-testid="queued-ids">{controller.queuedInstructions.map((instruction: any) => instruction.id).join('|')}</div>
                <div data-testid="queue-notice">{controller.queueNotice || ''}</div>
                <div data-testid="messages">{controller.messages.map((message: any) => message.content).join('|')}</div>
                <div data-testid="todos">{controller.todos.map((todo: any) => todo.title).join('|')}</div>
            </div>
        );
    },
}));

import { AgentSessionWorkspace } from '@/components/AgentSessionWorkspace';
import { activeSessionStorageKey, selectSessionsToEvict } from '@/services/AgentSessionManager';
import { USER_ID } from '@/config';
import { clearAgentActivityRegistry, getRunningAgentTasks } from '@/services/agentActivityRegistry';
import { db, loadSessionChatHistory, putChatMessages } from '@/services/db';
import {
    resetSessionPreferencesMemory,
    sessionPreferencesStorageKey,
    updateSessionPreferences,
} from '@/services/sessionPreferences';

const makeSession = (sessionId: string, createdAt: number): AgentSessionInfo => ({
    sessionId, userId: USER_ID, workspaceRoot: 'D:/workspace', title: sessionId, createdAt, updatedAt: createdAt,
});

function installApi() {
    (window as any).electronAPI = {
        listAgentSessions: vi.fn(async () => ({ success: true, sessions: state.sessions })),
        createAgentSession: vi.fn(async ({ sessionId, title, root }: any) => {
            const session = { ...makeSession(sessionId, state.sessions.length + 1), workspaceRoot: root };
            session.title = title;
            const evicted = selectSessionsToEvict([...state.sessions, session], USER_ID);
            const evictedIds = new Set(evicted.map(item => item.sessionId));
            state.sessions = [...state.sessions, session].filter(item => !evictedIds.has(item.sessionId));
            return { success: true, session, evicted };
        }),
        deleteAgentSession: vi.fn(async () => ({ success: true })),
        updateAgentSession: vi.fn(async () => ({ success: true })),
        startAgentChat: vi.fn(async (params: any) => { state.starts.push(params); if (state.blockStarts) await new Promise(() => {}); return `stream-${params.traceId}`; }),
        cancelAgentChat: vi.fn(),
        onAgentEvent: vi.fn((callback: (event: any) => void) => { state.listeners.add(callback); return () => { state.listeners.delete(callback); }; }),
        listAgentEventStreams: vi.fn(async () => ({ success: true, streams: state.streams })),
        readAgentStreamEvents: vi.fn(async ({ streamId, afterSeq = 0, limit = 500 }: any) => {
            await state.beforeRead?.(streamId);
            const all = state.events[streamId] || [];
            const entries = all.filter(entry => entry.seq > afterSeq).slice(0, limit);
            return { success: true, entries, latestSeq: all.at(-1)?.seq || 0, hasMore: afterSeq + entries.length < all.length,
                active: state.streams.find(stream => stream.streamId === streamId)?.active,
                terminal: state.streams.find(stream => stream.streamId === streamId)?.terminal };
        }),
        clearSession: vi.fn(async () => ({ success: true })),
    };
}

const emit = (sessionId: string, event: any, startIndex = 0) => {
    const start = state.starts.filter(item => item.sessionId === sessionId)[startIndex];
    for (const listener of state.listeners) listener({ sessionId, streamId: `stream-${start.traceId}`, traceId: start.traceId, timestamp: Date.now(), ...event });
};

const streamInfo = (overrides: any = {}) => ({
    sessionId: 'a', streamId: 'replay-stream', traceId: 'trace-a', active: true, terminal: false,
    eventCount: 2, firstSeq: 1, latestSeq: 2, ...overrides,
});
const entry = (seq: number, event: any) => ({ seq, event: { sessionId: 'a', streamId: 'replay-stream', traceId: 'trace-a', timestamp: seq, seq, ...event } });
const seedPartial = async () => {
    localStorage.setItem(activeSessionStorageKey(USER_ID, 'd:/workspace'), 'a');
    return putChatMessages([
        { id: 'user-a', sessionId: 'a', workspaceRoot: 'D:/workspace', role: 'user', content: 'question', parts: [], timestamp: 1, traceId: 'trace-a', isFinal: true },
        { id: 'partial-a', sessionId: 'a', workspaceRoot: 'D:/workspace', role: 'assistant', content: 'stale-partial', parts: [{ type: 'text', content: 'stale-partial' }], timestamp: 2, traceId: 'trace-a', isFinal: false },
    ]);
};

describe('AgentSessionWorkspace', () => {
    beforeEach(async () => {
        await db.delete();
        await db.open();
        state.starts = [];
        state.blockStarts = false;
        state.workspaceRoot = 'D:/workspace';
        state.listeners.clear();
        state.streams = [];
        state.events = {};
        state.beforeRead = undefined;
        state.sessions = [makeSession('a', 1), makeSession('b', 2)];
        state.controllers = {};
        localStorage.clear();
        resetSessionPreferencesMemory();
        installApi();
    });
    afterEach(() => { cleanup(); clearAgentActivityRegistry(); });

    it('isolates events, history, TODO, draft and clear; switching never stops background runtime', async () => {
        render(<AgentSessionWorkspace />);
        const select = await screen.findByTestId('session-select');
        await waitFor(() => expect(select).toHaveValue('b'));
        fireEvent.change(screen.getByTestId('draft'), { target: { value: 'draft-b' } });
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(1));
        act(() => emit('b', { type: 'annotation', method: 'todo/update', params: { todos: [{ id: 'b1', title: 'todo-b', status: 'pending' }] } }));
        act(() => emit('b', { type: 'text', content: 'answer-b' }));
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('answer-b'));
        expect(screen.getByTestId('todos')).toHaveTextContent('todo-b');
        fireEvent.change(screen.getByTestId('draft'), { target: { value: 'draft-b' } });
        fireEvent.change(select, { target: { value: 'a' } });
        await waitFor(() => expect(select).toHaveValue('a'));
        expect(screen.getByTestId('messages')).toBeEmptyDOMElement();
        expect(screen.getByTestId('todos')).toBeEmptyDOMElement();
        expect(screen.getByTestId('draft')).toHaveValue('');
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(2));
        act(() => emit('a', { type: 'annotation', method: 'todo/update', params: { todos: [{ id: 'a1', title: 'todo-a', status: 'pending' }] } }));
        act(() => emit('a', { type: 'text', content: 'answer-a' }));
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('answer-a'));
        expect(screen.getByTestId('todos')).toHaveTextContent('todo-a');
        expect(screen.queryByText('todo-b')).not.toBeInTheDocument();

        const runtimeB = screen.getByTestId('session-runtime-b');
        expect(runtimeB).toHaveAttribute('data-active', 'false');
        act(() => emit('b', { type: 'text', content: '-background' }));
        act(() => emit('a', { type: 'done' }));
        fireEvent.change(select, { target: { value: 'b' } });
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('answer-b-background'));
        expect(screen.getByTestId('draft')).toHaveValue('draft-b');
        expect(screen.getByTestId('todos')).toHaveTextContent('todo-b');
        fireEvent.click(screen.getByText('clear'));
        await waitFor(() => expect(screen.getByTestId('messages')).toBeEmptyDOMElement());
        fireEvent.change(select, { target: { value: 'a' } });
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('answer-a'));
        expect((await loadSessionChatHistory('a')).some(row => row.content.includes('answer-a'))).toBe(true);
        expect(await loadSessionChatHistory('b')).toEqual([]);
    });

    it('evicts the oldest of 101 sessions, disposes its runtime and does not resurrect snapshots', async () => {
        state.sessions = Array.from({ length: 100 }, (_, index) => makeSession(`s${index}`, index + 1));
        updateSessionPreferences('s0', { visionEnabled: true, reasoningEffort: 'max', provider: 'test', model: 'model' });
        localStorage.setItem(activeSessionStorageKey(USER_ID, 'd:/workspace'), 's0');
        render(<AgentSessionWorkspace />);
        const select = await screen.findByTestId('session-select');
        await waitFor(() => expect(select).toHaveValue('s0'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(1));
        act(() => emit('s0', { type: 'text', content: 'stale-old-snapshot' }));
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('stale-old-snapshot'));
        fireEvent.click(screen.getByTestId('new-session-button'));
        await waitFor(() => expect(select.querySelector('option[value="s0"]')).toBeNull());
        expect(screen.getAllByTestId('session-option')).toHaveLength(100);
        await waitFor(async () => expect(await loadSessionChatHistory('s0')).toEqual([]));
        act(() => emit('s0', { type: 'done' }));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(await loadSessionChatHistory('s0')).toEqual([]);
        expect(localStorage.getItem(sessionPreferencesStorageKey('s0'))).toBeNull();
    });

    it('publishes real running state to the workspace switch guard until the stream finishes', async () => {
        render(<AgentSessionWorkspace />);
        const select = await screen.findByTestId('session-select');
        await waitFor(() => expect(select).toHaveValue('b'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(1));

        expect(getRunningAgentTasks('d:/workspace/')).toEqual([{ sessionId: 'b', title: 'b' }]);
        expect(getRunningAgentTasks('D:/other')).toEqual([]);
        act(() => emit('b', { type: 'done' }));
        await waitFor(() => expect(getRunningAgentTasks('D:/workspace')).toEqual([]));
    });

    it('allows send immediately after stop without old finally clearing the new attempt', async () => {
        state.blockStarts = true;
        render(<AgentSessionWorkspace />);
        const select = await screen.findByTestId('session-select');
        await waitFor(() => expect(select).toHaveValue('b'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(1));
        fireEvent.click(screen.getByText('stop'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(2));
        expect(screen.getByTestId('running')).toHaveTextContent('true');
    });

    it('rejects sends while clear is waiting for the old attempt and backend', async () => {
        state.blockStarts = true;
        render(<AgentSessionWorkspace />);
        const select = await screen.findByTestId('session-select');
        await waitFor(() => expect(select).toHaveValue('b'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(1));
        fireEvent.click(screen.getByText('clear'));
        fireEvent.click(screen.getByText('send'));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(state.starts).toHaveLength(1);
    });

    it('retains the session list and reports remote eviction failure', async () => {
        state.sessions = Array.from({ length: 100 }, (_, index) => makeSession(`s${index}`, index + 1));
        (window as any).electronAPI.createAgentSession.mockImplementation(async ({ sessionId, title }: any) => ({
            success: true, session: { ...makeSession(sessionId, 101), title }, evicted: [],
        }));
        (window as any).electronAPI.deleteAgentSession.mockResolvedValue({ success: false, error: 'remote unavailable' });
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getAllByTestId('session-option')).toHaveLength(100));
        fireEvent.click(screen.getByTestId('new-session-button'));
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('远端淘汰失败'));
        expect(screen.getByTestId('session-select').querySelector('option[value="s0"]')).not.toBeNull();
    });

    it('drops a stale workspace create completion after switching workspace epoch', async () => {
        state.sessions = [];
        let finishCreate!: (value: any) => void;
        const createResult = new Promise<any>(resolve => { finishCreate = resolve; });
        (window as any).electronAPI.createAgentSession.mockImplementation(async ({ root }: any) => {
            if (root === 'D:/workspace') return createResult;
            return { success: true, session: { ...makeSession('other', 1), workspaceRoot: root } };
        });
        (window as any).electronAPI.listAgentSessions.mockImplementation(async () => ({
            success: true,
            sessions: state.workspaceRoot === 'D:/workspace' ? [] : [{ ...makeSession('other', 1), workspaceRoot: 'D:/other' }],
        }));
        const view = render(<AgentSessionWorkspace />);
        await waitFor(() => expect((window as any).electronAPI.createAgentSession).toHaveBeenCalled());
        state.workspaceRoot = 'D:/other';
        view.rerender(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('other'));
        finishCreate({ success: true, session: makeSession('stale-a', 2) });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(screen.getByTestId('session-select')).toHaveValue('other');
        expect(screen.getByTestId('session-select').querySelector('option[value="stale-a"]')).toBeNull();
    });

    it('keeps a running workspace A runtime consuming events across A-B-A without cancelling its worker', async () => {
        state.sessions = [
            { ...makeSession('a', 1), workspaceRoot: 'D:/workspace' },
            { ...makeSession('other', 2), workspaceRoot: 'D:/other' },
        ];
        const view = render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('a'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(1));
        act(() => emit('a', { type: 'text', content: 'before' }));
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('before'));
        const listenerCount = state.listeners.size;

        state.workspaceRoot = 'D:/other';
        view.rerender(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('other'));
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(screen.queryByText('其他工作区的后台任务仍在运行')).not.toBeInTheDocument();
        expect(screen.getByTestId('session-runtime-a')).toHaveAttribute('data-active', 'false');
        expect(state.listeners.size).toBe(listenerCount);
        act(() => emit('a', { type: 'text', content: '-background' }));
        act(() => emit('a', { type: 'annotation', method: 'todo/update', params: { todos: [{ id: 'a1', title: 'continued', status: 'pending' }] } }));

        state.workspaceRoot = 'D:/workspace';
        view.rerender(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('a'));
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('before-background'));
        expect(screen.getByTestId('todos')).toHaveTextContent('continued');
        expect((window as any).electronAPI.cancelAgentChat).not.toHaveBeenCalled();
        expect(state.starts).toHaveLength(1);
        expect(state.starts[0].root).toBe('D:/workspace');
    });

    it('reattaches an active stream with persisted pages and live buffer, with no gaps or duplicated text', async () => {
        await seedPartial();
        state.streams = [streamInfo()];
        state.events['replay-stream'] = [entry(1, { type: 'text', content: 'one' }), entry(2, { type: 'annotation', method: 'todo/update', params: { todos: [{ id: 't1', title: 'replayed', status: 'pending' }] } })];
        let releaseRead!: () => void;
        let subscribed!: () => void;
        const subscribedBarrier = new Promise<void>(resolve => { subscribed = resolve; });
        state.beforeRead = async () => { subscribed(); await new Promise<void>(resolve => { releaseRead = resolve; }); };
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('a'));
        await subscribedBarrier;
        for (const listener of state.listeners) listener({ ...entry(3, { type: 'text', content: '-three' }).event });
        releaseRead();
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('one-three'));
        expect(screen.getByTestId('messages')).toHaveTextContent('question');
        expect(screen.getByTestId('messages')).not.toHaveTextContent('stale-partial');
        expect(screen.getByTestId('todos')).toHaveTextContent('replayed');
        expect((window as any).electronAPI.readAgentStreamEvents).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'a', streamId: 'replay-stream', afterSeq: 0 }));
        expect(state.starts).toHaveLength(0);
        act(() => {
            for (const listener of state.listeners) listener({ ...entry(3, { type: 'text', content: '-duplicate' }).event });
            for (const listener of state.listeners) listener({ ...entry(4, { type: 'text', content: '-four' }).event });
            for (const listener of state.listeners) listener({ ...entry(5, { type: 'done' }).event });
        });
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('one-three-four'));
        expect(screen.getByTestId('messages')).not.toHaveTextContent('duplicate');
    });

    it('stops persisted replay at the listed snapshot instead of chasing an active writer', async () => {
        await seedPartial();
        state.streams = [streamInfo({ eventCount: 2, latestSeq: 2 })];
        state.events['replay-stream'] = [
            entry(1, { type: 'text', content: 'snapshot-one' }),
            entry(2, { type: 'text', content: '-two' }),
        ];
        (window as any).electronAPI.readAgentStreamEvents.mockImplementation(async ({ afterSeq = 0, limit = 500 }: any) => {
            const entries = state.events['replay-stream'].filter(item => item.seq > afterSeq).slice(0, limit);
            return {
                success: true, entries, latestSeq: 2,
                // An active writer can keep hasMore true forever. The initial latestSeq is the replay boundary.
                hasMore: true, active: true, terminal: false,
            };
        });
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('snapshot-one-two'));
        expect((window as any).electronAPI.readAgentStreamEvents).toHaveBeenCalledTimes(1);
        act(() => {
            for (const listener of state.listeners) listener({ ...entry(3, { type: 'text', content: '-live' }).event });
            for (const listener of state.listeners) listener({ ...entry(4, { type: 'done' }).event });
        });
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('snapshot-one-two-live'));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        expect((window as any).electronAPI.readAgentStreamEvents).toHaveBeenCalledTimes(1);
    });

    it('sends on the correct session after an idle runtime was demounted by the LRU', async () => {
        state.sessions = Array.from({ length: 20 }, (_, index) => makeSession(`s${index}`, index + 1));
        render(<AgentSessionWorkspace />);
        const select = await screen.findByTestId('session-select');
        await waitFor(() => expect(select).toHaveValue('s19'));

        for (let index = 19; index >= 0; index -= 1) {
            fireEvent.change(select, { target: { value: `s${index}` } });
            await waitFor(() => expect(select).toHaveValue(`s${index}`));
            fireEvent.click(screen.getByText('send'));
            await waitFor(() => expect(state.starts).toHaveLength(20 - index));
            act(() => emit(`s${index}`, { type: 'text', content: `answer-s${index}` }));
            act(() => emit(`s${index}`, { type: 'done' }));
            await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        }
        await waitFor(() => expect(screen.queryByTestId('session-runtime-s19')).toBeNull());

        fireEvent.change(select, { target: { value: 's19' } });
        await waitFor(() => expect(screen.getByTestId('session-runtime-s19')).toHaveAttribute('data-active', 'true'));
        // Match the real post-recycle path: send immediately, before IndexedDB restoration settles.
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(21));
        expect(state.starts[20]).toMatchObject({ sessionId: 's19', userInstruct: 'hello-s19' });
        expect(screen.getByTestId('session-runtime-s19')).toHaveAttribute('data-active', 'true');
    });

    it('replays a done event that arrived while the renderer was reloading', async () => {
        await seedPartial();
        state.streams = [streamInfo({ active: false, terminal: true })];
        state.events['replay-stream'] = [entry(1, { type: 'text', content: 'complete' }), entry(2, { type: 'done' })];
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('question'));
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('complete'));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        expect(screen.getByTestId('messages')).not.toHaveTextContent('stale-partial');
        await waitFor(async () => expect((await loadSessionChatHistory('a')).some(row => row.content === 'complete' && row.isFinal)).toBe(true));
        expect(state.starts).toHaveLength(0);
    });
    it('starts a queued instruction only after the active reattach reaches its terminal event', async () => {
        await seedPartial();
        state.streams = [streamInfo({ eventCount: 1, latestSeq: 1 })];
        state.events['replay-stream'] = [entry(1, { type: 'text', content: 'continued' })];
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('continued'));
        fireEvent.click(screen.getByText('send'));
        expect(state.starts).toHaveLength(0);
        expect(screen.getByTestId('queued')).toHaveTextContent('hello-a');
        act(() => {
            for (const listener of state.listeners) listener({ ...entry(2, { type: 'done' }).event });
        });
        await waitFor(() => expect(state.starts).toHaveLength(1));
        expect(state.starts[0]).toMatchObject({ sessionId: 'a', userInstruct: 'hello-a' });
        expect(screen.getByTestId('queued')).toBeEmptyDOMElement();
    });

    it('stop releases an active reattach subscription without cancelling the backend worker', async () => {
        await seedPartial();
        state.streams = [streamInfo({ eventCount: 1, latestSeq: 1 })];
        state.events['replay-stream'] = [entry(1, { type: 'text', content: 'continued' })];
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('continued'));
        fireEvent.click(screen.getByText('stop'));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        expect((window as any).electronAPI.cancelAgentChat).not.toHaveBeenCalled();
        expect(state.listeners.size).toBe(0);
        fireEvent.click(screen.getByText('clear'));
        await waitFor(() => expect(screen.getByTestId('messages')).toBeEmptyDOMElement());
    });

    it('dispose aborts reattach without starting model work or replaying late pages', async () => {
        await seedPartial();
        state.streams = [streamInfo()];
        state.events['replay-stream'] = [entry(1, { type: 'text', content: 'late' })];
        let releaseRead!: () => void;
        let subscribed!: () => void;
        const subscribedBarrier = new Promise<void>(resolve => { subscribed = resolve; });
        state.beforeRead = async () => { subscribed(); await new Promise<void>(resolve => { releaseRead = resolve; }); };
        const view = render(<AgentSessionWorkspace />);
        await subscribedBarrier;
        view.unmount();
        releaseRead();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(screen.queryByText('late')).toBeNull();
        expect(state.listeners.size).toBe(0);
        expect(state.starts).toHaveLength(0);
    });

    it('queues three instructions FIFO with one active listener and drains them in order', async () => {
        render(<AgentSessionWorkspace />);
        const select = await screen.findByTestId('session-select');
        await waitFor(() => expect(select).toHaveValue('b'));
        for (const content of ['first', 'second', 'third']) {
            fireEvent.change(screen.getByTestId('draft'), { target: { value: content } });
            fireEvent.click(screen.getByText('send'));
            if (content === 'first') await waitFor(() => expect(state.starts).toHaveLength(1));
        }
        expect(state.starts).toHaveLength(1);
        expect(screen.getByTestId('queued')).toHaveTextContent('second|third');
        expect(screen.getByTestId('running')).toHaveTextContent('true');
        expect(state.listeners.size).toBe(1);

        act(() => emit('b', { type: 'done' }, 0));
        await waitFor(() => expect(state.starts).toHaveLength(2));
        expect(screen.getByTestId('queued')).toHaveTextContent('third');
        expect(state.listeners.size).toBe(1);
        act(() => emit('b', { type: 'done' }, 1));
        await waitFor(() => expect(state.starts).toHaveLength(3));
        expect(screen.getByTestId('queued')).toBeEmptyDOMElement();
        act(() => emit('b', { type: 'done' }, 2));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        expect(state.starts.map(start => start.userInstruct)).toEqual(['first', 'second', 'third']);
        expect(state.listeners.size).toBe(0);
    });

    it('continues after a stream error and after stopping the current instruction', async () => {
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('b'));
        for (const content of ['first', 'second', 'third']) {
            fireEvent.change(screen.getByTestId('draft'), { target: { value: content } });
            fireEvent.click(screen.getByText('send'));
        }
        await waitFor(() => expect(state.starts).toHaveLength(1));
        act(() => emit('b', { type: 'error', content: 'first failed' }, 0));
        await waitFor(() => expect(state.starts).toHaveLength(2));
        expect(screen.getByTestId('queued')).toHaveTextContent('third');
        fireEvent.click(screen.getByText('stop'));
        await waitFor(() => expect(state.starts).toHaveLength(3));
        expect(state.starts.map(start => start.userInstruct)).toEqual(['first', 'second', 'third']);
        act(() => emit('b', { type: 'done' }, 2));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
    });

    it('keeps a queued session running in the background while another session runs independently', async () => {
        render(<AgentSessionWorkspace />);
        const select = await screen.findByTestId('session-select');
        await waitFor(() => expect(select).toHaveValue('b'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(1));
        fireEvent.change(screen.getByTestId('draft'), { target: { value: 'b-next' } });
        fireEvent.click(screen.getByText('send'));
        expect(screen.getByTestId('queued')).toHaveTextContent('b-next');

        fireEvent.change(select, { target: { value: 'a' } });
        await waitFor(() => expect(select).toHaveValue('a'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(2));
        act(() => emit('b', { type: 'done' }, 0));
        await waitFor(() => expect(state.starts).toHaveLength(3));
        expect(state.starts[2]).toMatchObject({ sessionId: 'b', userInstruct: 'b-next' });
        expect(screen.getByTestId('running')).toHaveTextContent('true');
        act(() => emit('a', { type: 'done' }, 0));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        expect(state.starts).toHaveLength(3);
    });

    it('bounds pending work at twenty and can clear only instructions that have not started', async () => {
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('b'));
        fireEvent.click(screen.getByText('send'));
        await waitFor(() => expect(state.starts).toHaveLength(1));
        for (let index = 0; index < 20; index += 1) {
            fireEvent.change(screen.getByTestId('draft'), { target: { value: `queued-${index}` } });
            fireEvent.click(screen.getByText('send'));
        }
        expect(screen.getByTestId('queued').textContent?.split('|')).toHaveLength(20);
        fireEvent.change(screen.getByTestId('draft'), { target: { value: 'overflow-draft' } });
        fireEvent.click(screen.getByText('send'));
        expect(state.starts).toHaveLength(1);
        expect(screen.getByTestId('draft')).toHaveValue('overflow-draft');
        expect(screen.getByTestId('queue-notice')).toHaveTextContent('最多排队 20 条');
        fireEvent.click(screen.getByText('clear-queue'));
        expect(screen.getByTestId('queued')).toBeEmptyDOMElement();
        act(() => emit('b', { type: 'done' }, 0));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        expect(state.starts).toHaveLength(1);
    });

    it('edits and deletes by stable id without changing the remaining execution order', async () => {
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('b'));
        for (const content of ['first', 'second', 'third', 'fourth']) {
            fireEvent.change(screen.getByTestId('draft'), { target: { value: content } });
            fireEvent.click(screen.getByText('send'));
        }
        await waitFor(() => expect(state.starts).toHaveLength(1));
        const ids = state.controllers.b.queuedInstructions.map((item: any) => item.id);
        let updated = false;
        let removed = false;
        act(() => {
            updated = state.controllers.b.updateQueuedInstruction(ids[0], 'second-edited');
            removed = state.controllers.b.removeQueuedInstruction(ids[1]);
        });
        expect(updated).toBe(true);
        expect(removed).toBe(true);
        expect(screen.getByTestId('queued')).toHaveTextContent('second-edited|fourth');
        expect(screen.getByTestId('queued-ids').textContent?.split('|')).toEqual([ids[0], ids[2]]);
        const select = screen.getByTestId('session-select');
        fireEvent.change(select, { target: { value: 'a' } });
        await waitFor(() => expect(select).toHaveValue('a'));
        expect(screen.getByTestId('queued')).toBeEmptyDOMElement();
        fireEvent.change(select, { target: { value: 'b' } });
        await waitFor(() => expect(select).toHaveValue('b'));
        expect(screen.getByTestId('queued')).toHaveTextContent('second-edited|fourth');

        for (const index of [0, 1]) {
            act(() => emit('b', { type: 'done' }, index));
            await waitFor(() => expect(state.starts).toHaveLength(index + 2));
        }
        act(() => emit('b', { type: 'done' }, 2));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        expect(state.starts.map(start => start.userInstruct)).toEqual(['first', 'second-edited', 'fourth']);
    });

    it('does not start the wrong head when the scheduled item is deleted during stop', async () => {
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('b'));
        for (const content of ['first', 'second', 'third']) {
            fireEvent.change(screen.getByTestId('draft'), { target: { value: content } });
            fireEvent.click(screen.getByText('send'));
        }
        await waitFor(() => expect(state.starts).toHaveLength(1));
        const scheduledId = state.controllers.b.queuedInstructions[0].id;
        await act(async () => {
            const stopping = state.controllers.b.stop();
            expect(state.controllers.b.removeQueuedInstruction(scheduledId)).toBe(true);
            await stopping;
        });
        await waitFor(() => expect(state.starts).toHaveLength(2));
        expect(state.starts.map(start => start.userInstruct)).toEqual(['first', 'third']);
        act(() => emit('b', { type: 'done' }, 1));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
    });

    it('rejects late edits and deletes after an instruction has started without replaying it', async () => {
        render(<AgentSessionWorkspace />);
        await waitFor(() => expect(screen.getByTestId('session-select')).toHaveValue('b'));
        for (const content of ['first', 'second']) {
            fireEvent.change(screen.getByTestId('draft'), { target: { value: content } });
            fireEvent.click(screen.getByText('send'));
        }
        await waitFor(() => expect(state.starts).toHaveLength(1));
        const startedId = state.controllers.b.queuedInstructions[0].id;
        act(() => emit('b', { type: 'done' }, 0));
        await waitFor(() => expect(state.starts).toHaveLength(2));
        let updated = true;
        let removed = true;
        act(() => {
            updated = state.controllers.b.updateQueuedInstruction(startedId, 'must-not-run');
            removed = state.controllers.b.removeQueuedInstruction(startedId);
        });
        expect(updated).toBe(false);
        expect(removed).toBe(false);
        expect(screen.getByTestId('queue-notice')).toHaveTextContent('已开始执行或已被移除');
        expect(state.starts.map(start => start.userInstruct)).toEqual(['first', 'second']);
        act(() => emit('b', { type: 'done' }, 1));
        await waitFor(() => expect(screen.getByTestId('running')).toHaveTextContent('false'));
        expect(state.starts).toHaveLength(2);
    });

    it('clear aborts an in-flight reattach and waits for its generation before deleting history', async () => {
        await seedPartial();
        state.streams = [streamInfo()];
        state.events['replay-stream'] = [entry(1, { type: 'text', content: 'never-visible' })];
        let releaseRead!: () => void;
        let subscribed!: () => void;
        const subscribedBarrier = new Promise<void>(resolve => { subscribed = resolve; });
        state.beforeRead = async () => { subscribed(); await new Promise<void>(resolve => { releaseRead = resolve; }); };
        render(<AgentSessionWorkspace />);
        await subscribedBarrier;
        fireEvent.click(screen.getByText('clear'));
        releaseRead();
        await waitFor(() => expect(screen.getByTestId('messages')).toBeEmptyDOMElement());
        expect((window as any).electronAPI.clearSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'a', workspaceRoot: 'D:/workspace' }));
        expect(state.starts).toHaveLength(0);
    });
});
