export type GitOperation = 'none' | 'merge' | 'rebase' | 'cherry-pick';
export type GitDiffScope = 'worktree' | 'staged' | 'untracked' | 'commit' | 'conflict';

export interface GitChange {
    path: string;
    oldPath?: string;
    index: string;
    workingTree: string;
    staged: boolean;
    unstaged: boolean;
    untracked: boolean;
    conflicted: boolean;
}

export interface GitBackup {
    path: string;
    backupPath: string;
}

export interface GitStatusSnapshot {
    repoRoot: string;
    branch: string;
    headHash: string | null;
    revision: string;
    changes: GitChange[];
    ahead: number;
    behind: number;
    operation: GitOperation;
    backups?: GitBackup[];
}

export interface GitStatusGroupCounts {
    conflicted: number;
    staged: number;
    unstaged: number;
    untracked: number;
}

export interface GitStatusPageSnapshot extends GitStatusSnapshot {
    structureRevision: string;
    totalChanges: number;
    hasMore: boolean;
    groupCounts: GitStatusGroupCounts;
}

export interface GitStatusPageParams {
    root: string;
    offset?: number;
    limit?: number;
    summaryOnly?: boolean;
}

export interface GitStatusPageResult {
    snapshot: GitStatusPageSnapshot;
    page: {
        offset: number;
        limit: number;
        totalChanges: number;
        hasMore: boolean;
    };
}

export interface GitDiffSide {
    content: string;
    truncated: boolean;
}

export interface GitDiffResult {
    scope: GitDiffScope;
    path: string;
    oldPath?: string;
    original: GitDiffSide;
    modified: GitDiffSide;
    binary: boolean;
    revision: string;
    patch?: string;
}

export interface GitBranch {
    name: string;
    current: boolean;
    upstream?: string;
    ahead: number;
    behind: number;
}

export interface GitCommitMessageResult {
    message: string;
    truncated: boolean;
    excludedFiles: string[];
    revision: string;
}
