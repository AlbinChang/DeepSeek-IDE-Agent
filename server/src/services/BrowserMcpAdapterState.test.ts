import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    BrowserMcpAdapter,
    PLAYWRIGHT_STATE_TOOL_NAMES,
    buildPlaywrightToolName,
} from '@/services/BrowserMcpAdapter.js';
import {
    formMemoryFile,
    storageStateFile,
} from '@/services/PlaywrightStateStore.js';
import type {
    MainToWorkerMessage,
    PlaywrightMcpLaunchConfig,
    PlaywrightWorkerHandle,
    PlaywrightWorkerSpawner,
    PlaywrightWorkerSpawnRequest,
    WorkerToMainMessage,
} from '@/services/playwrightWorkerProtocol.js';
import { PLAYWRIGHT_WORKER_PROTOCOL_VERSION } from '@/services/playwrightWorkerProtocol.js';

/** 可编程 worker：mcp.call 由测试注入 handler，用来模拟 storage_state / evaluate 的真实副作用 */
class ProgrammableHandle implements PlaywrightWorkerHandle {
    public readonly sent: MainToWorkerMessage[] = [];
    public killed = false;
    public handler: (name: string, args: Record<string, unknown>) => unknown = () => ({
        content: [{ type: 'text', text: 'ok' }],
    });

    private readonly messageListeners = new Set<(message: WorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();

    constructor(public readonly request: PlaywrightWorkerSpawnRequest, public readonly pid: number) {}

    postMessage(message: MainToWorkerMessage): void {
        this.sent.push(message);
        queueMicrotask(async () => {
            if (this.killed) return;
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
                try {
                    const data = await this.handler(message.name, message.args);
                    this.emit({ type: 'mcp.result', requestId: message.requestId, ok: true, data, durationMs: 1 });
                } catch (error: any) {
                    this.emit({
                        type: 'mcp.result',
                        requestId: message.requestId,
                        ok: false,
                        error: String(error?.message || error),
                        code: 'tool_error',
                        durationMs: 1,
                    });
                }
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
        this.emit({
            type: 'worker.ready',
            protocolVersion: PLAYWRIGHT_WORKER_PROTOCOL_VERSION,
            pid: this.pid,
            sessionId: this.request.sessionId,
        });
    }

    launchConfig(): PlaywrightMcpLaunchConfig {
        const connect = this.sent.find((message): message is Extract<MainToWorkerMessage, { type: 'mcp.connect' }> =>
            message.type === 'mcp.connect');
        if (!connect) throw new Error('mcp.connect not sent');
        return connect.config;
    }

    /** 本 worker 的 MCP output 目录（storage_state 导出落点） */
    outputRoot(): string {
        return path.join(this.request.sessionDir || '', 'tools', 'playwright', 'output');
    }

    private emit(message: WorkerToMainMessage): void {
        for (const listener of this.messageListeners) listener(message);
    }
}

class FakeSpawner implements PlaywrightWorkerSpawner {
    readonly handles: ProgrammableHandle[] = [];

    spawn(request: PlaywrightWorkerSpawnRequest): PlaywrightWorkerHandle {
        const handle = new ProgrammableHandle(request, 6000 + this.handles.length);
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

describe('Playwright 登录态持久化（适配器层）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'session-A', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-adapter-'));
        sessionDir = path.join(workspaceRoot, 'agent-A');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_ISOLATED', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', '');
        vi.stubEnv('BROWSER_MCP_CAPS', '');
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '0');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    it('默认 storage 模式：isolated + --caps storage，且不占用持久 profile', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const config = spawner.handles[0].launchConfig();

        expect(config.args).toContain('--isolated');
        expect(config.args).not.toContain('--user-data-dir');
        expect(argValue(config, '--caps')).toBe('storage');
        // 尚无已保存登录态时不注入 --storage-state
        expect(argValue(config, '--storage-state')).toBeUndefined();
    });

    it('已保存登录态会在下次启动时自动注入 --storage-state', async () => {
        const file = storageStateFile(workspaceRoot, USER);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            cookies: [{ name: 'sid', value: 'v', domain: 'oa.example.com', path: '/', expires: -1 }],
            origins: [],
        }), 'utf-8');

        await adapter.connect(USER, workspaceRoot, scope());
        const config = spawner.handles[0].launchConfig();

        expect(argValue(config, '--storage-state')).toBe(file);
        expect(config.args).toContain('--isolated');
    });

    it('用户已配置其它 caps 时保留，并追加 storage', async () => {
        vi.stubEnv('BROWSER_MCP_CAPS', 'vision,pdf');
        await adapter.connect(USER, workspaceRoot, scope());
        expect(argValue(spawner.handles[0].launchConfig(), '--caps')).toBe('vision,pdf,storage');
    });

    it('profile 模式使用工作区级持久 profile', async () => {
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'profile');
        await adapter.connect(USER, workspaceRoot, scope());
        const config = spawner.handles[0].launchConfig();

        expect(config.args).toContain('--user-data-dir');
        expect(config.args).not.toContain('--isolated');
        const userDataDir = argValue(config, '--user-data-dir')!;
        expect(userDataDir).toBe(path.join(workspaceRoot, '.playwright', 'state', USER, 'profile'));
        expect(existsSync(userDataDir)).toBe(true);
    });

    it('off 模式不加载也不保存登录态', async () => {
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'off');
        const file = storageStateFile(workspaceRoot, USER);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({ cookies: [{ name: 'sid', value: 'v', domain: 'a.com', path: '/', expires: -1 }] }), 'utf-8');

        await adapter.connect(USER, workspaceRoot, scope());
        const config = spawner.handles[0].launchConfig();
        expect(config.args).toContain('--isolated');
        expect(argValue(config, '--storage-state')).toBeUndefined();
    });

    it('桥接工具包含 7 个登录态/表单工具', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const names = adapter.getBridgeToolDefinitions(USER, workspaceRoot, scope()).map((item) => item.name);

        for (const nativeName of Object.values(PLAYWRIGHT_STATE_TOOL_NAMES)) {
            expect(names).toContain(buildPlaywrightToolName(nativeName));
        }
        // 与 metadata 保持同一集合
        const metadata = adapter.getBridgeToolsMetadata(USER, workspaceRoot, scope()).map((item) => item.function.name);
        expect(metadata).toEqual(names);
    });

    it('browser_cookie_save 落盘到工作区，状态工具能读到摘要且不含 cookie 值', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (name, args) => {
            // 同步写文件：真实 MCP 是落盘完成后才返回，异步 mock 会引入读取竞态
            if (name !== 'browser_storage_state') return { content: [{ type: 'text', text: 'ok' }] };
            const target = path.join(handle.outputRoot(), String(args.filename));
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, JSON.stringify({
                cookies: [
                    { name: 'JSESSIONID', value: 'super-secret-session', domain: 'oa.example.com', path: '/', expires: -1 },
                    { name: 'uid', value: 'zhang', domain: 'oa.example.com', path: '/', expires: -1 },
                ],
                origins: [{ origin: 'https://oa.example.com', localStorage: [{ name: 'k', value: 'v' }] }],
            }), 'utf-8');
            return { content: [{ type: 'text', text: 'saved' }] };
        };

        const saved = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            {},
            USER, workspaceRoot, scope(),
        ) as any;
        expect(saved.status).toBe('ok');
        expect(saved.saved).toBe(true);
        expect(saved.summary.cookieCount).toBe(2);

        const file = storageStateFile(workspaceRoot, USER);
        const onDisk = JSON.parse(await readFile(file, 'utf-8'));
        expect(onDisk.cookies).toHaveLength(2);

        // 导出用的临时文件不应留在 output 目录
        const { readdir } = await import('node:fs/promises');
        const leftovers = await readdir(handle.outputRoot());
        expect(leftovers.filter((name) => /^storage-state-.*\.json$/.test(name))).toEqual([]);

        const status = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieStatus),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(status.saved).toBe(true);
        expect(status.text).toContain('cookie 2 个');
        expect(status.text).not.toContain('super-secret-session');
    });

    it('cookie_save 遵守超集守卫：登出态不覆盖，force 可覆盖', async () => {
        const file = storageStateFile(workspaceRoot, USER);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            cookies: [{ name: 'JSESSIONID', value: 'old', domain: 'a.com', path: '/', expires: -1 }],
        }), 'utf-8');

        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        let payload = {
            cookies: [{ name: 'other', value: 'x', domain: 'a.com', path: '/', expires: -1 }],
            origins: [],
        };
        handle.handler = (name, args) => {
            const target = path.join(handle.outputRoot(), String(args.filename));
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, JSON.stringify(payload), 'utf-8');
            return { content: [{ type: 'text', text: 'saved' }] };
        };

        const blocked = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(blocked.saved).toBe(false);
        expect(blocked.reason).toBe('subset');
        expect(blocked.text).toContain('force: true');
        // 原有登录态还在
        expect(JSON.parse(await readFile(file, 'utf-8')).cookies[0].name).toBe('JSESSIONID');

        const forced = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            { force: true }, USER, workspaceRoot, scope(),
        ) as any;
        expect(forced.saved).toBe(true);
        expect(JSON.parse(await readFile(file, 'utf-8')).cookies[0].name).toBe('other');
    });

    it('cookie_forget 需要 confirm，cookie_restore 使用已保存文件', async () => {
        const file = storageStateFile(workspaceRoot, USER);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            cookies: [{ name: 'JSESSIONID', value: 'v', domain: 'a.com', path: '/', expires: -1 }],
        }), 'utf-8');
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const calls: string[] = [];
        handle.handler = (name) => {
            calls.push(name);
            return { content: [{ type: 'text', text: 'restored' }] };
        };

        const denied = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieForget),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(denied.status).toBe('error');
        expect(existsSync(file)).toBe(true);

        const restored = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieRestore),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(restored.status).toBe('ok');
        expect(calls).toContain('browser_set_storage_state');

        const forgotten = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieForget),
            { confirm: true }, USER, workspaceRoot, scope(),
        ) as any;
        expect(forgotten.removed).toBe(true);
        expect(existsSync(file)).toBe(false);
    });

    it('form_remember 记录字段并跳过密码，form_recall 回填', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        let appliedPayload: any = null;
        handle.handler = (name, args) => {
            if (name !== 'browser_evaluate') throw new Error(`unexpected tool ${name}`);
            const fn = String(args.function);
            if (fn.includes('location.href')) {
                return {
                    content: [{
                        type: 'text',
                        text: '### Result\n' + JSON.stringify({
                            url: 'https://oa.example.com/leave',
                            fields: [
                                { key: 'applicant', name: 'applicant', type: 'text', value: '张三' },
                                { key: 'password', name: 'password', type: 'password', value: 'secret' },
                                { key: 'reason', name: 'reason', type: 'textarea', value: '年假' },
                            ],
                        }),
                    }],
                };
            }
            // 回填脚本：截获 payload
            const match = fn.match(/const payload = (\[[\s\S]*?\]);/);
            appliedPayload = match ? JSON.parse(match[1]) : null;
            return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify({ applied: 2, missing: [] }) }] };
        };

        const remembered = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formRemember),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(remembered.saved).toBe(true);
        expect(remembered.fieldCount).toBe(2);
        expect(remembered.skippedSensitive).toBe(1);
        expect(remembered.host).toBe('oa.example.com');

        const formFile = formMemoryFile(workspaceRoot, USER, 'oa.example.com');
        const stored = JSON.parse(await readFile(formFile, 'utf-8'));
        expect(stored.fields.map((field: any) => field.key)).toEqual(['applicant', 'reason']);
        expect(JSON.stringify(stored)).not.toContain('secret');

        const recalled = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formRecall),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(recalled.status).toBe('ok');
        expect(recalled.applied).toBe(2);
        expect(appliedPayload?.map((field: any) => field.key)).toEqual(['applicant', 'reason']);

        const listed = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formList),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(listed.count).toBe(1);
        expect(listed.text).toContain('oa.example.com');
    });
});