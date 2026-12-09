/** 构建独立文档 Markdown Worker；docling.rs N-API 保持运行时 require。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const SERVER_SRC = path.resolve(ELECTRON_ROOT, '..', 'server', 'src');
const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');
await fs.mkdir(workersDir, { recursive: true });
const output = path.join(workersDir, 'documentWorker.cjs');
await fs.rm(output, { force: true });
await build({
    entryPoints: [path.join(SERVER_SRC, 'document', 'documentWorkerMain.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: output,
    alias: { '@': SERVER_SRC },
    external: ['docling.rs'],
    define: { 'import.meta.url': '__documentImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __documentPathToFileURL } = require('node:url');",
            "const __documentNodePath = require('node:path');",
            "if (process.resourcesPath) module.paths.unshift(__documentNodePath.join(process.resourcesPath, 'app.asar', 'node_modules'));",
            'const __documentImportMetaUrl = __documentPathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});
const stat = await fs.stat(output);
if (!stat.size) throw new Error('documentWorker.cjs 构建产物为空');
console.log('Document worker build verified: dist/workers/documentWorker.cjs');
