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
 *
 * 安全约定：目标目录必须已有完整基座（可执行文件存在），否则拒绝部署；
 * 确认是空目录/特殊场景时用 --force。默认只复制、不做删除。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');

const EXE_NAMES = ['DeepSeek IDE Agent.exe', 'DeepSeek IDE Agent'];
const LAYER_ORDER = ['static', 'app'];

function parseArgs(argv) {
    const options = { target: null, layer: 'app', dryRun: false, verify: false, force: false };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--target') {
            options.target = argv[index + 1];
            index += 1;
        } else if (arg === '--layer') {
            options.layer = argv[index + 1];
            index += 1;
        } else if (arg === '--dry-run') {
            options.dryRun = true;
        } else if (arg === '--verify') {
            options.verify = true;
        } else if (arg === '--force') {
            options.force = true;
        } else if (arg === '--help' || arg === '-h') {
            console.log('用法：node scripts/deploy-layers.mjs --target <安装目录> [--layer static|app|all] [--dry-run] [--verify] [--force]');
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

async function fileSize(target) {
    try {
        const stat = await fs.stat(target);
        return stat.isDirectory() ? null : stat.size;
    } catch {
        return null;
    }
}

/** 条目实际字节数：目录递归求和，用于汇总「实际写入体积」。 */
async function entrySize(target) {
    const stat = await fs.stat(target);
    if (!stat.isDirectory()) return stat.size;
    const entries = await fs.readdir(target, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) total += await entrySize(path.join(target, entry.name));
    return total;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const target = path.resolve(options.target);
    const layersDir = path.join(ELECTRON_ROOT, 'release', 'layers');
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
        `[deploy-layers] target=${target} layers=${layers.join(',')} `
        + `mode=${options.dryRun ? 'dry-run' : 'apply'}${options.verify ? ' +verify' : ''}`,
    );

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

            if (options.dryRun) {
                console.log(`  [dry] ${layer}: ${entry}`);
                continue;
            }

            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.cp(source, destination, { recursive: true, force: true });
            totalFiles += 1;
            totalBytes += await entrySize(destination);
            console.log(`  copied ${layer}: ${entry}`);

            if (options.verify) {
                const sourceSize = await fileSize(source);
                const destinationSize = await fileSize(destination);
                if (sourceSize !== null && destinationSize !== null && sourceSize !== destinationSize) {
                    throw new Error(`校验失败：${entry} 源 ${sourceSize}B ≠ 目标 ${destinationSize}B`);
                }
            }
        }
    }

    if (options.dryRun) {
        console.log('[deploy-layers] dry-run 结束，未写入任何文件。');
        return;
    }
    console.log(
        `[deploy-layers] 完成：${layers.join(' + ')}，顶层条目 ${totalFiles} 个，写入 ${formatBytes(totalBytes)}。`
        + '（目录型条目按顶层计，实际文件数见 manifest.json）',
    );
}

main().catch((error) => {
    console.error('[deploy-layers] 失败：', error.message || error);
    process.exitCode = 1;
});