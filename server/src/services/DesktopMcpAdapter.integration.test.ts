/**
 * agent-desktop 工具注册链路全栈集成验证（vitest，真实 worker 进程，非 mock）。
 *
 * 与 DesktopWorkerClient.test.ts（mock 传输层，验证监督器逻辑）互补：
 * 本套件走完整真实链路 ——
 *   DesktopMcpAdapter.getBridgeToolDefinitions()
 *     → DesktopWorkerClient（监督器）
 *       → child_process 真实 worker 进程（agentDesktopMcpWorker.cjs）
 *         → 真实 agent-desktop CLI（Windows UI Automation 无障碍树）
 *
 * 验收点：
 * 1. connect 后适配器产出真实桥接工具（desktop__ 前缀，含 desktop_snapshot 等）；
 * 2. 通过 ToolDefinition.execute 实际执行 desktop__desktop_status 返回 Windows 平台信息；
 * 3. 工具 schema 透传（desktop_snapshot 的 app/interactive_only 等参数保留）；
 * 4. 系统提示词片段正确生成（注入「无需截图」「无障碍树」等关键约束）；
 * 5. disconnect 后清理，无半死状态。
 *
 * 运行前置：pnpm --filter deepseek-ide-agent-electron run build:desktop-worker
 * 环境要求：Windows + 已授予辅助功能权限 + npm i -g agent-desktop。
 * 非 Windows 或无 CLI 时整组跳过。
 */
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

describe.runIf(RUN)('DesktopMcpAdapter 全栈集成（真实 worker + 真实 CLI）', () => {
    const adapter = DesktopMcpAdapter.getInstance();

    beforeAll(async () => {
        // 注入 child_process spawner（模拟纯 Node 环境的兜底路径）
        DesktopMcpAdapter.configureWorkerRuntime({
            entry: workerEntry,
            spawner: new ChildProcessDesktopSpawner({ entry: workerEntry!, env: process.env }),
        });
        await adapter.connect(USER, WSROOT);
    }, 60_000);

    afterAll(async () => {
        await adapter.disconnect(USER, WSROOT).catch(() => {});
    });

    it('connect 成功并产出真实桥接工具清单', () => {
        expect(adapter.isConnected(USER, WSROOT)).toBe(true);
        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT);
        expect(defs.length).toBeGreaterThan(50);
        const names = defs.map((d) => d.name);
        expect(names).toContain(buildDesktopToolName('desktop_snapshot'));
        expect(names).toContain(buildDesktopToolName('desktop_status'));
        expect(names).toContain(buildDesktopToolName('desktop_click'));
        expect(names).toContain(buildDesktopToolName('desktop_type'));
    });

    it('工具 schema 透传无障碍参数', () => {
        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT);
        const snapshot = defs.find((d) => d.name === buildDesktopToolName('desktop_snapshot'));
        expect(snapshot).toBeDefined();
        const props = (snapshot!.parameters?.properties || {}) as Record<string, unknown>;
        // agent-desktop 的 snapshot 必须暴露 app / interactive_only 等无障碍树参数
        expect(props).toHaveProperty('app');
        expect(props).toHaveProperty('interactive_only');
    });

    it('通过 ToolDefinition.execute 真实执行 desktop__desktop_status', async () => {
        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT);
        const status = defs.find((d) => d.name === buildDesktopToolName('desktop_status'));
        expect(status).toBeDefined();

        const result = await status!.execute({}, { userId: USER, workspaceRoot: WSROOT });
        const text = typeof result === 'string' ? result : JSON.stringify(result);
        expect(text).toMatch(/"platform"\s*:\s*"windows"/i);
        expect(text).toMatch(/"accessibility"[\s\S]*"granted"/i);
    }, 30_000);

    it('通过 ToolDefinition.execute 真实执行 desktop__desktop_version', async () => {
        const defs = adapter.getBridgeToolDefinitions(USER, WSROOT);
        const version = defs.find((d) => d.name === buildDesktopToolName('desktop_version'));
        const result = await version!.execute({}, { userId: USER, workspaceRoot: WSROOT });
        const text = typeof result === 'string' ? result : JSON.stringify(result);
        expect(text).toMatch(/1\.\d+\.\d+/);
    }, 30_000);

    it('系统提示词片段包含关键约束', () => {
        const prompt = adapter.buildSystemPrompt(USER, WSROOT);
        expect(prompt).toContain('desktop__');
        expect(prompt).toMatch(/无障碍树|accessibility/i);
        expect(prompt).toMatch(/无需截图|不移动物理鼠标|STALE_REF/i);
        expect(prompt).toMatch(/明确确认|高影响操作/);
    });

    it('disconnect 后不再连接且工具清单清空', async () => {
        await adapter.disconnect(USER, WSROOT);
        expect(adapter.isConnected(USER, WSROOT)).toBe(false);
        expect(adapter.getBridgeToolDefinitions(USER, WSROOT)).toHaveLength(0);
    });
});

describe('desktop 工具名解析与超时（纯逻辑，无平台依赖）', () => {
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

    it('慢速工具超时大于普通工具', () => {
        const slow = resolveDesktopToolTimeout('desktop_launch', {});
        const normal = resolveDesktopToolTimeout('desktop_status', {});
        expect(slow).toBeGreaterThanOrEqual(normal);
        expect(normal).toBeGreaterThanOrEqual(30_000);
    });
});
