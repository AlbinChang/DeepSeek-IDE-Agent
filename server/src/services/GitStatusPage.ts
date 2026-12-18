import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { GitChange, GitOperation, GitStatusGroupCounts, GitStatusPageResult, } from '@/types/git.js';
import { mapWorktreeBatch } from '@/services/GitWorktreeFingerprint.js';
const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const LEGACY_UNTRACKED_BATCH_SIZE = 100;
const WORKTREE_FINGERPRINT_BATCH_SIZE = 1024;
const YIELD_RECORD_INTERVAL = 1000;
const MAX_STDERR_BYTES = 64 * 1024;
const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const cancelledGitChildren = new WeakSet<object>();
export type GitSpawn = typeof spawn;
export type WorktreeFingerprint = (repoRoot: string, paths: readonly string[]) => Promise<readonly string[]>;
export interface StatusContextState {
    headHash: string | null;
    operation: GitOperation;
}
export interface StreamGitStatusPageParams {
    repoRoot: string;
    headHash: string | null;
    operation: GitOperation;
    offset?: number;
    limit?: number;
    summaryOnly?: boolean;
    /** Legacy getStatus compatibility only; the public paged API never sets this. */
    materializeAll?: boolean;
    /** Production defaults use child_process.spawn; tests may inject synthetic processes. */
    spawnGit?: GitSpawn;
    /** Ordered content tokens for worktree-changed and untracked paths. */
    fingerprintWorktree?: WorktreeFingerprint;
    /** Test hook for untracked IO; hashes correspond one-to-one with paths in input order. */
    hashUntrackedBatch?: (repoRoot: string, paths: readonly string[]) => Promise<readonly string[]>;
    /** Re-reads HEAD/operation after the scan and supplies fresh state for the single retry. */
    reloadContext?: () => Promise<StatusContextState>;
}
interface GitCommandResult {
    stdout: Readable;
    stderr: Readable;
    completion: Promise<void>;
    cancel: () => void;
}
function commandError(message: string): Error {
    return Object.assign(new Error(message), { code: 'GIT_COMMAND_FAILED' });
}
function runGitCommand(repoRoot: string, args: string[], spawnGit: GitSpawn): GitCommandResult {
    const child = spawnGit('git', ['-C', repoRoot, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, });
    const stderr: Buffer[] = [];
    let retainedStderr = 0;
    let stderrTruncated = false;
    child.stderr.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = MAX_STDERR_BYTES - retainedStderr;
        if (remaining > 0) { const retained = buffer.subarray(0, remaining);
            stderr.push(retained);
            retainedStderr += retained.length;
        }
        if (buffer.length > remaining)
            stderrTruncated = true;
    });
    let closed = false;
    let settled = false;
    const completion = new Promise<void>((resolve, reject) => { const fail = (error: Error) => { if (settled)
                return;
            settled = true;
            reject(error);
        };
        child.once('error', fail);
        child.once('close', code => { closed = true;
            if (settled)
                return;
            if (code === 0) { settled = true;
                resolve();
                return;
            }
            let detail = Buffer.concat(stderr).toString('utf8').trim();
            if (stderrTruncated)
                detail += '\n[stderr truncated to 64 KiB]';
            fail(commandError(detail || `git exited with code ${code}`));
        });
    });
    // Attach a rejection handler immediately; stdout errors are re-thrown by its iterator.
    completion.catch(() => undefined);
    return { stdout: child.stdout, stderr: child.stderr, completion, cancel: () => { if (!closed && !child.killed && !cancelledGitChildren.has(child)) {
                cancelledGitChildren.add(child);
                child.kill();
            }
        }, };
}
/**
 * Incrementally decodes NUL-delimited porcelain records. Buffer fragments are
 * retained only for the current record, so split UTF-8 sequences are safe.
 */
export async function* porcelainStatusRecords(input: Readable, onChunk?: (chunk: Buffer) => void): AsyncGenerator<string> {
    let fragments: Buffer[] = [];
    let recordsSinceYield = 0;
    for await (const value of input) { const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        onChunk?.(chunk);
        let start = 0;
        for (;;) { const separator = chunk.indexOf(0, start);
            if (separator < 0)
                break;
            fragments.push(chunk.subarray(start, separator));
            yield Buffer.concat(fragments).toString('utf8');
            fragments = [];
            start = separator + 1;
            if (++recordsSinceYield >= YIELD_RECORD_INTERVAL) { recordsSinceYield = 0;
                await new Promise<void>(resolve => setImmediate(resolve));
            }
        }
        if (start < chunk.length)
            fragments.push(chunk.subarray(start));
    }
    if (fragments.some(fragment => fragment.length > 0)) { yield Buffer.concat(fragments).toString('utf8');
    }
}
function pageBounds(offset?: number, limit?: number, materializeAll = false) { const parsedOffset = Number(offset);
    const parsedLimit = Number(limit);
    return { offset: offset === undefined || !Number.isFinite(parsedOffset)
            ? 0
            : Math.max(0, Math.floor(parsedOffset)), limit: materializeAll
            ? Number.MAX_SAFE_INTEGER
            : limit === undefined || !Number.isFinite(parsedLimit)
                ? 200
                : Math.min(1000, Math.max(1, Math.floor(parsedLimit))), };
}
function parseChange(token: string): GitChange | undefined { if (token.length < 4)
        return undefined;
    const index = token[0];
    const workingTree = token[1];
    const code = `${index}${workingTree}`;
    const untracked = code === '??';
    const conflicted = CONFLICT_CODES.has(code);
    return { path: token.slice(3), index, workingTree,
        staged: !untracked && !conflicted && index !== ' ' && index !== '?',
        unstaged: !untracked && workingTree !== ' ' && workingTree !== '?', untracked, conflicted, };
}
async function hashGitOutput(repoRoot: string, args: string[], spawnGit: GitSpawn): Promise<string> {
    const command = runGitCommand(repoRoot, args, spawnGit);
    const hash = createHash('sha256');
    try { for await (const chunk of command.stdout)
            hash.update(chunk);
        await command.completion;
        return hash.digest('hex');
    } catch (error) { command.cancel();
        throw error;
    }
}
function needsWorktreeFingerprint(change: GitChange): boolean {
    if (change.untracked || change.conflicted)
        return true;
    return change.workingTree !== ' ' && change.workingTree !== '?' && change.workingTree !== 'D';
}
function statusChangedError(latestContext?: StatusContextState): Error {
    const error = Object.assign(new Error('Git status changed while the snapshot was being assembled; retry with a fresh snapshot'), { code: 'GIT_STATUS_CHANGED' }) as Error & { latestContext?: StatusContextState;
    };
    if (latestContext)
        error.latestContext = latestContext;
    return error;
}
function newStructureHash(headHash: string | null, operation: GitOperation) { return createHash('sha256')
        .update('git-status-structure-v2\0')
        .update(JSON.stringify({ headHash, operation }))
        .update('\0');
}
async function readVerifiedStructureRevision(repoRoot: string, headHash: string | null, operation: GitOperation, spawnGit: GitSpawn): Promise<string> {
    const command = runGitCommand(repoRoot, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all',
    ], spawnGit);
    const hash = newStructureHash(headHash, operation);
    try { for await (const _token of porcelainStatusRecords(command.stdout, chunk => hash.update(chunk))) {
            // Consuming the production parser applies bounded reads and periodic yields.
        }
        await command.completion;
        return hash.digest('hex');
    } catch (error) { command.cancel();
        throw error;
    }
}
/**
 * Single-pass production status scanner. Public calls retain only one requested
 * page; all records still contribute to exact counts and structureRevision.
 * Full revisions pair the compact staged index fingerprint (`diff --cached --raw`)
 * with worktree content fingerprints instead of streaming full binary patches.
 */
async function scanGitStatusPageAttempt(params: StreamGitStatusPageParams): Promise<{ result: GitStatusPageResult;
    latestContext?: StatusContextState;
}> {
    const { offset, limit } = pageBounds(params.offset, params.limit, params.materializeAll);
    const spawnGit = params.spawnGit || spawn;
    const structureHash = newStructureHash(params.headHash, params.operation);
    const worktreeHash = createHash('sha256');
    const fingerprintProvider = params.fingerprintWorktree;
    const legacyUntrackedHasher = params.hashUntrackedBatch || mapWorktreeBatch;
    let pendingFingerprint: string[] = [];
    let legacyUntrackedBatch: string[] = [];
    let legacyWorktreeBatch: string[] = [];
    const updateWorktreeHash = (paths: readonly string[], tokens: readonly string[]) => {
        if (tokens.length !== paths.length)
            throw new Error('Worktree fingerprint batch returned an invalid result length');
        for (let index = 0; index < paths.length; index++) {
            worktreeHash.update(JSON.stringify([paths[index], tokens[index]]));
            worktreeHash.update('\0');
        }
    };
    const inFlightFingerprints: Array<{ paths: string[];
        tokens: Promise<readonly string[]>;
    }> = [];
    const drainOldestFingerprint = async () => { const batch = inFlightFingerprints.shift();
        if (!batch)
            return;
        updateWorktreeHash(batch.paths, await batch.tokens);
    };
    const flushFingerprint = async () => { if (pendingFingerprint.length === 0)
            return;
        const paths = pendingFingerprint;
        pendingFingerprint = [];
        const tokens = fingerprintProvider!(params.repoRoot, paths);
        tokens.catch(() => undefined);
        inFlightFingerprints.push({ paths, tokens });
        if (inFlightFingerprints.length >= 2)
            await drainOldestFingerprint();
    };
    const finishFingerprint = async () => { while (inFlightFingerprints.length > 0)
            await drainOldestFingerprint();
    };
    const flushLegacyPaths = async (hasher: (repoRoot: string, paths: readonly string[]) => Promise<readonly string[]>, paths: readonly string[]) => {
        updateWorktreeHash(paths, await hasher(params.repoRoot, paths));
    };
    const flushLegacy = async () => {
        if (legacyUntrackedBatch.length > 0) { const paths = legacyUntrackedBatch;
            legacyUntrackedBatch = [];
            await flushLegacyPaths(legacyUntrackedHasher, paths);
        }
        if (legacyWorktreeBatch.length > 0) { const paths = legacyWorktreeBatch;
            legacyWorktreeBatch = [];
            await flushLegacyPaths(mapWorktreeBatch, paths);
        }
    };
    const queueFingerprint = (change: GitChange): Promise<void> | undefined => {
        if (fingerprintProvider) { pendingFingerprint.push(change.path);
            return pendingFingerprint.length >= WORKTREE_FINGERPRINT_BATCH_SIZE ? flushFingerprint() : undefined;
        }
        if (change.untracked) { legacyUntrackedBatch.push(change.path);
            if (legacyUntrackedBatch.length < LEGACY_UNTRACKED_BATCH_SIZE)
                return undefined;
            const paths = legacyUntrackedBatch;
            legacyUntrackedBatch = [];
            return flushLegacyPaths(legacyUntrackedHasher, paths);
        }
        legacyWorktreeBatch.push(change.path);
        if (legacyWorktreeBatch.length < LEGACY_UNTRACKED_BATCH_SIZE)
            return undefined;
        const paths = legacyWorktreeBatch;
        legacyWorktreeBatch = [];
        return flushLegacyPaths(mapWorktreeBatch, paths);
    };
    // Staged index state is compact in --raw form (object ids only) and starts immediately.
    const stagedFingerprint = !params.summaryOnly
        ? hashGitOutput(params.repoRoot, ['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-ext-diff', '--no-textconv',
            params.headHash || EMPTY_TREE_OID], spawnGit)
        : undefined;
    stagedFingerprint?.catch(() => undefined);
    const status = runGitCommand(params.repoRoot, [
        'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', ], spawnGit);
    const changes: GitChange[] = [];
    const groupCounts: GitStatusGroupCounts = { conflicted: 0, staged: 0, unstaged: 0, untracked: 0 };
    let branch = 'HEAD';
    let ahead = 0;
    let behind = 0;
    let totalChanges = 0;
    let pendingOldPath: GitChange | null | undefined;
    try { for await (const token of porcelainStatusRecords(status.stdout, chunk => structureHash.update(chunk))) {
            if (!token)
                continue;
            if (pendingOldPath !== undefined) { if (pendingOldPath)
                    pendingOldPath.oldPath = token;
                pendingOldPath = undefined;
                continue;
            }
            if (token.startsWith('## ')) { const header = token.slice(3);
                if (header.startsWith('No commits yet on '))
                    branch = header.slice(18); else if (header.startsWith('Initial commit on '))
                    branch = header.slice(18); else
                    branch = header.split('...')[0];
                ahead = Number(header.match(/ahead (\d+)/)?.[1] || 0);
                behind = Number(header.match(/behind (\d+)/)?.[1] || 0);
                continue;
            }
            const change = parseChange(token);
            if (!change)
                continue;
            if (change.conflicted)
                groupCounts.conflicted++; else if (change.untracked)
                groupCounts.untracked++; else {
                // A mixed file belongs to both groups and is still one totalChanges entry.
                if (change.staged)
                    groupCounts.staged++;
                if (change.unstaged)
                    groupCounts.unstaged++;
            }
            if (!params.summaryOnly && needsWorktreeFingerprint(change)) { const flush = queueFingerprint(change);
                if (flush)
                    await flush;
            }
            let materialized: GitChange | undefined;
            if (totalChanges >= offset && changes.length < limit) { materialized = change;
                changes.push(change);
            }
            totalChanges++;
            if (change.index === 'R' || change.index === 'C' || change.workingTree === 'R') {
                pendingOldPath = materialized || null;
            }
        }
        await status.completion;
        if (!params.summaryOnly) { if (fingerprintProvider) { await flushFingerprint();
                await finishFingerprint();
            } else
                await flushLegacy();
        }
    } catch (error) { status.cancel();
        throw error;
    }
    const structureRevision = structureHash.digest('hex');
    const hasMore = offset + changes.length < totalChanges;
    const base = { repoRoot: params.repoRoot, branch, headHash: params.headHash, ahead, behind,
        operation: params.operation, changes, structureRevision, totalChanges, hasMore, groupCounts, };
    let revision = '';
    let latestContext: StatusContextState | undefined;
    if (!params.summaryOnly) {
        const [stagedDiffHash, verifiedStructureRevision, reloadedContext] = await Promise.all([
            stagedFingerprint!, readVerifiedStructureRevision(params.repoRoot, params.headHash, params.operation, spawnGit),
            params.reloadContext ? params.reloadContext() : Promise.resolve(undefined), ]);
        latestContext = reloadedContext;
        if (verifiedStructureRevision !== structureRevision
            || (reloadedContext && (reloadedContext.headHash !== params.headHash || reloadedContext.operation !== params.operation))) {
            throw statusChangedError(reloadedContext);
        }
        revision = createHash('sha256').update(JSON.stringify({ version: 3, structureRevision, stagedDiffHash,
            worktreeFingerprint: worktreeHash.digest('hex'), })).digest('hex');
    }
    return { result: { snapshot: { ...base, revision }, page: { offset, limit, totalChanges, hasMore } }, latestContext };
}
/**
 * Prevents mixed snapshots: every full attempt verifies status again after the
 * content fingerprints complete. HEAD/operation is re-read in parallel with
 * that verification. One changed attempt is retried with fresh context; a
 * second change is surfaced explicitly.
 */
export async function streamGitStatusPage(params: StreamGitStatusPageParams): Promise<GitStatusPageResult> {
    let current = params;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const { result, latestContext } = await scanGitStatusPageAttempt(current);
            if (!current.summaryOnly && current.reloadContext) {
                const latest = latestContext ?? await current.reloadContext();
                if (latest.headHash !== current.headHash || latest.operation !== current.operation)
                    throw statusChangedError(latest);
            }
            return result;
        } catch (error: any) {
            if (error?.code !== 'GIT_STATUS_CHANGED' || attempt === 1 || !current.reloadContext)
                throw error;
            const latest: StatusContextState = error?.latestContext ?? await current.reloadContext();
            current = { ...current, ...latest };
        }
    }
    throw statusChangedError();
}
