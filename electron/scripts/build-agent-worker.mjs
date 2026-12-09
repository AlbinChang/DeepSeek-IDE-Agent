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

const productionModulePathsHelper = path.join(workersDir, 'agentWorkerModulePaths.cjs');
await fs.writeFile(productionModulePathsHelper, `/**
 * Adds packaged Node modules to an external worker's require() search paths.
 * electron-builder keeps JS dependencies inside app.asar and unpacks native
 * packages under app.asar.unpacked; resources/workers/agentWorker.cjs is
 * outside both directories, so it cannot resolve them by normal node_modules
 * traversal alone.
 */
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');

module.exports = function initAgentWorkerModulePaths() {
    const resourceRoot = process.resourcesPath || path.resolve(__dirname, '..');
    const candidates = [
        path.join(resourceRoot, 'app.asar', 'node_modules'),
        path.join(resourceRoot, 'app.asar.unpacked', 'node_modules'),
        path.join(resourceRoot, 'node_modules'),
    ];
    const existing = candidates.filter((candidate) => fs.existsSync(candidate));
    if (existing.length === 0) return [];

    const delimiter = process.platform === 'win32' ? ';' : ':';
    const previous = typeof process.env.NODE_PATH === 'string'
        ? process.env.NODE_PATH.split(delimiter).filter(Boolean)
        : [];
    process.env.NODE_PATH = [...new Set([...existing, ...previous])].join(delimiter);
    Module._initPaths();
    return existing;
};
`, 'utf8');

await build({
    entryPoints: [path.join(ELECTRON_ROOT, 'src', 'workers', 'agentWorker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: path.join(workersDir, 'agentWorker.cjs'),
    alias: {
        '@': SERVER_SRC,
        likec4: path.resolve(ELECTRON_ROOT, '..', 'server', 'node_modules', 'likec4', 'dist', 'index.mjs'),
    },
    external: ['playwright', 'playwright-core', 'sharp'],
    define: { 'import.meta.url': '__agentImportMetaUrl' },
    banner: {
        js: [
            "const { pathToFileURL: __agentPathToFileURL } = require('node:url');",
            'const __agentImportMetaUrl = __agentPathToFileURL(__filename).href;',
            "require('./agentWorkerModulePaths.cjs')();",
        ].join('\n'),
    },
    logLevel: 'info',
});

await fs.access(path.join(workersDir, 'agentWorker.cjs'));
await fs.access(productionModulePathsHelper);
console.log('Agent worker build verified: dist/workers/agentWorker.cjs');
