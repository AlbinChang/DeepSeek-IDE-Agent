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
    const globalsPath = path.join(root, 'globals.ts');
    fs.writeFileSync(fullPath, 'const value: string = 123;\n', 'utf8');
    // 标准库可用性哨兵：缺少 lib.*.d.ts 时会报 "Cannot find name 'Promise' / 'Array'" 之类误报。
    fs.writeFileSync(globalsPath, 'const pending: Promise<number> = Promise.resolve(1);\nconst items: Array<number> = [1, 2];\n', 'utf8');
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { noEmit: true, strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'] },
        include: ['sample.ts', 'globals.ts'],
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
        const verifyGlobals = () => worker.postMessage({ requestId: 2, fullPath: globalsPath, sessionId });
        worker.on('message', (message) => {
            if (message.requestId === 1) {
                if (!message.ok || message.hasTsconfig !== true || !(message.errorCount > 0)
                    || !Array.isArray(message.diagnostics) || message.diagnostics.length === 0) {
                    finish(new Error(`unexpected TypeScript diagnostics: ${JSON.stringify(message)}`));
                    return;
                }
                const stdlibNoise = message.diagnostics.find((item) => /Cannot find name|Cannot find global type/i.test(item.message || ''));
                if (stdlibNoise) {
                    finish(new Error(`TypeScript stdlib noise in packaged diagnostics: ${JSON.stringify(stdlibNoise)}`));
                    return;
                }
                verifyGlobals();
                return;
            }
            if (message.requestId !== 2) return;
            if (!message.ok || message.errorCount !== 0) {
                finish(new Error(`TypeScript stdlib is missing in the packaged app: ${JSON.stringify(message)}`));
                return;
            }
            if (!message.defaultLib || !fs.existsSync(message.defaultLib)) {
                finish(new Error(`TypeScript default lib is not resolvable: ${message.defaultLib}`));
                return;
            }
            if (!path.resolve(message.defaultLib).startsWith(path.resolve(resources) + path.sep)) {
                finish(new Error(`TypeScript default lib resolved outside the packaged runtime: ${message.defaultLib}`));
                return;
            }
            finish(null, `runtime TypeScript ${message.typescriptVersion} diagnostics + stdlib OK`);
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
        const names = ['agentWorker.cjs', 'agentWorkerModulePaths.cjs', 'imageWorker.cjs', 'documentWorker.cjs', 'officeWorker.cjs', 'workflowWorker.cjs', 'duckdbWorker.cjs', 'pgWorker.cjs', 'esbTcpWorker.cjs', 'playwrightMcpWorker.cjs', 'agentDesktopMcpWorker.cjs', 'terminalWorker.cjs', 'diagnosticsWorker.cjs', 'fileTreeWorker.cjs', 'gitDiffWorker.cjs', 'typescriptProgramCheck.worker.mjs', 'likec4Worker.cjs', 'blenderWorker.cjs', 'opencv4Worker.cjs'];
        const missing = names.filter((name) => !fs.existsSync(path.join(resources, 'workers', name)));
if (missing.length) throw new Error(`missing workers: ${missing.join(', ')}`);
        return names.join(', ');
    });

    // 打包态真跑一次 OpenCV worker：验证 resources/workers 下的 bundle 能启动、
    // 能从 app.asar/node_modules 解析 external 的 opencv-wasm、并成功加载 opencv.wasm。
    // 只读探测（probe 不写文件），完成后主动 kill，不对其他 worker 发 shutdown。
    await checkAsync('opencv:worker-runtime', async () => {
        const { spawn } = require('node:child_process');
        const os = require('node:os');
        const workerPath = path.join(resources, 'workers', 'opencv4Worker.cjs');
        if (!fs.existsSync(workerPath)) throw new Error(`missing ${workerPath}`);
        const sessionId = 'package-probe-ocv';
        const sessionDir = os.tmpdir();
        const started = Date.now();
        const child = spawn(process.execPath, [workerPath], {
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                OPENCV_SESSION_ID: sessionId,
                OPENCV_SESSION_DIR: sessionDir,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });

        const result = await new Promise((resolve, reject) => {
            let buffer = '';
            let stderrTail = '';
            let sent = false;
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error(`opencv worker 未在 60s 内完成 probe；stderr=${stderrTail.slice(-500)}`));
            }, 60_000);
            const cleanup = () => {
                clearTimeout(timer);
                child.stdout.removeAllListeners();
                child.stderr.removeAllListeners();
                try { child.kill(); } catch { /* 已退出 */ }
            };
            child.stderr.setEncoding('utf8');
            child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk}`.slice(-2000); });
            child.on('error', (error) => { cleanup(); reject(error); });
            child.on('exit', (code) => {
                if (!sent && buffer.trim() === '') {
                    cleanup();
                    reject(new Error(`opencv worker 启动即退出（code=${code}）：${stderrTail.slice(-800)}`));
                }
            });
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (chunk) => {
                buffer += chunk;
                let index;
                while ((index = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, index).trim();
                    buffer = buffer.slice(index + 1);
                    if (!line) continue;
                    let message;
                    try { message = JSON.parse(line); } catch { continue; }
                    if (message.type === 'ready' && !sent) {
                        sent = true;
                        child.stdin.write(`${JSON.stringify({ sessionId, sessionDir, id: 1, op: 'probe', payload: {} })}\n`);
                        continue;
                    }
                    if (message.id === 1) {
                        cleanup();
                        if (!message.ok) {
                            reject(new Error(`probe 失败：${JSON.stringify(message.error)}`));
                            return;
                        }
                        resolve(message.result);
                        return;
                    }
                }
            });
        });

        const caps = result && result.capabilities ? result.capabilities : {};
        if (caps.Mat !== true || caps.ellipse !== true || caps.resize !== true) {
            throw new Error(`打包态 OpenCV 能力缺失：${JSON.stringify(caps)}`);
        }
        const ffmpegNote = result.ffmpeg && result.ffmpeg.available ? 'ffmpeg 可用' : 'ffmpeg 缺失（视频换脸不可用，符合预期）';
        return `pid=${result.pid} ${Date.now() - started}ms, wasm OK, ${ffmpegNote}`;
    });

check('resources:three', () => {
        const runtime = path.join(resources, 'three', 'scene-runtime.js');
        if (!fs.existsSync(runtime)) throw new Error(`missing ${runtime}`);
        return `${fs.statSync(runtime).size} bytes`;
    });

    check('resources:blender-venv', () => {
        // 阶段 0：bpy venv 改为可选安装，默认不随包（约 734MiB）。
        // 不存在 = 通过（工具会返回 BLENDER_UNAVAILABLE）；存在但缺 python 可执行文件 = 半打包，必须失败。
        const venv = path.join(resources, 'blender-venv');
        if (!fs.existsSync(venv)) return 'absent (optional; 按需安装见 tools/setup-blender-venv.ps1)';
        const python = path.join(venv, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
        if (!fs.existsSync(python)) throw new Error('resources/blender-venv 存在但缺少 python 可执行文件（半打包）');
        return `present: ${python}`;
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

    check('resources:typescript-runtime', () => {
        // electron-builder 的 excludedExts 会剔除 node_modules 下的 *.d.ts，
        // typescript 的标准库因此单独以 extraResources 形式随包分发。
        const libDir = path.join(resources, 'typescript-runtime', 'lib');
        const required = ['typescript.js', 'lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.esnext.d.ts', 'lib.es2022.full.d.ts'];
        const missing = required.filter((name) => !fs.existsSync(path.join(libDir, name)));
        if (missing.length) throw new Error(`missing TypeScript runtime files: ${missing.join(', ')}`);
        const ts = require(path.join(libDir, 'typescript.js'));
        if (typeof ts.createSourceFile !== 'function' || !ts.version) {
            throw new Error('TypeScript runtime module did not expose the compiler API');
        }
        const defaultLib = ts.getDefaultLibFilePath({ target: ts.ScriptTarget.ES2022 });
        if (!fs.existsSync(defaultLib)) throw new Error(`default lib is not resolvable: ${defaultLib}`);
        const source = ts.createSourceFile('probe.ts', 'const n: number = 1;', ts.ScriptTarget.Latest, true);
        if (!source || source.statements.length !== 1) throw new Error('TypeScript parser produced no statements');
        return `${ts.version}: ${required.length} files + parse OK`;
    });

    check('workers:module-resolution', () => {
        // 覆盖「声明了运行时依赖但没打进包」的回归：逐个 worker 抽取 bundle 里的裸 require，
        // 再到生产 node_modules（app.asar / app.asar.unpacked）里解析。
        const { createRequire } = require('node:module');
        const builtin = new Set(require('node:module').builtinModules);
        const unpackedModules = path.join(resources, 'app.asar.unpacked', 'node_modules');
        const packedModules = path.join(asar, 'node_modules');
        const searchPaths = [unpackedModules, packedModules];
        const optionalSpecs = [/^pnpapi$/, /^pg-native$/, /^@img\/sharp-libvips-dev/];
        const workerNames = fs.readdirSync(path.join(resources, 'workers'))
            .filter((name) => /\.(cjs|mjs)$/.test(name));
        const problems = [];
        const perWorker = [];
        for (const worker of workerNames) {
            const entry = path.join(resources, 'workers', worker);
            const source = fs.readFileSync(entry, 'utf8');
            const names = new Set();
            const pattern = /\brequire\(\s*["']([^"']+)["']\s*\)/g;
            let match;
            while ((match = pattern.exec(source))) {
                const spec = match[1];
                if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || builtin.has(spec)) continue;
                if (optionalSpecs.some((re) => re.test(spec))) continue;
                names.add(spec);
            }
            if (names.size === 0) continue;
            const workerRequire = createRequire(entry);
            for (const spec of names) {
                try {
                    workerRequire.resolve(spec, { paths: searchPaths });
                } catch {
                    problems.push(`${worker}:${spec}`);
                }
            }
            perWorker.push(`${worker}(${names.size})`);
        }
        if (problems.length) throw new Error(`unpackaged worker requires: ${problems.join(', ')}`);
        return perWorker.join(', ');
    });

    check('workers:production-module-paths', () => {
        // 这些 bundle 保留了 external / 动态 require，必须带生产模块解析引导
        // （simple-git、ajv runtime 等只存在于 app.asar/node_modules）。
        const required = ['gitDiffWorker.cjs', 'workflowWorker.cjs', 'playwrightMcpWorker.cjs', 'agentDesktopMcpWorker.cjs'];
        const missing = required.filter((name) => {
            const source = fs.readFileSync(path.join(resources, 'workers', name), 'utf8');
            return !source.includes('PRODUCTION_MODULE_PATHS_BOOTSTRAP');
        });
        if (missing.length) throw new Error(`workers without production module-path bootstrap: ${missing.join(', ')}`);
        return required.join(', ');
    });

    check('workers:no-esm-native-imports', () => {
        // ESM import() 不读 module.paths / NODE_PATH，也无法解析 asar。原生依赖必须走
        // require（createPackagedRequire）。开发机因为能沿目录向上找到仓库 node_modules，
        // 这类写法在源码环境永远不会暴露问题，只有中立目录部署才失败。
        const forbidden = {
            'documentWorker.cjs': [/import\(\s*["']docling\.rs["']\s*\)/],
            'agentWorker.cjs': [/import\(\s*["']sharp["']\s*\)/],
        };
        const problems = [];
        for (const [worker, patterns] of Object.entries(forbidden)) {
            const source = fs.readFileSync(path.join(resources, 'workers', worker), 'utf8');
            for (const pattern of patterns) {
                if (pattern.test(source)) problems.push(`${worker}:${pattern}`);
            }
        }
        if (problems.length) throw new Error(`ESM imports of native packages: ${problems.join(', ')}`);
        return 'native packages loaded via packaged require';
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
        // Playwright MCP CLI 同样从 app.asar 解析：主进程/worker 都必须能在 worker 上下文里定位它。
        const mcpManifest = workerRequire.resolve('@playwright/mcp/package.json');
        if (!path.resolve(mcpManifest).startsWith(resourcesRoot + path.sep)) {
            throw new Error(`@playwright/mcp resolved outside production resources: ${mcpManifest}`);
        }
        return `worker require + native render + MCP CLI OK (${sharpPath})`;
    });

    check('resources:officecli', () => {
        // 离线生产包必须内置 OfficeCLI：直接执行随包二进制，验证它不依赖缓存/网络即可运行。
        const root = path.join(resources, 'officecli');
        if (!fs.existsSync(root)) throw new Error(`missing ${root}`);
        const binaryName = process.platform === 'win32' ? 'officecli.exe' : 'officecli';
        const versions = fs.readdirSync(root).filter((name) => fs.existsSync(path.join(root, name, binaryName)));
        if (versions.length === 0) throw new Error(`no OfficeCLI binary packaged under ${root}`);
        const binary = path.join(root, versions[0], binaryName);
        const stat = fs.statSync(binary);
        if (!stat.isFile() || stat.size < 5 * 1024 * 1024) {
            throw new Error(`OfficeCLI binary looks invalid: ${binary} (${stat.size} bytes)`);
        }
        if (process.platform === 'win32') {
            const fd = fs.openSync(binary, 'r');
            try {
                const header = Buffer.alloc(0x100);
                if (fs.readSync(fd, header, 0, header.length, 0) < 0x40 || header.readUInt16LE(0) !== 0x5a4d) {
                    throw new Error(`${binary} is not a valid PE file`);
                }
                const peOffset = header.readUInt32LE(0x3c);
                const peHeader = Buffer.alloc(6);
                if (fs.readSync(fd, peHeader, 0, peHeader.length, peOffset) !== peHeader.length
                    || peHeader.readUInt32LE(0) !== 0x00004550) {
                    throw new Error(`${binary} has no valid PE signature`);
                }
                const machine = peHeader.readUInt16LE(4);
                if (machine !== 0x8664) {
                    throw new Error(`${binary} PE machine is 0x${machine.toString(16)}, expected x64 0x8664`);
                }
            } finally {
                fs.closeSync(fd);
            }
        }
        const { execFileSync } = require('node:child_process');
        const output = String(execFileSync(binary, ['--version'], {
            timeout: 30_000, windowsHide: true, encoding: 'utf8',
        })).trim();
        if (!/\d+\.\d+/.test(output)) throw new Error(`unexpected OfficeCLI --version output: ${output}`);
        // OfficeCliService 以 process.resourcesPath 为基准查找随包二进制：确认同一路径在
        // 真实运行时上下文中也能命中（生产/中性目录都必须一致）。
        if (process.resourcesPath) {
            const runtimeRoot = path.join(process.resourcesPath, 'officecli');
            const runtimeHit = fs.existsSync(runtimeRoot)
                && fs.readdirSync(runtimeRoot).some((name) => fs.existsSync(path.join(runtimeRoot, name, binaryName)));
            if (!runtimeHit) throw new Error(`OfficeCliService cannot resolve the packaged binary under ${runtimeRoot}`);
        }
        return `${versions.join(', ')} → ${output.split(/\r?\n/)[0]}`;
    });

    check('resources:ripgrep', () => {
        // 离线生产包必须内置 ripgrep：不仅校验文件存在，还要真实执行一次检索。
        const root = path.join(resources, 'ripgrep');
        if (!fs.existsSync(root)) throw new Error(`missing ${root}`);
        const binaryName = process.platform === 'win32' ? 'rg.exe' : 'rg';
        const suffix = `${process.platform}-${process.arch}`;
        const binary = [path.join(root, suffix, binaryName), path.join(root, binaryName)]
            .find((candidate) => fs.existsSync(candidate));
        if (!binary) throw new Error(`no ripgrep binary packaged under ${root}`);
        const stat = fs.statSync(binary);
        if (!stat.isFile() || stat.size < 1_000_000) {
            throw new Error(`ripgrep binary looks invalid: ${binary} (${stat.size} bytes)`);
        }

        const { execFileSync } = require('node:child_process');
        const version = String(execFileSync(binary, ['--version'], {
            timeout: 30_000, windowsHide: true, encoding: 'utf8',
        })).trim();
        if (!/ripgrep\s+\d+\.\d+/i.test(version)) {
            throw new Error(`unexpected rg --version output: ${version.split(/\r?\n/)[0]}`);
        }

        const sandbox = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'rg-probe-'));
        try {
            fs.writeFileSync(path.join(sandbox, 'probe.txt'), 'packaged ripgrep probe token\n', 'utf8');
            fs.mkdirSync(path.join(sandbox, 'node_modules', 'dep'), { recursive: true });
            fs.writeFileSync(path.join(sandbox, 'node_modules', 'dep', 'x.js'), 'packaged ripgrep probe token\n', 'utf8');
            const output = String(execFileSync(binary, [
                '--no-ignore', '--hidden', '-F',
                '-g', '!node_modules/',
                '-e', 'packaged ripgrep probe token', sandbox,
            ], { timeout: 30_000, windowsHide: true, encoding: 'utf8' }));
            if (!output.includes('probe.txt')) throw new Error(`rg did not find expected match: ${output.slice(0, 160)}`);
            if (output.includes('node_modules')) throw new Error('rg did not honor the negative glob');
        } finally {
            fs.rmSync(sandbox, { recursive: true, force: true });
        }
        return `${version.split(/\r?\n/)[0]} → real search OK`;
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

    await checkAsync('runtime:duckdb-worker', async () => {
        // DuckDB worker 从 resources/workers 启动，@duckdb 的 JS 与原生绑定都在 asar.unpacked；
        // 这里按 DuckDbProcessClient 的真实启动方式（NODE_PATH 指向 unpacked node_modules）验证。
        const entry = path.join(resources, 'workers', 'duckdbWorker.cjs');
        if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
        const { spawn } = require('node:child_process');
        const os = require('node:os');
        const sessionId = `package-probe-duckdb-${process.pid}`;
        const sessionDir = path.join(os.tmpdir(), sessionId);
        fs.mkdirSync(sessionDir, { recursive: true });
        const child = spawn(process.execPath, [entry], {
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                NODE_PATH: [
                    path.join(resources, 'app.asar', 'node_modules'),
                    path.join(resources, 'app.asar.unpacked', 'node_modules'),
                ].join(path.delimiter),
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
                    reject(new Error(`duckdb worker handshake timed out; stderr=${stderr.slice(-400)}`));
                }, 15_000);
                child.once('exit', (code) => {
                    clearTimeout(timer);
                    reject(new Error(`duckdb worker exited early (code=${code}); stderr=${stderr.slice(-400)}`));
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
                            if (message.agentSessionId !== sessionId) {
                                clearTimeout(timer);
                                reject(new Error(`duckdb worker session mismatch: ${message.agentSessionId}`));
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
                throw new Error(`unexpected duckdb worker reply: ${JSON.stringify(pong)}`);
            }
            return 'NDJSON session handshake OK';
        } finally {
            try { child.stdin.end(); } catch { /* ignore */ }
            try { child.kill(); } catch { /* ignore */ }
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
    });

    await checkAsync('runtime:image-worker', () => probeWorkerPing('imageWorker.cjs', true));
    await checkAsync('runtime:document-worker', () => probeWorkerPing('documentWorker.cjs', true));
    await checkAsync('runtime:document-pdf-quality-offline', () => probeDocumentQualityOffline());
    await checkAsync('runtime:typescript-worker', () => probeTypescriptWorker());

    await checkAsync('runtime:git-diff-worker-load', async () => {
        // resources/workers 在 app.asar 之外：外部依赖必须靠 bundle 内的模块解析引导，
        // 从生产 node_modules 解析（而不是恰好走到仓库里同名的开发依赖）。
        const Module = require('node:module');
        const entry = path.join(resources, 'workers', 'gitDiffWorker.cjs');
        if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
        const resolved = [];
        const originalResolve = Module._resolveFilename;
        const previousPort = process.parentPort;
        process.parentPort = {
            postMessage() { /* 初始化阶段不应主动发消息 */ },
            on() { /* 只验证加载，不注入请求 */ },
        };
        Module._resolveFilename = function (request, parent, isMain, options) {
            const output = originalResolve.call(this, request, parent, isMain, options);
            if (request === 'simple-git') resolved.push(output);
            return output;
        };
        try {
            require(entry);
        } finally {
            Module._resolveFilename = originalResolve;
            if (previousPort === undefined) delete process.parentPort;
            else process.parentPort = previousPort;
        }
        if (resolved.length === 0) throw new Error('gitDiffWorker did not require simple-git');
        const expectedRoot = path.resolve(resources) + path.sep;
        const outside = resolved.find((file) => !path.resolve(file).startsWith(expectedRoot));
        if (outside) throw new Error(`simple-git resolved outside production resources: ${outside}`);
        return `bundle + simple-git OK (${resolved[0]})`;
    });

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

            // GPU 自适应探针：与 server/src/scene3d/previewRenderer.ts 同策略——
            // 不强制软件渲染，只用 enable-unsafe-swiftshader 作许可，并优先完整 Chromium（含 GPU 栈）。
            // 有 GPU 的机器应报 hardware，没有 GPU 的机器报 software（软渲染可用，同样算通过）：
            // 这里断言的是"打包产物能正确识别后端且不崩"，不是"必须有显卡"。
            let gpuLabel = 'unavailable';
            let gpuBrowser = null;
            try {
                const gpuArgs = ['--enable-unsafe-swiftshader', '--disable-dev-shm-usage'];
                try {
                    gpuBrowser = await playwright.chromium.launch({ headless: true, args: gpuArgs, channel: 'chromium' });
                } catch {
                    const gpuFallback = resolveBrowserChannel();
                    if (gpuFallback) {
                        gpuBrowser = await playwright.chromium.launch({ headless: true, args: gpuArgs, channel: gpuFallback });
                    }
                }
                if (gpuBrowser) {
                    const gpuPage = await gpuBrowser.newPage();
                    const info = await gpuPage.evaluate(() => {
                        const canvas = document.createElement('canvas');
                        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
                        if (!gl) return null;
                        const debug = gl.getExtension('WEBGL_debug_renderer_info');
                        return {
                            vendor: debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : '',
                            renderer: debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : '',
                        };
                    });
                    if (info) {
                        const marker = `${info.vendor} ${info.renderer}`;
                        const software = /swiftshader|llvmpipe|softpipe|lavapipe|software\s*(rasterizer|renderer)|microsoft\s*basic\s*render|basic\s*render\s*driver/i.test(marker);
                        gpuLabel = `${software ? 'software' : 'hardware'}(${String(info.renderer).slice(0, 56)})`;
                    }
                }
            } catch {
                gpuLabel = 'unavailable';
            } finally {
                if (gpuBrowser) await gpuBrowser.close().catch(() => undefined);
            }
            return `${channel} + WebGL OK; gpu=${gpuLabel}`;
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
