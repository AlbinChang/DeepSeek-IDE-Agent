import { promises as fs } from 'node:fs';
import path from 'node:path';
const HASH_PATTERN = /^[0-9a-fA-F]{40,64}$/;
export type GitDirHead = { resolved: true;
    hash: string | null;
} | { resolved: false;
};
/**
 * Resolves HEAD for the common loose/packed ref layout without spawning git.
 * `resolved: false` means the ref store is not understood (symref chains,
 * reftable, unreadable files) and callers should fall back to `git rev-parse`.
 */
export async function readGitDirHead(gitDir: string): Promise<GitDirHead> {
    try { const head = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
        if (HASH_PATTERN.test(head))
            return { resolved: true, hash: head.toLowerCase() };
        if (!head.startsWith('ref:'))
            return { resolved: false };
        const refName = head.slice(4).trim();
        if (!refName || refName.includes('\0') || refName.includes('..'))
            return { resolved: false };
        const dirs = [gitDir];
        try { const common = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
            if (common)
                dirs.push(path.resolve(gitDir, common));
        } catch { /* not a linked worktree */ }
        const segments = refName.split('/');
        for (const dir of dirs) { try { const value = (await fs.readFile(path.join(dir, ...segments), 'utf8')).trim();
                if (HASH_PATTERN.test(value))
                    return { resolved: true, hash: value.toLowerCase() };
                if (value.startsWith('ref:'))
                    return { resolved: false };
            } catch (error: any) { if (error?.code !== 'ENOENT' && error?.code !== 'EISDIR' && error?.code !== 'ENOTDIR')
                    throw error;
            }
        }
        for (const dir of dirs) { try { const packed = await fs.readFile(path.join(dir, 'packed-refs'), 'utf8');
                const suffix = ` ${refName}`;
                for (const line of packed.split('\n')) { if (!line || line[0] === '#' || line[0] === '^')
                        continue;
                    const space = line.indexOf(' ');
                    if (space > 0 && line.slice(space) === suffix) { const hash = line.slice(0, space);
                        if (HASH_PATTERN.test(hash))
                            return { resolved: true, hash: hash.toLowerCase() };
                    }
                }
            } catch (error: any) { if (error?.code !== 'ENOENT')
                    throw error;
            }
        }
        for (const dir of dirs) { try { await fs.access(path.join(dir, 'reftable'));
                return { resolved: false };
            } catch { /* no reftable store */ }
        }
        return { resolved: true, hash: null }; // Unborn branch: symbolic HEAD whose ref has not been created yet.
    } catch { return { resolved: false };
    }
}
