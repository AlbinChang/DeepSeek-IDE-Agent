/**
 * 把 OfficeCLI 二进制打进生产包（离线部署不得依赖首次使用下载）。
 *
 * 目标布局：`electron/resources/officecli/<version>/officecli[.exe]`
 * → electron-builder extraResources 复制到 `<resources>/officecli/<version>/`。
 * OfficeCliService.peekStatus() 会优先命中该只读副本（source = 'packaged'）。
 *
 * 来源优先级：
 *   1. OFFICECLI_PATH 指定的二进制
 *   2. OFFICECLI_HOME / 仓库根 `.officecli` 下与配置版本一致的目录
 *   3. `.officecli` 下任意版本的缓存（取版本号最大的一个）
 *   4. 以上都没有时，构建期按镜像下载到 `.officecli/<version>/`（SHA256SUMS 可获取则校验）
 *
 * 产物运行时完全不联网。确实不需要 Office 能力的定制构建可用 OFFICECLI_BUNDLE_SKIP=1 跳过。
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(ELECTRON_ROOT, '..');
const TARGET_ROOT = path.join(ELECTRON_ROOT, 'resources', 'officecli');
const BINARY_NAME = process.platform === 'win32' ? 'officecli.exe' : 'officecli';
const EXPECTED_VERSION = await readConfiguredVersion();

async function readConfiguredVersion() {
    const fromEnv = (process.env.OFFICECLI_VERSION || '').trim();
    if (fromEnv) return fromEnv;
    const configPath = path.join(PROJECT_ROOT, 'server', 'src', 'config', 'index.ts');
    const source = await fs.readFile(configPath, 'utf8');
    const match = source.match(/OFFICECLI_VERSION\s*\|\|\s*['"]([^'"]+)['"]/);
    if (!match) {
        throw new Error(`无法从 ${configPath} 解析 OfficeCLI 默认版本（OFFICECLI_VERSION）`);
    }
    return match[1].trim();
}

function readMirrors() {
    const fromEnv = (process.env.OFFICECLI_MIRRORS || '')
        .split(',').map((item) => item.trim()).filter(Boolean);
    if (fromEnv.length) return fromEnv;
    // 与 server/src/config/index.ts 的 DEFAULT_OFFICECLI_MIRRORS 保持一致
    return [
        'https://d.officecli.ai',
        'https://ghproxy.net/https://github.com/iOfficeAI/OfficeCLI',
        'https://gh-proxy.com/https://github.com/iOfficeAI/OfficeCLI',
        'https://github.com/iOfficeAI/OfficeCLI',
    ];
}

function officeCliAssetName() {
    const { platform, arch } = process;
    if (platform === 'darwin') {
        if (arch === 'arm64') return 'officecli-mac-arm64';
        if (arch === 'x64') return 'officecli-mac-x64';
    } else if (platform === 'linux') {
        if (arch === 'x64') return 'officecli-linux-x64';
        if (arch === 'arm64') return 'officecli-linux-arm64';
    } else if (platform === 'win32') {
        if (arch === 'x64') return 'officecli-win-x64.exe';
        if (arch === 'arm64') return 'officecli-win-arm64.exe';
    }
    throw new Error(`OfficeCLI 不支持当前平台：${platform} ${arch}`);
}

async function downloadToFile(url, targetPath, timeoutMs = 180_000) {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
    }
    const temporary = `${targetPath}.${process.pid}.download`;
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    try {
        const file = await fs.open(temporary, 'w');
        try {
            for await (const chunk of response.body) {
                await file.write(chunk);
            }
        } finally {
            await file.close();
        }
        const stat = await fs.stat(temporary);
        if (stat.size < 5 * 1024 * 1024) {
            throw new Error(`下载内容异常（${stat.size} 字节）`);
        }
        await fs.rename(temporary, targetPath);
    } catch (error) {
        await fs.rm(temporary, { force: true });
        throw error;
    }
}

async function fetchChecksum(base, version, asset) {
    try {
        const response = await fetch(
            `${base.replace(/\/+$/, '')}/releases/download/v${version}/SHA256SUMS`,
            { signal: AbortSignal.timeout(30_000) },
        );
        if (!response.ok) return null;
        const text = await response.text();
        for (const line of text.split(/\r?\n/)) {
            const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
            if (match && match[2].trim() === asset) return match[1].toLowerCase();
        }
    } catch { /* 校验文件不可用则跳过 */ }
    return null;
}

/** 缓存缺失时按镜像下载到 `<home>/<version>/<binary>`（构建机联网即可，产物运行时仍离线）。 */
async function downloadBinary() {
    const home = (process.env.OFFICECLI_HOME || '').trim() || path.join(PROJECT_ROOT, '.officecli');
    const target = path.join(home, EXPECTED_VERSION, BINARY_NAME);
    if (existsSync(target)) return target;

    const asset = officeCliAssetName();
    const errors = [];
    for (const base of readMirrors()) {
        const url = `${base.replace(/\/+$/, '')}/releases/download/v${EXPECTED_VERSION}/${asset}`;
        try {
            process.stdout.write(`[OfficeCLI] downloading ${url}\n`);
            await downloadToFile(url, target);
            const expected = await fetchChecksum(base, EXPECTED_VERSION, asset);
            if (expected) {
                const { createHash } = await import('node:crypto');
                const actual = createHash('sha256').update(await fs.readFile(target)).digest('hex');
                if (actual !== expected) {
                    await fs.rm(target, { force: true });
                    throw new Error(`SHA256 校验失败（期望 ${expected}，实际 ${actual}）`);
                }
            }
            return target;
        } catch (error) {
            errors.push(`${url}: ${error?.message || error}`);
        }
    }
    throw new Error(`OfficeCLI 下载失败，可用 OFFICECLI_PATH 指定离线二进制。尝试记录：\n  ${errors.join('\n  ')}`);
}

async function findCachedBinary() {
    const homeDirs = [
        (process.env.OFFICECLI_HOME || '').trim(),
        path.join(PROJECT_ROOT, '.officecli'),
    ].filter(Boolean);

    const explicit = (process.env.OFFICECLI_PATH || '').trim();
    if (explicit && existsSync(explicit)) return explicit;

    for (const home of homeDirs) {
        const expected = path.join(home, EXPECTED_VERSION, BINARY_NAME);
        if (existsSync(expected)) return expected;
    }

    // 缓存目录里已有其它版本（例如二进制自更新过）：取版本号最大的一个
    for (const home of homeDirs) {
        let versions;
        try {
            versions = await fs.readdir(home);
        } catch {
            continue;
        }
        versions.sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
        for (const version of versions) {
            const candidate = path.join(home, version, BINARY_NAME);
            if (existsSync(candidate)) return candidate;
        }
    }
    return null;
}

function readReportedVersion(binaryPath) {
    try {
        const output = execFileSync(binaryPath, ['--version'], {
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
        });
        const match = String(output).match(/\d+\.\d+(?:\.\d+)?/);
        return match ? match[0] : null;
    } catch (error) {
        console.warn(`[OfficeCLI] 运行 ${binaryPath} --version 失败：${error?.message || error}`);
        return null;
    }
}

await fs.rm(TARGET_ROOT, { recursive: true, force: true });
await fs.mkdir(TARGET_ROOT, { recursive: true });

let source = await findCachedBinary();
if (!source) {
    if (process.env.OFFICECLI_BUNDLE_SKIP === '1') {
        console.warn('[OfficeCLI] OFFICECLI_BUNDLE_SKIP=1：跳过内置二进制，离线环境将无法使用 office_* 工具。');
        process.exit(0);
    }
    console.warn('[OfficeCLI] 本地缓存缺失，构建期尝试下载（产物运行时仍完全离线）...');
    source = await downloadBinary();
}

const stat = await fs.stat(source);
if (!stat.isFile() || stat.size < 5 * 1024 * 1024) {
    throw new Error(`OfficeCLI 二进制无效（${source}，${stat.size} 字节）。`);
}

const reportedVersion = readReportedVersion(source);
if (!reportedVersion) {
    throw new Error(`OfficeCLI 二进制无法执行（${source}）。请确认它与当前平台/架构匹配。`);
}

const bundleVersion = reportedVersion;
const targetDir = path.join(TARGET_ROOT, bundleVersion);
await fs.mkdir(targetDir, { recursive: true });
const targetBinary = path.join(targetDir, BINARY_NAME);
await fs.copyFile(source, targetBinary);
if (process.platform !== 'win32') await fs.chmod(targetBinary, 0o755);

const targetStat = await fs.stat(targetBinary);
if (targetStat.size !== stat.size) {
    throw new Error(`OfficeCLI 复制校验失败：${targetBinary} 大小 ${targetStat.size} != ${stat.size}`);
}

console.log(
    `[OfficeCLI] bundled ${bundleVersion} (${(targetStat.size / 1024 / 1024).toFixed(1)} MB) -> ${targetBinary}`,
);
