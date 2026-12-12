#!/usr/bin/env node
/**
 * Agent 稳定实例启动器 —— 与 `pnpm run electron:dev` 并存，互不干扰。
 *
 * 为什么需要它：
 * - `electron:dev` 每次启动都会全量重建 18 个 worker + main + 渲染运行时，并且走 Vite(5174)。
 *   改代码后重启 dev，旧窗口被关掉 → 正在跑的 Agent 会话、进行中的请求全断。
 * - 主进程默认申请单实例锁，第二个实例会被第一个聚焦并退出，所以不能简单开两条 dev。
 *
 * 本命令做的事：
 * 1. **不构建**：直接复用现有 `electron/dist`（缺产物时明确报错并给出构建命令，不偷偷构建覆盖 dist）；
 * 2. **不起 Vite**：不走开发分支，加载 `client/dist` 的构建版渲染页 → 不受 HMR 影响；
 * 3. **独立 userData**：默认 `<repo>/.agent-live/userdata`，会话/数据库/窗口状态与 dev 隔离；
 * 4. **放开单实例锁**：让两条命令的窗口能同时存在。
 *
 * 注意（如实说明）：主进程、preload、渲染页在启动时已加载进内存，改代码+重启 dev 不会打断本实例；
 * 但本实例后续**新启动**的 utilityProcess worker 会从磁盘读最新 dist，若 dev 刚重建过且新旧不兼容，
 * 重启本实例即可恢复一致。
 *
 * 用法：
 *   pnpm run agent:live                     # 默认独立 userData
 *   pnpm run agent:live -- --user-data D:/tmp/agent-ud
 *   pnpm run agent:live -- --fresh          # 使用带时间戳的新 userData（等价全新状态）
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(ELECTRON_ROOT, '..');

function fail(message) {
    console.error(`\n[agent:live] ${message}\n`);
    process.exit(1);
}

function readArg(name) {
    const index = process.argv.indexOf(name);
    if (index === -1) return undefined;
    const value = process.argv[index + 1];
    if (!value || value.startsWith('--')) fail(`${name} 需要一个值`);
    return value;
}

// ── 前置检查：不构建，但必须已有可用产物 ──
const required = [
    { file: path.join(ELECTRON_ROOT, 'dist', 'main', 'index.js'), hint: 'pnpm run electron:build' },
    { file: path.join(ELECTRON_ROOT, 'dist', 'preload.cjs'), hint: 'pnpm run electron:build' },
    { file: path.join(PROJECT_ROOT, 'client', 'dist', 'index.html'), hint: 'pnpm --filter client run build' },
];
const missing = required.filter((item) => !fs.existsSync(item.file));
if (missing.length) {
    const hints = [...new Set(missing.map((item) => item.hint))];
    fail([
        '缺少已构建产物，agent:live 不会自行构建（避免覆盖正在运行的 dev 的 dist）：',
        ...missing.map((item) => `  - ${path.relative(PROJECT_ROOT, item.file)}`),
        `请先执行：${hints.join('  &&  ')}`,
    ].join('\n'));
}

const workersDir = path.join(ELECTRON_ROOT, 'dist', 'workers');
const workerCount = fs.existsSync(workersDir)
    ? fs.readdirSync(workersDir).filter((name) => name.endsWith('.cjs') || name.endsWith('.mjs')).length
    : 0;
if (workerCount === 0) {
    fail('dist/workers 为空。请先执行：pnpm run electron:build');
}

// ── 独立 userData（与 dev 实例隔离）──
const fresh = process.argv.includes('--fresh');
const explicitUserData = readArg('--user-data');
const userDataDir = explicitUserData
    ? path.resolve(explicitUserData)
    : path.join(PROJECT_ROOT, '.agent-live', fresh ? `userdata-${Date.now()}` : 'userdata');
fs.mkdirSync(userDataDir, { recursive: true });

// ── 定位 Electron 可执行文件（与 dev.mjs 同款解析，保证走同一份二进制）──
function resolveElectronExecutable() {
    try {
        const resolved = fileURLToPath(import.meta.resolve('electron', import.meta.url));
        const pkgDir = path.dirname(resolved);
        const pathTxt = path.join(pkgDir, 'path.txt');
        if (fs.existsSync(pathTxt)) {
            const rel = fs.readFileSync(pathTxt, 'utf8').trim();
            const exe = path.join(pkgDir, 'dist', rel);
            if (fs.existsSync(exe)) return exe;
        }
    } catch {
        // 继续回落
    }
    const binName = process.platform === 'win32' ? 'electron.cmd' : 'electron';
    const candidates = [
        path.join(ELECTRON_ROOT, 'node_modules', '.bin', binName),
        path.join(PROJECT_ROOT, 'node_modules', '.bin', binName),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return binName;
}

const electronExecutable = resolveElectronExecutable();
const isDirectExe = process.platform === 'win32' && electronExecutable.endsWith('.exe');

// 透传给 Electron 的参数：去掉本脚本自己的开关
const passthrough = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fresh') continue;
    if (arg === '--user-data') { i += 1; continue; }
    passthrough.push(arg);
}

console.log('[agent:live] 稳定实例启动（不构建、不起 Vite、独立 userData）');
console.log(`[agent:live] userData: ${userDataDir}`);
console.log(`[agent:live] 渲染页: client/dist（构建版，不受 HMR 影响）`);
console.log('[agent:live] 改代码请用另一个终端跑 pnpm run electron:dev，两者互不影响\n');

const child = spawn(electronExecutable, ['.', ...passthrough], {
    cwd: ELECTRON_ROOT,
    stdio: 'inherit',
    shell: !isDirectExe,
    env: {
        ...process.env,
        // 关键：切断 dev 分支。NODE_ENV=development 会让主进程去找 Vite(5174)
        NODE_ENV: 'production',
        ELECTRON_USER_DATA_DIR: userDataDir,
        ELECTRON_ALLOW_MULTI_INSTANCE: '1',
        // 明确清掉可能从父进程继承的 dev 标记，避免误入 loadURL(5174)
        VITE_DEV_PORT: '',
        ELECTRON_E2E_URL: '',
    },
});

child.on('exit', (code) => process.exit(code ?? 0));
child.on('error', (error) => fail(`启动 Electron 失败：${error.message}`));