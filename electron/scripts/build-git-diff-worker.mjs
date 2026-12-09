import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(__dirname, '..');
const workersDir = path.join(electronRoot, 'dist', 'workers');
await fs.mkdir(workersDir, { recursive: true });
await build({
    entryPoints: [path.join(electronRoot, 'src', 'workers', 'gitDiffWorker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'gitDiffWorker.cjs'),
    alias: { '@': path.resolve(electronRoot, '..', 'server', 'src') },
    external: ['simple-git'],
    define: { 'import.meta.url': 'gitDiffModuleUrl' },
    banner: { js: 'const gitDiffModuleUrl = require("url").pathToFileURL(__filename).href;' },
    logLevel: 'info',
});
