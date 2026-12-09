/**
 * 打包产物自检探针。
 *
 * 由 verify-package.mjs 用打包后的 Electron 以 Node 模式执行：
 *   ELECTRON_RUN_AS_NODE=1 VERIFY_RESOURCES=<...>/resources "DeepSeek IDE Agent.exe" package-probe.cjs
 *
 * 只做只读检查，验证离线环境下 Agent 依赖的资源与原生模块都能真正加载：
 *   asar 入口 / 渲染层 / workers / 3D 运行时 / 配置与技能 / Playwright MCP / DuckDB / node-pty / 浏览器
 */
const fs = require('node:fs');
const path = require('node:path');

const resources = process.env.VERIFY_RESOURCES;
if (!resources || !fs.existsSync(resources)) {
    console.error('VERIFY_RESOURCES is missing or does not exist:', resources);
    process.exit(2);
}

const asar = path.join(resources, 'app.asar');
const results = [];

function report(name, ok, detail = '') {
    results.push({ name, ok });
    console.log(`@@CHECK@@ ${JSON.stringify({ name, ok, detail: String(detail).slice(0, 800) })}`);
}

function check(name, fn) {
    try {
        const detail = fn();
        report(name, true, detail || '');
    } catch (error) {
        report(name, false, error && error.message ? error.message : String(error));
    }
}

async function checkAsync(name, fn) {
    try {
        const detail = await fn();
        report(name, true, detail || '');
    } catch (error) {
        report(name, false, error && error.message ? error.message : String(error));
    }
}

function requireFromAsar(id) {
    return require(path.join(asar, 'node_modules', id));
}

function asarPath(...parts) {
    return path.join(asar, ...parts);
}

function probeWorkerPing(fileName, withSession = false) {
    const entry = path.join(resources, 'workers', fileName);
    if (!fs.existsSync(entry)) return Promise.reject(new Error(`missing ${entry}`));
    const { spawn } = require('node:child_process');
    const os = require('node:os');
    const sessionId = `probe-${path.basename(fileName)}-${process.pid}`;
    const sessionDir = path.join(os.tmpdir(), sessionId);
    if (withSession) fs.mkdirSync(sessionDir, { recursive: true });
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_PATH;
    if (withSession) {
        env.AGENT_SESSION_ID = sessionId;
        env.AGENT_SESSION_DIR = sessionDir;
        if (fileName.startsWith('image')) {
            env.IMAGE_SESSION_ID = sessionId;
            env.IMAGE_SESSION_DIR = sessionDir;
        }
    }
    const child = spawn(process.execPath, [entry], {
        cwd: os.tmpdir(), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    return new Promise((resolve, reject) => {
        let buffer = '';
        let stderr = '';
        let settled = false;
        const finish = (error, detail) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { child.stdin.end(); } catch { /* ignore */ }
            try { child.kill(); } catch { /* ignore */ }
            if (withSession) fs.rmSync(sessionDir, { recursive: true, force: true });
            if (error) reject(error); else resolve(detail);
        };
        const timer = setTimeout(() => finish(new Error(`${fileName} ready/ping timed out; stderr=${stderr.slice(-400)}`)), 20_000);
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', (error) => finish(error));
        child.once('exit', (code) => {
            if (!settled) finish(new Error(`${fileName} exited early (code=${code}); stderr=${stderr.slice(-400)}`));
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, index).trim();
                buffer = buffer.slice(index + 1);
                if (!line) continue;
                let message;
                try { message = JSON.parse(line); } catch { continue; }
                if (message.type === 'ready') {
                    if (withSession && message.sessionId !== sessionId) {
                        finish(new Error(`${fileName} session mismatch: ${message.sessionId}`));
                        return;
                    }
                    child.stdin.write(`${JSON.stringify({
                        id: 1,
                        op: 'ping',
                        ...(withSession ? { sessionId, sessionDir } : {}),
                    })}\n`);
                }
                if (message.id === 1) {
                    if (!message.ok || !message.result || message.result.pong !== true
                        || (withSession && message.sessionId !== sessionId && message.result.sessionId !== sessionId)) {
                        finish(new Error(`unexpected ${fileName} reply: ${JSON.stringify(message)}`));
                        return;
                    }
                    finish(null, 'neutral cwd + NDJSON ready/ping OK');
                    return;
                }
            }
        });
    });
}

function probeDocumentQualityOffline() {
    const { spawn } = require('node:child_process');
    const os = require('node:os');
    const entry = path.join(resources, 'workers', 'documentWorker.cjs');
    const fixture = path.resolve(__dirname, '../../server/src/document/__fixtures__/sample.pdf');
    if (!fs.existsSync(entry) || !fs.existsSync(fixture)) return Promise.reject(new Error('document worker or PDF fixture missing'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'document-offline-probe-'));
    const sessionId = 'offline-quality';
    const sessionDir = path.join(root, 'session');
    const emptyHome = path.join(root, 'empty-home');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(emptyHome, { recursive: true });
    const env = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        AGENT_SESSION_ID: sessionId,
        AGENT_SESSION_DIR: sessionDir,
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        PROJECT_ROOT: root,
    };
    // 禁止回退到开发机缓存或用户手工指定的模型；只能使用打包 resources。
    for (const name of [
        'DOCLING_RS_HOME', 'DOCLING_RS_MODELS_DIR', 'DOCLING_LAYOUT_ONNX',
        'DOCLING_TABLEFORMER_ENCODER', 'DOCLING_TABLEFORMER_DECODER', 'DOCLING_TABLEFORMER_BBOX',
    ]) delete env[name];
    const child = spawn(process.execPath, [entry], {
        cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    return new Promise((resolve, reject) => {
        let buffer = '';
        let stderr = '';
        let settled = false;
        const finish = (error, detail) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const cleanup = () => {
                try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best-effort temp cleanup */ }
            };
            if (child.exitCode !== null || child.signalCode !== null) cleanup();
            else child.once('exit', cleanup);
            try { child.stdin.end(); } catch { /* ignore */ }
            try { child.kill(); } catch { /* ignore */ }
            // 先交付结果，再等待子进程退出后清理 cwd；Windows 下提前 rm 会 EBUSY。
            if (error) reject(error); else resolve(detail);
        };
        const timer = setTimeout(() => finish(new Error(`offline PDF quality timed out; stderr=${stderr.slice(-800)}`)), 120_000);
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', (error) => finish(error));
        child.once('exit', (code) => {
            if (!settled) finish(new Error(`document worker exited early (code=${code}); stderr=${stderr.slice(-800)}`));
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, index).trim();
                buffer = buffer.slice(index + 1);
                if (!line) continue;
                let message;
                try { message = JSON.parse(line); } catch { continue; }
                if (message.type === 'ready') {
                    const outputPath = path.join(sessionDir, 'quality.md');
                    child.stdin.write(`${JSON.stringify({
                        id: 1, op: 'convert', sessionId, sessionDir,
                        payload: { sessionId, sessionDir, inputPath: fixture, outputPath, mode: 'quality' },
                    })}\n`);
                }
                if (message.id !== 1) continue;
                try {
                    if (!message.ok) throw new Error(JSON.stringify(message.error));
                    const result = message.result;
                    const markdown = fs.readFileSync(result.outputPath, 'utf8');
                    const left = markdown.indexOf('Left column');
                    const right = markdown.indexOf('Right column');
                    const conclusion = markdown.indexOf('5. Conclusion');
                    if (!(left >= 0 && left < right && right < conclusion)) {
                        throw new Error('offline quality reading order is still incorrect');
                    }
                    if (!(result.headings > 0 && result.tableRows > 0) || !markdown.includes('| Metric |')) {
                        throw new Error('offline quality did not preserve headings/table');
                    }
                    finish(null, `offline PDF quality OK (${result.headings} headings, ${result.tableRows} table rows, ${result.durationMs}ms)`);
                } catch (error) {
                    finish(error);
                }
                return;
            }
        });
    });
}

function probeTypescriptWorker() {
    const os = require('node:os');
    const { Worker } = require('node:worker_threads');
    const entry = path.join(resources, 'workers', 'typescriptProgramCheck.worker.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typescript-worker-probe-'));
    const fullPath = path.join(root, 'sample.ts');
    fs.writeFileSync(fullPath, 'const value: string = 123;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { noEmit: true, strict: true }, include: ['sample.ts'],
    }), 'utf8');
    const sessionId = `typescript-probe-${process.pid}`;
    const worker = new Worker(entry, { workerData: { sessionId } });
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, detail) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            void worker.terminate();
            fs.rmSync(root, { recursive: true, force: true });
            if (error) reject(error); else resolve(detail);
        };
        const timer = setTimeout(() => finish(new Error('typescript worker diagnostics timed out')), 20_000);
        worker.on('error', (error) => finish(error));
        worker.on('exit', (code) => {
            if (!settled) finish(new Error(`typescript worker exited early (code=${code})`));
        });
        worker.on('message', (message) => {
            if (message.requestId !== 1) return;
            if (!message.ok || message.hasTsconfig !== true || !(message.errorCount > 0)
                || !Array.isArray(message.diagnostics) || message.diagnostics.length === 0) {
                finish(new Error(`unexpected TypeScript diagnostics: ${JSON.stringify(message)}`));
                return;
            }
            finish(null, `runtime TypeScript diagnostics OK (${message.errorCount} error)`);
        });
        worker.postMessage({ requestId: 1, fullPath, sessionId });
    });
}


function resolveBrowserChannel() {
    const env = process.env;
    const programFiles = env.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || '';
    const candidates = [
        ['chrome', [
            path.join(programFiles, 'Google/Chrome/Application/chrome.exe'),
            path.join(programFilesX86, 'Google/Chrome/Application/chrome.exe'),
            localAppData ? path.join(localAppData, 'Google/Chrome/Application/chrome.exe') : '',
        ]],
        ['msedge', [
            path.join(programFilesX86, 'Microsoft/Edge/Application/msedge.exe'),
            path.join(programFiles, 'Microsoft/Edge/Application/msedge.exe'),
            localAppData ? path.join(localAppData, 'Microsoft/Edge/Application/msedge.exe') : '',
        ]],
    ];
    for (const [channel, paths] of candidates) {
        if (paths.some((candidate) => candidate && fs.existsSync(candidate))) return channel;
    }
    return null;
}

async function main() {
    check('asar:dist/main/index.js', () => {
        const entry = asarPath('dist', 'main', 'index.js');
        if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
        return `${fs.statSync(entry).size} bytes`;
    });

    check('asar:dist/preload.cjs', () => {
        const preload = asarPath('dist', 'preload.cjs');
        if (!fs.existsSync(preload)) throw new Error(`missing ${preload}`);
        return `${fs.statSync(preload).size} bytes`;
    });

    check('asar:renderer', () => {
        const indexHtml = asarPath('dist', 'renderer', 'index.html');
        if (!fs.existsSync(indexHtml)) throw new Error(`missing ${indexHtml}`);
        const html = fs.readFileSync(indexHtml, 'utf8');
        if (!/<script[^>]+src="\.\/assets\//.test(html)) {
            throw new Error('renderer index.html does not reference relative ./assets (file:// load would 404)');
        }
        if (!fs.existsSync(asarPath('dist', 'renderer', 'assets'))) {
            throw new Error('renderer assets directory missing');
        }
        return 'relative asset paths OK';
    });

    check('resources:workers', () => {
        const names = ['agentWorker.cjs', 'agentWorkerModulePaths.cjs', 'imageWorker.cjs', 'documentWorker.cjs', 'officeWorker.cjs', 'workflowWorker.cjs', 'duckdbWorker.cjs', 'pgWorker.cjs', 'esbTcpWorker.cjs', 'playwrightMcpWorker.cjs', 'agentDesktopMcpWorker.cjs', 'terminalWorker.cjs', 'diagnosticsWorker.cjs', 'fileTreeWorker.cjs', 'gitDiffWorker.cjs', 'typescriptProgramCheck.worker.mjs', 'likec4Worker.cjs'];
        const missing = names.filter((name) => !fs.existsSync(path.join(resources, 'workers', name)));
        if (missing.length) throw new Error(`missing workers: ${missing.join(', ')}`);
        return names.join(', ');
    });

    check('resources:three', () => {
        const runtime = path.join(resources, 'three', 'scene-runtime.js');
        if (!fs.existsSync(runtime)) throw new Error(`missing ${runtime}`);
        return `${fs.statSync(runtime).size} bytes`;
    });

    check('resources:config', () => {
        const mainAgent = path.join(resources, 'config', 'main-agent.json');
        const evaluator = path.join(resources, 'config', 'evaluator-agent.json');
        for (const file of [mainAgent, evaluator]) {
            if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
        }
        const skillsDir = path.join(resources, 'config', 'skills');
        const skills = fs.readdirSync(skillsDir).filter((name) => {
            return fs.existsSync(path.join(skillsDir, name, 'SKILL.md'));
        });
        if (skills.length < 5) throw new Error(`only ${skills.length} built-in skills packaged`);
        JSON.parse(fs.readFileSync(mainAgent, 'utf8'));
        return `${skills.length} skills`;
    });

    check('resources:.env-absent', () => {
        const envFile = path.join(resources, '.env');
        if (fs.existsSync(envFile)) throw new Error(`secret .env must not be packaged: ${envFile}`);
        return 'not packaged (userData only)';
    });

    check('native:node-pty', () => {
        const binary = path.join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'pty.node');
        if (!fs.existsSync(binary)) throw new Error(`missing ${binary}`);
        const pty = requireFromAsar('node-pty');
        return typeof pty.spawn === 'function' ? 'module + prebuild OK' : 'module loaded';
    });

    check('native:sharp', () => {
        const libDir = path.join(resources, 'app.asar.unpacked', 'node_modules', '@img', 'sharp-win32-x64', 'lib');
        const binding = fs.readdirSync(libDir).find((name) => /^sharp-win32-x64(?:-.*)?\.node$/.test(name));
        if (!binding) throw new Error(`missing versioned sharp binding under ${libDir}`);
        const image = requireFromAsar('sharp');
        return typeof image === 'function' ? `module + ${binding} OK` : 'module loaded';
    });

    await checkAsync('runtime:agent-worker-sharp-resolution', async () => {
        const helper = path.join(resources, 'workers', 'agentWorkerModulePaths.cjs');
        if (!fs.existsSync(helper)) throw new Error(`missing external worker module-path helper: ${helper}`);
        const initAgentWorkerModulePaths = require(helper);
        const roots = initAgentWorkerModulePaths();
        if (!roots.length) throw new Error('agent worker module-path helper added no packaged node_modules');

        // Use the exact external worker's require context. The probe script itself is
        // executed from the development tree, so a plain require() could accidentally
        // find the development sharp installation and produce a false positive.
        const { createRequire } = require('node:module');
        const workerRequire = createRequire(path.join(resources, 'workers', 'agentWorker.cjs'));
        const sharpPath = workerRequire.resolve('sharp');
        const resourcesRoot = path.resolve(resources);
        if (!sharpPath.startsWith(resourcesRoot + path.sep)) {
            throw new Error(`sharp resolved outside production resources: ${sharpPath}`);
        }
        const sharp = workerRequire('sharp');
        const png = await sharp({
            create: { width: 1, height: 1, channels: 3, background: { r: 255, g: 255, b: 255 } },
        }).png().toBuffer();
        if (!png || png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) {
            throw new Error('sharp loaded but did not produce a valid PNG');
        }
        return `worker require + native render OK (${sharpPath})`;
    });

    check('resources:docling-models', () => {
        const models = path.join(resources, 'docling-models');
        const required = [
            'layout_heron_int8.onnx', 'layout_heron.onnx', 'MODELS_NOTICE.md', 'SHA256SUMS',
            'LICENSE-Apache-2.0.txt', 'LICENSE-CDLA-Permissive-2.0.txt',
            'tableformer/encoder_fp16.onnx', 'tableformer/decoder_int8.onnx',
            'tableformer/bbox.onnx', 'tableformer/bbox.onnx.data',
        ];
        const missing = required.filter(file => !fs.existsSync(path.join(models, file)));
        if (missing.length) throw new Error(`missing offline models: ${missing.join(', ')}`);
        return `${required.length} model/license files packaged`;
    });

    check('resources:docling-runtime', () => {
        const nativeDir = path.join(
            resources,
            'app.asar.unpacked',
            'node_modules',
            'docling.rs-win32-x64-msvc',
        );
        const required = [
            'docling-rs.win32-x64-msvc.node',
            'DirectML.dll',
            'msvcp140.dll',
            'msvcp140_1.dll',
            'vcruntime140.dll',
            'vcruntime140_1.dll',
        ];
        const missing = required.filter((name) => !fs.existsSync(path.join(nativeDir, name)));
        if (missing.length) throw new Error(`missing docling native runtime: ${missing.join(', ')}`);

        for (const name of required) {
            const file = path.join(nativeDir, name);
            const buffer = fs.readFileSync(file);
            if (buffer.length < 0x100 || buffer.readUInt16LE(0) !== 0x5a4d) {
                throw new Error(`${name} is not a valid PE file`);
            }
            const peOffset = buffer.readUInt32LE(0x3c);
            if (peOffset <= 0 || peOffset + 6 > buffer.length
                || buffer.readUInt32LE(peOffset) !== 0x00004550) {
                throw new Error(`${name} has no valid PE signature`);
            }
            const machine = buffer.readUInt16LE(peOffset + 4);
            if (machine !== 0x8664) {
                throw new Error(`${name} PE machine is 0x${machine.toString(16)}, expected x64 0x8664`);
            }
        }
        return `${required.length} x64 native/runtime files packaged beside docling.rs`;
    });

    check('native:docling-rs', () => {
        const api = requireFromAsar('docling.rs');
        const result = api.convert({ name: 'probe.md', data: Buffer.from('# Packaged probe\n') });
        if (!result.content.includes('# Packaged probe')) throw new Error('docling.rs minimal conversion failed');
        return 'module + N-API conversion OK';
    });

    check('native:duckdb', () => {
        const binding = path.join(
            resources,
            'app.asar.unpacked',
            'node_modules',
            '@duckdb',
            'node-bindings-win32-x64',
            'duckdb.node',
        );
        if (!fs.existsSync(binding)) throw new Error(`missing ${binding}`);
        const api = requireFromAsar('@duckdb/node-api');
        return api && api.DuckDBInstance ? 'module + binding OK' : 'module loaded';
    });

    check('module:playwright-mcp', () => {
        const cli = asarPath('node_modules', '@playwright', 'mcp', 'cli.js');
        if (!fs.existsSync(cli)) throw new Error(`missing ${cli}`);
        const coreBundle = asarPath('node_modules', 'playwright-core', 'lib', 'coreBundle.js');
        if (!fs.existsSync(coreBundle)) {
            throw new Error('playwright-core/lib/coreBundle.js missing (Playwright MCP cannot start)');
        }
        const pkg = JSON.parse(fs.readFileSync(asarPath('node_modules', '@playwright', 'mcp', 'package.json'), 'utf8'));
        return `@playwright/mcp ${pkg.version}`;
    });

    await checkAsync('runtime:duckdb-query', async () => {
        const { DuckDBInstance } = requireFromAsar('@duckdb/node-api');
        const instance = await DuckDBInstance.create(':memory:');
        const connection = await instance.connect();
        try {
            const reader = await connection.runAndReadAll('SELECT 42 AS answer');
            const rows = reader.getRowObjects();
            if (!rows.length || Number(rows[0].answer) !== 42) {
                throw new Error(`unexpected DuckDB result: ${JSON.stringify(rows)}`);
            }
            return 'SELECT 42 OK';
        } finally {
            try { connection.closeSync(); } catch { /* ignore */ }
            try { instance.closeSync(); } catch { /* ignore */ }
        }
    });

    await checkAsync('runtime:image-worker', () => probeWorkerPing('imageWorker.cjs', true));
    await checkAsync('runtime:document-worker', () => probeWorkerPing('documentWorker.cjs', true));
    await checkAsync('runtime:document-pdf-quality-offline', () => probeDocumentQualityOffline());
    await checkAsync('runtime:typescript-worker', () => probeTypescriptWorker());

    await checkAsync('runtime:pg-worker', async () => {
        const entry = path.join(resources, 'workers', 'pgWorker.cjs');
        if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
        const { spawn } = require('node:child_process');
        const os = require('node:os');
        const sessionId = `package-probe-pg-${process.pid}`;
        const sessionDir = path.join(os.tmpdir(), sessionId);
        fs.mkdirSync(sessionDir, { recursive: true });
        const child = spawn(process.execPath, [entry], {
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                AGENT_SESSION_ID: sessionId,
                AGENT_SESSION_DIR: sessionDir,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        try {
            const pong = await new Promise((resolve, reject) => {
                let buffer = '';
                const timer = setTimeout(() => {
                    reject(new Error(`pg worker handshake timed out; stderr=${stderr.slice(-400)}`));
                }, 15_000);
                child.once('exit', (code) => {
                    clearTimeout(timer);
                    reject(new Error(`pg worker exited early (code=${code}); stderr=${stderr.slice(-400)}`));
                });
                child.stdout.setEncoding('utf8');
                child.stdout.on('data', (chunk) => {
                    buffer += chunk;
                    let index;
                    while ((index = buffer.indexOf('\n')) >= 0) {
                        const line = buffer.slice(0, index).trim();
                        buffer = buffer.slice(index + 1);
                        if (!line) continue;
                        let message;
                        try {
                            message = JSON.parse(line);
                        } catch {
                            continue;
                        }
                        if (message.type === 'ready') {
                            if (message.agentSessionId !== sessionId) {
                                clearTimeout(timer);
                                reject(new Error(`pg worker session mismatch: ${message.agentSessionId}`));
                                return;
                            }
                            child.stdin.write(`${JSON.stringify({
                                id: 1,
                                op: 'ping',
                                agentSessionId: sessionId,
                                agentSessionDir: sessionDir,
                            })}\n`);
                        }
                        if (message.id === 1) {
                            clearTimeout(timer);
                            resolve(message);
                            return;
                        }
                    }
                });
            });
            if (!pong.ok || !pong.result || pong.result.pong !== true
                || pong.result.agentSessionId !== sessionId) {
                throw new Error(`unexpected pg worker reply: ${JSON.stringify(pong)}`);
            }
            return 'NDJSON session handshake OK';
        } finally {
            try { child.stdin.end(); } catch { /* ignore */ }
            try { child.kill(); } catch { /* ignore */ }
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
    });

    await checkAsync('runtime:office-worker', async () => {
        const entry = path.join(resources, 'workers', 'officeWorker.cjs');
        if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
        const { spawn } = require('node:child_process');
        const sessionId = `package-probe-office-${process.pid}`;
        const sessionDir = path.join(require('node:os').tmpdir(), sessionId);
        fs.mkdirSync(sessionDir, { recursive: true });
        const child = spawn(process.execPath, [entry], {
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                AGENT_SESSION_ID: sessionId,
                AGENT_SESSION_DIR: sessionDir,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        try {
            const pong = await new Promise((resolve, reject) => {
                let buffer = '';
                const timer = setTimeout(() => {
                    reject(new Error(`office worker handshake timed out; stderr=${stderr.slice(-400)}`));
                }, 15_000);
                child.once('exit', (code) => {
                    clearTimeout(timer);
                    reject(new Error(`office worker exited early (code=${code}); stderr=${stderr.slice(-400)}`));
                });
                child.stdout.setEncoding('utf8');
                child.stdout.on('data', (chunk) => {
                    buffer += chunk;
                    let index;
                    while ((index = buffer.indexOf('\n')) >= 0) {
                        const line = buffer.slice(0, index).trim();
                        buffer = buffer.slice(index + 1);
                        if (!line) continue;
                        let message;
                        try { message = JSON.parse(line); } catch { continue; }
                        if (message.type === 'ready') {
                            if (message.sessionId !== sessionId) {
                                clearTimeout(timer);
                                reject(new Error(`office worker session mismatch: ${message.sessionId}`));
                                return;
                            }
                            child.stdin.write(`${JSON.stringify({ id: 1, op: 'ping', sessionId, sessionDir })}\n`);
                        }
                        if (message.id === 1) {
                            clearTimeout(timer);
                            resolve(message);
                            return;
                        }
                    }
                });
            });
            if (!pong.ok || !pong.result || pong.result.pong !== true || pong.result.sessionId !== sessionId) {
                throw new Error(`unexpected office worker reply: ${JSON.stringify(pong)}`);
            }
            return 'NDJSON session handshake OK';
        } finally {
            try { child.stdin.end(); } catch { /* ignore */ }
            try { child.kill(); } catch { /* ignore */ }
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
    });

    await checkAsync('runtime:esb-tcp-worker', async () => {
        const entry = path.join(resources, 'workers', 'esbTcpWorker.cjs');
        if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
        const { spawn } = require('node:child_process');
        const { createServer } = require('node:net');
        const os = require('node:os');
        const sessionId = `package-probe-esb-${process.pid}`;
        const sessionDir = path.join(os.tmpdir(), sessionId);
        fs.mkdirSync(sessionDir, { recursive: true });
        const server = createServer((socket) => {
            // ishead=true + msglength=5：总长 = 5(头) + 4(body) = 9 → "00009" + "PONG"
            socket.once('data', () => socket.end('00009PONG'));
        });
        const port = await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve(server.address().port));
        });
        const child = spawn(process.execPath, [entry], {
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                AGENT_SESSION_ID: sessionId,
                AGENT_SESSION_DIR: sessionDir,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        try {
            const reply = await new Promise((resolve, reject) => {
                let buffer = '';
                let sequence = 0;
                const timer = setTimeout(() => {
                    reject(new Error(`esb-tcp worker handshake timed out; stderr=${stderr.slice(-400)}`));
                }, 15_000);
                const sendRequest = (op, payload) => {
                    child.stdin.write(`${JSON.stringify({
                        id: ++sequence,
                        op,
                        payload,
                        agentSessionId: sessionId,
                        agentSessionDir: sessionDir,
                    })}\n`);
                };
                child.once('exit', (code) => {
                    clearTimeout(timer);
                    reject(new Error(`esb-tcp worker exited early (code=${code}); stderr=${stderr.slice(-400)}`));
                });
                child.stdout.setEncoding('utf8');
                child.stdout.on('data', (chunk) => {
                    buffer += chunk;
                    let index;
                    while ((index = buffer.indexOf('\n')) >= 0) {
                        const line = buffer.slice(0, index).trim();
                        buffer = buffer.slice(index + 1);
                        if (!line) continue;
                        let message;
                        try {
                            message = JSON.parse(line);
                        } catch {
                            continue;
                        }
                        if (message.type === 'ready') {
                            if (message.agentSessionId !== sessionId) {
                                clearTimeout(timer);
                                reject(new Error(`esb-tcp worker session mismatch: ${message.agentSessionId}`));
                                return;
                            }
                            sendRequest('session.send', {
                                sessionId: 'probe',
                                config: {
                                    sessionId: 'probe',
                                    host: '127.0.0.1',
                                    port,
                                    mode: 'SHORT',
                                    connectTimeoutMs: 3000,
                                    readTimeoutMs: 3000,
                                    protocol: { msglength: 5, strhead: true, ishead: true, encoding: 'UTF-8', maxBodyBytes: 1048576 },
                                },
                                request: { text: 'PING' },
                            });
                        }
                        if (message.id === 1) {
                            clearTimeout(timer);
                            resolve(message);
                            return;
                        }
                    }
                });
            });
            if (!reply.ok || !reply.result || reply.result.responseText !== 'PONG') {
                throw new Error(`unexpected esb-tcp worker reply: ${JSON.stringify(reply)}; stderr=${stderr.slice(-400)}`);
            }
            return 'TCP round-trip OK';
        } finally {
            server.close();
            try { child.stdin.end(); } catch { /* ignore */ }
            try { child.kill(); } catch { /* ignore */ }
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
    });

    await checkAsync('runtime:node-pty-spawn', async () => {
        const pty = requireFromAsar('node-pty');
        const output = await new Promise((resolve, reject) => {
            const child = pty.spawn(
                process.env.ComSpec || 'cmd.exe',
                ['/d', '/s', '/c', 'echo pty-ok'],
                {
                    name: 'xterm-color',
                    cols: 80,
                    rows: 24,
                    cwd: process.cwd(),
                    env: process.env,
                },
            );
            let data = '';
            const timer = setTimeout(() => reject(new Error('node-pty spawn timed out')), 10_000);
            child.onData((chunk) => { data += chunk; });
            child.onExit(() => { clearTimeout(timer); resolve(data); });
        });
        if (!output.includes('pty-ok')) throw new Error(`unexpected pty output: ${JSON.stringify(output.slice(0, 200))}`);
        return 'echo via ConPTY OK';
    });

    await checkAsync('runtime:browser', async () => {
        if (process.env.VERIFY_SKIP_BROWSER === '1') return 'skipped by --skip-browser';
        const playwright = requireFromAsar('playwright');
        const args = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'];
        let browser = null;
        let channel = 'bundled-chromium';
        try {
            browser = await playwright.chromium.launch({ headless: true, args });
        } catch (error) {
            const fallback = resolveBrowserChannel();
            if (!fallback) {
                throw new Error(
                    'no usable Chromium: bundled Playwright browser missing and neither Chrome nor Edge detected '
                    + `(${error && error.message ? error.message.split('\n')[0] : error})`,
                );
            }
            channel = fallback;
            browser = await playwright.chromium.launch({ headless: true, args, channel: fallback });
        }
        try {
            const page = await browser.newPage();
            await page.goto('data:text/html,<html><body>probe</body></html>');
            const webgl = await page.evaluate(() => {
                const canvas = document.createElement('canvas');
                return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
            });
            if (!webgl) throw new Error('browser launched but WebGL is unavailable');
            return `${channel} + WebGL OK`;
        } finally {
            await browser.close().catch(() => undefined);
        }
    });

    const failed = results.filter((item) => !item.ok);
    console.log(`@@SUMMARY@@ ${JSON.stringify({ total: results.length, failed: failed.length })}`);
    process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
    console.error('probe crashed:', error);
    process.exit(2);
});
