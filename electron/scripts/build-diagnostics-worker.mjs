/** 构建独立诊断 Worker；解析器与编译器全部进入 Worker bundle。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');
await fs.mkdir(workersDir, { recursive: true });

await build({
    entryPoints: [path.join(ELECTRON_ROOT, 'src', 'workers', 'diagnosticsWorker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'diagnosticsWorker.cjs'),
    alias: { '@': path.resolve(ELECTRON_ROOT, '..', 'server', 'src') },
    logLevel: 'info',
});
