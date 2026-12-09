/**
 * DesktopMcpAdapter — agent-desktop 桌面自动化适配器
 *
 * 设计理念：
 * - 纯适配器模式：不自己实现桌面控制，直接桥接 agent-desktop MCP 的原生工具
 *   （vercel-labs/agent-desktop，基于 OS 无障碍树，Windows 走 UI Automation，
 *   无需截图/像素匹配）。
 * - Agent 初始化阶段即建立连接，获取工具定义 / 资源定义 / 提示模板
 * - MCP Client 与它拉起的 agent-desktop CLI 托管在独立 Worker 进程里
 *   （DesktopWorkerClient 负责超时看门狗与退避重建），僵死时连进程树一起杀掉重建，
 *   不再拖垮主进程
 *
 * 架构参考：
 * - BrowserMcpAdapter 的 Client 管理 + 工具桥接模式（同构但独立）
 * - 遵循 user+workspace 隔离策略
 */

import { execSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition } from '@/services/ToolManager.js';
import { getBeijingLogTimePrefix } from '@/utils/TimeUtils.js';
import { DesktopWorkerClient } from '@/services/DesktopWorkerClient.js';
import { ChildProcessDesktopSpawner } from '@/services/childProcessDesktopSpawner.js';
import type {
    DesktopMcpLaunchConfig,
    DesktopNativePromptDescriptor,
    DesktopNativeResourceDescriptor,
    DesktopNativeToolDescriptor,
    DesktopWorkerSpawner,
} from '@/services/desktopWorkerProtocol.js';

const getTS = () => getBeijingLogTimePrefix();

// ============================================================
// 类型定义
// ============================================================

/** agent-desktop MCP 原生工具描述（与 Worker 协议共用同一结构） */
export type DesktopNativeTool = DesktopNativeToolDescriptor;
export type DesktopNativeResource = DesktopNativeResourceDescriptor;
export type DesktopNativePrompt = DesktopNativePromptDescriptor;

/** 可选调用形式；省略时只读取当前 Agent worker 注入的 session 环境。 */
export interface DesktopSessionScope {
    sessionId?: string;
    sessionDir?: string;
}

interface ResolvedDesktopSessionScope {
    sessionId: string;
    sessionDir: string;
}

/** 适配器连接状态 */
interface AdapterState {
    scope: ResolvedDesktopSessionScope;
    /**
     * Worker 监督器：MCP Client 与 agent-desktop CLI 都跑在独立进程里。
     * 这里只持有句柄，不再直接持有 transport/client。
     */
    worker: DesktopWorkerClient;
    connected: boolean;
    tools: DesktopNativeToolDescriptor[];
    resources: DesktopNativeResourceDescriptor[];
    prompts: DesktopNativePromptDescriptor[];
    lastConnectedAt: number;
    errorCount: number;
    lastError?: string;
}

// ============================================================
// 常量
// ============================================================

/** 桥接工具名前缀 */
export const DESKTOP_MCP_PREFIX = 'desktop';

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
 * 慢速工具：launch / wait / batch 等可能等待目标应用响应，真实耗时由调用方
 * timeout 决定；给宿主超时留出余量，避免把「还在正常等待」误判成僵死。
 */
const SLOW_TOOL_NAMES = new Set([
    'desktop_launch',
    'desktop_wait',
    'desktop_batch',
]);

/**
 * 计算单个工具调用的宿主超时。
 * 必须给 MCP CLI 自身的预算留出余量，否则会在 CLI 还正常工作时就把它杀掉。
 */
export function resolveDesktopToolTimeout(
    nativeToolName: string,
    env: NodeJS.ProcessEnv = process.env,
): number {
    const readPositive = (value: string | undefined, fallback: number): number => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };

    if (SLOW_TOOL_NAMES.has(nativeToolName)) {
        const slowBudget = readPositive(env.DESKTOP_MCP_TIMEOUT_SLOW, 60_000);
        return Math.max(DEFAULT_TOOL_TIMEOUT, slowBudget + 30_000);
    }
    const actionBudget = readPositive(env.DESKTOP_MCP_TIMEOUT_ACTION, 15_000);
    return Math.max(DEFAULT_TOOL_TIMEOUT, actionBudget + 20_000);
}

/** 构建桥接工具名 */
export function buildDesktopToolName(nativeToolName: string): string {
    return `${DESKTOP_MCP_PREFIX}${TOOL_NAME_SEPARATOR}${nativeToolName}`;
}

/** 解析桥接工具名 */
export function parseDesktopToolName(agentToolName: string): { nativeToolName: string } | null {
    const idx = agentToolName.indexOf(TOOL_NAME_SEPARATOR);
    if (idx <= 0) return null;
    const prefix = agentToolName.slice(0, idx);
    if (prefix !== DESKTOP_MCP_PREFIX) return null;
    return {
        nativeToolName: agentToolName.slice(idx + TOOL_NAME_SEPARATOR.length),
    };
}

/** 解析当前平台的 agent-desktop 原生二进制路径（优先于 Node 启动器） */
function resolveNativeBinaryName(): string {
    if (process.platform === 'win32') {
        return process.arch === 'arm64' ? 'agent-desktop-win32-arm64.exe' : 'agent-desktop-win32-x64.exe';
    }
    if (process.platform === 'darwin') {
        return process.arch === 'arm64' ? 'agent-desktop-darwin-arm64' : 'agent-desktop-darwin-x64';
    }
    return process.arch === 'arm64' ? 'agent-desktop-linux-arm64' : 'agent-desktop-linux-x64';
}

// ============================================================
// DesktopMcpAdapter
// ============================================================

export class DesktopMcpAdapter {
    private static instance: DesktopMcpAdapter;

    /**
     * Worker 启动器：Electron 主进程注入 utilityProcess 版本；
     * 未注入时（纯 Node / 本地调试）回退到 child_process.fork。
     */
    private static workerSpawner: DesktopWorkerSpawner | null = null;
    /** Worker bundle 路径；为空时按约定目录探测 */
    private static workerEntry: string | null = null;

    /** userId workspaceRoot → AdapterState */
    private connections = new Map<string, AdapterState>();
    /** key → 连续连接失败状态；不随 AdapterState 重建而清零。 */
    private connectionFailures = new Map<string, { count: number; retryAfter: number; lastError: string }>();

    private constructor() {}

    public static getInstance(): DesktopMcpAdapter {
        if (!DesktopMcpAdapter.instance) {
            DesktopMcpAdapter.instance = new DesktopMcpAdapter();
        }
        return DesktopMcpAdapter.instance;
    }

    /**
     * 注入 Worker 运行时（由 Electron 主进程在启动时调用）。
     * 不注入时自动使用 child_process 版本，保证非 Electron 环境同样具备隔离能力。
     */
    public static configureWorkerRuntime(options: {
        spawner?: DesktopWorkerSpawner | null;
        entry?: string | null;
    }): void {
        DesktopMcpAdapter.workerSpawner = options.spawner ?? null;
        DesktopMcpAdapter.workerEntry = options.entry ?? null;
    }

    /** 解析 Worker bundle 路径（开发/打包两种布局） */
    public static resolveWorkerEntry(): string | null {
        if (DesktopMcpAdapter.workerEntry && existsSync(DesktopMcpAdapter.workerEntry)) {
            return DesktopMcpAdapter.workerEntry;
        }
        const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath || '';
        const candidates = [
            path.resolve(process.cwd(), 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
            path.resolve(process.cwd(), 'workers', 'agentDesktopMcpWorker.cjs'),
            // 从仓库根目录启动（如独立 server 进程）时指向 electron 产物
            path.resolve(process.cwd(), 'electron', 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
            path.resolve(process.cwd(), '..', 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
            resourcesPath ? path.resolve(resourcesPath, 'workers', 'agentDesktopMcpWorker.cjs') : '',
        ].filter(Boolean);
        return candidates.find((candidate) => existsSync(candidate)) || null;
    }

    private static resolveWorkerSpawner(): DesktopWorkerSpawner {
        if (DesktopMcpAdapter.workerSpawner) return DesktopMcpAdapter.workerSpawner;
        const entry = DesktopMcpAdapter.resolveWorkerEntry();
        if (!entry) {
            throw new Error(
                '未找到 agent-desktop Worker bundle（agentDesktopMcpWorker.cjs）。'
                + '请先执行 `pnpm --filter deepseek-ide-agent-electron run build:desktop-worker`。',
            );
        }
        DesktopMcpAdapter.workerSpawner = new ChildProcessDesktopSpawner({ entry, env: process.env });
        return DesktopMcpAdapter.workerSpawner;
    }

    private static resolveScope(
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
    ): ResolvedDesktopSessionScope {
        const clean = (value: string | undefined): string => String(value || '').trim();
        const explicitId = clean(typeof options === 'string' ? options : options.sessionId);
        const explicitDir = clean(sessionDir) || clean(typeof options === 'string' ? undefined : options.sessionDir);
        if (explicitId || explicitDir) {
            if (!explicitId || !explicitDir) {
                throw new Error('Desktop MCP explicit sessionId/sessionDir must be provided together');
            }
            return { sessionId: explicitId, sessionDir: path.resolve(explicitDir) };
        }
        const resolved = {
            sessionId: clean(process.env.AGENT_SESSION_ID),
            sessionDir: clean(process.env.AGENT_SESSION_DIR),
        };
        if (!resolved.sessionId || !resolved.sessionDir) {
            throw new Error('Desktop MCP requires non-empty Agent sessionId and sessionDir');
        }
        return { sessionId: resolved.sessionId, sessionDir: path.resolve(resolved.sessionDir) };
    }

    /** sessionId/sessionDir 是连接键的必需部分，不允许 user/default 合并。 */
    private static sessionKey(
        scope: ResolvedDesktopSessionScope,
        userId: string,
        workspaceRoot: string,
    ): string {
        return `${scope.sessionId}\u0000${scope.sessionDir}\u0000${userId}\u0000${workspaceRoot}`;
    }

    // ============================================================
    // 生命周期管理
    // ============================================================

    /**
     * 为指定用户+workspace 连接 agent-desktop MCP 服务器
     * 应在 workspace 初始化时调用（与 McpService.connectAll / BrowserMcpAdapter.connect 同级）
     */
    async connect(
        userId: string,
        workspaceRoot: string,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
    ): Promise<void> {
        const scope = DesktopMcpAdapter.resolveScope(options, sessionDir);
        const key = DesktopMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const failure = this.connectionFailures.get(key);
        if (failure && failure.count >= CIRCUIT_BREAKER_THRESHOLD && failure.retryAfter > Date.now()) {
            console.warn(
                `${getTS()} [DesktopMcpAdapter] Circuit open; skip reconnect for ${Math.ceil((failure.retryAfter - Date.now()) / 1000)}s`
                + ` (${failure.lastError})`,
            );
            return;
        }

        // 已有连接则跳过
        if (this.connections.has(key)) {
            const existing = this.connections.get(key)!;
            if (existing.connected) {
                console.log(`${getTS()} [DesktopMcpAdapter] Already connected for user ${userId} @ ${workspaceRoot}`);
                return;
            }
            // 连接断开则清理重建
            await this.disconnect(userId, workspaceRoot, scope);
        }

        const startedAt = Date.now();
        console.log(`${getTS()} [DesktopMcpAdapter] Connecting agent-desktop MCP for user ${userId} @ ${workspaceRoot}...`);

        let spawner: DesktopWorkerSpawner;
        try {
            spawner = DesktopMcpAdapter.resolveWorkerSpawner();
        } catch (err: any) {
            // Worker bundle 缺失属于部署问题，直接失败并保留原状态，不抛给调用方
            console.error(`${getTS()} [DesktopMcpAdapter] ❌ Worker runtime unavailable: ${err?.message || err}`);
            return;
        }

        const state: AdapterState = {
            scope,
            worker: new DesktopWorkerClient({
                spawner,
                scope: { ...scope, userId, workspaceRoot },
                onStateChange: (connected, reason) => {
                    const current = this.connections.get(key);
                    if (!current || current !== state) return;
                    if (connected !== current.connected) {
                        console.log(
                            `${getTS()} [DesktopMcpAdapter] Worker state → ${connected ? 'connected' : 'disconnected'}`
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
                `${getTS()} [DesktopMcpAdapter] ✅ Connected agent-desktop MCP via worker `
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
            console.error(`${getTS()} [DesktopMcpAdapter] ❌ Failed to connect: ${state.lastError}`);

            // 连接失败不保留半死状态：杀掉 worker，下次 connect 会重新拉起干净进程
            try { await state.worker.dispose(); } catch {}
        }
    }

    /**
     * 构建 agent-desktop MCP 启动配置。
     *
     * 优先使用平台原生二进制（bin/agent-desktop-<platform>-<arch>[.exe]）直接
     * 启动 `mcp` 子命令，绕过 npm 的 Node 启动器（每次调用省 ~125ms）。
     * 找不到原生二进制时回退到 PATH 上的 `agent-desktop` 命令。
     *
     * 注意：不经过 Node 启动器时 command 就是 .exe 本身，args 为 ['mcp', ...]。
     */
    private async buildLaunchConfig(
        workspaceRoot: string,
        scope: ResolvedDesktopSessionScope,
    ): Promise<DesktopMcpLaunchConfig> {
        const sessionRoot = path.join(scope.sessionDir, 'tools', 'desktop');
        const outputRoot = path.join(sessionRoot, 'output');
        const tempRoot = path.join(sessionRoot, 'temp');
        await Promise.all([
            fs.mkdir(outputRoot, { recursive: true }),
            fs.mkdir(tempRoot, { recursive: true }),
        ]);

        const env: Record<string, string> = {
            ...(process.env as Record<string, string>),
            AGENT_SESSION_ID: scope.sessionId,
            AGENT_SESSION_DIR: scope.sessionDir,
            DESKTOP_SESSION_ID: scope.sessionId,
            DESKTOP_SESSION_DIR: scope.sessionDir,
            AGENT_DESKTOP_OUTPUT_DIR: outputRoot,
            TEMP: tempRoot,
            TMP: tempRoot,
        };

        // 允许显式 headed（物理移动鼠标/抢占焦点）；默认无头，操作在后台进行
        const args: string[] = ['mcp'];
        if (String(process.env.DESKTOP_MCP_HEADED || '').toLowerCase() === 'true') {
            args.push('--headed');
        }

        const nativeBin = DesktopMcpAdapter.resolveNativeBinary();
        if (nativeBin) {
            return { command: nativeBin, args, cwd: workspaceRoot, env };
        }

        // 回退：PATH 上的 agent-desktop（经 Node 启动器，首次启动稍慢）
        const fallback = process.platform === 'win32' ? 'agent-desktop.cmd' : 'agent-desktop';
        console.warn(`${getTS()} [DesktopMcpAdapter] 未找到原生二进制，回退到 PATH 命令 ${fallback}`);
        return { command: fallback, args, cwd: workspaceRoot, env };
    }

    /**
     * 解析 agent-desktop 平台原生二进制。
     * 依据：环境变量 AGENT_DESKTOP_BIN > npm 全局根 bin/ > PATH 候选。
     */
    private static resolveNativeBinary(): string | null {
        const binaryName = resolveNativeBinaryName();
        const candidates: string[] = [];

        // 1. 显式配置优先
        if (process.env.AGENT_DESKTOP_BIN && existsSync(process.env.AGENT_DESKTOP_BIN)) {
            return process.env.AGENT_DESKTOP_BIN;
        }

        // 2. npm 全局根下的 bin 目录
        try {
            const npmRoot = execSync('npm root -g', { encoding: 'utf8', windowsHide: true }).trim();
            if (npmRoot) {
                candidates.push(path.join(npmRoot, 'agent-desktop', 'bin', binaryName));
            }
        } catch {
            // npm 不可用则跳过
        }

        // 3. 常见全局安装前缀（Windows qianfan/standard npm、Unix）
        const home = process.env.USERPROFILE || process.env.HOME || '';
        if (home) {
            candidates.push(
                path.join(home, 'AppData', 'Roaming', 'npm', 'node_modules', 'agent-desktop', 'bin', binaryName),
                path.join(home, 'AppData', 'Roaming', 'qianfan-desktop-app', 'lightsandbox', 'node', 'node_modules', 'agent-desktop', 'bin', binaryName),
                path.join('/usr', 'local', 'lib', 'node_modules', 'agent-desktop', 'bin', binaryName),
            );
        }

        const found = candidates.find((candidate) => candidate && existsSync(candidate));
        return found || null;
    }

    /**
     * 断开指定用户+workspace 的 agent-desktop MCP 连接
     */
    async disconnect(
        userId: string,
        workspaceRoot: string,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
    ): Promise<void> {
        const scope = DesktopMcpAdapter.resolveScope(options, sessionDir);
        const key = DesktopMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const state = this.connections.get(key);
        if (!state) return;

        console.log(`${getTS()} [DesktopMcpAdapter] Disconnecting agent-desktop MCP for user ${userId} @ ${workspaceRoot}`);
        try { await state.worker.dispose(); } catch (err: any) {
            console.warn(`${getTS()} [DesktopMcpAdapter] Worker dispose failed: ${err?.message || err}`);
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

    /** 获取连接状态 */
    getConnectionState(
        userId: string,
        workspaceRoot: string,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
    ): AdapterState | undefined {
        const scope = DesktopMcpAdapter.resolveScope(options, sessionDir);
        return this.connections.get(DesktopMcpAdapter.sessionKey(scope, userId, workspaceRoot));
    }

    /** 判断是否已连接 */
    isConnected(
        userId: string,
        workspaceRoot: string,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
    ): boolean {
        return this.getConnectionState(userId, workspaceRoot, options, sessionDir)?.connected ?? false;
    }

    // ============================================================
    // 工具桥接
    // ============================================================

    /**
     * 生成所有 agent-desktop MCP 桥接工具的 ToolDefinition
     * 在 Agent 初始化阶段调用，注册到 ToolManager
     */
    getBridgeToolDefinitions(
        userId: string,
        workspaceRoot: string,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
    ): ToolDefinition[] {
        const scope = DesktopMcpAdapter.resolveScope(options, sessionDir);
        const state = this.getConnectionState(userId, workspaceRoot, scope);
        if (!state || !state.connected) {
            console.warn(`${getTS()} [DesktopMcpAdapter] Not connected, returning 0 bridge tools`);
            return [];
        }

        const definitions: ToolDefinition[] = [];

        for (const nativeTool of state.tools) {
            const agentName = buildDesktopToolName(nativeTool.name);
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
                    // context 显式 scope 优先；字段缺省时继续使用定义绑定的完整 scope，绝不拆散或丢失。
                    const executionScope = context?.sessionId || context?.sessionDir
                        ? { sessionId: context?.sessionId, sessionDir: context?.sessionDir }
                        : scope;
                    return await this.executeTool(
                        agentName, params, resolvedUserId, wsRoot, executionScope, undefined, context?.abortSignal,
                    );
                },
            });
        }

        console.log(`${getTS()} [DesktopMcpAdapter] Built ${definitions.length} agent-desktop bridge tool definitions`);
        return definitions;
    }

    /** 构建桥接工具的描述文本 */
    private buildToolDescription(nativeTool: DesktopNativeTool): string {
        return nativeTool.description?.trim() || nativeTool.name;
    }

    // ============================================================
    // 工具执行
    // ============================================================

    /** 执行 agent-desktop MCP 工具调用 */
    async executeTool(
        agentToolName: string,
        params: Record<string, unknown>,
        userId: string,
        workspaceRoot: string,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
        abortSignal?: AbortSignal,
    ): Promise<unknown> {
        const parsed = parseDesktopToolName(agentToolName);
        if (!parsed) {
            return { status: 'error', message: `无效的桌面自动化工具名: ${agentToolName}` };
        }

        const { nativeToolName } = parsed;
        const scope = DesktopMcpAdapter.resolveScope(options, sessionDir);
        const key = DesktopMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const state = this.connections.get(key);

        if (!state) {
            return { status: 'error', message: 'agent-desktop MCP 适配器未初始化，请先初始化工作区' };
        }
        if (abortSignal?.aborted) {
            return { status: 'error', code: 'tool_cancelled', message: '桌面操作已取消，未执行' };
        }

        if (!state.connected) {
            // 自愈窗口内优先等它自己恢复，避免每次工具调用都重建整个 worker 进程。
            const recovered = await state.worker.waitForConnected(RECOVERY_WAIT_MS);
            if (recovered) {
                console.log(`${getTS()} [DesktopMcpAdapter] Worker recovered automatically, retrying ${nativeToolName}`);
            } else if (state.errorCount < CIRCUIT_BREAKER_THRESHOLD) {
                console.log(`${getTS()} [DesktopMcpAdapter] Attempting reconnect...`);
                await this.connect(userId, workspaceRoot, scope);
            }

            const newState = this.connections.get(key);
            if (newState?.connected) {
                return await this.executeTool(agentToolName, params, userId, workspaceRoot, scope, undefined, abortSignal);
            }
            return {
                status: 'error',
                message: `agent-desktop MCP 未连接（${newState?.lastError || state.lastError || '未知原因'}）`,
            };
        }

        const timeout = resolveDesktopToolTimeout(nativeToolName);
        const startedAt = Date.now();

        try {
            const result = await state.worker.callTool(nativeToolName, params || {}, timeout, abortSignal);

            const duration = Date.now() - startedAt;
            console.log(`${getTS()} [DesktopMcpAdapter] ✅ ${agentToolName} (${duration}ms)`);

            return this.formatResult(result);
        } catch (err: any) {
            const duration = Date.now() - startedAt;
            state.errorCount += 1;
            state.lastError = String(err?.message || err);
            console.error(`${getTS()} [DesktopMcpAdapter] ❌ ${agentToolName} failed (${duration}ms): ${state.lastError}`);

            // 连接级故障（超时/进程退出/协议中断）由监督器负责重建，
            // 这里只需读取最新状态，避免把已自动恢复的连接误标为断开。
            state.connected = state.worker.getStatus().connected;

            const code = String(err?.code || 'tool_error');
            return {
                status: 'error',
                code,
                message: `桌面自动化工具 "${nativeToolName}" 执行失败: ${state.lastError}`
                    + (code === 'tool_timeout' || code === 'worker_timeout' || code === 'worker_exited'
                        ? '（桌面通道已重启；若动作可能已部分执行，请重新快照确认当前界面再继续）'
                        : ''),
                toolName: agentToolName,
                durationMs: duration,
            };
        }
    }

    /**
     * 直接调用 agent-desktop MCP 原生工具（供服务端编排使用）。
     * 返回原始文本（不做 formatResult 包装），失败时抛出异常。
     */
    public async callNativeTool(
        userId: string,
        workspaceRoot: string,
        nativeToolName: string,
        args: Record<string, unknown>,
        timeoutMs: number = DEFAULT_TOOL_TIMEOUT,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
        abortSignal?: AbortSignal,
    ): Promise<{ text: string; isError: boolean }> {
        const scope = DesktopMcpAdapter.resolveScope(options, sessionDir);
        const key = DesktopMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        let state = this.connections.get(key);

        if (!state) {
            throw new Error('agent-desktop MCP 适配器未初始化，请先初始化工作区');
        }

        if (!state.connected) {
            const recovered = await state.worker.waitForConnected(RECOVERY_WAIT_MS);
            if (!recovered && state.errorCount < CIRCUIT_BREAKER_THRESHOLD) {
                await this.connect(userId, workspaceRoot, scope);
                state = this.connections.get(key);
            }
            if (!state || !state.connected) {
                throw new Error(`agent-desktop MCP 未连接（${state?.lastError || '未知原因'}）`);
            }
        }

        if (abortSignal?.aborted) throw abortSignal.reason || new Error('Desktop tool call cancelled');
        try {
            const result = await state.worker.callTool(nativeToolName, args || {}, timeoutMs, abortSignal);

            const res = result as Record<string, unknown>;
            const textParts: string[] = [];
            if (Array.isArray(res?.content)) {
                for (const item of res.content as Array<Record<string, unknown>>) {
                    if (item?.type === 'text' && typeof item.text === 'string') {
                        textParts.push(item.text);
                    }
                }
            }
            return { text: textParts.join('\n'), isError: Boolean(res?.isError) };
        } catch (err: any) {
            state.errorCount += 1;
            state.lastError = String(err?.message || err);
            state.connected = state.worker.getStatus().connected;
            throw err;
        }
    }

    /**
     * 格式化 MCP 工具返回结果。
     *
     * 【Token 优化】成功路径返回纯文本 string，跳过 AgentTurnEngine 的 JSON.stringify，
     * 消除 MCP 协议包装（{type: "text", text: ...}）和 \n → \\n 双重转义。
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
                    message: text || 'Unknown agent-desktop MCP error',
                    isError: true,
                };
            }
            return text;
        }

        // 非标准响应：保留结构化对象（通常很小）
        return { status: 'success', ...result };
    }

    // ============================================================
    // 系统提示词生成
    // ============================================================

    /**
     * 生成 agent-desktop 工具的系统提示词片段
     * 动态注入到 buildSystemPrompt 的 DYNAMIC SUFFIX 区域
     */
    buildSystemPrompt(
        userId: string,
        workspaceRoot: string,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
    ): string {
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);

        if (!state) {
            return [
                '### 桌面自动化工具 (DESKTOP AUTOMATION VIA AGENT-DESKTOP)',
                'agent-desktop MCP 适配器未初始化。桌面自动化工具当前不可用。',
            ].join('\n');
        }

        if (!state.connected) {
            return [
                '### 桌面自动化工具 (DESKTOP AUTOMATION VIA AGENT-DESKTOP)',
                `❌ agent-desktop MCP 未连接 — ${state.lastError || '未知错误'}`,
                '桌面自动化工具当前不可用，请检查 agent-desktop 服务状态（`agent-desktop status`）。',
            ].join('\n');
        }

        const lines: string[] = [
            '### 桌面自动化 (AGENT-DESKTOP, 无需截图)',
            `✅ 已连接，${state.tools.length} 个工具可用。工具名统一前缀 \`desktop__\`；参数与用途见函数工具定义。基于操作系统无障碍树（Windows UI Automation），无需截图或像素匹配即可操作真实桌面应用。`,
            '',
            '**核心循环**（observe → act → verify）：',
            '1. `desktop__desktop_snapshot` 用 `--app <应用名> -i` 获取可交互元素快照，每个元素带 `ref`（形如 `@s8f3k2p9:e8`）。',
            '2. `desktop__desktop_click` / `desktop__desktop_type` / `desktop__desktop_set_value` 等作用于 ref。',
            '3. 再次 `desktop__desktop_snapshot` 重新观察，确认操作结果。',
            '',
            '**关键规则**：',
            '- ref 属于其快照：UI 变化后旧 ref 返回 `STALE_REF`，必须重新快照取新 ref。裸 `@e8`（无快照前缀）会被拒绝。',
            '- 操作默认无头：通过无障碍 API 执行，不移动物理鼠标、不抢键盘焦点；确需物理输入时才用 `--headed`（DESKTOP_MCP_HEADED=true）。',
            '- 失败重试仅当 `error.disposition.retry` 为 `safe`。',
            '- 用 `desktop__desktop_list_apps` / `desktop__desktop_list_windows` 发现可操作的窗口；`desktop__desktop_launch` 启动应用。',
            '- 多窗口同名时若返回 `AMBIGUOUS_TARGET`，先用 `desktop__desktop_list_windows` 获取 window id，再用带 `--window-id`/对应参数的调用消歧；操作后重新快照确认落在正确窗口。',
            '- 何时从浏览器切到桌面：文件选择器、HTTP Basic 认证、证书/打印/另存为等 Chromium 原生 UI 可能需要桌面工具；JS alert/confirm/prompt 仍优先用 Playwright 的 `browser_handle_dialog`，不要盲试桌面快照。',
            '- Playwright 点击触发系统文件选择器时，不要继续重复点击浏览器元素；先确认对话框已出现，再用桌面快照定位并填写路径。',
            '',
            '**⚠️ 高影响操作**：桌面自动化直接驱动真实应用，涉及删除/发送/提交等不可逆动作前必须先取得用户明确确认。快照、剪贴板、截图可能含私密内容，禁止写入公共日志或上传。',
        ];

        return lines.join('\n');
    }

    /** 获取 agent-desktop 工具摘要列表 */
    getToolSummaries(
        userId: string,
        workspaceRoot: string,
        options: DesktopSessionScope | string = {},
        sessionDir?: string,
    ): Array<{ name: string; description: string }> {
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);
        if (!state || !state.connected) return [];

        return state.tools.map((t) => ({
            name: buildDesktopToolName(t.name),
            description: t.description || '(无描述)',
        }));
    }
}
