#!/usr/bin/env node
/**
 * 把 electron-builder 的完整产物拆成两层，供生产环境分层部署：
 *
 *   release/layers/static/   首次部署（模型、外部二进制、原生模块、TS 标准库）
 *   release/layers/app/      每次代码变更只替换这一层（asar、workers、config、three）
 *
 * 两层都保留包内相对路径（如 `resources/app.asar`），部署时直接覆盖到安装目录即可，
 * 运行时 `process.resourcesPath/*` 的解析路径完全不变。
 *
 * 用法：
 *   node scripts/pack-layers.mjs                 # 处理 release/win-unpacked
 *   node scripts/pack-layers.mjs --dir <packed>  # 指定其它完整产物目录
 *   node scripts/pack-layers.mjs --out <dir>     # 指定层输出目录
 *   node scripts/pack-layers.mjs --archive       # 重建前把上一版层存档到 layers-archive/<时间戳>
 *
 * 设计约束：构建产物每次都会被 electron-builder 全量重写，所以这里只做「提取 + 清单 +
 * 覆盖校验」，不改变主打包流程；一旦 resources 下出现未归类条目会直接失败，避免漏层。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');

/** 层定义（顺序即部署顺序）。路径相对完整产物根目录。 */
const LAYERS = {
    static: [
        'resources/docling-models',
        'resources/officecli',
        'resources/ripgrep',
        'resources/typescript-runtime',
        'resources/app.asar.unpacked',
    ],
    app: [
        'resources/app.asar',
        'resources/workers',
        'resources/config',
        'resources/three',
    ],
};

/**
 * 不属于任何层的「基座条目」：由 electron-builder / NSIS 生成，随整包或安装包更新，
 * 增量部署不碰它们（`--dir` 构建不含 elevate.exe，`dist` 构建才有）。
 */
const BASE_ENTRIES = [
    'resources/elevate.exe',
];

function readArg(name, fallback) {
    const index = process.argv.indexOf(name);
    if (index === -1) return fallback;
    return process.argv[index + 1] || fallback;
}

const unpackedDir = path.resolve(ELECTRON_ROOT, readArg('--dir', 'release/win-unpacked'));
const outputDir = path.resolve(ELECTRON_ROOT, readArg('--out', 'release/layers'));
const archiveDir = path.resolve(ELECTRON_ROOT, readArg('--archive-dir', 'release/layers-archive'));
const keepArchive = process.argv.includes('--archive');

async function entrySize(target) {
    const stat = await fs.lstat(target);
    if (!stat.isDirectory()) return stat.size;
    const entries = await fs.readdir(target, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) total += await entrySize(path.join(target, entry.name));
    return total;
}

async function countFiles(target) {
    const stat = await fs.lstat(target);
    if (!stat.isDirectory()) return 1;
    const entries = await fs.readdir(target, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) total += await countFiles(path.join(target, entry.name));
    return total;
}

async function assertExists(target, label) {
    try {
        await fs.access(target);
    } catch {
        throw new Error(`缺少${label}：${target}`);
    }
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

async function main() {
    const unpackedStat = await fs.stat(unpackedDir).catch(() => null);
    if (!unpackedStat?.isDirectory()) {
        throw new Error(`完整产物目录不存在：${unpackedDir}（先执行 electron-builder）`);
    }

    // 1. 每个层条目必须存在
    for (const [layer, entries] of Object.entries(LAYERS)) {
        for (const entry of entries) {
            await assertExists(path.join(unpackedDir, entry), `${layer} 层条目`);
        }
    }

    // 2. 覆盖校验：resources 下的每个条目都必须归属某一层或基座
    const resourcesDir = path.join(unpackedDir, 'resources');
    const actualEntries = await fs.readdir(resourcesDir);
    const toName = (entry) => entry.replace(/^resources[\\/]/, '').replace(/\\/g, '/');
    const covered = new Set(Object.values(LAYERS).flat().map(toName));
    const baseCovered = new Set(BASE_ENTRIES.map(toName));
    const missing = actualEntries.filter((name) => !covered.has(name) && !baseCovered.has(name));
    if (missing.length > 0) {
        throw new Error(
            'resources 下存在未归类条目，请在 scripts/pack-layers.mjs 的 LAYERS（或 BASE_ENTRIES，'
            + `仅限随基座更新的文件）中归类：${missing.join(', ')}`,
        );
    }
    const stale = Array.from(covered).filter((name) => !actualEntries.includes(name));
    if (stale.length > 0) {
        throw new Error(`LAYERS 中声明的条目在产物里不存在（配置已过期）：${stale.join(', ')}`);
    }

    // 3. 归档上一版层（可选）后重建输出目录并复制
    if (keepArchive) {
        const hasPrevious = await fs.stat(outputDir).then((stat) => stat.isDirectory(), () => false);
        if (hasPrevious) {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const archiveTarget = path.join(archiveDir, stamp);
            await fs.mkdir(archiveDir, { recursive: true });
            await fs.rename(outputDir, archiveTarget);
            console.log(`[pack-layers] 上一版层已存档：${archiveTarget}`);
        }
    }
    await fs.rm(outputDir, { recursive: true, force: true });
    const manifest = {
        generatedAt: new Date().toISOString(),
        source: unpackedDir,
        layers: {},
        base: {},
    };

    for (const [layer, entries] of Object.entries(LAYERS)) {
        const layerRoot = path.join(outputDir, layer);
        const detail = {};
        for (const entry of entries) {
            const source = path.join(unpackedDir, entry);
            const destination = path.join(layerRoot, entry);
            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.cp(source, destination, { recursive: true, force: true });
            detail[entry] = {
                bytes: await entrySize(destination),
                files: await countFiles(destination),
            };
        }
        manifest.layers[layer] = {
            entries,
            entriesDetail: detail,
            bytes: await entrySize(layerRoot),
            files: await countFiles(layerRoot),
        };
        console.log(
            `[pack-layers] ${layer}: ${manifest.layers[layer].files} 个文件 · ${formatBytes(manifest.layers[layer].bytes)}`,
        );
    }

    for (const entry of BASE_ENTRIES) {
        const target = path.join(unpackedDir, entry);
        const exists = await fs.stat(target).then(() => true, () => false);
        if (!exists) continue;
        manifest.base[entry] = { bytes: await entrySize(target), files: await countFiles(target) };
    }
    if (Object.keys(manifest.base).length > 0) {
        console.log(`[pack-layers] 基座条目（不参与分层）：${Object.keys(manifest.base).join(', ')}`);
    }

    const staticBytes = manifest.layers.static.bytes;
    const appBytes = manifest.layers.app.bytes;
    manifest.summary = {
        staticBytes,
        appBytes,
        totalBytes: staticBytes + appBytes,
        appShareOfTotal: appBytes / (staticBytes + appBytes),
    };
    await fs.writeFile(path.join(outputDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    console.log(`[pack-layers] 输出目录：${outputDir}`);
    console.log('[pack-layers] 层清单：');
    for (const [layer, info] of Object.entries(manifest.layers)) {
        console.log(`  ${layer.padEnd(6)} ${formatBytes(info.bytes).padStart(9)}  ${info.files} 个文件  (${info.entries.join(', ')})`);
    }
    console.log(`[pack-layers] 首次部署 static+app；后续只部署 app（占两层总量 ${(manifest.summary.appShareOfTotal * 100).toFixed(1)}%）。`);
}

main().catch((error) => {
    console.error('[pack-layers] 失败：', error.message || error);
    process.exitCode = 1;
});