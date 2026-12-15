/** Real Electron utilityProcess Git diff Worker E2E. */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const electronBinary = require('electron');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(__dirname, '..');
const workerEntry = process.env.GIT_DIFF_WORKER_ENTRY || path.join(electronRoot, 'dist', 'workers', 'gitDiffWorker.cjs');
await fs.access(workerEntry);
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-diff-worker-e2e-'));
const mainEntry = path.join(tempDir, 'main.cjs');
const mainSource = String.raw `
const { app, utilityProcess } = require('electron');
const workerEntry = process.env.GIT_DIFF_WORKER_ENTRY;
let finished = false;
function finish(code, message) {
  if (finished) return;
  finished = true;
  console.log('GIT_DIFF_E2E ' + message);
  process.exitCode = code;
  app.quit();
}
app.whenReady().then(() => {
  const child = utilityProcess.fork(workerEntry, [], { serviceName: 'git-diff-e2e', stdio: 'pipe' });
  const pending = new Map();
  let sequence = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const watchdog = setTimeout(() => { try { child.kill(); } catch {} finish(1, 'timeout ' + stderr); }, 25000);
  function call(workspaceRoot, operation) {
    return new Promise((resolve, reject) => {
      const requestId = 'e2e-' + (++sequence);
      pending.set(requestId, { resolve, reject });
      child.postMessage({ type: 'git-diff.request', protocolVersion: 1, requestId, workspaceRoot, operation });
    });
  }
  async function run() {
    try {
      const originalA = 'one\ntwo\nthree\n';
      const modifiedA = 'one\nchanged\nthree\n';
      const modifiedB = 'workspace-b\n';
      const [a, b] = await Promise.all([
        call('D:/workspace-a', { type: 'analyze', path: 'a.txt', original: originalA, modified: modifiedA }),
        call('D:/workspace-b', { type: 'analyze', path: 'b.txt', original: '', modified: modifiedB }),
      ]);
      const appliedA = await call('D:/workspace-a', { type: 'apply-hunk', path: 'a.txt', original: originalA, content: modifiedA, hunk: a.hunks[0] });
      const appliedB = await call('D:/workspace-b', { type: 'apply-hunk', path: 'b.txt', original: '', content: modifiedB, hunk: b.hunks[0] });
      const largeOriginal = Array.from({ length: 20000 }, (_, i) => 'line-' + i).join('\n');
      const largeModified = largeOriginal.replace('line-15000', 'large-change');
      const startedAt = Date.now();
      const large = await call('D:/workspace-a', { type: 'analyze', path: 'large.txt', original: largeOriginal, modified: largeModified });
      const largeMs = Date.now() - startedAt;
      const ok = child.pid !== process.pid && a.hunks.length === 1 && b.hunks.length === 1
        && appliedA.content === originalA && appliedB.content === '' && large.hunks.length === 1 && largeMs < 2000;
      child.postMessage({ type: 'git-diff.shutdown', protocolVersion: 1 });
      clearTimeout(watchdog);
      finish(ok ? 0 : 1, JSON.stringify({ ok, workerPid: child.pid, mainPid: process.pid,
        workspaceA: appliedA.content, workspaceB: appliedB.content, largeMs, largeHunks: large.hunks.length }));
    } catch (error) {
      clearTimeout(watchdog);
      finish(1, error && error.stack ? error.stack : String(error));
    }
  }
  child.on('message', message => {
    if (message.type === 'worker.ready') { void run(); return; }
    const request = pending.get(message.requestId);
    if (!request) return;
    pending.delete(message.requestId);
    if (message.type === 'worker.error') request.reject(new Error(message.code + ': ' + message.message));
    else request.resolve(message.result);
  });
  child.on('exit', code => {
    if (code !== 0 && !finished) { clearTimeout(watchdog); finish(1, 'worker exit ' + code + ' ' + stderr); }
  });
});
`;
await fs.writeFile(mainEntry, mainSource, 'utf8');
try { const child = spawn(electronBinary, [mainEntry], {
        env: { ...process.env, GIT_DIFF_WORKER_ENTRY: workerEntry }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { try { child.kill();
        }
        catch { /* ignore */ }
    }, 30000);
    const code = await new Promise<any>((resolve) => child.once('exit', resolve));
    clearTimeout(timer);
    console.log(stdout.trim());
    if (stderr.trim())
        console.error(stderr.trim());
    if (code !== 0 || !stdout.includes('GIT_DIFF_E2E') || !stdout.includes('"ok":true'))
        throw new Error(`Git diff worker E2E failed (code=${code})`);
} finally { await fs.rm(tempDir, { recursive: true, force: true });
}
