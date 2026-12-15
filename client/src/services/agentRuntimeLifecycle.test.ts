import { describe, expect, it } from 'vitest';
import { instructHistoryStorageKey, selectMountedRuntimeIds } from '@/services/agentRuntimeLifecycle';
import { normalizeWorkspaceKey } from '@/utils/path';
describe('agent runtime lifecycle', () => { it('normalizes Windows aliases without changing display paths', () => {
        expect(normalizeWorkspaceKey('D:\\MyWork\\Project\\')).toBe('d:/mywork/project');
        expect(normalizeWorkspaceKey('d:/mywork/project')).toBe(normalizeWorkspaceKey('D:\\MyWork\\Project'));
    });
    it('uses collision-free history keys', () => {
        expect(instructHistoryStorageKey('a/b')).not.toBe(instructHistoryStorageKey('a?b'));
    });
    it('demounts idle runtimes but always retains running and active runtimes', () => {
        const visited = Array.from({ length: 100 }, (_, index) => `s${index}`);
        const result = selectMountedRuntimeIds(visited, new Set(['s0']), 's1');
        expect(result.mounted.has('s0')).toBe(true);
        expect(result.mounted.has('s1')).toBe(true);
        expect(result.demount).toContain('s2');
        expect(result.mounted.size).toBe(8);
    });
});
