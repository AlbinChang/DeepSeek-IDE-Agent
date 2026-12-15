import { expect, test, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const workflowTitle = '工作区恢复冒烟工作流';
const workflowSource = `document:
  dsl: 1.0.0
  namespace: deepseek-ide
  name: workspace-restore-smoke
  version: 1.0.0
  title: ${workflowTitle}
  summary: 验证重启后的工作区恢复、列表与运行，不调用模型。
do:
  - prepare:
      set:
        message: restored
  - done:
      set:
        finished: true
`;
test('真实 Electron 重启后恢复工作区，工作流可列出、选择并运行', async () => { test.setTimeout(120000);
    const here = path.dirname(fileURLToPath(import.meta.url));
    const electronRoot = path.resolve(here, '../../electron');
    const rendererIndex = path.resolve(here, '../dist/index.html');
    const rendererUrl = pathToFileURL(rendererIndex).href;
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'workflow-restore-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'workflow-restore-user-'));
    await mkdir(path.join(workspace, '.workflow', 'e2e', 'restore'), { recursive: true });
    await writeFile(path.join(workspace, '.workflow', 'e2e', 'restore', 'workspace-restore-smoke.workflow.yaml'), workflowSource, 'utf8');
    let app: ElectronApplication | undefined;
    const launch = async (url: string) => { const logs: string[] = [];
        const instance = await electron.launch({
            args: ['.', `--user-data-dir=${userDataDir}`],
            cwd: electronRoot, env: { ...process.env, NODE_ENV: 'production', ELECTRON_E2E_URL: url }, });
        instance.process().stdout?.on('data', (chunk) => logs.push(String(chunk)));
        instance.process().stderr?.on('data', (chunk) => logs.push(String(chunk)));
        return { instance, logs };
    };
    const openWorkflowPanel = async (window: Page) => {
        await expect(window.getByTestId('empty-editor-placeholder')).toBeVisible({ timeout: 20000 });
        await window.getByTestId('activity-bar-workflow').click();
        await expect(window.getByTestId('workflow-panel')).toBeVisible({ timeout: 15000 });
    };
    try {
        // First launch seeds the same persisted renderer state used by the real app.
        const first = await launch(`${rendererUrl}?root=${encodeURIComponent(workspace)}`);
        app = first.instance;
        const firstWindow = await app.firstWindow();
        await openWorkflowPanel(firstWindow);
        await expect(firstWindow.getByTitle('主题：e2e', { exact: true })).toBeVisible();
        await expect(firstWindow.getByTitle('场景：restore', { exact: true })).toBeVisible();
        await expect(firstWindow.getByRole('button', { name: new RegExp(workflowTitle) })).toBeVisible({ timeout: 15000 });
        await firstWindow.evaluate((root) => localStorage.setItem('agent-workspace-root', root), workspace);
        await app.close();
        app = undefined;
        // No root query on the second launch: localStorage is the only renderer-side source.
        const second = await launch(rendererUrl);
        app = second.instance;
        const window = await app.firstWindow();
        await openWorkflowPanel(window);
        const startedAt = Date.now();
        const workflowButton = window.getByRole('button', { name: new RegExp(workflowTitle) });
        await expect(workflowButton).toBeVisible({ timeout: 15000 });
        const restoredListMs = Date.now() - startedAt;
        await expect(window.getByTestId('workflow-error')).toHaveCount(0);
        await expect(window.getByText('Workspace not initialized', { exact: true })).toHaveCount(0);
        await window.evaluate(() => { (window as any).__workflowLongTasks = [];
            const observer = new PerformanceObserver((list) => { for (const entry of list.getEntries())
                    (window as any).__workflowLongTasks.push(entry.duration);
            });
            observer.observe({ entryTypes: ['longtask'] });
            (window as any).__workflowLongTaskObserver = observer;
        });
        await workflowButton.click();
        const runButton = window.getByRole('button', { name: '运行', exact: true });
        await expect(runButton).toBeEnabled({ timeout: 10000 });
        await runButton.click();
        await expect(window.getByText('成功', { exact: true })).toBeVisible({ timeout: 20000 });
        await expect(window.getByText('/do/0/prepare', { exact: true })).toBeVisible();
        await expect(window.getByText('/do/1/done', { exact: true })).toBeVisible();
        await window.getByTitle('刷新工作流').click();
        await expect(workflowButton).toBeVisible({ timeout: 10000 });
        const longTasks = await window.evaluate(() => { (window as any).__workflowLongTaskObserver?.disconnect();
            return (window as any).__workflowLongTasks as number[];
        });
        const initCount = second.logs.join('').split('[AppIPC] Workspace initialized:').length - 1;
        test.info().annotations.push({ type: 'workflow-restored-list-ms', description: String(restoredListMs) }, { type: 'workflow-init-count', description: String(initCount) }, { type: 'workflow-long-tasks-ms', description: JSON.stringify(longTasks) });
        expect(restoredListMs).toBeLessThan(15000);
        expect(initCount).toBe(1);
        expect(Math.max(0, ...longTasks)).toBeLessThan(200);
        const screenshot = test.info().outputPath('workflow-restore-e2e.png');
        await window.screenshot({ path: screenshot });
        await test.info().attach('workflow-restore-e2e', { path: screenshot, contentType: 'image/png' });
    } finally { if (app)
            await app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
