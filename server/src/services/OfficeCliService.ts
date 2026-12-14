/**
 * OfficeCliService — OfficeCLI 二进制运行时（.docx / .xlsx / .pptx）
 *
 * 设计要点：
 * 1. **二进制随包分发**：生产包把二进制放在 `<resources>/officecli/<version>/`，离线环境直接使用；
 *    源码/开发环境回退到 `<PROJECT_ROOT>/.officecli/<version>/` 缓存，缓存缺失时才按平台下载
 *    （约 33MB；镜像顺序 d.officecli.ai → ghproxy → gh-proxy → GitHub）。
 * 2. **node 生态兜底**：镜像全部失败时改用 `npm i @officecli/officecli`（默认 registry.npmmirror.com）。
 * 3. **复用 MCP 进程但不驻留文档**：优先复用 `officecli mcp` stdio 长连接省掉逐条命令的冷启动，
 *    仍注入 `OFFICECLI_NO_AUTO_RESIDENT=1` + `OFFICECLI_RESIDENT_FLUSH=each`，避免长期占用文件句柄；
 *    MCP 不可用时自动回退逐条 spawn。批量修改仍走 `batch`（单次 open/save 周期）。
 * 4. **确定性输出**：统一 `--json`，并归一化 `{success,data,error}` 信封为 `OfficeCliRunResult`。
 * 5. **串行化**：同一文档的并发调用会排队（officecli 对同一文件持有写锁，并发只会得到 file_locked）。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readdirSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '@/config/index.js';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';
import {
    OfficeMcpClient,
    OfficeMcpTransportError,
    type OfficeMcpCallResult,
} from '@/services/OfficeMcpClient.js';

export type OfficeCliSource = 'env' | 'packaged' | 'cache' | 'npm-global' | 'path';

export interface OfficeCliStatus {
    available: boolean;
    /** 期望/缓存的版本号（二进制缺失时是配置里的目标版本） */
    version: string;
    binaryPath: string | null;
    source: OfficeCliSource | null;
}

export interface OfficeCliError {
    code: string;
    message: string;
    suggestion?: string;
}

export interface OfficeCliRunResult {
    ok: boolean;
    exitCode: number | null;
    data?: unknown;
    text?: string;
    warnings?: string[];
    error?: OfficeCliError;
    stderr?: string;
    truncated?: boolean;
    durationMs: number;
}

export interface OfficeCliRunOptions {
    cwd: string;
    /** 是否按 JSON 解析 stdout（默认 true） */
    json?: boolean;
    /** 超时毫秒；缺省用 config.officeCli.timeoutMs */
    timeoutMs?: number;
    signal?: AbortSignal;
    /** 用于串行化的文档键（通常是绝对路径）；缺省不排队 */
    lockKey?: string;
    /** file_locked 重试次数（默认 2 次额外重试） */
    lockRetries?: number;
    /** 是否允许复用持久 MCP 进程（默认 true；关闭后回退逐条 spawn） */
    useMcp?: boolean;
}

const MAX_CAPTURE_BYTES = 1024 * 1024;
const STDOUT_TRUNCATED_NOTICE = '\n...[输出超过 1MB 已截断]';

/** 平台对应的 release 资产名（与官方 install-binary.js 保持一致）。 */
export function officeCliAssetName(platform: string = process.platform, arch: string = process.arch): string {
    if (platform === 'darwin') {
        if (arch === 'arm64') return 'officecli-mac-arm64';
        if (arch === 'x64') return 'officecli-mac-x64';
    } else if (platform === 'linux') {
        // 官方区分 glibc/musl；Node 侧无法可靠探测时按 glibc 处理，失败会继续尝试 npm 兜底。
        if (arch === 'x64') return 'officecli-linux-x64';
        if (arch === 'arm64') return 'officecli-linux-arm64';
    } else if (platform === 'win32') {
        if (arch === 'x64') return 'officecli-win-x64.exe';
        if (arch === 'arm64') return 'officecli-win-arm64.exe';
    }
    throw new Error(`OfficeCLI 不支持当前平台：${platform} ${arch}`);
}

/** 归一化版本号并生成不可变 tag（预发布后缀统一去掉）。 */
export function officeCliTag(version: string): string {
    return `v${String(version).split('+')[0].split('-')[0]}`;
}

/**
 * 按镜像优先级生成候选下载地址。
 * `mirrors` 里既可以是站点根（d.officecli.ai），也可以是带 GitHub 前缀的代理
 * （ghproxy.net/https://github.com/iOfficeAI/OfficeCLI），统一拼 `/releases/download/<tag>/<asset>`。
 */
export function buildOfficeCliAssetUrls(version: string, asset: string, mirrors: string[]): string[] {
    const tag = officeCliTag(version);
    const seen = new Set<string>();
    const urls: string[] = [];
    for (const raw of mirrors) {
        const base = String(raw ?? '').trim().replace(/\/+$/, '');
        if (!base) continue;
        const url = `${base}/releases/download/${tag}/${asset}`;
        if (seen.has(url)) continue;
        seen.add(url);
        urls.push(url);
    }
    return urls;
}

/** 把 `--json` 信封 `{success,data,error,warnings}` 归一化为统一结果（不依赖退出码）。 */
export function normalizeOfficeCliEnvelope(
    payload: unknown,
    exitCode: number | null,
): Pick<OfficeCliRunResult, 'ok' | 'data' | 'warnings' | 'error' | 'text'> {
    if (!payload || typeof payload !== 'object') {
        const text = typeof payload === 'string' ? payload : undefined;
        return {
            ok: exitCode === 0,
            text,
            error: exitCode === 0 ? undefined : { code: 'officecli_exit', message: text || `officecli 退出码 ${exitCode}` },
        };
    }

    const envelope = payload as Record<string, any>;
    const rawWarnings = Array.isArray(envelope.warnings) ? envelope.warnings : [];
    const warnings = rawWarnings
        .map((item: any) => (typeof item === 'string' ? item : String(item?.message ?? item?.code ?? '')).trim())
        .filter(Boolean);

    if (envelope.success === false) {
        const raw = envelope.error ?? {};
        const results = Array.isArray((envelope.data as any)?.results) ? (envelope.data as any).results : [];
        const firstFailure = results.find((item: any) => item && item.success === false);
        return {
            ok: false,
            data: 'data' in envelope ? envelope.data : undefined,
            warnings: warnings.length > 0 ? warnings : undefined,
            error: {
                code: String(raw.code ?? firstFailure?.code ?? 'officecli_error'),
                message: String(raw.error ?? raw.message ?? firstFailure?.error ?? 'officecli 执行失败'),
                suggestion: raw.suggestion ? String(raw.suggestion) : undefined,
            },
        };
    }

    if ('success' in envelope) {
        const data = 'data' in envelope ? envelope.data : undefined;
        return {
            ok: true,
            data: data !== undefined ? data : (envelope.message ?? envelope.path),
            warnings: warnings.length > 0 ? warnings : undefined,
        };
    }

    // 无信封的纯 JSON（例如 query 直接返回数组）
    return { ok: exitCode === 0, data: payload, warnings: warnings.length > 0 ? warnings : undefined };
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 清理 stderr 中的无害噪音（locale 提示、.NET 首启动横幅）。 */
function sanitizeStderr(raw: string): string {
    return raw
        .split(/\r?\n/)
        .filter((line) => {
            const trimmed = line.trim();
            if (!trimmed) return false;
            if (/^Note: locale '.+' inferred from OS user culture/i.test(trimmed)) return false;
            return true;
        })
        .join('\n')
        .trim();
}

/** 取消/超时必须杀掉整棵进程树：Windows 上 spawn 的是 cmd/npm 壳，只 kill 壳会留下真正的子进程占用文件锁。 */
function killProcessTree(child: ChildProcess): void {
    try {
        if (process.platform === 'win32' && typeof child.pid === 'number') {
            spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
                .on('error', () => {
                    try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
                });
            return;
        }
        child.kill('SIGKILL');
    } catch {
        try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
    }
}

export class OfficeCliService {
    private static instance: OfficeCliService | null = null;

    private resolved: OfficeCliStatus | null = null;
    private installPromise: Promise<OfficeCliStatus> | null = null;
    private versionPromise: Promise<string | null> | null = null;
    private npmRootPromise: Promise<string | null> | null = null;
    private readonly locks = new Map<string, Promise<void>>();
    private mcpClient: OfficeMcpClient | null = null;
    private mcpClientKey = '';
    private mcpDisabledUntil = 0;
    private mcpFailures = 0;
    private mcpHasSucceeded = false;

    public static getInstance(): OfficeCliService {
        if (!this.instance) {
            this.instance = new OfficeCliService();
        }
        return this.instance;
    }

    /** 缓存根目录：`<PROJECT_ROOT>/.officecli`（dev = 仓库根，打包 = userData）。 */
    public get homeDir(): string {
        const configured = config.officeCli.home?.trim();
        if (configured) return path.resolve(configured);
        return path.join(PROJECT_ROOT, '.officecli');
    }

    public get binaryFileName(): string {
        return process.platform === 'win32' ? 'officecli.exe' : 'officecli';
    }

    private cacheBinaryPath(version = config.officeCli.version): string {
        return path.join(this.homeDir, version, this.binaryFileName);
    }

    /**
     * 随包分发的只读二进制：`<resources>/officecli/<version>/<binary>`。
     * 生产离线环境优先使用它，不触发任何下载；源码运行（无 process.resourcesPath）返回 null。
     */
    private packagedBinaryPath(version = config.officeCli.version): string | null {
        const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
        if (!resourcesPath) return null;
        const candidate = path.join(resourcesPath, 'officecli', version, this.binaryFileName);
        return existsSync(candidate) ? candidate : null;
    }

    private packagedBinaryPathAnyVersion(): { path: string; version: string } | null {
        const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
        if (!resourcesPath) return null;
        const root = path.join(resourcesPath, 'officecli');
        try {
            const versions = readdirSync(root)
                .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
            for (const version of versions) {
                const candidate = path.join(root, version, this.binaryFileName);
                if (existsSync(candidate)) return { path: candidate, version };
            }
        } catch { /* 目录不存在 */ }
        return null;
    }

    /**
     * 同步探测（不启动进程），用于系统提示词展示状态。
     * 覆盖 env 覆盖路径、随包二进制与本地缓存；npm 全局/PATH 的探测是异步的。
     */
    public peekStatus(): OfficeCliStatus {
        const envPath = config.officeCli.binaryPath?.trim();
        if (envPath && existsSync(envPath)) {
            return { available: true, version: config.officeCli.version, binaryPath: envPath, source: 'env' };
        }

        const packaged = this.packagedBinaryPath();
        if (packaged) {
            return { available: true, version: config.officeCli.version, binaryPath: packaged, source: 'packaged' };
        }
        const packagedOther = this.packagedBinaryPathAnyVersion();
        if (packagedOther) {
            return { available: true, version: packagedOther.version, binaryPath: packagedOther.path, source: 'packaged' };
        }

        const cached = this.cacheBinaryPath();
        if (existsSync(cached)) {
            return { available: true, version: config.officeCli.version, binaryPath: cached, source: 'cache' };
        }

        // 兼容升级：缓存里任意一个可用版本都能直接用，避免因版本号变更重复下载 33MB
        try {
            for (const entry of readdirSync(this.homeDir)) {
                const candidate = path.join(this.homeDir, entry, this.binaryFileName);
                if (existsSync(candidate)) {
                    return { available: true, version: entry, binaryPath: candidate, source: 'cache' };
                }
            }
        } catch { /* 目录不存在 */ }

        if (this.resolved?.available) return this.resolved;
        return { available: false, version: config.officeCli.version, binaryPath: null, source: null };
    }

    /** 解析可用二进制（含 npm 全局与 PATH 扫描），结果缓存。 */
    public async resolveBinary(): Promise<OfficeCliStatus> {
        if (this.resolved?.available) return this.resolved;

        const peeked = this.peekStatus();
        if (peeked.available) {
            this.resolved = peeked;
            return peeked;
        }

        const npmGlobal = await this.findNpmGlobalBinary();
        if (npmGlobal) {
            this.resolved = { available: true, version: config.officeCli.version, binaryPath: npmGlobal, source: 'npm-global' };
            return this.resolved;
        }

        const onPath = this.findOnPath();
        if (onPath) {
            this.resolved = { available: true, version: config.officeCli.version, binaryPath: onPath, source: 'path' };
            return this.resolved;
        }

        return { available: false, version: config.officeCli.version, binaryPath: null, source: null };
    }

    /** 确保可用：缺失且允许自动安装时下载；并发调用共享同一个安装任务。 */
    public async ensureInstalled(onProgress?: (message: string) => void): Promise<OfficeCliStatus> {
        const existing = await this.resolveBinary();
        if (existing.available) return existing;
        if (!config.officeCli.autoInstall) {
            throw new Error(
                'OfficeCLI 未安装，且 OFFICECLI_AUTO_INSTALL=false。'
                + '请手动安装（npm i -g @officecli/officecli 或下载二进制）并用 OFFICECLI_PATH 指向它。'
            );
        }
        if (!this.installPromise) {
            this.installPromise = this.installBinaryExclusive(onProgress)
                .catch((error) => {
                    this.installPromise = null;
                    throw error;
                });
        }
        return this.installPromise;
    }

    /** 运行一条 officecli 命令；`args` 不含可执行文件路径。 */
    public async run(args: string[], options: OfficeCliRunOptions): Promise<OfficeCliRunResult> {
        const execute = async () => {
            const status = await this.ensureInstalled();
            if (!status.binaryPath) {
                throw new Error('OfficeCLI 二进制不可用');
            }
            const retries = Math.max(0, options.lockRetries ?? 2);
            let last: OfficeCliRunResult | null = null;
            for (let attempt = 0; attempt <= retries; attempt += 1) {
                const viaMcp = await this.runViaMcp(status.binaryPath, args, options);
                last = viaMcp ?? await this.spawnOnce(status.binaryPath, args, options);
                if (last.error?.code !== 'file_locked' || attempt === retries) return last;
                await delay(300 * (attempt + 1));
            }
            return last!;
        };

        if (!options.lockKey) return execute();
        return this.withFileLock(options.lockKey, execute, options.signal);
    }

    /** 读取二进制版本号（首次调用后缓存；失败返回 null 不影响调用）。 */
    public async getVersion(): Promise<string | null> {
        if (!this.versionPromise) {
            this.versionPromise = (async () => {
                try {
                    const result = await this.run(['--version'], {
                        cwd: this.homeDir,
                        json: false,
                        timeoutMs: 15_000,
                    });
                    const text = (result.text ?? '').trim().split(/\r?\n/).pop() ?? '';
                    return /^\d+\.\d+/.test(text) ? text : null;
                } catch {
                    return null;
                }
            })();
        }
        return this.versionPromise;
    }

    /** 清空解析/安装缓存（测试或用户手动放置二进制后调用）。 */
    public resetCache(): void {
        this.resolved = null;
        this.installPromise = null;
        this.versionPromise = null;
        this.discardMcpClient();
        this.mcpDisabledUntil = 0;
        this.mcpFailures = 0;
        this.mcpHasSucceeded = false;
    }

    /** 关闭持久 MCP 进程（Office Worker 退出时调用，避免留下孤儿子进程）。 */
    public async dispose(): Promise<void> {
        const client = this.mcpClient;
        this.mcpClient = null;
        this.mcpClientKey = '';
        if (client) await client.dispose().catch(() => undefined);
    }

    // ---------------------------------------------------------------- internal

    private acquireMcpClient(binaryPath: string, cwd: string): OfficeMcpClient {
        const key = `${binaryPath}\u0000${cwd}`;
        if (this.mcpClient && (this.mcpClientKey !== key || this.mcpClient.isDisposed)) {
            this.discardMcpClient();
        }
        if (!this.mcpClient) {
            this.mcpClient = new OfficeMcpClient({ binaryPath, cwd });
            this.mcpClientKey = key;
        }
        return this.mcpClient;
    }

    private discardMcpClient(): void {
        const client = this.mcpClient;
        this.mcpClient = null;
        this.mcpClientKey = '';
        if (client) void client.dispose().catch(() => undefined);
    }

    private async runViaMcp(
        binaryPath: string,
        args: string[],
        options: OfficeCliRunOptions,
    ): Promise<OfficeCliRunResult | undefined> {
        if (options.useMcp === false || args[0] === '--version') return undefined;
        if (Date.now() < this.mcpDisabledUntil) return undefined;

        const startedAt = Date.now();
        const timeoutMs = options.timeoutMs ?? config.officeCli.timeoutMs;
        try {
            const client = this.acquireMcpClient(binaryPath, options.cwd);
            const content = await client.callCommand(args, { timeoutMs, signal: options.signal });
            this.mcpFailures = 0;
            this.mcpHasSucceeded = true;
            return this.buildMcpResult(content, options.json !== false, startedAt);
        } catch (error) {
            const transport = error instanceof OfficeMcpTransportError
                ? error
                : new OfficeMcpTransportError('closed', error instanceof Error ? error.message : String(error), {
                    phase: 'request',
                    cause: error,
                });
            const stderr = transport.stderr ? sanitizeStderr(transport.stderr) || undefined : undefined;
            if (transport.code === 'timeout') {
                this.discardMcpClient();
                return {
                    ok: false,
                    exitCode: null,
                    error: { code: 'timeout', message: `officecli 执行超时（${timeoutMs}ms）` },
                    stderr,
                    durationMs: Date.now() - startedAt,
                };
            }
            if (transport.code === 'cancelled') {
                this.discardMcpClient();
                return {
                    ok: false,
                    exitCode: null,
                    error: { code: 'cancelled', message: 'officecli 执行已取消' },
                    stderr,
                    durationMs: Date.now() - startedAt,
                };
            }

            this.mcpFailures += 1;
            const canFallback = transport.phase === 'startup'
                || transport.code === 'rpc_error'
                || transport.code === 'protocol';
            if (transport.phase === 'startup' || transport.rpcCode !== undefined || transport.code === 'protocol') {
                if (this.mcpFailures >= 3) {
                    this.mcpDisabledUntil = Date.now() + 5 * 60_000;
                } else if (this.mcpFailures >= 2) {
                    this.mcpDisabledUntil = Date.now() + 60_000;
                }
            } else if (this.mcpFailures >= 3) {
                this.mcpDisabledUntil = Date.now() + 30_000;
            }
            this.discardMcpClient();
            if (canFallback) return undefined;
            return {
                ok: false,
                exitCode: null,
                error: { code: 'officecli_mcp_failed', message: transport.message },
                stderr,
                durationMs: Date.now() - startedAt,
            };
        }
    }

    private buildMcpResult(
        content: OfficeMcpCallResult,
        expectJson: boolean,
        startedAt: number,
    ): OfficeCliRunResult {
        let text = content.text || '';
        let truncated = false;
        if (Buffer.byteLength(text, 'utf8') > MAX_CAPTURE_BYTES) {
            truncated = true;
            text = Buffer.from(text, 'utf8').subarray(0, MAX_CAPTURE_BYTES).toString('utf8');
        }
        const trimmed = text.trim();
        let payload: unknown;
        if (expectJson && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
            try {
                payload = JSON.parse(trimmed);
            } catch {
                payload = undefined;
            }
        }

        let normalized: Pick<OfficeCliRunResult, 'ok' | 'data' | 'warnings' | 'error' | 'text'>;
        if (payload !== undefined) {
            normalized = normalizeOfficeCliEnvelope(payload, content.isError ? 1 : 0);
        } else {
            normalized = { ok: !content.isError, text: trimmed || undefined };
            if (content.isError) {
                normalized.error = {
                    code: 'officecli_error',
                    message: trimmed || 'officecli 执行失败',
                };
            }
        }
        if (content.isError && normalized.ok) {
            normalized = {
                ...normalized,
                ok: false,
                error: normalized.error ?? {
                    code: 'officecli_error',
                    message: trimmed || 'officecli 执行失败',
                },
            };
        }
        const error = normalized.error ?? (!normalized.ok
            ? { code: 'officecli_error', message: trimmed || 'officecli 执行失败' }
            : undefined);
        return {
            ok: normalized.ok,
            exitCode: normalized.ok ? 0 : 1,
            data: normalized.data,
            text: normalized.text,
            warnings: normalized.warnings,
            error,
            truncated: truncated || undefined,
            durationMs: Date.now() - startedAt,
        };
    }

    private async withFileLock<T>(key: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        const previous = this.locks.get(key) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const chained = previous.then(() => gate);
        this.locks.set(key, chained);

        await previous.catch(() => undefined);
        try {
            return await this.withInterProcessFileLock(
                key,
                task,
                Math.max(config.officeCli.timeoutMs, config.officeCli.renderTimeoutMs) + 5_000,
                signal,
            );
        } finally {
            release();
            if (this.locks.get(key) === chained) {
                this.locks.delete(key);
            }
        }
    }

    /** 同一工作区文件/安装资产的跨会话、跨进程锁；只协调共享资源，不共享任务状态。 */
    private async withInterProcessFileLock<T>(
        key: string,
        task: () => Promise<T>,
        waitMs: number,
        signal?: AbortSignal,
    ): Promise<T> {
        const normalized = process.platform === 'win32' ? path.resolve(key).toLowerCase() : path.resolve(key);
        const digest = createHash('sha256').update(normalized).digest('hex');
        const lockPath = path.join(os.tmpdir(), `web-ide-agent-office-${digest}.lock`);
        const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const deadline = Date.now() + waitMs;
        let handle: Awaited<ReturnType<typeof fs.open>> | undefined;

        while (!handle) {
            if (signal?.aborted) throw new Error('cancelled');
            try {
                handle = await fs.open(lockPath, 'wx');
                await handle.writeFile(token, 'utf8');
                break;
            } catch (error: any) {
                await handle?.close().catch(() => undefined);
                handle = undefined;
                if (error?.code !== 'EEXIST') throw error;

                const content = await fs.readFile(lockPath, 'utf8').catch(() => '');
                const ownerPid = Number(content.split('-')[0]);
                if (Number.isInteger(ownerPid) && ownerPid > 0) {
                    let alive = true;
                    try { process.kill(ownerPid, 0); } catch (killError: any) {
                        alive = killError?.code === 'EPERM';
                    }
                    if (!alive) {
                        await fs.rm(lockPath, { force: true }).catch(() => undefined);
                        continue;
                    }
                } else {
                    const stat = await fs.stat(lockPath).catch(() => null);
                    if (!stat || Date.now() - stat.mtimeMs > 60_000) {
                        await fs.rm(lockPath, { force: true }).catch(() => undefined);
                        continue;
                    }
                }
                if (Date.now() >= deadline) {
                    throw new Error(`Office 共享资源正被其它会话占用，等待锁超时（${waitMs}ms）：${key}`);
                }
                await delay(50);
            }
        }

        try {
            return await task();
        } finally {
            await handle.close().catch(() => undefined);
            const current = await fs.readFile(lockPath, 'utf8').catch(() => '');
            if (current === token) await fs.rm(lockPath, { force: true }).catch(() => undefined);
        }
    }

    private spawnOnce(binaryPath: string, args: string[], options: OfficeCliRunOptions): Promise<OfficeCliRunResult> {
        const startedAt = Date.now();
        const timeoutMs = options.timeoutMs ?? config.officeCli.timeoutMs;
        const expectJson = options.json !== false;

        return new Promise((resolve) => {
            const child = spawn(binaryPath, args, {
                cwd: options.cwd,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: {
                    ...process.env,
                    OFFICECLI_NO_AUTO_RESIDENT: '1',
                    OFFICECLI_RESIDENT_FLUSH: 'each',
                    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
                    DOTNET_NOLOGO: '1',
                },
            });

            const outChunks: Buffer[] = [];
            const errChunks: Buffer[] = [];
            let outBytes = 0;
            let truncated = false;
            let settled = false;

            const finish = (exitCode: number | null, spawnError?: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', onAbort);

                const stdout = Buffer.concat(outChunks).toString('utf8').replace(/^\uFEFF/, '');
                const stderr = sanitizeStderr(Buffer.concat(errChunks).toString('utf8'));

                if (spawnError) {
                    resolve({
                        ok: false,
                        exitCode,
                        error: { code: 'spawn_failed', message: spawnError.message },
                        stderr: stderr || undefined,
                        durationMs: Date.now() - startedAt,
                    });
                    return;
                }

                let payload: unknown = undefined;
                if (expectJson) {
                    const trimmed = stdout.trim();
                    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
                        try {
                            payload = JSON.parse(trimmed);
                        } catch { payload = undefined; }
                    }
                }

                const normalized = payload !== undefined
                    ? normalizeOfficeCliEnvelope(payload, exitCode)
                    : { ok: exitCode === 0, text: stdout.trim() || undefined };

                const error: OfficeCliError | undefined = normalized.error ?? (
                    exitCode !== 0 && exitCode !== 2
                        ? {
                            code: stderr ? 'officecli_stderr' : 'officecli_exit',
                            message: stderr || `officecli 退出码 ${exitCode}`,
                        }
                        : undefined
                );

                resolve({
                    ok: normalized.ok,
                    exitCode,
                    data: normalized.data,
                    text: (normalized as any).text,
                    warnings: normalized.warnings,
                    error,
                    stderr: stderr || undefined,
                    truncated: truncated || undefined,
                    durationMs: Date.now() - startedAt,
                });
            };

            const timer = setTimeout(() => {
                killProcessTree(child);
                if (!settled) {
                    settled = true;
                    options.signal?.removeEventListener('abort', onAbort);
                    resolve({
                        ok: false,
                        exitCode: null,
                        error: { code: 'timeout', message: `officecli 执行超时（${timeoutMs}ms）` },
                        stderr: sanitizeStderr(Buffer.concat(errChunks).toString('utf8')) || undefined,
                        durationMs: Date.now() - startedAt,
                    });
                }
            }, timeoutMs);

const onAbort = () => {
                killProcessTree(child);
                // 取消不是启动失败：显式给出 cancelled 码，避免调用方按 spawn_failed 处理
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', onAbort);
                resolve({
                    ok: false,
                    exitCode: null,
                    error: { code: 'cancelled', message: 'officecli 执行已取消' },
                    stderr: sanitizeStderr(Buffer.concat(errChunks).toString('utf8')) || undefined,
                    durationMs: Date.now() - startedAt,
                });
            };
            options.signal?.addEventListener('abort', onAbort, { once: true });

            child.stdout?.on('data', (chunk: Buffer) => {
                if (outBytes >= MAX_CAPTURE_BYTES) { truncated = true; return; }
                outBytes += chunk.length;
                outChunks.push(chunk);
            });
            child.stderr?.on('data', (chunk: Buffer) => {
                if (errChunks.length > 256) return;
                errChunks.push(chunk);
            });

            child.on('error', (error) => finish(null, error));
            child.on('close', (code) => finish(code));
        });
    }

    private findOnPath(): string | null {
        const pathValue = process.env.PATH || process.env.Path || '';
        for (const dir of pathValue.split(path.delimiter)) {
            const trimmed = dir.trim().replace(/^"|"$/g, '');
            if (!trimmed) continue;
            const candidate = path.join(trimmed, this.binaryFileName);
            if (existsSync(candidate)) return candidate;
        }
        return null;
    }

    private async findNpmGlobalBinary(): Promise<string | null> {
        const candidates: string[] = [];
        const appData = process.env.APPDATA;
        if (appData) candidates.push(path.join(appData, 'npm', 'node_modules'));
        candidates.push(path.join(os.homedir(), '.npm-global', 'lib', 'node_modules'));
        candidates.push('/usr/local/lib/node_modules');
        candidates.push('/usr/lib/node_modules');

        for (const root of candidates) {
            const binary = path.join(root, '@officecli', 'officecli', 'vendor', this.binaryFileName);
            if (existsSync(binary)) return binary;
        }

        // 本应用 npm 兜底安装目录（<home>/npm）：上次进程安装成功、本次进程需能直接复用
        const localNpm = path.join(this.homeDir, 'npm', 'node_modules', '@officecli', 'officecli', 'vendor', this.binaryFileName);
        if (existsSync(localNpm)) return localNpm;

        const npmRoot = await this.queryNpmRoot();
        if (npmRoot) {
            const binary = path.join(npmRoot, '@officecli', 'officecli', 'vendor', this.binaryFileName);
            if (existsSync(binary)) return binary;
        }
        return null;
    }

    private queryNpmRoot(): Promise<string | null> {
        // npm root -g 需要起一个 node 进程（约 1s），结果在整个进程生命周期内缓存
        if (!this.npmRootPromise) {
            this.npmRootPromise = new Promise((resolve) => {
                const child = this.spawnNpm(['root', '-g']);
                const chunks: Buffer[] = [];
                const timer = setTimeout(() => {
                    killProcessTree(child);
                    resolve(null);
                }, 8000);
                child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
                child.on('error', () => { clearTimeout(timer); resolve(null); });
                child.on('close', () => {
                    clearTimeout(timer);
                    const root = Buffer.concat(chunks).toString('utf8').trim();
                    resolve(root || null);
                });
            });
        }
        return this.npmRootPromise;
    }

    /**
     * npm 在 Windows 上是 `npm.cmd`，Node 20+ 禁止直接 spawn .cmd（EINVAL），
     * 统一经 cmd.exe 调用；带空格的参数（如 --prefix）显式加引号。
     */
    private spawnNpm(args: string[]): ChildProcess {
        const stdio: Array<'ignore' | 'pipe'> = ['ignore', 'pipe', 'pipe'];
        if (process.platform !== 'win32') {
            return spawn('npm', args, { windowsHide: true, stdio });
        }
        const comspec = process.env.ComSpec || 'cmd.exe';
        const command = ['npm', ...args]
            .map((arg) => (/[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg))
            .join(' ');
        return spawn(comspec, ['/d', '/s', '/c', command], { windowsHide: true, stdio });
    }

    private async installBinaryExclusive(onProgress?: (message: string) => void): Promise<OfficeCliStatus> {
        return this.withInterProcessFileLock(path.join(this.homeDir, '.install'), async () => {
            // 等待其它会话安装期间，可能已经有可用二进制，必须重新探测。
            const existing = await this.resolveBinary();
            if (existing.available) return existing;
            return this.installBinary(onProgress);
        }, config.officeCli.installTimeoutMs + 5_000);
    }

    private async installBinary(onProgress?: (message: string) => void): Promise<OfficeCliStatus> {
        const version = config.officeCli.version;
        const targetDir = path.join(this.homeDir, version);
        const target = path.join(targetDir, this.binaryFileName);
        await fs.mkdir(targetDir, { recursive: true });

        const asset = officeCliAssetName();
        const urls = buildOfficeCliAssetUrls(version, asset, config.officeCli.mirrors);
        const errors: string[] = [];

        for (const url of urls) {
            try {
                onProgress?.(`正在下载 OfficeCLI ${version}：${new URL(url).host}`);
                await this.downloadFile(url, target);
                const expected = await this.fetchChecksum(url, asset);
                if (expected) {
                    const actual = createHash('sha256').update(await fs.readFile(target)).digest('hex');
                    if (actual.toLowerCase() !== expected.toLowerCase()) {
                        await fs.rm(target, { force: true });
                        throw new Error(`SHA256 校验失败（期望 ${expected}，实际 ${actual}）`);
                    }
                }
                if (process.platform !== 'win32') {
                    await fs.chmod(target, 0o755);
                }
                this.resolved = { available: true, version, binaryPath: target, source: 'cache' };
                onProgress?.(`OfficeCLI ${version} 安装完成`);
                return this.resolved;
            } catch (error: any) {
                errors.push(`${new URL(url).host}: ${error?.message ?? error}`);
                await fs.rm(`${target}.${process.pid}.download`, { force: true }).catch(() => undefined);
            }
        }

        const npmBinary = await this.installViaNpm(version, onProgress).catch((error: any) => {
            errors.push(`npm: ${error?.message ?? error}`);
            return null;
        });
        if (npmBinary) {
            this.resolved = { available: true, version, binaryPath: npmBinary, source: 'npm-global' };
            return this.resolved;
        }

        throw new Error(
            `OfficeCLI 二进制下载失败（${asset} @ ${officeCliTag(version)}）。`
            + `可设置 OFFICECLI_MIRRORS 指定镜像，或用 OFFICECLI_PATH 指向已下载的二进制。`
            + `\n尝试记录：${errors.join('；')}`
        );
    }

    /** npm 兜底：装到 `<home>/npm` 前缀目录，避免污染用户全局 node_modules。 */
    private async installViaNpm(version: string, onProgress?: (message: string) => void): Promise<string | null> {
        const prefix = path.join(this.homeDir, 'npm');
        await fs.mkdir(prefix, { recursive: true });
        onProgress?.(`镜像直连失败，改用 npm 安装 @officecli/officecli@${version}`);
        const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const args = [
            'install',
            `--prefix=${prefix}`,
            `--registry=${config.officeCli.npmRegistry}`,
            '--no-fund',
            '--no-audit',
            `@officecli/officecli@${version}`,
        ];
        await new Promise<void>((resolve, reject) => {
            const child = this.spawnNpm(args);
            const chunks: Buffer[] = [];
            const timer = setTimeout(() => {
                killProcessTree(child);
                reject(new Error(`npm install 超时（${config.officeCli.installTimeoutMs}ms）`));
            }, config.officeCli.installTimeoutMs);
            child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
            child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk));
            child.on('error', (error) => { clearTimeout(timer); reject(error); });
            child.on('close', (code) => {
                clearTimeout(timer);
                if (code === 0) resolve();
                else reject(new Error(Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/).slice(-3).join(' ')));
            });
        });

        const candidate = path.join(prefix, 'node_modules', '@officecli', 'officecli', 'vendor', this.binaryFileName);
        return existsSync(candidate) ? candidate : null;
    }

    private async downloadFile(url: string, dest: string): Promise<void> {
        const response = await fetch(url, {
            redirect: 'follow',
            headers: { 'User-Agent': 'deepseek-ide-agent' },
            signal: AbortSignal.timeout(config.officeCli.installTimeoutMs),
        });
        if (!response.ok || !response.body) {
            throw new Error(`HTTP ${response.status}`);
        }
        const tmp = `${dest}.${process.pid}.download`;
        await pipeline(Readable.fromWeb(response.body as any), createWriteStream(tmp));
        const size = (await fs.stat(tmp)).size;
        if (size < 1024 * 1024) {
            await fs.rm(tmp, { force: true });
            throw new Error(`下载内容异常（${size} 字节）`);
        }
        await fs.rename(tmp, dest);
    }

    private async fetchChecksum(assetUrl: string, asset: string): Promise<string | null> {
        const sumsUrl = assetUrl.replace(/\/[^/]+$/, '/SHA256SUMS');
        try {
            const response = await fetch(sumsUrl, {
                redirect: 'follow',
                signal: AbortSignal.timeout(30_000),
            });
            if (!response.ok) return null;
            const body = await response.text();
            for (const line of body.split('\n')) {
                const parts = line.trim().split(/\s+/);
                if (parts.length >= 2 && parts[1].replace(/^\*/, '') === asset) {
                    return parts[0];
                }
            }
        } catch { /* 校验和不可得时跳过 */ }
        return null;
    }
}

/** 格式化运行结果为模型友好的短文本（错误优先，含建议）。 */
export function formatOfficeCliFailure(result: OfficeCliRunResult): string {
    const error = result.error;
    if (!error) return `officecli 执行失败（退出码 ${result.exitCode ?? 'null'}）`;
    const suggestion = error.suggestion ? `｜建议：${error.suggestion}` : '';
    return `[${error.code}] ${error.message}${suggestion}`;
}
