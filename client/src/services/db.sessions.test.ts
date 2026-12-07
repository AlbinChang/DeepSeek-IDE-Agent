import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
    clearSessionChatHistory,
    db,
    deleteSessionData,
    loadAllSessionChatHistory,
    loadSessionChatHistory,
    loadSessionUiState,
    migrateWorkspaceLegacyData,
    putChatMessages,
    saveChatUiState,
} from '@/services/db';

const message = (id: string, sessionId?: string) => ({
    id, sessionId, workspaceRoot: 'D:/workspace', workspaceKey: 'd:/workspace',
    role: 'user' as const, content: id, parts: [], timestamp: 1,
});

describe('session IndexedDB persistence', () => {
    beforeEach(async () => { await db.delete(); await db.open(); });

    it('migrates legacy workspace messages and UI state to the first session without loss', async () => {
        await putChatMessages([message('legacy-1'), { ...message('legacy-2'), timestamp: 2 }]);
        await saveChatUiState({ workspaceRoot: 'D:/workspace', workspaceKey: 'd:/workspace', todos: [{ id: 'legacy-todo' }], stages: [], input: 'draft', updatedAt: 1 });
        await migrateWorkspaceLegacyData('first', 'D:/workspace');
        expect((await loadSessionChatHistory('first')).map(row => row.id)).toEqual(['legacy-1', 'legacy-2']);
        expect((await loadSessionUiState('first'))?.input).toBe('draft');
        expect((await loadSessionUiState('first'))?.todos[0].id).toBe('legacy-todo');
    });

    it('resumes migration after default-session creation and prior interrupted migration', async () => {
        await putChatMessages([message('legacy-before-restart')]);
        // First boot creates the default session but crashes before migration. Second boot must still claim it.
        const createdDefaultSessionId = 'default-existing';
        expect((await loadSessionChatHistory(createdDefaultSessionId))).toEqual([]);
        await migrateWorkspaceLegacyData(createdDefaultSessionId, 'D:\\WORKSPACE');
        expect((await loadSessionChatHistory(createdDefaultSessionId)).map(row => row.id)).toEqual(['legacy-before-restart']);
    });

    it('pages all 80+ messages for copy and isolates session A from B', async () => {
        await putChatMessages([
            ...Array.from({ length: 125 }, (_, index) => ({ ...message(`a-${index}`, 'a'), timestamp: index })),
            ...Array.from({ length: 90 }, (_, index) => ({ ...message(`b-${index}`, 'b'), timestamp: index })),
        ]);
        const exportedA = await loadAllSessionChatHistory('a', 40);
        expect(exportedA).toHaveLength(125);
        expect(exportedA.every(row => row.sessionId === 'a')).toBe(true);
        expect(exportedA[124].id).toBe('a-124');
        expect(await loadAllSessionChatHistory('b', 40)).toHaveLength(90);
    });

    it('clear and eviction delete only the target session', async () => {
        await putChatMessages([message('a-1', 'a'), message('b-1', 'b')]);
        await clearSessionChatHistory('a');
        expect(await loadSessionChatHistory('a')).toEqual([]);
        expect((await loadSessionChatHistory('b')).map(row => row.id)).toEqual(['b-1']);
        await putChatMessages([message('a-2', 'a')]);
        await deleteSessionData('a');
        expect(await loadSessionChatHistory('a')).toEqual([]);
        expect((await loadSessionChatHistory('b')).map(row => row.id)).toEqual(['b-1']);
    });
});
