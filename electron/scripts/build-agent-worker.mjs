/** Build the one-session-per-process Agent worker. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const SERVER_SRC = path.resolve(ELECTRON_ROOT, '..', 'server', 'src');
const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');
await fs.mkdir(workersDir, { recursive: true });
await fs.rm(path.join(workersDir, 'agentWorker.js'), { force: true });

await build({
    entryPoints: [path.join(ELECTRON_ROOT, 'src', 'workers', 'agentWorker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'agentWorker.cjs'),
    alias: { '@': SERVER_SRC },
    external: ['playwright', 'playwright-core'],
    define: { 'import.meta.url': '__agentImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __agentPathToFileURL } = require('node:url');",
            'const __agentImportMetaUrl = __agentPathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});

await fs.access(path.join(workersDir, 'agentWorker.cjs'));
console.log('Agent worker build verified: dist/workers/agentWorker.cjs');
