import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    BrowserMcpAdapter,
    PLAYWRIGHT_STATE_TOOL_NAMES,
    buildPlaywrightToolName,
} from '@/services/BrowserMcpAdapter.js';
import type {
    MainToWorkerMessage,
    PlaywrightNativeToolDescriptor,
    PlaywrightWorkerHandle,
    PlaywrightWorkerSpawner,
    PlaywrightWorkerSpawnRequest,
    WorkerToMainMessage,
} from '@/services/playwrightWorkerProtocol.js';
import { PLAYWRIGHT_WORKER_PROTOCOL_VERSION } from '@/services/playwrightWorkerProtocol.js';

/**
 * 第 60 轮：`browser_tree_expand` / `browser_cascade_select` 的宿主侧编排回归。
 *
 * 桩刻意复刻真实 `@playwright/mcp` 0.0.75 的返回形态：Result JSON **之后**追加
 * `### Ran Playwright code` 段落并回显脚本原文（含大量花括号）——第 55 轮就是被
 * 裸 JSON 桩掩盖过解析缺陷，这里所有用例都同时是那条解析口径的链路锁。
 */

const USER = 'pw60-user';

/** 第 60 轮 P2 真实实测形态：clicks=3 展开全部、6 个节点（含 3 个叶子 checkbox） */
const TREE_NODES = [
    { path: 'ZongHang', text: 'ZongHang', depth: 0, state: 'unknown', ancestors: [], leaf: false },
    { path: 'ZongHang/FenHang01', text: 'FenHang01', depth: 1, state: 'unknown', ancestors: ['ZongHang'], leaf: false },
    { path: 'ZongHang/FenHang01/ZhiXingA', text: 'ZhiXingA', depth: 2, state: 'unchecked', ancestors: ['ZongHang', 'FenHang01'], leaf: true },
    { path: 'ZongHang/FenHang01/ZhiXingB', text: 'ZhiXingB', depth: 2, state: 'unchecked', ancestors: ['ZongHang', 'FenHang01'], leaf: true },
    { path: 'ZongHang/FenHang02', text: 'FenHang02', depth: 1, state: 'unknown', ancestors: ['ZongHang'], leaf: false },
    { path: 'ZongHang/FenHang02/ZhiXingC', text: 'ZhiXingC', depth: 2, state: 'checked', ancestors: ['ZongHang', 'FenHang02'], leaf: true },
];

/** 真实 MCP 文本形态：JSON + 尾随回显脚本的代码块 */
const wrap = (payload: unknown) => ({
    content: [{
        type: 'text',
        text: '### Result\n'
            + JSON.stringify(payload, null, 2)
            + "\n### Ran Playwright code\n```js\nawait page.evaluate('() => { const t = () => { return { ok: 1 } }; return t() }');\n```\n",
    }],
});

const treeOk = (extra: Record<string, unknown> = {}) => wrap({
    ok: true,
    nodes: TREE_NODES,
    nodeCount: TREE_NODES.length,
    leafCount: 3,
    checkedCount: 1,
    clicks: 3,
    rounds: 2,
    truncated: false,
    maxNodes: 200,
    targetFound: true,
    targetPath: 'ZongHang/FenHang01/ZhiXingA',
    targetState: 'checked',
    selected: true,
    actionVerified: true,
    frameDepth: 0,
    url: 'http://127.0.0.1:18760/tree.html',
    ...extra,
});

const CASCADE_OK = wrap({
    ok: true,
    applied: [
        { field: '#prov', value: 'JS', text: 'JiangSu' },
        { field: '#city', value: 'Nanjing', text: 'Nanjing' },
    ],
    finalState: [
        { field: '#prov', value: 'JS', text: 'JiangSu' },
        { field: '#city', value: 'Nanjing', text: 'Nanjing' },
    ],
    waited: 325,
    url: 'http://127.0.0.1:18760/cascade.html',
});

class FakeHandle implements PlaywrightWorkerHandle {
    public readonly pid: number;
    public readonly sent: MainToWorkerMessage[] = [];
    /** 记录下发给浏览器的 evaluate 脚本，用于断言「越界时根本不下发」 */
    public readonly evaluatedScripts: string[] = [];
    public killed = false;
    public handler: (name: string, args: Record<string, unknown>) => unknown = () => ({
        content: [{ type: 'text', text: 'ok' }],
    });

    private readonly messageListeners = new Set<(message: WorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();

    constructor(request: PlaywrightWorkerSpawnRequest, pid: number) {
        this.pid = pid;
        void request;
    }

    postMessage(message: MainToWorkerMessage): void {
        this.sent.push(message);
        queueMicrotask(async () => {
            if (this.killed) return;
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
                        tools: [{ name: 'browser_evaluate', inputSchema: { type: 'object' } }] as PlaywrightNativeToolDescriptor[],
                        resources: [],
                        prompts: [],
                        pid: this.pid,
                        durationMs: 1,
                    },
                    durationMs: 1,
                });
                return;
            }
            if (message.type === 'mcp.call') {
                if (message.name === 'browser_evaluate') {
                    this.evaluatedScripts.push(String((message.args as Record<string, unknown>)?.function ?? ''));
                }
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

    private emit(message: WorkerToMainMessage): void {
        for (const listener of [...this.messageListeners]) listener(message);
    }
}

class FakeSpawner implements PlaywrightWorkerSpawner {
    readonly handles: FakeHandle[] = [];

    spawn(request: PlaywrightWorkerSpawnRequest): PlaywrightWorkerHandle {
        const handle = new FakeHandle(request, 7900 + this.handles.length);
        this.handles.push(handle);
        queueMicrotask(() => handle.emit({
            type: 'worker.ready',
            protocolVersion: PLAYWRIGHT_WORKER_PROTOCOL_VERSION,
            pid: handle.pid,
            sessionId: request.sessionId,
        }));
        return handle;
    }
}

describe('browser_tree_expand 机构树编排（第 60 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'pw60-session', sessionDir });
    const expand = (params: Record<string, unknown> = {}, abortSignal?: AbortSignal) => adapter.executeTool(
        buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.treeExpand),
        params, USER, workspaceRoot, scope(), undefined, abortSignal,
    ) as Promise<any>;

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw60-tree-'));
        sessionDir = path.join(workspaceRoot, 'agent-pw60');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'storage');
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '0');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    const connected = (handler?: FakeHandle['handler']) => {
        // 编排工具不自行建连：先 connect 再由用例接管 handler
        return adapter.connect(USER, workspaceRoot, scope()).then(() => {
            const handle = spawner.handles[0];
            if (handler) handle.handler = handler;
            return handle;
        });
    };

    it('一次调用取回全部节点与目标路径（旧路径需逐级快照）', async () => {
        const handle = await connected(() => treeOk());
        const result = await expand({ targetText: 'ZhiXingA', select: 'click' });
        expect(result.status).toBe('ok');
        expect(result.nodeCount).toBe(6);
        expect(result.leafCount).toBe(3);
        expect(result.clicks).toBe(3);
        expect(result.targetPath).toBe('ZongHang/FenHang01/ZhiXingA');
        expect(result.targetState).toBe('checked');
        expect(result.selected).toBe(true);
        expect(result.nodes.map((n: any) => n.text)).toContain('ZhiXingC');
        expect(result.text).toContain('节点 6 个');
        // 反向锁：只下发一次 evaluate（旧流程每层「动作 + 整页快照」各一次）
        expect(handle.evaluatedScripts).toHaveLength(1);
        // 脚本不使用快照 ref，因此不受第 50 轮陈旧 ref 守卫拦截
        expect(handle.evaluatedScripts[0]).not.toMatch(/\be\d+\b/);
    });

    it('展开后作废旧快照 ref（后续按 ref 的动作会被守卫拦下）', async () => {
        const handle = await connected(() => treeOk());
        await expand({});
        const clicked = await adapter.executeTool(
            buildPlaywrightToolName('browser_click'),
            { target: 'e12' }, USER, workspaceRoot, scope(),
        ) as any;
        expect(clicked.code).toBe('stale_snapshot_ref');
        expect(handle.evaluatedScripts.some((s) => s.includes('findToggles'))).toBe(true);
    });

    it('反向锁：下钻链段数越界直接拒采，绝不下发浏览器脚本', async () => {
        const deep = Array.from({ length: 9 }, (_, i) => `#f${i}`).join('>>');
        const handle = await connected(() => treeOk());
        const result = await expand({ frameSelector: deep });
        expect(result.code).toBe('frame_chain_too_deep');
        expect(result.nodes).toEqual([]);
        expect(handle.evaluatedScripts).toHaveLength(0);
    });

    it('找不到树根时报错带出用过的选择器与处置建议', async () => {
        await connected(() => wrap({ ok: false, reason: 'tree-root-not-found', rootSel: '#nope', frameDepth: 0 }));
        const result = await expand({ rootSelector: '#nope' });
        expect(result.code).toBe('tree-root-not-found');
        expect(result.message).toContain('#nope');
        expect(result.message).toContain('rootSelector');
    });

    it('子帧不可达与打不开分别给出不同出路', async () => {
        const handle = await connected((name) => (name === 'browser_evaluate'
            ? wrap({ ok: false, reason: 'frame-unreachable', frameLevel: 2 })
            : { content: [{ type: 'text', text: 'ok' }] }));
        const result = await expand({ frameSelector: '#mid>>#inner' });
        expect(result.code).toBe('frame-unreachable');
        expect(result.message).toContain('第 2 层');
        expect(result.message).toContain('跨域');
        expect(handle.evaluatedScripts).toHaveLength(1);
    });

    it('解析不出结果时不回假数据，只给原文片段', async () => {
        await connected(() => ({ content: [{ type: 'text', text: 'no json here' }] }));
        const result = await expand({});
        expect(result.code).toBe('tree_unparsable_result');
        expect(result.nodes).toEqual([]);
        expect(typeof result.rawText).toBe('string');
    });

    it('同名节点命中多个时告警，避免静默选错机构', async () => {
        const handle = await connected(() => treeOk());
        const single = await expand({ targetText: 'ZhiXingA' });
        // 命中唯一 → 不告警（反向锁：计数口径不能把布尔 targetFound 当成多命中）
        expect(single.status).toBe('ok');
        expect(single.targetMatches).toBe(1);
        expect(single.warnings).toEqual([]);

        handle.handler = () => treeOk({ targetFound: 2 });
        const dup = await expand({ targetText: 'ZhiXingA' });
        expect(dup.targetMatches).toBe(2);
        expect(dup.warnings.join(' ')).toContain('同名节点');
    });

    /**
     * 第 60 轮 E1 真实浏览器实测：点击落在展开箭头上时页面毫无变化，
     * 脚本仍回 selected:true。宿主必须显式否认「已选中」，否则模型带着未选中的机构继续提交。
     */
    it('点击已发出但未验证生效时告警，不得谎报已选中', async () => {
        const handle = await connected(() => treeOk({ actionVerified: false }));
        const result = await expand({ targetText: 'ZhiXingA', select: 'click' });
        expect(result.selected).toBe(true);
        expect(result.actionVerified).toBe(false);
        expect(result.warnings.join(' ')).toContain('不能确认机构已选中');
        expect(result.text).toContain('未确认生效');
        expect(handle.evaluatedScripts).toHaveLength(1);
    });

    it('上游抛错时报 evaluate 失败而不是返回空清单', async () => {
        await connected(() => { throw new Error('browserBackend.callTool: Timeout 10000ms exceeded'); });
        const result = await expand({});
        expect(result.status).toBe('error');
        expect(result.code).toBe('tree_evaluate_failed');
        expect(result.message).toContain('Timeout');
    });

    it('未连接与取消信号都不下发浏览器调用', async () => {
        const notConnected = await expand({});
        expect(notConnected.code).toBe('mcp_not_connected');

        await connected();
        const controller = new AbortController();
        controller.abort();
        const cancelled = await expand({}, controller.signal);
        expect(cancelled.code).toBe('tool_cancelled');
    });

    it('工具定义带上下钻层数与预算说明（模型据此正确传参）', async () => {
        await connected();
        const defs = adapter.getBridgeToolDefinitions(USER, workspaceRoot, scope());
        const tree = defs.find((item) => item.name === buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.treeExpand));
        const cascade = defs.find((item) => item.name === buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cascadeSelect));
        expect(tree).toBeTruthy();
        expect(tree!.description).toContain('折叠');
        expect((tree!.parameters as any).properties.select.enum).toEqual(['none', 'click', 'check']);
        expect(cascade).toBeTruthy();
        expect((cascade!.parameters as any).required).toEqual(['frames']);
        expect(cascade!.description).toContain('原生 select');
    });

    /**
     * 第 61 轮 C1：传输层超时必须长于脚本内部预算。
     * 旧实现 `Math.min(180_000, deadline + 20_000)` 与 deadline 上限天然错配，宿主先抛
     * tool_timeout → `PlaywrightWorkerClient` 置 connected=false 并 scheduleRecovery（**浏览器重启**，
     * 丢标签页 / 未提交表单 / 会话型登录态）。
     */
    it('反向锁：传输层预算恒为脚本预算 + 余量，绝不被钳成 180s 顶', async () => {
        const handle = await connected(() => treeOk());
        await expand({ deadlineMs: 240_000 });
        const call = handle.sent.find((msg) => msg.type === 'mcp.call' && msg.name === 'browser_evaluate') as any;
        expect(call).toBeTruthy();
        expect(call.timeoutMs).toBe(270_000);
        expect(call.timeoutMs).toBeGreaterThan(240_000);
        // 缺省预算同样成立（240s 上限下不再出现 timeout < deadline 的组合）
        const handle2 = await (async () => {
            await adapter.shutdown();
            spawner = new FakeSpawner();
            BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
            return await connected(() => treeOk());
        })();
        await expand({});
        const call2 = handle2.sent.find((msg) => msg.type === 'mcp.call' && msg.name === 'browser_evaluate') as any;
        expect(call2.timeoutMs).toBe(150_000);
    });

    /** 第 61 轮 C7：取消必须真正中断在途调用（旧签名吞掉 abortSignal，停会话后浏览器还在点树） */
    it('反向锁：调用进行中取消会向 worker 发 mcp.cancel 并立即返回', async () => {
        // 只挂起 browser_evaluate：afterEach 的 shutdown 会 capture 登录态，
        // 全量挂起会让钩子超时（用例自身缺陷，非产品问题）
        const handle = await connected((name) => (name === 'browser_evaluate'
            ? new Promise(() => { /* 永不返回，模拟 42s 长展开 */ })
            : { content: [{ type: 'text', text: 'ok' }] }));
        const controller = new AbortController();
        const pending = expand({}, controller.signal);
        await new Promise((res) => setTimeout(res, 40));
        controller.abort();
        const result = await pending;
        expect(result.code).toBe('tool_cancelled');
        expect(handle.sent.some((msg) => msg.type === 'mcp.cancel')).toBe(true);
    });

    /** 第 61 轮 C2：根命中但节点规则一个不匹配时，旧实现会误报 ok + 0 个节点 */
    it('树根命中却采不到节点时报错带出实际元素与 nodeSelector 出路', async () => {
        const handle = await connected(() => wrap({
            ok: false, reason: 'tree-nodes-not-found', frameDepth: 0, rootSel: '#orgTree',
            rootCount: 3, sampleNodes: ['div.el-tree-node', 'label.el-tree-node__label'],
        }));
        const result = await expand({ rootSelector: '#orgTree' });
        expect(result.status).toBe('error');
        expect(result.code).toBe('tree-nodes-not-found');
        expect(result.message).toContain('nodeSelector');
        expect(result.message).toContain('div.el-tree-node');
        expect(result.nodes).toEqual([]);
        expect(handle.evaluatedScripts).toHaveLength(1);
    });

    /**
     * 第 61 轮 C2/C4：折叠残留与预算耗尽必须显式告警。
     * 旧口径在大树上回 status:ok、clicks=0、warnings=[]（首趟撞 maxNodes 就一次都没展开），
     * 模型会把半棵树当全棵树用于信贷审批的机构归属判断。
     */
    it('仍有折叠节点/预算耗尽时报 ok 但告警写明清单不完整', async () => {
        await connected(() => treeOk({ collapsedRemaining: 12, deadlineReached: true, discovered: 6, recorded: 6 }));
        const result = await expand({});
        expect(result.status).toBe('ok');
        expect(result.collapsedRemaining).toBe(12);
        expect(result.deadlineReached).toBe(true);
        expect(result.warnings.join(' ')).toContain('清单**不完整**');
        expect(result.warnings.join(' ')).toContain('toggleSelector');
        expect(result.warnings.join(' ')).toContain('deadlineMs');
        expect(result.text).toContain('12 个节点的子级处于折叠态');
    });

    /** 第 61 轮 C5：清单硬顶 + 差额落盘（宿主对象结果不过第 49 轮字符串预算） */
    it('反向锁：maxNodes 提高也不得把整棵树灌回上下文，差额落盘并给路径', async () => {
        const many = Array.from({ length: 500 }, (_, i) => ({
            path: `Root/N${i}`, text: `N${i}`, depth: 1, state: 'unchecked', ancestors: ['Root'], leaf: true,
        }));
        await connected(() => treeOk({ nodes: many, nodeCount: 500, discovered: 500, recorded: 500, leafCount: 500 }));
        const result = await expand({ maxNodes: 20_000 });
        expect(result.status).toBe('ok');
        // 回灌硬顶 200 条
        expect(result.nodes).toHaveLength(200);
        expect(result.inlineLimit ?? 200).toBe(200);
        // 统计仍如实反映总量
        expect(result.nodeCount).toBe(500);
        expect(result.discovered).toBe(500);
        expect(result.recorded).toBe(500);
        expect(result.nodesFile).toBeTruthy();
        expect(existsSync(result.nodesFile)).toBe(true);
        const dump = JSON.parse(readFileSync(result.nodesFile, 'utf-8'));
        expect(dump.nodes).toHaveLength(500);
        expect(dump.discovered).toBe(500);
        expect(dump.url).toBe('http://127.0.0.1:18760/tree.html');
        expect(result.warnings.join(' ')).toContain('本次只回 200 条');
        expect(result.text).toContain('已回清单 200 条');
        expect(result.text).toContain('nodes-');
    });
});

describe('browser_cascade_select 关联选择编排（第 60 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'pw60-cascade', sessionDir });
    const select = (params: Record<string, unknown> = {}, abortSignal?: AbortSignal) => adapter.executeTool(
        buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.cascadeSelect),
        params, USER, workspaceRoot, scope(), undefined, abortSignal,
    ) as Promise<any>;

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw60-casc-'));
        sessionDir = path.join(workspaceRoot, 'agent-pw60-c');
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'storage');
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '0');
    });

    afterEach(async () => {
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });

    const frames = [
        { selectSelector: '#prov', option: 'JiangSu' },
        { selectSelector: '#city', option: 'Nanjing' },
    ];

    it('按依赖顺序一次选完并回传链路与等待耗时', async () => {
        const handle = await adapter.connect(USER, workspaceRoot, scope()).then(() => spawner.handles[0]);
        handle.handler = () => CASCADE_OK;
        const result = await select({ frames });
        expect(result.status).toBe('ok');
        expect(result.levels).toBe(2);
        expect(result.finalState.map((f: any) => f.text)).toEqual(['JiangSu', 'Nanjing']);
        expect(result.waitedMs).toBe(325);
        expect(result.text).toContain('2 级');
        expect(handle.evaluatedScripts).toHaveLength(1);
    });

    it('frames 缺失/为空都直接报错且不下发浏览器', async () => {
        const handle = await adapter.connect(USER, workspaceRoot, scope()).then(() => spawner.handles[0]);
        const empty = await select({});
        expect(empty.code).toBe('cascade_no_frames');
        const junk = await select({ frames: [{ selectSelector: '#a' }] });
        expect(junk.code).toBe('cascade_no_frames');
        expect(handle.evaluatedScripts).toHaveLength(0);
    });

    it('选项还没刷出来时报错带出当前可选项', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        spawner.handles[0].handler = () => wrap({
            ok: false, reason: 'option-not-available', field: '#city', want: 'Nanjing', level: 2,
            available: ['--', 'Suzhou'], applied: [{ field: '#prov', value: 'JS' }],
        });
        const result = await select({ frames });
        expect(result.code).toBe('cascade_option_missing');
        expect(result.available).toEqual(['--', 'Suzhou']);
        expect(result.applied).toHaveLength(1);
        expect(result.message).toContain('第 2 级');
    });

    it('本级无联动时提示可调 levelWaitMs 或只传需要设置的级', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        spawner.handles[0].handler = () => wrap({
            ok: false, reason: 'next-not-refreshed', field: '#prov', nextField: '#city', level: 1,
            waited: 5000, available: ['--'], applied: [],
        });
        const result = await select({ frames });
        expect(result.code).toBe('cascade_next_not_refreshed');
        expect(result.message).toContain('levelWaitMs');
        expect(result.level).toBe(1);
    });

    it('展开后作废旧快照 ref；未连接与取消不下发', async () => {
        const handle = await adapter.connect(USER, workspaceRoot, scope()).then(() => spawner.handles[0]);
        handle.handler = () => CASCADE_OK;
        await select({ frames });
        const clicked = await adapter.executeTool(
            buildPlaywrightToolName('browser_click'), { target: 'e9' }, USER, workspaceRoot, scope(),
        ) as any;
        expect(clicked.code).toBe('stale_snapshot_ref');

        const controller = new AbortController();
        controller.abort();
        expect((await select({ frames }, controller.signal)).code).toBe('tool_cancelled');
    });
});
