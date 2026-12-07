import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ putChatMessages: vi.fn(), saveChatUiState: vi.fn() }));
vi.mock('@/services/db', () => ({ putChatMessages: mocks.putChatMessages, saveChatUiState: mocks.saveChatUiState }));
import { ChatPersistence } from '@/services/ChatPersistence';
import { messagePersistSignature, selectMessagesToPersist, type PersistableChatRow } from '@/services/chatHistorySnapshot';

const row = (content: string): PersistableChatRow => ({
  id: 'm', sessionId: 's', workspaceRoot: 'D:/WS', workspaceKey: 'd:/ws', role: 'assistant', content,
  parts: [{ id: 'p0', type: 'text', content: 'early' }, { id: 'p1', type: 'text', content }], timestamp: 1,
});

describe('chat persistence revisions and retries', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); mocks.putChatMessages.mockResolvedValue(undefined); });
  afterEach(() => vi.useRealTimers());

  it('detects same-length replacement and early part changes', () => {
    const original = row('AAAA');
    expect(messagePersistSignature({ ...original, content: 'BBBB' })).not.toBe(messagePersistSignature(original));
    const changed = { ...original, parts: [...original.parts] };
    changed.parts[0] = { ...changed.parts[0], content: 'different' };
    expect(messagePersistSignature(changed)).not.toBe(messagePersistSignature(original));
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
      expect.objectContaining({ content: 'complete', isFinal: true }),
    ]);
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
      signatures.set('m', first.rowSignatures.get('m')!); committed();
    } });
    await vi.advanceTimersByTimeAsync(0);
    expect(committed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(committed).toHaveBeenCalledOnce();
    expect(signatures.get('m')).toBe(first.rowSignatures.get('m'));
    expect(mocks.putChatMessages).toHaveBeenCalledTimes(2);
    await persistence.dispose();
  });
});
