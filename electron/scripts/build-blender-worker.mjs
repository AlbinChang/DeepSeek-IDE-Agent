/** 构建独立 Blender Worker；bpy_worker.py 源码以字符串注入，运行时落到临时目录供 venv Python 执行。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const SERVER_SRC = path.resolve(ELECTRON_ROOT, '..', 'server', 'src');
const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');
await fs.mkdir(workersDir, { recursive: true });
const output = path.join(workersDir, 'blenderWorker.cjs');
await fs.rm(output, { force: true });

// 打包后的 Python 进程读不到 asar 里的 .py，因此把源码内嵌进 bundle。
const bpyWorkerSource = await fs.readFile(path.join(SERVER_SRC, 'blender', 'bpy_worker.py'), 'utf8');
if (!bpyWorkerSource.includes('PROTOCOL_VERSION')) {
    throw new Error('bpy_worker.py 内容异常：缺少 PROTOCOL_VERSION');
}

await build({
    entryPoints: [path.join(ELECTRON_ROOT, 'src', 'workers', 'blenderWorker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: output,
    alias: { '@': SERVER_SRC },
    define: {
        'import.meta.url': '__blenderImportMetaUrl',
        __BPY_WORKER_SOURCE__: JSON.stringify(bpyWorkerSource),
    },
    banner: {
        js: [
            "const { pathToFileURL: __blenderPathToFileURL } = require('node:url');",
            'const __blenderImportMetaUrl = __blenderPathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});
const stat = await fs.stat(output);
if (!stat.size) throw new Error('blenderWorker.cjs 构建产物为空');
console.log('Blender worker build verified: dist/workers/blenderWorker.cjs');
