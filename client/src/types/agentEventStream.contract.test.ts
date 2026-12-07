import { describe, expect, it, vi } from 'vitest';
import type {
    AgentEventStreamEntry,
    AgentEventStreamInfo,
    AgentStreamEvent,
} from '@/services/electron-bridge';

const stream: AgentEventStreamInfo = {
    sessionId: 'session-1', streamId: 'stream-1', traceId: 'trace-1',
    active: true, terminal: false, eventCount: 1, firstSeq: 1, latestSeq: 1,
    startedAt: 10, updatedAt: 20,
};
const event: AgentStreamEvent = {
    sessionId: 'session-1', streamId: 'stream-1', seq: 1,
    type: 'text', content: 'hello', timestamp: 20,
};
const persisted: AgentEventStreamEntry = { seq: 1, event };

type ElectronContract = Pick<NonNullable<Window['electronAPI']>, 'listAgentEventStreams' | 'readAgentStreamEvents' | 'onAgentEvent'>;

describe('agent event stream IPC contract', () => {
    it('keeps the fixed list/read/live field names and per-stream sequence', async () => {
        const read = vi.fn<ElectronContract['readAgentStreamEvents']>(async () => ({
            success: true, entries: [persisted], latestSeq: 1, hasMore: false, active: true, terminal: false,
        }));
        const api: ElectronContract = {
            listAgentEventStreams: vi.fn(async () => ({ success: true, streams: [stream] })),
            readAgentStreamEvents: read,
            onAgentEvent: vi.fn(() => () => {}),
        };
        expect((await api.listAgentEventStreams({ sessionId: 'session-1' })).streams?.[0]).toEqual(stream);
        const page = await api.readAgentStreamEvents({ sessionId: 'session-1', streamId: 'stream-1', afterSeq: 0, limit: 500 });
        expect(page.entries?.[0].seq).toBe(1);
        expect(page.entries?.[0].event.seq).toBe(1);
        expect(read).toHaveBeenCalledWith({ sessionId: 'session-1', streamId: 'stream-1', afterSeq: 0, limit: 500 });
    });
});
