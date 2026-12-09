export type GitDiffScope = 'worktree' | 'staged' | 'untracked' | 'commit' | 'conflict';
export type GitOperation = 'none' | 'merge' | 'rebase' | 'cherry-pick';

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

export interface GitStatusGroupCounts {
    conflicted: number;
    staged: number;
    unstaged: number;
    untracked: number;
}

export interface GitStatusSnapshot {
    repoRoot: string;
    branch: string | null;
    headHash: string | null;
    /** 强内容 revision，所有写操作继续使用它做乐观锁。summaryOnly 响应中为空。 */
    revision: string;
    changes: GitChange[];
    ahead: number;
    behind: number;
    operation: GitOperation;
    /** 以下分页元数据在新 API 中必有；可选是为了兼容旧快照与测试 mock。 */
    structureRevision?: string;
    totalChanges?: number;
    hasMore?: boolean;
    groupCounts?: GitStatusGroupCounts;
}

export interface GitStatusPageParams {
    root?: string;
    offset: number;
    limit: number;
    summaryOnly?: boolean;
}

export interface GitStatusPageInfo {
    offset: number;
    limit: number;
    totalChanges: number;
    hasMore: boolean;
}

export interface GitStatusPageSnapshot extends GitStatusSnapshot {
    structureRevision: string;
    totalChanges: number;
    hasMore: boolean;
    groupCounts: GitStatusGroupCounts;
}

export interface GitStatusPageResult {
    snapshot: GitStatusPageSnapshot;
    page: GitStatusPageInfo;
}

export interface GitDiffSide {
    content: string;
    truncated: boolean;
}

export interface GitDiffHunk {
    id: string;
    filePath: string;
    oldPath?: string;
    header: string;
    originalStart: number;
    originalEnd: number;
    modifiedStart: number;
    modifiedEnd: number;
    originalLines: string[];
    modifiedLines: string[];
}

export interface GitDiffConflict {
    id: string;
    startLine: number;
    endLine: number;
    ours: string[];
    theirs: string[];
}

export interface GitDiffFileReview {
    path: string;
    oldPath?: string;
    patch: string;
    hunks: GitDiffHunk[];
    additions: number;
    deletions: number;
}

export interface GitDiffAnalysis {
    files: GitDiffFileReview[];
    hunks: GitDiffHunk[];
    conflicts: GitDiffConflict[];
    additions: number;
    deletions: number;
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
    /** 由专用 Git Diff Worker 计算；旧测试/旧快照可缺省。 */
    analysis?: GitDiffAnalysis;
}

export interface GitCommitMessageResult {
    message: string;
    truncated: boolean;
    excludedFiles: string[];
    revision: string;
}
