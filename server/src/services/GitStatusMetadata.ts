import type { GitChange } from '@/types/git.js';

export interface GitStatusGroups {
    conflicted: number;
    staged: number;
    unstaged: number;
    mixed: number;
    untracked: number;
}

export interface GitStatusPage {
    offset: number;
    limit: number;
}

export interface ReducedGitStatus {
    changes: GitChange[];
    totalChanges: number;
    groups: GitStatusGroups;
    branch: string;
    ahead: number;
    behind: number;
}

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/**
 * Splits arbitrarily chunked porcelain -z output without repeatedly concatenating
 * a growing partial record. The only retained data is the current record.
 */
export function* porcelainStatusTokens(chunks: Iterable<string>): Generator<string> {
    let fragments: string[] = [];
    for (const chunk of chunks) {
        let start = 0;
        let separator = chunk.indexOf('\0');
        while (separator >= 0) {
            fragments.push(chunk.slice(start, separator));
            yield fragments.join('');
            fragments = [];
            start = separator + 1;
            separator = chunk.indexOf('\0', start);
        }
        fragments.push(chunk.slice(start));
    }
    if (fragments.length > 0 && fragments.some(fragment => fragment.length > 0)) {
        yield fragments.join('');
    }
}

/**
 * Single-pass production reducer shared by full status and bounded/streaming
 * metadata consumers. With no page it preserves the existing full-status
 * contract; with a page it retains at most page.limit GitChange objects while
 * still consuming every input exactly once for exact counts.
 */
export function reducePorcelainStatus(
    tokens: Iterable<string>,
    page?: GitStatusPage,
): ReducedGitStatus {
    const offset = page ? Math.max(0, Math.floor(page.offset)) : 0;
    const limit = page ? Math.max(0, Math.floor(page.limit)) : Number.POSITIVE_INFINITY;
    const changes: GitChange[] = [];
    const groups: GitStatusGroups = { conflicted: 0, staged: 0, unstaged: 0, mixed: 0, untracked: 0 };
    let branch = 'HEAD';
    let ahead = 0;
    let behind = 0;
    let totalChanges = 0;
    let pendingOldPath: GitChange | null | undefined;

    for (const token of tokens) {
        if (!token) continue;
        if (pendingOldPath !== undefined) {
            // Rename/copy old paths are metadata for the preceding change and
            // must never be counted as independent records. null means the
            // preceding change was outside the bounded materialization page.
            if (pendingOldPath) pendingOldPath.oldPath = token;
            pendingOldPath = undefined;
            continue;
        }
        if (token.startsWith('## ')) {
            const header = token.slice(3);
            if (header.startsWith('No commits yet on ')) branch = header.slice(18);
            else if (header.startsWith('Initial commit on ')) branch = header.slice(18);
            else branch = header.split('...')[0];
            ahead = Number(header.match(/ahead (\d+)/)?.[1] || 0);
            behind = Number(header.match(/behind (\d+)/)?.[1] || 0);
            continue;
        }
        if (token.length < 4) continue;

        const index = token[0];
        const workingTree = token[1];
        const filePath = token.slice(3);
        const code = `${index}${workingTree}`;
        const untracked = code === '??';
        const conflicted = CONFLICT_CODES.has(code);
        const staged = !untracked && !conflicted && index !== ' ' && index !== '?';
        const unstaged = !untracked && workingTree !== ' ' && workingTree !== '?';
        if (conflicted) groups.conflicted++;
        else if (untracked) groups.untracked++;
        else if (staged && unstaged) groups.mixed++;
        else if (staged) groups.staged++;
        else if (unstaged) groups.unstaged++;

        const materialize = totalChanges >= offset && changes.length < limit;
        let materialized: GitChange | undefined;
        if (materialize) {
            materialized = {
                path: filePath,
                index,
                workingTree,
                staged,
                unstaged,
                untracked,
                conflicted,
            };
            changes.push(materialized);
        }
        totalChanges++;
        if (index === 'R' || index === 'C' || workingTree === 'R') {
            pendingOldPath = materialized || null;
        }
    }
    return { changes, totalChanges, groups, branch, ahead, behind };
}

/** Linear path index for operations that repeatedly look up status entries. */
export function indexGitChangesByPath(changes: Iterable<GitChange>): Map<string, GitChange> {
    const byPath = new Map<string, GitChange>();
    for (const change of changes) byPath.set(change.path, change);
    return byPath;
}
