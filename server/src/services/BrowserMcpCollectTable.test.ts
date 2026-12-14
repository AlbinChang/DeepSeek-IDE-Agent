import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    BrowserMcpAdapter,
    PLAYWRIGHT_STATE_TOOL_NAMES,
    buildPlaywrightToolName,
    playwrightFilesRoot,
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
 * 第 55 轮：宿主侧分页表格采集 `browser_collect_table` 的编排回归。
 *
 * 桩刻意复刻真实 `@playwright/mcp` 0.0.75 的返回形态：Result JSON **之后**追加
 * `### Ran Playwright code` 段落并回显脚本原文（含大量花括号）。旧解析取
 * `lastIndexOf('}')` 会吃到代码块末尾而整段失败（R55-1，真实 Chrome 实测），
 * 因此这里每一个用例都同时是那条修复的链路锁。
 */

const USER = 'pw55-user';
const COLLECT_HEADERS = ['申请编号', '客户名称', '金额', '状态'];
const PAGE1 = [
    ['A-1001', '甲公司', '120000', '待审批'],
    ['A-1002', '乙公司', '-1,200.50', '审批中'],
    ['A-1003', '丙公司', '99,500.50', '待审批'],
    ['A-1004', '丁公司', '=SUM(A1)', '已否决'],
    ['A-1005', '戊公司', '3000', '待审批'],
];
/**
 * 第 2 页刻意覆盖三种边界（第 56 轮 R56-2 口径）：
 * - 与第 1 页同主键但状态已变 → 必须保留并计入 keyConflicts（旧口径整行丢弃＝丢数据）；
 * - 与第 1 页整行完全相同 → 判为重复丢弃（分页边界重叠的真实形态）；
 * - 全新行 → 保留。
 */
const PAGE2 = [
    ['A-1005', '戊公司', '3000', '已归档'],
    ['A-1001', '甲公司', '120000', '待审批'],
    ['A-1006', '己公司', '45000', '待审批'],
    ['A-1007', '庚公司', '第一行\n第二行', '审批中'],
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

const pagePayload = (rows: string[][]) => ({
    ok: true,
    headers: COLLECT_HEADERS,
    rowCount: rows.length,
    rows,
    url: 'https://credit.example.com/approval/list',
});

const advancePayload = (rows: string[][]) => ({
    ok: true,
    changed: true,
    elapsedMs: 358,
    ...pagePayload(rows),
});

class FakeHandle implements PlaywrightWorkerHandle {
    public readonly pid: number;
    public readonly sent: MainToWorkerMessage[] = [];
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
        const handle = new FakeHandle(request, 7700 + this.handles.length);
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

/** 区分「取当前页」与「翻页+取数」两种脚本（翻页脚本才有 next.click()） */
const isAdvanceScript = (fn: string): boolean => fn.includes('next.click()');

describe('browser_collect_table 分页采集编排（第 55 轮）', () => {
    let adapter: BrowserMcpAdapter;
    let spawner: FakeSpawner;
    let workspaceRoot: string;
    let sessionDir: string;
    const scope = () => ({ sessionId: 'pw55-session', sessionDir });
    const collect = (params: Record<string, unknown> = {}, abortSignal?: AbortSignal) => adapter.executeTool(
        buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.collectTable),
        params, USER, workspaceRoot, scope(), undefined, abortSignal,
    ) as Promise<any>;

    beforeEach(async () => {
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new FakeSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw55-collect-'));
        sessionDir = path.join(workspaceRoot, 'agent-pw55');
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

    const connectTwoPages = () => {
        const handle = spawner.handles[0];
        let advanced = 0;
        handle.handler = (name: string, args: Record<string, unknown>) => {
            if (name !== 'browser_evaluate') return { content: [{ type: 'text', text: 'ok' }] };
            const fn = String(args.function || '');
            if (!isAdvanceScript(fn)) return wrap(pagePayload(PAGE1));
            advanced += 1;
            if (advanced === 1) return wrap(advancePayload(PAGE2));
            return wrap({ ok: false, reason: 'next-disabled' });
        };
        return handle;
    };

    it('跨页采集 + 整行去重 + CSV 落盘，摘要不回灌数据', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = connectTwoPages();

        const result = await collect();

        expect(result.status).toBe('ok');
        expect(result.pages).toBe(2);
        // 5 + 3（同主键改状态的行保留）− 1（整行重复）
        expect(result.rows).toBe(8);
        expect(result.duplicates).toBe(1);
        expect(result.keyConflicts).toBe(1);
        expect(result.truncated).toBe(false);
        expect(result.stopReason).toBe('next-disabled');
        expect(result.headers).toEqual(COLLECT_HEADERS);
        // 只用 evaluate 脚本，完全不碰快照 ref（第 50/51 轮 ref 作废面因此不适用）
        const calls = handle.sent.filter((message) => message.type === 'mcp.call') as Array<Extract<MainToWorkerMessage, { type: 'mcp.call' }>>;
        expect(calls.every((message) => message.name === 'browser_evaluate')).toBe(true);
        expect(calls.some((message) => JSON.stringify(message.args).includes('ref='))).toBe(false);

        // 摘要只给前 5 行预览，第 7 行不在上下文里，但在文件里
        expect(result.text).toContain('2 页');
        expect(result.text).toContain('8 行');
        expect(result.text).toContain('丢弃整行重复 1 行');
        // R56-2：主键冲突必须显式说明「已全部保留」，否则模型以为数据有重叠脏行
        expect(result.text).toContain('主键相同但内容不同');
        expect(result.text).toContain('A-1001');
        expect(result.text).not.toContain('A-1007');

        const csv = await readFile(result.file, 'utf-8');
        expect(csv.startsWith('\ufeff')).toBe(true);
        expect(csv).toContain(COLLECT_HEADERS.join(','));
        expect(csv).toContain('A-1007');
        // 落盘位置在 .temp 下（IgnorePaths 已忽略，不污染工程目录）
        expect(result.file.startsWith(playwrightFilesRoot(workspaceRoot))).toBe(true);
        expect(result.file).toContain(path.join('collections'));
    });

    it('CSV 保真：负金额原样保留、引号/逗号/换行按 RFC4180 转义、公式载荷加前缀', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        connectTwoPages();

        const result = await collect();
        const csv = await readFile(result.file, 'utf-8');

        // 数据保真优先：-1,200.50 是真负数，不该被当成公式加撇号
        expect(csv).toContain('"-1,200.50"');
        expect(csv).toContain('"99,500.50"');
        // 公式载荷加 `'` 前缀；该值无逗号/引号/换行，因此不再额外加引号
        expect(csv).toContain("A-1004,丁公司,'=SUM(A1),已否决");
        // 单元格内换行必须整体加引号，否则 CSV 行数会错乱
        expect(csv).toContain('"第一行\n第二行"');
        expect(csv).toContain('A-1005,戊公司,3000,待审批');
        // 每行 4 列 → 行数可核对（表头 1 行 + 数据 8 行的记录数，按 \r\n 分记录）
        const records = csv.replace(/^\ufeff/, '').split('\r\n').filter(Boolean);
        expect(records).toHaveLength(9);
        expect(records[0]).toBe(COLLECT_HEADERS.join(','));
    });

    it('第 1 页找不到表格：报错并给出可执行处置，不静默返回 0 行', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => wrap({ ok: false, reason: 'table-not-found' });

        const result = await collect();

        expect(result.status).toBe('error');
        expect(result.pages).toBe(0);
        expect(result.rows).toBe(0);
        expect(result.stopReason).toBe('table-not-found');
        expect(result.error).toContain('tableSelector');
        expect(result.file).toBeUndefined();
    });

    it('预算截断如实标记：翻满 maxPages 仍可能有后续页', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (name: string, args: Record<string, unknown>) => {
            const fn = String(args.function || '');
            return wrap(isAdvanceScript(fn) ? advancePayload(PAGE2) : pagePayload(PAGE1));
        };

        const result = await collect({ maxPages: 2 });

        expect(result.truncated).toBe(true);
        expect(result.stopReason).toBe('max-pages');
        expect(result.pages).toBe(2);
        // PAGE1 5 行 + PAGE2 去重后 3 行
        expect(result.rows).toBe(8);
        expect(result.text).toContain('truncated=true');
    });

    it('maxRows 到顶即停，不再翻页取数', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = connectTwoPages();

        const result = await collect({ maxRows: 6 });

        expect(result.rows).toBe(6);
        expect(result.truncated).toBe(true);
        expect(result.stopReason).toBe('max-rows');
        // 预算用尽后不应再下发后续翻页脚本
        const advanceCalls = (handle.sent as Array<Extract<MainToWorkerMessage, { type: 'mcp.call' }>>)
            .filter((message) => message.name === 'browser_evaluate' && isAdvanceScript(String(message.args?.function || '')));
        expect(advanceCalls).toHaveLength(1);
    });

    it('中途失败按部分成功返回：已落盘数据保留并说明从第几页中断', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        let advanced = 0;
        handle.handler = (name: string, args: Record<string, unknown>) => {
            const fn = String(args.function || '');
            if (!isAdvanceScript(fn)) return wrap(pagePayload(PAGE1));
            advanced += 1;
            if (advanced === 1) return wrap(advancePayload(PAGE2));
            return { isError: true, content: [{ type: 'text', text: '### Error\nTimeoutError: browserBackend.callTool: Timeout 5000ms exceeded.' }] };
        };

        const result = await collect();

        expect(result.status).toBe('ok');
        expect(result.pages).toBe(2);
        expect(result.rows).toBe(8);
        expect(result.stopReason).toBe('page-3-failed');
        expect(result.error).toContain('Timeout');
        const csv = await readFile(result.file, 'utf-8');
        expect(csv).toContain('A-1007');
    });

    it('取消信号在页间生效，不再继续下发翻页脚本', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = connectTwoPages();
        const controller = new AbortController();
        // 第一页取完即取消
        const original = handle.handler;
        let calls = 0;
        handle.handler = (name: string, args: Record<string, unknown>) => {
            const out = original(name, args);
            calls += 1;
            if (calls === 1) controller.abort();
            return out;
        };

        const result = await collect({}, controller.signal);

        expect(result.stopReason).toBe('cancelled');
        expect(result.pages).toBe(1);
        expect(result.rows).toBe(5);
    });

    it('采集后作废快照 ref，并把表头变化与无表头如实提示', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        connectTwoPages();
        // connect 后未导航，refsStale 尚未置值（初值口径见第 54 轮）
        expect(adapter.getConnectionState(USER, workspaceRoot, scope())?.refsStale).toBeFalsy();

        const result = await collect();
        // 除主键冲突提示外不应再有别的告警（表头一致、单表、无 iframe）
        expect(result.warnings.filter((item: string) => !item.includes('主键'))).toEqual([]);
        // 翻页重绘会让旧快照 ref 失效（与第 50 轮守卫同口径）
        expect(adapter.getConnectionState(USER, workspaceRoot, scope())?.refsStale).toBe(true);

        // 无表头场景给出提示
        const handle = spawner.handles[0];
        handle.handler = (name: string, args: Record<string, unknown>) => {
            const fn = String(args.function || '');
            const payload = isAdvanceScript(fn) ? { ok: false, reason: 'next-disabled' } : { ...pagePayload(PAGE1), headers: [] };
            return wrap(payload);
        };
        const noHeader = await collect();
        expect(noHeader.warnings.some((item: string) => item.includes('没有 thead 表头'))).toBe(true);
    });

    /**
     * 第 56 轮 R56-1：目标表格在同源 iframe 里时，旧实现固定从主帧取表，
     * 会静默采到主帧那张无关小表并报 status=ok（真实 Chrome 实测 rows=1）。
     * frameSelector 打通后，两种 frame 失败必须各给可执行处置，不能误报成「选择器写错」。
     */
    const evalScripts = (handle: FakeHandle): string[] => (handle.sent as Array<Extract<MainToWorkerMessage, { type: 'mcp.call' }>>)
        .filter((message) => message.name === 'browser_evaluate')
        .map((message) => String(message.args?.function || ''));

    it('frameSelector 透传到取数与翻页脚本，子帧数据按 frame 文档采集', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = connectTwoPages();

        const result = await collect({ frameSelector: '#grid-frame', tableSelector: '#matrix' });

        const scripts = evalScripts(handle);
        expect(scripts.length).toBeGreaterThanOrEqual(2);
        // 第 57 轮：单层也走下钻链（段数=1），两段脚本都必须带同一 chain
        expect(scripts.every((fn) => fn.includes('const frameChain = ["#grid-frame"];'))).toBe(true);
        expect(scripts.every((fn) => fn.includes("reason: 'frame-unreachable'"))).toBe(true);
        expect(result.status).toBe('ok');
        expect(result.rows).toBe(8);
    });

    /**
     * 第 57 轮 R57-1（真实 Chrome 实测 D1）：iframe 套 iframe 时旧实现只做一次
     * `document.querySelector`，深层矩阵必然采不到（G2a `#mid #inner` → frame-not-found，
     * G2b `#mid` → table-not-found）。改成 `>>` 下钻链后两段选择器逐层生效。
     */
    it('嵌套 iframe：frameSelector 写成 ">>" 下钻链，两段选择器逐层进入', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = connectTwoPages();

        const result = await collect({ frameSelector: '#mid>>#inner', tableSelector: '#matrix' });

        const scripts = evalScripts(handle);
        expect(scripts.length).toBeGreaterThanOrEqual(2);
        expect(scripts.every((fn) => fn.includes('const frameChain = ["#mid", "#inner"];'))).toBe(true);
        expect(scripts.every((fn) => fn.includes('rootDoc.querySelector(frameChain[fi])'))).toBe(true);
        expect(result.status).toBe('ok');
        expect(result.rows).toBe(8);
    });

    it('下钻失败带层号：第 2 段没命中时报出「第 2 层」而不是笼统说选择器写错', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (_name: string, args: Record<string, unknown>) => {
            const fn = String(args.function || '');
            if (fn.includes('frameChain')) return wrap({ ok: false, reason: 'frame-not-found', frameLevel: 2 });
            return wrap(pagePayload(PAGE1));
        };

        const result = await collect({ frameSelector: '#mid>>#nope' });

        expect(result.status).toBe('error');
        expect(result.stopReason).toBe('frame-not-found');
        expect(result.error).toContain('第 2 层');
        expect(result.error).toContain('#nope');
        // 反向锁：不能再只说「主文档里找不到」——嵌套页面里真正常见的是深层没命中
        expect(result.error).not.toContain('主文档里找不到 frameSelector 指定的框架');
    });

    it('停在浅层时如实提示：该文档内还有含表格的子帧（避免静默采中间层的表）', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (_name: string, args: Record<string, unknown>) => {
            const fn = String(args.function || '');
            if (isAdvanceScript(fn)) return wrap({ ok: false, reason: 'next-disabled' });
            return wrap({ ...pagePayload(PAGE1), frameDepth: 1, childFrameTables: 2 });
        };

        const result = await collect({ frameSelector: '#mid', tableSelector: '#top' });

        expect(result.status).toBe('ok');
        expect(result.warnings.some((item: string) => item.includes('还有 2 个子帧含表格') && item.includes('#mid>>#inner'))).toBe(true);
        // 未传 frameSelector 时不给这条提示（另有「从主文档取表」那条）
        const blind = await collect({ tableSelector: '#top' });
        expect(blind.warnings.filter((item: string) => item.includes('个子帧含表格'))).toEqual([]);
    });

    it('下钻链段数越界直接拒绝，不截断后静默停在浅层采错表', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => wrap(pagePayload(PAGE1));

        const deep = `#a${'>>#b'.repeat(10)}`;
        const result = await collect({ frameSelector: deep });

        expect(result.status).toBe('error');
        expect(result.code).toBe('frame_chain_too_deep');
        expect(result.stopReason).toBe('frame-chain-too-deep');
        expect(result.rows).toBe(0);
        // 反向锁：越界时不得下发任何 evaluate（截断即等于静默采浅层表）
        expect(evalScripts(handle)).toEqual([]);
    });

    it('frame 不可达（跨域 / file://）报 frame-unreachable 并指向 run_code，不再误报选择器写错', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (_name: string, args: Record<string, unknown>) => {
            const fn = String(args.function || '');
            return wrap(fn.includes('frame-unreachable')
                ? { ok: false, reason: 'frame-unreachable' }
                : pagePayload(PAGE1));
        };

        const result = await collect({ frameSelector: '#grid-frame' });

        expect(result.status).toBe('error');
        expect(result.stopReason).toBe('frame-unreachable');
        expect(result.error).toContain('跨域');
        expect(result.error).toContain('browser_run_code_unsafe');
        // 反向锁：不能再套用「用 tableSelector 指定表格选择器」这条无关建议
        expect(result.error).not.toContain('用 tableSelector 指定表格选择器');
    });

    it('frame 选择器没命中时报 frame-not-found，提示核对 iframe 的 id/class', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = () => wrap({ ok: false, reason: 'frame-not-found' });

        const result = await collect({ frameSelector: '#no-such-frame' });

        expect(result.status).toBe('error');
        expect(result.stopReason).toBe('frame-not-found');
        expect(result.error).toContain('iframe 的 id');
    });

    it('歧义告警：目标文档有多个表、或页面存在 iframe 却未传 frameSelector 时如实提示', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        handle.handler = (name: string, args: Record<string, unknown>) => {
            const fn = String(args.function || '');
            if (isAdvanceScript(fn)) return wrap({ ok: false, reason: 'next-disabled' });
            return wrap({ ...pagePayload(PAGE1), tableCount: 3, frameCount: 2 });
        };

        const result = await collect();

        expect(result.status).toBe('ok');
        expect(result.warnings.some((item: string) => item.includes('3 个 table'))).toBe(true);
        expect(result.warnings.some((item: string) => item.includes('2 个 iframe') && item.includes('从**主文档**取表'))).toBe(true);
        // 已指定 tableSelector 时不再报「多表歧义」，但 iframe 提示仍应给出
        const scoped = await collect({ tableSelector: '#matrix' });
        expect(scoped.warnings.some((item: string) => item.includes('个 table'))).toBe(false);
        expect(scoped.warnings.some((item: string) => item.includes('个 iframe'))).toBe(true);
    });

    it('未连接时报 mcp_not_connected，不创建目录也不抛', async () => {
        const result = await collect();
        expect(result.status).toBe('error');
        expect(result.code).toBe('mcp_not_connected');
    });

    it('工具出现在桥接清单与 schema 中，且描述含场景关键词', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const names = adapter.getBridgeToolDefinitions(USER, workspaceRoot, scope()).map((item) => item.name);
        expect(names).toContain(buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.collectTable));
        const metadata = adapter.getBridgeToolsMetadata(USER, workspaceRoot, scope()).map((item) => item.function.name);
        expect(metadata).toEqual(names);
        const spec = adapter.getBridgeToolDefinitions(USER, workspaceRoot, scope())
            .find((item) => item.name === buildPlaywrightToolName(PLAYWRIGHT_STATE_TOOL_NAMES.collectTable))!;
        expect(spec.description).toContain('分页');
        expect(spec.description).toContain('不使用快照 ref');
        expect(Object.keys(spec.parameters.properties || {})).toEqual(
            expect.arrayContaining(['tableSelector', 'frameSelector', 'nextSelector', 'nextText', 'keyColumn', 'dedupe', 'maxPages', 'maxRows', 'pageWaitMs', 'deadlineMs']),
        );
    });

    /**
     * 第 56 轮 R56-2（真实 Chrome 实测：贴现利率矩阵 pages=2 rows=3 dup=3 且 status=ok，
     * 第 2 页整页利率值被当成重复静默丢弃）。
     * 桩复刻该结构：两页主键列完全相同，只有数值列不同。
     */
    const MATRIX_HEADERS = ['期限', '国股', '大商所'];
    const matrixPayload = (page: number) => ({
        ok: true,
        changed: true,
        elapsedMs: 300,
        headers: MATRIX_HEADERS,
        rowCount: 3,
        rows: page === 1
            ? [['3M', '2.10', '2.35'], ['6M', '2.25', '2.50'], ['1Y', '2.40', '2.65']]
            : [['3M', '2.12', '2.37'], ['6M', '2.28', '2.55'], ['1Y', '2.45', '2.70']],
        url: 'https://trade.example.com/discount/matrix',
    });

    it('利率矩阵类「主键只是行标签」的表：两页全部 6 行都必须落盘，不再整页丢弃', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        const handle = spawner.handles[0];
        let advanced = 0;
        handle.handler = (_name: string, args: Record<string, unknown>) => {
            const fn = String(args.function || '');
            if (!isAdvanceScript(fn)) return wrap({ ...matrixPayload(1), changed: undefined });
            advanced += 1;
            if (advanced === 1) return wrap(matrixPayload(2));
            return wrap({ ok: false, reason: 'next-disabled' });
        };

        const result = await collect({ keyColumn: '期限', maxPages: 5 });

        // 反向锁：旧口径此处是 rows=3 / duplicates=3
        expect(result.status).toBe('ok');
        expect(result.pages).toBe(2);
        expect(result.rows).toBe(6);
        expect(result.duplicates).toBe(0);
        expect(result.keyConflicts).toBe(3);
        expect(result.warnings.some((item: string) => item.includes('主键') && item.includes('全部保留'))).toBe(true);
        // 摘要层同样必须透出（模型只看到 text，不看 warnings 字段）
        expect(result.text).toContain('已全部保留');

        const csv = await readFile(result.file, 'utf-8');
        // 第 2 页的利率值必须出现在文件里，否则等于整页丢失
        expect(csv).toContain('3M,2.12,2.37');
        expect(csv).toContain('1Y,2.45,2.70');
        expect(csv.replace(/^\ufeff/, '').split('\r\n').filter(Boolean)).toHaveLength(7);
    });

    it('显式 dedupe:"key" 时恢复按主键判重（同键只留首次出现），并把该列真正唯一的行为锁定', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        connectTwoPages();

        const result = await collect({ dedupe: 'key' });

        expect(result.rows).toBe(7);
        // PAGE2 里 A-1005 与 A-1001 都与首页同主键 → key 口径丢 2 行（含第 56 轮那种误伤）
        expect(result.duplicates).toBe(2);
        expect(result.keyConflicts).toBe(0);
        // key 口径下不再给「主键冲突已保留」提示，避免与用户显式选择的口径矛盾
        expect(result.warnings.filter((item: string) => item.includes('主键'))).toEqual([]);
        const csv = await readFile(result.file, 'utf-8');
        expect(csv).not.toContain('A-1005,戊公司,3000,已归档');
    });

    it('采集文件数受上限约束，超限按 mtime 淘汰旧副本', async () => {
        await adapter.connect(USER, workspaceRoot, scope());
        connectTwoPages();
        const dir = path.join(playwrightFilesRoot(workspaceRoot), 'collections');
        const { mkdir, utimes, writeFile: wf } = await import('node:fs/promises');
        await mkdir(dir, { recursive: true });
        // 预置 20 份更旧的采集文件（上限同为 20），本次新增第 21 份后应淘汰最旧
        for (let i = 0; i < 20; i += 1) {
            const file = path.join(dir, `old-${i}.csv`);
            await wf(file, 'x', 'utf-8');
            const stamp = new Date(1_600_000_000_000 + i * 1000);
            await utimes(file, stamp, stamp);
        }

        const result = await collect();

        expect(result.pruned).toBe(1);
        const { readdir } = await import('node:fs/promises');
        const left = await readdir(dir);
        expect(left).toHaveLength(20);
        expect(left).toContain(path.basename(result.file));
        expect(left).not.toContain('old-0.csv');
    });
});
