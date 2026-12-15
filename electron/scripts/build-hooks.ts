/** 编译仅以 CommonJS 运行的构建钩子与产物自检探针。 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SOURCE = path.join(__dirname, 'package-probe.ts');
const PROBE_OUTPUT = path.join(__dirname, 'package-probe.cjs');
const AFTER_PACK_SOURCE = path.join(__dirname, 'after-pack-document-runtime.ts');
const AFTER_PACK_OUTPUT = path.join(__dirname, 'after-pack-document-runtime.cjs');

async function isStale(source: string, output: string): Promise<boolean> {
    try {
        const [sourceStat, outputStat] = await Promise.all([fs.stat(source), fs.stat(output)]);
        return outputStat.mtimeMs < sourceStat.mtimeMs;
    } catch {
        return true;
    }
}

export async function ensurePackageProbe(): Promise<string> {
    if (await isStale(PROBE_SOURCE, PROBE_OUTPUT)) {
        await build({
            entryPoints: [PROBE_SOURCE],
            outfile: PROBE_OUTPUT,
            bundle: true,
            platform: 'node',
            target: 'node20',
            format: 'cjs',
            logLevel: 'warning',
        });
    }
    return PROBE_OUTPUT;
}

export async function buildAfterPackHook(): Promise<void> {
    await build({
        entryPoints: [AFTER_PACK_SOURCE],
        outfile: AFTER_PACK_OUTPUT,
        bundle: true,
        platform: 'node',
        target: 'node20',
        format: 'cjs',
        footer: { js: 'module.exports = module.exports.default;' },
        logLevel: 'warning',
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await ensurePackageProbe();
    await buildAfterPackHook();
    console.log('Build hooks generated: package-probe.cjs, after-pack-document-runtime.cjs');
}
