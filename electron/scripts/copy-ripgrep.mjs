/**
 * 把 ripgrep 二进制打进生产包（离线部署不得依赖目标机已装 rg 或联网下载）。
 *
 * 目标布局：`electron/resources/ripgrep/<platform>-<arch>/rg[.exe]`
 * → electron-builder extraResources 复制到 `<resources>/ripgrep/<platform>-<arch>/`。
 * 运行时 `server/src/utils/RipgrepSearch.ts` 优先命中该只读副本。
 *
 * 来源优先级：
 *   1. DUMATE_RIPGREP_PATH 指定的二进制
 *   2. 已存在的 resources/ripgrep/<suffix>/rg（重复构建幂等）
 *   3. node_modules/@vscode/ripgrep-<suffix>/bin/rg（平台包，无 postinstall）
 *   4. PATH 上的真实 rg（校验 PE/ELF 头，避免把 shell 包装脚本当二进制）
 *
 * 用法：node scripts/copy-ripgrep.mjs [--force]
 */
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ELECTRON_ROOT, '..');
const SUFFIX = `${process.platform}-${process.arch}`;
const BINARY_NAME = process.platform === 'win32' ? 'rg.exe' : 'rg';
const TARGET_DIR = path.join(ELECTRON_ROOT, 'resources', 'ripgrep', SUFFIX);
const TARGET = path.join(TARGET_DIR, BINARY_NAME);
const MIN_BYTES = 1_000_000;

const force = process.argv.includes('--force');

function isRealBinary(candidate) {
    try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size < MIN_BYTES) return false;
        const fd = fs.openSync(candidate, 'r');
        try {
            const head = Buffer.alloc(4);
            if (fs.readSync(fd, head, 0, 4, 0) < 4) return false;
            if (process.platform === 'win32') return head[0] === 0x4d && head[1] === 0x5a;
            return (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46)
                || head.readUInt32LE(0) === 0xfeedfacf;
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return false;
    }
}

function nodeModulesCandidates() {
    const candidates = [];
    for (const root of [ELECTRON_ROOT, REPO_ROOT]) {
        candidates.push(path.join(root, 'node_modules', '@vscode', `ripgrep-${SUFFIX}`, 'bin', BINARY_NAME));
        candidates.push(path.join(root, 'node_modules', '@vscode', 'ripgrep', 'bin', BINARY_NAME));
    }
    return candidates;
}

function pathCandidates() {
    const entries = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    return entries.map((entry) => path.join(entry, BINARY_NAME));
}

function firstRealBinary(candidates) {
    for (const candidate of candidates) {
        if (isRealBinary(candidate)) return candidate;
    }
    return null;
}

function versionOf(binary) {
    const output = String(execFileSync(binary, ['--version'], {
        timeout: 30_000, windowsHide: true, encoding: 'utf8',
    })).trim();
    if (!/ripgrep\s+\d+\.\d+/i.test(output)) {
        throw new Error(`unexpected --version output for ${binary}: ${output.split(/\r?\n/)[0]}`);
    }
    return output.split(/\r?\n/)[0];
}

function main() {
    if (!force && isRealBinary(TARGET)) {
        console.log(`[ripgrep] already prepared: ${TARGET}`);
        console.log(`[ripgrep] ${versionOf(TARGET)}`);
        return;
    }

    const envPath = String(process.env.DUMATE_RIPGREP_PATH ?? '').trim();
    const source = (envPath && isRealBinary(path.resolve(envPath)) ? path.resolve(envPath) : null)
        ?? firstRealBinary([TARGET, ...nodeModulesCandidates(), ...pathCandidates()]);

    if (!source) {
        console.error('[ripgrep] 未找到可用的 rg 二进制。请任选其一：');
        console.error('  1) pnpm --filter deepseek-ide-agent-electron add -D @vscode/ripgrep@1.18.0');
        console.error('  2) 设置 DUMATE_RIPGREP_PATH 指向真实 rg 可执行文件');
        console.error('  3) 在 PATH 中提供真实 rg（不能是 shell 包装脚本）');
        process.exit(1);
    }

    fs.mkdirSync(TARGET_DIR, { recursive: true });
    fs.copyFileSync(source, TARGET);
    if (process.platform !== 'win32') fs.chmodSync(TARGET, 0o755);

    const version = versionOf(TARGET);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(TARGET)).digest('hex');
    fs.writeFileSync(
        path.join(TARGET_DIR, 'RIPGREP_NOTICE.txt'),
        [
            'This directory redistributes the ripgrep binary (MIT / Unlicense).',
            `binary: ${BINARY_NAME}`,
            `version: ${version}`,
            `sha256: ${sha256}`,
            `source: ${source}`,
            'project: https://github.com/BurntSushi/ripgrep',
            '',
        ].join('\n'),
        'utf8',
    );
    console.log(`[ripgrep] copied ${source} -> ${TARGET}`);
    console.log(`[ripgrep] ${version} sha256=${sha256.slice(0, 16)}…`);
}

main();