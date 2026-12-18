import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { simpleGit, SimpleGit, StatusResult } from 'simple-git';
import type { GitBackup, GitBranch, GitDiffResult, GitDiffScope, GitOperation, GitStatusPageParams, GitStatusPageResult, GitStatusPageSnapshot, GitStatusSnapshot, } from '@/types/git.js';
import { PathUtils } from '@/utils/PathUtils.js';
import { indexGitChangesByPath } from '@/services/GitStatusMetadata.js';
import { streamGitStatusPage } from '@/services/GitStatusPage.js';
import { GitWorktreeFingerprint } from '@/services/GitWorktreeFingerprint.js';
import { readGitDirHead } from '@/services/GitHeadReader.js';
const execFileAsync = promisify(execFile);
const MAX_DIFF_BYTES = 256 * 1024;
export interface GitCommitRecord {
    hash: string;
    shortHash: string;
    author: string;
    date: string;
    message: string;
}
interface RepoContext {
    repoRoot: string;
    gitDir: string;
}
interface MutableSnapshot extends GitStatusSnapshot {
    backups?: GitBackup[];
}
function gitError(message: string, code: string): Error { const error = new Error(message) as Error & { code: string;
    };
    error.code = code;
    return error;
}
function normalizeRepoPath(input: string): string { if (!input || input.includes('\0'))
        throw gitError('A repository-relative path is required', 'INVALID_PATH');
    if (path.isAbsolute(input) || path.win32.isAbsolute(input) || /^[a-zA-Z]:/.test(input)) {
        throw gitError(`Absolute paths are not allowed: ${input}`, 'INVALID_PATH');
    }
    const normalized = input.replace(/\\/g, '/');
    const segments = normalized.split('/');
    if (segments.some(segment => segment === '..' || segment.toLowerCase() === '.git')
        || normalized.startsWith('../') || normalized === '..') {
        throw gitError(`Path escapes the repository or targets .git: ${input}`, 'INVALID_PATH');
    }
    const clean = path.posix.normalize(normalized).replace(/^\.\//, '').replace(/\/$/, '');
    if (!clean || clean === '.' || clean === '..' || clean.startsWith('../')) {
        throw gitError(`Invalid repository-relative path: ${input}`, 'INVALID_PATH');
    }
    return clean;
}
function normalizePaths(paths: string[]): string[] { if (!Array.isArray(paths) || paths.length === 0) {
        throw gitError('At least one path is required', 'INVALID_PATH');
    }
    return [...new Set(paths.map(normalizeRepoPath))];
}
function isMissingGitObject(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /does not have a version|exists on disk, but not in|does not exist \(neither on disk nor in the index\)|does not exist in '[^']+'|bad revision|unknown revision|invalid object name|Needed a single revision|ambiguous argument/i.test(message);
}
function bufferSide(input: Buffer): { content: string;
    truncated: boolean;
} { const truncated = input.length > MAX_DIFF_BYTES;
    return { content: input.subarray(0, MAX_DIFF_BYTES).toString('utf8'), truncated };
}
function isBinary(...buffers: Buffer[]): boolean { return buffers.some(buffer => buffer.subarray(0, 8000).includes(0));
}
/** Git domain operations. Static methods accept any repository root for simple IPC exposure. */
export class GitService {
    private static writeQueues = new Map<string, Promise<void>>();
    private static statusInFlight = new Map<string, Promise<GitStatusPageSnapshot>>();
    private static contextCache = new Map<string, Promise<RepoContext>>();
    private static worktreeFingerprints = new Map<string, GitWorktreeFingerprint>();
    private static diffCache = new Map<string, { token: string;
        result: GitDiffResult;
        derivedRevision: string;
    }>();
    private static diffInFlight = new Map<string, Promise<{ result: GitDiffResult;
        derivedRevision: string;
    }>>();
    private git: SimpleGit;
    private workspaceRoot: string;
    constructor(workspaceRoot: string) { if (!workspaceRoot)
            throw new Error('GitService requires a valid workspace path');
        this.workspaceRoot = PathUtils.normalizePath(workspaceRoot);
        this.git = simpleGit(this.workspaceRoot);
    }
    private static async raw(root: string, args: string[], allowFailure = false, optionalLocks = true): Promise<string> {
        try { const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8',
                maxBuffer: 32 * 1024 * 1024, windowsHide: true,
                // 仓库被锁/网络盘卡住时 git 会无限等待，必须给硬上限，否则工具调用永挂
                timeout: 30000, killSignal: 'SIGTERM',
                ...(optionalLocks ? {} : { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }), });
            return result.stdout;
        } catch (error) { if (allowFailure)
                return '';
            throw error;
        }
    }
    private static async rawBuffer(root: string, args: string[], allowFailure = false): Promise<Buffer> { try {
            const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'buffer',
                maxBuffer: 32 * 1024 * 1024, windowsHide: true, timeout: 30000, killSignal: 'SIGTERM', });
            return result.stdout;
        } catch (error) { if (allowFailure && isMissingGitObject(error))
                return Buffer.alloc(0);
            throw error;
        }
    }
    /** Stops git as soon as maxBytes+1 bytes arrive; the extra byte carries the truncation flag. */
    private static rawBufferBounded(root: string, args: string[], maxBytes: number, allowFailure = false): Promise<Buffer> {
        return new Promise<Buffer>((resolve, reject) => { const child = spawn('git', ['-C', root, ...args], {
                stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, });
            const stdout: Buffer[] = [];
            const stderr: Buffer[] = [];
            let retainedBytes = 0;
            let stderrBytes = 0;
            let stoppedEarly = false;
            let settled = false;
            child.stdout.on('data', (chunk: Buffer) => { if (stoppedEarly)
                    return;
                const remaining = maxBytes + 1 - retainedBytes;
                if (remaining > 0) { const retained = chunk.subarray(0, remaining);
                    stdout.push(retained);
                    retainedBytes += retained.length;
                }
                if (retainedBytes > maxBytes) { stoppedEarly = true;
                    try { child.kill(); } catch { /* already closed */ }
                }
            });
            child.stderr.on('data', (chunk: Buffer) => { stderrBytes += chunk.length;
                if (stderrBytes <= 64 * 1024)
                    stderr.push(chunk);
            });
            child.on('error', error => { if (settled)
                    return;
                settled = true;
                reject(error);
            });
            child.on('close', (code: number | null) => { if (settled)
                    return;
                settled = true;
                if (code === 0 || stoppedEarly) { resolve(Buffer.concat(stdout));
                    return;
                }
                if (allowFailure) { resolve(Buffer.alloc(0));
                    return;
                }
                const detail = Buffer.concat(stderr).toString('utf8').trim();
                const error = new Error(detail || `git exited with code ${code}`) as Error & {
                    code: string;
                };
                error.code = 'GIT_COMMAND_FAILED';
                reject(error);
            });
        });
    }
    private static context(root: string): Promise<RepoContext> { if (!root)
            return Promise.reject(gitError('Repository root is required', 'INVALID_REPOSITORY'));
        const key = this.repositoryKey(root);
        const cached = this.contextCache.get(key);
        if (cached)
            return cached;
        const pending = (async () => { const output = await this.raw(root, ['rev-parse', '--show-toplevel', '--absolute-git-dir']);
            const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
            if (lines.length < 2 || !lines[0] || !lines[1])
                throw gitError('Not a Git repository', 'INVALID_REPOSITORY');
            return { repoRoot: lines[0], gitDir: lines[1] };
        })();
        this.contextCache.set(key, pending);
        pending.then(() => { if (this.contextCache.size > 64) { const oldest = this.contextCache.keys().next().value;
                if (oldest !== undefined && oldest !== key)
                    this.contextCache.delete(oldest);
            }
        }, () => { if (this.contextCache.get(key) === pending)
                this.contextCache.delete(key);
        });
        return pending;
    }
    private static repositoryKey(root: string): string {
        const resolved = path.resolve(root).replace(/^([a-zA-Z]):/, (_match, drive: string) => `${drive.toUpperCase()}:`);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }
    private static async serialized<T>(root: string, action: (context: RepoContext) => Promise<T>): Promise<T> {
        const context = await this.context(root);
        const key = this.repositoryKey(context.repoRoot);
        const previous = this.writeQueues.get(key) || Promise.resolve();
        let release: () => void;
        const current = new Promise<void>(resolve => { release = resolve; });
        const tail = previous.catch(() => undefined).then(() => current);
        this.writeQueues.set(key, tail);
        await previous.catch(() => undefined);
        try { return await action(context);
        } finally { release!();
            if (this.writeQueues.get(key) === tail)
                this.writeQueues.delete(key);
        }
    }
    private static async getOperation(gitDir: string): Promise<GitOperation> { const exists = async (name: string) => {
            try { await fs.access(path.join(gitDir, name));
                return true;
            } catch { return false;
            }
        };
        if (await exists('MERGE_HEAD'))
            return 'merge';
        if (await exists('rebase-merge') || await exists('rebase-apply'))
            return 'rebase';
        if (await exists('CHERRY_PICK_HEAD'))
            return 'cherry-pick';
        return 'none';
    }
    /**
     * Reads HEAD without spawning git for the common loose/packed ref layout.
     * Anything unusual (reftable, symref chains, unreadable files) falls back
     * to `git rev-parse` so the result stays identical to Git's own answer.
     */
    private static async readHeadHash(context: RepoContext): Promise<string | null> {
        const result = await readGitDirHead(context.gitDir);
        return result.resolved ? result.hash : await this.revParseHead(context.repoRoot);
    }
    private static async revParseHead(repoRoot: string): Promise<string | null> { const raw = await this.raw(repoRoot, ['rev-parse', '--verify', 'HEAD'], true);
        return raw.trim() || null;
    }
    private static legacySnapshot(result: GitStatusPageResult): GitStatusPageSnapshot {
        const { repoRoot, branch, headHash, revision, changes, ahead, behind, operation, structureRevision, totalChanges, hasMore, groupCounts, } = result.snapshot;
        return { repoRoot, branch, headHash, revision, changes, ahead, behind, operation,
            structureRevision, totalChanges, hasMore, groupCounts, };
    }
    private static async readStatusContext(context: RepoContext): Promise<{ headHash: string | null;
        operation: GitOperation;
    }> { const [headHash, operation] = await Promise.all([this.readHeadHash(context), this.getOperation(context.gitDir)]);
        return { headHash, operation };
    }
    private static fingerprintWorktree(repoRoot: string, paths: readonly string[]): Promise<readonly string[]> {
        const key = this.repositoryKey(repoRoot);
        let provider = this.worktreeFingerprints.get(key);
        if (provider) { this.worktreeFingerprints.delete(key);
            this.worktreeFingerprints.set(key, provider);
        } else { provider = new GitWorktreeFingerprint(repoRoot);
            if (this.worktreeFingerprints.size >= 8) { const oldest = this.worktreeFingerprints.keys().next().value;
                if (oldest !== undefined)
                    this.worktreeFingerprints.delete(oldest);
            }
            this.worktreeFingerprints.set(key, provider);
        }
        return provider.fingerprint(paths);
    }
    private static async status(context: RepoContext, materializeAll = true): Promise<GitStatusPageSnapshot> {
        const initial = await this.readStatusContext(context);
        const result = await streamGitStatusPage({ repoRoot: context.repoRoot, ...initial, materializeAll,
            fingerprintWorktree: (repoRoot, paths) => this.fingerprintWorktree(repoRoot, paths),
            reloadContext: () => this.readStatusContext(context), });
        return this.legacySnapshot(result);
    }
    private static async statusSummary(context: RepoContext): Promise<GitStatusPageSnapshot> {
        const initial = await this.readStatusContext(context);
        const result = await streamGitStatusPage({ repoRoot: context.repoRoot, ...initial,
            summaryOnly: true, materializeAll: true, });
        return this.legacySnapshot(result);
    }
    static async getStatusPage(params: GitStatusPageParams): Promise<GitStatusPageResult> {
        const context = await this.context(params.root);
        const initial = await this.readStatusContext(context);
        return streamGitStatusPage({ repoRoot: context.repoRoot, ...initial, offset: params.offset, limit: params.limit,
            summaryOnly: params.summaryOnly,
            fingerprintWorktree: (repoRoot, paths) => this.fingerprintWorktree(repoRoot, paths),
            reloadContext: params.summaryOnly ? undefined : () => this.readStatusContext(context), });
    }
    static async getStatus(root: string, options?: { summaryOnly?: boolean;
    }): Promise<GitStatusPageSnapshot> {
        // Coalesce before context resolution: rev-parse is async too, and callers that
        // arrive together must not start separate scans merely because it resolves late.
        const key = `${this.repositoryKey(root)}\0${options?.summaryOnly ? 'summary' : 'full'}`;
        const existing = this.statusInFlight.get(key);
        if (existing)
            return existing;
        const pending = (async () => { const context = await this.context(root);
            return options?.summaryOnly ? this.statusSummary(context) : this.status(context);
        })();
        this.statusInFlight.set(key, pending);
        try { return await pending;
        } finally { if (this.statusInFlight.get(key) === pending)
                this.statusInFlight.delete(key);
        }
    }
    private static assertRevision(snapshot: GitStatusSnapshot, expectedRevision?: string): void {
        if (expectedRevision !== undefined && snapshot.revision !== expectedRevision) {
            throw gitError(`Stale Git revision: expected ${expectedRevision}, actual ${snapshot.revision}`, 'STALE_REVISION');
        }
    }
    private static async readDisk(repoRoot: string, relativePath: string): Promise<Buffer> {
        const targetPath = path.join(repoRoot, ...relativePath.split('/'));
        let handle: fs.FileHandle | undefined;
        try { const [realRoot, realTarget] = await Promise.all([fs.realpath(repoRoot), fs.realpath(targetPath)]);
            const relative = path.relative(realRoot, realTarget);
            if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
                throw gitError(`Path escapes the repository: ${relativePath}`, 'INVALID_PATH');
            }
            handle = await fs.open(targetPath, 'r');
            const output = Buffer.alloc(MAX_DIFF_BYTES + 1);
            let offset = 0;
            while (offset < output.length) {
                const { bytesRead } = await handle.read(output, offset, output.length - offset, offset);
                if (bytesRead === 0)
                    break;
                offset += bytesRead;
            }
            return output.subarray(0, offset);
        } catch (error: any) { if (error?.code === 'ENOENT')
                return Buffer.alloc(0);
            throw error;
        } finally { await handle?.close();
        }
    }
    private static async object(repoRoot: string, spec: string): Promise<Buffer> { try {
            return await this.rawBufferBounded(repoRoot, ['show', spec], MAX_DIFF_BYTES);
        } catch (error) { if (isMissingGitObject(error))
                return Buffer.alloc(0);
            throw error;
        }
    }
    private static async patch(root: string, scope: GitDiffScope, filePath: string, oldPath: string | undefined, commitHash?: string): Promise<string> {
        let args: string[];
        if (scope === 'worktree')
            args = ['diff', '--no-color', '--', filePath]; else if (scope === 'staged')
            args = ['diff', '--cached', '--no-color', 'HEAD', '--', filePath]; else if (scope === 'commit')
            args = ['diff', '--no-color', `${commitHash}^`, commitHash!, '--', ...(oldPath ? [oldPath] : []), filePath];
        else if (scope === 'conflict')
            args = ['diff', '--no-color', '--cc', '--', filePath]; else
            return '';
        const allowFailure = scope === 'staged' || scope === 'commit';
        let output = await this.rawBufferBounded(root, args, MAX_DIFF_BYTES, allowFailure);
        if (scope === 'staged' && output.length === 0)
            output = await this.rawBufferBounded(root, ['diff', '--cached', '--no-color', '--', filePath], MAX_DIFF_BYTES, true);
        if (scope === 'commit' && output.length === 0) {
            output = await this.rawBufferBounded(root, ['show', '--no-color', '--format=', '--patch', commitHash!, '--', filePath], MAX_DIFF_BYTES, true);
        }
        return bufferSide(output).content;
    }
    static async getStagedPatch(params: { root: string;
        paths: string[];
        maxBytes?: number;
    }): Promise<{ patch: string;
        truncated: boolean;
    }> { const context = await this.context(params.root);
        const paths = normalizePaths(params.paths);
        const maxBytes = Math.min(MAX_DIFF_BYTES, Math.max(1, Math.floor(params.maxBytes || MAX_DIFF_BYTES)));
        const args = ['diff', '--cached', '--no-color', 'HEAD', '--', ...paths];
        let output: Buffer;
        try { output = await this.rawBufferBounded(context.repoRoot, args, maxBytes);
        } catch (error) { if (!isMissingGitObject(error))
                throw error;
            output = await this.rawBufferBounded(context.repoRoot, ['diff', '--cached', '--no-color', '--', ...paths], maxBytes);
        }
        return { patch: output.subarray(0, maxBytes).toString('utf8'), truncated: output.length > maxBytes, };
    }
    private static async fileStatToken(targetPath: string): Promise<string> { try {
            const stat = await fs.lstat(targetPath, { bigint: true });
            return `${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
        } catch (error: any) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
                return 'missing';
            throw error;
        }
    }
    private static derivedDiffRevision(result: GitDiffResult): string { return createHash('sha256').update(JSON.stringify({
            version: 1, scope: result.scope, path: result.path, oldPath: result.oldPath || '', binary: result.binary,
            original: result.original, modified: result.modified, patch: result.patch || '', })).digest('hex');
    }
    private static async loadDiff(context: RepoContext, params: { path?: string;
        scope: GitDiffScope;
        commitHash?: string;
    }, filePath: string, wholeCommit: boolean): Promise<GitDiffResult> {
        let original: Buffer = Buffer.alloc(0);
        let modified: Buffer = Buffer.alloc(0);
        let oldPath: string | undefined;
        let patchText = '';
        if (params.scope === 'worktree') {
            const [originalBuffer, modifiedBuffer, patch] = await Promise.all([
                this.object(context.repoRoot, `:${filePath}`), this.readDisk(context.repoRoot, filePath),
                this.patch(context.repoRoot, 'worktree', filePath, undefined, undefined), ]);
            original = originalBuffer;
            modified = modifiedBuffer;
            patchText = patch;
        } else if (params.scope === 'staged') {
            const [originalBuffer, modifiedBuffer, patch] = await Promise.all([
                this.object(context.repoRoot, `HEAD:${filePath}`), this.object(context.repoRoot, `:${filePath}`),
                this.patch(context.repoRoot, 'staged', filePath, undefined, undefined), ]);
            original = originalBuffer;
            modified = modifiedBuffer;
            patchText = patch;
        } else if (params.scope === 'untracked') { modified = await this.readDisk(context.repoRoot, filePath);
        } else if (params.scope === 'conflict') {
            const [originalBuffer, modifiedBuffer, patch] = await Promise.all([
                this.object(context.repoRoot, `:2:${filePath}`), this.readDisk(context.repoRoot, filePath),
                this.patch(context.repoRoot, 'conflict', filePath, undefined, undefined), ]);
            original = originalBuffer;
            modified = modifiedBuffer;
            patchText = patch;
        } else if (params.scope === 'commit') {
            if (wholeCommit) { const output = await this.rawBufferBounded(context.repoRoot, [
                    'show', '--no-color', '--format=', '--patch', params.commitHash!], MAX_DIFF_BYTES);
                return { scope: 'commit', path: '整个提交', original: { content: '', truncated: false },
                    modified: { content: '', truncated: false }, binary: false, revision: '',
                    patch: bufferSide(output).content, };
            }
            const [nameStatus, originalBuffer, modifiedBuffer, initialPatch] = await Promise.all([
                this.raw(context.repoRoot, ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-M', '-z',
                    params.commitHash!, '--', filePath, ], true),
                this.object(context.repoRoot, `${params.commitHash}^:${filePath}`),
                this.object(context.repoRoot, `${params.commitHash}:${filePath}`),
                this.patch(context.repoRoot, 'commit', filePath, undefined, params.commitHash), ]);
            const fields = nameStatus.split('\0').filter(Boolean);
            const rename = fields.findIndex(field => /^R\d+$/.test(field));
            if (rename >= 0 && fields[rename + 2] === filePath && fields[rename + 1] !== filePath) {
                oldPath = fields[rename + 1];
                original = await this.object(context.repoRoot, `${params.commitHash}^:${oldPath}`);
                modified = modifiedBuffer;
                patchText = await this.patch(context.repoRoot, 'commit', filePath, oldPath, params.commitHash);
            } else {
                original = originalBuffer;
                modified = modifiedBuffer;
                patchText = initialPatch;
            }
        } else {
            throw gitError(`Unsupported diff scope: ${String(params.scope)}`, 'INVALID_DIFF_SCOPE');
        }
        const binary = isBinary(original, modified);
        return { scope: params.scope, path: filePath, ...(oldPath ? { oldPath } : {}),
            original: binary ? { content: '', truncated: original.length > 0 } : bufferSide(original),
            modified: binary ? { content: '', truncated: modified.length > 0 } : bufferSide(modified), binary, revision: '',
            ...(patchText ? { patch: patchText } : {}) };
    }
    static async getDiff(params: { root: string;
        path?: string;
        scope: GitDiffScope;
        commitHash?: string;
        revision?: string;
    }): Promise<GitDiffResult> { const context = await this.context(params.root);
        const wholeCommit = params.scope === 'commit' && !params.path;
        const filePath = wholeCommit ? '' : normalizeRepoPath(params.path || '');
        if (params.scope === 'commit' && (!params.commitHash || !/^[0-9a-fA-F]{4,64}$/.test(params.commitHash))) {
            throw gitError('A valid commit hash is required', 'INVALID_COMMIT');
        }
        if (!['worktree', 'staged', 'untracked', 'conflict', 'commit'].includes(params.scope)) {
            throw gitError(`Unsupported diff scope: ${String(params.scope)}`, 'INVALID_DIFF_SCOPE');
        }
        const cacheKey = `${this.repositoryKey(context.repoRoot)}\0${params.scope}\0${filePath}\0${params.commitHash || ''}${wholeCommit ? '\0whole' : ''}`;
        let token = '';
        if (params.scope === 'worktree' || params.scope === 'conflict') {
            const [fileToken, indexToken] = await Promise.all([
                this.fileStatToken(path.join(context.repoRoot, ...filePath.split('/'))),
                this.fileStatToken(path.join(context.gitDir, 'index')), ]);
            token = `${fileToken}|${indexToken}`;
        } else if (params.scope === 'staged') {
            const [headHash, indexToken] = await Promise.all([
                this.readHeadHash(context), this.fileStatToken(path.join(context.gitDir, 'index')), ]);
            token = `${headHash || 'unborn'}|${indexToken}`;
        } else if (params.scope === 'untracked') {
            token = await this.fileStatToken(path.join(context.repoRoot, ...filePath.split('/')));
        }
        const finalize = (entry: { result: GitDiffResult;
            derivedRevision: string;
        }): GitDiffResult => ({ ...entry.result, original: { ...entry.result.original },
            modified: { ...entry.result.modified }, revision: params.revision ?? entry.derivedRevision, });
        const cached = this.diffCache.get(cacheKey);
        if (cached && cached.token === token) { this.diffCache.delete(cacheKey);
            this.diffCache.set(cacheKey, cached);
            return finalize(cached);
        }
        const inFlightKey = `${cacheKey}\0${token}`;
        const inFlight = this.diffInFlight.get(inFlightKey);
        if (inFlight)
            return finalize(await inFlight);
        const pending = (async () => { const result = await this.loadDiff(context, params, filePath, wholeCommit);
            const derivedRevision = this.derivedDiffRevision(result);
            const entry = { token, result, derivedRevision };
            if (this.diffCache.size >= 24) { const oldest = this.diffCache.keys().next().value;
                if (oldest !== undefined)
                    this.diffCache.delete(oldest);
            }
            this.diffCache.set(cacheKey, entry);
            return entry;
        })();
        this.diffInFlight.set(inFlightKey, pending);
        try { return finalize(await pending);
        } finally { if (this.diffInFlight.get(inFlightKey) === pending)
                this.diffInFlight.delete(inFlightKey);
        }
    }
    static async stage(params: { root: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { const paths = normalizePaths(params.paths);
        return this.serialized(params.root, async (context) => {
            this.assertRevision(await this.status(context), params.expectedRevision);
            await this.raw(context.repoRoot, ['add', '--', ...paths]);
            return this.status(context, false);
        });
    }
    static async unstage(params: { root: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { const paths = normalizePaths(params.paths);
        return this.serialized(params.root, async (context) => {
            this.assertRevision(await this.status(context), params.expectedRevision);
            await this.raw(context.repoRoot, ['reset', '-q', '--', ...paths]);
            return this.status(context, false);
        });
    }
    static async discard(params: { root: string;
        paths: string[];
        expectedRevision: string;
    }): Promise<MutableSnapshot> { const paths = normalizePaths(params.paths);
        return this.serialized(params.root, async (context) => { const before = await this.status(context);
            this.assertRevision(before, params.expectedRevision);
            const byPath = indexGitChangesByPath(before.changes);
            const tracked = paths.filter(filePath => { const change = byPath.get(filePath);
                return change && !change.untracked;
            });
            const untracked = paths.filter(filePath => byPath.get(filePath)?.untracked);
            if (tracked.length)
                await this.raw(context.repoRoot, ['checkout-index', '-f', '--', ...tracked]);
            const backups: GitBackup[] = [];
            if (untracked.length) {
                const operation = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
                const backupRoot = path.join(context.gitDir, 'ai-agent-backups', operation);
                for (const filePath of untracked) { const source = path.join(context.repoRoot, ...filePath.split('/'));
                    const destination = path.join(backupRoot, ...filePath.split('/'));
                    await fs.mkdir(path.dirname(destination), { recursive: true });
                    try { await fs.rename(source, destination);
                    } catch (error) {
                        // 部分文件已经移入备份目录时必须回滚，避免用户看到失败但文件已消失。
                        for (const backup of [...backups].reverse()) { try {
                                const original = path.join(context.repoRoot, ...backup.path.split('/'));
                                await fs.mkdir(path.dirname(original), { recursive: true });
                                await fs.rename(backup.backupPath, original);
                            } catch (rollbackError) {
                                console.error('[GitService] Failed to roll back discard backup:', backup.backupPath, rollbackError);
                                (error as any).backupPaths = [...((error as any).backupPaths || []), backup.backupPath,
                                ];
                            }
                        }
                        throw error;
                    }
                    backups.push({ path: filePath, backupPath: destination });
                }
            }
            const snapshot = await this.status(context, false) as MutableSnapshot;
            if (backups.length)
                snapshot.backups = backups;
            return snapshot;
        });
    }
    static async commit(params: { root: string;
        message: string;
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { if (!params.message || !params.message.trim())
            throw gitError('Commit message must not be empty', 'EMPTY_COMMIT_MESSAGE');
        return this.serialized(params.root, async (context) => {
            this.assertRevision(await this.status(context), params.expectedRevision);
            await this.raw(context.repoRoot, ['commit', '-m', params.message, '--']);
            return this.status(context, false);
        });
    }
    static async getBranches(root: string): Promise<GitBranch[]> { const context = await this.context(root);
        const raw = await this.raw(context.repoRoot, ['for-each-ref',
            '--format=%(HEAD)%00%(refname:short)%00%(upstream:short)%00%(upstream:track)', 'refs/heads',]);
        return raw.split('\n').filter(Boolean).map(line => { const [head, name, upstream, track] = line.split('\0');
            return { name, current: head === '*', ...(upstream ? { upstream } : {}),
                ahead: Number(track?.match(/ahead (\d+)/)?.[1] || 0),
                behind: Number(track?.match(/behind (\d+)/)?.[1] || 0), };
        });
    }
    static async merge(params: { root: string;
        branch: string;
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> {
        if (!params.branch || params.branch.startsWith('-') || params.branch.includes('\0')) {
            throw gitError('Invalid branch name', 'INVALID_BRANCH');
        }
        return this.serialized(params.root, async (context) => {
            this.assertRevision(await this.status(context), params.expectedRevision);
            await this.raw(context.repoRoot, ['merge', '--no-edit', '--', params.branch]);
            return this.status(context, false);
        });
    }
    static async abortMerge(root: string): Promise<GitStatusSnapshot> {
        return this.serialized(root, async (context) => { if (await this.getOperation(context.gitDir) !== 'merge') {
                throw gitError('No merge is in progress', 'NO_MERGE_IN_PROGRESS');
            }
            await this.raw(context.repoRoot, ['merge', '--abort']);
            return this.status(context, false);
        });
    }
    static async resolveConflict(params: { root: string;
        path: string;
        resolution: 'ours' | 'theirs' | 'worktree';
        expectedRevision: string;
    }): Promise<GitStatusSnapshot> { const filePath = normalizeRepoPath(params.path);
        return this.serialized(params.root, async (context) => { const before = await this.status(context);
            this.assertRevision(before, params.expectedRevision);
            if (!before.changes.some(change => change.path === filePath && change.conflicted)) {
                throw gitError(`Path is not conflicted: ${filePath}`, 'NOT_CONFLICTED');
            }
            if (params.resolution !== 'worktree') {
                await this.raw(context.repoRoot, ['checkout', `--${params.resolution}`, '--', filePath]);
            }
            await this.raw(context.repoRoot, ['add', '--', filePath]);
            return this.status(context, false);
        });
    }
    private normalizeLimit(limit?: number, fallback: number = 50): number { const parsed = Number(limit);
        if (!Number.isFinite(parsed))
            return fallback;
        return Math.min(200, Math.max(1, Math.floor(parsed)));
    }
    private parseCommitLog(raw: string): GitCommitRecord[] {
        return raw.split('\x1e').map(entry => entry.trim()).filter(Boolean).map(entry => {
            const [hash, shortHash, author, date, message] = entry.split('\x1f');
            return { hash: hash || '', shortHash: shortHash || (hash ? hash.slice(0, 7) : ''),
                author: author || 'unknown', date: date || '', message: message || '', };
        }).filter(commit => !!commit.hash);
    }
    static async isInstalled(): Promise<boolean> { return !!(await this.getVersion());
    }
    static async getVersion(): Promise<string | null> { try { const version = await simpleGit().version();
            return version?.installed ? String(version) : null;
        } catch { return null;
        }
    }
    async isRepo(): Promise<boolean> { try { return await this.git.checkIsRepo();
        } catch { return false;
        }
    }
    async initRepo(): Promise<void> { await this.git.init();
    }
    async getStatus(): Promise<StatusResult> { return this.git.status();
    }
    async getDiff(files?: string | string[]) {
        return this.git.diff(files ? (Array.isArray(files) ? files : [files]) : []);
    }
    async getHistory(limit: number = 50): Promise<GitCommitRecord[]> { const raw = await this.git.raw([
            'log', '-n', String(this.normalizeLimit(limit)), '--date=iso',
            '--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e', ]);
        return this.parseCommitLog(raw);
    }
    async getFileHistory(relativePath: string, limit: number = 50): Promise<GitCommitRecord[]> {
        const raw = await this.git.raw(['log', '-n', String(this.normalizeLimit(limit)), '--date=iso',
            '--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e', '--', normalizeRepoPath(relativePath),]);
        return this.parseCommitLog(raw);
    }
    async getCommitDiff(commitHash: string, relativePath?: string): Promise<string> {
        if (!/^[0-9a-fA-F]{4,64}$/.test(commitHash))
            throw gitError('Invalid commit hash', 'INVALID_COMMIT');
        const args = ['show', '--no-color', '--format=', '--patch', commitHash];
        if (relativePath)
            args.push('--', normalizeRepoPath(relativePath));
        return bufferSide(Buffer.from(await this.git.raw(args), 'utf8')).content;
    }
    async getOriginalContent(relativePath: string): Promise<string> { try {
            return await this.git.show([`HEAD:${normalizeRepoPath(relativePath)}`]);
        } catch (error: any) { if (isMissingGitObject(error))
                throw new Error('FILE_NOT_IN_HEAD');
            throw error;
        }
    }
}
