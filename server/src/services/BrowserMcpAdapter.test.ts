import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    BrowserMcpAdapter,
    buildPlaywrightToolName,
    parsePlaywrightToolName,
    resolvePlaywrightSettleMs,
    resolvePlaywrightToolTimeout,
} from '@/services/BrowserMcpAdapter.js';
import type {
    MainToWorkerMessage,
    PlaywrightMcpLaunchConfig,
    PlaywrightWorkerHandle,
    PlaywrightWorkerSpawner,
    PlaywrightWorkerSpawnRequest,
    WorkerToMainMessage,
} from '@/services/playwrightWorkerProtocol.js';
import { PLAYWRIGHT_WORKER_PROTOCOL_VERSION } from '@/services/playwrightWorkerProtocol.js';

describe('Playwright 工具超时预算', () => {
    it('导航类工具按 --timeout-navigation 预算额外留余量', () => {
        const timeout = resolvePlaywrightToolTimeout('browser_navigate', {});
        // 默认导航预算 120s + 30s 余量
        expect(timeout).toBe(150_000);
    });

    it('动作类工具至少保留 30s 下限，且覆盖动作预算', () => {
        expect(resolvePlaywrightToolTimeout('browser_click', {})).toBe(30_000);
        expect(resolvePlaywrightToolTimeout('browser_click', { BROWSER_MCP_TIMEOUT_ACTION: '45000' })).toBe(65_000);
    });

    it('导航预算可配置，且非法值回退默认', () => {
        expect(resolvePlaywrightToolTimeout('browser_navigate', { BROWSER_MCP_TIMEOUT_NAVIGATION: '60000' }))
            .toBe(90_000);
        expect(resolvePlaywrightToolTimeout('browser_navigate', { BROWSER_MCP_TIMEOUT_NAVIGATION: 'abc' }))
            .toBe(150_000);
        expect(resolvePlaywrightToolTimeout('browser_navigate', { BROWSER_MCP_TIMEOUT_NAVIGATION: '0' }))
            .toBe(150_000);
    });

    it('慢评估、上传、PDF 和带 URL 的新 Tab 使用导航级预算', () => {
        expect(resolvePlaywrightToolTimeout('browser_evaluate', {}, {})).toBe(150_000);
        expect(resolvePlaywrightToolTimeout('browser_file_upload', {}, {})).toBe(150_000);
        expect(resolvePlaywrightToolTimeout('browser_tabs', {}, { action: 'new', url: 'http://legacy' })).toBe(150_000);
        expect(resolvePlaywrightToolTimeout('browser_tabs', {}, { action: 'list' })).toBe(30_000);
    });

    it('动作后 settle 等待默认压缩到 100ms，并支持环境变量关闭/覆盖/非法回退', () => {
        expect(resolvePlaywrightSettleMs({})).toBe(100);
        expect(resolvePlaywrightSettleMs({ BROWSER_MCP_SETTLE_MS: '0' })).toBe(0);
        expect(resolvePlaywrightSettleMs({ BROWSER_MCP_SETTLE_MS: '250' })).toBe(250);
        expect(resolvePlaywrightSettleMs({ BROWSER_MCP_SETTLE_MS: 'abc' })).toBe(100);
        expect(resolvePlaywrightSettleMs({ BROWSER_MCP_SETTLE_MS: '-5' })).toBe(100);
        expect(resolvePlaywrightSettleMs({ BROWSER_MCP_SETTLE_MS: '999999' })).toBe(30_000);
    });
});

describe('Playwright 桥接工具名', () => {
    it('前缀可往返解析', () => {
        const agentName = buildPlaywrightToolName('browser_navigate');
        expect(agentName).toBe('playwright__browser_navigate');
        expect(parsePlaywrightToolName(agentName)).toEqual({ nativeToolName: 'browser_navigate' });
    });

    it('非 playwright 前缀的工具名解析失败', () => {
        expect(parsePlaywrightToolName('read_file')).toBeNull();
        expect(parsePlaywrightToolName('__browser_navigate')).toBeNull();
    });
});

class FakeHandle implements PlaywrightWorkerHandle {
    public readonly pid: number;
    public readonly sent: MainToWorkerMessage[] = [];
    public killed = false;

    private readonly messageListeners = new Set<(message: WorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();

    constructor(public readonly request: PlaywrightWorkerSpawnRequest, pid: number) {
        this.pid = pid;
    }

    postMessage(message: MainToWorkerMessage): void {
        this.sent.push(message);
        queueMicrotask(() => {
            if (this.killed) return;
            // 优雅关闭指令必须有回包，否则宿主侧 dispose 会白等满优雅超时
            if (message.type === 'mcp.dispose' || message.type === 'mcp.restart') {
                this.emit({ type: 'mcp.result', requestId: message.requestId, ok: true, data: { disposed: true }, durationMs: 1 });
                return;
            }
            if (message.type === 'mcp.connect') {
                this.emit({
                    type: 'mcp.result',
                    requestId: message.requestId,
                    ok: true,
                    data: {
                        tools: [{ name: 'browser_snapshot', inputSchema: { type: 'object' } }],
                        resources: [],
                        prompts: [],
                        pid: this.pid,
                        durationMs: 1,
                    },
                    durationMs: 1,
                });
            }
            if (message.type === 'mcp.call') {
                this.emit({
                    type: 'mcp.result',
                    requestId: message.requestId,
                    ok: true,
                    data: { content: [{ type: 'text', text: this.request.sessionId }] },
                    durationMs: 1,
                });
            }
        });
    }

    onMessage(listener: (message: WorkerToMainMessage) => void): () => void {
        this.messageListeners.add(listener);
        return () => this.messageListeners.delete(listener);
    }

    onExit(listener: (code: number | null) => void): () => void {
        this.exitListeners.add(listener);
        return () => this.exitListeners.delete(listener);
    }

    kill(): void {
        if (this.killed) return;
        this.killed = true;
        for (const listener of this.exitListeners) listener(null);
    }

    ready(): void {
        this.emit({ type: 'worker.ready', protocolVersion: PLAYWRIGHT_WORKER_PROTOCOL_VERSION, pid: this.pid, sessionId: this.request.sessionId });
    }

    launchConfig(): PlaywrightMcpLaunchConfig {
        const connect = this.sent.find((message): message is Extract<MainToWorkerMessage, { type: 'mcp.connect' }> =>
            message.type === 'mcp.connect');
        if (!connect) throw new Error('mcp.connect not sent');
        return connect.config;
    }

    private emit(message: WorkerToMainMessage): void {
        for (const listener of this.messageListeners) listener(message);
    }
}

class FakeSpawner implements PlaywrightWorkerSpawner {
    readonly handles: FakeHandle[] = [];

    spawn(request: PlaywrightWorkerSpawnRequest): PlaywrightWorkerHandle {
        const handle = new FakeHandle(request, 5000 + this.handles.length);
        this.handles.push(handle);
        queueMicrotask(() => handle.ready());
        return handle;
    }
}

const USER = 'user-1';
const argValue = (config: PlaywrightMcpLaunchConfig, name: string): string | undefined => {
    const index = config.args.indexOf(name);
    return index >= 0 ? config.args[index + 1] : undefined;
};

describe('BrowserMcpAdapter 会话级 worker 隔离', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'browser-session-'));
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_ISOLATED', '');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    it('同 session + user + workspace 复用同一个 client 和 worker', async () => {
        const scope = { sessionId: 'session-A', sessionDir: path.join(workspaceRoot, 'agent-A') };
        await adapter.connect(USER, workspaceRoot, scope);
        const firstState = adapter.getConnectionState(USER, workspaceRoot, scope);
        await adapter.connect(USER, workspaceRoot, scope);

        expect(spawner.handles).toHaveLength(1);
        expect(adapter.getConnectionState(USER, workspaceRoot, scope)?.worker).toBe(firstState?.worker);
        expect(spawner.handles[0].request).toEqual({ ...scope, scopeKind: 'session', userId: USER, workspaceRoot });
    });

    it('不同 session 在相同 user/workspace 下使用不同 PID 和 handle', async () => {
        await adapter.connect(USER, workspaceRoot, { sessionId: 'session-A' });
        await adapter.connect(USER, workspaceRoot, { sessionId: 'session-B' });

        expect(spawner.handles).toHaveLength(2);
        expect(spawner.handles[0].pid).not.toBe(spawner.handles[1].pid);
        expect(spawner.handles[0]).not.toBe(spawner.handles[1]);
        expect(spawner.handles.map((handle) => handle.request.sessionId)).toEqual(['session-A', 'session-B']);
    });

    it('Agent bridge 从 ToolExecutionContext 选择显式会话', async () => {
        const scopeA = { sessionId: 'session-A', sessionDir: path.join(workspaceRoot, 'A') };
        const scopeB = { sessionId: 'session-B', sessionDir: path.join(workspaceRoot, 'B') };
        await adapter.connect(USER, workspaceRoot, scopeA);
        await adapter.connect(USER, workspaceRoot, scopeB);
        const definitions = adapter.getBridgeToolDefinitions(USER, workspaceRoot, scopeA);

        await expect(definitions[0].execute({}, { userId: USER, workspaceRoot, ...scopeB }))
            .resolves.toBe('session-B');
        expect(spawner.handles[0].sent.filter((message) => message.type === 'mcp.call')).toHaveLength(0);
        expect(spawner.handles[1].sent.filter((message) => message.type === 'mcp.call')).toHaveLength(1);
    });

    it('disconnect(A) 只清理 A，shutdown 再清理其余全部 worker', async () => {
        const scopeA = { sessionId: 'session-A' };
        const scopeB = { sessionId: 'session-B' };
        await adapter.connect(USER, workspaceRoot, scopeA);
        await adapter.connect(USER, workspaceRoot, scopeB);

        await adapter.disconnect(USER, workspaceRoot, scopeA);
        expect(spawner.handles[0].killed).toBe(true);
        expect(spawner.handles[1].killed).toBe(false);
        expect(adapter.isConnected(USER, workspaceRoot, scopeA)).toBe(false);
        expect(adapter.isConnected(USER, workspaceRoot, scopeB)).toBe(true);

        await adapter.shutdown();
        expect(spawner.handles.every((handle) => handle.killed)).toBe(true);
    });

    it('output/profile 按 sessionDir 隔离；缺省时安全编码 sessionId 并保留 isolated', async () => {
        vi.stubEnv('BROWSER_MCP_ISOLATED', 'true');
        const sessionDir = path.join(workspaceRoot, 'agent-session-A');
        await adapter.connect(USER, workspaceRoot, { sessionId: 'session-A', sessionDir });
        await adapter.connect(USER, workspaceRoot, { sessionId: '../session B' });

        const configA = spawner.handles[0].launchConfig();
        expect(argValue(configA, '--output-dir')).toBe(path.join(sessionDir, 'tools', 'playwright', 'output'));
        // 默认 storage / off 模式都用内存 profile：不再落 sessionDir/profile，
        // 持久化改由工作区级 storageState 文件承担（profile 模式见 BrowserMcpAdapterState.test.ts）
        expect(argValue(configA, '--user-data-dir')).toBeUndefined();
        expect(configA.args).toContain('--isolated');

        const fallbackRoot = path.join(
            workspaceRoot,
            '.temp',
            'playwright-mcp',
            'sessions',
            Buffer.from('session:../session B', 'utf8').toString('base64url'),
        );
        const configB = spawner.handles[1].launchConfig();
        expect(argValue(configB, '--output-dir')).toBe(path.join(fallbackRoot, 'output'));
        expect(argValue(configB, '--user-data-dir')).toBeUndefined();
        expect(argValue(configB, '--output-dir')).not.toBe(argValue(configA, '--output-dir'));
    });

    it('启动参数下发 --timeout-settle（默认 100，可用 BROWSER_MCP_SETTLE_MS 覆盖）', async () => {
        vi.stubEnv('BROWSER_MCP_SETTLE_MS', '');
        await adapter.connect(USER, workspaceRoot, { sessionId: 'settle-default' });
        expect(argValue(spawner.handles[0].launchConfig(), '--timeout-settle')).toBe('100');

        vi.stubEnv('BROWSER_MCP_SETTLE_MS', '0');
        await adapter.connect(USER, workspaceRoot, { sessionId: 'settle-off' });
        expect(argValue(spawner.handles[1].launchConfig(), '--timeout-settle')).toBe('0');
    });

    it('SVG wrapper 写入各 sessionDir，且每次 native call 保留 Agent session', async () => {
        const scopeA = { sessionId: 'svg-A', sessionDir: path.join(workspaceRoot, 'svg-session-A') };
        const scopeB = { sessionId: 'svg-B', sessionDir: path.join(workspaceRoot, 'svg-session-B') };
        await adapter.connect(USER, workspaceRoot, scopeA);
        await adapter.connect(USER, workspaceRoot, scopeB);
        await adapter.callNativeTool(USER, workspaceRoot, 'browser_navigate', { url: 'file:///D:/chart.svg' }, 1000, scopeA);
        await adapter.callNativeTool(USER, workspaceRoot, 'browser_navigate', { url: 'file:///D:/chart.svg' }, 1000, scopeB);

        const calls = spawner.handles.map((handle) => handle.sent.find((message) => message.type === 'mcp.call'));
        expect(calls[0]).toMatchObject({ sessionId: 'svg-A' });
        expect(calls[1]).toMatchObject({ sessionId: 'svg-B' });
        const urlA = String((calls[0] as any).args.url);
        const urlB = String((calls[1] as any).args.url);
        expect(urlA).toContain('svg-session-A');
        expect(urlB).toContain('svg-session-B');
        expect(urlA).not.toBe(urlB);
    });

    it('Agent 生产缺 scope 拒绝；standalone 必须显式且不与同名会话合并', async () => {
        await expect(adapter.connect(USER, workspaceRoot, undefined as any)).rejects.toThrow('缺少 session scope');
        expect(spawner.handles).toHaveLength(0);

        vi.stubEnv('AGENT_SESSION_ID', 'env-session');
        vi.stubEnv('AGENT_SESSION_DIR', path.join(workspaceRoot, 'env-dir'));
        await adapter.connect(USER, workspaceRoot, undefined as any);
        expect(spawner.handles[0].request.sessionId).toBe('env-session');
        expect(spawner.handles[0].request.sessionDir).toBe(path.join(workspaceRoot, 'env-dir'));

        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        await adapter.connect(USER, workspaceRoot, { standalone: true });
        await adapter.connect(USER, workspaceRoot, { sessionId: 'standalone' });
        expect(spawner.handles).toHaveLength(3);
        expect(spawner.handles[1].request.scopeKind).toBe('standalone');
        expect(spawner.handles[2].request.scopeKind).toBe('session');
    });
});
