import { expect, test, _electron as electron } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
test('生产 Renderer 中打开文件、编辑 Monaco、切换问题 Tab 并复制', async () => { test.setTimeout(90000);
    const here = path.dirname(fileURLToPath(import.meta.url));
    const electronRoot = path.resolve(here, '../../electron');
    const rendererIndex = path.resolve(here, '../dist/index.html');
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'diagnostics-ide-workspace-'));
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'diagnostics-ide-user-'));
    const filePath = path.join(workspace, 'broken.ts');
    await writeFile(filePath, 'export const answer: number = ;\n', 'utf8');
    const rendererUrl = `${pathToFileURL(rendererIndex).href}?root=${encodeURIComponent(workspace)}`;
    const app = await electron.launch({
        args: ['.', `--user-data-dir=${userDataDir}`],
        cwd: electronRoot, env: { ...process.env, NODE_ENV: 'production', ELECTRON_E2E_URL: rendererUrl }, });
    try { const window = await app.firstWindow();
        await expect(window.getByTestId('empty-editor-placeholder')).toBeVisible({ timeout: 20000 });
        await window.evaluate((selectedPath) => {
            window.dispatchEvent(new CustomEvent('ui:file:select', { detail: { path: selectedPath } }));
        }, filePath);
        await window.waitForFunction(() => { const model = (window as any).editor?.getModel();
            return model?.getValue().includes('export const answer');
        }, { timeout: 20000 });
        await window.getByRole('button', { name: /问题/ }).click();
        const firstProblem = window.getByTestId('problem-item').first();
        await expect(firstProblem).toBeVisible({ timeout: 15000 });
        await expect(firstProblem).toContainText('Expression expected');
        await expect(window.getByTestId('problems-panel').getByText('broken.ts', { exact: true })).toBeVisible();
        await window.getByTestId('copy-problem').first().click();
        const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
        expect(copied).toContain('broken.ts:1:');
        expect(copied).toContain('Expression expected');
        await window.evaluate(() => { (window as any).editor.getModel().setValue('export const answer: number = 42;\n');
        });
        await expect(window.getByTestId('problem-item')).toHaveCount(0, { timeout: 10000 });
        await expect(window.getByText('暂无问题')).toBeVisible();
        await window.evaluate(() => { const model = (window as any).editor.getModel();
            for (let index = 0; index < 30; index++)
                model.setValue(`export const answer: number = ${index};\n`);
            model.setValue('export const answer: number = ;\n');
        });
        await expect(window.getByTestId('problem-item').first()).toBeVisible({ timeout: 10000 });
        await window.getByTestId('copy-all-problems').click();
        const allCopied = await app.evaluate(({ clipboard }) => clipboard.readText());
        expect(allCopied).toContain('broken.ts');
        expect(allCopied).toContain('Expression expected');
        const probe = await window.evaluate(async () => (window as any).electronAPI.getDiagnostics({
            filePath: 'C:/diagnostics-e2e/ide-worker-probe.ts', content: 'const broken = {;\n', }));
        expect(probe.workerPid).toBeGreaterThan(0);
        expect(probe.workerPid).not.toBe(app.process().pid);
        const screenshot = path.join(os.tmpdir(), 'problems-ide-e2e.png');
        await window.screenshot({ path: screenshot });
    } finally { await app.close();
        await rm(workspace, { recursive: true, force: true });
        await rm(userDataDir, { recursive: true, force: true });
    }
});
