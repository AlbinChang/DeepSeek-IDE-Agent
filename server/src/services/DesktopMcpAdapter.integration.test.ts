/** agent-desktop 真实 worker + 真实 CLI 集成验证；只执行只读状态/版本调用。 */
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DesktopMcpAdapter, buildDesktopToolName, parseDesktopToolName } from '@/services/DesktopMcpAdapter.js';
import { ChildProcessDesktopSpawner } from '@/services/childProcessDesktopSpawner.js';
import { resolveDesktopToolTimeout } from '@/services/DesktopMcpAdapter.js';

const WORKER_ENTRY_CANDIDATES = [
    path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
    path.resolve(process.cwd(), 'electron', 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
    path.resolve(process.cwd(), 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
];

function resolveWorkerEntry(): string | null {
    return WORKER_ENTRY_CANDIDATES.find((candidate) => existsSync(candidate)) || null;
}

function resolveNativeBinary(): string | null {
    if (process.platform !== 'win32') return null;
    try {
        const npmRoot = execSync('npm root -g', { encoding: 'utf8', windowsHide: true }).trim();
        const binaryName = process.arch === 'arm64' ? 'agent-desktop-win32-arm64.exe' : 'agent-desktop-win32-x64.exe';
        const candidate = path.join(npmRoot, 'agent-desktop', 'bin', binaryName);
        return existsSync(candidate) ? candidate : null;
    } catch {
        return null;
    }
}

const workerEntry = resolveWorkerEntry();
const nativeBinary = resolveNativeBinary();
const RUN = process.platform === 'win32' && workerEntry !== null && nativeBinary !== null;
const USER = 'desktop-it-user';
const WSROOT = os.tmpdir();
const SCOPE = { sessionId: 'desktop-it-session-a', sessionDir: path.join(WSROOT, 'desktop-it-session-a') };

describe.runIf(RUN)('DesktopMcpAdapter 全栈集成（真实 worker + 真实 CLI）', () => {
    const adapter = DesktopMcpAdapter.getInstance();

    beforeAll(async () => {
        DesktopMcpAdapter.configureWorkerRuntime({
            entry: workerEntry,
            spawner: new ChildProcessDesktopSpawner({ entry: workerEntry!, env: process.env }),
        });
        await adapter.connect(USER, WSROOT, SCOPE);
    }, 60_000);

    afterAll(async () => {
        await adapter.shutdown().catch(() => {});
        await Promise.all([
            fs.rm(SCOPE.sessionDir, { recursive: true, force: true }),
            fs.rm(path.join(WSROOT, 'desktop-it-session-b'), { recursive: true, force: true }),
        ]);
    });

    it('connect 成功并产出真实桥接工具清单', () => {
        expect(adapter.isConnected(USER, WSROOT, SCOPE)).toBe(true);
        expect(adapter.getConnectionState(USER, WSROOT, SCOPE)?.worker.getStatus().pid).toBeGreaterThan(0);
        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT, SCOPE);
        expect(defs.length).toBeGreaterThan(50);
        const names = defs.map((d) => d.name);
        expect(names).toContain(buildDesktopToolName('desktop_snapshot'));
        expect(names).toContain(buildDesktopToolName('desktop_status'));
        expect(names).toContain(buildDesktopToolName('desktop_click'));
        expect(names).toContain(buildDesktopToolName('desktop_type'));
    });

    it('工具 schema 透传无障碍参数', () => {
        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT, SCOPE);
        const snapshot = defs.find((d) => d.name === buildDesktopToolName('desktop_snapshot'));
        expect(snapshot).toBeDefined();
        const props = (snapshot!.parameters?.properties || {}) as Record<string, unknown>;
        expect(props).toHaveProperty('app');
        expect(props).toHaveProperty('interactive_only');
    });

    it('通过 ToolDefinition.execute 真实执行 desktop__desktop_status', async () => {
        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT, SCOPE);
        const status = defs.find((d) => d.name === buildDesktopToolName('desktop_status'));
        expect(status).toBeDefined();
        const result = await status!.execute({}, { userId: USER, workspaceRoot: WSROOT, ...SCOPE });
        const text = typeof result === 'string' ? result : JSON.stringify(result);
        expect(text).toMatch(/"platform"\s*:\s*"windows"/i);
        expect(text).toMatch(/"accessibility"[\s\S]*"granted"/i);
    }, 30_000);

    it('通过 ToolDefinition.execute 真实执行 desktop__desktop_version', async () => {
        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT, SCOPE);
        const version = defs.find((d) => d.name === buildDesktopToolName('desktop_version'));
        const result = await version!.execute({}, { userId: USER, workspaceRoot: WSROOT, ...SCOPE });
        const text = typeof result === 'string' ? result : JSON.stringify(result);
        expect(text).toMatch(/1\.\d+\.\d+/);
    }, 30_000);

    it('系统提示词片段包含关键约束', () => {
        const prompt = adapter.buildSystemPrompt(USER, WSROOT, SCOPE);
        expect(prompt).toContain('desktop__');
        expect(prompt).toMatch(/无障碍树|accessibility/i);
        expect(prompt).toMatch(/无需截图|不移动物理鼠标|STALE_REF/i);
        expect(prompt).toMatch(/明确确认|高影响操作/);
    });

    it('同 user/workspace 的双 session 使用不同真实 worker，output/temp 与清理均隔离', async () => {
        const other = { sessionId: 'desktop-it-session-b', sessionDir: path.join(WSROOT, 'desktop-it-session-b') };
        await adapter.connect(USER, WSROOT, other);
        const stateA = adapter.getConnectionState(USER, WSROOT, SCOPE);
        const stateB = adapter.getConnectionState(USER, WSROOT, other);
        expect(stateA?.worker.getStatus().pid).toBeGreaterThan(0);
        expect(stateB?.worker.getStatus().pid).toBeGreaterThan(0);
        expect(stateB?.worker.getStatus().pid).not.toBe(stateA?.worker.getStatus().pid);

        for (const scope of [SCOPE, other]) {
            await expect(fs.stat(path.join(scope.sessionDir, 'tools', 'desktop', 'output'))).resolves.toBeDefined();
            await expect(fs.stat(path.join(scope.sessionDir, 'tools', 'desktop', 'temp'))).resolves.toBeDefined();
        }

        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT, SCOPE);
        const status = defs.find((definition) => definition.name === buildDesktopToolName('desktop_status'));
        await expect(status!.execute({}, { userId: USER, workspaceRoot: WSROOT })).resolves.toContain('windows');
        await adapter.disconnect(USER, WSROOT, other);
        expect(adapter.isConnected(USER, WSROOT, other)).toBe(false);
        expect(adapter.isConnected(USER, WSROOT, SCOPE)).toBe(true);
    }, 60_000);

    it('主 Agent 未重复传参时从 worker env 解析同一 session', () => {
        const originalId = process.env.AGENT_SESSION_ID;
        const originalDir = process.env.AGENT_SESSION_DIR;
        process.env.AGENT_SESSION_ID = SCOPE.sessionId;
        process.env.AGENT_SESSION_DIR = SCOPE.sessionDir;
        try {
            expect(adapter.isConnected(USER, WSROOT)).toBe(true);
            expect(adapter.buildSystemPrompt(USER, WSROOT)).toContain('75 个工具');
        } finally {
            if (originalId === undefined) delete process.env.AGENT_SESSION_ID;
            else process.env.AGENT_SESSION_ID = originalId;
            if (originalDir === undefined) delete process.env.AGENT_SESSION_DIR;
            else process.env.AGENT_SESSION_DIR = originalDir;
        }
    });

    it('disconnect 后不再连接且工具清单清空', async () => {
        await adapter.disconnect(USER, WSROOT, SCOPE);
        expect(adapter.isConnected(USER, WSROOT, SCOPE)).toBe(false);
        expect(adapter.getBridgeToolDefinitions(USER, WSROOT, SCOPE)).toHaveLength(0);
    });
});

describe('desktop 工具名解析、scope 与超时（纯逻辑）', () => {
    it('buildDesktopToolName / parseDesktopToolName 互逆', () => {
        const name = buildDesktopToolName('desktop_snapshot');
        expect(name).toBe('desktop__desktop_snapshot');
        expect(parseDesktopToolName(name)).toEqual({ nativeToolName: 'desktop_snapshot' });
    });

    it('非 desktop 前缀的工具名返回 null', () => {
        expect(parseDesktopToolName('playwright__browser_navigate')).toBeNull();
        expect(parseDesktopToolName('read_file')).toBeNull();
        expect(parseDesktopToolName('desktop')).toBeNull();
    });

    it('缺少 sessionId/sessionDir 时拒绝访问共享连接', () => {
        const originalId = process.env.AGENT_SESSION_ID;
        const originalDir = process.env.AGENT_SESSION_DIR;
        delete process.env.AGENT_SESSION_ID;
        delete process.env.AGENT_SESSION_DIR;
        try {
            expect(() => DesktopMcpAdapter.getInstance().getConnectionState('u', 'ws')).toThrow('non-empty Agent sessionId');
        } finally {
            if (originalId !== undefined) process.env.AGENT_SESSION_ID = originalId;
            if (originalDir !== undefined) process.env.AGENT_SESSION_DIR = originalDir;
        }
    });

    it('慢速工具超时大于普通工具', () => {
        const slow = resolveDesktopToolTimeout('desktop_launch', {});
        const normal = resolveDesktopToolTimeout('desktop_status', {});
        expect(slow).toBeGreaterThanOrEqual(normal);
        expect(normal).toBeGreaterThanOrEqual(30_000);
    });
});
