import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { readGitDirHead } from '@/services/GitHeadReader.js';

const HASH_OBJECT_BATCH_SIZE = 4096;
const STAT_CONCURRENCY = 32;
const NODE_HASH_CONCURRENCY = 24;
const MAX_CACHE_ENTRIES = 50_000;

export function absoluteWorktreePath(repoRoot: string, relativePath: string): string {
    return path.join(repoRoot, ...relativePath.split('/'));
}

/**
 * Content token for one worktree path: symlinks keep their target, missing
 * paths a sentinel, regular files a content digest. Deterministic per state.
 */
export async function hashWorktreePath(repoRoot: string, relativePath: string): Promise<string> {
    const target = absoluteWorktreePath(repoRoot, relativePath);
    let stat;
    try { stat = await fs.lstat(target); } catch (error: any) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
            return 'missing';
        throw error;
    }
    if (stat.isSymbolicLink())
        return `symlink:${await fs.readlink(target)}`;
    if (stat.isDirectory())
        return 'directory';
    if (!stat.isFile())
        return `other:${stat.mode}:${stat.size}`;
    const hash = createHash('sha256');
    try { for await (const chunk of createReadStream(target))
            hash.update(chunk);
        return hash.digest('hex');
    } catch (error: any) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
            return 'missing';
        throw error;
    }
}

/** Submodule gitlinks stay directories; their checked-out HEAD commit is the content that moves. */
async function submoduleToken(directory: string): Promise<string | undefined> {
    try { const dotGit = await fs.lstat(path.join(directory, '.git'));
        let gitDir: string;
        if (dotGit.isDirectory())
            gitDir = path.join(directory, '.git');
        else if (dotGit.isFile()) { const content = (await fs.readFile(path.join(directory, '.git'), 'utf8')).trim();
            if (!content.startsWith('gitdir:'))
                return undefined;
            gitDir = path.resolve(directory, content.slice(7).trim());
        } else
            return undefined;
        const head = await readGitDirHead(gitDir);
        return head.resolved ? `gitlink:${head.hash || 'unborn'}` : undefined;
    } catch { return undefined;
    }
}
export async function mapWorktreeBatch(repoRoot: string, paths: readonly string[]): Promise<readonly string[]> {
    const tokens = new Array<string>(paths.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(NODE_HASH_CONCURRENCY, paths.length) }, async () => {
        while (next < paths.length) { const index = next++;
            tokens[index] = await hashWorktreePath(repoRoot, paths[index]);
        }
    });
    await Promise.all(workers);
    return tokens;
}

function hashBlobsWithGit(repoRoot: string, paths: readonly string[]): Promise<readonly string[]> {
    return new Promise((resolve, reject) => { const child = spawn('git', ['-C', repoRoot, 'hash-object', '--stdin-paths'], {
            stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', }, });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let stderrBytes = 0;
        child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => { stderrBytes += chunk.length;
            if (stderrBytes <= 16 * 1024)
                stderr.push(chunk);
        });
        child.once('error', reject);
        child.once('close', (code: number | null) => { if (code === 0) { const hashes = Buffer.concat(stdout).toString('utf8').split('\n').filter(Boolean);
                resolve(hashes);
                return;
            }
            const error = new Error(Buffer.concat(stderr).toString('utf8').trim() || `git hash-object exited with code ${code}`) as Error & { code?: string;
            };
            error.code = 'GIT_HASH_OBJECT_FAILED';
            reject(error);
        });
        // git exits early on a vanished path and closes stdin; ignore the resulting EPIPE.
        child.stdin.on('error', () => undefined);
        child.stdin.end(`${paths.join('\n')}\n`, 'utf8');
    });
}

/**
 * Incremental worktree fingerprint provider. lstat metadata is the cheap change
 * detector; only files whose stat key changed are re-hashed in one native
 * `git hash-object --stdin-paths` batch instead of streaming full binary diffs.
 */
export class GitWorktreeFingerprint {
    private readonly cache = new Map<string, { statKey: string;
        token: string;
    }>();
    constructor(private readonly repoRoot: string, private readonly hashBlobs: (repoRoot: string, paths: readonly string[]) => Promise<readonly string[]> = hashBlobsWithGit) { }
    async fingerprint(paths: readonly string[]): Promise<readonly string[]> {
        const tokens = new Array<string>(paths.length);
        const misses: Array<{ path: string;
            index: number;
            statKey: string;
            mode: string;
        }> = [];
        let next = 0;
        const workers = Array.from({ length: Math.min(STAT_CONCURRENCY, paths.length) }, async () => {
            while (next < paths.length) { const index = next++;
                const relativePath = paths[index];
                const target = absoluteWorktreePath(this.repoRoot, relativePath);
                let stat;
                try { stat = await fs.lstat(target, { bigint: true });
                } catch (error: any) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') { tokens[index] = 'missing';
                        continue;
                    }
                    throw error;
                }
                if (stat.isSymbolicLink()) { tokens[index] = `symlink:${await fs.readlink(target)}`;
                    continue;
                }
                if (stat.isDirectory()) { tokens[index] = await submoduleToken(target) || 'directory';
                    continue;
                }
                if (!stat.isFile()) { tokens[index] = `other:${stat.mode}:${stat.size}`;
                    continue;
                }
                const mode = Number(stat.mode).toString(8);
                const statKey = `${mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
                const cached = this.cache.get(relativePath);
                if (cached && cached.statKey === statKey) { tokens[index] = cached.token;
                    this.cache.delete(relativePath);
                    this.cache.set(relativePath, cached);
                    continue;
                }
                misses.push({ path: relativePath, index, statKey, mode });
            }
        });
        await Promise.all(workers);
        const newlinePaths = misses.filter(entry => /[\r\n]/.test(entry.path));
        const batchable = misses.filter(entry => !/[\r\n]/.test(entry.path));
        for (let start = 0; start < batchable.length; start += HASH_OBJECT_BATCH_SIZE) {
            const batch = batchable.slice(start, start + HASH_OBJECT_BATCH_SIZE);
            let hashes: readonly string[] | undefined;
            try { hashes = await this.hashBlobs(this.repoRoot, batch.map(entry => entry.path));
            } catch { hashes = undefined;
            }
            if (hashes && hashes.length === batch.length) { for (let offset = 0; offset < batch.length; offset++) { const entry = batch[offset];
                    const token = `blob:${entry.mode}:${hashes[offset]}`;
                    tokens[entry.index] = token;
                    this.store(entry.path, entry.statKey, token);
                }
            } else { const fallback = await mapWorktreeBatch(this.repoRoot, batch.map(entry => entry.path));
                for (let offset = 0; offset < batch.length; offset++) { const entry = batch[offset];
                    tokens[entry.index] = fallback[offset];
                    this.store(entry.path, entry.statKey, fallback[offset]);
                }
            }
        }
        if (newlinePaths.length) { const fallback = await mapWorktreeBatch(this.repoRoot, newlinePaths.map(entry => entry.path));
            for (let offset = 0; offset < newlinePaths.length; offset++) { const entry = newlinePaths[offset];
                tokens[entry.index] = fallback[offset];
                this.store(entry.path, entry.statKey, fallback[offset]);
            }
        }
        return tokens;
    }
    clear(): void { this.cache.clear();
    }
    private store(pathKey: string, statKey: string, token: string): void { if (this.cache.size >= MAX_CACHE_ENTRIES && !this.cache.has(pathKey)) { const oldest = this.cache.keys().next().value;
            if (oldest !== undefined)
                this.cache.delete(oldest);
        }
        this.cache.set(pathKey, { statKey, token });
    }
}
