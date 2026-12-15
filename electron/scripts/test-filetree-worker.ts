/** 真实 Electron utilityProcess 文件树 Worker 冒烟测试。 */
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
const workerEntry = process.env.FILE_TREE_WORKER_ENTRY
    || path.join(electronRoot, 'dist', 'workers', 'fileTreeWorker.cjs');
await fs.access(workerEntry);
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'filetree-worker-e2e-'));
const mainEntry = path.join(tempDir, 'main.cjs');
const mainSource = String.raw `
const { app, utilityProcess } = require('electron');
const workerEntry = process.env.FILE_TREE_WORKER_ENTRY;
let finished = false;
function finish(code, message) {
  if (finished) return;
  finished = true;
  console.log('FILE_TREE_E2E ' + message);
  process.exitCode = code;
  app.quit();
}
app.whenReady().then(() => {
  const child = utilityProcess.fork(workerEntry, [], { serviceName: 'filetree-e2e', stdio: 'pipe' });
  const pending = new Map();
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const watchdog = setTimeout(() => {
    try { child.kill(); } catch {}
    finish(1, 'timeout ' + stderr);
  }, 20000);
  function call(requestId, operation) {
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      child.postMessage({
        type: 'filetree.compute', requestId,
        params: { workspaceRoot: 'D:/workspace', operation },
      });
    });
  }
  async function run() {
    try {
      const small = await call('refresh-1', {
        type: 'refresh', parentPath: '.', nodes: [], children: [
          { name: 'z.txt', path: 'z.txt', isDirectory: false },
          { name: 'docs', path: 'docs', isDirectory: true },
        ],
      });
      const smallNodes = small.nodes;
      const smallOk = Array.isArray(smallNodes) && smallNodes.length === 2
        && smallNodes[0].name === 'docs' && smallNodes[1].name === 'z.txt';
      const largeNodes = Array.from({ length: 20000 }, (_, index) => ({
        name: 'file-' + String(index).padStart(5, '0') + '.txt',
        path: 'file-' + String(index).padStart(5, '0') + '.txt',
        isDirectory: false,
      }));
      let mainResponsive = false;
      const responsiveProbe = new Promise(resolve => setTimeout(() => {
        mainResponsive = true;
        resolve();
      }, 25));
      const startedAt = Date.now();
      const largePromise = call('flatten-large', { type: 'flatten', nodes: largeNodes });
      await responsiveProbe;
      const largeRows = await largePromise;
      const largeFlattenMs = Date.now() - startedAt;
      const largeOk = Array.isArray(largeRows) && largeRows.length === 20000;
      const ok = smallOk && largeOk && mainResponsive && largeFlattenMs < 5000 && child.pid !== process.pid;
      child.postMessage({ type: 'filetree.shutdown' });
      clearTimeout(watchdog);
      finish(ok ? 0 : 1, JSON.stringify({
        ok, workerPid: child.pid, mainPid: process.pid,
        smallRoot: smallNodes && smallNodes.map(node => node.name),
        largeRows: Array.isArray(largeRows) ? largeRows.length : -1,
        largeFlattenMs, mainResponsive,
      }));
    } catch (error) {
      clearTimeout(watchdog);
      finish(1, error && error.stack ? error.stack : String(error));
    }
  }
  child.on('message', message => {
    if (message.type === 'worker.ready') {
      void run();
      return;
    }
    if (message.type === 'filetree.compute.result') {
      const request = pending.get(message.requestId);
      if (request) {
        pending.delete(message.requestId);
        request.resolve(message.result || {});
      }
      return;
    }
    if (message.type === 'worker.error') {
      const request = pending.get(message.requestId);
      if (request) {
        pending.delete(message.requestId);
        request.reject(new Error(message.message));
      } else {
        clearTimeout(watchdog);
        finish(1, message.message);
      }
    }
  });
  child.on('exit', code => {
    if (code !== 0 && !finished) {
      clearTimeout(watchdog);
      for (const request of pending.values()) request.reject(new Error('worker exit ' + code));
      pending.clear();
      finish(1, 'worker exit ' + code + ' ' + stderr);
    }
  });
});
`;
await fs.writeFile(mainEntry, mainSource, 'utf8');
try { const child = spawn(electronBinary, [mainEntry], { env: { ...process.env, FILE_TREE_WORKER_ENTRY: workerEntry },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, });
    let stdout = '';
    let stderr = '';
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
    if (code !== 0 || !stdout.includes('"ok":true') || !stdout.includes('FILE_TREE_E2E')) {
        throw new Error(`File tree worker E2E failed (code=${code})`);
    }
} finally { await fs.rm(tempDir, { recursive: true, force: true });
}
