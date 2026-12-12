/**
 * Electron Dev Script
 * 
 * 开发模式启动流程：
 * 1. 编译 preload 脚本（esbuild，CJS）
 * 2. 编译 workflow worker（esbuild，CJS 单文件）
 * 2.5 编译 duckdb worker（esbuild，CJS 单文件）
 * 2.7 编译 Playwright MCP worker（esbuild，CJS 单文件）
 * 3. 编译 main process（esbuild，ESM）
 * 4. 启动 Vite dev server（Renderer 热更新）
 * 5. 启动 Electron（加载编译后的 main process）
 * 
 * 使用: node electron/scripts/dev.mjs
 */
import { spawn, execSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(ELECTRON_ROOT, '..');
const CLIENT_DIR = path.join(PROJECT_ROOT, 'client');

const VITE_PORT = process.env.VITE_DEV_PORT || '5174';

// 颜色输出
const colors = {
    reset: '\x1b[0m',
    cyan: '\x1b[36m',
    yellow: '\x1b[33m',
    green: '\x1b[32m',
    red: '\x1b[31m',
    magenta: '\x1b[35m',
};

function log(tag, color, ...args) {
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    console.log(`${color}[${ts}][${tag}]${colors.reset}`, ...args);
}

// ── 确保 dist 目录存在 ──
function ensureDist() {
    const distDir = path.join(ELECTRON_ROOT, 'dist');
    if (!fs.existsSync(distDir)) {
        fs.mkdirSync(distDir, { recursive: true });
    }
    const mainDir = path.join(distDir, 'main');
    if (!fs.existsSync(mainDir)) {
        fs.mkdirSync(mainDir, { recursive: true });
    }
    const workersDir = path.join(distDir, 'workers');
    if (!fs.existsSync(workersDir)) {
        fs.mkdirSync(workersDir, { recursive: true });
    }
}

// ── 预检与自愈 Electron 预编译二进制 ──
function ensureElectronBinary() {
    try {
        let electronPkgDir = null;
        try {
            const resolvedPath = fileURLToPath(import.meta.resolve('electron', import.meta.url));
            electronPkgDir = path.dirname(resolvedPath);
        } catch {
            const localPkg = path.join(ELECTRON_ROOT, 'node_modules', 'electron');
            const rootPkg = path.join(PROJECT_ROOT, 'node_modules', 'electron');
            electronPkgDir = fs.existsSync(localPkg) ? localPkg : (fs.existsSync(rootPkg) ? rootPkg : null);
        }

        if (electronPkgDir && fs.existsSync(electronPkgDir)) {
            const pathTxt = path.join(electronPkgDir, 'path.txt');
            let binaryReady = false;
            if (fs.existsSync(pathTxt)) {
                const binRelative = fs.readFileSync(pathTxt, 'utf8').trim();
                const binFull = path.join(electronPkgDir, 'dist', binRelative);
                if (binRelative && (fs.existsSync(binFull) || fs.existsSync(path.join(electronPkgDir, binRelative)))) {
                    binaryReady = true;
                }
            }

            if (!binaryReady) {
                log('ELECTRON', colors.yellow, 'Electron prebuilt binary missing. Running install script with mirror...');
                const installScript = path.join(electronPkgDir, 'install.js');
                if (fs.existsSync(installScript)) {
                    execSync(`node "${installScript}"`, {
                        stdio: 'inherit',
                        env: {
                            ...process.env,
                            ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/'
                        }
                    });
                    log('ELECTRON', colors.green, 'Electron binary downloaded successfully.');
                }
            }
        }
    } catch (err) {
        log('ELECTRON', colors.yellow, 'Electron binary check skipped:', err.message);
    }
}

// ── 步骤 1: 编译 Preload ──
function buildPreload() {
    log('PRELOAD', colors.magenta, 'Building preload script...');
    try {
        execSync(
            `pnpm exec esbuild src/main/preload.ts --bundle --platform=node --target=node20 --outfile=dist/preload.cjs --format=cjs --external:electron`,
            { cwd: ELECTRON_ROOT, stdio: 'pipe' }
        );
        log('PRELOAD', colors.green, 'Preload built → dist/preload.cjs');
    } catch (err) {
        log('PRELOAD', colors.red, 'Preload build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译会话级 Agent Worker ──
function buildAgentWorker() {
    log('AGENT-WORKER', colors.magenta, 'Building Agent worker...');
    try {
        execSync('node scripts/build-agent-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('AGENT-WORKER', colors.green, 'Agent worker built → dist/workers/agentWorker.cjs');
    } catch (err) {
        log('AGENT-WORKER', colors.red, 'Agent worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译独立图像转换 Worker ──
function buildImageWorker() {
    log('IMAGE-WORKER', colors.magenta, 'Building image conversion worker...');
    try {
        execSync('node scripts/build-image-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('IMAGE-WORKER', colors.green, 'Image worker built → dist/workers/imageWorker.cjs');
    } catch (err) {
        log('IMAGE-WORKER', colors.red, 'Image worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译独立文档 Markdown Worker ──
function buildDocumentWorker() {
    log('DOCUMENT-WORKER', colors.magenta, 'Building document Markdown worker...');
    try {
        execSync('node scripts/build-document-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('DOCUMENT-WORKER', colors.green, 'Document worker built → dist/workers/documentWorker.cjs');
    } catch (err) {
        log('DOCUMENT-WORKER', colors.red, 'Document worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译会话级 Office Worker ──
function buildOfficeWorker() {
    log('OFFICE-WORKER', colors.magenta, 'Building session Office worker...');
    try {
        execSync('node scripts/build-office-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('OFFICE-WORKER', colors.green, 'Office worker built → dist/workers/officeWorker.cjs');
    } catch (err) {
        log('OFFICE-WORKER', colors.red, 'Office worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 2: 编译 Workflow Worker ──
function buildWorkflowWorker() {
    log('WORKER', colors.magenta, 'Building workflow worker...');
    try {
        execSync('node scripts/build-workflow-worker.mjs', {
            cwd: ELECTRON_ROOT,
            stdio: 'pipe',
        });
        log('WORKER', colors.green, 'Workflow worker built → dist/workers/workflowWorker.cjs');
    } catch (err) {
        log('WORKER', colors.red, 'Workflow worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 2.5: 编译 DuckDB Worker ──
function buildDuckdbWorker() {
    log('DUCKDB', colors.magenta, 'Building DuckDB worker...');
    try {
        execSync('node scripts/build-duckdb-worker.mjs', {
            cwd: ELECTRON_ROOT,
            stdio: 'pipe',
        });
        log('DUCKDB', colors.green, 'DuckDB worker built → dist/workers/duckdbWorker.cjs');
    } catch (err) {
        log('DUCKDB', colors.red, 'DuckDB worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 2.6: 编译 PostgreSQL Worker ──
function buildPgWorker() {
    log('PG-WORKER', colors.magenta, 'Building PostgreSQL worker...');
    try {
        execSync('node scripts/build-pg-worker.mjs', {
            cwd: ELECTRON_ROOT,
            stdio: 'pipe',
        });
        log('PG-WORKER', colors.green, 'PostgreSQL worker built → dist/workers/pgWorker.cjs');
    } catch (err) {
        log('PG-WORKER', colors.red, 'PostgreSQL worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 2.7: 编译 ESB TCP Worker ──
function buildEsbTcpWorker() {
    log('ESBTCP', colors.magenta, 'Building ESB TCP worker...');
    try {
        execSync('node scripts/build-esb-tcp-worker.mjs', {
            cwd: ELECTRON_ROOT,
            stdio: 'pipe',
        });
        log('ESBTCP', colors.green, 'ESB TCP worker built → dist/workers/esbTcpWorker.cjs');
    } catch (err) {
        log('ESBTCP', colors.red, 'ESB TCP worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 2.8: 编译 Playwright MCP Worker ──
function buildPlaywrightWorker() {
    log('PW-WORKER', colors.magenta, 'Building Playwright MCP worker...');
    try {
        execSync('node scripts/build-playwright-worker.mjs', {
            cwd: ELECTRON_ROOT,
            stdio: 'pipe',
        });
        log('PW-WORKER', colors.green, 'Playwright worker built → dist/workers/playwrightMcpWorker.cjs');
    } catch (err) {
        log('PW-WORKER', colors.red, 'Playwright worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 2.8: 编译终端 PTY Worker ──
function buildTerminalWorker() {
    log('TERMINAL-WORKER', colors.magenta, 'Building terminal worker...');
    try {
        execSync('node scripts/build-terminal-worker.mjs', {
            cwd: ELECTRON_ROOT,
            stdio: 'pipe',
        });
        log('TERMINAL-WORKER', colors.green, 'Terminal worker built → dist/workers/terminalWorker.cjs');
    } catch (err) {
        log('TERMINAL-WORKER', colors.red, 'Terminal worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 2.8: 编译诊断 Worker ──
function buildDiagnosticsWorker() {
    log('DIAGNOSTICS-WORKER', colors.magenta, 'Building diagnostics worker...');
    try {
        execSync('node scripts/build-diagnostics-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('DIAGNOSTICS-WORKER', colors.green, 'Diagnostics worker built → dist/workers/diagnosticsWorker.cjs');
    } catch (err) {
        log('DIAGNOSTICS-WORKER', colors.red, 'Diagnostics worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译 Git Diff 检视与合并 Worker ──
function buildGitDiffWorker() {
    log('GIT-DIFF-WORKER', colors.magenta, 'Building Git diff worker...');
    try {
        execSync('node scripts/build-git-diff-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('GIT-DIFF-WORKER', colors.green, 'Git diff worker built → dist/workers/gitDiffWorker.cjs');
    } catch (err) {
        log('GIT-DIFF-WORKER', colors.red, 'Git diff worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 2.9: 构建 scene3d 无头渲染运行时（浏览器 IIFE） ──
function buildSceneRuntime() {
    log('SCENE3D', colors.magenta, 'Building 3D scene runtime...');
    try {
        execSync('node scripts/build-scene-runtime.mjs', {
            cwd: ELECTRON_ROOT,
            stdio: 'pipe',
        });
        log('SCENE3D', colors.green, '3D runtime built → dist/three/scene-runtime.js');
    } catch (err) {
        log('SCENE3D', colors.red, '3D runtime build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译文件树 Worker（主进程 utilityProcess 入口）──
function buildFiletreeWorker() {
    log('FILETREE-WORKER', colors.magenta, 'Building file tree worker...');
    try {
        execSync('node scripts/build-filetree-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('FILETREE-WORKER', colors.green, 'File tree worker built → dist/workers/fileTreeWorker.cjs');
    } catch (err) {
        log('FILETREE-WORKER', colors.red, 'File tree worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译 LikeC4 预览 Worker（主进程 utilityProcess 入口）──
function buildLikec4Worker() {
    log('LIKEC4-WORKER', colors.magenta, 'Building LikeC4 worker...');
    try {
        execSync('node scripts/build-likec4-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('LIKEC4-WORKER', colors.green, 'LikeC4 worker built → dist/workers/likec4Worker.cjs');
    } catch (err) {
        log('LIKEC4-WORKER', colors.red, 'LikeC4 worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译 TypeScript 项目级检查 Worker ──
function buildTypescriptWorker() {
    log('TS-WORKER', colors.magenta, 'Building TypeScript program check worker...');
    try {
        execSync('node scripts/build-typescript-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('TS-WORKER', colors.green, 'TypeScript worker built → dist/workers/typescriptProgramCheck.worker.mjs');
    } catch (err) {
        log('TS-WORKER', colors.red, 'TypeScript worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译 Desktop MCP Worker（agent-desktop 桥接）──
function buildDesktopWorker() {
    log('DESKTOP-WORKER', colors.magenta, 'Building desktop MCP worker...');
    try {
        execSync('node scripts/build-desktop-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('DESKTOP-WORKER', colors.green, 'Desktop worker built → dist/workers/agentDesktopMcpWorker.cjs');
    } catch (err) {
        log('DESKTOP-WORKER', colors.red, 'Desktop worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 编译内嵌 Blender（bpy）Worker ──
function buildBlenderWorker() {
    log('BLENDER-WORKER', colors.magenta, 'Building Blender worker...');
    try {
        execSync('node scripts/build-blender-worker.mjs', { cwd: ELECTRON_ROOT, stdio: 'pipe' });
        log('BLENDER-WORKER', colors.green, 'Blender worker built → dist/workers/blenderWorker.cjs');
    } catch (err) {
        log('BLENDER-WORKER', colors.red, 'Blender worker build failed:', err.message);
        process.exit(1);
    }
}

// ── 步骤 3: 编译 Main Process ──
function buildMainProcess() {
    log('MAIN', colors.magenta, 'Building main process...');
    try {
        // ESM 格式，external 所有 Electron 运行时提供的模块
        execSync(
            [
                'pnpm exec esbuild src/main/index.ts',
                '--bundle',
                '--platform=node',
                '--target=node20',
                '--outfile=dist/main/index.js',
                '--format=esm',
                '--alias:@=../server/src',
                '--external:electron',
                '--external:node-pty',
                '--external:simple-git',
                '--external:playwright',
                '--external:playwright-core',
                '--external:iconv-lite',
                '--external:jschardet',
                '--external:mathjs',
                '--external:js-yaml',
                '--external:openai',
                '--external:dotenv',
                '--external:@modelcontextprotocol/*',
                '--external:@playwright/*',
                '--external:@duckdb/*',
            ].join(' '),
            { cwd: ELECTRON_ROOT, stdio: 'pipe' }
        );
        log('MAIN', colors.green, 'Main process built → dist/main/index.js');
    } catch (err) {
        log('MAIN', colors.red, 'Main process build failed:', err.message);
        process.exit(1);
    }
}

// ── 全局子进程句柄与退出清理标志 ──
let viteProcess = null;
let electronProcess = null;
let isCleaningUp = false;

// ── 终止进程树（跨平台杀死进程及其所有子进程） ──
function killProcessTree(proc) {
    if (!proc || !proc.pid) return;
    try {
        if (process.platform === 'win32') {
            execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: 'ignore' });
        } else {
            try {
                process.kill(-proc.pid, 'SIGKILL');
            } catch {
                proc.kill('SIGKILL');
            }
        }
    } catch {
        try {
            proc.kill();
        } catch {
            // 静默跳过
        }
    }
}

// ── 端口清理：强力杀掉占用目标端口的所有进程 ──
function killPortProcess(port) {
    try {
        if (process.platform === 'win32') {
            // 方案 1: netstat + taskkill（原生秒级精准终止）
            try {
                const output = execSync('netstat -ano -p tcp', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
                const lines = output.split('\n');
                const pids = new Set();
                for (const line of lines) {
                    if (line.includes(`:${port}`) && line.toUpperCase().includes('LISTENING')) {
                        const parts = line.trim().split(/\s+/);
                        const pid = parseInt(parts[parts.length - 1], 10);
                        if (pid && pid > 4 && pid !== process.pid) {
                            pids.add(pid);
                        }
                    }
                }
                for (const pid of pids) {
                    try {
                        execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
                    } catch {
                        // ignore
                    }
                }
            } catch {
                // netstat 提取失败时走 PowerShell 兜底
            }

            // 方案 2: PowerShell 兜底查询
            try {
                execSync(
                    `Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 4 -and $_.OwningProcess -ne ${process.pid} } | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`,
                    { shell: 'powershell.exe', stdio: 'ignore', timeout: 3000 }
                );
            } catch {
                // ignore
            }
        } else {
            execSync(`lsof -ti:${port} | xargs kill -9 2>/dev/null || true`, { stdio: 'ignore', timeout: 3000 });
        }
        log('DEV', colors.cyan, `Port ${port} cleaned`);
    } catch {
        // 端口空闲或清理失败都是预期内，静默继续
    }
}

// ── 统一清理退出函数 ──
function cleanup(exitCode = 0) {
    if (isCleaningUp) return;
    isCleaningUp = true;

    log('DEV', colors.yellow, 'Shutting down dev environment and releasing port 5174...');

    if (viteProcess) {
        killProcessTree(viteProcess);
        viteProcess = null;
    }

    if (electronProcess) {
        killProcessTree(electronProcess);
        electronProcess = null;
    }

    // 强力释放 Vite 端口
    killPortProcess(VITE_PORT);

    process.exit(exitCode);
}

// ── 定位 vite 可执行 JS 入口（避免 spawn pnpm + shell，消除 DEP0190 弃用警告） ──
function resolveViteEntry() {
    const candidates = [
        path.join(CLIENT_DIR, 'node_modules', 'vite', 'bin', 'vite.js'),
        path.join(PROJECT_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

// ── 构建 Vite 子进程环境变量 ──
// vite-plugin-monaco-editor 内部使用已弃用的 fs.rmdirSync(path, { recursive: true })（DEP0147），
// 属于第三方插件噪音，此处仅为 Vite 子进程屏蔽该弃用警告，保持启动日志干净。
function buildViteEnv() {
    const env = { ...process.env, VITE_DEV_PORT: VITE_PORT };
    const major = parseInt(String(process.versions?.node || '').split('.')[0], 10) || 0;
    if (major >= 22) {
        env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --disable-warning=DEP0147`.trim();
    }
    return env;
}

// ── 步骤 3: 启动 Vite Dev Server ──
function startViteDevServer() {
    return new Promise((resolve) => {
        // 启动前先强力清理端口占用
        killPortProcess(VITE_PORT);

        log('VITE', colors.yellow, `Starting Vite dev server on port ${VITE_PORT}...`);

        const spawnVite = () => {
            const viteArgs = ['--host', '0.0.0.0', '--port', VITE_PORT, '--strictPort'];
            // 优先直接用 node 运行 vite JS 入口：无 shell 包装，消除 DEP0190 警告并减少一层进程开销
            const viteEntry = resolveViteEntry();
            const vite = viteEntry
                ? spawn(process.execPath, [viteEntry, ...viteArgs], {
                    cwd: CLIENT_DIR,
                    stdio: 'pipe',
                    env: buildViteEnv(),
                })
                : (process.platform === 'win32'
                    // 兜底：Windows 通过 cmd.exe 显式承载命令，避免 spawn shell:true + args 的 DEP0190 警告
                    ? spawn('cmd.exe', ['/d', '/s', '/c', ['pnpm exec vite', ...viteArgs].join(' ')], {
                        cwd: CLIENT_DIR,
                        stdio: 'pipe',
                        env: buildViteEnv(),
                    })
                    : spawn('pnpm', ['exec', 'vite', ...viteArgs], {
                        cwd: CLIENT_DIR,
                        stdio: 'pipe',
                        env: buildViteEnv(),
                    }));

            let started = false;
            let accumulated = '';

            vite.stdout.on('data', (data) => {
                const text = data.toString();
                process.stdout.write(`${colors.cyan}[VITE]${colors.reset} ${text}`);
                accumulated += text;

                // 累积检测：避免 "Local:" 跨 chunk 分割导致漏检
                if (!started && (accumulated.includes('Local:') || accumulated.includes('ready in'))) {
                    started = true;
                    log('VITE', colors.green, `Dev server ready at http://localhost:${VITE_PORT}`);
                    viteProcess = vite;
                    resolve(vite);
                }
            });

            vite.stderr.on('data', (data) => {
                const text = data.toString();
                process.stderr.write(`${colors.red}[VITE:ERR]${colors.reset} ${text}`);

                // 若发现端口被占用，立即自动清理端口并重试启动
                if (!started && text.includes('already in use')) {
                    log('VITE', colors.yellow, `Detected port ${VITE_PORT} collision, force killing zombie process...`);
                    killProcessTree(vite);
                    killPortProcess(VITE_PORT);
                    setTimeout(() => {
                        if (!started) {
                            log('VITE', colors.yellow, `Retrying Vite dev server on port ${VITE_PORT}...`);
                            spawnVite();
                        }
                    }, 800);
                }
            });

            vite.on('error', (err) => {
                if (!started) {
                    log('VITE', colors.red, 'Failed to start:', err.message);
                    cleanup(1);
                }
            });

            // 15 秒启动超时兜底
            setTimeout(() => {
                if (!started) {
                    log('VITE', colors.yellow, 'Timeout waiting for Vite, retrying with port cleanup...');
                    killProcessTree(vite);
                    killPortProcess(VITE_PORT);
                    cleanup(1);
                }
            }, 15000);

            return vite;
        };

        spawnVite();
    });
}

/** 全量构建：preload + 18 个 worker + scene 运行时 + main（--no-build 时整体跳过） */
function buildAll() {
    // 1. 编译 Preload（CJS，供 Electron 加载）
    buildPreload();

    // 1.5 编译会话级 Agent Worker（独立进程）
    buildAgentWorker();

    // 1.6 编译独立图像转换 Worker（视觉理解开启时按需启动）
    buildImageWorker();

    // 1.7 编译独立文档 Markdown Worker（按需启动）
    buildDocumentWorker();

    // 1.8 编译会话级 Office Worker（按需启动）
    buildOfficeWorker();

    // 2. 编译 Workflow Worker（ESM）
    buildWorkflowWorker();

    // 2.5 编译 DuckDB Worker（独立进程，CJS）
    buildDuckdbWorker();

    // 2.6 编译 PostgreSQL Worker（独立进程，CJS）
    buildPgWorker();

    // 2.65 编译 ESB TCP Worker（独立进程，CJS，一进程多会话）
    buildEsbTcpWorker();

    // 2.7 编译 Playwright MCP Worker（独立进程，CJS）
    buildPlaywrightWorker();

    // 2.8 编译终端 PTY Worker（独立进程，CJS）
    buildTerminalWorker();

    // 2.8 编译诊断 Worker（独立进程，CJS）
    buildDiagnosticsWorker();

    // 2.85 编译 Git Diff 检视与合并 Worker（独立进程，CJS）
    buildGitDiffWorker();

    // 2.86 编译文件树 Worker（主进程 utilityProcess，缺它文件树 IPC 直接报 not found）
    buildFiletreeWorker();

    // 2.87 编译 LikeC4 预览 Worker（主进程 utilityProcess）
    buildLikec4Worker();

    // 2.88 编译 TypeScript 项目级检查 Worker（缺它语法检查静默失效）
    buildTypescriptWorker();

    // 2.89 编译 Desktop MCP Worker
    buildDesktopWorker();

    // 2.9 编译内嵌 Blender（bpy）Worker
    buildBlenderWorker();

    // 2.9 构建 scene3d 无头渲染运行时
    buildSceneRuntime();

    // 3. 编译 Main Process（ESM）
    buildMainProcess();
}

// ── 步骤 4: 启动 Electron ──
function startElectron() {
    log('ELECTRON', colors.green, 'Starting Electron...');

    const isWin = process.platform === 'win32';
    let electronExecutable = null;

    try {
        let electronPkgDir = null;
        try {
            const resolvedPath = fileURLToPath(import.meta.resolve('electron', import.meta.url));
            electronPkgDir = path.dirname(resolvedPath);
        } catch {
            const localPkg = path.join(ELECTRON_ROOT, 'node_modules', 'electron');
            const rootPkg = path.join(PROJECT_ROOT, 'node_modules', 'electron');
            electronPkgDir = fs.existsSync(localPkg) ? localPkg : (fs.existsSync(rootPkg) ? rootPkg : null);
        }

        if (electronPkgDir) {
            const pathTxt = path.join(electronPkgDir, 'path.txt');
            if (fs.existsSync(pathTxt)) {
                const rel = fs.readFileSync(pathTxt, 'utf8').trim();
                const directExe = path.join(electronPkgDir, 'dist', rel);
                if (fs.existsSync(directExe)) {
                    electronExecutable = directExe;
                }
            }
        }
    } catch {
        // fallback to standard bin
    }

    if (!electronExecutable) {
        const binName = isWin ? 'electron.cmd' : 'electron';
        const localBin = path.join(ELECTRON_ROOT, 'node_modules', '.bin', binName);
        const rootBin = path.join(PROJECT_ROOT, 'node_modules', '.bin', binName);
        electronExecutable = fs.existsSync(localBin) ? localBin : (fs.existsSync(rootBin) ? rootBin : binName);
    }

    const isDirectExe = isWin && typeof electronExecutable === 'string' && electronExecutable.endsWith('.exe');

    const electron = spawn(electronExecutable, ['.'], {
        cwd: ELECTRON_ROOT,
        stdio: 'inherit',
        shell: !isDirectExe,
        env: {
            ...process.env,
            NODE_ENV: 'development',
            VITE_DEV_PORT: VITE_PORT,
        },
    });

    electronProcess = electron;

    // 当用户手动关闭 Electron 主窗口或主进程退出时，自动触发全局清理（释放 Vite 与端口 5174）
    electron.on('close', (code) => {
        log('ELECTRON', colors.yellow, `Electron window closed (code: ${code}). Automatically terminating Vite and cleaning port ${VITE_PORT}...`);
        cleanup(code || 0);
    });

    electron.on('exit', (code) => {
        if (!isCleaningUp) {
            cleanup(code || 0);
        }
    });

    electron.on('error', (err) => {
        log('ELECTRON', colors.red, 'Failed to start Electron:', err.message);
        cleanup(1);
    });

    return electron;
}

// ── 主流程 ──
async function main() {
    console.log(`${colors.green}╔══════════════════════════════════════╗${colors.reset}`);
    console.log(`${colors.green}║  DeepSeek IDE Agent — Electron Dev  ║${colors.reset}`);
    console.log(`${colors.green}╚══════════════════════════════════════╝${colors.reset}`);
    console.log('');

    // 注册全局终止信号与退出监听
    process.on('SIGINT', () => cleanup(0));
    process.on('SIGTERM', () => cleanup(0));
    process.on('SIGHUP', () => cleanup(0));
    process.on('uncaughtException', (err) => {
        console.error('[DEV:FATAL]', err);
        cleanup(1);
    });

    ensureDist();

    // 0. 预检 Electron 二进制完整性
    ensureElectronBinary();

    const noBuild = process.argv.includes('--no-build');
    if (noBuild) {
        // 只改 client 代码时（Vite HMR 已能覆盖），省掉 18 个 worker + main + 场景运行时的重建
        const missingArtifacts = [
            path.join(ELECTRON_ROOT, 'dist', 'main', 'index.js'),
            path.join(ELECTRON_ROOT, 'dist', 'preload.cjs'),
        ].filter((file) => !fs.existsSync(file));
        if (missingArtifacts.length) {
            console.error(`[DEV:BUILD] --no-build 但缺少产物：${missingArtifacts.map((f) => path.relative(ELECTRON_ROOT, f)).join(', ')}`);
            console.error('[DEV:BUILD] 去掉 --no-build 重新启动，或先执行 pnpm run electron:build');
            process.exit(1);
        }
        log('BUILD', colors.yellow, '--no-build：复用现有 dist；改过 server / worker / main 代码请手动重构建，否则跑的是旧代码');
    } else {
        buildAll();
    }

    // 4. 启动 Vite Dev Server
    await startViteDevServer();

    // 4. 启动 Electron
    startElectron();
}

main().catch((err) => {
    console.error('Dev script failed:', err);
    process.exit(1);
});
