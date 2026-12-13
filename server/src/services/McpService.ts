/**
 * McpService — MCP 工具集成核心服务
 *
 * 职责：
 *  - 扫描 workspace .mcp/ 目录，加载并校验 JSON 配置
 *  - 管理 MCP Client 生命周期（连接/重连/熔断/清理）
 *  - 将原生 MCP 工具桥接为 Agent ToolDefinition
 *  - 生成系统提示词片段（注入 buildSystemPrompt）
 *  - 执行 MCP 工具调用并格式化结果
 *
 * 设计参考：
 *  - SkillService 的目录扫描 + 缓存模式
 *  - BrowserAutomationTools 的 MCP Client 管理模式
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ToolDefinition } from '@/services/ToolManager.js';
import { validateAndExtractConfig } from '@/utils/McpConfigValidator.js';
import { resolveEnvPlaceholders } from '@/utils/McpEnvResolver.js';
import { formatBeijingIso, getBeijingLogTimePrefix } from '@/utils/TimeUtils.js';
import type {
    McpServerConfig,
    McpClientState,
    McpNativeTool,
    McpLoadResult,
    McpToolGroupSummary,
} from '@/types/mcp.js';
import { buildMcpAgentToolName, parseMcpAgentToolName } from '@/types/mcp.js';

const getTS = () => getBeijingLogTimePrefix();

/** .mcp 配置目录名 */
const MCP_CONFIG_DIR = '.mcp';

/** 配置文件扩展名 */
const MCP_CONFIG_EXT = '.json';

/** 最大 MCP 服务器数 */
const MAX_MCP_SERVERS = 20;

/** 默认工具调用超时（ms） */
const DEFAULT_TOOL_TIMEOUT = 30_000;

/** 连接失败熔断阈值（连续失败 N 次后不再重试） */
const CIRCUIT_BREAKER_THRESHOLD = 3;

export interface McpSessionScope {
    sessionId?: string;
    sessionDir?: string;
}

interface ResolvedMcpSessionScope {
    sessionId: string;
    sessionDir: string;
}

export class McpService {
    private static instance: McpService;

    /** userId\u0000workspaceRoot → McpClientState[] 映射（用户级别隔离） */
    private sessionClients = new Map<string, McpClientState[]>();

    /** workspaceRoot → 配置缓存（5 秒 TTL，配置在所有用户间共享） */
    private configCache = new Map<string, { configs: McpServerConfig[]; errors: Array<{ file: string; error: string }>; timestamp: number }>();
    private readonly CONFIG_CACHE_TTL = 10_000;

    private constructor() {}

    public static getInstance(): McpService {
        if (!McpService.instance) {
            McpService.instance = new McpService();
        }
        return McpService.instance;
    }

    private static resolveScope(
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): ResolvedMcpSessionScope {
        const clean = (value: string | undefined): string => String(value || '').trim();
        const explicitId = clean(typeof options === 'string' ? options : options.sessionId);
        const explicitDir = clean(sessionDir) || clean(typeof options === 'string' ? undefined : options.sessionDir);
        if (explicitId || explicitDir) {
            if (!explicitId || !explicitDir) {
                throw new Error('MCP explicit sessionId/sessionDir must be provided together');
            }
            return { sessionId: explicitId, sessionDir: explicitDir };
        }
        const scope = {
            sessionId: clean(process.env.AGENT_SESSION_ID),
            sessionDir: clean(process.env.AGENT_SESSION_DIR),
        };
        if (!scope.sessionId || !scope.sessionDir) {
            throw new Error('MCP requires non-empty Agent sessionId and sessionDir');
        }
        return scope;
    }

    /** 每个 Agent session + server 都持有独立 stdio transport；配置缓存仍可 workspace 共享。 */
    private static sessionKey(
        scope: ResolvedMcpSessionScope,
        userId: string,
        workspaceRoot: string,
    ): string {
        return `${scope.sessionId}\u0000${scope.sessionDir}\u0000${userId}\u0000${workspaceRoot}`;
    }

    // ============================================================
    // 配置加载（workspace 级别，用户间共享）
    // ============================================================

    /**
     * 扫描 workspace 的 .mcp/ 目录，解析所有 JSON 配置文件
     * 结果会被缓存（5 秒 TTL）
     */
    async loadWorkspaceMcpConfigs(workspaceRoot: string): Promise<McpLoadResult> {
        const now = Date.now();
        const cached = this.configCache.get(workspaceRoot);
        if (cached && (now - cached.timestamp < this.CONFIG_CACHE_TTL)) {
            return { configs: cached.configs, errors: cached.errors };
        }

        const configs: McpServerConfig[] = [];
        const errors: Array<{ file: string; error: string }> = [];
        const mcpDir = path.join(workspaceRoot, MCP_CONFIG_DIR);

        try {
            const stat = await fs.stat(mcpDir);
            if (!stat.isDirectory()) {
                this.configCache.set(workspaceRoot, { configs, errors, timestamp: now });
                return { configs, errors };
            }

            const entries = await fs.readdir(mcpDir, { withFileTypes: true });
            const jsonFiles = entries
                .filter((e) => e.isFile() && e.name.endsWith(MCP_CONFIG_EXT))
                .sort((a, b) => a.name.localeCompare(b.name))
                .slice(0, MAX_MCP_SERVERS);

            if (entries.length > MAX_MCP_SERVERS) {
                console.warn(`${getTS()} [McpService] .mcp/ contains ${entries.length} config files, only first ${MAX_MCP_SERVERS} loaded.`);
            }

            for (const file of jsonFiles) {
                const filePath = path.join(mcpDir, file.name);
                try {
                    const raw = await fs.readFile(filePath, 'utf-8');
                    let parsed: unknown;
                    try {
                        parsed = JSON.parse(raw);
                    } catch {
                        errors.push({ file: file.name, error: 'JSON 解析失败' });
                        continue;
                    }

                    const result = validateAndExtractConfig(parsed, file.name);
                    if (result.valid && result.config) {
                        // 解析环境变量占位符
                        if (result.config.env) {
                            result.config.env = resolveEnvPlaceholders(result.config.env);
                        }
                        configs.push(result.config);
                        console.log(`${getTS()} [McpService] Loaded MCP config: ${result.config.name} (${file.name})`);
                    }
                    if (result.errors.length > 0) {
                        for (const err of result.errors) {
                            errors.push({ file: file.name, error: err });
                        }
                    }
                } catch (err: any) {
                    errors.push({ file: file.name, error: `读取失败: ${err.message || err}` });
                }
            }
        } catch (err: any) {
            if (err.code !== 'ENOENT') {
                console.warn(`${getTS()} [McpService] Failed to read .mcp/ directory: ${err.message || err}`);
            }
            // .mcp/ 目录不存在是正常情况，不算错误
        }

        this.configCache.set(workspaceRoot, { configs, errors, timestamp: now });
        console.log(`${getTS()} [McpService] Loaded ${configs.length} MCP configs from ${workspaceRoot}/${MCP_CONFIG_DIR}/ (${errors.length} errors)`);
        return { configs, errors };
    }

    /** 配置缓存（10s TTL）在用户编辑 .mcp/*.json 后需要立即失效。 */
    invalidateConfigCache(workspaceRoot?: string): void {
        if (workspaceRoot) this.configCache.delete(workspaceRoot);
        else this.configCache.clear();
    }

    /**
     * 获取已缓存的配置（不扫描文件系统）
     */
    getCachedConfigs(workspaceRoot: string): McpServerConfig[] {
        return this.configCache.get(workspaceRoot)?.configs ?? [];
    }

    // ============================================================
    // 生命周期管理（session 级别，userId 隔离）
    // ============================================================

    /**
     * 为指定用户+workspace 连接所有 MCP 服务器
     * 应在 workspace 初始化 / 切换时调用
     *
     * 每轮对话开始前 AgentService.registerMcpTools 都会调用本方法：如果配置没变就直接复用
     * 已连接的子进程。旧实现无条件 disconnectAll + 逐个重连，等于每条用户消息都杀掉并重启
     * 全部 MCP 服务器（npx 类服务器启动需数秒），对话明显变慢，服务器侧会话状态也会丢失。
     */
    async connectAll(
        userId: string,
        workspaceRoot: string,
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): Promise<void> {
        const scope = McpService.resolveScope(options, sessionDir);
        const { configs } = await this.loadWorkspaceMcpConfigs(workspaceRoot);
        const key = McpService.sessionKey(scope, userId, workspaceRoot);
        const existing = this.sessionClients.get(key) ?? [];

        if (this.isReusableSession(existing, configs)) {
            console.log(`${getTS()} [McpService] Reusing ${existing.length} connected MCP servers for user ${userId} @ ${workspaceRoot}`);
            return;
        }

        // 部分复用：只保留仍存活且配置指纹一致的 state，缺失或改配的服务器单独重连。
        // 旧实现一旦有任何服务器失败就 disconnectAll 整组重来，一个 npx 服务器起不来
        // 会把同组正常服务器的进程和会话状态一起清掉。
        const reusable = new Map<string, McpClientState>();
        for (const state of existing) {
            if (state.connected) reusable.set(McpService.configFingerprint(state.config), state);
        }

        const reused = new Set<McpClientState>();
        const states: McpClientState[] = [];
        for (const config of configs) {
            const fingerprint = McpService.configFingerprint(config);
            const match = reusable.get(fingerprint);
            if (match) {
                reusable.delete(fingerprint);
                reused.add(match);
                states.push(match);
                continue;
            }
            states.push(await this.connectOne(config, scope));
        }

        if (configs.length === 0) {
            // 只断开当前 session，不影响同 user/workspace 的其他 session。
            if (this.sessionClients.get(key) === existing) this.sessionClients.delete(key);
        } else {
            this.sessionClients.set(key, states);
        }

        // 配置已删除 / 指纹变化 / 上次未连上的旧 state：单独关闭，不波及复用下来的服务器。
        for (const state of existing) {
            if (reused.has(state)) continue;
            try { await state.transport?.close(); } catch {}
            try { await state.client?.close(); } catch {}
        }

        if (configs.length === 0) return;

        const connectedCount = states.filter((s) => s.connected).length;
        console.log(`${getTS()} [McpService] Connected ${connectedCount}/${states.length} MCP servers for user ${userId} @ ${workspaceRoot}`);
    }

    /** 已连接的 session 只有在「配置完全一致且全部存活」时才可复用。 */
    private isReusableSession(states: McpClientState[], configs: McpServerConfig[]): boolean {
        if (states.length === 0 || states.length !== configs.length) return false;
        for (let index = 0; index < configs.length; index++) {
            const state = states[index];
            if (!state?.connected) return false;
            if (McpService.configFingerprint(state.config) !== McpService.configFingerprint(configs[index])) return false;
        }
        return true;
    }

    private static configFingerprint(config: McpServerConfig): string {
        const env = Object.entries(config.env || {}).sort(([left], [right]) => left.localeCompare(right));
        return JSON.stringify([
            config.name,
            config.command,
            config.args || [],
            env,
            config.timeout ?? null,
            config.autoApprove || [],
        ]);
    }

    /**
     * 连接单个 MCP 服务器
     */
    private async connectOne(
        config: McpServerConfig,
        scope: ResolvedMcpSessionScope,
    ): Promise<McpClientState> {
        const startedAt = Date.now();
        console.log(`${getTS()} [McpService] Connecting MCP server "${config.name}" (${config.command} ${config.args?.join(' ')})...`);

        const state: McpClientState = {
            config,
            client: null as any,
            transport: null as any,
            connected: false,
            tools: [],
            lastConnectedAt: 0,
            errorCount: 0,
        };

        // connect 成功但 listTools 失败时 state 还没赋值，catch 里的 state.transport?.close() 是空操作，
        // 已经 spawn 并握手的 MCP 子进程就会无人关闭。用局部句柄兜住任何一步的失败。
        let pendingClient: any = null;
        let pendingTransport: any = null;

        try {
            const transport = new StdioClientTransport({
                command: config.command,
                args: config.args,
                env: {
                    ...(config.env || {}),
                    AGENT_SESSION_ID: scope.sessionId,
                    AGENT_SESSION_DIR: scope.sessionDir,
                },
            });

            const client = new Client(
                { name: `deepseek-ide-agent__${config.name}__${scope.sessionId}`, version: '1.0.0' },
                { capabilities: {} },
            );

            pendingClient = client;
            pendingTransport = transport;
            await client.connect(transport);

            // 获取工具列表
            const toolsResult = await client.listTools();
            const tools: McpNativeTool[] = (toolsResult?.tools || []).map((t: any) => ({
                name: String(t.name || ''),
                description: typeof t.description === 'string' ? t.description : undefined,
                inputSchema: {
                    type: 'object' as const,
                    properties: (t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema))
                        ? (t.inputSchema.properties as Record<string, any> || {})
                        : {},
                    required: Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [],
                },
            }));

            state.client = client;
            state.transport = transport;
            state.connected = true;
            state.tools = tools;
            state.lastConnectedAt = startedAt;
            state.errorCount = 0;

            const duration = Date.now() - startedAt;
            console.log(`${getTS()} [McpService] ✅ Connected "${config.name}" (${tools.length} tools, ${duration}ms)`);
        } catch (err: any) {
            state.connected = false;
            state.errorCount = 1;
            state.lastError = String(err?.message || err);
            console.error(`${getTS()} [McpService] ❌ Failed to connect "${config.name}": ${state.lastError}`);

            // 尝试清理：state 尚未赋值，必须用局部句柄，否则子进程无人关闭。
            try { await pendingClient?.close(); } catch { /* 已退出 */ }
            try { await pendingTransport?.close(); } catch { /* 已退出 */ }
            pendingClient = null;
            pendingTransport = null;
        }

        return state;
    }

    /**
     * 断开指定用户+workspace 的所有 MCP 连接
     */
    async disconnectAll(
        userId: string,
        workspaceRoot: string,
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): Promise<void> {
        const scope = McpService.resolveScope(options, sessionDir);
        const key = McpService.sessionKey(scope, userId, workspaceRoot);
        const states = this.sessionClients.get(key);
        if (!states || states.length === 0) return;

        console.log(`${getTS()} [McpService] Disconnecting ${states.length} MCP servers for user ${userId} @ ${workspaceRoot}`);
        // 先按身份摘掉 entry 再关闭：并发 connectAll 可能在这段 await 期间写入新 states，
        // 无条件 delete(key) 会把刚建好的连接摘掉且不关，子进程就此失联。
        if (this.sessionClients.get(key) === states) this.sessionClients.delete(key);
        for (const state of states) {
            try { await state.transport?.close(); } catch {}
            try { await state.client?.close(); } catch {}
        }
    }

    /**
     * 获取指定用户+workspace 的 MCP 客户端状态
     */
    private getClientStates(
        userId: string,
        workspaceRoot: string,
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): McpClientState[] {
        const scope = McpService.resolveScope(options, sessionDir);
        return this.sessionClients.get(McpService.sessionKey(scope, userId, workspaceRoot)) || [];
    }

    /** 根据服务器名查找当前 session 的客户端状态。 */
    private findClientState(
        userId: string,
        workspaceRoot: string,
        serverName: string,
        scope: ResolvedMcpSessionScope,
    ): McpClientState | undefined {
        return this.getClientStates(userId, workspaceRoot, scope).find((s) => s.config.name === serverName);
    }

    // ============================================================
    // 工具桥接
    // ============================================================

    /**
     * 生成所有 MCP 桥接工具的 ToolDefinition（供 ToolManager.registerTool 使用）
     */
    getBridgeToolDefinitions(
        userId: string,
        workspaceRoot: string,
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): ToolDefinition[] {
        const scope = McpService.resolveScope(options, sessionDir);
        const states = this.getClientStates(userId, workspaceRoot, scope);
        const definitions: ToolDefinition[] = [];

        for (const state of states) {
            if (!state.connected) continue;

            for (const nativeTool of state.tools) {
                const agentName = buildMcpAgentToolName(state.config.name, nativeTool.name);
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
                        const executionScope = context?.sessionId || context?.sessionDir
                            ? { sessionId: context?.sessionId, sessionDir: context?.sessionDir }
                            : scope;
                        return await this.executeMcpTool(agentName, params, resolvedUserId, wsRoot, executionScope);
                    },
                });
            }
        }

        console.log(`${getTS()} [McpService] Built ${definitions.length} MCP bridge tool definitions`);
        return definitions;
    }

    /**
     * 生成 MCP 工具的 OpenAI function-calling 元数据
     */
    getMcpToolsMetadata(
        userId: string,
        workspaceRoot: string,
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): Array<{ type: 'function'; function: { name: string; description: string; parameters: any } }> {
        const states = this.getClientStates(userId, workspaceRoot, options, sessionDir);
        const metadata: Array<{ type: 'function'; function: { name: string; description: string; parameters: any } }> = [];

        for (const state of states) {
            if (!state.connected) continue;

            for (const nativeTool of state.tools) {
                const agentName = buildMcpAgentToolName(state.config.name, nativeTool.name);
                const description = this.buildToolDescription(nativeTool);

                metadata.push({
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
                });
            }
        }

        return metadata;
    }

    /**
     * 构建桥接工具的描述文本
     */
    private buildToolDescription(nativeTool: McpNativeTool): string {
        return nativeTool.description?.trim() || nativeTool.name;
    }

    // ============================================================
    // 工具执行
    // ============================================================

    /**
     * 执行 MCP 工具调用
     */
    async executeMcpTool(
        agentToolName: string,
        params: Record<string, unknown>,
        userId: string,
        workspaceRoot: string,
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): Promise<any> {
        const parsed = parseMcpAgentToolName(agentToolName);
        if (!parsed) {
            return { status: 'error', message: `无效的 MCP 工具名: ${agentToolName}` };
        }

        const { serverName, nativeToolName } = parsed;
        const scope = McpService.resolveScope(options, sessionDir);
        const state = this.findClientState(userId, workspaceRoot, serverName, scope);

        if (!state) {
            return { status: 'error', message: `MCP 服务器 "${serverName}" 未找到或未连接` };
        }

        if (!state.connected) {
            // 尝试重连
            if (state.errorCount < CIRCUIT_BREAKER_THRESHOLD) {
                console.log(`${getTS()} [McpService] Attempting reconnect for "${serverName}"...`);
                // 覆盖前先关掉旧连接：否则每次重连都漏一个 MCP 子进程。
                try { await state.client?.close(); } catch { /* 已断开 */ }
                try { await state.transport?.close(); } catch { /* 已断开 */ }
                const newState = await this.connectOne(state.config, scope);
                // 替换旧状态
                const key = McpService.sessionKey(scope, userId, workspaceRoot);
                const states = this.sessionClients.get(key) || [];
                const idx = states.findIndex((s) => s.config.name === serverName);
                if (idx >= 0) states[idx] = newState;

                if (newState.connected) {
                    return await this.executeMcpTool(agentToolName, params, userId, workspaceRoot, scope);
                }
            }
            return { status: 'error', message: `MCP 服务器 "${serverName}" 未连接（${state.lastError || '未知原因'}）` };
        }

        const timeout = state.config.timeout || DEFAULT_TOOL_TIMEOUT;
        const startedAt = Date.now();

        try {
            const result = await this.withTimeout(
                state.client.callTool({
                    name: nativeToolName,
                    arguments: params || {},
                }),
                timeout,
            );

            const duration = Date.now() - startedAt;
            console.log(`${getTS()} [McpService] ✅ ${agentToolName} (${duration}ms)`);

            return this.formatMcpResult(result);
        } catch (err: any) {
            const duration = Date.now() - startedAt;
            // 超时只代表本次调用慢，不应累计连接熔断计数；否则偶发超时会让服务器被永久判定为断线。
            if (!/timed out|超时/i.test(String(err?.message || err))) {
                state.errorCount += 1;
            }
            state.lastError = String(err?.message || err);
            console.error(`${getTS()} [McpService] ❌ ${agentToolName} failed (${duration}ms): ${state.lastError}`);

            // 检查是否是连接级别的错误
            if (this.isConnectionError(err)) {
                state.connected = false;
            }

            return {
                status: 'error',
                message: `MCP 工具 "${nativeToolName}" 执行失败: ${state.lastError}`,
                toolName: agentToolName,
                durationMs: duration,
            };
        }
    }

    /**
     * 格式化 MCP 工具返回结果
     *
     * 【Token 优化】成功路径返回纯文本 string，跳过 AgentTurnEngine 的 JSON.stringify，
     * 消除 MCP 协议包装（{type: "text", text: ...}）和 \n → \\n 双重转义（实测节省 ~15% token）。
     * 对标 read_file / list_files / BrowserMcpAdapter 的纯文本化优化。
     */
    private formatMcpResult(raw: any): any {
        if (!raw || typeof raw !== 'object') {
            return String(raw);
        }

        const isError = Boolean(raw.isError);

        // MCP 标准响应格式: { content: [{ type: "text", text: "..." }, ...] }
        if (raw.content && Array.isArray(raw.content)) {
            const textParts: string[] = [];
            for (const item of raw.content as Array<Record<string, unknown>>) {
                if (item?.type === 'text' && typeof item.text === 'string') {
                    textParts.push(item.text);
                }
            }
            const text = textParts.join('\n');
            if (isError) {
                return `[MCP Error] ${text || 'Unknown error'}`;
            }
            // 单条结果必须有上限：无界文本会撑爆上下文并触发网关 400，且历史裁剪只按整条消息丢弃。
            const limit = 60_000;
            if (text.length > limit) {
                return `${text.slice(0, limit)}\n\n[... 结果过长已截断：原始 ${text.length} 字符，仅保留前 ${limit} 字符]`;
            }
            // 成功路径：纯文本 string → AgentTurnEngine 跳过 JSON.stringify
            return text;
        }

        // 非标准响应：保留结构化对象（通常很小）
        return { status: 'success', ...raw };
    }

    // ============================================================
    // 系统提示词生成
    // ============================================================

    /**
     * 生成 MCP 工具的系统提示词片段
     * 注入到 buildSystemPrompt 的 DYNAMIC SUFFIX 区域
     */
    buildMcpSystemPrompt(
        userId: string,
        workspaceRoot: string,
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): string {
        const states = this.getClientStates(userId, workspaceRoot, options, sessionDir);
        const connected = states.filter((s) => s.connected);
        const disconnected = states.filter((s) => !s.connected);

        if (states.length === 0) return '';

        const lines: string[] = [
            '### 用户配置的 MCP 工具 (USER-CONFIGURED MCP TOOLS)',
            `工作区 \`.mcp/\` 下配置 ${states.length} 个服务器（已连接 ${connected.length}，未连接 ${disconnected.length}）。工具名格式 \`{服务器名}__{原生工具名}\`，调用方式与内置工具相同，系统自动路由；参数与用途见函数工具定义，此处只列连接状态。`,
            '',
        ];

        // 已连接服务器及其工具
        for (const state of connected) {
            lines.push(`#### ${state.config.name} (✅ 已连接)`);
            if (state.config.description) {
                lines.push(`> ${state.config.description}`);
            }
            lines.push(`已注册 ${state.tools.length} 个工具。`);
            lines.push('');
        }

        // 未连接服务器
        for (const state of disconnected) {
            lines.push(`#### ${state.config.name} (❌ 未连接 — ${state.lastError || '未知错误'})`);
            lines.push(`> 该 MCP 服务器的工具当前不可用，请检查配置。`);
            lines.push('');
        }

        lines.push('**注意事项**：');
        lines.push('- MCP 工具由用户配置，行为由外部服务器决定；报错先检查该服务器是否正常运行。');
        lines.push('- 工具名带服务器名前缀，不会与内置工具冲突；不确定参数时可从工具名推断后尝试调用。');

        return lines.join('\n');
    }

    /**
     * 获取 MCP 工具组摘要（用于其他上下文）
     */
    getToolGroupSummaries(
        userId: string,
        workspaceRoot: string,
        options: McpSessionScope | string = {},
        sessionDir?: string,
    ): McpToolGroupSummary[] {
        const states = this.getClientStates(userId, workspaceRoot, options, sessionDir);
        return states.map((state) => ({
            serverName: state.config.name,
            description: state.config.description,
            connected: state.connected,
            toolCount: state.tools.length,
            tools: state.tools.map((t) => ({
                name: buildMcpAgentToolName(state.config.name, t.name),
                description: t.description || '(无描述)',
            })),
        }));
    }

    // ============================================================
    // 辅助方法
    // ============================================================

    /**
     * 带超时的 Promise
     */
    private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`MCP tool call timed out after ${timeoutMs}ms`));
            }, timeoutMs);

            promise
                .then((result) => {
                    clearTimeout(timer);
                    resolve(result);
                })
                .catch((err) => {
                    clearTimeout(timer);
                    reject(err);
                });
        });
    }

    /**
     * 判断错误是否为连接级错误
     */
    private isConnectionError(err: any): boolean {
        const msg = String(err?.message || err || '').toLowerCase();
        return /econnrefused|enotfound|econnreset|epipe|not connected|transport closed|connection.*closed/i.test(msg);
    }
}
