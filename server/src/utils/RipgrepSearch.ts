/**
 * ripgrep 底层检索引擎。
 *
 * 上层（编辑器搜索面板 `file:search`、Agent 工具 `search_in_files`）只依赖本模块的
 * 结果结构，不感知 rg 进程细节。找不到可用 rg 二进制、或 rg 在产出任何结果前就失败时，
 * 返回 `null`，由调用方回退到原有纯 JS 扫描实现，保证任何环境都不失去检索能力。
 *
 * 设计要点（均来自实测）：
 * - rg 的忽略规则无法「先排除点目录再重新包含」，所以点目录白名单只能靠
 *   `--hidden` + 仅枚举负向 glob，再由调用方按 IgnorePaths 复核结果路径。
 * - `--max-filesize` 只作用于目录遍历；显式单文件目标必须由调用方自行判尺寸。
 * - 含 NUL 的文件在 `--json` 下仍会产出 match，需调用方用 NUL 哨兵复核。
 * - 非 ASCII 查询默认通道只能按字节命中（GBK 文本会乱码），需补一趟 `--encoding=gb18030`。
 * - 正则用 `--auto-hybrid-regex`，兼容 lookahead 等 PCRE2 语法；解析失败仍交回 JS 引擎。
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 二进制发现结果（仅用于诊断/探针输出）。 */
export interface RipgrepBinaryInfo {
    path: string;
    source: string;
}

export interface RipgrepPassOutcome {
    /** 绝对路径 → 升序 1-based 命中行号（已按 encoding pass 合并）。 */
    files: Map<string, number[]>;
    /** rg 实际检索过的文件数（来自 --stats summary，缺失时退化为命中文件数）。 */
    scannedFiles: number;
    /** 是否因结果/文件数上限被提前中止。 */
    truncated: boolean;
    timedOut: boolean;
    aborted: boolean;
}

export interface RipgrepContentQuery {
    /** 检索根：目录，或调用方已自行校验过的单个文件。 */
    root: string;
    query: string;
    regex: boolean;
    caseSensitive: boolean;
    negativeGlobs?: string[];
    /** 单文件大小上限，仅对目录遍历生效。 */
    maxFileBytes?: number;
    maxDepth?: number;
    /** 每个文件最多返回多少个命中行（对应 rg -m）。 */
    perFileLimit?: number;
    maxScannedFiles?: number;
    maxMatchedFiles?: number;
    deadlineMs?: number;
    abort?: () => boolean;
    /**
     * 编码通道。`null` 表示交给 rg 自动判定（UTF-8 + BOM/UTF-16）。
     * 多个通道并行执行后取并集：同一路径的行号去重合并。
     */
    encodings?: (string | null)[];
}

export interface RipgrepListQuery {
    root: string;
    negativeGlobs?: string[];
    maxDepth?: number;
    deadlineMs?: number;
    abort?: () => boolean;
    maxFiles?: number;
}

const RG_MIN_BINARY_BYTES = 1_000_000;
const DEFAULT_DEADLINE_MS = 20_000;
const ABORT_POLL_MS = 50;

let cachedResolution: { info: RipgrepBinaryInfo | null; checkedAt: number } | null = null;

function platformPackageSuffix(): string {
    return `${process.platform}-${process.arch}`;
}

function binaryName(): string {
    return process.platform === 'win32' ? 'rg.exe' : 'rg';
}

function isRipgrepExecutable(candidate: string): boolean {
    try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size < RG_MIN_BINARY_BYTES) return false;
        const fd = fs.openSync(candidate, 'r');
        try {
            const head = Buffer.alloc(4);
            const read = fs.readSync(fd, head, 0, 4, 0);
            if (read < 4) return false;
            if (process.platform === 'win32') {
                // 必须是真实 PE，避免把 PATH 上的 shell 包装脚本当成 rg。
                return head[0] === 0x4d && head[1] === 0x5a;
            }
            const elf = head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46;
            const macho = head.readUInt32LE(0) === 0xfeedfacf || head.readUInt32BE(0) === 0xfeedface;
            return elf || macho;
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return false;
    }
}

function pathLookupNames(): string[] {
    const names = process.platform === 'win32' ? ['rg.exe', 'rg.cmd'] : ['rg'];
    const entries = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    const hits: string[] = [];
    for (const name of names) {
        for (const entry of entries) {
            hits.push(path.join(entry, name));
        }
    }
    return hits;
}

function devSearchRoots(): string[] {
    const roots = new Set<string>();
    const push = (value: string | undefined) => {
        if (value) roots.add(path.resolve(value));
    };
    push(process.env.DUMATE_REPO_ROOT);
    let cursor = process.cwd();
    for (let depth = 0; depth < 4; depth += 1) {
        push(cursor);
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
    }
    const execDir = path.dirname(process.execPath);
    push(execDir);
    push(path.dirname(execDir));
    return [...roots];
}

function candidatePaths(): Array<{ path: string; source: string }> {
    const suffix = platformPackageSuffix();
    const name = binaryName();
    const candidates: Array<{ path: string; source: string }> = [];
    const envPath = String(process.env.DUMATE_RIPGREP_PATH ?? '').trim();
    if (envPath) candidates.push({ path: path.resolve(envPath), source: 'env' });

    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resourcesPath) {
        candidates.push({ path: path.join(resourcesPath, 'ripgrep', suffix, name), source: 'packaged' });
        candidates.push({ path: path.join(resourcesPath, 'ripgrep', name), source: 'packaged' });
    }

    for (const root of devSearchRoots()) {
        candidates.push({ path: path.join(root, 'electron', 'resources', 'ripgrep', suffix, name), source: 'repo' });
        candidates.push({ path: path.join(root, 'resources', 'ripgrep', suffix, name), source: 'repo' });
        candidates.push({ path: path.join(root, 'node_modules', '@vscode', `ripgrep-${suffix}`, 'bin', name), source: 'node_modules' });
        candidates.push({ path: path.join(root, 'electron', 'node_modules', '@vscode', `ripgrep-${suffix}`, 'bin', name), source: 'node_modules' });
        candidates.push({ path: path.join(root, 'node_modules', '@vscode', 'ripgrep', 'bin', name), source: 'node_modules' });
    }

    for (const hit of pathLookupNames()) {
        candidates.push({ path: hit, source: 'path' });
    }
    return candidates;
}

/**
 * 解析可用的 ripgrep 二进制。结果缓存；不可用时返回 null（调用方回退 JS 实现）。
 */
export function resolveRipgrepBinary(): RipgrepBinaryInfo | null {
    if (cachedResolution) return cachedResolution.info;
    for (const candidate of candidatePaths()) {
        if (isRipgrepExecutable(candidate.path)) {
            cachedResolution = { info: candidate, checkedAt: Date.now() };
            return candidate;
        }
    }
    cachedResolution = { info: null, checkedAt: Date.now() };
    return null;
}

/** 测试与诊断用：清空二进制解析缓存。 */
export function resetRipgrepBinaryCache(): void {
    cachedResolution = null;
}

/** 运维/测试开关：强制走 JS 回退通道（等价性测试也用它对拍）。 */
export function isRipgrepDisabled(): boolean {
    const flag = String(process.env.DUMATE_RIPGREP_DISABLE ?? '').trim().toLowerCase();
    return flag === '1' || flag === 'true' || flag === 'yes';
}

/** 把目录名/扩展名清单翻译成 rg 的负向 glob（目录 `name/`，扩展名 `*ext`）。 */
export function buildSkipGlobs(skipDirNames: Iterable<string>, binaryExtensions?: Iterable<string>): string[] {
    const globs: string[] = [];
    for (const name of skipDirNames) {
        const trimmed = String(name ?? '').trim();
        if (!trimmed || trimmed.includes('/') || trimmed.includes('\\')) continue;
        globs.push(`!${trimmed}/`);
    }
    for (const ext of binaryExtensions ?? []) {
        const trimmed = String(ext ?? '').trim();
        if (!trimmed.startsWith('.')) continue;
        globs.push(`!*${trimmed}`);
    }
    return globs;
}

function buildArgs(query: RipgrepContentQuery, encoding: string | null): string[] {
    const args: string[] = ['--no-ignore', '--hidden', '--no-messages', '--json'];
    if (encoding) args.push(`--encoding=${encoding}`);
    if (typeof query.maxFileBytes === 'number' && query.maxFileBytes > 0) {
        args.push('--max-filesize', String(Math.floor(query.maxFileBytes)));
    }
    if (typeof query.maxDepth === 'number' && query.maxDepth > 0) {
        args.push('--max-depth', String(Math.floor(query.maxDepth)));
    }
    if (query.regex) {
        // 混合引擎：先用 Rust regex，语法不支持时自动切 PCRE2（lookahead/backref 可用）。
        args.push('--auto-hybrid-regex');
        // JS 正则在按 \r?\n 切好的行上匹配，`$` 不会看到 CR；不开 --crlf 时
        // rg 会把 CRLF 文件的 \r 留在行尾，导致 `foo$` 漏命中（文件级预筛会变成漏检）。
        args.push('--crlf');
    } else {
        args.push('-F');
    }
    args.push(query.caseSensitive ? '-s' : '-i');
    if (typeof query.perFileLimit === 'number' && query.perFileLimit > 0) {
        args.push('-m', String(Math.floor(query.perFileLimit)));
    }
    for (const glob of query.negativeGlobs ?? []) {
        args.push('--glob', glob);
    }
    args.push('-e', query.query, query.root);
    return args;
}

function parseLineNumbers(raw: string): number[] {
    const numbers = raw.split('\n').filter(Boolean).map((value) => Number.parseInt(value, 10));
    return numbers.filter((value) => Number.isFinite(value) && value >= 1).sort((left, right) => left - right);
}

async function runPass(
    query: RipgrepContentQuery,
    encoding: string | null,
    binaryPath: string,
): Promise<RipgrepPassOutcome | null> {
    const args = buildArgs(query, encoding);
    const deadlineMs = query.deadlineMs ?? DEFAULT_DEADLINE_MS;
    const maxScanned = query.maxScannedFiles;
    const maxMatched = query.maxMatchedFiles;

    return new Promise<RipgrepPassOutcome | null>((resolve) => {
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(binaryPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch {
            resolve(null);
            return;
        }

        const lineMap = new Map<string, number[]>();
        let pending = '';
        let scannedFiles = 0;
        let truncated = false;
        let timedOut = false;
        let aborted = false;
        let settled = false;
        let spawnFailed = false;
        let stderrTail = '';

        const kill = () => {
            try { child.kill(); } catch { /* 已退出 */ }
        };

        const finish = (code: number | null) => {
            if (settled) return;
            settled = true;
            clearInterval(abortTimer);
            clearTimeout(deadlineTimer);
            if (pending.trim()) {
                try {
                    const event = JSON.parse(pending);
                    handleEvent(event);
                } catch { /* 末行不完整，丢弃 */ }
                pending = '';
            }
            if (spawnFailed && lineMap.size === 0) {
                resolve(null);
                return;
            }
            // rc=2 且没有任何事件：参数/正则/路径错误，交回调用方回退。
            if (code === 2 && lineMap.size === 0) {
                resolve(null);
                return;
            }
            resolve({ files: lineMap, scannedFiles, truncated, timedOut, aborted });
        };

        function handleEvent(event: any): void {
            if (!event || typeof event !== 'object') return;
            if (event.type === 'begin') {
                scannedFiles += 1;
                if (typeof maxScanned === 'number' && scannedFiles > maxScanned) {
                    truncated = true;
                    kill();
                }
                return;
            }
            if (event.type === 'match') {
                const filePath = event.data?.path?.text;
                const lineNumber = Number(event.data?.line_number ?? 0);
                if (!filePath || !(lineNumber >= 1)) return;
                const existing = lineMap.get(filePath);
                if (existing) {
                    if (existing[existing.length - 1] !== lineNumber) existing.push(lineNumber);
                } else {
                    if (typeof maxMatched === 'number' && lineMap.size >= maxMatched) {
                        truncated = true;
                        kill();
                        return;
                    }
                    lineMap.set(filePath, [lineNumber]);
                }
                if (typeof maxScanned === 'number' && scannedFiles > maxScanned) {
                    truncated = true;
                    kill();
                }
                return;
            }
            if (event.type === 'summary' && event.data?.stats) {
                const searches = Number(event.data.stats.searches ?? 0);
                if (Number.isFinite(searches) && searches > 0) scannedFiles = Math.max(scannedFiles, searches);
            }
        }

        const onData = (chunk: string) => {
            pending += chunk;
            const lines = pending.split('\n');
            pending = lines.pop() ?? '';
            for (const line of lines) {
                if (!line.trim()) continue;
                try {
                    handleEvent(JSON.parse(line));
                } catch { /* 跳过损坏行 */ }
            }
            if (query.abort?.()) {
                aborted = true;
                kill();
            }
        };

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', onData);
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
            stderrTail = (stderrTail + chunk).slice(-2000);
        });

        const deadlineTimer = setTimeout(() => {
            timedOut = true;
            kill();
        }, deadlineMs);
        const abortTimer = setInterval(() => {
            if (query.abort?.()) {
                aborted = true;
                kill();
            }
        }, ABORT_POLL_MS);
        if (typeof abortTimer.unref === 'function') abortTimer.unref();

        child.on('error', () => {
            spawnFailed = true;
            finish(null);
        });
        child.on('close', (code) => {
            if (code === 2 && /regex|encoding|glob|globset/i.test(stderrTail) && lineMap.size === 0) {
                // 正则/参数不被 rg 接受：明确回退，避免把「不支持」当成「没命中」。
                finish(2);
                return;
            }
            finish(code);
        });
    });
}

function mergeOutcomes(base: RipgrepPassOutcome, extra: RipgrepPassOutcome): void {
    base.scannedFiles = Math.max(base.scannedFiles, extra.scannedFiles);
    base.truncated = base.truncated || extra.truncated;
    base.timedOut = base.timedOut || extra.timedOut;
    base.aborted = base.aborted || extra.aborted;
    for (const [filePath, lines] of extra.files) {
        const existing = base.files.get(filePath);
        if (!existing) {
            base.files.set(filePath, lines);
            continue;
        }
        const merged = [...new Set([...existing, ...lines])].sort((left, right) => left - right);
        base.files.set(filePath, merged);
    }
}

/** 查询是否含非 ASCII 字符（决定是否需要 GBK 通道）。 */
export function hasNonAscii(query: string): boolean {
    for (const char of query) {
        if (char.codePointAt(0)! > 0x7f) return true;
    }
    return false;
}

/**
 * 内容检索。返回 null 表示 rg 不可用/不可用参数，调用方必须回退到 JS 实现。
 */
export async function searchContentsWithRipgrep(
    query: RipgrepContentQuery,
): Promise<RipgrepPassOutcome | null> {
    if (isRipgrepDisabled()) return null;
    const binary = resolveRipgrepBinary();
    if (!binary) return null;

    const encodings = query.encodings ?? (hasNonAscii(query.query) ? [null, 'gb18030'] : [null]);
    const outcomes = await Promise.all(encodings.map((encoding) => runPass(query, encoding, binary.path)));
    const first = outcomes.find((outcome) => outcome !== null);
    if (!first) return null;
    for (const outcome of outcomes) {
        if (!outcome || outcome === first) continue;
        mergeOutcomes(first, outcome);
    }
    return first;
}

/**
 * 文件名检索（rg --files 快速枚举 + 调用方按需过滤）。
 */
export async function listFilesWithRipgrep(query: RipgrepListQuery): Promise<{ files: string[]; truncated: boolean } | null> {
    if (isRipgrepDisabled()) return null;
    const binary = resolveRipgrepBinary();
    if (!binary) return null;

    const args: string[] = ['--files', '--no-ignore', '--hidden', '--no-messages'];
    if (typeof query.maxDepth === 'number' && query.maxDepth > 0) {
        args.push('--max-depth', String(Math.floor(query.maxDepth)));
    }
    for (const glob of query.negativeGlobs ?? []) {
        args.push('--glob', glob);
    }
    args.push(query.root);

    const deadlineMs = query.deadlineMs ?? DEFAULT_DEADLINE_MS;
    const maxFiles = query.maxFiles ?? 200_000;

    return new Promise((resolve) => {
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(binary.path, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch {
            resolve(null);
            return;
        }
        const files: string[] = [];
        let pending = '';
        let truncated = false;
        let settled = false;
        let spawnFailed = false;

        const kill = () => { try { child.kill(); } catch { /* 已退出 */ } };
        const finish = (code: number | null) => {
            if (settled) return;
            settled = true;
            clearInterval(abortTimer);
            clearTimeout(deadlineTimer);
            if (pending.trim()) files.push(pending.trim());
            if (spawnFailed) {
                resolve(null);
                return;
            }
            if (code === 2 && files.length === 0) {
                resolve(null);
                return;
            }
            resolve({ files, truncated });
        };

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            pending += chunk;
            const lines = pending.split('\n');
            pending = lines.pop() ?? '';
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                files.push(trimmed);
                if (files.length >= maxFiles) {
                    truncated = true;
                    kill();
                    break;
                }
            }
            if (query.abort?.()) kill();
        });
        child.stderr?.on('data', () => { /* --no-messages 下仅保留退出码语义 */ });
        child.stderr?.setEncoding('utf8');

        const deadlineTimer = setTimeout(() => { truncated = true; kill(); }, deadlineMs);
        const abortTimer = setInterval(() => {
            if (query.abort?.()) kill();
        }, ABORT_POLL_MS);
        if (typeof abortTimer.unref === 'function') abortTimer.unref();

        child.on('error', () => { spawnFailed = true; finish(null); });
        child.on('close', (code) => finish(code));
    });
}

/** 直接把行号映射成升序数组（供测试/诊断复用）。 */
export function normalizeLineNumbers(raw: string): number[] {
    return parseLineNumbers(raw);
}

const SEARCH_PATH_COLLATOR = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

/**
 * 检索结果的稳定排序：按路径分段比较，目录段先于同名文件段。
 *
 * 与旧实现「目录项先于文件项、逐目录递归」的遍历顺序等价，保证截断位置可复现。
 */
export function compareSearchPaths(left: string, right: string): number {
    const split = (value: string) => String(value).split(/[\\/]+/).filter(Boolean);
    const leftSegments = split(left);
    const rightSegments = split(right);
    const shared = Math.min(leftSegments.length, rightSegments.length);
    for (let index = 0; index < shared; index += 1) {
        // 该段之下还有内容 ⇒ 这一段是目录；旧实现每个目录内「目录项先于文件项」，
        // 所以目录分支必须先于同层的文件展开。
        const leftIsDirectory = index < leftSegments.length - 1;
        const rightIsDirectory = index < rightSegments.length - 1;
        if (leftIsDirectory !== rightIsDirectory) return leftIsDirectory ? -1 : 1;
        const compared = SEARCH_PATH_COLLATOR.compare(leftSegments[index], rightSegments[index]);
        if (compared !== 0) return compared;
    }
    return leftSegments.length - rightSegments.length;
}