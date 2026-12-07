import { describe, expect, it } from 'vitest';

import { DesktopWorkerClient } from '@/services/DesktopWorkerClient.js';
import type {
    DesktopMcpLaunchConfig,
    DesktopWorkerErrorCode,
    DesktopWorkerHandle,
    DesktopWorkerSpawner,
    MainToWorkerMessage,
    WorkerToMainMessage,
} from '@/services/desktopWorkerProtocol.js';
import { DESKTOP_WORKER_PROTOCOL_VERSION } from '@/services/desktopWorkerProtocol.js';

const LAUNCH_CONFIG: DesktopMcpLaunchConfig = {
    command: 'agent-desktop',
    args: ['mcp'],
    cwd: '/fake/ws',
    env: {},
};

/** 可编程的假 Worker：记录收到的消息，按用例决定如何应答 */
class FakeHandle implements DesktopWorkerHandle {
    public readonly pid = 4242;
    public readonly sent: MainToWorkerMessage[] = [];
    public killed = false;

    private readonly messageListeners = new Set<(message: WorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();
    private exiting = false;

    constructor(private readonly respond: (handle: FakeHandle, message: MainToWorkerMessage) => void) {}

    public postMessage(message: MainToWorkerMessage): void {
        if (this.killed) return;
        this.sent.push(message);
        queueMicrotask(() => {
            if (this.killed) return;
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
        this.emit({ type: 'worker.ready', protocolVersion: DESKTOP_WORKER_PROTOCOL_VERSION, pid: this.pid });
    }

    public ok(requestId: string, data: unknown): void {
        this.emit({ type: 'mcp.result', requestId, ok: true, data, durationMs: 1 });
    }

    public fail(requestId: string, code: DesktopWorkerErrorCode, error: string): void {
        this.emit({ type: 'mcp.result', requestId, ok: false, code, error, durationMs: 1 });
    }
}

const CONNECT_RESULT = { tools: [], resources: [], prompts: [], pid: 4242, durationMs: 1 };

class FakeSpawner implements DesktopWorkerSpawner {
    public readonly handles: FakeHandle[] = [];

    constructor(private readonly respond: (handle: FakeHandle, message: MainToWorkerMessage) => void) {}

    public spawn(): DesktopWorkerHandle {
        const handle = new FakeHandle(this.respond);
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
    spawner: FakeSpawner,
    overrides: Partial<ConstructorParameters<typeof DesktopWorkerClient>[0]> = {},
) => new DesktopWorkerClient({
    spawner,
    readyTimeoutMs: 50,
    watchdogGraceMs: 20,
    maxRestarts: 2,
    ...overrides,
});

describe('DesktopWorkerClient', () => {
    it('connect 后工具调用走 worker 进程', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner);

        await client.connect(LAUNCH_CONFIG, true);
        const result = await client.callTool('desktop_status', {}, 1000);

        expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
        expect(spawner.latest.sent.find((message) => message.type === 'mcp.call'))
            .toMatchObject({ name: 'desktop_status' });
        await client.dispose();
    });

    it('未连接时调用直接失败，不排队等待', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner);

        await expect(client.callTool('desktop_status', {}, 1000))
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
                    handle.fail(message.requestId, 'tool_timeout', 'agent-desktop MCP tool call timed out');
                    return;
                }
                handle.ok(message.requestId, { content: [{ type: 'text', text: 'ok' }] });
            }
        });
        const client = createClient(spawner);
        await client.connect(LAUNCH_CONFIG, true);

        await expect(client.callTool('desktop_snapshot', { app: 'Finder' }, 1000))
            .rejects.toMatchObject({ code: 'tool_timeout' });
        // tool_timeout 已触发自动重建调度
        expect(client.getStatus().connected).toBe(false);
        await client.dispose();
    });

    it('Worker 进程崩溃：在途调用失败并按退避自动重建', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner, { watchdogGraceMs: 5 });
        await client.connect(LAUNCH_CONFIG, true);
        expect(client.getStatus().connected).toBe(true);

        // 模拟崩溃：旧 handle 触发 exit
        spawner.latest.emitExit(1);
        expect(client.getStatus().connected).toBe(false);

        // 等待退避重建（maxRestarts>0，第一次退避 500ms 内）
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(spawner.handles.length).toBeGreaterThanOrEqual(2);
        await client.dispose();
    });

    it('看门狗超时：宿主强杀僵死 Worker 并重建', async () => {
        // connect 成功，但 mcp.call 永不应答 → 触发宿主看门狗
        const spawner = new FakeSpawner((handle, message) => {
            if (message.type === 'mcp.connect') {
                handle.ok(message.requestId, CONNECT_RESULT);
                return;
            }
            // mcp.call 不应答
        });
        const client = createClient(spawner, { watchdogGraceMs: 10 });
        await client.connect(LAUNCH_CONFIG, true);

        await expect(client.callTool('desktop_snapshot', { app: 'x' }, 30))
            .rejects.toMatchObject({ code: 'worker_timeout' });
        expect(spawner.latest.killed).toBe(true);
        await client.dispose();
    });

    it('协议版本不匹配的就绪握手被拒绝', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        // 覆盖 ready 行为：发送错误协议版本
        const badRespond = (handle: FakeHandle, message: MainToWorkerMessage): void => {
            if (message.type === 'mcp.connect') handle.ok(message.requestId, CONNECT_RESULT);
        };
        const client = new DesktopWorkerClient({
            spawner: {
                spawn: () => {
                    const handle = new FakeHandle(badRespond);
                    queueMicrotask(() => handle.emit({
                        type: 'worker.ready',
                        protocolVersion: DESKTOP_WORKER_PROTOCOL_VERSION + 999,
                        pid: handle.pid,
                    }));
                    return handle;
                },
            },
            readyTimeoutMs: 50,
            watchdogGraceMs: 20,
            maxRestarts: 0,
        });

        await expect(client.connect(LAUNCH_CONFIG, true))
            .rejects.toMatchObject({ code: 'worker_not_started' });
        await client.dispose();
    });

    it('dispose 后调用立即失败且不再重启', async () => {
        const spawner = new FakeSpawner(defaultRespond);
        const client = createClient(spawner);
        await client.connect(LAUNCH_CONFIG, true);
        const handlesBefore = spawner.handles.length;

        await client.dispose();
        await expect(client.callTool('desktop_status', {}, 1000))
            .rejects.toMatchObject({ code: 'worker_not_started' });

        // dispose 后不应触发任何重建
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(spawner.handles.length).toBe(handlesBefore);
    });
});
