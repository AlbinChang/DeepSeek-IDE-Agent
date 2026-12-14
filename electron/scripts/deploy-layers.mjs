#!/usr/bin/env node
/**
 * 分层部署：把 release/layers/<layer> 覆盖到生产安装目录。
 *
 * 首次部署：static（模型/外部二进制/原生模块/TS 标准库）+ app（代码）
 * 后续代码更新：只部署 app
 *
 * 用法：
 *   node scripts/deploy-layers.mjs --target "D:\\app" --layer app
 *   node scripts/deploy-layers.mjs --target "D:\\app" --layer all --verify
 *   node scripts/deploy-layers.mjs --target "D:\\app" --layer static --dry-run
 *   node scripts/deploy-layers.mjs --target "D:\\app" --layer app --prune --verify
 *   node scripts/deploy-layers.mjs --target "D:\\app" --layer app \\
 *       --layers-dir release/layers-archive/2026-12-14T10-00-00   # 回滚到旧层
 *
 * 安全约定：目标目录必须已有完整基座（可执行文件存在），否则拒绝部署；
 * 确认是空目录/特殊场景时用 --force。默认只复制、不删除（--prune 才镜像删除）。
 * 目标文件被运行中的应用占用时直接失败并提示先退出应用。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');

const EXE_NAMES = ['DeepSeek IDE Agent.exe', 'DeepSeek IDE Agent'];
const LAYER_ORDER = ['static', 'app'];
const DEFAULT_LAYERS_DIR = path.join(ELECTRON_ROOT, 'release', 'layers');

function parseArgs(argv) {
    const options = {
        target: null,
        layer: 'app',
        layersDir: null,
        dryRun: false,
        verify: false,
        prune: false,
        force: false,
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--target') {
            options.target = argv[index + 1];
            index += 1;
        } else if (arg === '--layer') {
            options.layer = argv[index + 1];
            index += 1;
        } else if (arg === '--layers-dir') {
            options.layersDir = argv[index + 1];
            index += 1;
        } else if (arg === '--dry-run') {
            options.dryRun = true;
        } else if (arg === '--verify') {
            options.verify = true;
        } else if (arg === '--prune') {
            options.prune = true;
        } else if (arg === '--force') {
            options.force = true;
        } else if (arg === '--help' || arg === '-h') {
            console.log(
                '用法：node scripts/deploy-layers.mjs --target <安装目录> '
                + '[--layer static|app|all] [--layers-dir <层目录>] [--dry-run] [--verify] [--prune] [--force]',
            );
            process.exit(0);
        } else {
            console.error(`未知参数：${arg}`);
            process.exit(2);
        }
    }
    if (!options.target) {
        console.error('必须指定 --target <生产安装目录>');
        process.exit(2);
    }
    if (options.layer !== 'all' && !LAYER_ORDER.includes(options.layer)) {
        console.error(`--layer 只支持 ${LAYER_ORDER.join(' | ')} | all`);
        process.exit(2);
    }
    return options;
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** 递归收集条目下的文件 → 相对路径到字节数的映射；单文件条目视为根文件。 */
async function collectFiles(target, base = target, acc = new Map()) {
    const stat = await fs.stat(target);
    if (!stat.isDirectory()) {
        acc.set(path.relative(base, target).replace(/\\/g, '/') || path.basename(target), stat.size);
        return acc;
    }
    const entries = await fs.readdir(target, { withFileTypes: true });
    for (const entry of entries) await collectFiles(path.join(target, entry.name), base, acc);
    return acc;
}

function sumBytes(files) {
    let total = 0;
    for (const size of files.values()) total += size;
    return total;
}

/** 运行中的应用会独占 app.asar 与原生模块；写入前先探测，把 EBUSY 变成可操作的提示。 */
async function assertWritable(destination) {
    const stat = await fs.stat(destination).catch(() => null);
    if (!stat || stat.isDirectory()) return;
    try {
        const handle = await fs.open(destination, 'r+');
        await handle.close();
    } catch (error) {
        if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
            throw new Error(
                `目标文件不可写：${destination}\n`
                + '  通常是 DeepSeek IDE Agent 仍在运行（含托盘/子进程），请完全退出后重试；'
                + '若确认应用已退出，请检查该文件是否为只读或被安全软件锁定。',
            );
        }
        throw error;
    }
}

/** 逐文件比对大小：只比对顶层文件会漏掉 workers/config/three 这些目录型条目。 */
async function verifyEntry(source, destination, entry) {
    const expected = await collectFiles(source);
    const actual = await collectFiles(destination).catch(() => new Map());
    const problems = [];
    for (const [relative, size] of expected) {
        const copied = actual.get(relative);
        if (copied === undefined) problems.push(`${relative} 缺失`);
        else if (copied !== size) problems.push(`${relative} 大小 ${copied}B ≠ ${size}B`);
    }
    if (problems.length > 0) {
        const preview = problems.slice(0, 5).join('；');
        throw new Error(`校验失败（${entry}）：${preview}${problems.length > 5 ? ` 等 ${problems.length} 项` : ''}`);
    }
    return expected;
}

/** --prune：镜像删除目标里已被源层移除的文件（只作用于本层条目内部）。 */
async function pruneEntry(source, destination) {
    const expected = await collectFiles(source);
    const existing = await collectFiles(destination);
    const removed = [];
    for (const relative of existing.keys()) {
        if (expected.has(relative)) continue;
        await fs.rm(path.join(destination, relative), { force: true });
        removed.push(relative);
    }
    return removed;
}

/** 层内容必须与清单一致：半拷贝/手工改过的层目录会在这里被拦住。 */
function assertLayerMatchesManifest(files, entry, expected) {
    if (!expected || typeof expected.files !== 'number' || typeof expected.bytes !== 'number') return;
    const bytes = sumBytes(files);
    if (files.size !== expected.files || bytes !== expected.bytes) {
        throw new Error(
            `层内容与清单不一致（${entry}）：清单 ${expected.files} 个文件/${expected.bytes}B，`
            + `实际 ${files.size} 个文件/${bytes}B。请重新执行 node scripts/pack-layers.mjs。`,
        );
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const target = path.resolve(options.target);
    const layersDir = options.layersDir
        ? path.resolve(ELECTRON_ROOT, options.layersDir)
        : DEFAULT_LAYERS_DIR;
    const manifestPath = path.join(layersDir, 'manifest.json');

    const manifestRaw = await fs.readFile(manifestPath, 'utf8').catch(() => null);
    if (!manifestRaw) {
        throw new Error(`未找到层清单：${manifestPath}（先运行 node scripts/pack-layers.mjs）`);
    }
    const manifest = JSON.parse(manifestRaw);

    const targetStat = await fs.stat(target).catch(() => null);
    if (!targetStat?.isDirectory()) {
        throw new Error(`目标目录不存在：${target}`);
    }

    if (!options.force) {
        const hasBase = await Promise.all(EXE_NAMES.map((name) => fs.access(path.join(target, name)).then(() => true, () => false)));
        if (!hasBase.some(Boolean)) {
            throw new Error(
                `目标目录缺少可执行文件（${EXE_NAMES.join(' / ')}），疑似不是完整安装目录。确认无误可加 --force。`,
            );
        }
    }

    const layers = options.layer === 'all' ? LAYER_ORDER : [options.layer];
    console.log(
        `[deploy-layers] target=${target} layers=${layers.join(',')} layersDir=${layersDir} `
        + `mode=${options.dryRun ? 'dry-run' : 'apply'}`
        + `${options.verify ? ' +verify' : ''}${options.prune ? ' +prune' : ''}`,
    );
    if (manifest.generatedAt) {
        console.log(`[deploy-layers] 层清单生成时间：${manifest.generatedAt}`);
    }

    let totalBytes = 0;
    let totalFiles = 0;
    for (const layer of layers) {
        const info = manifest.layers[layer];
        if (!info) throw new Error(`清单中缺少层：${layer}`);

        for (const entry of info.entries) {
            // 清单可能被构建产物污染：拒绝绝对路径与 `..`，并确认源/目标都落在各自根目录内。
            const normalizedEntry = String(entry).replace(/\\/g, '/');
            if (path.isAbsolute(normalizedEntry) || normalizedEntry.split('/').includes('..')) {
                throw new Error(`清单条目非法（绝对路径或含 ..）：${entry}`);
            }
            const source = path.join(layersDir, layer, entry);
            const destination = path.join(target, entry);
            const sourceRoot = `${path.resolve(layersDir, layer)}${path.sep}`;
            const targetRoot = `${path.resolve(target)}${path.sep}`;
            if (!path.resolve(source).startsWith(sourceRoot) || !path.resolve(destination).startsWith(targetRoot)) {
                throw new Error(`清单条目越界：${entry}`);
            }
            const sourceFiles = await collectFiles(source).catch(() => null);
            if (!sourceFiles) {
                throw new Error(
                    `层目录缺少条目：${source}\n`
                    + '  层目录与 manifest.json 不同源，请重新执行 node scripts/pack-layers.mjs。',
                );
            }
            const entryBytes = sumBytes(sourceFiles);
            assertLayerMatchesManifest(sourceFiles, entry, info.entriesDetail?.[entry]);

            if (options.dryRun) {
                console.log(`  [dry] ${layer}: ${entry}  ${sourceFiles.size} 个文件 · ${formatBytes(entryBytes)}`);
                totalBytes += entryBytes;
                totalFiles += sourceFiles.size;
                continue;
            }

            await assertWritable(destination);
            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.cp(source, destination, { recursive: true, force: true });
            console.log(`  copied ${layer}: ${entry}  ${sourceFiles.size} 个文件 · ${formatBytes(entryBytes)}`);
            totalBytes += entryBytes;
            totalFiles += sourceFiles.size;

            if (options.prune) {
                const removed = await pruneEntry(source, destination);
                if (removed.length > 0) {
                    console.log(`  pruned ${layer}: ${entry}  ${removed.length} 个源层已不存在的文件`);
                }
            }

            if (options.verify) {
                await verifyEntry(source, destination, entry);
            }
        }
    }

    if (options.dryRun) {
        console.log(
            `[deploy-layers] dry-run 结束，未写入任何文件：${layers.join(' + ')} `
            + `${totalFiles} 个文件 · ${formatBytes(totalBytes)}。`,
        );
        return;
    }
    console.log(
        `[deploy-layers] 完成：${layers.join(' + ')}，${totalFiles} 个文件，写入 ${formatBytes(totalBytes)}`
        + `${options.verify ? '，逐文件校验通过' : ''}。`,
    );
}

main().catch((error) => {
    console.error('[deploy-layers] 失败：', error.message || error);
    process.exitCode = 1;
});