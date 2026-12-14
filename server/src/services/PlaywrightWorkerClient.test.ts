import { describe, expect, it, vi } from 'vitest';

import { PlaywrightWorkerClient } from '@/services/PlaywrightWorkerClient.js';
import type {
    MainToWorkerMessage,
    PlaywrightMcpLaunchConfig,
    PlaywrightWorkerErrorCode,
    PlaywrightWorkerHandle,
    PlaywrightWorkerSpawner,
    PlaywrightWorkerSpawnRequest,
    WorkerToMainMessage,
} from '@/services/playwrightWorkerProtocol.js';
import { PLAYWRIGHT_WORKER_PROTOCOL_VERSION } from '@/services/playwrightWorkerProtocol.js';

const LAUNCH_CONFIG: PlaywrightMcpLaunchConfig = {
    command: 'node',
    args: ['/fake/cli.js'],
    cwd: '/fake/ws',
    env: {},
};

/** 可编程的假 Worker：记录收到的消息，按用例决定如何应答 */
class FakeHandle implements PlaywrightWorkerHandle {
    public readonly pid = 4242;
    public readonly sent: MainToWorkerMessage[] = [];
    public killed = false;
    /**
     * 优雅指令（mcp.dispose / mcp.restart）的应答方式。
     * ok=正常回包（真实 worker 行为）；error=回包但失败；silent=完全沉默（模拟 worker 僵死）。
     */
    public gracefulReply: 'ok' | 'error' | 'silent' = 'ok';

    private readonly messageListeners = new Set<(message: WorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();
    private exiting = false;

    constructor(private readonly respond: (handle: FakeHandle, message: MainToWorkerMessage) => void, private readonly sessionId = 'session-A') {}

    public postMessage(message: MainToWorkerMessage): void {
        if (this.killed) return;
        this.sent.push(message);
        queueMicrotask(() => {
            if (this.killed) return;
            // 真实 worker 对优雅指令必有回包，桩同步应答，避免用例白等优雅超时
            if (message.type === 'mcp.dispose' || message.type === 'mcp.restart') {
                if (this.gracefulReply === 'silent') return;
                if (this.gracefulReply === 'error') {
                    this.emit({
                        type: 'mcp.result', requestId: message.requestId, ok: false,
                        code: 'mcp_connect_failed', error: 'graceful shutdown failed', durationMs: 1,
                    });
                    return;
                }
                this.emit({ type: 'mcp.result', requestId: message.requestId, ok: true, data: { disposed: true }, durationMs: 1 });
                return;
            }
            this.respond(this, message);
        });
    }

    public onMessage(listener: (message: WorkerToMainMessage) => void): () => void {
        this.messageListeners.add(listener);
        return () => this.messageListeners.delete(listener);
    }

    public onExit(listener: (code: number | null) => void): () => void {
        this.exitListeners.add(listener);
        return () => this.exitListeners.delete(listener);
    }

    public kill(): void {
        if (this.killed) return;
        this.killed = true;
        this.emitExit(null);
    }

    public emit(message: WorkerToMainMessage): void {
        for (const listener of [...this.messageListeners]) listener(message);
    }

    public emitExit(code: number | null): void {
        if (this.exiting) return;
        this.exiting = true;
        for (const listener of [...this.exitListeners]) listener(code);
    }

    public ready(): void {
        this.emit({ type: 'worker.ready', protocolVersion: PLAYWRIGHT_WORKER_PROTOCOL_VERSION, pid: this.pid, sessionId: this.sessionId });
    }

    public ok(requestId: string, data: unknown): void {
        this.emit({ type: 'mcp.result', requestId, ok: true, data, durationMs: 1 });
    }

    public fail(requestId: string, code: PlaywrightWorkerErrorCode, error: string): void {
        this.emit({ type: 'mcp.result', requestId, ok: false, code, error, durationMs: 1 });
    }
}

const CONNECT_RESULT = { tools: [], resources: [], prompts: [], pid: 4242, durationMs: 1 };

class FakeSpawner implements PlaywrightWorkerSpawner {
    public readonly handles: FakeHandle[] = [];
    public readonly requests: PlaywrightWorkerSpawnRequest[] = [];

    constructor(private readonly respond: (handle: FakeHandle, message: MainToWorkerMessage) => void, private readonly sessionId = 'session-A') {}

    public spawn(request: PlaywrightWorkerSpawnRequest): PlaywrightWorkerHandle {
        this.requests.push(request);
        const handle = new FakeHandle(this.respond, request.sessionId);
        this.handles.push(handle);
        queueMicrotask(() => handle.ready());
        return handle;
    }

    public get latest(): FakeHandle {
        return this.handles[this.handles.length - 1];
    }
}

/** 默认应答：connect 立刻成功，call 立刻返回文本 */
const defaultRespond = (handle: FakeHandle, message: MainToWorkerMessage): void => {
    if (message.type === 'mcp.connect') handle.ok(message.requestId, CONNECT_RESULT);
    if (message.type === 'mcp.call') handle.ok(message.requestId, { content: [{ type: 'text', text: 'ok' }] });
};

const createClient = (
    spawner: PlaywrightWorkerSpawner,
    overrides: Partial<ConstructorParameters<typeof PlaywrightWorkerClient>[0]> = {},
) => new PlaywrightWorkerClient({
    spawner,
    scope: {
        sessionId: 'session-A',
        scopeKind: 'session',
        sessionDir: '/sessions/A',
        userId: 'user-A',
        workspaceRoot: '/workspace',
    },
    readyTimeoutMs: 50,
    watchdogGraceMs: 20,
    maxRestarts: 2,
    ...overrides,
});

describe('PlaywrightWorkerClient', () => {
    it('缺少 scope 时拒绝构造，不再创建默认 standalone worker', () => {
        const spawner = new FakeSpawner(defaultRespond);
        expect(() => new PlaywrightWorkerClient({ spawner } as any)).toThrow(/禁止默认 standalone/);
        expect(spawner.handles).toHaveLength(0);
    });

    it('ready 的 Agent session 不匹配时拒绝连接', async () => {
        const spawner: PlaywrightWorkerSpawner = {
            spawn: () => {
                const handle = new FakeHandle(defaultRespond, 'session-B');
                queueMicrotask(() => handle.ready());
                return handle;
            },
        };
        const client = createClient(spawner);
        await expect(client.connect(LAUNCH_CONFIG, true))
            .rejects.toMatchObject({ code: 'session_scope_mismatch' });
        await client.dispose();
    });

    it('spawn 请求携带完整会话身份，自愈重建不切换作用域', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const scope: PlaywrightWorkerSpawnRequest = {
            scopeKind: 'session',
            sessionId: 'session-A',
            sessionDir: '/sessions/A',
            userId: 'user-A',
            workspaceRoot: '/workspace',
        };
        const client = createClient(spawner, { scope, maxRestarts: 1 });

        await client.connect(LAUNCH_CONFIG, true);
        spawner.latest.emitExit(1);
        await vi.waitFor(() => expect(client.getStatus().connected).toBe(true));

        expect(spawner.requests).toEqual([scope, scope]);
        await client.dispose();
    });

    it('connect 后工具调用走 worker 进程', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner);

        await client.connect(LAUNCH_CONFIG, true);
        const result = await client.callTool('browser_navigate', { url: 'https://example.com' }, 1000);

        expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
        expect(spawner.latest.sent.find((message) => message.type === 'mcp.call'))
            .toMatchObject({ sessionId: 'session-A', name: 'browser_navigate', args: { url: 'https://example.com' } });
        await client.dispose();
    });

    it('abort 时立即拒绝并向 Worker 下发 mcp.cancel', async () => {
        const spawner = new FakeSpawner((handle, message) => {
            if (message.type === 'mcp.connect') handle.ok(message.requestId, CONNECT_RESULT);
            // mcp.call 故意不返回，模拟仍在执行的浏览器动作
        });
        const client = createClient(spawner);
        await client.connect(LAUNCH_CONFIG, true);

        const controller = new AbortController();
        const execution = client.callTool('browser_click', { element: '提交' }, 5000, controller.signal);
        controller.abort();

        await expect(execution).rejects.toMatchObject({ code: 'tool_cancelled' });
        const call = spawner.latest.sent.find((message) => message.type === 'mcp.call');
        expect(call).toMatchObject({ name: 'browser_click' });
        expect(spawner.latest.sent.find((message) => message.type === 'mcp.cancel'))
            .toMatchObject({ targetRequestId: (call as any).requestId });
        await client.dispose();
    });

    it('未连接时调用直接失败，不排队等待', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner);

        await expect(client.callTool('browser_navigate', {}, 1000))
            .rejects.toMatchObject({ code: 'mcp_not_connected' });
        await client.dispose();
    });

    it('Worker 报告工具超时：标记断开并自动重建，不重复杀进程', async () => {
        let callCount = 0;
        const spawner = new FakeSpawner((handle, message) => {
            if (message.type === 'mcp.connect') {
                handle.ok(message.requestId, CONNECT_RESULT);
                return;
            }
            if (message.type === 'mcp.call') {
                callCount += 1;
                // 第一次：Worker 内部判定超时（它会自己杀掉 MCP 子进程）
                if (callCount === 1) {
                    handle.fail(message.requestId, 'tool_timeout', 'Playwright MCP tool call timed out');
                    return;
                }
                handle.ok(message.requestId, { content: [{ type: 'text', text: 'recovered' }] });
            }
        });
        const client = createClient(spawner, { maxRestarts: 3 });

        await client.connect(LAUNCH_CONFIG, true);
        await expect(client.callTool('browser_snapshot', {}, 5000))
            .rejects.toMatchObject({ code: 'tool_timeout' });
        expect(client.getStatus().connected).toBe(false);

        await vi.waitFor(() => {
            expect(spawner.handles.length).toBeGreaterThan(1);
            expect(client.getStatus().connected).toBe(true);
        }, { timeout: 3000, interval: 50 });

        const result = await client.callTool('browser_snapshot', {}, 1000);
        expect(result).toEqual({ content: [{ type: 'text', text: 'recovered' }] });
        await client.dispose();
    });

    it('Worker 完全无响应：宿主看门狗强杀进程树并重建', async () => {
        let callCount = 0;
        const spawner = new FakeSpawner((handle, message) => {
            if (message.type === 'mcp.connect') {
                handle.ok(message.requestId, CONNECT_RESULT);
                return;
            }
            if (message.type === 'mcp.call') {
                callCount += 1;
                // 第一次调用永远不返回（连超时都上报不了 → 进程僵死）
                if (callCount === 1) return;
                handle.ok(message.requestId, { content: [{ type: 'text', text: 'recovered' }] });
            }
        });
        const client = createClient(spawner, { maxRestarts: 3 });

        await client.connect(LAUNCH_CONFIG, true);
        await expect(client.callTool('browser_snapshot', {}, 30))
            .rejects.toMatchObject({ code: 'worker_timeout' });
        expect(spawner.handles[0].killed).toBe(true);

        await vi.waitFor(() => {
            expect(spawner.handles.length).toBeGreaterThan(1);
            expect(client.getStatus().connected).toBe(true);
        }, { timeout: 3000, interval: 50 });

        const result = await client.callTool('browser_snapshot', {}, 1000);
        expect(result).toEqual({ content: [{ type: 'text', text: 'recovered' }] });
        await client.dispose();
    });

    it('worker 崩溃后立即感知并让在途请求失败', async () => {
        let callCount = 0;
        const spawner = new FakeSpawner((handle, message) => {
            if (message.type === 'mcp.connect') {
                handle.ok(message.requestId, CONNECT_RESULT);
                return;
            }
            if (message.type === 'mcp.call') {
                callCount += 1;
                if (callCount === 1) {
                    handle.emitExit(137);
                    return;
                }
                handle.ok(message.requestId, { content: [{ type: 'text', text: 'after-crash' }] });
            }
        });
        const client = createClient(spawner, { maxRestarts: 3 });

        await client.connect(LAUNCH_CONFIG, true);
        await expect(client.callTool('browser_snapshot', {}, 5000))
            .rejects.toMatchObject({ code: 'worker_exited' });

        await vi.waitFor(() => {
            expect(client.getStatus().connected).toBe(true);
        }, { timeout: 3000, interval: 50 });
        await client.dispose();
    });

    it('自动重建次数达上限后停止重启，避免崩溃风暴', async () => {
        const spawner = new FakeSpawner((handle, message) => {
            if (message.type === 'mcp.connect') {
                handle.ok(message.requestId, CONNECT_RESULT);
                return;
            }
            if (message.type === 'mcp.call') handle.emitExit(1);
        });
        const client = createClient(spawner, { maxRestarts: 1 });

        await client.connect(LAUNCH_CONFIG, true);
        await expect(client.callTool('browser_snapshot', {}, 5000)).rejects.toBeTruthy();

        // 第一次崩溃会触发重建；重建后的再次崩溃超过上限，不再拉起新进程
        await vi.waitFor(() => {
            expect(spawner.handles.length).toBe(2);
        }, { timeout: 3000, interval: 50 });

        const afterRecovery = spawner.handles.length;
        await new Promise((resolve) => setTimeout(resolve, 900));
        expect(spawner.handles.length).toBe(afterRecovery);
        await client.dispose();
    });

    it('自愈窗口内 waitForConnected 等到重连成功再返回', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner, { maxRestarts: 3 });

        await client.connect(LAUNCH_CONFIG, true);
        // 模拟一次让连接进入自愈窗口的崩溃
        spawner.latest.emitExit(1);
        expect(client.getStatus().connected).toBe(false);

        const recovered = await client.waitForConnected(3000);
        expect(recovered).toBe(true);
        expect(client.getStatus().connected).toBe(true);
        await client.dispose();
    });

    it('未连接且无重建机会时 waitForConnected 超时返回 false', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner);

        const recovered = await client.waitForConnected(30);
        expect(recovered).toBe(false);
        await client.dispose();
    });

    it('dispose 后 waitForConnected 立即失败，不白等', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner);

        const waiting = client.waitForConnected(5000);
        await client.dispose();
        await expect(waiting).resolves.toBe(false);
    });

    it('dispose 后不再重建，并杀掉 worker', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner);

        await client.connect(LAUNCH_CONFIG, true);
        const handle = spawner.latest;
        await client.dispose();

        expect(handle.killed).toBe(true);
        expect(client.getStatus().running).toBe(false);
        await expect(client.callTool('browser_snapshot', {}, 1000))
            .rejects.toMatchObject({ code: 'worker_not_started' });
    });

    it('协议版本不匹配时拒绝复用 worker', async () => {
        const spawner: PlaywrightWorkerSpawner = {
            spawn: (request) => {
                const handle = new FakeHandle(defaultRespond, request.sessionId);
                queueMicrotask(() => handle.emit({
                    type: 'worker.ready',
                    protocolVersion: PLAYWRIGHT_WORKER_PROTOCOL_VERSION + 1,
                    pid: 1,
                    sessionId: request.sessionId,
                }));
                return handle;
            },
        };
        const client = new PlaywrightWorkerClient({
            spawner,
            scope: { sessionId: 'session-A', scopeKind: 'session', userId: 'u', workspaceRoot: '/workspace' },
            readyTimeoutMs: 50,
        });
        await expect(client.connect(LAUNCH_CONFIG, true))
            .rejects.toMatchObject({ code: 'worker_not_started' });
        await client.dispose();
    });

    // ---------- 第 54 轮：会话退出路径的优雅关闭通道 ----------

    describe('优雅关闭通道（避免 %TEMP% 临时 profile 永久残留）', () => {
        const withGracefulMs = (value: string, run: () => Promise<void>) => async () => {
            const previous = process.env.BROWSER_MCP_GRACEFUL_SHUTDOWN_MS;
            process.env.BROWSER_MCP_GRACEFUL_SHUTDOWN_MS = value;
            try {
                await run();
            } finally {
                if (previous === undefined) delete process.env.BROWSER_MCP_GRACEFUL_SHUTDOWN_MS;
                else process.env.BROWSER_MCP_GRACEFUL_SHUTDOWN_MS = previous;
            }
        };

        it('dispose 先发 mcp.dispose，再强杀兜底', withGracefulMs('200', async () => {
            const spawner = new FakeSpawner(defaultRespond);
            const client = createClient(spawner);
            await client.connect(LAUNCH_CONFIG, true);
            const handle = spawner.latest;

            await client.dispose();

            const disposeIndex = handle.sent.findIndex((message) => message.type === 'mcp.dispose');
            expect(disposeIndex).toBeGreaterThanOrEqual(0);
            // 优雅成功仍要回收 worker 进程本身（disposed 后不再重建）
            expect(handle.killed).toBe(true);
            expect(spawner.handles).toHaveLength(1);
        }));

        it('restart 优雅重置成功时不强杀 worker、不重复 spawn', withGracefulMs('200', async () => {
            const spawner = new FakeSpawner(defaultRespond);
            const client = createClient(spawner);
            await client.connect(LAUNCH_CONFIG, true);
            const handle = spawner.latest;

            await client.restart('unhealthy_result:browser_click');

            expect(handle.sent.filter((message) => message.type === 'mcp.restart')).toHaveLength(1);
            expect(handle.killed).toBe(false);
            // worker 进程复用，只在同一进程上重连 MCP（省掉一次 spawn + ready 等待）
            expect(handle.sent.filter((message) => message.type === 'mcp.connect')).toHaveLength(2);
            expect(spawner.handles).toHaveLength(1);
            expect(client.getStatus().connected).toBe(true);
            await client.dispose();
        }));

        it('worker 对优雅指令沉默：超时后回退强杀并重建', withGracefulMs('40', async () => {
            const spawner = new FakeSpawner(defaultRespond);
            const client = createClient(spawner, { maxRestarts: 3 });
            await client.connect(LAUNCH_CONFIG, true);
            const handle = spawner.latest;
            handle.gracefulReply = 'silent';

            await client.restart('watchdog_probe');

            expect(handle.killed).toBe(true);
            await vi.waitFor(() => expect(spawner.handles.length).toBe(2), { timeout: 3000, interval: 50 });
            expect(client.getStatus().connected).toBe(true);
            await client.dispose();
        }));

        it('worker 回包失败（ok=false）按优雅失败处理，仍强杀兜底', withGracefulMs('200', async () => {
            const spawner = new FakeSpawner(defaultRespond);
            const client = createClient(spawner, { maxRestarts: 3 });
            await client.connect(LAUNCH_CONFIG, true);
            const handle = spawner.latest;
            handle.gracefulReply = 'error';

            await client.restart('connect_failed_probe');

            expect(handle.killed).toBe(true);
            expect(spawner.handles.length).toBe(2);
            await client.dispose();
        }));

        it('优雅预算配为 0 时完全跳过通道，回到强杀行为', withGracefulMs('0', async () => {
            const spawner = new FakeSpawner(defaultRespond);
            const client = createClient(spawner);
            await client.connect(LAUNCH_CONFIG, true);
            const handle = spawner.latest;

            await client.dispose();

            expect(handle.sent.some((message) => message.type === 'mcp.dispose')).toBe(false);
            expect(handle.killed).toBe(true);
        }));
    });
});
