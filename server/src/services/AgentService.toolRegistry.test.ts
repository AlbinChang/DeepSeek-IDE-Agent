import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentService } from '@/services/AgentService.js';
import { BrowserMcpAdapter } from '@/services/BrowserMcpAdapter.js';
import { KNOWLEDGE_GRAPH_GROUP_ID, LAZY_TOOL_GROUPS } from '@/tools/LazyToolGroups.js';
import type { MainToWorkerMessage, PlaywrightWorkerHandle, PlaywrightWorkerSpawner, PlaywrightWorkerSpawnRequest, WorkerToMainMessage, } from '@/services/playwrightWorkerProtocol.js';
import { PLAYWRIGHT_WORKER_PROTOCOL_VERSION } from '@/services/playwrightWorkerProtocol.js';
const USER = 'r53-user';
/** 足以复现「一轮注册 46 个桥接工具」的原生工具清单（41 个，探针 listTools 口径） */
const NATIVE_TOOLS = Array.from({ length: 41 }, (_, i) => i === 0
    ? 'browser_navigate'
    : `browser_tool_${i}`);
function makeTools() { return NATIVE_TOOLS.map((name) => ({
        name, description: `${name} desc`, inputSchema: { type: 'object', properties: {} },
    }));
}
class ReadyHandle implements PlaywrightWorkerHandle {
    public readonly sent: MainToWorkerMessage[] = [];
    public killed = false;
    private readonly msgs = new Set<(m: WorkerToMainMessage) => void>();
    private readonly exits = new Set<(c: number | null) => void>();
    constructor(public readonly request: PlaywrightWorkerSpawnRequest, public readonly pid: number) { }
    postMessage(message: MainToWorkerMessage): void { this.sent.push(message);
        queueMicrotask(() => { if (this.killed)
                return;
            // 优雅关闭指令必须有回包，否则宿主侧 dispose 会白等满优雅超时
            if (message.type === 'mcp.dispose' || message.type === 'mcp.restart') {
                this.emit({ type: 'mcp.result', requestId: message.requestId, ok: true, data: { disposed: true }, durationMs: 1 });
                return;
            }
            if (message.type === 'mcp.connect') { this.emit({
                    type: 'mcp.result', requestId: message.requestId, ok: true, data: {
                        tools: makeTools(), resources: [], prompts: [], pid: this.pid, durationMs: 1, }, durationMs: 1,
                });
                return;
            }
            // 必须应答 mcp.call：否则 disconnect 里的登录态抢救会白等到超时
            if (message.type === 'mcp.call') { this.emit({ type: 'mcp.result', requestId: message.requestId, ok: true,
                    data: { content: [{ type: 'text', text: 'ok' }] }, durationMs: 1, });
            }
        });
    }
    onMessage(l: (m: WorkerToMainMessage) => void) { this.msgs.add(l); return () => { this.msgs.delete(l); }; }
    onExit(l: (c: number | null) => void) { this.exits.add(l); return () => { this.exits.delete(l); }; }
    onceExit(l: (c: number | null) => void) { this.exits.add(l); return () => { this.exits.delete(l); }; }
    kill() { this.killed = true; }
    dispose() { this.killed = true; }
    emit(m: WorkerToMainMessage) { for (const l of [...this.msgs])
            l(m);
    }
    /** ready 必须带 sessionId，否则适配器认为连接未就绪 */
    ready() { this.emit({ type: 'worker.ready', protocolVersion: PLAYWRIGHT_WORKER_PROTOCOL_VERSION,
            pid: this.pid, sessionId: (this.request as any).sessionId, });
    }
}
class OkSpawner implements PlaywrightWorkerSpawner {
    readonly handles: ReadyHandle[] = [];
    spawn(request: PlaywrightWorkerSpawnRequest): PlaywrightWorkerHandle {
        const handle = new ReadyHandle(request, 7100 + this.handles.length);
        this.handles.push(handle);
        queueMicrotask(() => handle.ready());
        return handle;
    }
}
/** 模拟部署期 worker 起不来：connect 失败 → 本轮注册不到任何工具 */
class BrokenSpawner implements PlaywrightWorkerSpawner {
    spawn(): PlaywrightWorkerHandle { throw new Error('spawn blocked');
    }
}
function freshService(): AgentService { (AgentService as any).instance = undefined;
    return AgentService.getInstance();
}
describe('AgentService 桥接工具下线口径（第 53 轮）', () => { let service: AgentService;
    let adapter: BrowserMcpAdapter;
    let workspaceRoot = '';
    let sessionDirA = '';
    let sessionDirB = '';
    let spawner: OkSpawner;
    const overwriteLines: string[] = [];
    let originalWarn: typeof console.warn;
    const playwrightTools = () => service.toolManager.getAllTools()
        .filter((tool) => tool.name.startsWith('playwright__'))
        .map((tool) => tool.name);
    beforeEach(async () => { originalWarn = console.warn;
        overwriteLines.length = 0;
        console.warn = (...args: unknown[]) => { const line = String(args[0] ?? '');
            if (line.includes('Overwriting existing tool'))
                overwriteLines.push(line);
        };
        service = freshService();
        adapter = BrowserMcpAdapter.getInstance();
        await adapter.shutdown();
        spawner = new OkSpawner();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner, entry: null });
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'pw53-registry-'));
        sessionDirA = path.join(workspaceRoot, 'sess-A');
        sessionDirB = path.join(workspaceRoot, 'sess-B');
        service.setWorkspace(USER, workspaceRoot);
        vi.stubEnv('AGENT_SESSION_ID', '');
        vi.stubEnv('AGENT_SESSION_DIR', '');
        vi.stubEnv('BROWSER_MCP_PERSIST_MODE', 'storage');
        vi.stubEnv('BROWSER_MCP_COOKIE_AUTOSAVE_MS', '0');
    });
    afterEach(async () => { console.warn = originalWarn;
        await adapter.shutdown();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: null, entry: null });
        (AgentService as any).instance = undefined;
        vi.unstubAllEnvs();
        await rm(workspaceRoot, { recursive: true, force: true });
    });
    it('知识图谱工具默认不注册，activate_tool_group 按需激活且重复激活幂等', async () => {
        const group = LAZY_TOOL_GROUPS[KNOWLEDGE_GRAPH_GROUP_ID];
        expect(group.toolNames.length).toBeGreaterThan(0);
        for (const toolName of group.toolNames) {
            expect(service.toolManager.getTool(toolName)).toBeUndefined();
        }
        expect(service.isLazyGroupActivated(KNOWLEDGE_GRAPH_GROUP_ID)).toBe(false);
        const activate = service.toolManager.getTool('activate_tool_group');
        expect(activate).toBeDefined();
        const help = await activate!.execute({ group: KNOWLEDGE_GRAPH_GROUP_ID }, { workspaceRoot });
        expect(String(help)).toContain('kg_query');
        for (const toolName of group.toolNames) {
            expect(service.toolManager.getTool(toolName)).toBeDefined();
        }
        expect(service.isLazyGroupActivated(KNOWLEDGE_GRAPH_GROUP_ID)).toBe(true);
        overwriteLines.length = 0;
        await activate!.execute({ group: KNOWLEDGE_GRAPH_GROUP_ID }, { workspaceRoot });
        expect(overwriteLines).toEqual([]);
    });
    it('clearPlaywrightTools 真正把工具从 ToolManager 下线（只清 Set 会被本例否决）', () => { service.toolManager.registerTool({
            name: 'playwright__browser_navigate', description: 'd',
            parameters: { type: 'object', properties: {} }, execute: async () => 'ok', });
        (service as any).currentPlaywrightToolNames.add('playwright__browser_navigate');
        (service as any).clearPlaywrightTools();
        expect(service.toolManager.getTool('playwright__browser_navigate')).toBeUndefined();
        expect((service as any).currentPlaywrightToolNames.size).toBe(0);
    });
    it('clearDesktopTools 同样真正下线', () => { service.toolManager.registerTool({ name: 'desktop__tree', description: 'd',
            parameters: { type: 'object', properties: {} }, execute: async () => 'ok', });
        (service as any).currentDesktopToolNames.add('desktop__tree');
        (service as any).clearDesktopTools();
        expect(service.toolManager.getTool('desktop__tree')).toBeUndefined();
        expect((service as any).currentDesktopToolNames.size).toBe(0);
    });
    it('clearMcpTools 口径保持不变（本轮改动不得回退既有行为）', () => { service.toolManager.registerTool({
            name: 'mcp__demo__ping', description: 'd',
            parameters: { type: 'object', properties: {} }, execute: async () => 'ok', });
        (service as any).currentMcpToolNames.add('mcp__demo__ping');
        (service as any).clearMcpTools();
        expect(service.toolManager.getTool('mcp__demo__ping')).toBeUndefined();
        expect((service as any).currentMcpToolNames.size).toBe(0);
    });
    it('同一会话重复注册不残留、也不再刷 Overwriting 日志', async () => { const scope = { sessionId: 'sess-A', sessionDir: sessionDirA };
        await service.registerBrowserMcpAdapter(USER, workspaceRoot, scope);
        const firstRound = playwrightTools();
        // 41 原生 + 10 宿主状态/编排工具
        // （第 55 轮 browser_collect_table、第 60 轮 browser_tree_expand / browser_cascade_select）
        expect(firstRound).toHaveLength(51);
        expect(firstRound).toContain('playwright__browser_collect_table');
        expect(firstRound).toContain('playwright__browser_tree_expand');
        expect(firstRound).toContain('playwright__browser_cascade_select');
        overwriteLines.length = 0;
        await service.registerBrowserMcpAdapter(USER, workspaceRoot, scope);
        await service.registerBrowserMcpAdapter(USER, workspaceRoot, scope);
        expect(playwrightTools().sort()).toEqual(firstRound.sort());
        // 旧实现每轮都会覆盖式重注册，实测 48 行/轮噪声
        expect(overwriteLines).toHaveLength(0);
    });
    it('新会话连接失败时，上一会话的 playwright__ 工具不得留在 schema 中', async () => {
        await service.registerBrowserMcpAdapter(USER, workspaceRoot, { sessionId: 'sess-A', sessionDir: sessionDirA });
        expect(playwrightTools().length).toBeGreaterThan(0);
        // 切到会话 B 且 worker 起不来：本轮注册不到任何工具
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: new BrokenSpawner(), entry: null });
        await service.registerBrowserMcpAdapter(USER, workspaceRoot, { sessionId: 'sess-B', sessionDir: sessionDirB });
        // 残留会让模型看到几十个必失败的工具并反复重试
        expect(playwrightTools()).toEqual([]);
        expect(service.toolManager.getTool('playwright__browser_navigate')).toBeUndefined();
    });
    it('下线只影响 playwright__ 前缀，内置工具不受牵连（反向锁）', async () => { service.toolManager.registerTool({
            name: 'read_file', description: 'd',
            parameters: { type: 'object', properties: {} }, execute: async () => 'ok', });
        await service.registerBrowserMcpAdapter(USER, workspaceRoot, { sessionId: 'sess-A', sessionDir: sessionDirA });
        expect(playwrightTools().length).toBeGreaterThan(0);
        await service.registerBrowserMcpAdapter(USER, workspaceRoot, { sessionId: 'sess-B', sessionDir: sessionDirB });
        expect(service.toolManager.getTool('read_file')).toBeDefined();
    });
});
