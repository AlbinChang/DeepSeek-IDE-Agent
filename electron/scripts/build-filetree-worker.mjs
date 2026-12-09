import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');
await fs.mkdir(workersDir, { recursive: true });

await build({
    entryPoints: [path.join(ELECTRON_ROOT, 'src', 'workers', 'fileTreeWorker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'fileTreeWorker.cjs'),
    alias: { '@': path.resolve(ELECTRON_ROOT, '..', 'server', 'src') },
    logLevel: 'info',
});
