import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');
await fs.mkdir(workersDir, { recursive: true });

await build({
    entryPoints: [path.join(ELECTRON_ROOT, 'src', 'workers', 'likeC4Worker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'likec4Worker.cjs'),
    alias: {
        '@': path.resolve(ELECTRON_ROOT, '..', 'server', 'src'),
        likec4: path.resolve(ELECTRON_ROOT, '..', 'server', 'node_modules', 'likec4', 'dist', 'index.mjs'),
    },
    define: { 'import.meta.url': '__likeC4ImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __likeC4PathToFileURL } = require('node:url');",
            'const __likeC4ImportMetaUrl = __likeC4PathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});
