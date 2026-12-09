/** 构建会话级 Office Worker；officecli 二进制仍由 OfficeCliService 在 worker 内解析。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const SERVER_SRC = path.resolve(ELECTRON_ROOT, '..', 'server', 'src');
const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');
await fs.mkdir(workersDir, { recursive: true });
const output = path.join(workersDir, 'officeWorker.cjs');
await fs.rm(output, { force: true });
await build({
    entryPoints: [path.join(SERVER_SRC, 'office', 'officeWorkerMain.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: output,
    alias: { '@': SERVER_SRC },
    define: { 'import.meta.url': '__officeImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __officePathToFileURL } = require('node:url');",
            'const __officeImportMetaUrl = __officePathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});
const stat = await fs.stat(output);
if (!stat.size) throw new Error('officeWorker.cjs 构建产物为空');
console.log('Office worker build verified: dist/workers/officeWorker.cjs');
