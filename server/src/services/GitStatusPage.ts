import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type {
    GitChange,
    GitOperation,
    GitStatusGroupCounts,
    GitStatusPageResult,
} from '@/types/git.js';

const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const UNTRACKED_BATCH_SIZE = 100;
const UNTRACKED_HASH_CONCURRENCY = 24;
const YIELD_RECORD_INTERVAL = 1000;
const MAX_STDERR_BYTES = 64 * 1024;
const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export type GitSpawn = typeof spawn;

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
    /** Test hook for untracked IO; hashes correspond one-to-one with paths in input order. */
    hashUntrackedBatch?: (repoRoot: string, paths: readonly string[]) => Promise<readonly string[]>;
    /** Re-reads HEAD/operation after the scan and supplies fresh state for the single retry. */
    reloadContext?: () => Promise<{ headHash: string | null; operation: GitOperation }>;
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

function runGitCommand(
    repoRoot: string,
    args: string[],
    spawnGit: GitSpawn,
): GitCommandResult {
    const child = spawnGit('git', ['-C', repoRoot, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    const stderr: Buffer[] = [];
    let retainedStderr = 0;
    let stderrTruncated = false;
    child.stderr.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = MAX_STDERR_BYTES - retainedStderr;
        if (remaining > 0) {
            const retained = buffer.subarray(0, remaining);
            stderr.push(retained);
            retainedStderr += retained.length;
        }
        if (buffer.length > remaining) stderrTruncated = true;
    });
    let closed = false;
    let settled = false;
    const completion = new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        child.once('error', fail);
        child.once('close', code => {
            closed = true;
            if (settled) return;
            if (code === 0) {
                settled = true;
                resolve();
                return;
            }
            let detail = Buffer.concat(stderr).toString('utf8').trim();
            if (stderrTruncated) detail += '\n[stderr truncated to 64 KiB]';
            fail(commandError(detail || `git exited with code ${code}`));
        });
    });
    // Attach a rejection handler immediately; stdout errors are re-thrown by its iterator.
    completion.catch(() => undefined);
    return {
        stdout: child.stdout,
        stderr: child.stderr,
        completion,
        cancel: () => {
            if (!closed && !child.killed) child.kill();
        },
    };
}

/**
 * Incrementally decodes NUL-delimited porcelain records. Buffer fragments are
 * retained only for the current record, so split UTF-8 sequences are safe.
 */
export async function* porcelainStatusRecords(
    input: Readable,
    onChunk?: (chunk: Buffer) => void,
): AsyncGenerator<string> {
    let fragments: Buffer[] = [];
    let recordsSinceYield = 0;
    for await (const value of input) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        onChunk?.(chunk);
        let start = 0;
        for (;;) {
            const separator = chunk.indexOf(0, start);
            if (separator < 0) break;
            fragments.push(chunk.subarray(start, separator));
            yield Buffer.concat(fragments).toString('utf8');
            fragments = [];
            start = separator + 1;
            if (++recordsSinceYield >= YIELD_RECORD_INTERVAL) {
                recordsSinceYield = 0;
                await new Promise<void>(resolve => setImmediate(resolve));
            }
        }
        if (start < chunk.length) fragments.push(chunk.subarray(start));
    }
    if (fragments.some(fragment => fragment.length > 0)) {
        yield Buffer.concat(fragments).toString('utf8');
    }
}

function pageBounds(offset?: number, limit?: number, materializeAll = false) {
    const parsedOffset = Number(offset);
    const parsedLimit = Number(limit);
    return {
        offset: offset === undefined || !Number.isFinite(parsedOffset)
            ? 0
            : Math.max(0, Math.floor(parsedOffset)),
        limit: materializeAll
            ? Number.MAX_SAFE_INTEGER
            : limit === undefined || !Number.isFinite(parsedLimit)
                ? 200
                : Math.min(1000, Math.max(1, Math.floor(parsedLimit))),
    };
}

function parseChange(token: string): GitChange | undefined {
    if (token.length < 4) return undefined;
    const index = token[0];
    const workingTree = token[1];
    const code = `${index}${workingTree}`;
    const untracked = code === '??';
    const conflicted = CONFLICT_CODES.has(code);
    return {
        path: token.slice(3),
        index,
        workingTree,
        staged: !untracked && !conflicted && index !== ' ' && index !== '?',
        unstaged: !untracked && workingTree !== ' ' && workingTree !== '?',
        untracked,
        conflicted,
    };
}

async function hashFile(repoRoot: string, relativePath: string): Promise<string> {
    const target = path.join(repoRoot, ...relativePath.split('/'));
    let stat;
    try {
        stat = await fs.lstat(target);
    } catch (error: any) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing';
        throw error;
    }
    if (stat.isSymbolicLink()) return `symlink:${await fs.readlink(target)}`;
    if (stat.isDirectory()) return 'directory';
    if (!stat.isFile()) return `other:${stat.mode}:${stat.size}`;

    const hash = createHash('sha256');
    try {
        for await (const chunk of createReadStream(target)) hash.update(chunk);
        return hash.digest('hex');
    } catch (error: any) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing';
        throw error;
    }
}

async function mapUntrackedBatch(
    repoRoot: string,
    paths: readonly string[],
): Promise<readonly string[]> {
    const hashes = new Array<string>(paths.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(UNTRACKED_HASH_CONCURRENCY, paths.length) }, async () => {
        while (next < paths.length) {
            const index = next++;
            hashes[index] = await hashFile(repoRoot, paths[index]);
        }
    });
    await Promise.all(workers);
    return hashes;
}

async function hashDiff(
    repoRoot: string,
    args: string[],
    spawnGit: GitSpawn,
): Promise<string> {
    const command = runGitCommand(repoRoot, args, spawnGit);
    const hash = createHash('sha256');
    try {
        for await (const chunk of command.stdout) hash.update(chunk);
        await command.completion;
        return hash.digest('hex');
    } catch (error) {
        command.cancel();
        throw error;
    }
}

function statusChangedError(): Error {
    return Object.assign(
        new Error('Git status changed while the snapshot was being assembled; retry with a fresh snapshot'),
        { code: 'GIT_STATUS_CHANGED' },
    );
}

function newStructureHash(headHash: string | null, operation: GitOperation) {
    return createHash('sha256')
        .update('git-status-structure-v2\0')
        .update(JSON.stringify({ headHash, operation }))
        .update('\0');
}

async function readVerifiedStructureRevision(
    repoRoot: string,
    headHash: string | null,
    operation: GitOperation,
    spawnGit: GitSpawn,
): Promise<string> {
    const command = runGitCommand(repoRoot, [
        'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all',
    ], spawnGit);
    const hash = newStructureHash(headHash, operation);
    try {
        for await (const _token of porcelainStatusRecords(command.stdout, chunk => hash.update(chunk))) {
            // Consuming the production parser applies bounded reads and periodic yields.
        }
        await command.completion;
        return hash.digest('hex');
    } catch (error) {
        command.cancel();
        throw error;
    }
}

/**
 * Single-pass production status scanner. Public calls retain only one requested
 * page and one untracked batch; all records still contribute to exact counts and
 * structureRevision. Full revisions additionally hash both Git diffs and all
 * untracked bytes without materializing contentState or whole files.
 */
async function scanGitStatusPageAttempt(
    params: StreamGitStatusPageParams,
): Promise<GitStatusPageResult> {
    const { offset, limit } = pageBounds(params.offset, params.limit, params.materializeAll);
    const spawnGit = params.spawnGit || spawn;
    const hashUntrackedBatch = params.hashUntrackedBatch || mapUntrackedBatch;
    const structureHash = newStructureHash(params.headHash, params.operation);

    const status = runGitCommand(params.repoRoot, [
        'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all',
    ], spawnGit);
    const changes: GitChange[] = [];
    const groupCounts: GitStatusGroupCounts = { conflicted: 0, staged: 0, unstaged: 0, untracked: 0 };
    const untrackedHash = createHash('sha256');
    let untrackedBatch: string[] = [];
    let branch = 'HEAD';
    let ahead = 0;
    let behind = 0;
    let totalChanges = 0;
    let pendingOldPath: GitChange | null | undefined;

    const flushUntracked = async () => {
        if (untrackedBatch.length === 0) return;
        const paths = untrackedBatch;
        untrackedBatch = [];
        const hashes = await hashUntrackedBatch(params.repoRoot, paths);
        if (hashes.length !== paths.length) throw new Error('Untracked hash batch returned an invalid result length');
        for (let index = 0; index < paths.length; index++) {
            untrackedHash.update(JSON.stringify([paths[index], hashes[index]]));
            untrackedHash.update('\0');
        }
    };

    try {
        for await (const token of porcelainStatusRecords(status.stdout, chunk => structureHash.update(chunk))) {
            if (!token) continue;
            if (pendingOldPath !== undefined) {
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
            const change = parseChange(token);
            if (!change) continue;
            if (change.conflicted) groupCounts.conflicted++;
            else if (change.untracked) groupCounts.untracked++;
            else {
                // A mixed file belongs to both groups and is still one totalChanges entry.
                if (change.staged) groupCounts.staged++;
                if (change.unstaged) groupCounts.unstaged++;
            }
            if (!params.summaryOnly && change.untracked) {
                untrackedBatch.push(change.path);
                if (untrackedBatch.length >= UNTRACKED_BATCH_SIZE) await flushUntracked();
            }
            let materialized: GitChange | undefined;
            if (totalChanges >= offset && changes.length < limit) {
                materialized = change;
                changes.push(change);
            }
            totalChanges++;
            if (change.index === 'R' || change.index === 'C' || change.workingTree === 'R') {
                pendingOldPath = materialized || null;
            }
        }
        await status.completion;
        await flushUntracked();
    } catch (error) {
        status.cancel();
        throw error;
    }
    const structureRevision = structureHash.digest('hex');
    const hasMore = offset + changes.length < totalChanges;
    const base = {
        repoRoot: params.repoRoot,
        branch,
        headHash: params.headHash,
        ahead,
        behind,
        operation: params.operation,
        changes,
        structureRevision,
        totalChanges,
        hasMore,
        groupCounts,
    };
    let revision = '';
    if (!params.summaryOnly) {
        const [stagedDiffHash, unstagedDiffHash] = await Promise.all([
            hashDiff(params.repoRoot, [
                'diff', '--cached', '--binary', '--full-index', '--no-color', params.headHash || EMPTY_TREE_OID,
            ], spawnGit),
            hashDiff(params.repoRoot, ['diff', '--binary', '--full-index', '--no-color'], spawnGit),
        ]);
        const verifiedStructureRevision = await readVerifiedStructureRevision(
            params.repoRoot,
            params.headHash,
            params.operation,
            spawnGit,
        );
        if (verifiedStructureRevision !== structureRevision) throw statusChangedError();
        revision = createHash('sha256').update(JSON.stringify({
            version: 2,
            structureRevision,
            stagedDiffHash,
            unstagedDiffHash,
            untrackedHash: untrackedHash.digest('hex'),
        })).digest('hex');
    }
    return {
        snapshot: { ...base, revision },
        page: { offset, limit, totalChanges, hasMore },
    };
}

/**
 * Prevents mixed snapshots: every full attempt verifies status again after both
 * diff processes finish. Production also re-reads HEAD/operation. One changed
 * attempt is retried with fresh context; a second change is surfaced explicitly.
 */
export async function streamGitStatusPage(
    params: StreamGitStatusPageParams,
): Promise<GitStatusPageResult> {
    let current = params;
    for (let attempt = 0; attempt < 2; attempt++) {
        let latest: { headHash: string | null; operation: GitOperation } | undefined;
        try {
            const result = await scanGitStatusPageAttempt(current);
            if (!current.summaryOnly && current.reloadContext) {
                latest = await current.reloadContext();
                if (latest.headHash !== current.headHash || latest.operation !== current.operation) {
                    throw statusChangedError();
                }
            }
            return result;
        } catch (error: any) {
            if (error?.code !== 'GIT_STATUS_CHANGED' || attempt === 1 || !current.reloadContext) throw error;
            current = { ...current, ...(latest || await current.reloadContext()) };
        }
    }
    throw statusChangedError();
}
