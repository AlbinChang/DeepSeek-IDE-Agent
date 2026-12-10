/** 构建独立诊断 Worker；解析器与编译器全部进入 Worker bundle。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { productionModulePathsBanner } from './production-module-paths.mjs';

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
    // SvgCheckService 会在引用外部资源时动态加载 PathUtils/FileIO；CJS bundle 里
    // import.meta.url 会被 esbuild 编译成空对象，必须显式注入，否则该路径下
    // fileURLToPath(undefined) 会在诊断请求中抛错。
    define: { 'import.meta.url': '__diagnosticsImportMetaUrl' },
    banner: {
        js: [
            productionModulePathsBanner(),
            "const { pathToFileURL: __diagnosticsPathToFileURL } = require('node:url');",
            'const __diagnosticsImportMetaUrl = __diagnosticsPathToFileURL(__filename).href;',
        ].join('\n'),
    },
    logLevel: 'info',
});
