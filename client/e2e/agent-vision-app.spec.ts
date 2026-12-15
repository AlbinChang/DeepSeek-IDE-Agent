import { expect, test, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtemp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
const here = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(here, '../../electron');
const rendererIndex = path.resolve(here, '../dist/index.html');
async function launch(userDataDir: string, workspace: string, fakeVision: boolean): Promise<{ app: ElectronApplication;
    window: Page;
}> {
    const rendererUrl = `${pathToFileURL(rendererIndex).href}?root=${encodeURIComponent(workspace)}`;
    const app = await electron.launch({
        args: ['.', `--user-data-dir=${userDataDir}`],
        cwd: electronRoot, env: { ...process.env, NODE_ENV: 'production', ELECTRON_E2E_URL: rendererUrl,
            AGENT_E2E_FAKE_WORKER: '1', AGENT_E2E_FAKE_VISION: fakeVision ? '1' : '0', AGENT_E2E_WORKER_DELAY_MS: '0',
            AGENT_E2E_WORKER_STEPS: '1', }, });
    const window = await app.firstWindow();
    const select = window.getByTestId('session-select');
    await expect(select).toBeVisible({ timeout: 30000 });
    await expect(select).not.toHaveValue('');
    return { app, window };
}
async function sessionDir(userDataDir: string, sessionId: string): Promise<string> {
    const usersDir = path.join(userDataDir, 'agent-sessions', 'users');
    for (const user of await readdir(usersDir, { withFileTypes: true })) { if (!user.isDirectory())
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
test('真实 Electron 单截图重复粘贴去重、悬浮预览与删除', async () => { test.setTimeout(60000);
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-vision-dedupe-e2e-'));
    const workspace = path.join(tempRoot, 'workspace');
    const userDataDir = path.join(tempRoot, 'user-data');
    await mkdir(workspace, { recursive: true });
    let app: ElectronApplication | undefined;
    try { const imagePath = path.join(tempRoot, 'image.png');
        await sharp({ create: { width: 640, height: 360, channels: 3, background: { r: 30, g: 120, b: 200 } },
        }).png().toFile(imagePath);
        ({ app } = await launch(userDataDir, workspace, false));
        const window = await app.firstWindow();
        await window.getByTestId('vision-toggle').click();
        const base64 = (await readFile(imagePath)).toString('base64');
        const paste = () => window.getByTestId('agent-chat-input').evaluate((element, encoded) => {
            const binary = atob(encoded);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1)
                bytes[index] = binary.charCodeAt(index);
            const transfer = new DataTransfer();
            transfer.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
            element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true,
                cancelable: true, }));
        }, base64);
        // 连续派发两次，覆盖真实浏览器重复事件和暂存排队。
        await paste();
        await paste();
        await expect(window.getByTestId('vision-attachment')).toHaveCount(1, { timeout: 30000 });
        const chip = window.getByTestId('vision-attachment');
        await chip.hover();
        const preview = window.getByTestId('vision-attachment-preview');
        await expect(preview).toBeVisible();
        const image = window.getByTestId('vision-attachment-preview-image');
        await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(640);
        await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalHeight)).toBe(360);
        await window.getByTestId('agent-chat-input').hover();
        await expect(preview).toHaveCount(0);
        await window.getByRole('button', { name: '移除图片 image.png' }).click();
        await expect(window.getByTestId('vision-attachment')).toHaveCount(0);
    } finally { if (app)
            await app.close();
        await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
test('真实 Electron 20 图粘贴、独立转换 worker 与路径引用全链路', async () => { test.setTimeout(120000);
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-vision-e2e-'));
    const workspace = path.join(tempRoot, 'workspace');
    const sourceDir = path.join(tempRoot, 'sources');
    const userDataDir = path.join(tempRoot, 'user-data');
    await mkdir(workspace, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    let app: ElectronApplication | undefined;
    try { const imagePaths: string[] = [];
        for (let index = 0; index < 20; index += 1) {
            const filePath = path.join(sourceDir, `paste-${String(index + 1).padStart(2, '0')}.jpg`);
            await sharp({ create: { width: 320, height: 240, channels: 3,
                    background: { r: 20 + index * 8, g: 90, b: 180 }, }, }).jpeg({ quality: 82 }).toFile(filePath);
            imagePaths.push(filePath);
        }
        const referencePath = path.join(workspace, 'reference.png');
        await sharp({ create: { width: 200, height: 200, channels: 3, background: { r: 160, g: 40, b: 80 } },
        }).png().toFile(referencePath);
        ({ app } = await launch(userDataDir, workspace, true));
        const window = (await app.firstWindow());
        const select = window.getByTestId('session-select');
        const sessionId = await select.inputValue();
        const toggle = window.getByTestId('vision-toggle');
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        const images = await Promise.all(imagePaths.map(async (filePath) => ({ name: path.basename(filePath),
            base64: (await readFile(filePath)).toString('base64'), })));
        await window.getByTestId('agent-chat-input').evaluate((element, pasted) => {
            const transfer = new DataTransfer();
            for (const image of pasted) { const binary = atob(image.base64);
                const bytes = new Uint8Array(binary.length);
                for (let index = 0; index < binary.length; index += 1)
                    bytes[index] = binary.charCodeAt(index);
                transfer.items.add(new File([bytes], image.name, { type: 'image/jpeg' }));
            }
            element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true,
                cancelable: true, }));
        }, images);
        await expect(window.getByTestId('vision-attachment')).toHaveCount(20, { timeout: 30000 });
        const input = window.getByTestId('agent-chat-input');
        await input.fill('请分析这批图片');
        const startedAt = Date.now();
        await window.getByTitle('发送消息').click();
        await expect(window.getByText(/\[vision:20\/20\]/)).toBeVisible({ timeout: 30000 });
        const wallMs = Date.now() - startedAt;
        await expect(window.getByTestId('vision-attachment')).toHaveCount(0);
        expect(await window.locator('body').textContent()).not.toContain('data:image');
        const firstRun = await window.evaluate(async (id) => { const api = (window as any).electronAPI;
            const listed = await api.listAgentEventStreams({ sessionId: id });
            const events: any[] = [];
            for (const stream of listed.streams || []) {
                const replay = await api.readAgentStreamEvents({ sessionId: id, streamId: stream.streamId, limit: 100 });
                events.push(...(replay.entries || []).map((entry: any) => entry.event));
            }
            return events;
        }, sessionId);
        const visionEvent = firstRun.find((event) => event.method === 'vision/batch');
        expect(visionEvent).toBeDefined();
        expect(visionEvent.params).toMatchObject({ imageCount: 20, sliceCount: 20, blockCount: 20, allDataUrls: true,
        });
        expect(visionEvent.params.imageWorkerPid).toBeGreaterThan(0);
        expect(visionEvent.params.imageWorkerPid).not.toBe(visionEvent.params.agentPid);
        expect(visionEvent.params.totalBase64Bytes).toBeLessThan(48 * 1024 * 1024);
        expect(JSON.stringify(firstRun)).not.toContain('data:image');
        const dir = await sessionDir(userDataDir, sessionId);
        expect((await readdir(path.join(dir, 'images', 'inbox')))).toHaveLength(20);
        expect((await readdir(path.join(dir, 'images', 'converted')))).toHaveLength(20);
        await input.fill(`请继续分析 ${referencePath}`);
        await window.getByTitle('发送消息').click();
        await expect(window.getByText(/\[vision:1\/1\]/)).toBeVisible({ timeout: 30000 });
        expect((await readdir(path.join(dir, 'images', 'converted')))).toHaveLength(21);
        test.info().annotations.push({ type: 'vision-20-wall-ms', description: String(wallMs) }, { type: 'vision-20-batch', description: JSON.stringify(visionEvent.params) });
    } finally { if (app)
            await app.close();
        await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
test('真实 Electron 模型列表左对齐，窄 Composer 思考强度折叠为纵向菜单', async () => { test.setTimeout(60000);
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-chat-layout-e2e-'));
    const workspace = path.join(tempRoot, 'workspace');
    const userDataDir = path.join(tempRoot, 'user-data');
    await mkdir(workspace, { recursive: true });
    let app: ElectronApplication | undefined;
    try { ({ app } = await launch(userDataDir, workspace, false));
        const window = await app.firstWindow();
        const input = window.getByTestId('agent-chat-input');
        await expect(input).toBeVisible();
        const wide = await window.evaluate(() => {
            const composer = document.querySelector<HTMLElement>('.agent-composer');
            const inputFrame = document.querySelector<HTMLElement>('[data-testid="agent-chat-input"]')?.parentElement;
            const toolbar = document.querySelector<HTMLElement>('[data-testid="agent-chat-toolbar"]');
            const inline = document.querySelector<HTMLElement>('[data-testid="agent-thinking-inline"]');
            const collapse = document.querySelector<HTMLElement>('[data-testid="agent-thinking-collapse"]');
            const provider = document.querySelector<HTMLElement>('[data-testid="agent-provider-selector"]');
            if (!composer || !inputFrame || !toolbar || !inline || !collapse || !provider)
                throw new Error('composer layout nodes missing');
            const inputRect = inputFrame.getBoundingClientRect();
            const toolbarRect = toolbar.getBoundingClientRect();
            const providerRect = provider.getBoundingClientRect();
            return { providerClassName: provider.className, inputLeft: inputRect.left, toolbarLeft: toolbarRect.left,
                providerLeft: providerRect.left, providerRight: providerRect.right, frameRight: inputRect.right,
                inlineDisplay: getComputedStyle(inline).display, collapseDisplay: getComputedStyle(collapse).display, };
        });
        // 工具条与输入框左边界重合；模型选择器不再用 ml-auto 贴右。
        expect(wide.providerClassName).not.toContain('ml-auto');
        expect(wide.toolbarLeft).toBeGreaterThanOrEqual(wide.inputLeft - 0.5);
        expect(wide.toolbarLeft).toBeLessThanOrEqual(wide.inputLeft + 0.5);
        expect(wide.providerLeft).toBeGreaterThan(wide.toolbarLeft);
        expect(wide.providerRight).toBeLessThan(wide.frameRight);
        // 在 Chromium 中把 Composer 实际宽度调窄，验证容器查询而非窗口媒体查询。
        await window.evaluate(() => { const composer = document.querySelector<HTMLElement>('.agent-composer');
            if (!composer)
                throw new Error('composer missing');
            composer.style.width = '500px';
        });
        await expect.poll(async () => window.evaluate(() => {
            const inline = document.querySelector<HTMLElement>('[data-testid="agent-thinking-inline"]');
            const collapse = document.querySelector<HTMLElement>('[data-testid="agent-thinking-collapse"]');
            if (!inline || !collapse)
                throw new Error('thinking nodes missing');
            return `${getComputedStyle(inline).display}/${getComputedStyle(collapse).display}`;
        })).toBe('none/flex');
        const trigger = window.getByTestId('agent-thinking-compact-toggle');
        await expect(trigger).toBeVisible();
        await trigger.click();
        const menu = window.getByTestId('agent-thinking-menu');
        await expect(menu).toBeVisible();
        await expect(menu.locator('.flex-col')).toHaveCSS('flex-direction', 'column');
        await window.getByTestId('agent-thinking-menu-low').click();
        await expect(trigger).toContainText('Low');
        await expect(menu).toHaveCount(0);
        const layoutSessionId = await window.getByTestId('session-select').inputValue();
        expect(await window.evaluate((sessionId) => {
            const raw = window.localStorage.getItem(`agent-session-controls:${sessionId}`);
            return raw ? JSON.parse(raw).reasoningEffort : null;
        }, layoutSessionId)).toBe('low');
        expect(await window.evaluate(() => window.localStorage.getItem('reasoning_effort'))).toBeNull();
    } finally { if (app)
            await app.close();
        await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
test('真实 Electron A/B 会话控件随 sessionId 隔离并恢复', async () => { test.setTimeout(60000);
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-session-controls-e2e-'));
    const workspace = path.join(tempRoot, 'workspace');
    const userDataDir = path.join(tempRoot, 'user-data');
    await mkdir(workspace, { recursive: true });
    let app: ElectronApplication | undefined;
    try { ({ app } = await launch(userDataDir, workspace, false));
        const window = await app.firstWindow();
        const select = window.getByTestId('session-select');
        const sessionA = await select.inputValue();
        // A：视觉开启、思考 Low。
        const visionA = window.getByTestId('vision-toggle');
        await expect(visionA).toHaveAttribute('aria-pressed', 'false');
        await visionA.click();
        await expect(visionA).toHaveAttribute('aria-pressed', 'true');
        await window.getByTestId('agent-thinking-inline-low').click();
        await expect(window.getByTestId('agent-thinking-inline-low')).toHaveClass(/bg-amber-600\/80/);
        // B：新会话使用自己的默认值，不继承 A 的控件变更。
        await window.getByTestId('new-session-button').click();
        await expect.poll(() => select.inputValue()).not.toBe(sessionA);
        const sessionB = await select.inputValue();
        const visionB = window.getByTestId('vision-toggle');
        await expect(visionB).toHaveAttribute('aria-pressed', 'false');
        const bDefaultEffort = await window.evaluate((sessionId) => {
            const raw = window.localStorage.getItem(`agent-session-controls:${sessionId}`);
            return raw ? JSON.parse(raw).reasoningEffort : null;
        }, sessionB);
        // 新会话必须采用自己的 provider 默认档位，绝不能继承 A 的 Low。
        expect(bDefaultEffort).not.toBeNull();
        expect(bDefaultEffort).not.toBe('low');
        const activeClassByEffort: Record<string, string> = {
            default: 'bg-sky-600/80', low: 'bg-amber-600/80', high: 'bg-emerald-600/80', max: 'bg-fuchsia-600/80', };
        await expect(window.getByTestId(`agent-thinking-inline-${bDefaultEffort}`)).toHaveClass(new RegExp(activeClassByEffort[bDefaultEffort].replace('/', '\\/')));
        const bEffort = bDefaultEffort === 'max' ? 'high' : 'max';
        await window.getByTestId(`agent-thinking-inline-${bEffort}`).click();
        await expect(window.getByTestId(`agent-thinking-inline-${bEffort}`)).toHaveClass(new RegExp(activeClassByEffort[bEffort].replace('/', '\\/')));
        // 切回 A：控件恢复 A 的偏好；B 的 Max 不得污染 A 的 Low。
        await select.selectOption(sessionA);
        await expect(window.getByTestId('vision-toggle')).toHaveAttribute('aria-pressed', 'true');
        await expect(window.getByTestId('agent-thinking-inline-low')).toHaveClass(/bg-amber-600\/80/);
        const scoped = await window.evaluate(({ a, b }) => {
            const read = (id: string) => JSON.parse(window.localStorage.getItem(`agent-session-controls:${id}`) || 'null');
            return { a: read(a), b: read(b), legacyVision: window.localStorage.getItem('vision_enabled'),
                legacyReasoning: window.localStorage.getItem('reasoning_effort'), };
        }, { a: sessionA, b: sessionB });
        expect(scoped.a).toMatchObject({ visionEnabled: true, reasoningEffort: 'low' });
        expect(scoped.b).toMatchObject({ visionEnabled: false, reasoningEffort: bEffort });
        expect(scoped.legacyVision).toBeNull();
        expect(scoped.legacyReasoning).toBeNull();
        // 再切回 B：恢复 B 自己的状态。
        await select.selectOption(sessionB);
        await expect(window.getByTestId('vision-toggle')).toHaveAttribute('aria-pressed', 'false');
        await expect(window.getByTestId(`agent-thinking-inline-${bEffort}`)).toHaveClass(new RegExp(activeClassByEffort[bEffort].replace('/', '\\/')));
    } finally { if (app)
            await app.close();
        await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
test('视觉理解默认关闭，普通聊天不进入视觉转换链路', async () => { test.setTimeout(60000);
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-vision-default-e2e-'));
    const workspace = path.join(tempRoot, 'workspace');
    const userDataDir = path.join(tempRoot, 'user-data');
    await mkdir(workspace, { recursive: true });
    let app: ElectronApplication | undefined;
    try { ({ app } = await launch(userDataDir, workspace, false));
        const window = await app.firstWindow();
        const toggle = window.getByTestId('vision-toggle');
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        const sessionId = await window.getByTestId('session-select').inputValue();
        await window.getByTestId('agent-chat-input').fill('normal-default-chat');
        await window.getByTitle('发送消息').click();
        await expect(window.getByText(`FAKE[${sessionId}] normal-default-chat`, { exact: true })).toBeVisible({ timeout: 30000 });
        expect(await window.locator('body').textContent()).not.toContain('[vision:');
        const dir = await sessionDir(userDataDir, sessionId);
        await expect(stat(path.join(dir, 'images'))).rejects.toThrow();
    } finally { if (app)
            await app.close();
        await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
