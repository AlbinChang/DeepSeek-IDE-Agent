import type { GitDiffResult } from '@/types/git.js';
export const GIT_DIFF_WORKER_PROTOCOL_VERSION = 1;
export interface GitDiffHunk {
    id: string;
    filePath: string;
    originalStart: number;
    originalEnd: number;
    modifiedStart: number;
    modifiedEnd: number;
    originalLines: string[];
    modifiedLines: string[];
    header: string;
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
export interface AnalyzedGitDiffResult extends GitDiffResult {
    analysis: GitDiffAnalysis;
}
export type GitDiffWorkerOperation = {
    type: 'load';
    path?: string;
    scope: 'worktree' | 'staged' | 'untracked' | 'commit' | 'conflict';
    commitHash?: string;
    revision?: string;
} | { type: 'analyze';
    path: string;
    original: string;
    modified: string;
    patch?: string;
    truncated?: boolean;
} | { type: 'apply-hunk';
    path: string;
    original: string;
    content: string;
    hunk: GitDiffHunk;
} | { type: 'resolve-conflict';
    path: string;
    original: string;
    content: string;
    conflict: GitDiffConflict;
    choice: 'ours' | 'theirs' | 'both';
};
export interface GitDiffWorkerRequest {
    type: 'git-diff.request';
    protocolVersion: number;
    requestId: string;
    workspaceRoot: string;
    sessionId?: string;
    operation: GitDiffWorkerOperation;
}
export type GitDiffWorkerResult = AnalyzedGitDiffResult | GitDiffAnalysis | {
    content: string;
    analysis: GitDiffAnalysis;
};
export type MainToGitDiffWorkerMessage = GitDiffWorkerRequest | {
    type: 'git-diff.shutdown';
    protocolVersion: number;
};
export type GitDiffWorkerToMainMessage = {
    type: 'worker.ready';
    protocolVersion: number;
    pid: number;
} | { type: 'git-diff.result';
    protocolVersion: number;
    requestId: string;
    result: GitDiffWorkerResult;
} | { type: 'worker.error';
    protocolVersion: number;
    requestId?: string;
    code: string;
    message: string;
};
function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function string(value: unknown): value is string { return typeof value === 'string'; }
function optionalString(value: unknown): value is string | undefined { return value === undefined || string(value); }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(string); }
function line(value: unknown): boolean { return Number.isInteger(value) && Number(value) >= 0; }
export function isGitDiffHunk(value: unknown): value is GitDiffHunk { if (!object(value))
        return false;
    return string(value.id) && string(value.filePath) && string(value.header)
        && line(value.originalStart) && line(value.originalEnd) && line(value.modifiedStart) && line(value.modifiedEnd)
        && strings(value.originalLines) && strings(value.modifiedLines);
}
export function isGitDiffConflict(value: unknown): value is GitDiffConflict { if (!object(value))
        return false;
    return string(value.id) && line(value.startLine) && line(value.endLine)
        && Number(value.startLine) >= 1 && Number(value.endLine) >= Number(value.startLine)
        && strings(value.ours) && strings(value.theirs);
}
export function isGitDiffWorkerOperation(value: unknown): value is GitDiffWorkerOperation {
    if (!object(value) || !string(value.type) || !['load', 'analyze', 'apply-hunk', 'resolve-conflict'].includes(value.type))
        return false;
    if (value.type === 'load') {
        return optionalString(value.path) && optionalString(value.commitHash) && optionalString(value.revision)
            && ['worktree', 'staged', 'untracked', 'commit', 'conflict'].includes(String(value.scope));
    }
    if (!string(value.path) || !string(value.original))
        return false;
    if (value.type === 'analyze')
        return string(value.modified) && optionalString(value.patch)
            && (value.truncated === undefined || typeof value.truncated === 'boolean');
    if (!string(value.content))
        return false;
    if (value.type === 'apply-hunk')
        return isGitDiffHunk(value.hunk);
    return isGitDiffConflict(value.conflict) && ['ours', 'theirs', 'both'].includes(String(value.choice));
}
export function isMainToGitDiffWorkerMessage(value: unknown): value is MainToGitDiffWorkerMessage {
    if (!object(value) || value.protocolVersion !== GIT_DIFF_WORKER_PROTOCOL_VERSION)
        return false;
    if (value.type === 'git-diff.shutdown')
        return true;
    return value.type === 'git-diff.request' && string(value.requestId) && value.requestId.length > 0
        && string(value.workspaceRoot) && value.workspaceRoot.trim().length > 0
        && optionalString(value.sessionId) && isGitDiffWorkerOperation(value.operation);
}
export function isGitDiffWorkerToMainMessage(value: unknown): value is GitDiffWorkerToMainMessage {
    if (!object(value) || value.protocolVersion !== GIT_DIFF_WORKER_PROTOCOL_VERSION)
        return false;
    if (value.type === 'worker.ready')
        return Number.isInteger(value.pid);
    if (value.type === 'worker.error')
        return string(value.message) && string(value.code) && optionalString(value.requestId);
    return value.type === 'git-diff.result' && string(value.requestId) && Object.prototype.hasOwnProperty.call(value, 'result');
}
