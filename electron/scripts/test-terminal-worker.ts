/**
 * 真实 Electron + node-pty + Windows PowerShell 端到端验收。
 * 运行前需完成 electron build。使用独立 userData，不接管或关闭用户已打开的 IDE。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
declare global {
    interface Window {
        __terminalE2EEvents: any[];
        __terminalE2EUnsub?: () => void;
        __terminalLongTasks: number[];
        __terminalLongTaskObserver?: PerformanceObserver;
        __terminalE2ESessionId?: string;
        electronAPI: any;
    }
}
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(ELECTRON_ROOT, '..');
const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'dumate-terminal-e2e-'));
const reports = [];
let electronApp: any;
let workerPid: any;
let shellPid: any;
function report(name: any, detail: any = '') { reports.push({ name, detail });
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
}
async function waitFor(page: any, predicate: any, argument: any = undefined, timeoutMs: any = 20000) { const started = Date.now();
    let lastError: any;
    while (Date.now() - started < timeoutMs) { try { const value = await page.evaluate(predicate, argument);
            if (value)
                return value;
        } catch (error) { lastError = error;
        }
        await new Promise<any>((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`);
}
async function readClipboard(app: any) { return await app.evaluate(async ({ clipboard }: any) => clipboard.readText());
}
async function waitForClipboard(app: any, predicate: any, timeoutMs: any = 10000) { const started = Date.now();
    let value = '';
    while (Date.now() - started < timeoutMs) { value = await readClipboard(app);
        if (predicate(value))
            return value;
        await new Promise<any>((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Clipboard did not reach expected state after ${timeoutMs}ms; length=${value.length}`);
}
function processExists(pid: any) { if (!pid)
        return false;
    const result = spawnSync('powershell.exe', [
        '-NoProfile', '-Command', `if (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { '1' } else { '0' }`,
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return result.status === 0 && result.stdout.trim() === '1';
}
try { electronApp = await electron.launch({
        args: ['.', `--user-data-dir=${userData}`],
        cwd: ELECTRON_ROOT, env: { ...process.env, NODE_ENV: 'production' }, timeout: 60000, });
    const page = await electronApp.firstWindow();
    page.on('pageerror', (error: any) => console.error('[E2E pageerror]', error.message));
    await page.waitForLoadState('domcontentloaded');
    await page.evaluate((root: any) => localStorage.setItem('agent-workspace-root', root), PROJECT_ROOT);
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.locator('[data-testid="terminal-container"] .xterm').waitFor({ state: 'visible', timeout: 30000 });
    await page.evaluate(() => { window.__terminalE2EEvents = [];
        window.__terminalE2EUnsub = window.electronAPI.onTerminalOutput((event: any) => {
            window.__terminalE2EEvents.push(event);
        });
        window.__terminalLongTasks = [];
        window.__terminalLongTaskObserver = new PerformanceObserver((list) => { for (const entry of list.getEntries())
                window.__terminalLongTasks.push(entry.duration);
        });
        window.__terminalLongTaskObserver.observe({ entryTypes: ['longtask'] });
    });
    // UI 最短真实路径：xterm 聚焦 -> 键盘输入 -> PowerShell -> Worker -> IPC -> xterm 回显。
    await page.locator('[data-testid="terminal-container"] .xterm').click();
    await page.keyboard.type("Write-Output 'UI_E2E_OK'");
    await page.keyboard.press('Enter');
    await waitFor(page, () => document.querySelector('.xterm-rows')?.textContent?.includes('UI_E2E_OK'));
    report('UI 键盘输入与 PowerShell 输出回显');
    // 在全新终端的无选区状态验证 Ctrl+C：不改剪贴板，且能中断命令并恢复输入。
    await electronApp.evaluate(async ({ clipboard }: any) => clipboard.clear());
    await page.keyboard.type('Start-Sleep -Seconds 30');
    await page.keyboard.press('Enter');
    await new Promise<any>((resolve) => setTimeout(resolve, 250));
    await page.keyboard.press('Control+c');
    await new Promise<any>((resolve) => setTimeout(resolve, 400));
    assert.equal(await readClipboard(electronApp), '', 'Ctrl+C without selection must not copy');
    await page.keyboard.type("Write-Output 'INTERRUPT_E2E_OK'");
    await page.keyboard.press('Enter');
    await waitFor(page, (marker: any) => [...document.querySelectorAll('.xterm-rows > div')]
        .some((element) => element.textContent?.trim() === marker), 'INTERRUPT_E2E_OK');
    report('无选区 Ctrl+C 保留 PowerShell 中断行为');
    // 等待输出后的提示符完成滚动，并清空旧剪贴板，确保断言只覆盖本次复制。
    await new Promise<any>((resolve) => setTimeout(resolve, 250));
    await electronApp.evaluate(async ({ clipboard }: any) => clipboard.clear());
    const selectionPoint = await page.evaluate((marker: any) => {
        const rows = [...document.querySelectorAll('.xterm-rows > div')];
        const row = rows.reverse().find((element) => element.textContent?.trim() === marker);
        if (!row)
            throw new Error(`Output row not found: ${marker}`);
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        let textNode: any;
        while ((textNode = walker.nextNode())) { const index = textNode.textContent?.indexOf(marker) ?? -1;
            if (index >= 0) { const range = document.createRange();
                range.setStart(textNode, index);
                range.setEnd(textNode, index + marker.length);
                const rect = range.getBoundingClientRect();
                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            }
        }
        throw new Error(`Selectable text node not found: ${marker}`);
    }, 'UI_E2E_OK');
    await page.mouse.dblclick(selectionPoint.x, selectionPoint.y, { delay: 30 });
    await page.keyboard.press('Control+c');
    const copiedSelection = await waitForClipboard(electronApp, (value: any) => value === 'UI_E2E_OK');
    assert.equal(copiedSelection, 'UI_E2E_OK');
    report('鼠标选择与 Ctrl+C 写入真实系统剪贴板', copiedSelection);
    await electronApp.evaluate(async ({ clipboard }: any) => clipboard.clear());
    await page.mouse.click(selectionPoint.x, selectionPoint.y, { button: 'right' });
    await page.getByRole('menuitem', { name: /^复制\s*Ctrl\+C$/ }).click();
    const contextCopied = await waitForClipboard(electronApp, (value: any) => value === 'UI_E2E_OK');
    assert.equal(contextCopied, 'UI_E2E_OK');
    report('右键菜单复制选区');
    await electronApp.evaluate(async ({ clipboard }: any, value: any) => clipboard.writeText(value), "Write-Output 'PASTE_E2E_OK'");
    await page.locator('[data-testid="terminal-container"] .xterm').click();
    await page.keyboard.press('Control+Shift+v');
    await page.keyboard.press('Enter');
    await waitFor(page, (marker: any) => [...document.querySelectorAll('.xterm-rows > div')]
        .some((element) => element.textContent?.trim() === marker), 'PASTE_E2E_OK');
    report('Ctrl+Shift+V 粘贴系统剪贴板并由 PowerShell 执行');
    // 可见终端产生约 180 KiB 输出，验证复制全部内容的结果与响应性。
    await page.keyboard.type("1..1500 | ForEach-Object { Write-Output ('0123456789'.PadRight(120, 'x')) }; Write-Output 'COPY_BULK_DONE'");
    await page.keyboard.press('Enter');
    await waitFor(page, (marker: any) => [...document.querySelectorAll('.xterm-rows > div')]
        .some((element) => element.textContent?.trim() === marker), 'COPY_BULK_DONE');
    await page.evaluate(() => { window.__terminalLongTasks.length = 0; });
    await electronApp.evaluate(async ({ clipboard }: any) => clipboard.clear());
    await page.locator('[data-testid="terminal-container"] .xterm').click({ button: 'right' });
    const copyStarted = Date.now();
    await page.getByRole('menuitem', { name: '复制全部输出' }).click();
    const copiedBulk = await waitForClipboard(electronApp, (value: any) => value.includes('COPY_BULK_DONE'));
    const copyMs = Date.now() - copyStarted;
    assert.ok(copiedBulk.length > 100000, `copied bulk length=${copiedBulk.length}`);
    assert.ok(copyMs < 5000, `copy all took ${copyMs}ms`);
    const copyFrameMs = await page.evaluate(() => new Promise<any>((resolve) => { const started = performance.now();
        requestAnimationFrame(() => resolve(performance.now() - started));
    }));
    assert.ok(copyFrameMs < 500, `renderer frame after copy ${copyFrameMs}ms`);
    const copyLongTasks = await page.evaluate(() => window.__terminalLongTasks);
    assert.ok(copyLongTasks.every((duration: any) => duration < 500), `copy long tasks: ${JSON.stringify(copyLongTasks)}`);
    report('大段终端输出完整复制且 UI 保持响应', `chars=${copiedBulk.length}, copy=${copyMs}ms, frame=${copyFrameMs.toFixed(1)}ms, longTasks=${JSON.stringify(copyLongTasks)}`);
    const created = await page.evaluate(async (root: any) => {
        const sessionId = `terminal-e2e-${Date.now()}`;
        window.__terminalE2ESessionId = sessionId;
        return await window.electronAPI.createTerminal({
            userId: 'terminal-e2e', sessionId, workDir: root, cols: 100, rows: 30, });
    }, PROJECT_ROOT);
    assert.equal(created.success, true, JSON.stringify(created));
    workerPid = created.workerPid;
    shellPid = created.shellPid;
    const mainPid = electronApp.process().pid;
    assert.ok(workerPid > 0 && shellPid > 0);
    assert.notEqual(workerPid, mainPid);
    assert.notEqual(shellPid, mainPid);
    assert.notEqual(shellPid, workerPid);
    report('PowerShell 与 node-pty 均在独立 Worker 进程', `main=${mainPid}, worker=${workerPid}, shell=${shellPid}`);
    const send = (command: any) => page.evaluate(({ sessionId, command }: any) => {
        window.electronAPI.sendTerminalInput({ sessionId, data: `${command}\r` });
    }, { sessionId: created.sessionId, command });
    const outputIncludes = (marker: any) => waitFor(page, ({ sessionId, marker }: any) => {
        const output = window.__terminalE2EEvents
            .filter((event) => event.sessionId === sessionId)
            .map((event) => event.data || '')
            .join('');
        return output.includes(marker);
    }, { sessionId: created.sessionId, marker });
    await send("Write-Output '中文_E2E_✓'");
    await outputIncludes('中文_E2E_✓');
    await page.evaluate((sessionId: any) => window.electronAPI.resizeTerminal({ sessionId, cols: 132, rows: 36 }), created.sessionId);
    report('Unicode 输出与 resize');
    await send("Write-Error 'E2E_ERROR'; Write-Output 'AFTER_ERROR'");
    await outputIncludes('E2E_ERROR');
    await outputIncludes('AFTER_ERROR');
    report('错误流不会中断后续输出');
    for (let index = 0; index < 30; index += 1)
        await send(`Write-Output 'SEQ_${index}'`);
    await outputIncludes('SEQ_29');
    report('30 条连续命令按序执行');
    await page.evaluate(() => { window.__terminalLongTasks.length = 0; });
    const heartbeat = electronApp.evaluate(() => new Promise<any>((resolve) => { const started = Date.now();
        setTimeout(() => resolve(Date.now() - started), 0);
    }));
    const frame = page.evaluate(() => new Promise<any>((resolve) => { const started = performance.now();
        requestAnimationFrame(() => resolve(performance.now() - started));
    }));
    const outputStarted = Date.now();
    await send("1..3000 | ForEach-Object { Write-Output ('0123456789'.PadRight(120, 'x')) }; Write-Output 'BULK_DONE'");
    const heartbeatMs = await heartbeat;
    const frameMs = await frame;
    await outputIncludes('BULK_DONE');
    const bulkMs = Date.now() - outputStarted;
    await new Promise<any>((resolve) => setTimeout(resolve, 200));
    const longTasks = await page.evaluate(() => window.__terminalLongTasks);
    assert.ok(heartbeatMs < 500, `main heartbeat ${heartbeatMs}ms`);
    assert.ok(frameMs < 500, `renderer frame ${frameMs}ms`);
    report('大输出期间主进程与 UI 保持响应', `bulk=${bulkMs}ms, heartbeat=${heartbeatMs}ms, frame=${frameMs.toFixed(1)}ms, longTasks=${JSON.stringify(longTasks)}`);
    await send('exit 7');
    await waitFor(page, (sessionId: any) => window.__terminalE2EEvents.some((event) => event.sessionId === sessionId && event.type === 'exit' && event.exitCode === 7), created.sessionId);
    report('PowerShell 退出码透传', 'exit=7');
    // 强制终止 Worker，验证主进程通知活动会话并且下一次 create 能惰性重建。
    await electronApp.evaluate(`process.kill(${Number(workerPid)})`);
    const oldWorkerPid = workerPid;
    await new Promise<any>((resolve) => setTimeout(resolve, 300));
    const recreated = await page.evaluate(async ({ sessionId, root }: any) => {
        return await window.electronAPI.createTerminal({ userId: 'terminal-e2e', sessionId, workDir: root });
    }, { sessionId: created.sessionId, root: PROJECT_ROOT });
    assert.equal(recreated.success, true, JSON.stringify(recreated));
    assert.notEqual(recreated.workerPid, oldWorkerPid);
    workerPid = recreated.workerPid;
    shellPid = recreated.shellPid;
    await send("Write-Output 'RECOVERED_E2E'");
    await outputIncludes('RECOVERED_E2E');
    report('Worker 崩溃后自动重建并恢复命令执行', `newWorker=${workerPid}`);
    await page.evaluate(() => { window.__terminalE2EUnsub?.();
        window.__terminalLongTaskObserver?.disconnect();
    });
    await electronApp.close();
    electronApp = undefined;
    await new Promise<any>((resolve) => setTimeout(resolve, 500));
    assert.equal(processExists(workerPid), false, `worker ${workerPid} still running`);
    assert.equal(processExists(shellPid), false, `shell ${shellPid} still running`);
    report('应用退出清理 Worker 与 PowerShell 进程树');
    console.log(`\nTerminal worker E2E passed: ${reports.length} checks.`);
} finally { if (electronApp) { try { await electronApp.close();
        }
        catch { /* 已退出 */ }
    }
    await fs.rm(userData, { recursive: true, force: true });
}
