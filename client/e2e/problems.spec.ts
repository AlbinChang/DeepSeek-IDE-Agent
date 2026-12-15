import { expect, test, _electron as electron } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
test('真实 Electron Worker 显示语法问题并复制到系统剪贴板', async () => { test.setTimeout(60000);
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'diagnostics-e2e-user-'));
    const electronRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../electron');
    const app = await electron.launch({
        args: ['.', `--user-data-dir=${userDataDir}`],
        cwd: electronRoot, env: { ...process.env, NODE_ENV: 'development',
            ELECTRON_E2E_URL: 'http://127.0.0.1:5189/?scenario=problems',
        }, });
    try { const window = await app.firstWindow();
        const startedAt = Date.now();
        const firstProblem = window.getByTestId('problem-item').first();
        await expect(firstProblem).toBeVisible({ timeout: 15000 });
        await expect(firstProblem).toContainText('Expression expected');
        const coldDiagnosticsMs = Date.now() - startedAt;
        test.info().annotations.push({ type: 'diagnostics-cold-ms', description: String(coldDiagnosticsMs) });
        expect(coldDiagnosticsMs).toBeLessThan(15000);
        await window.getByTestId('copy-problem').first().click();
        await expect(window.getByRole('status')).toHaveText('已复制');
        const singleCopy = await app.evaluate(({ clipboard }) => clipboard.readText());
        expect(singleCopy).toContain('broken.ts:1:');
        expect(singleCopy).toContain('[error]');
        expect(singleCopy).toContain('Expression expected');
        expect(singleCopy).toContain('ts-parse');
        await window.getByTestId('copy-all-problems').click();
        const allCopy = await app.evaluate(({ clipboard }) => clipboard.readText());
        expect(allCopy).toContain('broken.ts');
        expect(allCopy).toContain('Expression expected');
        const probe = await window.evaluate(async () => (window as any).electronAPI.getDiagnostics({
            filePath: 'C:/diagnostics-e2e/worker-probe.ts', content: 'const broken = {;\n', }));
        expect(probe.success).toBe(true);
        expect(probe.passed).toBe(false);
        expect(probe.diagnostics.length).toBeGreaterThan(0);
        expect(probe.workerPid).toBeGreaterThan(0);
        expect(probe.workerPid).not.toBe(app.process().pid);
        const screenshot = test.info().outputPath('problems-e2e.png');
        await window.screenshot({ path: screenshot });
        await test.info().attach('problems-e2e', { path: screenshot, contentType: 'image/png' });
    } finally { await app.close();
        await rm(userDataDir, { recursive: true, force: true });
    }
});
