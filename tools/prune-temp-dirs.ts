#!/usr/bin/env node
/**
 * 清理临时目录：只保留最近 N 个子目录（默认 100），更早的递归删除。
 *
 * 用途：`.temp/` 这类本地临时目录（已 gitignore）会随测试/性能脚本不断累积，
 * 需要一个可重复执行、默认不删任何东西的收敛工具。
 *
 * 安全约定：
 * - 默认 dry-run，只打印将被删除的目录；必须显式 `--apply` 才会删除。
 * - 永远跳过 `.git`（仓库元数据）与普通文件（只处理目录）。
 * - 排序依据目录 mtime（最近修改的在最前），保留前 N 个。
 *
 * 用法：
 *   pnpm --dir electron exec tsx ../tools/prune-temp-dirs.ts                       # 检查 ./.temp，保留 100 个
 *   pnpm --dir electron exec tsx ../tools/prune-temp-dirs.ts --apply               # 实际删除超出部分
 *   pnpm --dir electron exec tsx ../tools/prune-temp-dirs.ts --dir .temp --keep 20 --apply
 */
import { promises as fs } from 'node:fs';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
const PROTECTED_NAMES = new Set(['.git']);
interface Options { dir: string; keep: number; apply: boolean }
interface Candidate { name: string; fullPath: string; mtimeMs: number }
function parseArgs(argv: string[]): Options { const options: Options = { dir: '.temp', keep: 100, apply: false };
    for (let index = 0; index < argv.length; index += 1) { const arg = argv[index];
        if (arg === '--apply') { options.apply = true;
        } else if (arg === '--dir') { options.dir = argv[index + 1] ?? options.dir;
            index += 1;
        } else if (arg === '--keep') { options.keep = Number.parseInt(argv[index + 1] ?? '', 10);
            index += 1;
        } else if (arg === '--help' || arg === '-h') {
            console.log('用法：pnpm --dir electron exec tsx ../tools/prune-temp-dirs.ts [--dir .temp] [--keep 100] [--apply]');
            process.exit(0);
        } else {
            console.error(`未知参数：${arg}`);
            process.exit(2);
        }
    }
    if (!Number.isFinite(options.keep) || options.keep < 1) { console.error('--keep 必须是正整数');
        process.exit(2);
    }
    return options;
}
async function main() { const options = parseArgs(process.argv.slice(2));
    const target = path.resolve(options.dir);
    let entries: Dirent[];
    try { entries = await fs.readdir(target, { withFileTypes: true });
    } catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            console.log(`[prune-temp] 目录不存在：${target}（无需处理）`);
            return;
        }
        throw error;
    }
    const directories: Candidate[] = [];
    for (const entry of entries) { if (!entry.isDirectory() || PROTECTED_NAMES.has(entry.name))
            continue;
        const fullPath = path.join(target, entry.name);
        const stat = await fs.stat(fullPath);
        directories.push({ name: entry.name, fullPath, mtimeMs: stat.mtimeMs });
    }
    directories.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const excess = directories.slice(options.keep);
    console.log(`[prune-temp] dir=${target} totalDirs=${directories.length} keep=${options.keep} `
        + `remove=${excess.length} mode=${options.apply ? 'apply' : 'dry-run'}`);
    for (const item of excess) {
        console.log(`  - ${item.name}  (mtime=${new Date(item.mtimeMs).toISOString()})`);
    }
    if (!options.apply || excess.length === 0) { if (!options.apply && excess.length > 0) {
            console.log('未删除任何内容；确认无误后加 --apply 执行。');
        }
        return;
    }
    for (const item of excess) { await fs.rm(item.fullPath, { recursive: true, force: true });
        console.log(`  deleted: ${item.name}`);
    }
    console.log(`[prune-temp] 已删除 ${excess.length} 个目录，保留最近 ${options.keep} 个。`);
}
main().catch((error) => { console.error('[prune-temp] 失败：', error);
    process.exitCode = 1;
});
