import { expect, test, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(here, '../../electron');
const rendererIndex = path.resolve(here, '../dist/index.html');
interface Launched {
    app: ElectronApplication;
    window: Page;
    logs: string[];
}
async function launch(userDataDir: string, workspace: string, delayMs = 1200, steps = 1, extraEnv: Record<string, string> = {}): Promise<Launched> {
    const rendererUrl = `${pathToFileURL(rendererIndex).href}?root=${encodeURIComponent(workspace)}`;
    const app = await electron.launch({
        args: ['.', `--user-data-dir=${userDataDir}`],
        cwd: electronRoot, env: { ...process.env, NODE_ENV: 'production', ELECTRON_E2E_URL: rendererUrl,
            AGENT_E2E_FAKE_WORKER: '1', AGENT_E2E_FAKE_TODO: '1', AGENT_E2E_WORKER_DELAY_MS: String(delayMs),
            AGENT_E2E_WORKER_STEPS: String(steps), ...extraEnv, }, });
    const logs: string[] = [];
    app.process().stdout?.on('data', chunk => logs.push(String(chunk)));
    app.process().stderr?.on('data', chunk => logs.push(String(chunk)));
    const window = await app.firstWindow();
    const select = window.getByTestId('session-select');
    await expect(select).toBeVisible({ timeout: 30000 });
    await expect(select.locator('option')).toHaveCount(1, { timeout: 30000 });
    await expect(select).not.toHaveValue('');
    return { app, window, logs };
}
async function send(window: Page, instruction: string): Promise<void> {
    await window.getByTestId('agent-chat-input').fill(instruction);
    await window.locator('.agent-composer button[type="submit"]').click();
}
async function sessionDir(userDataDir: string, sessionId: string): Promise<string> {
    const usersDir = path.join(userDataDir, 'agent-sessions', 'users');
    const users = await readdir(usersDir, { withFileTypes: true });
    for (const user of users) { if (!user.isDirectory())
            continue;
        const candidate = path.join(usersDir, user.name, 'sessions', sessionId);
        try { await stat(candidate);
            return candidate;
        } catch {
            // Try the next user partition.
        }
    }
    throw new Error(`Session directory not found: ${sessionId}`);
}
test('真实 Electron 同会话连续三指令按 FIFO 自动接替且切会话不中断', async () => { test.setTimeout(120000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-fifo-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-fifo-user-'));
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 1200);
        const { window } = launched;
        const select = window.getByTestId('session-select');
        const firstId = await select.inputValue();
        await send(window, 'first-fifo');
        await send(window, 'second-fifo');
        await send(window, 'third-fifo');
        await expect(window.getByTestId('queued-instruction')).toHaveCount(2);
        await window.getByTestId('agent-chat-input').fill('unsent-draft-must-survive');
        await window.getByTestId('new-session-button').click();
        await expect(select).not.toHaveValue(firstId);
        const secondId = await select.inputValue();
        expect(secondId).not.toBe(firstId);
        await send(window, 'independent-session');
        await expect(window.getByText(`FAKE[${secondId}] independent-session`, { exact: false }).first()).toBeVisible({ timeout: 30000 });
        await select.selectOption(firstId);
        await expect(select).toHaveValue(firstId);
        for (const instruction of ['first-fifo', 'second-fifo', 'third-fifo']) {
            await expect(window.getByText(`FAKE[${firstId}] ${instruction}`, { exact: false }).first()).toBeVisible({ timeout: 30000 });
        }
        const messages = await window.locator('.message-item').allInnerTexts();
        const positions = ['first-fifo', 'second-fifo', 'third-fifo'].map(instruction => messages.findIndex(content => content.includes(`FAKE[${firstId}] ${instruction}`)));
        expect(positions.every(position => position >= 0)).toBe(true);
        expect(positions).toEqual([...positions].sort((left, right) => left - right));
        await expect(window.getByTestId('queued-instruction')).toHaveCount(0);
        await expect(window.getByTestId('agent-chat-input')).toHaveValue('unsent-draft-must-survive');
        await expect(window.locator('.agent-composer button[type="submit"]')).toHaveAttribute('title', '发送消息');
    } finally { await launched?.app.close().catch(() => undefined);
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron 可修改/删除指定排队项，其余指令相对顺序不变', async () => { test.setTimeout(120000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-queue-edit-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-queue-edit-user-'));
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 1800);
        const { window } = launched;
        const select = window.getByTestId('session-select');
        const sessionId = await select.inputValue();
        await window.evaluate(() => { (window as any).__queueEditLongTasks = [];
            const observer = new PerformanceObserver(list => { for (const entry of list.getEntries())
                    (window as any).__queueEditLongTasks.push(entry.duration);
            });
            observer.observe({ entryTypes: ['longtask'] });
            (window as any).__queueEditObserver = observer;
        });
        for (const instruction of ['queue-first', 'queue-second', 'queue-third', 'queue-fourth'])
            await send(window, instruction);
        await expect(window.getByTestId('queued-instruction')).toHaveCount(3);
        const originalIds = await window.getByTestId('queued-instruction').evaluateAll(items => items.map(item => item.getAttribute('data-queue-id')));
        await window.getByRole('button', { name: '修改排队指令 1' }).click();
        const editor = window.getByTestId('queued-instruction-editor');
        await editor.fill('queue-second-edited');
        await editor.press('Control+Enter');
        await expect(window.getByTestId('agent-instruction-queue')).toContainText('queue-second-edited');
        await window.getByRole('button', { name: '删除排队指令 2' }).click();
        await expect(window.getByTestId('queued-instruction')).toHaveCount(2);
        const remainingIds = await window.getByTestId('queued-instruction').evaluateAll(items => items.map(item => item.getAttribute('data-queue-id')));
        expect(remainingIds).toEqual([originalIds[0], originalIds[2]]);
        for (const instruction of ['queue-first', 'queue-second-edited', 'queue-fourth']) {
            await expect(window.getByText(`FAKE[${sessionId}] ${instruction}`, { exact: false }).first()).toBeVisible({ timeout: 30000 });
        }
        await expect(window.getByText('queue-third', { exact: false })).toHaveCount(0);
        const messages = await window.locator('.message-item').allInnerTexts();
        const positions = ['queue-first', 'queue-second-edited', 'queue-fourth'].map(instruction => messages.findIndex(content => content.includes(`FAKE[${sessionId}] ${instruction}`)));
        expect(positions.every(position => position >= 0)).toBe(true);
        expect(positions).toEqual([...positions].sort((left, right) => left - right));
        const longTasks = await window.evaluate(() => { (window as any).__queueEditObserver?.disconnect();
            return (window as any).__queueEditLongTasks as number[];
        });
        expect(Math.max(0, ...longTasks)).toBeLessThan(500);
    } finally { await launched?.app.close().catch(() => undefined);
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron 两会话由不同 worker 并行执行，消息 TODO 与事件严格隔离', async () => { test.setTimeout(120000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-session-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-session-user-'));
    await writeFile(path.join(workspace, 'shared-marker.txt'), 'shared-workspace-must-survive\n', 'utf8');
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 1200);
        const { app, window } = launched;
        const select = window.getByTestId('session-select');
        const firstId = await select.inputValue();
        await window.evaluate(() => { (window as any).__agentSessionLongTasks = [];
            const observer = new PerformanceObserver(list => { for (const entry of list.getEntries())
                    (window as any).__agentSessionLongTasks.push(entry.duration);
            });
            observer.observe({ entryTypes: ['longtask'] });
            (window as any).__agentSessionLongTaskObserver = observer;
        });
        const startedAt = Date.now();
        await send(window, 'parallel-task-a');
        await window.getByTestId('new-session-button').click();
        await expect(select).not.toHaveValue(firstId);
        const secondId = await select.inputValue();
        await send(window, 'parallel-task-b');
        await expect.poll(async () => app.evaluate(({ app: electronApp }, ids) => (electronApp.getAppMetrics().filter(metric => (metric.type === 'Utility' && (metric.name === `agent-${ids[0]}` || metric.name === `agent-${ids[1]}`))).map(metric => ({ name: metric.name, pid: metric.pid }))), [firstId, secondId]), { timeout: 15000 }).toHaveLength(2);
        await expect(window.getByText(`TODO[${secondId}]`, { exact: true })).toBeVisible();
        await expect(window.getByText(`TODO[${firstId}]`, { exact: true })).toHaveCount(0);
        await expect(window.getByText(`FAKE[${secondId}] parallel-task-b`, { exact: true })).toBeVisible({ timeout: 20000 });
        const parallelWallMs = Date.now() - startedAt;
        const workerMetrics = await app.evaluate(({ app: electronApp }, ids) => (electronApp.getAppMetrics().filter(metric => (metric.type === 'Utility' && (metric.name === `agent-${ids[0]}` || metric.name === `agent-${ids[1]}`))).map(metric => ({ name: metric.name, pid: metric.pid }))), [firstId, secondId]);
        expect(new Set(workerMetrics.map(metric => metric.pid)).size).toBe(2);
        expect(workerMetrics.some(metric => metric.pid === app.process().pid)).toBe(false);
        await select.selectOption(firstId);
        await expect(window.getByText(`FAKE[${firstId}] parallel-task-a`, { exact: true })).toBeVisible();
        await expect(window.getByText(`TODO[${firstId}]`, { exact: true })).toBeVisible();
        await expect(window.getByText(`FAKE[${secondId}] parallel-task-b`, { exact: true })).toHaveCount(0);
        await expect(window.getByText(`TODO[${secondId}]`, { exact: true })).toHaveCount(0);
        for (const [sessionId, instruction] of [[firstId, 'parallel-task-a'], [secondId, 'parallel-task-b']] as const) {
            const replay = await window.evaluate(async ({ sessionId }) => { const api = (window as any).electronAPI;
                const listed = await api.listAgentEventStreams({ sessionId });
                if (!listed.success || listed.streams.length !== 1)
                    throw new Error(listed.error || 'Expected exactly one stream');
                const read = await api.readAgentStreamEvents({ sessionId, streamId: listed.streams[0].streamId, limit: 2000 });
                if (!read.success)
                    throw new Error(read.error || 'Failed to read stream');
                return read.entries.map((entry: any) => entry.event);
            }, { sessionId });
            const text = replay.filter((event: any) => event.type === 'text').map((event: any) => event.content).join('');
            expect(text).toContain(`FAKE[${sessionId}] ${instruction}`);
            expect(text).not.toContain(sessionId === firstId ? 'parallel-task-b' : 'parallel-task-a');
            expect(replay.map((event: any) => event.seq)).toEqual(replay.map((_: any, index: number) => index + 1));
        }
        const longTasks = await window.evaluate(() => { (window as any).__agentSessionLongTaskObserver?.disconnect();
            return (window as any).__agentSessionLongTasks as number[];
        });
        test.info().annotations.push({ type: 'parallel-wall-ms', description: String(parallelWallMs) }, { type: 'worker-pids', description: JSON.stringify(workerMetrics) }, { type: 'renderer-long-tasks-ms', description: JSON.stringify(longTasks) });
        expect(parallelWallMs).toBeLessThan(15000);
        expect(Math.max(0, ...longTasks)).toBeLessThan(500);
        await window.screenshot({ path: test.info().outputPath('agent-two-real-workers.png') });
    } finally { if (launched)
            await launched.app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron 10 会话并发执行，前后台切换不中断且事件严格隔离', async () => { test.setTimeout(180000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-session-ten-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-session-ten-user-'));
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 350, 8);
        const { app, window } = launched;
        const select = window.getByTestId('session-select');
        const ids: string[] = [await select.inputValue()];
        await window.evaluate(() => { (window as any).__tenSessionLongTasks = [];
            const observer = new PerformanceObserver(list => { for (const entry of list.getEntries())
                    (window as any).__tenSessionLongTasks.push(entry.duration);
            });
            observer.observe({ entryTypes: ['longtask'] });
            (window as any).__tenSessionLongTaskObserver = observer;
        });
        const startedAt = Date.now();
        for (let index = 0; index < 10; index += 1) { if (index > 0) {
                await window.getByTestId('new-session-button').click();
                await expect(select.locator('option')).toHaveCount(index + 1);
                ids.push(await select.inputValue());
            }
            await send(window, `parallel-task-${index}`);
            await expect(window.getByText(`FAKE[${ids[index]}] parallel-task-${index}`, { exact: false })).toBeVisible({ timeout: 15000 });
        }
        const workerMetrics = await app.evaluate(({ app: electronApp }) => (electronApp.getAppMetrics().filter(metric => metric.type === 'Utility' && metric.name.startsWith('agent-'))
            .map(metric => ({ name: metric.name, pid: metric.pid, privateKB: (metric.memory as any)?.privateBytes }))));
        expect(workerMetrics).toHaveLength(10);
        expect(new Set(workerMetrics.map(metric => metric.pid)).size).toBe(10);
        expect(workerMetrics.some(metric => metric.pid === app.process().pid)).toBe(false);
        expect(new Set(workerMetrics.map(metric => metric.name))).toEqual(new Set(ids.map(id => `agent-${id}`)));
        // 所有 worker 仍在分阶段产出时频繁切换；后台订阅不得被取消。
        for (let round = 0; round < 3; round += 1) { for (const id of ids) { await select.selectOption(id);
                await expect(window.getByText(`TODO[${id}]`, { exact: true })).toBeVisible();
            }
        }
        const tenthId = ids[9];
        await select.selectOption(tenthId);
        await expect(window.getByText(' [step:8/8]', { exact: false })).toBeVisible({ timeout: 30000 });
        const parallelWallMs = Date.now() - startedAt;
        for (let index = 0; index < ids.length; index += 1) { const id = ids[index];
            await select.selectOption(id);
            const response = window.getByText(`FAKE[${id}] parallel-task-${index}`, { exact: false });
            await expect(response).toHaveCount(1);
            await expect(response).toContainText('[step:8/8]');
            await expect(window.getByText(`TODO[${id}]`, { exact: true })).toBeVisible();
            const replay = await window.evaluate(async ({ sessionId }) => { const api = (window as any).electronAPI;
                const listed = await api.listAgentEventStreams({ sessionId });
                if (!listed.success || listed.streams.length !== 1)
                    throw new Error(listed.error || 'Expected one stream');
                const read = await api.readAgentStreamEvents({ sessionId, streamId: listed.streams[0].streamId, limit: 2000 });
                if (!read.success)
                    throw new Error(read.error || 'Failed to read stream');
                return read.entries.map((entry: any) => entry.event);
            }, { sessionId: id });
            expect(replay.map((event: any) => event.seq)).toEqual(replay.map((_: any, seq: number) => seq + 1));
            expect(replay.filter((event: any) => event.type === 'done')).toHaveLength(1);
            const text = replay.filter((event: any) => event.type === 'text').map((event: any) => event.content).join('');
            expect(text).toBe(`FAKE[${id}] parallel-task-${index}` + Array.from({ length: 7 }, (_, step) => ` [step:${step + 2}/8]`).join(''));
        }
        const longTasks = await window.evaluate(() => { (window as any).__tenSessionLongTaskObserver?.disconnect();
            return (window as any).__tenSessionLongTasks as number[];
        });
        test.info().annotations.push({ type: 'ten-session-wall-ms', description: String(parallelWallMs) }, { type: 'ten-worker-metrics', description: JSON.stringify(workerMetrics) }, { type: 'ten-renderer-long-tasks-ms', description: JSON.stringify(longTasks) });
        expect(Math.max(0, ...longTasks)).toBeLessThan(500);
        await window.screenshot({ path: test.info().outputPath('agent-ten-real-workers.png') });
    } finally { if (launched)
            await launched.app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron 工作区 A-B-A 后台 worker 与前端事件都持续不中断', async () => { test.setTimeout(120000);
    const workspaceA = await mkdtemp(path.join(os.tmpdir(), 'agent-session-workspace-a-'));
    const workspaceB = await mkdtemp(path.join(os.tmpdir(), 'agent-session-workspace-b-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-session-cross-user-'));
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspaceA, 350, 10);
        const { app, window } = launched;
        const select = window.getByTestId('session-select');
        const sessionA = await select.inputValue();
        await send(window, 'cross-workspace-task');
        await expect(window.getByText(`FAKE[${sessionA}] cross-workspace-task`, { exact: false })).toBeVisible();
        await window.getByTestId('switch-workspace-btn').click();
        await window.getByRole('button', { name: '确定', exact: true }).click();
        await window.getByPlaceholder(String.raw `例如: D:\my-project`).fill(workspaceB);
        await window.getByPlaceholder(String.raw `例如: D:\my-project`).press('Enter');
        await expect.poll(() => window.evaluate(() => new URLSearchParams(location.search).get('root'))).toBe(workspaceB);
        await expect(select).toBeVisible({ timeout: 30000 });
        await expect(select).not.toHaveValue(sessionA);
        await window.getByTestId('switch-workspace-btn').click();
        await window.getByRole('button', { name: '确定', exact: true }).click();
        await window.getByPlaceholder(String.raw `例如: D:\my-project`).fill(workspaceA);
        await window.getByPlaceholder(String.raw `例如: D:\my-project`).press('Enter');
        await expect.poll(() => window.evaluate(() => new URLSearchParams(location.search).get('root'))).toBe(workspaceA);
        await expect(select).toHaveValue(sessionA, { timeout: 30000 });
        const response = window.getByText(`FAKE[${sessionA}] cross-workspace-task`, { exact: false });
        await expect(response).toHaveCount(1);
        await expect(response).toContainText('[step:10/10]', { timeout: 30000 });
        const workerMetrics = await app.evaluate(({ app: electronApp }, id) => (electronApp.getAppMetrics().filter(metric => metric.type === 'Utility' && metric.name === `agent-${id}`)
            .map(metric => metric.pid)), sessionA);
        expect(workerMetrics).toHaveLength(1);
    } finally { if (launched)
            await launched.app.close();
        await rm(workspaceA, { recursive: true, force: true });
        await rm(workspaceB, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron renderer 重载后按 seq 重放后台流，正文无丢失无重复', async () => { test.setTimeout(120000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-session-reload-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-session-reload-user-'));
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 300, 10);
        const { app, window } = launched;
        const select = window.getByTestId('session-select');
        const sessionId = await select.inputValue();
        await send(window, 'reload-reattach-task');
        await expect(window.getByText(`FAKE[${sessionId}] reload-reattach-task`, { exact: false })).toBeVisible();
        await window.reload();
        await expect(select).toBeVisible({ timeout: 30000 });
        await expect(select).toHaveValue(sessionId);
        const response = window.getByText(`FAKE[${sessionId}] reload-reattach-task`, { exact: false });
        await expect(response).toHaveCount(1, { timeout: 30000 });
        await expect(response).toContainText('[step:10/10]', { timeout: 30000 });
        await expect(window.getByText(`TODO[${sessionId}]`, { exact: true })).toBeVisible();
        const replay = await window.evaluate(async ({ sessionId }) => { const api = (window as any).electronAPI;
            const listed = await api.listAgentEventStreams({ sessionId });
            if (!listed.success || listed.streams.length !== 1)
                throw new Error(listed.error || 'Expected one stream');
            const read = await api.readAgentStreamEvents({ sessionId, streamId: listed.streams[0].streamId, limit: 2000 });
            if (!read.success)
                throw new Error(read.error || 'Failed to read stream');
            return read;
        }, { sessionId });
        expect(replay.entries.map((entry: any) => entry.seq)).toEqual(replay.entries.map((_: any, index: number) => index + 1));
        expect(replay.terminal).toBe(true);
        expect(replay.entries.filter((entry: any) => entry.event.type === 'done')).toHaveLength(1);
        expect(replay.entries.filter((entry: any) => entry.event.type === 'text').map((entry: any) => entry.event.content).join(''))
            .toBe(`FAKE[${sessionId}] reload-reattach-task` + Array.from({ length: 9 }, (_, index) => ` [step:${index + 2}/10]`).join(''));
    } finally { if (launched)
            await launched.app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron 第 101 个会话淘汰最旧前后端数据并保留共享工作区', async () => { test.setTimeout(180000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-session-cap-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-session-cap-user-'));
    const marker = path.join(workspace, 'shared-marker.txt');
    await writeFile(marker, 'do-not-delete\n', 'utf8');
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 10);
        const { app, window } = launched;
        const select = window.getByTestId('session-select');
        const oldestId = await select.inputValue();
        const oldestDir = await sessionDir(userDataDir, oldestId);
        const seedStartedAt = Date.now();
        await window.evaluate(async () => { const api = (window as any).electronAPI;
            const userId = (window as any).__ELECTRON_USER_ID__ || localStorage.getItem('DEEPSEEK_IDE_USER_ID');
            if (!userId)
                throw new Error('Cannot resolve E2E userId');
            const root = new URLSearchParams(window.location.search).get('root')!;
            for (let index = 0; index < 99; index += 1) { const response = await api.createAgentSession({ userId, root,
                    title: `seed-${index}`,
                    sessionId: `seed-${index}-${Date.now()}`,
                });
                if (!response.success)
                    throw new Error(response.error || 'seed failed');
            }
        });
        const seedMs = Date.now() - seedStartedAt;
        await window.reload();
        await expect(select).toBeVisible({ timeout: 30000 });
        await expect(select.locator('option')).toHaveCount(100, { timeout: 30000 });
        await window.getByTestId('new-session-button').click();
        await expect(select.locator('option')).toHaveCount(100, { timeout: 30000 });
        await expect(select.locator(`option[value="${oldestId}"]`)).toHaveCount(0);
        await expect.poll(async () => { try { await stat(oldestDir);
                return true;
            } catch { return false;
            }
        }).toBe(false);
        expect(await readFile(marker, 'utf8')).toBe('do-not-delete\n');
        test.info().annotations.push({ type: 'seed-99-sessions-ms', description: String(seedMs) });
        expect(seedMs).toBeLessThan(60000);
    } finally { if (launched)
            await launched.app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron 20 并发完成后自动回收内存，重启 worker 保持上下文', async () => { test.setTimeout(240000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-session-twenty-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-session-twenty-user-'));
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 20, 2, {
            AGENT_SESSION_IDLE_TIMEOUT_MS: process.env.AGENT_SESSION_IDLE_TIMEOUT_MS || '60000', });
        const { app, window } = launched;
        const select = window.getByTestId('session-select');
        const ids: string[] = [await select.inputValue()];
        const startedAt = Date.now();
        for (let index = 0; index < 20; index += 1) { if (index > 0) {
                await window.getByTestId('new-session-button').click();
                await expect(select.locator('option')).toHaveCount(index + 1);
                ids.push(await select.inputValue());
            }
            await send(window, `recycle-task-${index}`);
            await expect(window.getByText(`FAKE[${ids[index]}] recycle-task-${index}`, { exact: false })).toBeVisible({ timeout: 20000 });
        }
        const readWorkers = () => app.evaluate(({ app: electronApp }) => (electronApp.getAppMetrics().filter(metric => metric.type === 'Utility' && metric.name.startsWith('agent-'))
            .map(metric => ({ name: metric.name, pid: metric.pid, privateKB: (metric.memory as any)?.privateBytes || 0 }))));
        const activeWorkers = await readWorkers();
        expect(activeWorkers).toHaveLength(20);
        expect(new Set(activeWorkers.map(metric => metric.pid)).size).toBe(20);
        const activePrivateKB = activeWorkers.reduce((sum, metric) => sum + metric.privateKB, 0);
        await expect.poll(readWorkers, { timeout: 90000 }).toHaveLength(0);
        const recycleWallMs = Date.now() - startedAt;
        const remainingWorkers = await readWorkers();
        const remainingPrivateKB = remainingWorkers.reduce((sum, metric) => sum + metric.privateKB, 0);
        await select.selectOption(ids[0]);
        const firstDir = await sessionDir(userDataDir, ids[0]);
        const historyBeforeRecycle = await readFile(path.join(firstDir, 'chat-history', 'history.json'), 'utf8').catch(error => `read-error:${String(error)}`);
        test.info().annotations.push({ type: 'twenty-history-after-recycle',
            description: historyBeforeRecycle.slice(0, 2000), });
        await send(window, 'after-idle-recycle');
        try {
            await expect(window.getByText(`FAKE[${ids[0]}] after-idle-recycle [restored:2] [step:2/2]`, { exact: true })).toBeVisible({ timeout: 30000 });
        } finally { const finalStreams = await window.evaluate(async (sessionId) => {
                const api = (window as any).electronAPI;
                const listed = await api.listAgentEventStreams({ sessionId });
                const latest = [...(listed.streams || [])].sort((left, right) => (left.updatedAt || 0) - (right.updatedAt || 0)).at(-1);
                const replay = latest ? await api.readAgentStreamEvents({ sessionId, streamId: latest.streamId, limit: 100 }) : null;
                return { listed, replay };
            }, ids[0]);
            test.info().annotations.push({ type: 'twenty-after-recycle-final-streams', description: JSON.stringify(finalStreams) }, { type: 'twenty-after-recycle-final-workers', description: JSON.stringify(await readWorkers()) });
        }
        await expect.poll(readWorkers, { timeout: 15000 }).toHaveLength(1);
        const restartedWorkers = await readWorkers();
        expect(restartedWorkers[0].name).toBe(`agent-${ids[0]}`);
        expect(restartedWorkers[0].pid).not.toBe(activeWorkers[0].pid);
        test.info().annotations.push({ type: 'twenty-session-recycle-wall-ms', description: String(recycleWallMs) }, { type: 'twenty-active-private-kb', description: String(activePrivateKB) }, { type: 'twenty-reclaimed-private-kb', description: String(remainingPrivateKB) }, { type: 'twenty-restarted-worker', description: JSON.stringify(restartedWorkers) });
        expect(activePrivateKB).toBeGreaterThan(0);
        expect(remainingPrivateKB).toBe(0);
    } finally { if (launched)
            await launched.app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron 2000 事件长流重载后分页重放无丢失无重复', async () => { test.setTimeout(240000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-session-long-stream-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-session-long-stream-user-'));
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 0, 2000);
        const { window } = launched;
        const select = window.getByTestId('session-select');
        const sessionId = await select.inputValue();
        await window.addInitScript(() => { (window as any).__AGENT_REPLAY_DIAGNOSTICS__ = true;
            (window as any).__longStreamLongTasks = [];
            const observer = new PerformanceObserver(list => { for (const entry of list.getEntries())
                    (window as any).__longStreamLongTasks.push(entry.duration);
            });
            observer.observe({ entryTypes: ['longtask'] });
            (window as any).__longStreamLongTaskObserver = observer;
        });
        await send(window, 'long-stream-task');
        const response = window.getByText(`FAKE[${sessionId}] long-stream-task`, { exact: false });
        await expect(response).toBeVisible();
        // Measure replay of a complete persisted snapshot, not the fake worker's 2000 timer-driven
        // production steps. Active-stream handoff remains covered by the reload and unit tests above.
        await expect(response).toContainText('[step:2000/2000]', { timeout: 60000 });
        await window.evaluate(async (sessionId) => {
            // Simulate a renderer crash after the backend persisted done but before the final
            // IndexedDB snapshot was marked final. This forces terminal-stream event replay.
            const database = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('DeepSeekIDEAgentDB');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            const transaction = database.transaction('chatHistory', 'readwrite');
            const index = transaction.objectStore('chatHistory').index('sessionId');
            await new Promise<void>((resolve, reject) => {
                const request = index.openCursor(IDBKeyRange.only(sessionId));
                request.onsuccess = () => { const cursor = request.result;
                    if (!cursor) { resolve();
                        return;
                    }
                    if (cursor.value.role === 'assistant')
                        cursor.update({ ...cursor.value, isFinal: false });
                    cursor.continue();
                };
                request.onerror = () => reject(request.error);
            });
            await new Promise<void>((resolve, reject) => { transaction.oncomplete = () => resolve();
                transaction.onerror = () => reject(transaction.error);
                transaction.onabort = () => reject(transaction.error);
            });
            database.close();
            performance.clearMeasures();
            (window as any).__longStreamLongTasks = [];
        }, sessionId);
        const reloadStartedAt = Date.now();
        await window.reload();
        await expect(select).toBeVisible({ timeout: 30000 });
        await expect(select).toHaveValue(sessionId);
        await expect(response).toHaveCount(1, { timeout: 60000 });
        await expect(response).toContainText('[step:2000/2000]', { timeout: 60000 });
        const reloadWallMs = Date.now() - reloadStartedAt;
        const replay = await window.evaluate(async ({ sessionId }) => { const api = (window as any).electronAPI;
            const listed = await api.listAgentEventStreams({ sessionId });
            if (!listed.success || listed.streams.length !== 1)
                throw new Error(listed.error || 'Expected one stream');
            const streamId = listed.streams[0].streamId;
            const first = await api.readAgentStreamEvents({ sessionId, streamId, limit: 2000 });
            const second = await api.readAgentStreamEvents({ sessionId, streamId, afterSeq: first.entries.at(-1)?.seq || 0, limit: 2000 });
            if (!first.success || !second.success)
                throw new Error(first.error || second.error || 'Replay read failed');
            return { entries: [...first.entries, ...second.entries], hasMore: [first.hasMore, second.hasMore] };
        }, { sessionId });
        expect(replay.hasMore).toEqual([true, false]);
        expect(replay.entries).toHaveLength(2003);
        expect(replay.entries.map((entry: any) => entry.seq)).toEqual(replay.entries.map((_: any, index: number) => index + 1));
        expect(replay.entries.filter((entry: any) => entry.event.type === 'done')).toHaveLength(1);
        const expectedText = `FAKE[${sessionId}] long-stream-task` + Array.from({ length: 1999 }, (_, index) => ` [step:${index + 2}/2000]`).join('');
        expect(replay.entries.filter((entry: any) => entry.event.type === 'text').map((entry: any) => entry.event.content).join('')).toBe(expectedText);
        const { longTasks, stageTimings } = await window.evaluate(() => {
            (window as any).__longStreamLongTaskObserver?.disconnect();
            return { longTasks: (window as any).__longStreamLongTasks as number[],
                stageTimings: performance.getEntriesByType('measure')
                    .filter(entry => entry.name.startsWith('agent.'))
                    .map(entry => ({ name: entry.name, durationMs: entry.duration })), };
        });
        test.info().annotations.push({ type: 'long-stream-reload-wall-ms', description: String(reloadWallMs) }, { type: 'long-stream-renderer-long-tasks-ms', description: JSON.stringify(longTasks) }, { type: 'long-stream-stage-timings', description: JSON.stringify(stageTimings) });
        expect(reloadWallMs).toBeLessThan(10000);
        expect(Math.max(0, ...longTasks)).toBeLessThan(1000);
    } finally { if (launched)
            await launched.app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
test('真实 Electron 活跃最旧会话被第 101 次创建淘汰且其他会话不受影响', async () => { test.setTimeout(240000);
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'agent-session-active-evict-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-session-active-evict-user-'));
    let launched: Launched | undefined;
    try { launched = await launch(userDataDir, workspace, 150, 20, { AGENT_SESSION_IDLE_TIMEOUT_MS: '0' });
        const { app, window } = launched;
        const select = window.getByTestId('session-select');
        const oldestId = await select.inputValue();
        await send(window, 'active-eviction-task');
        await expect(window.getByText(`FAKE[${oldestId}] active-eviction-task`, { exact: false })).toBeVisible();
        const oldestDir = await sessionDir(userDataDir, oldestId);
        await window.evaluate(async () => { const api = (window as any).electronAPI;
            const userId = (window as any).__ELECTRON_USER_ID__ || localStorage.getItem('DEEPSEEK_IDE_USER_ID');
            const root = new URLSearchParams(location.search).get('root')!;
            for (let index = 0; index < 99; index += 1) {
                const response = await api.createAgentSession({ userId, root, title: `active-seed-${index}` });
                if (!response.success)
                    throw new Error(response.error || 'Seed failed');
            }
        });
        const createResult = await window.evaluate(async () => { const api = (window as any).electronAPI;
            const userId = (window as any).__ELECTRON_USER_ID__ || localStorage.getItem('DEEPSEEK_IDE_USER_ID');
            const root = new URLSearchParams(location.search).get('root')!;
            return api.createAgentSession({ userId, root, title: 'active-eviction-survivor' });
        });
        expect(createResult, JSON.stringify(createResult)).toMatchObject({ success: true });
        const newId = createResult.session.sessionId;
        await window.reload();
        await expect(select).toBeVisible({ timeout: 30000 });
        await expect(select.locator('option')).toHaveCount(100, { timeout: 30000 });
        await select.selectOption(newId);
        expect(newId).not.toBe(oldestId);
        await expect(select.locator(`option[value="${oldestId}"]`)).toHaveCount(0);
        await expect.poll(async () => app.evaluate(({ app: electronApp }, id) => (electronApp.getAppMetrics().filter(metric => metric.type === 'Utility' && metric.name === `agent-${id}`).length), oldestId), { timeout: 20000 }).toBe(0);
        await expect.poll(async () => { try { await stat(oldestDir);
                return true;
            } catch { return false;
            }
        }, { timeout: 20000 }).toBe(false);
        await send(window, 'survivor-after-eviction');
        await expect(window.getByText(`FAKE[${newId}] survivor-after-eviction`, { exact: false })).toBeVisible({ timeout: 20000 });
    } finally { if (launched)
            await launched.app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
