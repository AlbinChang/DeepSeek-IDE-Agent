/**
 * 构建 ESB TCP Worker 单文件 bundle。
 *
 * - CJS 输出：与其他 worker 一致，便于 Electron 以 ELECTRON_RUN_AS_NODE 启动。
 * - 只用 Node 内置 net + iconv-lite（纯 JS），bundle 后无需额外 node_modules。
 * - banner 提供 import.meta.url 兼容值（PathUtils 等模块会读取）。
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const SERVER_SRC = path.resolve(ELECTRON_ROOT, '..', 'server', 'src');
const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');

await fs.mkdir(workersDir, { recursive: true });
await fs.rm(path.join(workersDir, 'esbTcpWorker.cjs'), { force: true });

await build({
    entryPoints: [path.join(SERVER_SRC, 'esbtcp', 'esbTcpWorkerMain.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'esbTcpWorker.cjs'),
    alias: { '@': SERVER_SRC },
    define: { 'import.meta.url': '__esbTcpImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __esbTcpPathToFileURL } = require('node:url');",
            'const __esbTcpImportMetaUrl = __esbTcpPathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});
