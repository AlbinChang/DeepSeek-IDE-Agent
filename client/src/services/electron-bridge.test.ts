import { beforeEach, describe, expect, it, vi } from 'vitest';
function deferred<T>() { let resolve!: (value: T) => void;
    let reject!: (reason?: any) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
describe('electronBridge agent stream isolation', () => { beforeEach(() => { vi.resetModules();
        vi.restoreAllMocks();
        delete (window as any).electronAPI;
    });
    it('buffers first events until start resolves, forwards attempt_reset, and filters other streams', async () => {
        let listener: (event: any) => void = () => { };
        const start = deferred<string>();
        const cancelAgentChat = vi.fn();
        const cleanup = vi.fn();
        (window as any).electronAPI = { startAgentChat: vi.fn(() => start.promise), cancelAgentChat,
            onAgentEvent: vi.fn((callback: (event: any) => void) => { listener = callback;
                return cleanup;
            }), };
        const { electronBridge } = await import('@/services/electron-bridge');
        const events: any[] = [];
        const pending = electronBridge.startAgentChat({ userId: 'u', sessionId: 'session-a', userInstruct: 'go', traceId: 'trace' }, (event) => events.push(event));
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'other', type: 'text', content: 'other', timestamp: 1 });
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'current', type: 'reasoning', content: 'bad', turn: 1, timestamp: 2 });
        start.resolve('current');
        await Promise.resolve();
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'other', type: 'text', content: 'still other', timestamp: 3 });
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'current', type: 'attempt_reset', turn: 1, timestamp: 4 });
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'current', type: 'text', content: 'clean', turn: 2, timestamp: 5 });
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'current', type: 'done', timestamp: 6 });
        await pending;
        expect(events.map((event) => [event.type, event.content, event.turn])).toEqual([['reasoning', 'bad', 1],
            ['attempt_reset', undefined, 1], ['text', 'clean', 2], ['done', undefined, undefined],]);
        expect(events.map((event) => event.streamId)).toEqual(['current', 'current', 'current', 'current']);
        expect(cleanup).toHaveBeenCalledTimes(1);
    });
    it('can adopt an init event before start resolves without losing it', async () => {
        let listener: (event: any) => void = () => { };
        const start = deferred<string>();
        (window as any).electronAPI = { startAgentChat: vi.fn(() => start.promise),
            onAgentEvent: vi.fn((callback: (event: any) => void) => { listener = callback;
                return () => { };
            }), };
        const { electronBridge } = await import('@/services/electron-bridge');
        const events: any[] = [];
        const pending = electronBridge.startAgentChat({ userId: 'u', sessionId: 'session-a', userInstruct: 'go', traceId: 'trace' }, (event) => events.push(event));
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'early', type: 'init', timestamp: 1 });
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'other', type: 'text', content: 'drop', timestamp: 2 });
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'early', type: 'done', timestamp: 3 });
        start.resolve('early');
        await pending;
        expect(events.map((event) => event.type)).toEqual(['init', 'done']);
    });
    it('cancels again when abort wins the race with startAgentChat resolve', async () => {
        const start = deferred<string>();
        const cancelAgentChat = vi.fn();
        (window as any).electronAPI = { startAgentChat: vi.fn(() => start.promise), cancelAgentChat,
            onAgentEvent: vi.fn(() => () => { }), };
        const { electronBridge } = await import('@/services/electron-bridge');
        const controller = new AbortController();
        const pending = electronBridge.startAgentChat({ userId: 'u', sessionId: 'session-a', userInstruct: 'go', traceId: 'trace' }, vi.fn(), controller.signal);
        controller.abort();
        await pending;
        start.resolve('late-stream');
        await vi.waitFor(() => expect(cancelAgentChat).toHaveBeenCalledWith('late-stream'));
    });
    it('cancels only the current stream and removes listeners', async () => {
        let listener: (event: any) => void = () => { };
        const start = deferred<string>();
        const cancelAgentChat = vi.fn();
        const cleanup = vi.fn();
        (window as any).electronAPI = { startAgentChat: vi.fn(() => start.promise), cancelAgentChat,
            onAgentEvent: vi.fn((callback: (event: any) => void) => { listener = callback;
                return cleanup;
            }), };
        const { electronBridge } = await import('@/services/electron-bridge');
        const controller = new AbortController();
        const pending = electronBridge.startAgentChat({ userId: 'u', sessionId: 'session-a', userInstruct: 'go', traceId: 'trace' }, vi.fn(), controller.signal);
        start.resolve('mine');
        await Promise.resolve();
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'mine', type: 'init', timestamp: 1 });
        controller.abort();
        await pending;
        expect(cancelAgentChat).toHaveBeenCalledWith('mine');
        expect(cleanup).toHaveBeenCalledTimes(1);
    });
    it('keeps listening after error so the terminal done event is forwarded', async () => {
        let listener: (event: any) => void = () => { };
        const start = deferred<string>();
        const cleanup = vi.fn();
        (window as any).electronAPI = { startAgentChat: vi.fn(() => start.promise),
            onAgentEvent: vi.fn((callback: (event: any) => void) => { listener = callback;
                return cleanup;
            }), };
        const { electronBridge } = await import('@/services/electron-bridge');
        const events: any[] = [];
        const pending = electronBridge.startAgentChat({ userId: 'u', sessionId: 'session-a', userInstruct: 'go', traceId: 'trace' }, (event) => events.push(event));
        start.resolve('stream-a');
        await Promise.resolve();
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'stream-a', type: 'init', timestamp: 1 });
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'stream-a', type: 'error', content: '429 rate limited', timestamp: 2 });
        expect(cleanup).toHaveBeenCalledTimes(0);
        listener({ sessionId: 'session-a', traceId: 'trace', streamId: 'stream-a', type: 'done', timestamp: 3 });
        await pending;
        expect(events.map((event) => event.type)).toEqual(['init', 'error', 'done']);
        expect(cleanup).toHaveBeenCalledTimes(1);
    });
});
