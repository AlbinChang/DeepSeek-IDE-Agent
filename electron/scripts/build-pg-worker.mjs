/**
 * 构建 PostgreSQL Worker 单文件 bundle。
 *
 * - CJS 输出：与其他 worker 一致，便于 Electron 以 ELECTRON_RUN_AS_NODE 启动。
 * - `pg` 是纯 JS 依赖，直接打进 bundle；仅 `pg-native`（可选原生加速）保持 external，
 *   运行时缺失会由 pg 自动回退到纯 JS 实现。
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
await fs.rm(path.join(workersDir, 'pgWorker.cjs'), { force: true });

await build({
    entryPoints: [path.join(SERVER_SRC, 'pg', 'pgWorkerMain.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'pgWorker.cjs'),
    alias: { '@': SERVER_SRC },
    external: ['pg-native'],
    define: { 'import.meta.url': '__pgImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __pgPathToFileURL } = require('node:url');",
            'const __pgImportMetaUrl = __pgPathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});
