import { describe, expect, it } from 'vitest';
import {
    indexGitChangesByPath,
    porcelainStatusTokens,
    reducePorcelainStatus,
} from '@/services/GitStatusMetadata.js';

const CODES = ['M ', ' M', 'MM', '??', 'UU'] as const;

function* generateChunks(total: number, chunkSize: number, onEntry?: () => void): Generator<string> {
    for (let base = 0; base < total; base += chunkSize) {
        const size = Math.min(chunkSize, total - base);
        const records = new Array<string>(size);
        for (let offset = 0; offset < size; offset++) {
            const index = base + offset;
            records[offset] = `${CODES[index % CODES.length]} file-${index}.txt\0`;
            onEntry?.();
        }
        yield records.join('');
    }
}

describe('GitStatusMetadata production reducer', () => {
    it('parses headers and rename metadata once while preserving full-status semantics', () => {
        const chunks = [
            '## main...origin/main [ahead 2, behind 1]\0R  new.txt\0old',
            '.txt\0MM mixed.txt\0?? new-file.txt\0UU conflict.txt\0 M worktree.txt\0',
        ];
        const result = reducePorcelainStatus(porcelainStatusTokens(chunks));
        expect(result).toMatchObject({
            branch: 'main', ahead: 2, behind: 1, totalChanges: 5,
            groups: { staged: 1, unstaged: 1, mixed: 1, untracked: 1, conflicted: 1 },
        });
        expect(result.changes[0]).toMatchObject({ path: 'new.txt', oldPath: 'old.txt', staged: true });
        expect(indexGitChangesByPath(result.changes).get('mixed.txt')).toBe(result.changes[1]);
    });

    it('keeps only the requested page without losing counts or rename associations', () => {
        const result = reducePorcelainStatus(porcelainStatusTokens([
            'M  skipped.txt\0R  selected.txt\0old.txt\0?? last.txt\0',
        ]), { offset: 1, limit: 1 });
        expect(result.totalChanges).toBe(3);
        expect(result.changes).toHaveLength(1);
        expect(result.changes[0]).toMatchObject({ path: 'selected.txt', oldPath: 'old.txt' });
    });

    it('processes ten million generated records in one pass with bounded materialization', () => {
        const total = 10_000_000;
        let generated = 0;
        const result = reducePorcelainStatus(
            porcelainStatusTokens(generateChunks(total, 1000, () => { generated++; })),
            { offset: total - 32, limit: 64 },
        );

        // Exact one-pass counts and retained-page checks exercise the same reducer
        // used by GitService.parseStatus, not a benchmark-only substitute.
        expect(generated).toBe(total);
        expect(result.totalChanges).toBe(total);
        expect(result.groups).toEqual({
            staged: 2_000_000,
            unstaged: 2_000_000,
            mixed: 2_000_000,
            untracked: 2_000_000,
            conflicted: 2_000_000,
        });
        expect(result.changes).toHaveLength(32);
        expect(result.changes[0].path).toBe('file-9999968.txt');
        expect(result.changes[31].path).toBe('file-9999999.txt');
    }, 30_000);
});
