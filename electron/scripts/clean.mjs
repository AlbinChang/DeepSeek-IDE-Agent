/**
 * 清理上一轮构建产物。
 *
 * 打包前必须清空 electron/dist 与 client/dist：
 * esbuild / Vite 不会自动删除已不再产出的旧文件（例如改造前的 workers/*.js），
 * 残留文件会被 electron-builder 一起打进安装包，造成「源码已改、产物仍是旧逻辑」。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(ELECTRON_ROOT, '..');

const targets = [
    path.join(ELECTRON_ROOT, 'dist'),
    path.join(PROJECT_ROOT, 'client', 'dist'),
];

for (const target of targets) {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`[Clean] removed ${target}`);
}
