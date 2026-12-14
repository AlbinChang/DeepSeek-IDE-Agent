/**
 * Playwright MCP utilityProcess Worker 入口。
 *
 * 全生命周期都在这里：MCP Client、stdio transport、以及 transport 背后的 Chrome。
 * 主进程只通过消息驱动它，因此任何卡死都可以「连进程带浏览器一起杀」再重建。
 *
 * 关键设计：
 * - 工具调用超时后主动 hardReset（taskkill 整棵进程树 + 关闭 transport），
 *   而不是像旧实现那样只 reject 外层 Promise、把僵死的 MCP 连接留在那里；
 * - 监听 transport/client 关闭，第一时间把 mcp.state 上报给主进程；
 * - 未捕获异常直接 exit(1)，让主进程的监督器走「崩溃 → 重建」路径。
 */

import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
    PLAYWRIGHT_WORKER_PROTOCOL_VERSION,
    isMainToWorkerMessage,
    type MainToWorkerMessage,
    type PlaywrightMcpLaunchConfig,
    type PlaywrightWorkerErrorCode,
    type WorkerToMainMessage,
} from '@/services/playwrightWorkerProtocol.js';

interface ParentPortLike {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;

function resolveBoundSessionId(): string {
    const playwrightSessionId = process.env.PLAYWRIGHT_SESSION_ID?.trim();
    const agentSessionId = process.env.AGENT_SESSION_ID?.trim();
    if (playwrightSessionId && agentSessionId && playwrightSessionId !== agentSessionId) {
        log('error', `Playwright Worker session env 不一致：PLAYWRIGHT_SESSION_ID=${playwrightSessionId}，AGENT_SESSION_ID=${agentSessionId}`);
        process.exit(1);
    }
    const sessionId = playwrightSessionId || agentSessionId;
    if (!sessionId) {
        log('error', 'Playwright Worker 启动失败：缺少非空 PLAYWRIGHT_SESSION_ID 或 AGENT_SESSION_ID，禁止 standalone/default 回退');
        process.exit(1);
    }
    return sessionId;
}

const boundSessionId = resolveBoundSessionId();
const boundSessionDir = process.env.PLAYWRIGHT_SESSION_DIR?.trim()
    || process.env.AGENT_SESSION_DIR?.trim()
    || undefined;

function send(message: WorkerToMainMessage): void {
    if (parentPort) {
        parentPort.postMessage(message);
        return;
    }
    // 纯 Node（child_process.fork）下的兼容通道，便于本地调试/测试
    const childProcess = process as unknown as { send?: (message: unknown) => void };
    childProcess.send?.(message);
}

function log(level: 'info' | 'warn' | 'error', message: string): void {
    send({ type: 'worker.log', level, message });
}

function replyOk(requestId: string, data: unknown, durationMs: number): void {
    send({ type: 'mcp.result', requestId, ok: true, data, durationMs });
}

function replyError(
    requestId: string,
    code: PlaywrightWorkerErrorCode,
    error: string,
    durationMs: number,
): void {
    send({ type: 'mcp.result', requestId, ok: false, code, error, durationMs });
}

let client: Client | null = null;
let transport: StdioClientTransport | null = null;
let connected = false;
let resetting = false;
let lastConfig: PlaywrightMcpLaunchConfig | null = null;
/**
 * 连接代际。每次重置/新建连接都递增，用它丢弃迟到的状态上报——
 * 否则「超时重置」的 connected=false 可能在重连成功之后才送达宿主，
 * 把刚恢复的连接又标成断开。
 */
let connectionGeneration = 0;
/** 已取消的调用 requestId（兼容不支持 SDK signal 的迟到结果） */
const cancelledRequests = new Set<string>();
const activeCalls = new Map<string, AbortController>();
let connecting: Promise<{ tools: any[]; resources: any[]; prompts: any[]; pid: number | null }> | null = null;
/** 上一次成功 list 到的工具/资源/提示，供连接复用时返回 */
let cachedTools: any[] = [];
let cachedResources: any[] = [];
let cachedPrompts: any[] = [];

const CONNECTION_ERROR_PATTERN = /econnrefused|enotfound|econnreset|epipe|not connected|transport closed|connection.*closed|spawn .*enoent/i;

function isConnectionError(error: unknown): boolean {
    const message = String((error as Error)?.message || error);
    return CONNECTION_ERROR_PATTERN.test(message);
}

/** 杀掉 MCP CLI 的整棵进程树（Windows 下 Chrome 是孙进程，SIGTERM 杀不干净） */
function killProcessTree(pid: number | null | undefined): void {
    if (!pid) return;
    if (process.platform === 'win32') {
        try {
            const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore',
            });
            killer.on('error', () => undefined);
            return;
        } catch {
            // 回退到 transport.close()
        }
    }
    try {
        process.kill(pid, 'SIGKILL');
    } catch {
        // 进程可能已退出
    }
}

/**
 * 优雅关闭单项等待预算（毫秒）。
 *
 * `transport.close()` 会让 MCP CLI 收到 stdin EOF 并自行退出，playwright-core 正是在
 * 这段退出流程里删除 `--isolated` 临时 profile（`tempDirectories`）。必须等它，
 * 但也不能无限等 —— 超时后回退强杀，宁可少回收一个 profile 也不能卡住退出路径。
 */
const GRACEFUL_CLOSE_BUDGET_MS = 1_500;

/** 关闭动作可能抛错（连接已断时 close 常抛），统一吞掉以便交给 closeWithin 计时 */
function safeClose(target: { close?: () => Promise<unknown> } | null | undefined): Promise<unknown> | undefined {
    if (!target?.close) return undefined;
    try {
        return target.close();
    } catch {
        return Promise.resolve();
    }
}

/** 在预算内等待一个关闭动作完成；返回 true 表示已优雅结束 */
function closeWithin(promise: Promise<unknown> | undefined, budgetMs: number): Promise<boolean> {    if (!promise) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(ok);
        };
        const timer = setTimeout(() => finish(false), budgetMs);
        timer.unref?.();
        promise.then(() => finish(true), () => finish(false));
    });
}

async function hardReset(reason: string, mode: 'force' | 'graceful' = 'force'): Promise<void> {
    if (resetting) return;
    resetting = true;
    const generation = ++connectionGeneration;
    const previousTransport = transport;
    const previousClient = client;
    transport = null;
    client = null;
    const wasConnected = connected;
    connected = false;

    if (mode === 'graceful') {
        // 第 54 轮：先给浏览器/MCP CLI 留出自行退出的窗口，再兜底强杀。
        // 实测对照（K2）：优雅关闭后 %TEMP% 残留 0 个 playwright_chromiumdev_profile-*，
        // 而本函数旧顺序（先 taskkill /T /F 后 close）每次都残留 1 个（约 8–16MB，永久累积）。
        let graceful = await closeWithin(safeClose(previousTransport), GRACEFUL_CLOSE_BUDGET_MS);
        graceful = (await closeWithin(safeClose(previousClient), GRACEFUL_CLOSE_BUDGET_MS)) && graceful;
        if (!graceful) {
            log('warn', `优雅关闭超时，回退强杀进程树：${reason}`);
        }
        try {
            killProcessTree(previousTransport?.pid ?? null);
        } catch {
            // ignore
        }
    } else {
        // 僵死/连接异常场景保持强杀优先：close 可能永不返回，不能让它拖住自愈。
        try {
            killProcessTree(previousTransport?.pid ?? null);
        } catch {
            // ignore
        }
        try {
            await previousTransport?.close();
        } catch {
            // ignore
        }
        try {
            await previousClient?.close();
        } catch {
            // ignore
        }
    }

    resetting = false;
    if (wasConnected) {
        log('warn', `MCP 连接已重置：${reason}`);
    }
    // 重置期间如果已经重建了连接（generation 变化），这条迟到的断开状态必须丢弃
    if (connectionGeneration === generation) {
        send({ type: 'mcp.state', connected: false, reason });
    }
}

async function ensureConnected(config: PlaywrightMcpLaunchConfig): Promise<{ tools: any[]; resources: any[]; prompts: any[]; pid: number | null }> {
    lastConfig = config;
    if (client && connected) {
        // 复用已有连接：直接返回缓存的工具/资源/提示清单，
        // 否则宿主侧的 resources/prompts 会被这次「重连」清空；也省掉一次 MCP listTools 往返。
        return {
            tools: cachedTools,
            resources: cachedResources,
            prompts: cachedPrompts,
            pid: transport?.pid ?? null,
        };
    }
    // 并发 connect 必须复用同一个连接过程，否则会各拉一个 CLI/Chrome，
    // 后赋值者覆盖前一个 transport，前一个进程永久失去引用。
    if (connecting) return connecting;
    connecting = connectFresh(config).finally(() => {
        connecting = null;
    });
    return connecting;
}

async function connectFresh(config: PlaywrightMcpLaunchConfig): Promise<{ tools: any[]; resources: any[]; prompts: any[]; pid: number | null }> {
    const nextTransport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        cwd: config.cwd,
        env: config.env,
        // 不要用 'pipe'：SDK 会把子进程 stderr 接到一个没人读的 PassThrough，
        // 缓冲区写满后 Chrome/MCP 会被阻塞在 stderr 写入上，表现为所有工具调用卡死。
        // 'inherit' 让输出落到本 Worker 的 stderr，由主进程侧统一消费。
        stderr: 'inherit',
    });

    const nextClient = new Client(
        { name: 'deepseek-ide-agent-playwright-worker', version: '2.0.0' },
        { capabilities: {} },
    );

    // 连接断开必须立刻上报：否则主进程只能等 30s 工具超时才发觉浏览器已经没了
    nextTransport.onclose = () => {
        if (resetting || transport !== nextTransport) return;
        connected = false;
        send({ type: 'mcp.state', connected: false, reason: 'transport_closed' });
    };
    nextClient.onclose = () => {
        if (resetting || client !== nextClient) return;
        connected = false;
        send({ type: 'mcp.state', connected: false, reason: 'client_closed' });
    };
    nextClient.onerror = (error) => {
        if (resetting || client !== nextClient) return;
        log('error', `MCP client error: ${error?.message || error}`);
        if (isConnectionError(error)) {
            connected = false;
            send({ type: 'mcp.state', connected: false, reason: `client_error:${error?.message || error}` });
        }
    };

    try {
        await nextClient.connect(nextTransport);
    } catch (error) {
        // connect 失败时 transport 还没赋给全局变量，hardReset 找不到 pid；
        // 必须在这里直接回收刚拉起的 CLI/Chrome，避免孤儿进程与 profile 锁。
        try { killProcessTree(nextTransport.pid ?? null); } catch { }
        try { await nextClient.close(); } catch { }
        try { await nextTransport.close(); } catch { }
        throw error;
    }

    transport = nextTransport;
    client = nextClient;
    connected = true;
    connectionGeneration += 1;

    const tools = (await nextClient.listTools()).tools || [];
    const resources = await nextClient.listResources()
        .then((result) => result.resources || [])
        .catch(() => []);
    const prompts = await nextClient.listPrompts()
        .then((result) => result.prompts || [])
        .catch(() => []);

    cachedTools = tools;
    cachedResources = resources;
    cachedPrompts = prompts;

    return { tools, resources, prompts, pid: nextTransport.pid ?? null };
}

async function handleConnect(message: Extract<MainToWorkerMessage, { type: 'mcp.connect' }>): Promise<void> {
    const startedAt = Date.now();
    try {
        const result = await ensureConnected(message.config);
        replyOk(message.requestId, {
            tools: result.tools.map((tool: any) => ({
                name: String(tool?.name || ''),
                description: typeof tool?.description === 'string' ? tool.description : undefined,
                inputSchema: {
                    type: 'object',
                    properties: (tool?.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema))
                        ? (tool.inputSchema.properties || {})
                        : {},
                    required: Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : [],
                },
            })),
            resources: result.resources.map((resource: any) => ({
                uri: String(resource?.uri || ''),
                name: String(resource?.name || ''),
                description: typeof resource?.description === 'string' ? resource.description : undefined,
                mimeType: typeof resource?.mimeType === 'string' ? resource.mimeType : undefined,
            })),
            prompts: result.prompts.map((prompt: any) => ({
                name: String(prompt?.name || ''),
                description: typeof prompt?.description === 'string' ? prompt.description : undefined,
                arguments: Array.isArray(prompt?.arguments)
                    ? prompt.arguments.map((arg: any) => ({
                        name: String(arg?.name || ''),
                        description: typeof arg?.description === 'string' ? arg.description : undefined,
                        required: Boolean(arg?.required),
                    }))
                    : undefined,
            })),
            pid: result.pid,
            durationMs: Date.now() - startedAt,
        }, Date.now() - startedAt);
        send({ type: 'mcp.state', connected: true });
    } catch (error) {
        await hardReset('connect_failed');
        replyError(message.requestId, 'mcp_connect_failed', String((error as Error)?.message || error), Date.now() - startedAt);
    }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            onTimeout();
            reject(Object.assign(new Error(`Playwright MCP tool call timed out after ${timeoutMs}ms`), {
                code: 'tool_timeout' as PlaywrightWorkerErrorCode,
            }));
        }, timeoutMs);
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

async function handleCall(message: Extract<MainToWorkerMessage, { type: 'mcp.call' }>): Promise<void> {
    const startedAt = Date.now();
    if (!client || !connected) {
        replyError(message.requestId, 'mcp_not_connected', 'Playwright MCP 未连接', Date.now() - startedAt);
        return;
    }
    if (cancelledRequests.delete(message.requestId)) {
        replyError(message.requestId, 'tool_cancelled', '调用已被取消', Date.now() - startedAt);
        return;
    }

    const activeClient = client;
    const controller = new AbortController();
    activeCalls.set(message.requestId, controller);
    let timedOut = false;
    try {
        const result = await withTimeout(
            activeClient.callTool(
                { name: message.name, arguments: message.args || {} },
                undefined,
                {
                    timeout: message.timeoutMs,
                    resetTimeoutOnProgress: true,
                    signal: controller.signal,
                },
            ),
            message.timeoutMs,
            () => {
                timedOut = true;
                // 关键：超时后必须把僵死的 MCP 连接连根拔掉，
                // 否则后续所有调用都会排在一个永远不返回的工具后面（旧实现就是这样永久僵死）。
                void hardReset(`tool_timeout:${message.name}`);
            },
        );

        if (cancelledRequests.delete(message.requestId)) {
            replyError(message.requestId, 'tool_cancelled', '调用已被取消', Date.now() - startedAt);
            return;
        }
        replyOk(message.requestId, result, Date.now() - startedAt);
    } catch (error) {
        const durationMs = Date.now() - startedAt;
        const cancelled = controller.signal.aborted || cancelledRequests.delete(message.requestId);
        const code: PlaywrightWorkerErrorCode = cancelled
            ? 'tool_cancelled'
            : timedOut
                ? 'tool_timeout'
                : isConnectionError(error) ? 'mcp_not_connected' : 'tool_error';
        if (code === 'mcp_not_connected' && !timedOut) {
            await hardReset(`tool_connection_error:${message.name}`);
        }
        replyError(message.requestId, code, String((error as Error)?.message || error), durationMs);
    } finally {
        activeCalls.delete(message.requestId);
        cancelledRequests.delete(message.requestId);
    }
}

function handleMessage(message: MainToWorkerMessage): void {
    if (message.type !== 'worker.ping' && message.sessionId !== boundSessionId) {
        replyError(
            message.requestId,
            'session_scope_mismatch',
            `Playwright Worker session 不匹配（绑定 ${boundSessionId}，请求 ${message.sessionId}）；操作未执行`,
            0,
        );
        return;
    }
    switch (message.type) {
        case 'worker.ping':
            send({ type: 'worker.pong', seq: message.seq });
            return;
        case 'mcp.connect':
            void handleConnect(message);
            return;
        case 'mcp.call':
            void handleCall(message);
            return;
        case 'mcp.cancel':
            cancelledRequests.add(message.targetRequestId);
            activeCalls.get(message.targetRequestId)?.abort();
            return;
        case 'mcp.restart':
            void (async () => {
                const startedAt = Date.now();
                if (message.reason) log('info', `收到重启指令：${message.reason}`);
                await hardReset(message.reason || 'restart_requested', 'graceful');
                if (!lastConfig) {
                    replyError(message.requestId, 'mcp_connect_failed', '缺少连接配置，无法重连', Date.now() - startedAt);
                    return;
                }
                await handleConnect({
                    type: 'mcp.connect',
                    requestId: message.requestId,
                    sessionId: message.sessionId,
                    config: lastConfig,
                });
            })();
            return;
        case 'mcp.dispose':
            void (async () => {
                const startedAt = Date.now();
                await hardReset('dispose', 'graceful');
                replyOk(message.requestId, { disposed: true }, Date.now() - startedAt);
                setTimeout(() => process.exit(0), 50).unref?.();
            })();
            return;
        default:
            return;
    }
}

if (parentPort) {
    parentPort.on('message', (event) => {
        if (!isMainToWorkerMessage(event.data)) {
            log('warn', '忽略来自主进程的非法消息');
            return;
        }
        handleMessage(event.data);
    });
} else {
    process.on('message', (data) => {
        if (!isMainToWorkerMessage(data)) {
            log('warn', '忽略来自主进程的非法消息');
            return;
        }
        handleMessage(data);
    });
}

process.on('uncaughtException', (error) => {
    log('error', `uncaughtException: ${error?.stack || error}`);
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    log('error', `unhandledRejection: ${String(reason)}`);
    process.exit(1);
});
process.on('exit', () => {
    try {
        killProcessTree(transport?.pid ?? null);
    } catch {
        // ignore
    }
});

send({
    type: 'worker.ready',
    protocolVersion: PLAYWRIGHT_WORKER_PROTOCOL_VERSION,
    pid: process.pid,
    sessionId: boundSessionId,
    ...(boundSessionDir ? { sessionDir: boundSessionDir } : {}),
});
