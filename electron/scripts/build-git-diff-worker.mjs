import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { productionModulePathsBanner } from './production-module-paths.mjs';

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
    // simple-git 保持 external（体积大且用动态 require）；worker 在 resources/workers 下
    // 只能靠 banner 注入 app.asar/node_modules 才能解析。
    external: ['simple-git'],
    define: { 'import.meta.url': 'gitDiffModuleUrl' },
    banner: {
        js: [
            productionModulePathsBanner(),
            'const gitDiffModuleUrl = require("url").pathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});
