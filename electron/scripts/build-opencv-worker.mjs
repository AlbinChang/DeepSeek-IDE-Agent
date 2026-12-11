/**
 * 构建 OpenCV 计算 Worker 单文件 bundle。
 *
 * - CJS 输出，便于 Electron 以 ELECTRON_RUN_AS_NODE 启动（与 imageWorker 一致）。
 * - `opencv-wasm` 与 `sharp` 都是"运行时从 node_modules 解析"的依赖：
 *   opencv-wasm 自带 14MB opencv.wasm，bundle 进去会让 cjs 膨胀且 wasm 定位失效，必须 external。
 * - banner 负责把 `app.asar/node_modules` 注入 module.paths，保证打包态能解析。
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
await fs.rm(path.join(workersDir, 'opencv4Worker.cjs'), { force: true });

await build({
    entryPoints: [path.join(SERVER_SRC, 'opencv', 'opencvWorkerMain.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'opencv4Worker.cjs'),
    alias: { '@': SERVER_SRC },
    // 原生/大资源依赖保持 external：运行时由 banner 注入的 module.paths 解析
    external: ['sharp', 'opencv-wasm'],
    define: { 'import.meta.url': '__opencvImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __opencvPathToFileURL } = require('node:url');",
            "const __opencvNodePath = require('node:path');",
            "if (process.resourcesPath) module.paths.unshift(__opencvNodePath.join(process.resourcesPath, 'app.asar', 'node_modules'));",
            'const __opencvImportMetaUrl = __opencvPathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});

const outfile = path.join(workersDir, 'opencv4Worker.cjs');
const stat = await fs.stat(outfile);
if (!stat.size) {
    throw new Error('opencv4Worker.cjs 构建产物为空');
}
// 语法自检：能被 node 解析（不执行），避免把坏 bundle 带进生产包
await new Promise((resolve, reject) => {
    import('node:child_process').then(({ execFile }) => {
        execFile(process.execPath, ['--check', outfile], { windowsHide: true }, (error, _stdout, stderr) => {
            if (error) reject(new Error(`opencv4Worker.cjs 语法校验失败：${stderr || error.message}`));
            else resolve();
        });
    }).catch(reject);
});
console.log(`OpenCV worker build verified: dist/workers/opencv4Worker.cjs (${(stat.size / 1024).toFixed(1)} KB)`);