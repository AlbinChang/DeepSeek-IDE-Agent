/** 真实 BrowserWindow LikeC4 预览窗口冒烟：加载 renderer、worker snapshot 与画布。 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const electronBinary = require('electron');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(electronRoot, '..');
const runtimePath = path.join(electronRoot, 'src', 'main', 'likec4', 'LikeC4Runtime.ts');
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'likec4-window-e2e-'));
const modelDir = path.join(tempDir, '.c4');
await fs.mkdir(modelDir, { recursive: true });
await fs.writeFile(path.join(modelDir, 'system.c4'), `specification { element system }\nmodel {\n  system api "API"\n  system db "Database"\n  api -> db "SQL"\n}\nviews { view index { title "System Context" include * } }\n`, 'utf8');

const mainTs = `
import { app, BrowserWindow, ipcMain } from 'electron';
import { LikeC4Runtime } from ${JSON.stringify(runtimePath)};
let finished = false;
function finish(code, message) {
  if (finished) return;
  finished = true;
  console.log('LIKEC4_WINDOW ' + message);
  process.exitCode = code;
  app.quit();
}
app.whenReady().then(async () => {
  const runtime = new LikeC4Runtime({
    workerEntry: process.env.LIKEC4_WORKER_ENTRY,
    preloadPath: process.env.LIKEC4_PRELOAD_PATH,
    rendererIndex: process.env.LIKEC4_RENDERER_INDEX,
  });
  ipcMain.handle('likec4:getSnapshot', (_event, root) => runtime.getSnapshot(root) || null);
  ipcMain.handle('likec4:refresh', (_event, root) => {
    runtime.refresh(root);
    return { success: true };
  });
  const timeout = setTimeout(() => finish(1, 'timeout'), 45000);
  try {
    await runtime.openPreview(process.env.LIKEC4_ROOT);
    const deadline = Date.now() + 30000;
    let result;
    while (Date.now() < deadline) {
      const snapshot = runtime.getSnapshot(process.env.LIKEC4_ROOT);
      const window = BrowserWindow.getAllWindows()[0];
      if (snapshot?.views?.length && window) {
        result = await window.webContents.executeJavaScript(\`({
          title: document.title,
          text: document.body.innerText.slice(0, 1000),
          flowCount: document.querySelectorAll('.react-flow').length,
          nodeCount: document.querySelectorAll('.react-flow__node').length,
          edgeCount: document.querySelectorAll('.react-flow__edge').length,
          hasPreview: Boolean(document.querySelector('[data-testid="likec4-preview-window"]')),
        })\`);
        if (result.hasPreview && result.nodeCount >= 2 && result.edgeCount >= 1) break;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    clearTimeout(timeout);
    await runtime.shutdown();
    const ok = result?.hasPreview && result.flowCount > 0 && result.nodeCount >= 2 && result.edgeCount >= 1 && result.text.includes('LikeC4');
    finish(ok ? 0 : 1, JSON.stringify({ ok, ...result }));
  } catch (error) {
    clearTimeout(timeout);
    await runtime.shutdown();
    finish(1, error?.stack || String(error));
  }
});
`;
const mainEntry = path.join(tempDir, 'main.ts');
await fs.writeFile(mainEntry, mainTs, 'utf8');
const bundledEntry = path.join(tempDir, 'main.cjs');
await build({
    entryPoints: [mainEntry],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: bundledEntry,
    external: ['electron'],
    alias: { '@': path.join(repoRoot, 'server', 'src') },
    logLevel: 'silent',
});
const child = spawn(electronBinary, [bundledEntry], {
    cwd: tempDir,
    env: {
        ...process.env,
        LIKEC4_ROOT: tempDir,
        LIKEC4_WORKER_ENTRY: path.join(electronRoot, 'dist', 'workers', 'likec4Worker.cjs'),
        LIKEC4_PRELOAD_PATH: path.join(electronRoot, 'dist', 'preload.cjs'),
        LIKEC4_RENDERER_INDEX: path.join(repoRoot, 'client', 'dist', 'index.html'),
    },
    stdio: 'inherit',
});
const code = await new Promise((resolve) => child.on('exit', resolve));
await fs.rm(tempDir, { recursive: true, force: true });
process.exitCode = code === 0 ? 0 : 1;
