import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
const mocks = vi.hoisted(() => ({ putChatMessages: vi.fn(), saveChatUiState: vi.fn() }));
vi.mock('@/services/db', () => ({ putChatMessages: mocks.putChatMessages, saveChatUiState: mocks.saveChatUiState }));
import { ChatPersistence } from '@/services/ChatPersistence';
import { messagePersistSignature, selectMessagesToPersist, type PersistableChatRow } from '@/services/chatHistorySnapshot';
const row = (content: string): PersistableChatRow => ({
    id: 'm', sessionId: 's', workspaceRoot: 'D:/WS', workspaceKey: 'd:/ws', role: 'assistant', content,
    parts: [{ id: 'p0', type: 'text', content: 'early' }, { id: 'p1', type: 'text', content }], timestamp: 1, });
describe('chat persistence revisions and retries', () => {
    beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); mocks.putChatMessages.mockResolvedValue(undefined); });
    afterEach(() => vi.useRealTimers());
    it('detects same-length replacement and early part changes', () => { const original = row('AAAA');
        expect(messagePersistSignature({ ...original, content: 'BBBB' })).not.toBe(messagePersistSignature(original));
        const changed = { ...original, parts: [...original.parts] };
        changed.parts[0] = { ...changed.parts[0], content: 'different' };
        expect(messagePersistSignature(changed)).not.toBe(messagePersistSignature(original));
    });
    it('reuses cached signatures for unchanged immutable history messages', () => { let partsReads = 0;
        const unchanged = row('finished');
        Object.defineProperty(unchanged, 'parts', { enumerable: true,
            get: () => { partsReads += 1; return [{ id: 'p0', type: 'text', content: 'finished' }]; }, });
        const options = {
            sessionId: 's', workspaceRoot: 'D:/WS', workspaceKey: 'd:/ws', signatures: new Map<string, string>(), };
        const first = selectMessagesToPersist([unchanged], options);
        expect(first.rows).toHaveLength(1);
        const readsAfterFirst = partsReads;
        expect(readsAfterFirst).toBeGreaterThan(0);
        options.signatures.set('m', first.rowSignatures.get('m')!);
        const second = selectMessagesToPersist([unchanged], options);
        expect(second.rows).toHaveLength(0);
        expect(partsReads).toBe(readsAfterFirst);
        const replaced = { ...unchanged, content: 'new final', parts: [{ id: 'p0', type: 'text', content: 'new final' }] };
        const third = selectMessagesToPersist([replaced], options);
        expect(third.rowSignatures.get('m')).not.toBe(first.rowSignatures.get('m'));
    });
    it('does not drop a newer final snapshot while an older transaction is still in flight', async () => {
        let releaseFirst!: () => void;
        const firstWrite = new Promise<void>(resolve => { releaseFirst = resolve; });
        mocks.putChatMessages.mockImplementationOnce(() => firstWrite).mockResolvedValue(undefined);
        const persistence = new ChatPersistence('s');
        persistence.scheduleMessage({ ...row('partial'), isFinal: false }, { immediate: true });
        await vi.advanceTimersByTimeAsync(0);
        persistence.scheduleMessage({ ...row('complete'), isFinal: true }, { immediate: true });
        releaseFirst();
        await vi.advanceTimersByTimeAsync(0);
        await persistence.idle();
        expect(mocks.putChatMessages).toHaveBeenCalledTimes(2);
        expect(mocks.putChatMessages.mock.calls[1][0]).toEqual([
            expect.objectContaining({ content: 'complete', isFinal: true }), ]);
        await persistence.dispose();
    });
    it('advances the revision only after successful commit and retries transaction failure', async () => {
        const signatures = new Map<string, string>();
        const first = selectMessagesToPersist([row('AAAA')], { sessionId: 's', workspaceRoot: 'D:/WS', workspaceKey: 'd:/ws', signatures });
        expect(signatures.size).toBe(0);
        mocks.putChatMessages.mockRejectedValueOnce(new Error('transaction failed'));
        const persistence = new ChatPersistence('s');
        const committed = vi.fn();
        persistence.scheduleMessage(first.rows[0], { immediate: true, onCommitted: () => {
                signatures.set('m', first.rowSignatures.get('m')!);
                committed();
            } });
        await vi.advanceTimersByTimeAsync(0);
        expect(committed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(300);
        expect(committed).toHaveBeenCalledOnce();
        expect(signatures.get('m')).toBe(first.rowSignatures.get('m'));
        expect(mocks.putChatMessages).toHaveBeenCalledTimes(2);
        await persistence.dispose();
    });
    it('retries once after the backoff budget is exhausted instead of stranding the snapshot', async () => {
        mocks.putChatMessages.mockRejectedValue(new Error('disk full'));
        const persistence = new ChatPersistence('s');
        persistence.scheduleMessage(row('keep-me'), { immediate: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.putChatMessages).toHaveBeenCalledTimes(1);
        // 每次退避结束后会重新排一个 0ms 定时器，需要额外推进 1ms 才会计入下一次提交。
        await vi.advanceTimersByTimeAsync(250);
        await vi.advanceTimersByTimeAsync(1);
        expect(mocks.putChatMessages).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(500);
        await vi.advanceTimersByTimeAsync(1);
        expect(mocks.putChatMessages).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1000);
        await vi.advanceTimersByTimeAsync(1);
        expect(mocks.putChatMessages).toHaveBeenCalledTimes(4);
        // 预算用尽后安排一次延迟兜底：磁盘短暂不可用恢复后，快照必须自动补写。
        mocks.putChatMessages.mockResolvedValue(undefined);
        await vi.advanceTimersByTimeAsync(5000);
        await vi.advanceTimersByTimeAsync(1);
        expect(mocks.putChatMessages).toHaveBeenCalledTimes(5);
        expect(mocks.putChatMessages.mock.calls[4][0]).toEqual([expect.objectContaining({ content: 'keep-me' })]);
        // 成功之后不再有残留重试。
        await vi.advanceTimersByTimeAsync(20000);
        expect(mocks.putChatMessages).toHaveBeenCalledTimes(5);
        await persistence.dispose();
    });
});
