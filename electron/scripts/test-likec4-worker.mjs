/** 真实 Electron utilityProcess LikeC4 Worker：解析、布局、文件监听、实时刷新。 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronBinary = process.env.LIKEC4_ELECTRON_BINARY || require('electron');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(__dirname, '..');
const workerEntry = process.env.LIKEC4_WORKER_ENTRY
    || path.join(electronRoot, 'dist', 'workers', 'likec4Worker.cjs');
await fs.access(workerEntry);

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'likec4-worker-e2e-'));
const modelDir = path.join(tempDir, '.c4');
await fs.mkdir(modelDir, { recursive: true });
const modelPath = path.join(modelDir, 'system.c4');
const source = (title) => `specification { element system }\nmodel {\n  system api "API"\n  system db "Database"\n  api -> db "SQL"\n}\nviews { view index { title "${title}" include * } }\n`;
await fs.writeFile(modelPath, source('Initial'), 'utf8');
const mainEntry = path.join(tempDir, 'main.cjs');
const mainSource = String.raw`
const { app, utilityProcess } = require('electron');
const workerEntry = process.env.LIKEC4_WORKER_ENTRY;
const modelPath = process.env.LIKEC4_MODEL_PATH;
const root = process.env.LIKEC4_ROOT;
let finished = false;
let watchdog;
function finish(code, message) {
  if (finished) return;
  finished = true;
  clearTimeout(watchdog);
  console.log('LIKEC4_E2E ' + message);
  process.exitCode = code;
  app.quit();
}
app.whenReady().then(() => {
  const child = utilityProcess.fork(workerEntry, [], { serviceName: 'likec4-e2e', stdio: 'pipe' });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  watchdog = setTimeout(() => {
    try { child.kill(); } catch {}
    finish(1, 'timeout ' + stderr);
  }, 30000);
  let firstSnapshot;
  let responsive = false;
  setTimeout(() => { responsive = true; }, 50);
  child.on('message', message => {
    if (message.type === 'worker.ready') {
      child.postMessage({ type: 'likec4.watch', root });
      return;
    }
    if (message.type === 'worker.error') {
      finish(1, message.message + ' ' + stderr);
      return;
    }
    if (message.type !== 'likec4.snapshot') return;
    const snapshot = message.snapshot;
    if (!firstSnapshot) {
      firstSnapshot = snapshot;
      const valid = snapshot.views.length === 1 && snapshot.views[0].id === 'index' && snapshot.errors.length === 0;
      if (!valid) {
        finish(1, JSON.stringify({ phase: 'initial', snapshot }));
        return;
      }
      require('node:fs').writeFileSync(modelPath, process.env.LIKEC4_UPDATED_SOURCE, 'utf8');
      return;
    }
    if (snapshot.updatedAt <= firstSnapshot.updatedAt) return;
    const changed = snapshot.views.length === 1 && snapshot.views[0].title === 'Updated';
    const ok = changed && responsive && child.pid !== process.pid;
    child.postMessage({ type: 'likec4.shutdown' });
    finish(ok ? 0 : 1, JSON.stringify({
      ok, workerPid: child.pid, mainPid: process.pid,
      initialViews: firstSnapshot.views.length,
      updatedTitle: snapshot.views[0] && snapshot.views[0].title,
      responsive, errors: snapshot.errors,
    }));
  });
  child.on('exit', code => {
    if (!finished && code !== 0) finish(1, 'worker exited ' + code + ' ' + stderr);
  });
}).catch(error => finish(1, error && error.stack ? error.stack : String(error)));
`;
await fs.writeFile(mainEntry, mainSource, 'utf8');
const child = spawn(electronBinary, [mainEntry], {
    cwd: tempDir,
    env: {
        ...process.env,
        LIKEC4_WORKER_ENTRY: workerEntry,
        LIKEC4_MODEL_PATH: modelPath,
        LIKEC4_ROOT: tempDir,
        LIKEC4_UPDATED_SOURCE: source('Updated'),
    },
    stdio: 'inherit',
});
const code = await new Promise((resolve) => child.on('exit', resolve));
await fs.rm(tempDir, { recursive: true, force: true });
process.exitCode = code === 0 ? 0 : 1;
