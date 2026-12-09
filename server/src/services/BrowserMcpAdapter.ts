/**
 * BrowserMcpAdapter — Playwright MCP 浏览器自动化适配器
 *
 * 设计理念：
 * - 纯适配器模式：不自己实现浏览器会话，直接桥接 Playwright MCP 的原生工具
 * - Agent 初始化阶段即建立连接，获取工具定义 / 资源定义 / 提示模板
 * - MCP Client 与它拉起的浏览器托管在独立 Worker 进程里（PlaywrightWorkerClient
 *   负责超时看门狗与退避重建），僵死时连进程树一起杀掉重建，不再拖垮主进程
 *
 * 架构参考：
 * - McpService 的 Client 管理 + 工具桥接模式
 * - 遵循 user+workspace 隔离策略
 */

import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import type { ToolDefinition } from '@/services/ToolManager.js';
import { resolveBrowserChannel } from '@/utils/SystemBrowser.js';
import { getBeijingLogTimePrefix } from '@/utils/TimeUtils.js';
import { PlaywrightWorkerClient } from '@/services/PlaywrightWorkerClient.js';
import { ChildProcessPlaywrightSpawner } from '@/services/childProcessPlaywrightSpawner.js';
import {
    isBrowserSessionUnhealthy,
    prepareNavigation,
} from '@/services/PlaywrightNavigation.js';
import type {
    PlaywrightMcpLaunchConfig,
    PlaywrightNativePromptDescriptor,
    PlaywrightNativeResourceDescriptor,
    PlaywrightNativeToolDescriptor,
    PlaywrightWorkerSpawner,
    PlaywrightWorkerSpawnRequest,
} from '@/services/playwrightWorkerProtocol.js';

const getTS = () => getBeijingLogTimePrefix();

// ============================================================
// 类型定义
// ============================================================

/** Playwright MCP 原生工具描述（与 Worker 协议共用同一结构） */
export type PlaywrightNativeTool = PlaywrightNativeToolDescriptor;

/** Playwright MCP 原生资源描述 */
export type PlaywrightNativeResource = PlaywrightNativeResourceDescriptor;

/** Playwright MCP 原生提示模板 */
export type PlaywrightNativePrompt = PlaywrightNativePromptDescriptor;

/** Agent 会话必须显式提供；standalone 只能由测试/独立入口明确声明。 */
export type BrowserSessionScope =
    | { sessionId: string; sessionDir?: string; standalone?: false }
    | { standalone: true; sessionId?: string; sessionDir?: string };

interface ResolvedBrowserSessionScope {
    sessionId: string;
    sessionDir?: string;
    scopeKind: 'session' | 'standalone';
}

/** 适配器连接状态 */
interface AdapterState {
    /**
     * Worker 监督器：MCP Client 与 Chrome 都跑在独立进程里。
     * 这里只持有句柄，不再直接持有 transport/client——旧实现把僵死的 MCP 连接
     * 留在主进程内存里，超时后既杀不掉也无法感知，只能重启应用。
     */
    worker: PlaywrightWorkerClient;
    connected: boolean;
    tools: PlaywrightNativeToolDescriptor[];
    resources: PlaywrightNativeResourceDescriptor[];
    prompts: PlaywrightNativePromptDescriptor[];
    lastConnectedAt: number;
    errorCount: number;
    lastError?: string;
}

// ============================================================
// 常量
// ============================================================

/** 桥接工具名前缀 */
export const PLAYWRIGHT_MCP_PREFIX = 'playwright';

/** 工具名前缀分隔符 */
const TOOL_NAME_SEPARATOR = '__';

/** 连接失败熔断阈值 */
const CIRCUIT_BREAKER_THRESHOLD = 3;

/** 默认工具调用超时（ms） */
const DEFAULT_TOOL_TIMEOUT = 30_000;

/**
 * 断连后等待监督器自愈的时间（ms）。
 * 超时重置的恢复通常只需 1 次退避（500ms），给 3s 足够覆盖两次退避。
 */
const RECOVERY_WAIT_MS = 3_000;

/**
 * 导航类工具：真实耗时由 `--timeout-navigation` 决定（默认 120s），
 * 旧的统一 30s 宿主超时会把「页面还在正常加载」误判成僵死。
 */
const NAVIGATION_TOOL_NAMES = new Set([
    'browser_navigate',
    'browser_navigate_back',
    'browser_wait_for',
]);

/** 这些工具可能等待导航、上传或执行调用方提供的异步代码，不能固定按 30s 动作预算处理。 */
const NAVIGATION_CAPABLE_TOOL_NAMES = new Set([
    'browser_evaluate',
    'browser_run_code_unsafe',
    'browser_file_upload',
    'browser_pdf_save',
]);

/**
 * 计算单个工具调用的宿主超时。
 * 必须给 MCP CLI 自身的预算留出余量，否则会在 CLI 还正常工作时就把它杀掉。
 */
export function resolvePlaywrightToolTimeout(
    nativeToolName: string,
    env: NodeJS.ProcessEnv = process.env,
    args: Record<string, unknown> = {},
): number {
    const readPositive = (value: string | undefined, fallback: number): number => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };

    const opensNavigableTab = nativeToolName === 'browser_tabs'
        && (args.action === 'new' || args.action === 'create')
        && typeof args.url === 'string' && args.url.trim().length > 0;
    if (NAVIGATION_TOOL_NAMES.has(nativeToolName)
        || NAVIGATION_CAPABLE_TOOL_NAMES.has(nativeToolName)
        || opensNavigableTab) {
        const navigationBudget = readPositive(env.BROWSER_MCP_TIMEOUT_NAVIGATION, 120_000);
        return Math.max(DEFAULT_TOOL_TIMEOUT, navigationBudget + 30_000);
    }
    const actionBudget = readPositive(env.BROWSER_MCP_TIMEOUT_ACTION, 10_000);
    return Math.max(DEFAULT_TOOL_TIMEOUT, actionBudget + 20_000);
}

/** 构建桥接工具名 */
export function buildPlaywrightToolName(nativeToolName: string): string {
    return `${PLAYWRIGHT_MCP_PREFIX}${TOOL_NAME_SEPARATOR}${nativeToolName}`;
}

/** 解析桥接工具名 */
export function parsePlaywrightToolName(agentToolName: string): { nativeToolName: string } | null {
    const idx = agentToolName.indexOf(TOOL_NAME_SEPARATOR);
    if (idx <= 0) return null;
    const prefix = agentToolName.slice(0, idx);
    if (prefix !== PLAYWRIGHT_MCP_PREFIX) return null;
    return {
        nativeToolName: agentToolName.slice(idx + TOOL_NAME_SEPARATOR.length),
    };
}

// ============================================================
// BrowserMcpAdapter
// ============================================================

export class BrowserMcpAdapter {
    private static instance: BrowserMcpAdapter;

    /**
     * Worker 启动器：Electron 主进程注入 utilityProcess 版本；
     * 未注入时（纯 Node / 本地调试）回退到 child_process.fork。
     */
    private static workerSpawner: PlaywrightWorkerSpawner | null = null;
    /** Worker bundle 路径；为空时按约定目录探测 */
    private static workerEntry: string | null = null;

    /** scopeKind\u0000sessionId\u0000userId\u0000workspaceRoot → AdapterState */
    private connections = new Map<string, AdapterState>();
    /** key → 连续连接失败状态；不随 AdapterState 重建而清零。 */
    private connectionFailures = new Map<string, { count: number; retryAfter: number; lastError: string }>();

    private constructor() {}

    public static getInstance(): BrowserMcpAdapter {
        if (!BrowserMcpAdapter.instance) {
            BrowserMcpAdapter.instance = new BrowserMcpAdapter();
        }
        return BrowserMcpAdapter.instance;
    }

    /**
     * 注入 Worker 运行时（由 Electron 主进程在启动时调用）。
     * 不注入时自动使用 child_process 版本，保证非 Electron 环境同样具备隔离能力。
     */
    public static configureWorkerRuntime(options: {
        spawner?: PlaywrightWorkerSpawner | null;
        entry?: string | null;
    }): void {
        BrowserMcpAdapter.workerSpawner = options.spawner ?? null;
        BrowserMcpAdapter.workerEntry = options.entry ?? null;
    }

    /** 解析 Worker bundle 路径（开发/打包两种布局） */
    public static resolveWorkerEntry(): string | null {
        if (BrowserMcpAdapter.workerEntry && existsSync(BrowserMcpAdapter.workerEntry)) {
            return BrowserMcpAdapter.workerEntry;
        }
        const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath || '';
        const candidates = [
            path.resolve(process.cwd(), 'dist', 'workers', 'playwrightMcpWorker.cjs'),
            path.resolve(process.cwd(), 'workers', 'playwrightMcpWorker.cjs'),
            // 从仓库根目录启动（如独立 server 进程）时指向 electron 产物
            path.resolve(process.cwd(), 'electron', 'dist', 'workers', 'playwrightMcpWorker.cjs'),
            path.resolve(process.cwd(), '..', 'dist', 'workers', 'playwrightMcpWorker.cjs'),
            resourcesPath ? path.resolve(resourcesPath, 'workers', 'playwrightMcpWorker.cjs') : '',
        ].filter(Boolean);
        return candidates.find((candidate) => existsSync(candidate)) || null;
    }

    private static resolveWorkerSpawner(): PlaywrightWorkerSpawner {
        if (BrowserMcpAdapter.workerSpawner) return BrowserMcpAdapter.workerSpawner;
        const entry = BrowserMcpAdapter.resolveWorkerEntry();
        if (!entry) {
            throw new Error(
                '未找到 Playwright Worker bundle（playwrightMcpWorker.cjs）。'
                + '请先执行 `pnpm --filter deepseek-ide-agent-electron run build:playwright-worker`。',
            );
        }
        BrowserMcpAdapter.workerSpawner = new ChildProcessPlaywrightSpawner({ entry, env: process.env });
        return BrowserMcpAdapter.workerSpawner;
    }

    /** 显式会话优先；Agent worker 可从注入环境恢复。其余场景必须显式 standalone。 */
    private static resolveScope(
        options: BrowserSessionScope | string,
        sessionDir?: string,
    ): ResolvedBrowserSessionScope {
        const clean = (value: string | undefined): string | undefined => value?.trim() || undefined;
        const explicitSessionId = clean(typeof options === 'string' ? options : options?.sessionId);
        const explicitSessionDir = clean(sessionDir) || clean(typeof options === 'string' ? undefined : options?.sessionDir);
        if (explicitSessionId) {
            return {
                sessionId: explicitSessionId,
                sessionDir: explicitSessionDir,
                scopeKind: 'session',
            };
        }

        const environmentSessionId = clean(process.env.AGENT_SESSION_ID);
        if (environmentSessionId) {
            return {
                sessionId: environmentSessionId,
                sessionDir: explicitSessionDir || clean(process.env.AGENT_SESSION_DIR),
                scopeKind: 'session',
            };
        }

        if (typeof options === 'object' && options?.standalone === true) {
            return {
                sessionId: 'standalone',
                sessionDir: explicitSessionDir,
                scopeKind: 'standalone',
            };
        }
        throw new Error('Playwright Agent 调用缺少 session scope；仅测试/独立入口可显式传 { standalone: true }。');
    }

    /** session + user + workspace 三元隔离；standalone 与同名显式会话也不会合并。 */
    private static sessionKey(scope: ResolvedBrowserSessionScope, userId: string, workspaceRoot: string): string {
        return `${scope.scopeKind}\u0000${scope.sessionId}\u0000${userId}\u0000${workspaceRoot}`;
    }

    private static workerScope(
        scope: ResolvedBrowserSessionScope,
        userId: string,
        workspaceRoot: string,
    ): PlaywrightWorkerSpawnRequest {
        return {
            sessionId: scope.sessionId,
            scopeKind: scope.scopeKind,
            sessionDir: scope.sessionDir,
            userId,
            workspaceRoot,
        };
    }

    // ============================================================
    // 生命周期管理
    // ============================================================

    /**
     * 为指定用户+workspace 连接 Playwright MCP 服务器
     * 应在 workspace 初始化时调用（与 McpService.connectAll 同级）
     */
    async connect(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): Promise<void> {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const failure = this.connectionFailures.get(key);
        if (failure && failure.count >= CIRCUIT_BREAKER_THRESHOLD && failure.retryAfter > Date.now()) {
            console.warn(
                `${getTS()} [BrowserMcpAdapter] Circuit open; skip reconnect for ${Math.ceil((failure.retryAfter - Date.now()) / 1000)}s`
                + ` (${failure.lastError})`,
            );
            return;
        }

        // 已有连接则跳过
        if (this.connections.has(key)) {
            const existing = this.connections.get(key)!;
            if (existing.connected) {
                console.log(`${getTS()} [BrowserMcpAdapter] Already connected for user ${userId} @ ${workspaceRoot}`);
                return;
            }
            // 连接断开则清理重建
            await this.disconnect(userId, workspaceRoot, scope);
        }

        const startedAt = Date.now();
        console.log(`${getTS()} [BrowserMcpAdapter] Connecting Playwright MCP for user ${userId} @ ${workspaceRoot}...`);

        let spawner: PlaywrightWorkerSpawner;
        try {
            spawner = BrowserMcpAdapter.resolveWorkerSpawner();
        } catch (err: any) {
            // Worker bundle 缺失属于部署问题，直接失败并保留原状态，不抛给调用方
            console.error(`${getTS()} [BrowserMcpAdapter] ❌ Worker runtime unavailable: ${err?.message || err}`);
            return;
        }

        const state: AdapterState = {
            worker: new PlaywrightWorkerClient({
                spawner,
                scope: BrowserMcpAdapter.workerScope(scope, userId, workspaceRoot),
                onStateChange: (connected, reason) => {
                    const current = this.connections.get(key);
                    if (!current || current !== state) return;
                    if (connected !== current.connected) {
                        console.log(
                            `${getTS()} [BrowserMcpAdapter] Worker state → ${connected ? 'connected' : 'disconnected'}`
                            + (reason ? ` (${reason})` : ''),
                        );
                    }
                    current.connected = connected;
                    if (!connected && reason) {
                        current.lastError = reason;
                    }
                },
            }),
            connected: false,
            tools: [],
            resources: [],
            prompts: [],
            lastConnectedAt: 0,
            errorCount: 0,
        };

        try {
            const launchConfig = await this.buildLaunchConfig(workspaceRoot, scope);
            const result = await state.worker.connect(launchConfig, true);

            state.connected = true;
            state.tools = result.tools;
            state.resources = result.resources;
            state.prompts = result.prompts;
            state.lastConnectedAt = startedAt;
            state.errorCount = 0;
            state.lastError = undefined;
            this.connectionFailures.delete(key);

            this.connections.set(key, state);

            const duration = Date.now() - startedAt;
            console.log(
                `${getTS()} [BrowserMcpAdapter] ✅ Connected Playwright MCP via worker `
                + `(${result.tools.length} tools, ${result.resources.length} resources, `
                + `${result.prompts.length} prompts, ${duration}ms, worker pid=${result.pid ?? 'n/a'})`,
            );
        } catch (err: any) {
            const previous = this.connectionFailures.get(key)?.count || 0;
            const count = previous + 1;
            const retryAfter = count >= CIRCUIT_BREAKER_THRESHOLD ? Date.now() + 60_000 : 0;
            state.connected = false;
            state.errorCount = count;
            state.lastError = String(err?.message || err);
            this.connectionFailures.set(key, { count, retryAfter, lastError: state.lastError });
            this.connections.set(key, state);
            console.error(`${getTS()} [BrowserMcpAdapter] ❌ Failed to connect: ${state.lastError}`);

            // 连接失败不保留半死状态：杀掉 worker，下次 connect 会重新拉起干净进程
            try { await state.worker.dispose(); } catch {}
        }
    }

    /**
     * 构建 Playwright MCP 启动配置。
     *
     * 注意：Electron 主进程下 process.execPath 指向 electron.exe 而非 node.exe。
     * 若不加区分地把 electron.exe 当作 Node 可执行文件去启动 Playwright MCP CLI，
     * Electron 会尝试把该 CLI 脚本当作应用入口加载（而不是以纯 Node 脚本运行），
     * 导致 MCP stdio 握手失败。因此设置 ELECTRON_RUN_AS_NODE=1 强制子进程以纯
     * Node 进程运行；非 Electron 环境下该变量被忽略。
     */
    private static sessionRoot(workspaceRoot: string, scope: ResolvedBrowserSessionScope): string {
        return scope.sessionDir
            ? path.join(scope.sessionDir, 'tools', 'playwright')
            : path.join(
                workspaceRoot,
                '.temp',
                'playwright-mcp',
                'sessions',
                Buffer.from(`${scope.scopeKind}:${scope.sessionId}`, 'utf8').toString('base64url'),
            );
    }

    private async buildLaunchConfig(
        workspaceRoot: string,
        scope: ResolvedBrowserSessionScope,
    ): Promise<PlaywrightMcpLaunchConfig> {
        // 1. 解析 Playwright MCP CLI 路径，并为每个会话建立独立输出与浏览器 profile。
        const cliPath = BrowserMcpAdapter.resolveMcpCliPath();
        const sessionRoot = BrowserMcpAdapter.sessionRoot(workspaceRoot, scope);
        const outputRoot = path.join(sessionRoot, 'output');
        const userDataDir = path.join(sessionRoot, 'profile');
        await Promise.all([
            fs.mkdir(outputRoot, { recursive: true }),
            fs.mkdir(userDataDir, { recursive: true }),
        ]);

        // 2. 构建启动参数
        // 离线部署时用户配置的 chrome 可能不存在（Playwright MCP 只认已安装浏览器），
        // 缺失时回退 Edge，避免整个 browser_* 工具组在目标机器上不可用。
        const requestedBrowser = String(process.env.BROWSER_MCP_BROWSER || 'chrome').trim();
        const browserChannel = resolveBrowserChannel(requestedBrowser);
        const requestedChannel = requestedBrowser.toLowerCase();
        if ((requestedChannel === 'chrome' || requestedChannel === 'msedge') && browserChannel !== requestedChannel) {
            console.warn(
                `${getTS()} [BrowserMcpAdapter] 未检测到 ${requestedBrowser}，回退浏览器 channel=${browserChannel}`,
            );
        }

        const cliArgs: string[] = [
            cliPath,
            '--browser',
            browserChannel,
            '--output-dir',
            outputRoot,
            '--user-data-dir',
            userDataDir,
            '--timeout-navigation',
            String(process.env.BROWSER_MCP_TIMEOUT_NAVIGATION || '120000'),
            '--timeout-action',
            String(process.env.BROWSER_MCP_TIMEOUT_ACTION || '10000'),
        ];

        // 允许访问 file:// 本地 HTML 文件（默认开启，方便预览本地页面）
        // 关闭方式：设置 BROWSER_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS=false
        if (String(process.env.BROWSER_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS || 'true').toLowerCase() !== 'false') {
            cliArgs.push('--allow-unrestricted-file-access');
        }

        // headless 模式（默认非 headless，方便调试）
        if (String(process.env.BROWSER_MCP_HEADLESS || '').toLowerCase() === 'true') {
            cliArgs.push('--headless');
        }

        // 忽略 HTTPS 证书错误（本地开发服务器常用自签名证书）
        if (String(process.env.BROWSER_MCP_IGNORE_HTTPS_ERRORS || '').toLowerCase() === 'true') {
            cliArgs.push('--ignore-https-errors');
        }

        // 禁用沙箱（Docker/CI 环境需要）
        if (String(process.env.BROWSER_MCP_NO_SANDBOX || '').toLowerCase() === 'true') {
            cliArgs.push('--no-sandbox');
        }

        // 自定义视口大小
        const viewportSize = String(process.env.BROWSER_MCP_VIEWPORT_SIZE || '').trim();
        if (viewportSize) {
            cliArgs.push('--viewport-size', viewportSize);
        }

        // 隔离模式：每次会话独立 profile，不持久化
        if (String(process.env.BROWSER_MCP_ISOLATED || '').toLowerCase() === 'true') {
            cliArgs.push('--isolated');
        }

        return {
            command: process.execPath,
            args: cliArgs,
            cwd: workspaceRoot,
            env: {
                ...(process.env as Record<string, string>),
                ELECTRON_RUN_AS_NODE: '1',
            },
        };
    }

    /**
     * 工具调用前改写参数。
     *
     * 目前只处理 `browser_navigate`：目标是把浏览器当文档渲染的 SVG 会让
     * `@playwright/mcp` 内部僵死 30s（详见 PlaywrightNavigation 的实测矩阵），
     * 因此改写成自动生成的 HTML 包装页。
     */
    private async prepareToolParams(
        nativeToolName: string,
        params: Record<string, unknown>,
        workspaceRoot: string,
        scope: ResolvedBrowserSessionScope,
    ): Promise<{ params: Record<string, unknown>; rewrittenFrom?: string; preparedUrl?: string }> {
        if (nativeToolName !== 'browser_navigate') {
            return { params };
        }
        const url = typeof params.url === 'string' ? params.url : '';
        if (!url) return { params };

        try {
            const prepared = await prepareNavigation(url, {
                workspaceRoot,
                sessionDir: BrowserMcpAdapter.sessionRoot(workspaceRoot, scope),
            });
            if (!prepared.rewrittenFrom) return { params };
            console.log(
                `${getTS()} [BrowserMcpAdapter] 🎞  SVG 导航改写为 HTML 包装页: ${prepared.rewrittenFrom} → ${prepared.url}`,
            );
            return {
                params: { ...params, url: prepared.url },
                rewrittenFrom: prepared.rewrittenFrom,
                preparedUrl: prepared.url,
            };
        } catch (err: any) {
            // 改写失败就按原样交给 MCP（保持既有行为），由上层超时兜底
            console.warn(`${getTS()} [BrowserMcpAdapter] SVG 导航改写失败，回退原样: ${err?.message || err}`);
            return { params };
        }
    }

    /** 把结果文本里出现过的包装页 URL 还原成用户请求的原始 URL */
    private restoreOriginalUrl(formatted: unknown, originalUrl: string, preparedUrl: string): unknown {
        if (typeof formatted !== 'string') return formatted;
        return formatted.split(preparedUrl).join(originalUrl);
    }

    /**
     * 记录会话健康度。
     *
     * MCP 的 `isError` 结果并不代表「这次调用只是失败」：带 `browserBackend.callTool`
     * 前缀的超时、以及 `Target page, context or browser has been closed` 意味着浏览器
     * 后端已经僵死，继续复用只会让后续每个调用都白等 30s（真实日志里就是这样连锁失败的）。
     * 这里主动让监督器重建 worker，让下一次调用拿到干净的浏览器。
     *
     * 注意不要把普通的 `page.goto: Timeout 120000ms exceeded` 也算进来——那只是这一次
     * 导航慢，重建会连带丢掉当前标签与会话。
     */
    private noteSessionHealth(state: AdapterState, rawResult: unknown, nativeToolName: string): void {
        if (!rawResult || typeof rawResult !== 'object') return;
        const result = rawResult as Record<string, unknown>;
        if (!result.isError) return;

        const text = Array.isArray(result.content)
            ? (result.content as Array<Record<string, unknown>>)
                .filter((item) => item?.type === 'text' && typeof item.text === 'string')
                .map((item) => String(item.text))
                .join('\n')
            : '';
        if (!isBrowserSessionUnhealthy(text)) return;
        // 一次僵死只触发一次重建（重建期间 connected 已经是 false）
        if (!state.connected) return;

        state.connected = false;
        state.lastError = `浏览器会话已失效（${nativeToolName}）`;
        console.warn(
            `${getTS()} [BrowserMcpAdapter] ⚠️ ${nativeToolName} 返回 MCP 级错误，判定浏览器已僵死，重建 worker`,
        );
        void state.worker.restart(`unhealthy_result:${nativeToolName}`).catch((err: any) => {
            console.error(`${getTS()} [BrowserMcpAdapter] worker restart failed: ${err?.message || err}`);
        });
    }

    /**
     * 断开指定用户+workspace 的 Playwright MCP 连接
     */
    async disconnect(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): Promise<void> {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const state = this.connections.get(key);
        if (!state) return;

        console.log(`${getTS()} [BrowserMcpAdapter] Disconnecting Playwright MCP for user ${userId} @ ${workspaceRoot}`);
        try { await state.worker.dispose(); } catch (err: any) {
            console.warn(`${getTS()} [BrowserMcpAdapter] Worker dispose failed: ${err?.message || err}`);
        }
        this.connections.delete(key);
    }

    /** 关闭所有 worker（应用退出时调用） */
    async shutdown(): Promise<void> {
        const states = Array.from(this.connections.values());
        this.connections.clear();
        this.connectionFailures.clear();
        await Promise.allSettled(states.map((state) => state.worker.dispose()));
    }

    /**
     * 获取连接状态
     */
    getConnectionState(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): AdapterState | undefined {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        return this.connections.get(BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot));
    }

    /**
     * 判断是否已连接
     */
    isConnected(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): boolean {
        return this.getConnectionState(userId, workspaceRoot, options, sessionDir)?.connected ?? false;
    }

    // ============================================================
    // 工具桥接
    // ============================================================

    /**
     * 生成所有 Playwright MCP 桥接工具的 ToolDefinition
     * 在 Agent 初始化阶段调用，注册到 ToolManager
     */
    getBridgeToolDefinitions(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): ToolDefinition[] {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);
        if (!state || !state.connected) {
            console.warn(`${getTS()} [BrowserMcpAdapter] Not connected, returning 0 bridge tools`);
            return [];
        }

        const definitions: ToolDefinition[] = [];

        for (const nativeTool of state.tools) {
            const agentName = buildPlaywrightToolName(nativeTool.name);
            const description = this.buildToolDescription(nativeTool);

            definitions.push({
                name: agentName,
                description,
                parameters: {
                    type: 'object',
                    properties: nativeTool.inputSchema.properties || {},
                    required: nativeTool.inputSchema.required || [],
                },
                execute: async (params: any, context?: any) => {
                    const resolvedUserId = context?.userId || userId;
                    const wsRoot = context?.workspaceRoot || workspaceRoot;
                    // ToolExecutionContext 可切换到另一个显式 Agent 会话；无上下文时保持定义本身的 scope。
                    const sessionScope: BrowserSessionScope = context?.sessionId
                        ? { sessionId: context.sessionId, sessionDir: context.sessionDir }
                        : scope.scopeKind === 'standalone'
                            ? { standalone: true, sessionDir: scope.sessionDir }
                            : { sessionId: scope.sessionId, sessionDir: scope.sessionDir };
                    return await this.executeTool(
                        agentName, params, resolvedUserId, wsRoot, sessionScope, undefined, context?.abortSignal,
                    );
                },
            });
        }

        console.log(`${getTS()} [BrowserMcpAdapter] Built ${definitions.length} Playwright bridge tool definitions`);
        return definitions;
    }

    /**
     * 生成 Playwright MCP 工具的 OpenAI function-calling 元数据
     */
    getBridgeToolsMetadata(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): Array<{
        type: 'function';
        function: { name: string; description: string; parameters: unknown };
    }> {
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);
        if (!state || !state.connected) return [];

        const metadata = state.tools.map((nativeTool) => {
            const agentName = buildPlaywrightToolName(nativeTool.name);
            const description = this.buildToolDescription(nativeTool);

            return {
                type: 'function' as const,
                function: {
                    name: agentName,
                    description,
                    parameters: {
                        type: 'object',
                        properties: nativeTool.inputSchema.properties || {},
                        required: nativeTool.inputSchema.required || [],
                    },
                },
            };
        });

        return metadata;
    }

    /**
     * 构建桥接工具的描述文本
     */
    private buildToolDescription(nativeTool: PlaywrightNativeTool): string {
        return nativeTool.description?.trim() || nativeTool.name;
    }

    // ============================================================
    // 工具执行
    // ============================================================

    /**
     * 执行 Playwright MCP 工具调用
     */
    async executeTool(
        agentToolName: string,
        params: Record<string, unknown>,
        userId: string,
        workspaceRoot: string,
        options: BrowserSessionScope | string, sessionDir?: string, abortSignal?: AbortSignal,
    ): Promise<unknown> {
        const parsed = parsePlaywrightToolName(agentToolName);
        if (!parsed) {
            return { status: 'error', message: `无效的 Playwright 工具名: ${agentToolName}` };
        }

        const { nativeToolName } = parsed;
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const state = this.connections.get(key);

        if (!state) {
            return { status: 'error', message: 'Playwright MCP 适配器未初始化，请先初始化工作区' };
        }
        if (abortSignal?.aborted) {
            return { status: 'error', code: 'tool_cancelled', message: 'Playwright 操作已取消，未执行' };
        }

        if (!state.connected) {
            // 自愈窗口内（超时后监督器正在退避重建）优先等它自己恢复，
            // 避免每次工具调用都重建整个 worker 进程。
            const recovered = await state.worker.waitForConnected(RECOVERY_WAIT_MS);
            if (recovered) {
                console.log(`${getTS()} [BrowserMcpAdapter] Worker recovered automatically, retrying ${nativeToolName}`);
            } else if (state.errorCount < CIRCUIT_BREAKER_THRESHOLD) {
                // 自动恢复没赶上，主动重建一次（熔断阈值内）
                console.log(`${getTS()} [BrowserMcpAdapter] Attempting reconnect...`);
                await this.connect(userId, workspaceRoot, scope);
            }

            const newState = this.connections.get(key);
            if (newState?.connected) {
                return await this.executeTool(agentToolName, params, userId, workspaceRoot, scope, undefined, abortSignal);
            }
            return {
                status: 'error',
                message: `Playwright MCP 未连接（${newState?.lastError || state.lastError || '未知原因'}）`,
            };
        }

        const timeout = resolvePlaywrightToolTimeout(nativeToolName, process.env, params || {});
        const startedAt = Date.now();

        try {
            const { params: callParams, rewrittenFrom, preparedUrl } = await this.prepareToolParams(
                nativeToolName,
                params || {},
                workspaceRoot,
                scope,
            );
            const result = await state.worker.callTool(nativeToolName, callParams, timeout, abortSignal);

            const duration = Date.now() - startedAt;
            console.log(`${getTS()} [BrowserMcpAdapter] ✅ ${agentToolName} (${duration}ms)`);

            const formatted = this.formatResult(result);
            this.noteSessionHealth(state, result, nativeToolName);
            return rewrittenFrom && preparedUrl
                ? this.restoreOriginalUrl(formatted, rewrittenFrom, preparedUrl)
                : formatted;
        } catch (err: any) {
            const duration = Date.now() - startedAt;
            state.errorCount += 1;
            state.lastError = String(err?.message || err);
            console.error(`${getTS()} [BrowserMcpAdapter] ❌ ${agentToolName} failed (${duration}ms): ${state.lastError}`);

            // 连接级故障（超时/进程退出/协议中断）由监督器负责重建，
            // 这里只需读取最新状态，避免把已自动恢复的连接误标为断开。
            state.connected = state.worker.getStatus().connected;

            const code = String(err?.code || 'tool_error');
            const browserReset = code === 'tool_timeout' || code === 'worker_timeout' || code === 'worker_exited';
            return {
                status: 'error',
                code,
                message: `Playwright 工具 "${nativeToolName}" 执行失败: ${state.lastError}`
                    + (browserReset ? '（浏览器已重启，所有标签页/未提交表单/会话型登录态可能丢失，请重新导航并校验页面）' : ''),
                toolName: agentToolName,
                durationMs: duration,
                browserReset,
            };
        }
    }

    /**
     * 直接调用 Playwright MCP 原生工具（供服务端编排使用）。
     * 与 executeTool 的区别：
     * - 返回原始文本（不做 formatResult 包装），供服务端解析
     * - 失败时抛出异常
     * - 支持自定义超时（导航类操作需要更长时间）
     */
    public async callNativeTool(
        userId: string,
        workspaceRoot: string,
        nativeToolName: string,
        args: Record<string, unknown>,
        timeoutMs: number = DEFAULT_TOOL_TIMEOUT,
        options: BrowserSessionScope | string, sessionDir?: string, abortSignal?: AbortSignal,
    ): Promise<{ text: string; isError: boolean }> {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        let state = this.connections.get(key);

        if (!state) {
            throw new Error('Playwright MCP 适配器未初始化，请先初始化工作区');
        }

        if (!state.connected) {
            const recovered = await state.worker.waitForConnected(RECOVERY_WAIT_MS);
            if (!recovered && state.errorCount < CIRCUIT_BREAKER_THRESHOLD) {
                await this.connect(userId, workspaceRoot, scope);
                state = this.connections.get(key);
            }
            if (!state || !state.connected) {
                throw new Error(`Playwright MCP 未连接（${state?.lastError || '未知原因'}）`);
            }
        }

        if (abortSignal?.aborted) throw abortSignal.reason || new Error('Playwright tool call cancelled');
        try {
            const { params: callArgs } = await this.prepareToolParams(nativeToolName, args || {}, workspaceRoot, scope);
            const result = await state.worker.callTool(nativeToolName, callArgs, timeoutMs, abortSignal);

            const res = result as Record<string, unknown>;
            const textParts: string[] = [];
            if (Array.isArray(res?.content)) {
                for (const item of res.content as Array<Record<string, unknown>>) {
                    if (item?.type === 'text' && typeof item.text === 'string') {
                        textParts.push(item.text);
                    }
                }
            }
            this.noteSessionHealth(state, result, nativeToolName);
            return { text: textParts.join('\n'), isError: Boolean(res?.isError) };
        } catch (err: any) {
            state.errorCount += 1;
            state.lastError = String(err?.message || err);
            state.connected = state.worker.getStatus().connected;
            throw err;
        }
    }

    /**
     * 格式化 MCP 工具返回结果
     *
     * 【Token 优化】成功路径返回纯文本 string，跳过 AgentTurnEngine 的 JSON.stringify，
     * 消除 MCP 协议包装（{type: "text", text: ...}）和 \n → \\n 双重转义（实测节省 ~15% token）。
     * 对标 read_file / list_files 的纯文本化优化。
     */
    private formatResult(raw: unknown): unknown {
        if (!raw || typeof raw !== 'object') {
            return String(raw);
        }

        const result = raw as Record<string, unknown>;
        const isError = Boolean(result.isError);

        // MCP 标准响应格式: { content: [{ type: "text", text: "..." }, ...] }
        if (result.content && Array.isArray(result.content)) {
            const textParts: string[] = [];
            for (const item of result.content as Array<Record<string, unknown>>) {
                if (item?.type === 'text' && typeof item.text === 'string') {
                    textParts.push(item.text);
                }
            }
            const text = textParts.join('\n');
            if (isError) {
                return {
                    status: 'error',
                    message: text || 'Unknown Playwright MCP error',
                    isError: true,
                };
            }
            // 成功路径：纯文本 string → AgentTurnEngine 跳过 JSON.stringify
            return text;
        }

        // 非标准响应：保留结构化对象（通常很小）
        return { status: 'success', ...result };
    }

    // ============================================================
    // 系统提示词生成
    // ============================================================

    /**
     * 生成 Playwright MCP 工具的系统提示词片段
     * 动态注入到 buildSystemPrompt 的 DYNAMIC SUFFIX 区域
     */
    buildSystemPrompt(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): string {
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);

        if (!state) {
            return [
                '### 浏览器自动化工具 (BROWSER AUTOMATION VIA PLAYWRIGHT MCP)',
                'Playwright MCP 适配器未初始化。浏览器自动化工具当前不可用。',
            ].join('\n');
        }

        if (!state.connected) {
            return [
                '### 浏览器自动化工具 (BROWSER AUTOMATION VIA PLAYWRIGHT MCP)',
                `❌ Playwright MCP 未连接 — ${state.lastError || '未知错误'}`,
                '浏览器自动化工具当前不可用，请检查 Playwright MCP 服务状态。',
            ].join('\n');
        }

        const lines: string[] = [
            '### 浏览器自动化 (PLAYWRIGHT MCP)',
            `✅ 已连接，${state.tools.length} 个工具可用。工具名统一前缀 \`playwright__\`；参数与用途见函数工具定义，此处不重复。调用方式与内置工具相同，Playwright 自动管理会话。`,
            '',
            '**使用策略**：',
            '- 优先 `playwright__browser_snapshot` 获取可访问性快照；超大页面用 `depth` 控制层级，必要时用 `filename` 落盘后读取，避免整页快照撑爆上下文。',
            '- 交互前先取最新快照，确认元素 ref 仍有效；点击/提交后不要假设成功，必须重新快照并校验业务结果。',
            '- 用 `playwright__browser_evaluate` 做定向数据抽取；DWR/AJAX 场景可等待页面业务标志、表格行数或 loading 消失，不要用固定 sleep 猜时间。',
            '- `playwright__browser_take_screenshot` 仅用于视觉留存，不用于数据采集。',
            '',
            '**旧式企业页面（JSP/DWR/frameset）**：',
            '- 多层 frameset/iframe：快照会给出 frame 内 ref；若等待的文字或元素不在主文档，先用快照定位所属 frame，再在对应 frame 内操作。`browser_evaluate` 默认只跑主 frame，跨 frame/跨域抽取需在脚本中遍历 `page.frames()`。',
            '- 多 Tab/弹窗：`window.open`、`target=_blank` 不会自动切换当前 tab。点击后执行 `browser_tabs` 的 `list`，再 `select` 目标 tab；不要继续对旧 tab 的快照操作。',
            '- alert/confirm/prompt/beforeunload：出现 modal state 时其他工具会被阻塞，必须用 `browser_handle_dialog` 接受或拒绝；处理后再重新快照。',
            '- 下载：文件保存到会话 output 目录；若返回未给出路径，用 `browser_evaluate` 检查下载入口或改用桌面文件选择器。',
            '- 慢提交/长轮询：单次操作超时后浏览器可能已重启，所有 tab、未提交表单和 JSESSIONID 等会话型登录态都可能丢失。收到“浏览器已重启”提示后必须重新导航、登录并校验页面，禁止沿用旧 ref。',
            '',
            '**📥 网页内容保存**：正文用 `browser_navigate` + `browser_evaluate` 提取后 `write_file` 写 .md（encoding: "utf-8"）；图片本地化到 `docs/images/` 并用相对路径引用。完整规范见 `read_skill("web-research")`。',
            '',
            '**🚫 截图禁令**：严禁用 `browser_take_screenshot` 截图「保存/下载/收藏」网页文章（不可检索、不可复制、体积巨大）。截图仅限：UI 视觉验收、调试布局样式、用户明确要求截图。内容采集必须用 `browser_evaluate` 提取文字后 `write_file`。',
            '',
            '**本地文件预览**：支持 `file://` 打开本地 HTML（已启用 `--allow-unrestricted-file-access`），格式 `file:///盘符:/路径/文件.html`（Windows）或 `file:///路径/文件.html`（Unix），页面相对路径资源可正常加载。需由开发服务器加载时先启动服务再用 `http://localhost:端口` 导航。',
            '',
            '**浏览器清理**：长任务/批量测试结束或用户明确要求时用 `playwright__browser_close`；仅关闭当前标签页用 `browser_tabs` 的 `close`。跨轮继续同一业务会话时不要每轮强制关闭，否则会丢失登录态。',
        ];

        return lines.join('\n');
    }

    /**
     * 获取 Playwright MCP 工具摘要列表
     */
    getToolSummaries(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): Array<{ name: string; description: string }> {
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);
        if (!state || !state.connected) return [];

        return state.tools.map((t) => ({
            name: buildPlaywrightToolName(t.name),
            description: t.description || '(无描述)',
        }));
    }

    // ============================================================
    // 辅助方法
    // ============================================================

    /**
     * 解析 Playwright MCP CLI 路径
     */
    private static resolveMcpCliPath(): string {
        const require = createRequire(import.meta.url);
        const pkgJsonPath = require.resolve('@playwright/mcp/package.json');
        const pkgRoot = path.dirname(pkgJsonPath);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const pkg = require(pkgJsonPath) as { bin?: string | Record<string, string> };
        const binValue = typeof pkg.bin === 'string'
            ? pkg.bin
            : (pkg.bin?.['playwright-mcp'] || 'cli.js');

        const cliPath = path.resolve(pkgRoot, binValue);
        if (existsSync(cliPath)) return cliPath;

        const fallback = path.resolve(pkgRoot, 'cli.js');
        if (existsSync(fallback)) return fallback;

        throw new Error(`Unable to locate Playwright MCP CLI. packageRoot=${pkgRoot}`);
    }
}
