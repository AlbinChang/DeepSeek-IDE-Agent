/** 将 TypeScript 项目级语法门禁 Worker 编译纳入生产 workers。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(__dirname, '..');
const source = path.resolve(electronRoot, '..', 'server', 'src', 'workers', 'typescriptProgramCheck.worker.ts');
const workersDir = path.join(electronRoot, 'dist', 'workers');
const output = path.join(workersDir, 'typescriptProgramCheck.worker.mjs');
await fs.mkdir(workersDir, { recursive: true });
await fs.rm(output, { force: true });
await build({ entryPoints: [source], outfile: output, bundle: true, platform: 'node', target: 'node20',
    format: 'esm', logLevel: 'info' });
const stat = await fs.stat(output);
if (!stat.size)
    throw new Error('typescriptProgramCheck.worker.mjs 构建产物为空');
console.log('TypeScript program-check worker verified: dist/workers/typescriptProgramCheck.worker.mjs');
