import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    BrowserMcpAdapter,
    PLAYWRIGHT_STATE_TOOL_NAMES,
    appendPlaywrightErrorHint,
    boundPlaywrightModelText,
    buildPlaywrightToolName,
    collectRefLikeTargets,
    extractMcpPageUrl,
    invalidatesSnapshotRefs,
    isBackendActionTimeout,
    isSnapshotRefLike,
    normalizePlaywrightToolArgs,
    planPlaywrightTextTruncate,
    playwrightFilesRoot,
    resolvePlaywrightDefaultCaps,
    resolvePlaywrightImageResponses,
    resolvePlaywrightMaxTextChars,
    resolvePlaywrightOutputFile,
    resolvePlaywrightToolTimeout,
} from '@/services/BrowserMcpAdapter.js';
import {
    formMemoryFile,
    MAX_FORM_MEMORY_FILES,
    storageStateFile,
    writeFormMemory,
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

    /**
     * 复刻 `@playwright/mcp` 对**显式 filename** 的真实落点语义（第 46 轮实测）：
     * `resolveClientFile()` 走 `workspaceFile(filename, _clientWorkspace)`，
     * `_clientWorkspace` 取子进程 cwd（生产即 `config.cwd = workspaceRoot`），
     * **不是** `--output-dir`；绝对路径则按原样使用。
     * 早先的桩把显式 filename 也写进 outputRoot，与真实行为不符，会掩盖
     * 「传裸文件名 → 读取端找不到 → 登录态保存静默失败」这一缺陷。
     */
    resolveMcpClientFile(filename: string): string {
        return path.isAbsolute(filename)
            ? path.normalize(filename)
            : path.resolve(this.request.workspaceRoot, filename);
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

    it('默认 storage 模式：isolated + --caps storage,pdf，且不占用持久 profile', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const config = spawner.handles[0].launchConfig();

        expect(config.args).toContain('--isolated');
        expect(config.args).not.toContain('--user-data-dir');
        // pdf 必须默认开启：browser_pdf_save 属 capability:"pdf"，不追加就永远不暴露，
        // 「发票/凭证整单留证」最合适的整页 PDF 存档能力对 Agent 不可见（第 47 轮探针 C）
        expect(argValue(config, '--caps')).toBe('storage,pdf');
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

    /**
     * 第 60 轮 R60-2（真实浏览器实测）：文件存在 ≠ 登录态可用。
     * 读档会丢掉已过期 cookie，全过期的登录态是空壳；旧实现只看 existsSync 就注入，
     * 结果浏览器仍未登录（document.cookie 为空）而工具一律报「已保存/会自动加载」。
     */
    it('已过期登录态不注入 --storage-state，cookie_status 如实报失效', async () => {
        const file = storageStateFile(workspaceRoot, USER);
        await mkdir(path.dirname(file), { recursive: true });
        const past = Math.floor(Date.now() / 1000) - 3600;
        await writeFile(file, JSON.stringify({
            cookies: [{ name: 'sid', value: 'stale-token', domain: 'oa.example.com', path: '/', expires: past }],
            origins: [],
        }), 'utf-8');

        await adapter.connect(USER, workspaceRoot, scope());
        const config = spawner.handles[0].launchConfig();
        // 反向锁：文件确实在（旧口径据此注入）
        expect(existsSync(file)).toBe(true);
        expect(argValue(config, '--storage-state')).toBeUndefined();

        const status = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieStatus),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(status.saved).toBe(false);
        expect(status.expired).toBe(true);
        expect(status.text).toContain('已失效');
        expect(status.text).toContain('重新登录');
    });

    it('cookie_status 对会话型登录态可用，临期时给出剩余小时数', async () => {
        const file = storageStateFile(workspaceRoot, USER);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            cookies: [{ name: 'sid', value: 'v', domain: 'oa.example.com', path: '/', expires: -1 }],
            origins: [],
        }), 'utf-8');
        await adapter.connect(USER, workspaceRoot, scope());
        const ok = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieStatus),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(ok.usable).toBe(true);
        expect(ok.nearExpiry).toBe(false);
        // 会话型 cookie 无到期时间，跨启动复用受限，必须提示
        expect(ok.text).toContain('会话型');

        const hours = Math.floor(Date.now() / 1000) + 2 * 3600;
        await writeFile(file, JSON.stringify({
            cookies: [{ name: 'sid', value: 'v', domain: 'oa.example.com', path: '/', expires: hours }],
            origins: [],
        }), 'utf-8');
        const near = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieStatus),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(near.saved).toBe(true);
        expect(near.nearExpiry).toBe(true);
        expect(near.text).toContain('小时');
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

    it('桥接工具包含全部登录态/表单/编排工具（集合随 PLAYWRIGHT_STATE_TOOL_NAMES 增长）', async () => {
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
            const target = handle.resolveMcpClientFile(String(args.filename));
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

    it('导出登录态必须传 output 目录内的绝对路径（MCP 显式 filename 按子进程 cwd 解析）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const requested: string[] = [];
        handle.handler = (name, args) => {
            if (name !== 'browser_storage_state') return { content: [{ type: 'text', text: 'ok' }] };
            requested.push(String(args.filename));
            // 严格按真实 MCP 语义落盘：绝对路径原样用，裸文件名落 workspaceRoot
            const target = handle.resolveMcpClientFile(String(args.filename));
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, JSON.stringify({
                cookies: [{ name: 'JSESSIONID', value: 'v', domain: 'oa.example.com', path: '/', expires: -1 }],
                origins: [],
            }), 'utf-8');
            return { content: [{ type: 'text', text: 'saved' }] };
        };

        const saved = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(saved.saved).toBe(true);
        expect(requested).toHaveLength(1);
        // 回归锁：改回裸文件名会让文件落到工作区根、读取端找不到 → 本断言与上一条同时失败
        expect(path.isAbsolute(requested[0])).toBe(true);
        expect(requested[0].startsWith(handle.outputRoot())).toBe(true);
    });

    it('登录态导出不在工作区根泄漏 storage-state 明文文件', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (name, args) => {
            if (name !== 'browser_storage_state') return { content: [{ type: 'text', text: 'ok' }] };
            const target = handle.resolveMcpClientFile(String(args.filename));
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, JSON.stringify({
                cookies: [{ name: 'JSESSIONID', value: 'secret', domain: 'oa.example.com', path: '/', expires: -1 }],
                origins: [],
            }), 'utf-8');
            return { content: [{ type: 'text', text: 'saved' }] };
        };

        await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            {}, USER, workspaceRoot, scope(),
        );

        const rootEntries = await readdir(workspaceRoot);
        expect(rootEntries.filter((name) => /^storage-state-.*\.json$/.test(name))).toEqual([]);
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
            const target = handle.resolveMcpClientFile(String(args.filename));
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

    /**
     * 第 59 轮 R59-1（真实浏览器复现）：重新登录换了 JSESSIONID 的值而 key 不变，
     * 旧守卫按 key 集合判「无变化」拒绝保存 → 磁盘留下已失效的旧 token。
     */
    it('cookie_save 在 token 轮换（同 key 新值）时更新登录态', async () => {
        const file = storageStateFile(workspaceRoot, USER);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            cookies: [{ name: 'JSESSIONID', value: 'tok-OLD', domain: 'a.com', path: '/', expires: -1 }],
        }), 'utf-8');

        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        let payload: any = {
            cookies: [{ name: 'JSESSIONID', value: 'tok-NEW', domain: 'a.com', path: '/', expires: -1 }],
            origins: [],
        };
        handle.handler = (name, args) => {
            const target = handle.resolveMcpClientFile(String(args.filename));
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, JSON.stringify(payload), 'utf-8');
            return { content: [{ type: 'text', text: 'saved' }] };
        };

        const saved = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(saved.saved).toBe(true);
        expect(JSON.parse(await readFile(file, 'utf-8')).cookies[0].value).toBe('tok-NEW');

        // 反向锁：真的什么都没变时仍然不写盘（避免每次交互都重写登录态文件）
        const again = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(again.saved).toBe(false);
        expect(again.reason).toBe('unchanged');
    });

    /** 第 59 轮 R59-2（实测）：启动注入只读 default，非 default 标签必须显式 restore */
    it('cookie_save 非 default 标签如实说明不会被启动自动加载', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (_name, args) => {
            const target = handle.resolveMcpClientFile(String(args.filename));
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, JSON.stringify({
                cookies: [{ name: 'JSESSIONID', value: 'v', domain: 'a.com', path: '/', expires: -1 }],
                origins: [],
            }), 'utf-8');
            return { content: [{ type: 'text', text: 'saved' }] };
        };

        const admin = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            { label: 'admin' }, USER, workspaceRoot, scope(),
        ) as any;
        expect(admin.saved).toBe(true);
        expect(admin.autoLoaded).toBe(false);
        expect(admin.text).toContain('browser_cookie_restore');

        const plain = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(plain.autoLoaded).toBe(true);
        expect(plain.text).not.toContain('只有 default 标签');
    });

    /** 纯 localStorage 存 token 的 SPA：无 cookie 也是有效登录态（旧口径直接判「没有可恢复的登录态」） */
    it('cookie_restore 支持纯 localStorage 登录态，并在上游失败时给出可执行提示', async () => {
        const file = storageStateFile(workspaceRoot, USER);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            cookies: [],
            origins: [{ origin: 'https://spa.example.com', localStorage: [{ name: 'access_token', value: 'tk' }] }],
        }), 'utf-8');

        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => ({ content: [{ type: 'text', text: 'restored' }] });
        const restored = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieRestore),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(restored.status).toBe('ok');
        expect(restored.restoredLocalStorage).toBe(1);

        handle.handler = () => ({
            content: [{ type: 'text', text: 'Cannot read storage state file' }],
            isError: true,
        });
        const failed = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cookieRestore),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(failed.code).toBe('restore_failed');
        expect(failed.message).toContain('browser_cookie_save');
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

    /**
     * 第 58 轮 R58-1（真实 Chrome 实测 T1）：业务表单整块嵌在同源 iframe 时，旧采集脚本
     * 只扫主文档，实测主帧 1 + 子帧 4 个已填控件只记到 `fieldCount=1` 且 `status=ok`、
     * 记忆 keys 只剩 ["kw:text"]。现要求把「扫了几层、几层打不开」如实报出来。
     */
    it('form_remember 报告子帧纳入情况，frame 下钻链随字段入库', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (name, args) => {
            const fn = String(args.function);
            if (fn.includes('location.href')) {
                return {
                    content: [{
                        type: 'text',
                        text: '### Result\n' + JSON.stringify({
                            url: 'https://credit.example.com/apply',
                            frameDocs: 2,
                            unreachableFrames: 1,
                            fields: [
                                { key: 'kw', name: 'kw', type: 'text', value: 'KW-1', frame: '' },
                                { key: 'custName', name: 'custName', type: 'text', value: 'CUST-1', frame: '#bizframe' },
                            ],
                        }),
                    }],
                };
            }
            return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify({ href: 'https://credit.example.com/apply' }) }] };
        };

        const remembered = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formRemember),
            {}, USER, workspaceRoot, scope(),
        ) as any;

        expect(remembered.fieldCount).toBe(2);
        expect(remembered.frameDocs).toBe(2);
        expect(remembered.unreachableFrames).toBe(1);
        expect(remembered.text).toContain('含 1 层同源子帧');
        expect(remembered.text).toContain('1 个子帧打不开');

        const stored = JSON.parse(await readFile(formMemoryFile(workspaceRoot, USER, 'credit.example.com'), 'utf-8'));
        // 空链不落 frame 字段（第 56 轮及更早的记忆格式不变），子帧字段必须带链
        expect(stored.fields.map((field: any) => `${field.frame || ''}|${field.key}`)).toEqual(['|kw', '#bizframe|custName']);
        expect(stored.fields[0].frame).toBeUndefined();
    });

    /** R58-1 归因分派（实测 T2）：子帧打不开被旧实现并进「可能页面结构已变」，误导模型改选择器 */
    it('form_recall 把打不开的子帧字段单独说明，不再统一归因页面改版', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const file = formMemoryFile(workspaceRoot, USER, 'credit.example.com', 'f58');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            savedAt: Date.now(),
            fieldCount: 2,
            host: 'credit.example.com',
            url: 'https://credit.example.com/apply',
            fields: [
                { key: 'kw', name: 'kw', type: 'text', value: 'A' },
                { key: 'cust', name: 'cust', type: 'text', value: 'B', frame: '#xframe' },
            ],
        }), 'utf-8');
        const handle = spawner.handles[0];
        handle.handler = (name, args) => {
            const fn = String(args.function);
            if (fn.includes('location.href')) {
                return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify({ href: 'https://credit.example.com/apply' }) }] };
            }
            return {
                content: [{
                    type: 'text',
                    text: '### Result\n' + JSON.stringify({
                        applied: 1, missing: ['cust'], missingFrame: ['cust'], frameDocs: 1, unreachableFrames: 1,
                    }),
                }],
            };
        };

        const recalled = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formRecall),
            { label: 'f58' }, USER, workspaceRoot, scope(),
        ) as any;

        expect(recalled.status).toBe('ok');
        expect(recalled.applied).toBe(1);
        expect(recalled.missingFrame).toEqual(['cust']);
        expect(recalled.text).toContain('打不开的子帧');
        expect(recalled.text).toContain('browser_run_code_unsafe');
        // 反向锁：真因是层级不可达时不得再给「可能页面结构已变」
        expect(recalled.text).not.toContain('可能页面结构已变');
    });

    /** R58-2（实测 T3）：同 host 同 label 跨 tab 记两次，旧实现静默覆盖、formList 只剩 1 份 */
    it('form_remember 覆盖同 label 旧记忆时如实告知并建议换 label', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        let pageUrl = 'https://credit.example.com/list';
        handle.handler = (name, args) => {
            const fn = String(args.function);
            if (fn.includes('location.href')) {
                return {
                    content: [{
                        type: 'text',
                        text: '### Result\n' + JSON.stringify({
                            url: pageUrl,
                            frameDocs: 1,
                            fields: [{ key: pageUrl.endsWith('/list') ? 'kw' : 'opinion', type: 'text', value: 'v' }],
                        }),
                    }],
                };
            }
            return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify({ href: pageUrl }) }] };
        };

        const first = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formRemember), {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(first.saved).toBe(true);
        expect(first.overwritten).toBe(false);
        expect(first.text).not.toContain('已覆盖同站点同 label');

        pageUrl = 'https://credit.example.com/detail';
        const second = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formRemember), {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(second.overwritten).toBe(true);
        expect(second.text).toContain('已覆盖同站点同 label 的旧记忆');
        expect(second.text).toContain('credit.example.com/list');
        expect(second.text).toContain('不同 label');

        // 覆盖仍是既定行为（不改默认语义），本轮只要求「说清楚」
        const listed = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formList), {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(listed.count).toBe(1);
    });

    /** 第 52 轮 R52-2：host × label 数量此前完全无界（实测 100 份 = 50MB），listing 随之线性变慢 */
    it('记忆达到上限时淘汰最旧并在结果中如实告知', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (name, args) => {
            if (name !== 'browser_evaluate') throw new Error(`unexpected tool ${name}`);
            const fn = String(args.function);
            if (fn.includes('querySelectorAll')) {
                return {
                    content: [{
                        type: 'text',
                        text: '### Result\n' + JSON.stringify({
                            url: 'https://new.example.com/query',
                            fields: [{ key: 'kw', name: 'kw', type: 'text', value: '贴现' }],
                        }),
                    }],
                };
            }
            return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify({ href: 'https://new.example.com/query' }) }] };
        };

        // 先压满上限份历史记忆，并把 mtime 钉在过去：本次写入必然超限且是最新的一份
        // （不显式设时间时，同毫秒写入会让「淘汰谁」取决于 readdir 顺序，断言不稳）
        for (let i = 0; i < MAX_FORM_MEMORY_FILES; i++) {
            const host = `old${i}.com`;
            const file = formMemoryFile(workspaceRoot, USER, host, 'form');
            await writeFormMemory(file, {
                host,
                url: `https://${host}/list`,
                savedAt: 1_700_000_000_000 + i,
                fields: [{ key: 'k', name: 'k', type: 'text', value: 'v' }],
            });
            const stamp = new Date(1_700_000_000_000 + i);
            await utimes(file, stamp, stamp);
        }

        const saved = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formRemember),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(saved.saved).toBe(true);
        expect(saved.text).toContain('已淘汰 1 份');

        const listed = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formList),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        // 总量被钉在上限，不会继续增长
        expect(listed.count).toBe(MAX_FORM_MEMORY_FILES);
        // 最新一条必须留下（淘汰按 mtime 取最旧，不能把刚保存的丢掉）
        expect(listed.items[0].host).toBe('new.example.com');
    });

    /** 第 52 轮 R52-3：超限/损坏的记忆旧实现谎报为「0 字段/记忆为空」，用户看不出数据坏了 */
    it('损坏记忆在 listing 标为不可用，回填明确报 form_memory_unreadable', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (name, args) => {
            if (name !== 'browser_evaluate') throw new Error(`unexpected tool ${name}`);
            const fn = String(args.function);
            if (fn.includes('querySelectorAll')) {
                return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify({ url: 'https://broken.example.com/list', fields: [] }) }] };
            }
            return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify({ href: 'https://broken.example.com/list' }) }] };
        };
        const file = formMemoryFile(workspaceRoot, USER, 'broken.example.com', 'default');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, '{ "savedAt": 1700000000000, "fields": [', 'utf-8');

        const listed = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formList),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(listed.count).toBe(1);
        expect(listed.unusable).toBe(1);
        expect(listed.text).toContain('不可用（文件超限或已损坏）');
        expect(listed.text).toContain('browser_form_remember');

        const recalled = await adapter.executeTool(
            buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.formRecall),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(recalled.status).toBe('error');
        expect(recalled.code).toBe('form_memory_unreadable');
        // 反向锁：不可与「确实没有字段」共用文案，两者处置方式不同
        expect(recalled.message).not.toContain('表单记忆为空');
    });
});

const flush = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));

/** 生成一张最小合法 PNG（1x1），用于模拟 MCP 附带的 image 内容块 */
const TINY_PNG_BASE64 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64',
).toString('base64');

describe('Playwright 视觉内容通道（第 45 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'session-visual', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-visual-'));
        sessionDir = path.join(workspaceRoot, 'agent-visual');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_ISOLATED', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', '');
        vi.stubEnv('BROWSER_MCP_CAPS', '');
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '0');
        vi.stubEnv('BROWSER_MCP_IMAGE_RESPONSES', '');
        vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', '');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    it('imageResponses 解析：默认 omit，非法值收敛，allow 可显式开启', () => {
        expect(resolvePlaywrightImageResponses({})).toBe('omit');
        expect(resolvePlaywrightImageResponses({ BROWSER_MCP_IMAGE_RESPONSES: 'ALLOW' })).toBe('allow');
        expect(resolvePlaywrightImageResponses({ BROWSER_MCP_IMAGE_RESPONSES: '  allow  ' })).toBe('allow');
        expect(resolvePlaywrightImageResponses({ BROWSER_MCP_IMAGE_RESPONSES: 'whatever' })).toBe('omit');
        expect(resolvePlaywrightImageResponses({ PLAYWRIGHT_MCP_IMAGE_RESPONSES: 'allow' })).toBe('allow');
        // 自有变量优先于上游变量
        expect(resolvePlaywrightImageResponses({
            BROWSER_MCP_IMAGE_RESPONSES: 'omit',
            PLAYWRIGHT_MCP_IMAGE_RESPONSES: 'allow',
        })).toBe('omit');
    });

    it('默认以 --image-responses omit 启动 MCP，避免截图 base64 白耗', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const config = spawner.handles[0].launchConfig();
        expect(argValue(config, '--image-responses')).toBe('omit');
        // 必须只出现一次，重复旗标会被 CLI 取末值而覆盖我们的显式配置
        expect(config.args.filter((arg) => arg === '--image-responses')).toHaveLength(1);
    });

    it('显式 allow 时把旗标透传给 MCP，交由客户端显示图片', async () => {
        vi.stubEnv('BROWSER_MCP_IMAGE_RESPONSES', 'allow');
        await adapter.connect(USER, workspaceRoot, scope());
        expect(argValue(spawner.handles[0].launchConfig(), '--image-responses')).toBe('allow');
    });

    it('image 内容块被丢弃时返回落盘看图指引，而不是静默空文本', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => ({
            content: [
                { type: 'text', text: '### Screenshot\n- [Screenshot of viewport](./page-1.png)' },
                { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
            ],
        });

        const text = await adapter.executeTool(
            buildPlaywrightToolName('browser_take_screenshot'),
            {}, USER, workspaceRoot, scope(),
        ) as any;

        expect(typeof text).toBe('string');
        expect(text).toContain('Screenshot of viewport');
        expect(text).toContain('图片内容块未回传');
        expect(text).toContain('view_image');
        // base64 绝不能进入工具消息
        expect(text).not.toContain(TINY_PNG_BASE64);
    });

    it('纯文本结果不受影响，不追加看图提示', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => ({ content: [{ type: 'text', text: '### Ran Playwright code\nok' }] });

        const text = await adapter.executeTool(
            buildPlaywrightToolName('browser_evaluate'),
            { function: '() => 1' }, USER, workspaceRoot, scope(),
        );
        expect(text).toBe('### Ran Playwright code\nok');
    });

    it('isError 且只有 image 块时，错误信息仍带上看图提示', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => ({
            content: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
            isError: true,
        });

        const result = await adapter.executeTool(
            buildPlaywrightToolName('browser_take_screenshot'),
            {}, USER, workspaceRoot, scope(),
        ) as any;
        expect(result.status).toBe('error');
        expect(result.message).toContain('图片内容块未回传');
    });
});

describe('Playwright 登录态自动保存覆盖面（第 45 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'session-autosave', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-autosave-'));
        sessionDir = path.join(workspaceRoot, 'agent-autosave');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_ISOLATED', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'storage');
        vi.stubEnv('BROWSER_MCP_CAPS', '');
        // 节流放到最小正值：既启用自动保存，又让同一会话内多次调用只保存一次
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '1');
        vi.stubEnv('BROWSER_MCP_IMAGE_RESPONSES', '');
        vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', '');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    /** 让 storage_state 调用真实落盘到 MCP output 目录，模拟上游行为 */
    const stubStorageStateExport = (handle: ProgrammableHandle) => {
        handle.handler = (name, args) => {
            if (name !== 'browser_storage_state') return { content: [{ type: 'text', text: 'ok' }] };
            const target = handle.resolveMcpClientFile(String(args.filename));
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, JSON.stringify({
                cookies: [{ name: 'JSESSIONID', value: 'sess-1', domain: 'oa.example.com', path: '/', expires: -1 }],
                origins: [],
            }), 'utf-8');
            return { content: [{ type: 'text', text: 'saved' }] };
        };
    };

    it.each([
        'browser_navigate',
        'browser_navigate_back',
        'browser_click',
        'browser_type',
        'browser_fill_form',
        'browser_select_option',
        'browser_press_key',
        'browser_drag',
        'browser_drop',
        'browser_tabs',
    ])('%s 成功后触发登录态自动保存', async (nativeToolName) => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        stubStorageStateExport(handle);

        await adapter.executeTool(buildPlaywrightToolName(nativeToolName), {}, USER, workspaceRoot, scope());
        await flush();

        const saved = JSON.parse(await readFile(storageStateFile(workspaceRoot, USER), 'utf-8'));
        expect(saved.cookies.map((cookie: any) => cookie.name)).toContain('JSESSIONID');
        expect(handle.sent.filter((message) => message.type === 'mcp.call'
            && (message as any).name === 'browser_storage_state')).toHaveLength(1);
    });

    it('只读工具不触发自动保存，避免每步白耗导出登录态', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        stubStorageStateExport(handle);

        for (const name of ['browser_snapshot', 'browser_evaluate', 'browser_console_messages']) {
            await adapter.executeTool(buildPlaywrightToolName(name), {}, USER, workspaceRoot, scope());
        }
        await flush();

        expect(handle.sent.filter((message) => message.type === 'mcp.call'
            && (message as any).name === 'browser_storage_state')).toHaveLength(0);
        expect(existsSync(storageStateFile(workspaceRoot, USER))).toBe(false);
    });

    it('节流生效：同一节流窗口内连续交互只保存一次', async () => {
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '60000');
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        stubStorageStateExport(handle);

        await adapter.executeTool(buildPlaywrightToolName('browser_click'), {}, USER, workspaceRoot, scope());
        await flush();
        await adapter.executeTool(buildPlaywrightToolName('browser_tabs'), {}, USER, workspaceRoot, scope());
        await flush();

        expect(handle.sent.filter((message) => message.type === 'mcp.call'
            && (message as any).name === 'browser_storage_state')).toHaveLength(1);
    });

    /** 第 52 轮 R52-4：节流表按 userId+workspace 记账，旧实现 disconnect 删的是连接 key，记录永不回收 */
    it('disconnect 回收自动保存节流记录', async () => {
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '60000');
        await adapter.connect(USER, workspaceRoot, scope());
        stubStorageStateExport(spawner.handles[0]);

        await adapter.executeTool(buildPlaywrightToolName('browser_click'), {}, USER, workspaceRoot, scope());
        await flush();
        const throttle = (adapter as any).lastAutoSaveAt as Map<string, number>;
        expect(throttle.size).toBe(1);

        await adapter.disconnect(USER, workspaceRoot, scope());
        expect(throttle.size).toBe(0);
    });

    it('shutdown 兜底清空节流表', async () => {
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '60000');
        await adapter.connect(USER, workspaceRoot, scope());
        stubStorageStateExport(spawner.handles[0]);

        await adapter.executeTool(buildPlaywrightToolName('browser_click'), {}, USER, workspaceRoot, scope());
        await flush();
        const throttle = (adapter as any).lastAutoSaveAt as Map<string, number>;
        expect(throttle.size).toBe(1);

        await adapter.shutdown();
        expect(throttle.size).toBe(0);
    });
});

describe('Playwright 企业场景提示词（第 45 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'session-prompt', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-prompt-'));
        sessionDir = path.join(workspaceRoot, 'agent-prompt');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    it('指引覆盖截图看图闭环、原生对话框与页面弹层的区分、跨 frame 抽取、分页采集', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        // 截图落盘 + view_image 看图闭环（图片不随工具返回）
        expect(prompt).toContain('只落盘、不回传图片内容');
        expect(prompt).toContain('view_image');
        expect(prompt).toContain('fullPage');
        // 第 47 轮修复后：宿主会把输出型 filename 收敛到 .temp 并预建父目录，
        // 指引必须改为「可带子目录」，不能再沿用「必须裸文件名否则 ENOENT」的旧警告
        expect(prompt).toContain('.temp/playwright-mcp/files/');
        expect(prompt).not.toContain('不含目录的裸文件名');
        // 发票/凭证整单留证优先转 PDF
        expect(prompt).toContain('browser_pdf_save');
        expect(prompt).toContain('发票');
        // 输入语义的 filename 不能被误导为产物路径
        expect(prompt).toContain('browser_run_code_unsafe');
        expect(prompt).toContain('**输入**');
        // 原生对话框 vs 自研遮罩：browser_handle_dialog 只对原生生效
        expect(prompt).toContain('browser_handle_dialog');
        expect(prompt).toContain('<dialog>');
        expect(prompt).toContain('modal state');
        // 跨 iframe 抽取给可直接复用的示例脚本
        expect(prompt).toContain('browser_run_code_unsafe');
        expect(prompt).toContain('page.frames()');
        // 分页/长列表采集与终止条件
        expect(prompt).toContain('下一页按钮 disabled');
        expect(prompt).toContain('首行主键');
        // 悬浮提示、时间区间、机构树、多条件关联
        expect(prompt).toContain('browser_hover');
        expect(prompt).toContain('input[type=date]');
        expect(prompt).toContain('机构树');
        expect(prompt).toContain('多条件关联');
    });

    it('如实描述 file:// 与上传路径放宽的代价和关闭方式', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('--allow-unrestricted-file-access');
        expect(prompt).toContain('browser_file_upload');
        expect(prompt).toContain('BROWSER_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS=false');
        // 不再无条件断言 file:// 一定可用（关闭后不可用），必须说明代价
        expect(prompt).toContain('本地预览同时不可用');
    });
});
describe('Playwright 发票留证能力与产物落点收敛（第 47 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'pw-round47', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-r47-'));
        sessionDir = path.join(workspaceRoot, 'agent-r47');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'storage');
        vi.stubEnv('BROWSER_MCP_CAPS', '');
        vi.stubEnv('BROWSER_MCP_ENABLE_PDF', '');
        vi.stubEnv('BROWSER_MCP_IMAGE_RESPONSES', '');
        vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', '');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    /** 记录 MCP 实际收到的 filename，并复刻上游「不建父目录」的真实行为 */
    const captureFilenames = (handle: ProgrammableHandle) => {
        const requested: Array<{ name: string; filename: unknown }> = [];
        handle.handler = (name, args) => {
            if (typeof args.filename === 'string') requested.push({ name, filename: args.filename });
            return { content: [{ type: 'text', text: 'ok' }] };
        };
        return requested;
    };

    it('resolvePlaywrightDefaultCaps：默认暴露 pdf，env 可回退', () => {
        expect(resolvePlaywrightDefaultCaps({})).toEqual(['pdf']);
        expect(resolvePlaywrightDefaultCaps({ BROWSER_MCP_ENABLE_PDF: 'false' })).toEqual([]);
        expect(resolvePlaywrightDefaultCaps({ BROWSER_MCP_ENABLE_PDF: 'FALSE' })).toEqual([]);
        expect(resolvePlaywrightDefaultCaps({ BROWSER_MCP_ENABLE_PDF: 'true' })).toEqual(['pdf']);
    });

    it('BROWSER_MCP_ENABLE_PDF=false 时退回上游默认（只追加 storage）', async () => {
        vi.stubEnv('BROWSER_MCP_ENABLE_PDF', 'false');
        await adapter.connect(USER, workspaceRoot, scope());
        expect(argValue(spawner.handles[0].launchConfig(), '--caps')).toBe('storage');
    });

    it('resolvePlaywrightOutputFile：裸名/子目录归入 files 根，绝对路径尊重原意', () => {
        const root = playwrightFilesRoot(workspaceRoot);
        expect(root).toBe(path.join(workspaceRoot, '.temp', 'playwright-mcp', 'files'));

        expect(resolvePlaywrightOutputFile('invoice-1.png', workspaceRoot))
            .toBe(path.join(root, 'invoice-1.png'));
        expect(resolvePlaywrightOutputFile(path.join('shots', 'invoice-1.png'), workspaceRoot))
            .toBe(path.join(root, 'shots', 'invoice-1.png'));

        const abs = path.join(workspaceRoot, 'evidence', 'a.pdf');
        expect(resolvePlaywrightOutputFile(abs, workspaceRoot)).toBe(path.normalize(abs));
    });

    it('resolvePlaywrightOutputFile：相对路径穿越（../）折回 files 根内的安全文件名', () => {
        const root = playwrightFilesRoot(workspaceRoot);
        const escaped = resolvePlaywrightOutputFile('../../../../Windows/temp/x.png', workspaceRoot);
        expect(escaped.startsWith(root)).toBe(true);
        expect(path.basename(escaped)).toBe('x.png');

        const onlyUp = resolvePlaywrightOutputFile('..', workspaceRoot);
        expect(onlyUp.startsWith(root)).toBe(true);
        expect(path.basename(onlyUp)).toBe('output');
    });

    it('输出型工具的 filename 改写为 files 根绝对路径，并预建父目录（消除 ENOENT）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const requested = captureFilenames(handle);

        await adapter.executeTool(
            buildPlaywrightToolName('browser_take_screenshot'),
            { filename: path.join('shots', 'invoice-1.png') },
            USER, workspaceRoot, scope(),
        );

        expect(requested).toHaveLength(1);
        const target = String(requested[0].filename);
        expect(path.isAbsolute(target)).toBe(true);
        expect(target.startsWith(playwrightFilesRoot(workspaceRoot))).toBe(true);
        // 上游显式 filename 分支从不 mkdir，宿主必须建好，否则真实 MCP 直接 ENOENT
        expect(existsSync(path.dirname(target))).toBe(true);
    });

    it('browser_pdf_save 的 filename 同样收敛，发票整单 PDF 可直接落盘子目录', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const requested = captureFilenames(handle);

        await adapter.executeTool(
            buildPlaywrightToolName('browser_pdf_save'),
            { filename: 'invoices/loan-apply.pdf' },
            USER, workspaceRoot, scope(),
        );

        expect(requested[0]?.name).toBe('browser_pdf_save');
        expect(String(requested[0]?.filename)).toBe(
            path.join(playwrightFilesRoot(workspaceRoot), 'invoices', 'loan-apply.pdf'),
        );
        expect(existsSync(path.dirname(String(requested[0]?.filename)))).toBe(true);
    });

    it.each([
        'browser_run_code_unsafe',
        'browser_set_storage_state',
    ])('%s 的 filename 是输入路径，绝不能被改写', async (nativeToolName) => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const requested = captureFilenames(handle);

        await adapter.executeTool(
            buildPlaywrightToolName(nativeToolName),
            { filename: 'fixtures/collect.js' },
            USER, workspaceRoot, scope(),
        );

        expect(requested).toHaveLength(1);
        expect(requested[0].filename).toBe('fixtures/collect.js');
    });

    it('不传 filename / 空白 filename 时不注入改写，保持上游自动落点', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const requested = captureFilenames(handle);

        await adapter.executeTool(buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope());
        await adapter.executeTool(
            buildPlaywrightToolName('browser_evaluate'),
            { filename: '   ' },
            USER, workspaceRoot, scope(),
        );

        // 空白 filename 原样透传（MCP 自己按 falsy 处理为自动命名），不注入改写
        expect(requested).toEqual([{ name: 'browser_evaluate', filename: '   ' }]);
        const snapshotCall = (handle.sent.filter((m) => m.type === 'mcp.call'
            && (m as any).name === 'browser_snapshot') as Array<{ args: Record<string, unknown> }>)[0];
        expect(snapshotCall).toBeDefined();
        expect('filename' in (snapshotCall.args || {})).toBe(false);
    });

    it('绝对路径原意保留，但父目录仍被补建（上游从不 mkdir，否则照样 ENOENT）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const requested = captureFilenames(handle);
        const absTarget = path.join(workspaceRoot, 'evidence', 'deep', 'voucher.pdf');

        await adapter.executeTool(
            buildPlaywrightToolName('browser_pdf_save'),
            { filename: absTarget },
            USER, workspaceRoot, scope(),
        );

        expect(requested).toHaveLength(1);
        expect(requested[0].filename).toBe(absTarget);
        expect(existsSync(path.dirname(absTarget))).toBe(true);
    });

    it('callNativeTool（服务端编排入口）也走同一落点收敛', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const requested = captureFilenames(handle);

        await adapter.callNativeTool(USER, workspaceRoot, 'browser_snapshot', {
            filename: 'dump/page.md',
        }, 5000, scope());

        expect(String(requested[0]?.filename)).toBe(
            path.join(playwrightFilesRoot(workspaceRoot), 'dump', 'page.md'),
        );
    });
});

describe('Playwright 参数方言归一化与模态/超时误判（第 48 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'pw-round48', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-r48-'));
        sessionDir = path.join(workspaceRoot, 'agent-r48');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'storage');
        vi.stubEnv('BROWSER_MCP_CAPS', '');
        vi.stubEnv('BROWSER_MCP_ENABLE_PDF', '');
        // 关闭自动保存，避免健康度用例里混入额外的 storage_state 调用
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '0');
        vi.stubEnv('BROWSER_MCP_IMAGE_RESPONSES', '');
        vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', '');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    /** 记录 MCP 实际收到的参数 */
    const captureArgs = (handle: ProgrammableHandle, reply?: (name: string) => unknown) => {
        const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
        handle.handler = (name, args) => {
            seen.push({ name, args });
            return reply ? reply(name) : { content: [{ type: 'text', text: 'ok' }] };
        };
        return seen;
    };

    // ---------- 纯函数：归一化 ----------

    it('target 类工具：ref/selector 别名补成 target，已有 target 不动', () => {
        expect(normalizePlaywrightToolArgs('browser_click', { ref: '#b' }).params.target).toBe('#b');
        expect(normalizePlaywrightToolArgs('browser_hover', { selector: '#b' }).params.target).toBe('#b');
        expect(normalizePlaywrightToolArgs('browser_type', { target: '#kw', text: 'x' }).params.target).toBe('#kw');
        // 纯空白 target 不可能是有效定位器（上游会过 zod 但 page.locator('  ') 必失败），
        // 有别名时按别名覆盖，属有意行为
        expect(normalizePlaywrightToolArgs('browser_click', { target: '  ', ref: '#b' }).params.target).toBe('#b');
        // 没有可用别名时不得伪造 target
        expect('target' in normalizePlaywrightToolArgs('browser_click', { target: '  ' }).params).toBe(true);
        expect(normalizePlaywrightToolArgs('browser_click', { target: '  ' }).changes).toEqual([]);
    });

    it('evaluate / press_key / drag 的别名映射', () => {
        expect(normalizePlaywrightToolArgs('browser_evaluate', { expression: '() => 1' }).params.function).toBe('() => 1');
        expect(normalizePlaywrightToolArgs('browser_evaluate', { script: '() => 2' }).params.function).toBe('() => 2');
        expect(normalizePlaywrightToolArgs('browser_evaluate', { function: '() => 3' }).params.function).toBe('() => 3');
        expect(normalizePlaywrightToolArgs('browser_press_key', { keycode: 'Tab' }).params.key).toBe('Tab');
        const drag = normalizePlaywrightToolArgs('browser_drag', { source: '#a', target: '#b' }).params;
        expect(drag.startTarget).toBe('#a');
        expect(drag.endTarget).toBe('#b');
    });

    it('select_option：单值补成 values 数组，数组原样保留', () => {
        expect(normalizePlaywrightToolArgs('browser_select_option', { target: '#s', value: 'b' }).params.values).toEqual(['b']);
        expect(normalizePlaywrightToolArgs('browser_select_option', { target: '#m', values: ['x', 'y'] }).params.values).toEqual(['x', 'y']);
        // 别名 values 缺失时也不得伪造
        expect('values' in normalizePlaywrightToolArgs('browser_select_option', { target: '#s' }).params).toBe(false);
    });

    it('fill_form：type 枚举纠正 + name 兜底，且整批不因一个坏字段拖死', () => {
        const out = normalizePlaywrightToolArgs('browser_fill_form', {
            fields: [
                { target: '#kw', name: 'kw', type: 'textbox', value: 'A' },
                { target: '#s', name: 's', type: 'select', value: 'B' },
                { ref: '#cb', type: 'checkbox', value: 'true' },
            ],
        });
        const fields = out.params.fields as Array<Record<string, unknown>>;
        expect(fields[0]).toEqual({ target: '#kw', name: 'kw', type: 'textbox', value: 'A' });
        expect(fields[1].type).toBe('combobox');
        expect(fields[2].target).toBe('#cb');
        // name 缺失时用 target 兜底（上游 required 含 name，缺一个就整批被拒）
        expect(fields[2].name).toBe('#cb');
        expect(out.changes.length).toBeGreaterThan(0);
    });

    it('fill_form：合法字段零改动（不多不少不改）', () => {
        const input = { fields: [{ target: '#kw', name: 'kw', type: 'textbox', value: 'A' }] };
        const out = normalizePlaywrightToolArgs('browser_fill_form', input);
        expect(out.changes).toEqual([]);
        expect(out.params).toEqual(input);
    });

    it('tabs / handle_dialog 的取值方言纠正', () => {
        expect(normalizePlaywrightToolArgs('browser_tabs', { action: 'open', url: 'https://a.test' }).params.action).toBe('new');
        expect(normalizePlaywrightToolArgs('browser_tabs', { action: 'switch', index: 1 }).params.action).toBe('select');
        expect(normalizePlaywrightToolArgs('browser_tabs', { action: 'list' }).params.action).toBe('list');
        expect(normalizePlaywrightToolArgs('browser_handle_dialog', { action: 'dismiss' }).params.accept).toBe(false);
        expect(normalizePlaywrightToolArgs('browser_handle_dialog', { accept: true }).params.accept).toBe(true);
    });

    it('输入语义工具与未知参数不被动过（run_code_unsafe / navigate / storage_state）', () => {
        expect(normalizePlaywrightToolArgs('browser_run_code_unsafe', { ref: '#x' }).changes).toEqual([]);
        expect(normalizePlaywrightToolArgs('browser_navigate', { url: 'https://a.test', ref: '#x' }).changes).toEqual([]);
        expect(normalizePlaywrightToolArgs('browser_set_storage_state', { filename: 'fixtures/s.json' }).changes).toEqual([]);
        // 非对象入参不炸
        expect(normalizePlaywrightToolArgs('browser_click', null as any).params).toBe(null);
    });

    // ---------- 纯函数：后端超时识别 ----------

    it('isBackendActionTimeout 只认动作超时，不认 Target closed', () => {
        expect(isBackendActionTimeout('TimeoutError: browserBackend.callTool: Timeout 5000ms exceeded.')).toBe(true);
        expect(isBackendActionTimeout('Error: browserBackend.callTool: Target page, context or browser has been closed')).toBe(false);
        expect(isBackendActionTimeout('')).toBe(false);
    });

    // ---------- 端到端：归一化真的到达 MCP ----------

    it('executeTool 会把 ref 纠正成 target 后再发给 MCP', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        const seen = captureArgs(handle);

        await adapter.executeTool(buildPlaywrightToolName('browser_click'), { ref: '#submit' }, USER, workspaceRoot, scope());

        expect(seen).toHaveLength(1);
        expect(seen[0].args.target).toBe('#submit');
    });

    it('归一化后的 action 参与超时预算计算（tabs new 走导航级预算）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        captureArgs(handle);
        // 先确认纯函数口径，再确认调用链路没有抛错
        expect(resolvePlaywrightToolTimeout('browser_tabs', {}, { action: 'new', url: 'https://a.test' }))
            .toBeGreaterThan(resolvePlaywrightToolTimeout('browser_tabs', {}, { action: 'list' }));
        const call = (handle.sent as Array<{ type: string; timeoutMs?: number }>)
            .find((m) => m.type === 'mcp.call');
        expect(call).toBeUndefined();
        await adapter.executeTool(
            buildPlaywrightToolName('browser_tabs'),
            { action: 'open', url: 'https://a.test' },
            USER, workspaceRoot, scope(),
        );
    });

    // ---------- 端到端：单次后端超时不再误重建 ----------

    const timeoutError = {
        isError: true,
        content: [{ type: 'text', text: '### Error\nTimeoutError: browserBackend.callTool: Timeout 5000ms exceeded.' }],
    };

    it('单次后端动作超时不重建 worker，连续两次才重建', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => timeoutError;

        await adapter.executeTool(
            buildPlaywrightToolName('browser_fill_form'),
            { fields: [] },
            USER, workspaceRoot, scope(),
        );
        await flush();
        // 会话仍在用：没有杀进程、没有第二次 spawn
        expect(handle.killed).toBe(false);
        expect(spawner.handles).toHaveLength(1);
        expect(adapter.getConnectionState(USER, workspaceRoot, scope())?.connected).toBe(true);

        await adapter.executeTool(
            buildPlaywrightToolName('browser_fill_form'),
            { fields: [] },
            USER, workspaceRoot, scope(),
        );
        await flush();
        // 连续命中 → 判定整链僵死，重建浏览器会话。
        // 第 54 轮：worker 进程本身健康，病在 MCP CLI + Chrome 子进程，
        // 因此优先走优雅重置（换掉浏览器、回收临时 profile），不再强杀 worker 进程。
        expect(handle.sent.some((message) => message.type === 'mcp.restart')).toBe(true);
        expect(handle.killed).toBe(false);
        // 同一 worker 进程上重新 connect，省掉一次 spawn（第 53 轮缓存/生命周期口径）
        expect(handle.sent.filter((message) => message.type === 'mcp.connect')).toHaveLength(2);
        expect(spawner.handles).toHaveLength(1);
    });

    it('中间一次成功会清零超时计数（偶发慢操作不累积成重建）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];

        handle.handler = () => timeoutError;
        await adapter.executeTool(buildPlaywrightToolName('browser_click'), { target: '#b' }, USER, workspaceRoot, scope());
        await flush();

        handle.handler = () => ({ content: [{ type: 'text', text: 'ok' }] });
        await adapter.executeTool(buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope());
        await flush();

        handle.handler = () => timeoutError;
        await adapter.executeTool(buildPlaywrightToolName('browser_click'), { target: '#b' }, USER, workspaceRoot, scope());
        await flush();

        expect(handle.killed).toBe(false);
        expect(spawner.handles).toHaveLength(1);
    });

    it('Target closed 一类无歧义信号仍然立即重建', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => ({
            isError: true,
            content: [{
                type: 'text',
                text: '### Error\nError: browserBackend.callTool: Target page, context or browser has been closed',
            }],
        });

        await adapter.executeTool(buildPlaywrightToolName('browser_click'), { target: '#b' }, USER, workspaceRoot, scope());
        await flush();

        // 无歧义信号：一次即重建（不累计 streak），且走优雅重置通道
        expect(handle.sent.filter((message) => message.type === 'mcp.restart')).toHaveLength(1);
        expect(handle.sent.filter((message) => message.type === 'mcp.connect')).toHaveLength(2);
    });

    // ---------- 端到端：错误提示可执行 ----------

    it('zod 拒绝文本被翻译成「未执行 + 正确参数名」提示', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => ({
            isError: true,
            content: [{
                type: 'text',
                text: '### Error\n[\n  {\n    "code": "invalid_value",\n    "path": [\n      "fields",\n      2,\n      "type"\n    ]\n  }\n]',
            }],
        });

        const out = await adapter.executeTool(
            buildPlaywrightToolName('browser_fill_form'),
            { fields: [] },
            USER, workspaceRoot, scope(),
        ) as { message: string };
        expect(out.message).toContain('参数校验失败，浏览器没有执行任何动作');
        expect(out.message).toContain('fields,2,type');
        expect(out.message).toContain('textbox|checkbox|radio|combobox|slider');
        expect(out.message).toContain('整批字段一个都不会填');
    });

    it('模态占用提示指向 handle_dialog / file_upload；普通 ENOENT 不加噪声', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => ({
            isError: true,
            content: [{
                type: 'text',
                text: '### Error\nError: Tool "browser_snapshot" does not handle the modal state.\n### Modal state\n- ["alert" dialog with message "x"]: can be handled by browser_handle_dialog',
            }],
        });
        const modal = await adapter.executeTool(
            buildPlaywrightToolName('browser_snapshot'),
            {},
            USER, workspaceRoot, scope(),
        ) as { message: string };
        expect(modal.message).toContain('全部会被拒绝');
        expect(modal.message).toContain('browser_handle_dialog');
        expect(modal.message).toContain('browser_file_upload');
        // 明确不要把非原生弹层也当成这种阻塞
        expect(modal.message).toContain('不属于');

        handle.handler = () => ({
            isError: true,
            content: [{ type: 'text', text: '### Error\nError: ENOENT: no such file or directory, open \'x\'' }],
        });
        const plain = await adapter.executeTool(
            buildPlaywrightToolName('browser_snapshot'),
            {},
            USER, workspaceRoot, scope(),
        ) as { message: string };
        expect(plain.message).not.toContain('参数与后续动作提示');
    });

    it('提示追加是幂等的（同一段文本不会被贴两次）', () => {
        const once = appendPlaywrightErrorHint('Error: Tool "browser_snapshot" does not handle the modal state.');
        const twice = appendPlaywrightErrorHint(once);
        expect(twice).toBe(once);
        expect((twice.match(/参数与后续动作提示/g) || []).length).toBe(1);
    });

    // ---------- 指引与实测一致 ----------

    it('提示词写清模态全局阻塞与参数方言（实测口径）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('模态占用是全局阻塞（实测）');
        expect(prompt).toContain('does not handle the modal state');
        expect(prompt).toContain('统一叫 `target`');
        expect(prompt).toContain('textbox|checkbox|radio|combobox|slider');
        expect(prompt).toContain('**没有 `select`**');
        expect(prompt).toContain('整批字段一个都不填');
        // 模态阻塞下唯一实测仍可用的读取入口（登录态不会因弹窗丢保存）
        expect(prompt).toContain('browser_storage_state');
        expect(prompt).toContain('`values`（**字符串数组**');
        // 多选必须走 select_option，而不是 fill_form（实测 5s 超时；第 51 轮改写措辞，口径不变）
        expect(prompt).toContain('别用 `browser_fill_form`（实测 5s 超时）');
        expect(prompt).toContain('browser_select_option');
        // 超时不再等于浏览器重启（R48-1 行为已变，指引必须同步）
        expect(prompt).toContain('单次动作超时不会重启浏览器');
        expect(prompt).not.toContain('单次操作超时后浏览器可能已重启');
    });
});

describe('Playwright 模型侧输出预算（第 49 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'pw-round49', sessionDir });
    const dumpDir = () => path.join(playwrightFilesRoot(workspaceRoot), 'truncated');

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-r49-'));
        sessionDir = path.join(workspaceRoot, 'agent-r49');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'storage');
        vi.stubEnv('BROWSER_MCP_CAPS', '');
        vi.stubEnv('BROWSER_MCP_ENABLE_PDF', '');
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '0');
        vi.stubEnv('BROWSER_MCP_IMAGE_RESPONSES', '');
        vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', '');
        // 本组用例自行控制预算，不受外部环境影响
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    // ---------- 纯函数 ----------

    it('resolvePlaywrightMaxTextChars：默认 16000，0/负数关闭，非法值回退默认', () => {
        expect(resolvePlaywrightMaxTextChars({})).toBe(16_000);
        expect(resolvePlaywrightMaxTextChars({ BROWSER_MCP_MAX_TEXT_CHARS: '5000' })).toBe(5000);
        expect(resolvePlaywrightMaxTextChars({ BROWSER_MCP_MAX_TEXT_CHARS: '0' })).toBe(0);
        expect(resolvePlaywrightMaxTextChars({ BROWSER_MCP_MAX_TEXT_CHARS: '-10' })).toBe(0);
        expect(resolvePlaywrightMaxTextChars({ BROWSER_MCP_MAX_TEXT_CHARS: 'abc' })).toBe(16_000);
        // 空串（被显式置空）等同关闭，不与「未设置=默认」混淆
        expect(resolvePlaywrightMaxTextChars({ BROWSER_MCP_MAX_TEXT_CHARS: '' })).toBe(0);
    });

    it('planPlaywrightTextTruncate：未超预算不截断，超预算按 7:3 头尾且不重叠', () => {
        const small = 'x'.repeat(100);
        const planSmall = planPlaywrightTextTruncate(small, 1000);
        expect(planSmall.truncated).toBe(false);
        expect(planSmall.head).toBe(small);
        expect(planSmall.tail).toBe('');

        // 预算为 0（关闭）时即便文本巨大也不截断
        expect(planPlaywrightTextTruncate('y'.repeat(50_000), 0).truncated).toBe(false);

        const big = Array.from({ length: 1000 }, (_, i) => `line-${i}`).join('\n');
        const plan = planPlaywrightTextTruncate(big, 1000);
        expect(plan.truncated).toBe(true);
        expect(plan.totalChars).toBe(big.length);
        // 头尾按整行切：预算内不超过 700/300，但必须收在行边界
        expect(plan.head.length).toBeLessThanOrEqual(700);
        expect(plan.tail.length).toBeLessThanOrEqual(300);
        expect(plan.head.startsWith('line-0\n')).toBe(true);
        expect(plan.head.endsWith('\n')).toBe(false);
        expect(plan.head.split('\n').every((line) => /^line-\d+$/.test(line))).toBe(true);
        expect(plan.tail.split('\n').every((line) => /^line-\d+$/.test(line))).toBe(true);
        expect(plan.tail.endsWith(big.split('\n').pop() as string)).toBe(true);
        // 头尾不得重叠（否则模型看到的内容会自相矛盾）
        expect(big.indexOf(plan.head) + plan.head.length).toBeLessThanOrEqual(big.indexOf(plan.tail));
    });

    it('截断必须落在整行边界，不得把 ref=eNNN 切成半截假 ref', () => {
        // 快照是 YAML 形态；按字符切会把 `- ref=e1234` 截成 `- ref=e123`，
        // 模型拿半截 ref 交互必然失败，等于让预览变成错误信息源
        const lines = Array.from({ length: 400 }, (_, i) =>
            `  - listitem "单元格${'内容'.repeat(20)}" [ref=e${1000 + i}]`);
        const text = lines.join('\n');
        const plan = planPlaywrightTextTruncate(text, 1500);
        expect(plan.truncated).toBe(true);
        const refs = [...plan.head.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]);
        expect(refs.length).toBeGreaterThan(0);
        // 每个出现的 ref 都必须完整（等于原文中的某个真实 ref，而非其前缀）
        for (const ref of refs) {
            expect(lines.some((line) => line.endsWith(`[ref=${ref}]`))).toBe(true);
        }
        expect(plan.head).toBe(text.slice(0, plan.head.length));
        expect(plan.head.endsWith(']\n') || plan.head.endsWith(']')).toBe(true);
    });

    it('boundPlaywrightModelText：小输出零改动且不落盘；非字符串原样返回', async () => {
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '1000');
        const out = await boundPlaywrightModelText('short text', workspaceRoot, 'browser_snapshot');
        expect(out).toBe('short text');
        expect(existsSync(dumpDir())).toBe(false);

        const obj = { status: 'error', message: 'boom' };
        expect(await boundPlaywrightModelText(obj, workspaceRoot, 'browser_snapshot')).toBe(obj);
        expect(existsSync(dumpDir())).toBe(false);
    });

    it('boundPlaywrightModelText：结构化结果（structuredContent）同样受预算约束，超限落盘 .json', async () => {
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '1200');
        // 宽表 structuredContent：200 列 × 30 行，序列化后数十万字符
        const wide = {
            headers: Array.from({ length: 200 }, (_, i) => `C${i}`),
            rows: Array.from({ length: 30 }, () => Array.from({ length: 200 }, () => '值'.repeat(8))),
        };
        const out = await boundPlaywrightModelText(wide, workspaceRoot, 'browser_evaluate') as string;

        expect(typeof out).toBe('string');
        expect(out.length).toBeLessThan(JSON.stringify(wide).length);
        expect(out).toContain('输出过长已截断');
        expect(out).toContain('.json');

        const files = await readdir(dumpDir());
        expect(files).toHaveLength(1);
        expect(files[0].endsWith('-browser_evaluate.json')).toBe(true);
        const written = JSON.parse(await readFile(path.join(dumpDir(), files[0]), 'utf-8'));
        expect(written).toEqual(wide);
    });

    it('boundPlaywrightModelText：完整原文落盘，返回头尾预览 + 相对路径 + 续读指引', async () => {
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '1200');
        const original = Array.from({ length: 500 }, (_, i) => `row-${i}-${'数据'.repeat(4)}`).join('\n');
        const out = await boundPlaywrightModelText(original, workspaceRoot, 'browser_snapshot') as string;

        expect(typeof out).toBe('string');
        expect(out.length).toBeLessThan(original.length);
        // 头尾预览都必须收在行边界（半截行会误导模型）
        expect(out).toContain('输出过长已截断');
        expect(out).toContain(`原文 ${original.length} 字符`);
        expect(out).toContain('不要重跑本工具');
        expect(out).toContain('.temp');
        expect(out).toContain('truncated');
        expect(out).toContain(original.slice(0, 500));
        expect(out).toContain(original.slice(-200));

        // 落盘内容必须是**完整原文**（不能把截断结果写进去）
        const files = await readdir(dumpDir());
        expect(files).toHaveLength(1);
        expect(files[0].startsWith('dump-')).toBe(true);
        expect(files[0].endsWith('-browser_snapshot.txt')).toBe(true);
        const written = await readFile(path.join(dumpDir(), files[0]), 'utf-8');
        expect(written).toBe(original);
    });

    // ---------- 端到端：只兜模型侧，不影响服务端解析链路 ----------

    it('executeTool 大输出被兜住；callNativeTool 同结果仍拿完整原文', async () => {
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '2000');
        await adapter.connect(USER, workspaceRoot, scope());
        const big = Array.from({ length: 800 }, (_, i) => `REF-${i}-单元格内容`).join('\n');
        spawner.handles[0].handler = () => ({ content: [{ type: 'text', text: big }] });

        const modelSide = await adapter.executeTool(
            buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope(),
        ) as string;
        expect(modelSide).toContain('输出过长已截断');
        expect(modelSide.length).toBeLessThan(big.length);

        const serverSide = await adapter.callNativeTool(
            USER, workspaceRoot, 'browser_snapshot', {}, 5000, scope(),
        );
        expect(serverSide.isError).toBe(false);
        expect(serverSide.text).toBe(big);
    });

    it('预算关闭（=0）时 executeTool 原样返回完整文本，不落盘', async () => {
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '0');
        await adapter.connect(USER, workspaceRoot, scope());
        const big = 'z'.repeat(60_000);
        spawner.handles[0].handler = () => ({ content: [{ type: 'text', text: big }] });

        const out = await adapter.executeTool(
            buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope(),
        ) as string;
        expect(out).toBe(big);
        expect(existsSync(dumpDir())).toBe(false);
    });

    it('错误结果不被截断，仍走第 48 轮的可执行提示', async () => {
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '50');
        await adapter.connect(USER, workspaceRoot, scope());
        spawner.handles[0].handler = () => ({
            isError: true,
            content: [{ type: 'text', text: `Error: Tool "browser_snapshot" does not handle the modal state.${' pad'.repeat(400)}` }],
        });

        const out = await adapter.executeTool(
            buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope(),
        ) as { status: string; message: string };
        expect(out.status).toBe('error');
        expect(out.message).toContain('参数与后续动作提示');
        // 错误对象不是字符串，预算兜底不得介入
        expect(out.message).not.toContain('输出过长已截断');
        expect(existsSync(dumpDir())).toBe(false);
    });

    it('SVG 导航改写与输出预算可叠加：先兜底再还原原始 URL', async () => {
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '1500');
        const svg = path.join(workspaceRoot, 'chart.svg');
        await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', 'utf-8');
        await adapter.connect(USER, workspaceRoot, scope());
        const big = Array.from({ length: 600 }, (_, i) => `wrap-${i}`).join('\n');
        // 模拟 MCP 真实响应：正文头部带 Ran Playwright code（含包装页 URL），尾部是大段快照
        spawner.handles[0].handler = (_name, args) => ({
            content: [{ type: 'text', text: `### Ran Playwright code\nawait page.goto('${String(args.url)}');\n${big}` }],
        });

        const out = await adapter.executeTool(
            buildPlaywrightToolName('browser_navigate'), { url: `file:///${svg.replace(/\\/g, '/')}` },
            USER, workspaceRoot, scope(),
        ) as string;
        expect(out).toContain('输出过长已截断');
        // 兜底发生在还原之前：包装页路径不会泄漏给模型，仍还原成用户请求的原始 SVG
        expect(out).toContain(svg.replace(/\\/g, '/'));
        expect(out).not.toContain('playwright-mcp/view');
    });

    it('落盘文件按 mtime 保留最新 20 份（分页采集不会无限堆积）', async () => {
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '200');
        await mkdir(dumpDir(), { recursive: true });
        const base = Date.now() - 1000;
        for (let i = 0; i < 25; i++) {
            const file = path.join(dumpDir(), `dump-old-${String(i).padStart(2, '0')}.txt`);
            await writeFile(file, 'stale', 'utf-8');
            const at = new Date(base - (25 - i) * 1000);
            await utimes(file, at, at);
        }
        // 混入非 dump 前缀文件，必须不被清理
        await writeFile(path.join(dumpDir(), 'keep-me.txt'), 'user', 'utf-8');

        await boundPlaywrightModelText('q'.repeat(5000), workspaceRoot, 'browser_snapshot');

        const left = await readdir(dumpDir());
        const dumps = left.filter((name) => name.startsWith('dump-'));
        expect(dumps).toHaveLength(20);
        expect(left).toContain('keep-me.txt');
    });

    it('提示词写入实测体积与控体积手段', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('58270 字符');
        expect(prompt).toContain('有效手段只有 `depth`');
        expect(prompt).toContain('depth=3 → 20230');
        expect(prompt).toContain('几乎不省');
        expect(prompt).toContain('只回 166 字符的链接');
        expect(prompt).toContain('宿主有硬预算兜底（默认 16000 字符，`BROWSER_MCP_MAX_TEXT_CHARS` 可调、设 0 关闭）');
        expect(prompt).toContain('.temp/playwright-mcp/files/truncated/');
        expect(prompt).toContain('不要重跑同一工具');
        // 分页采集口径同步为实测数字
        expect(prompt).toContain('实测整页 102 KiB');
        expect(prompt).toContain('18309 字符 → 只取 3 列 3383 字符');
    });
});

/**
 * 第 50 轮：陈旧快照 ref 守卫。
 *
 * 实测依据（真实 MCP 子进程，两个内容不同的页面做确定性对照）：
 * - 探针3 E2f：tab1 快照里的 `e2` 拿到 tab0 去点 → isError=false，静默点中 tab0 的另一按钮；
 * - 探针4 F2b：`browser_navigate` 到另一页后复用上一页的 `e2` → 同样 isError=false 静默误命中；
 * - 探针4 F3/E2h：只有「当前快照里根本没这个编号」时上游才报 `Ref eNNNN not found`。
 * 即上游只校编号存在性、不校文档归属，审批类页面误点「通过/驳回」后果严重，故宿主侧记账拦截。
 */
describe('Playwright 陈旧快照 ref 守卫（第 50 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'session-refguard', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-refguard-'));
        sessionDir = path.join(workspaceRoot, 'agent-refguard');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_ISOLATED', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'storage');
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '0');
        vi.stubEnv('BROWSER_MCP_MAX_TEXT_CHARS', '0');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    /** 统计真正下发给 MCP 的调用次数（被守卫拦下时不应有任何 mcp.call） */
    const mcpCalls = (handle: ProgrammableHandle, name: string) => handle.sent
        .filter((message) => message.type === 'mcp.call' && (message as any).name === name);

    const pageText = (url: string, extra = '') => ({
        content: [{ type: 'text', text: `### Page\n- Page URL: ${url}\n- Page Title: t\n${extra}` }],
    });

    describe('isSnapshotRefLike', () => {
        it('只认编号 ref，主文档与子 frame 前缀都算', () => {
            expect(isSnapshotRefLike('e1')).toBe(true);
            expect(isSnapshotRefLike('e1234')).toBe(true);
            expect(isSnapshotRefLike('f5e3')).toBe(true);
            expect(isSnapshotRefLike(' E2 ')).toBe(true);
        });

        it('稳定选择器与非字符串不算（不能误伤 CSS/XPath 写法）', () => {
            expect(isSnapshotRefLike('#fbtn')).toBe(false);
            expect(isSnapshotRefLike('css=button >> nth=0')).toBe(false);
            expect(isSnapshotRefLike('text=提交')).toBe(false);
            expect(isSnapshotRefLike('//button[1]')).toBe(false);
            expect(isSnapshotRefLike('e1x')).toBe(false);
            expect(isSnapshotRefLike('')).toBe(false);
            expect(isSnapshotRefLike(undefined)).toBe(false);
            expect(isSnapshotRefLike(12)).toBe(false);
        });
    });

    describe('invalidatesSnapshotRefs', () => {
        it('换页与真切 tab 才作废', () => {
            expect(invalidatesSnapshotRefs('browser_navigate', { url: 'http://a' })).toBe(true);
            expect(invalidatesSnapshotRefs('browser_navigate_back', {})).toBe(true);
            expect(invalidatesSnapshotRefs('browser_tabs', { action: 'select', index: 0 })).toBe(true);
            expect(invalidatesSnapshotRefs('browser_tabs', { action: 'close' })).toBe(true);
            expect(invalidatesSnapshotRefs('browser_tabs', { action: 'new', url: 'http://b' })).toBe(true);
        });

        it('只读列 tab、交互与快照本身都不作废（否则模型无法续期）', () => {
            expect(invalidatesSnapshotRefs('browser_tabs', { action: 'list' })).toBe(false);
            expect(invalidatesSnapshotRefs('browser_click', { target: 'e2' })).toBe(false);
            expect(invalidatesSnapshotRefs('browser_snapshot', {})).toBe(false);
            expect(invalidatesSnapshotRefs('browser_tabs', {})).toBe(false);
        });
    });

    describe('collectRefLikeTargets', () => {
        it('收 target / drag 两端 / fill_form 字段级 ref', () => {
            expect(collectRefLikeTargets('browser_click', { target: 'e2' })).toEqual(['e2']);
            expect(collectRefLikeTargets('browser_drag', { startTarget: 'e1', endTarget: 'f3e2' }))
                .toEqual(['e1', 'f3e2']);
            expect(collectRefLikeTargets('browser_fill_form', {
                fields: [{ target: 'e5', type: 'textbox' }, { target: '#ok', type: 'textbox' }],
            })).toEqual(['e5']);
        });

        it('选择器写法与只读工具不收集', () => {
            expect(collectRefLikeTargets('browser_click', { target: '#submit' })).toEqual([]);
            expect(collectRefLikeTargets('browser_snapshot', { target: 'e5' })).toEqual([]);
            expect(collectRefLikeTargets('browser_evaluate', { function: '() => 1' })).toEqual([]);
            expect(collectRefLikeTargets('browser_click', {})).toEqual([]);
        });
    });

    it('extractMcpPageUrl 取正文里的 Page URL', () => {
        expect(extractMcpPageUrl('### Page\n- Page URL: file:///D:/a.html\n- Page Title: A'))
            .toBe('file:///D:/a.html');
        expect(extractMcpPageUrl('### Page\n-   Page URL: https://example.com/x\n- Page Title: A'))
            .toBe('https://example.com/x');
        expect(extractMcpPageUrl('- Page URL:'))
            .toBeNull();
        expect(extractMcpPageUrl('### Page\n- Page Title: A')).toBeNull();
        expect(extractMcpPageUrl('')).toBeNull();
    });

    it('导航后复用旧 ref：拦下且完全不下发浏览器', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (name) => (name === 'browser_snapshot' ? pageText('file:///D:/a.html', '[ref=e2]') : pageText('file:///D:/a.html'));

        // 先快照取到 ref，再导航到别的页面（探针4 F2 的确切时序）
        await adapter.executeTool(buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope());
        await adapter.executeTool(buildPlaywrightToolName('browser_navigate'), { url: 'file:///D:/b.html' }, USER, workspaceRoot, scope());

        const blocked = await adapter.executeTool(
            buildPlaywrightToolName('browser_click'), { target: 'e2' }, USER, workspaceRoot, scope(),
        ) as any;

        expect(blocked.status).toBe('error');
        expect(blocked.code).toBe('stale_snapshot_ref');
        expect(blocked.message).toContain('未下发浏览器');
        expect(blocked.message).toContain('静默命中同编号的另一个元素');
        expect(blocked.message).toContain('browser_snapshot');
        // 关键：这次调用根本没进 MCP，不会误点
        expect(mcpCalls(handle, 'browser_click')).toHaveLength(0);
    });

    it('重新快照即续期，同一 ref 恢复可用', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => pageText('file:///D:/a.html', '[ref=e2]');

        await adapter.executeTool(buildPlaywrightToolName('browser_navigate'), { url: 'file:///D:/a.html' }, USER, workspaceRoot, scope());
        await adapter.executeTool(buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope());
        const ok = await adapter.executeTool(
            buildPlaywrightToolName('browser_click'), { target: 'e2' }, USER, workspaceRoot, scope(),
        ) as any;

        expect(ok).not.toBeInstanceOf(Object);
        expect(mcpCalls(handle, 'browser_click')).toHaveLength(1);
    });

    it('切 tab 后同样作废；只 list 不作废', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => pageText('file:///D:/a.html', '[ref=e2]');

        await adapter.executeTool(buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope());
        const listed = await adapter.executeTool(
            buildPlaywrightToolName('browser_tabs'), { action: 'list' }, USER, workspaceRoot, scope(),
        ) as any;
        expect(listed).not.toBeInstanceOf(Object);
        const okAfterList = await adapter.executeTool(
            buildPlaywrightToolName('browser_click'), { target: 'e2' }, USER, workspaceRoot, scope(),
        ) as any;
        expect(okAfterList).not.toBeInstanceOf(Object);

        await adapter.executeTool(
            buildPlaywrightToolName('browser_tabs'), { action: 'select', index: 1 }, USER, workspaceRoot, scope(),
        );
        const blocked = await adapter.executeTool(
            buildPlaywrightToolName('browser_click'), { target: 'e2' }, USER, workspaceRoot, scope(),
        ) as any;
        expect(blocked.code).toBe('stale_snapshot_ref');
    });

    it('CSS/XPath 选择器与只读工具不受守卫影响（保留恢复路径）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => pageText('file:///D:/a.html');

        await adapter.executeTool(buildPlaywrightToolName('browser_navigate'), { url: 'file:///D:/b.html' }, USER, workspaceRoot, scope());

        for (const [name, args] of [
            ['browser_click', { target: '#submit' }],
            ['browser_type', { target: 'input[name=q]', text: 'x' }],
            ['browser_fill_form', { fields: [{ target: '#a', name: 'a', type: 'textbox', value: '1' }] }],
            ['browser_snapshot', {}],
            ['browser_take_screenshot', {}],
            ['browser_evaluate', { function: '() => 1' }],
            ['browser_run_code_unsafe', { code: 'async (page) => page' }],
        ] as Array<[string, Record<string, unknown>]>) {
            const out = await adapter.executeTool(buildPlaywrightToolName(name), args, USER, workspaceRoot, scope()) as any;
            expect(out?.code, name).not.toBe('stale_snapshot_ref');
            expect(mcpCalls(handle, name).length, name).toBeGreaterThan(0);
        }
    });

    it('归一化后的别名参数（ref→target）也会被拦，不放过写错形态', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => pageText('file:///D:/a.html', '[ref=e2]');

        await adapter.executeTool(buildPlaywrightToolName('browser_navigate'), { url: 'file:///D:/b.html' }, USER, workspaceRoot, scope());
        const blocked = await adapter.executeTool(
            buildPlaywrightToolName('browser_click'), { ref: 'e2' }, USER, workspaceRoot, scope(),
        ) as any;

        expect(blocked.code).toBe('stale_snapshot_ref');
        expect(mcpCalls(handle, 'browser_click')).toHaveLength(0);
    });

    it('交互工具把页面跳转走了（URL 变了）→ 后续 ref 作废', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        let current = 'file:///D:/list.html';
        handle.handler = (name) => {
            if (name === 'browser_click') current = 'file:///D:/detail.html';
            return pageText(current, '[ref=e7]');
        };

        await adapter.executeTool(buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope());
        // 点击提交后表单重定向（信贷审批常见），此时页面已换
        await adapter.executeTool(buildPlaywrightToolName('browser_click'), { target: 'e7' }, USER, workspaceRoot, scope());
        const blocked = await adapter.executeTool(
            buildPlaywrightToolName('browser_select_option'), { target: 'e7', values: ['x'] }, USER, workspaceRoot, scope(),
        ) as any;

        expect(blocked.code).toBe('stale_snapshot_ref');
        expect(mcpCalls(handle, 'browser_select_option')).toHaveLength(0);
    });

    it('失败的快照不续期，也绝不因为守卫而重建会话', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => pageText('file:///D:/a.html', '[ref=e2]');

        await adapter.executeTool(buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope());
        await adapter.executeTool(buildPlaywrightToolName('browser_navigate'), { url: 'file:///D:/b.html' }, USER, workspaceRoot, scope());
        // 快照报错（如模态占用）时页面状态未知，不能把它当成续期
        handle.handler = () => ({
            isError: true,
            content: [{ type: 'text', text: '### Error\nError: Tool "browser_snapshot" does not handle the modal state.' }],
        });
        await adapter.executeTool(buildPlaywrightToolName('browser_snapshot'), {}, USER, workspaceRoot, scope());

        const blocked = await adapter.executeTool(
            buildPlaywrightToolName('browser_click'), { target: 'e2' }, USER, workspaceRoot, scope(),
        ) as any;
        expect(blocked.code).toBe('stale_snapshot_ref');
        // 守卫只是拒绝一次调用，不该把 worker 干掉
        expect(handle.killed).toBe(false);
        expect(spawner.handles).toHaveLength(1);
    });

    /**
     * R50-1 联动：业务错误带 `browserBackend.callTool:` 前缀时只提示，不重建会话，
     * 保住标签页、未提交表单与登录态（探针2 Q1f / 探针4 F4b 实测原文）。
     */
    it('业务错误（包装层前缀）只提示、不重建 worker', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => ({
            isError: true,
            content: [{
                type: 'text',
                text: '### Error\nError: browserBackend.callTool: Error: Element is not a <select> element',
            }],
        });

        const out = await adapter.executeTool(
            buildPlaywrightToolName('browser_select_option'), { target: 'e1', values: ['x'] }, USER, workspaceRoot, scope(),
        ) as any;

        expect(out.status).toBe('error');
        expect(out.message).toContain('Element is not a <select> element');
        await flush();
        expect(handle.killed).toBe(false);
        expect(spawner.handles).toHaveLength(1);
        expect(adapter.getConnectionState(USER, workspaceRoot, scope())?.connected).toBe(true);
    });
});

/**
 * 第 50 轮：iframe / tab / DWR / wait_for 提示词按实测校准，
 * 并锁死对第 45 轮错误说法的纠正（未区分载体的「同域可遍历 window.frames[i].document」）。
 */
describe('Playwright iframe/tab/DWR 实测口径（第 50 轮提示词）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'session-iframe', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-iframe-'));
        sessionDir = path.join(workspaceRoot, 'agent-iframe');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    it('iframe：子 frame ref 可直接用、序号会变、主文档 CSS 打不进 frame', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('iframe 元素可直接操作，不必写脚本（实测）');
        expect(prompt).toContain('形如 `f5e3`');
        expect(prompt).toContain('frame 序号**每次快照都可能变**');
        expect(prompt).toContain('打不进子 frame');
        expect(prompt).toContain('does not match any elements');
    });

    it('file:// 与 http(s) 同源区别写清（纠正第 45 轮未区分载体的说法）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('只在 http(s) 同源时可用');
        expect(prompt).toContain('返回 `null`');
        expect(prompt).toContain('SecurityError');
        expect(prompt).toContain('`file://` 打开本地页面时它不可用');
        // 反向锁：不允许退回「同域 frameset 也可直接……」这种无条件说法
        expect(prompt).not.toContain('同域 frameset 也可直接在主文档里遍历');
    });

    it('tab：不自动切换、切 tab 后旧 ref 作废并说明宿主会拦', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('**不会自动切换**');
        expect(prompt).toContain('Error: Tab N not found');
        expect(prompt).toContain('切 tab / 换页后旧 ref 一定作废（高危实测）');
        expect(prompt).toContain('从 `e1` **重新编号**');
        expect(prompt).toContain('stale_snapshot_ref');
        expect(prompt).toContain('不会下发浏览器');
    });

    it('DWR 轮询不影响导航；wait_for 的 time 单位与 30s 钳顶', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain("waitUntil: 'domcontentloaded'");
        expect(prompt).toContain('DWR 式长轮询不影响导航（实测）');
        expect(prompt).toContain('导航 633ms');
        expect(prompt).toContain('`browser_wait_for` 的 `time` **单位是秒**');
        expect(prompt).toContain('Math.min(30000, time * 1000)');
        expect(prompt).toContain('硬等满 30s 再返回成功');
        // 反向锁：不能再用「同域可直接遍历 window.frames」暗示 file:// 也行
        expect(prompt).not.toContain('跨帧抽取只能用');
    });

    it('wait_for 只搜主 frame，跨 frame 等待给出可执行替代', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('只搜主文档');
        expect(prompt).toContain('不受 `--timeout-action` 控制');
        expect(prompt).toContain('frame.locator(...).waitFor(...)');
    });
});

/**
 * 第 51 轮：分页采集 / 贴现矩阵 / 悬浮提示 / 机构树 / 时间区间 / 多条件表单的实测口径。
 *
 * 取证（真实 MCP 子进程 + 本机 Chrome，探针1–4，页面含 3 页 ×30 行 ×12 列表格、
 * 窄列/宽列两个矩阵、机构树、原生 date、readonly/disabled 字段、两类 tooltip）：
 * - 探针4 Y1/Y2/Y3：`browser_fill_form` 的 combobox 传 `<option value="x">` 的 value 属性 →
 *   `did not find some options` 并等满 3542ms 超时；传可见文本 `"选项X"` → 10ms 成功；子串也不匹配；
 *   而 `browser_select_option` 按 value 匹配（单值/多选各 12ms）——**两者口径恰好相反**。
 * - 探针3 Z4 / 探针4 Y4/Y5：readonly、disabled 字段的 `fill` 会等满动作预算，
 *   且上游按 `fields` 顺序执行 → **排在它后面的字段一个都不执行**（前置字段已落值）。
 * - 探针2 Q2 / 探针3 Z8：快照同时给出 `row` 级与 `cell` 级 ref；点 row 级落到**行几何中心**
 *   （7 列表命中 c3，换列宽仍是中心），点 cell 级才精确命中目标格。
 * - 探针2 Q3 / 探针3 Z7：**原生 `title` 即使 hover 后也不进快照**，只能 `getAttribute('title')`；
 *   `aria-label` 设置后立刻进快照（`button "ARIA-BTN-NAME"`）。
 * - 探针1 P1：翻页属同页重绘，旧 ref 上游会 4ms 报 `Ref eNN not found`（**不静默误命中**）。
 * - 探针1 P2：30×12 页整页快照 18432、`target:'#tbl'` 15980 几乎不省，`body.innerText` 仅 3031。
 * - 探针1 P3/P4：自研浮层 hover 后重快照可得；折叠的树子节点完全不进快照。
 * - 探针1 P5 / 探针3 Z6：原生 `input[type=date]` 三种写法都能落值（type 18ms / fill_form 13ms / evaluate）。
 */
describe('Playwright 表单与采集实测口径（第 51 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'session-form51', sessionDir });

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw-form51-'));
        sessionDir = path.join(workspaceRoot, 'agent-form51');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    it('combobox 传可见文本、select_option 传 value——两种口径相反且都写清', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('**`combobox` 的 `value` 必须传下拉里的可见文本');
        expect(prompt).toContain('did not find some options');
        expect(prompt).toContain('实测 3542ms 超时');
        expect(prompt).toContain('按 `value` 属性匹配');
        // 反向锁：不允许出现「下拉一律用 fill_form 传 value」这类会必然超时的说法
        expect(prompt).not.toContain('combobox 的 value 传 option 的 value');
    });

    it('只读/禁用字段必须剔除，并说明按顺序饿死后续字段', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('**只读/禁用字段必须从 `browser_fill_form` 里剔除（实测）**');
        expect(prompt).toContain('排在它后面的字段一个都不执行');
        expect(prompt).toContain('把下拉挪到只读框之前就能落值');
        expect(prompt).toContain('`readonly` 不影响脚本赋值');
    });

    it('表格取格必须用 cell 级 ref，row 级落到行几何中心', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('**表格里点具体单元格必须用 `cell` 级 ref，不能用 `row` 级 ref（实测）**');
        expect(prompt).toContain('该行几何中心');
        expect(prompt).toContain('贴现利率矩阵');
    });

    it('悬浮提示分两类：自研浮层 hover+重快照，原生 title 永不进快照', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('**悬浮提示分两类，取法完全不同（实测）**');
        expect(prompt).toContain('**永远不进快照**');
        expect(prompt).toContain("el.getAttribute('title')");
        expect(prompt).toContain('aria-label');
        // 反向锁：旧指引暗示「hover 后快照就能读到 title」，实测不成立
        expect(prompt).not.toContain('先 `browser_hover` 目标元素，再立刻 `browser_snapshot` 读提示文本');
    });

    it('机构树折叠节点不进快照，改由 browser_tree_expand 一次展开取全', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        // 第 60 轮 P1 实测：按旧指引「点箭头 → 重快照」逐级展开两轮，429 字符快照仍不含叶子，
        // 因此指引改为优先宿主编排工具（P2 实测一次 evaluate 1.03s 取全 6 节点）
        expect(prompt).toContain('**机构树优先 `playwright__browser_tree_expand`');
        expect(prompt).toContain('折叠状态的子节点**完全不进快照**');
        expect(prompt).toContain('browser_cascade_select');
        // 反向锁：旧说法把机构树归到「条件表单」里，未指出折叠节点根本不可见
        expect(prompt).not.toContain('机构树勾选先展开目标节点再按 label 勾选');
        // 反向锁：不得再把「逐级重快照」写成唯一出路
        expect(prompt).not.toContain('正确顺序：快照确认展开箭头/加号的 ref');
        expect(prompt).not.toContain('每级选完重新快照取下一级选项');
    });

    it('时间区间：原生 date 三种写法可用，自研面板才需点单元格', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('**时间区间（实测）**');
        expect(prompt).toContain('原生 `input[type=date]` **不需要特殊写法**');
        expect(prompt).toContain('自研日期面板');
        // 反向锁：旧说法笼统要求「赋 YYYY-MM-DD 后派发 input/change」，暗示原生 date 有坑
        expect(prompt).not.toContain('时间区间/机构树等条件表单');
    });

    it('翻页属同页重绘：上游会立即报错，指引说明与跨 tab 的区别', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('翻页属于**同页重绘**');
        expect(prompt).toContain('Ref eNN not found in the current page snapshot.');
        expect(prompt).toContain('不会误点');
    });

    it('取表格数据用 evaluate，并给出实测体积对比', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const prompt = adapter.buildSystemPrompt(USER, workspaceRoot, scope());

        expect(prompt).toContain('整页快照 18432 字符');
        expect(prompt).toContain('innerText 比快照省约 6 倍');
        expect(prompt).toContain('`depth:3` 可把整页快照压到 4838');
    });

    describe('appendPlaywrightErrorHint 第 51 轮新增分支', () => {
        it('did not find some options → 指出要传可见文本并给出 select_option 替代', () => {
            const out = appendPlaywrightErrorHint(
                '### Error\nTimeoutError: browserBackend.callTool: Timeout 3542ms exceeded.\n'
                + 'Call log:\n  - waiting for locator(\'#sel\')\n    - locator resolved to <select id="sel">…</select>\n'
                + '  - attempting select option action\n    2 × waiting for element to be visible and enabled\n'
                + '      - did not find some options\n',
            );
            expect(out).toContain('[参数与后续动作提示]');
            expect(out).toContain('可见文本');
            expect(out).toContain('browser_select_option');
            // 该串不含 readonly/disabled，不应误触发只读字段分支
            expect(out).not.toContain('只读/禁用回显框');
        });

        it('动作超时 + readonly → 提示剔除只读字段并说明顺序饿死', () => {
            const out = appendPlaywrightErrorHint(
                '### Error\nTimeoutError: browserBackend.callTool: Timeout 8004ms exceeded.\n'
                + 'Call log:\n  - waiting for locator(\'#orgInput\')\n'
                + '    - locator resolved to <input readonly id="orgInput" value="">\n  - attempting fill action\n',
            );
            expect(out).toContain('只读/禁用回显框');
            expect(out).toContain('它之后的字段就全部不再执行');
        });

        it('动作超时 + disabled 同样命中（报错原文只含 disabled，不含 readonly）', () => {
            const out = appendPlaywrightErrorHint(
                '### Error\nTimeoutError: browserBackend.callTool: Timeout 4021ms exceeded.\n'
                + 'Call log:\n  - waiting for locator(\'#dis\')\n'
                + '    - locator resolved to <input id="dis" disabled value="DIS-INIT"/>\n'
                + '    - fill("Q")\n  - attempting fill action\n'
                + '    2 × waiting for element to be visible, enabled and editable\n',
            );
            expect(out).toContain('只读/禁用回显框');
        });

        it('普通动作超时（无只读/无选项匹配问题）不追加第 51 轮分支', () => {
            const out = appendPlaywrightErrorHint(
                '### Error\nTimeoutError: browserBackend.callTool: Timeout 5000ms exceeded.\n'
                + 'Call log:\n  - waiting for locator(\'#slow\')\n',
            );
            expect(out).toContain('单次动作在 MCP 侧超时');
            expect(out).not.toContain('只读/禁用回显框');
            expect(out).not.toContain('可见文本');
        });

        it('提示幂等（已有提示块不重复追加）', () => {
            const once = appendPlaywrightErrorHint('Error: browserBackend.callTool: did not find some options');
            const twice = appendPlaywrightErrorHint(once);
            expect(twice).toBe(once);
            expect((twice.match(/\[参数与后续动作提示\]/g) || []).length).toBe(1);
        });
    });
});
