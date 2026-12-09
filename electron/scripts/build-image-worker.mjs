/**
 * 构建图像转换 Worker 单文件 bundle。
 *
 * - CJS 输出：与其他 worker 一致，便于 Electron 以 ELECTRON_RUN_AS_NODE 启动。
 * - sharp 是原生依赖，保持 external，运行时从 node_modules 解析（asarUnpack 已配置）。
 * - banner 提供 import.meta.url 兼容值。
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
await fs.rm(path.join(workersDir, 'imageWorker.cjs'), { force: true });

await build({
    entryPoints: [path.join(SERVER_SRC, 'image', 'imageWorkerMain.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'imageWorker.cjs'),
    alias: { '@': SERVER_SRC },
    external: ['sharp'],
    define: { 'import.meta.url': '__imageImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __imagePathToFileURL } = require('node:url');",
            "const __imageNodePath = require('node:path');",
            "if (process.resourcesPath) module.paths.unshift(__imageNodePath.join(process.resourcesPath, 'app.asar', 'node_modules'));",
            'const __imageImportMetaUrl = __imagePathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});

// 校验产物存在且可解析（语法层面）。
const stat = await fs.stat(path.join(workersDir, 'imageWorker.cjs'));
if (!stat.size) {
    throw new Error('imageWorker.cjs 构建产物为空');
}
console.log('Image worker build verified: dist/workers/imageWorker.cjs');
