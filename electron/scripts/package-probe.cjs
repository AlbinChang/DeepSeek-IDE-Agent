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
        const names = ['agentWorker.cjs', 'workflowWorker.cjs', 'duckdbWorker.cjs', 'pgWorker.cjs', 'esbTcpWorker.cjs', 'playwrightMcpWorker.cjs', 'terminalWorker.cjs', 'diagnosticsWorker.cjs'];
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

    check('resources:.env', () => {
        const envFile = path.join(resources, '.env');
        if (!fs.existsSync(envFile)) throw new Error(`missing ${envFile}`);
        return `${fs.statSync(envFile).size} bytes`;
    });

    check('native:node-pty', () => {
        const binary = path.join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'pty.node');
        if (!fs.existsSync(binary)) throw new Error(`missing ${binary}`);
        const pty = requireFromAsar('node-pty');
        return typeof pty.spawn === 'function' ? 'module + prebuild OK' : 'module loaded';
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

    await checkAsync('runtime:pg-worker', async () => {
        const entry = path.join(resources, 'workers', 'pgWorker.cjs');
        if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, [entry], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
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
                            child.stdin.write(`${JSON.stringify({ id: 1, op: 'ping' })}\n`);
                        }
                        if (message.id === 1) {
                            clearTimeout(timer);
                            resolve(message);
                            return;
                        }
                    }
                });
            });
            if (!pong.ok || !pong.result || pong.result.pong !== true) {
                throw new Error(`unexpected pg worker reply: ${JSON.stringify(pong)}`);
            }
            return 'NDJSON handshake OK';
        } finally {
            try { child.stdin.end(); } catch { /* ignore */ }
            try { child.kill(); } catch { /* ignore */ }
        }
    });

    await checkAsync('runtime:esb-tcp-worker', async () => {
        const entry = path.join(resources, 'workers', 'esbTcpWorker.cjs');
        if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
        const { spawn } = require('node:child_process');
        const { createServer } = require('node:net');
        const server = createServer((socket) => {
            // ishead=true + msglength=5：总长 = 5(头) + 4(body) = 9 → "00009" + "PONG"
            socket.once('data', () => socket.end('00009PONG'));
        });
        const port = await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve(server.address().port));
        });
        const child = spawn(process.execPath, [entry], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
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
                    child.stdin.write(`${JSON.stringify({ id: ++sequence, op, payload })}\n`);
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
