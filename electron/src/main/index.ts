/**
 * Electron Main Process Entry
 * 
 * 将原来的三进程架构 (client ↔ server ↔ terminal-server) 合并为单进程 Electron 应用。
 * Main Process 直接运行 Agent 引擎、node-pty、文件系统操作，通过 IPC 与 Renderer 通信。
 */
import { app, BrowserWindow, ipcMain, dialog, shell, Menu } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';

// ── 路径初始化（对齐 server/src/utils/PathUtils.ts 的逻辑） ──
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 判断是否打包生产模式 */
const isPackaged = app.isPackaged;

/**
 * 允许用独立 userData 目录启动（agent:live 与 electron:dev 并存时隔离会话/数据库/窗口状态）。
 * 必须在任何 app.getPath('userData') 之前设置，否则已按默认名初始化。
 */
if (process.env.ELECTRON_USER_DATA_DIR && !isPackaged) {
    app.setPath('userData', path.resolve(process.env.ELECTRON_USER_DATA_DIR));
}

/** Electron 应用根目录 (开发时为 electron/，打包后为 app.asar 根目录) */
export const ELECTRON_ROOT = isPackaged ? app.getAppPath() : path.resolve(__dirname, '../..');

/** 项目/用户数据根目录 (开发环境: 源码根目录；打包生产环境: app.getPath('userData')) */
export const PROJECT_ROOT = isPackaged ? app.getPath('userData') : path.resolve(ELECTRON_ROOT, '..');

/** Server 源码目录 */
export const SERVER_SRC = isPackaged ? path.join(process.resourcesPath, 'config') : path.join(PROJECT_ROOT, 'server', 'src');

/** 配置文件目录 (打包后从 extraResources 的 resources/config 读取，开发时从 server/src/config 读取) */
export const CONFIG_ROOT = isPackaged
    ? (fs.existsSync(path.join(process.resourcesPath, 'config'))
        ? path.join(process.resourcesPath, 'config')
        : path.join(ELECTRON_ROOT, 'server', 'src', 'config'))
    : path.join(PROJECT_ROOT, 'server', 'src', 'config');

/** 客户端构建输出 (打包后在 app.asar 内的 dist/renderer，开发时在 client/dist) */
export const CLIENT_DIST = isPackaged
    ? path.join(ELECTRON_ROOT, 'dist', 'renderer')
    : path.join(path.resolve(ELECTRON_ROOT, '..'), 'client', 'dist');

/** 日志目录 */
export const LOG_DIR = path.join(PROJECT_ROOT, 'logs');

/** 记录主进程异常；打包态没有控制台，必须落盘才能排查。 */
function logMainProcessError(kind: string, detail: unknown): void {
    const message = detail instanceof Error ? `${detail.message}\n${detail.stack || ''}` : String(detail);
    console.error(`[Electron] ${kind}:`, detail);
    try {
        fs.mkdirSync(LOG_DIR, { recursive: true });
        fs.appendFileSync(path.join(LOG_DIR, 'main-process.log'), `[${new Date().toISOString()}] ${kind}: ${message}\n`);
    } catch {
        // 日志不可写不影响主流程
    }
}

process.on('uncaughtException', (error) => logMainProcessError('uncaughtException', error));
process.on('unhandledRejection', (reason) => logMainProcessError('unhandledRejection', reason));

/** Preload 脚本路径（编译后在 electron/dist/preload.cjs）。Electron preload 在 type=module 包内需要 .cjs。 */
export const PRELOAD_PATH = path.join(ELECTRON_ROOT, 'dist', 'preload.cjs');

// ── 路径环境变量注入（必须在任何 server 模块被 import 之前执行） ──
// server/src/utils/PathUtils.ts 在模块初始化时读取这些变量并冻结为常量。
// 若在 bundle 中先经由其他路径（如 agent:clear → AgentChatComponent）触发 PathUtils 初始化，
// 而环境变量尚未设置，CONFIG_ROOT 会错误回退到 electron/src/config（不存在）。
// 因此在入口模块顶层无条件注入，消除对 import 时序的依赖。
process.env.SERVER_ROOT = SERVER_SRC;
process.env.PROJECT_ROOT = PROJECT_ROOT;
process.env.CONFIG_ROOT = CONFIG_ROOT;
// 3D 无头预渲染产物：打包后在 resources/three/，开发时在 electron/dist/three/
process.env.SCENE3D_RUNTIME = isPackaged
    ? path.join(process.resourcesPath, 'three', 'scene-runtime.js')
    : path.join(ELECTRON_ROOT, 'dist', 'three', 'scene-runtime.js');
// Playwright 是 external 依赖：utilityProcess Worker 从 resources/workers 启动时
// 无法按相对路径解析，这里给出应用根 package.json 供 createRequire 定位 node_modules。
process.env.SCENE3D_REQUIRE_BASE = path.join(ELECTRON_ROOT, 'package.json');

// ── 加载 .env ──
// 使用动态 import 避免顶层 dotenv 副作用
let dotenv: any;
try {
    dotenv = await import('dotenv');
    // 只从用户数据目录读取。安装包内不得携带 .env（含密钥），
    // 生产环境由用户在 userData/.env 中配置。
    const envCandidatePaths = [path.join(PROJECT_ROOT, '.env')];

    for (const envPath of envCandidatePaths) {
        if (fs.existsSync(envPath)) {
            dotenv.config({ path: envPath });
            console.log('[Electron] .env loaded from', envPath);
            break;
        }
    }
} catch {
    console.log('[Electron] dotenv not available, skipping .env load');
}

// ── 判断是否开发模式 ──
const isDev = !app.isPackaged && (process.argv.includes('--dev') || process.env.NODE_ENV === 'development');

// ── 窗口引用 ──
let mainWindow: BrowserWindow | null = null;

// ── IPC 处理器注册（延迟导入，避免循环依赖） ──
async function registerIpcHandlers() {
    console.log('[Electron] Registering IPC handlers...');
    
    // 动态导入各 IPC 模块
    const { registerAgentIpc } = await import('./ipc/agent-handlers.js');
    const { registerFileIpc } = await import('./ipc/file-handlers.js');
    const { registerTerminalIpc } = await import('./ipc/terminal-handlers.js');
    const { registerGitIpc } = await import('./ipc/git-handlers.js');
    const { registerSettingsIpc } = await import('./ipc/settings-handlers.js');
    const { registerContextIpc, registerCompletionIpc } = await import('./ipc/context-handlers.js');
    const { registerAppIpc } = await import('./ipc/app-handlers.js');
    const { registerDiagnosticsIpc } = await import('./ipc/diagnostics-handlers.js');
    const { registerFileTreeIpc } = await import('./ipc/filetree-handlers.js');
    const { registerWorkflowIpc } = await import('./ipc/workflow-handlers.js');
    const { WorkflowRuntime } = await import('./workflow/workflow-runtime.js');
    const { registerLikeC4Ipc } = await import('./likec4/likec4-runtime.js');
    const { configurePlaywrightWorkerRuntime } = await import('./browser/playwright-runtime.js');
    const { configureDesktopWorkerRuntime } = await import('./browser/desktop-runtime.js');

    registerAgentIpc(ipcMain, mainWindow!);
    registerFileIpc(ipcMain);
    registerTerminalIpc(ipcMain, mainWindow!);
    registerGitIpc(ipcMain);
    registerSettingsIpc(ipcMain);
    registerContextIpc(ipcMain, mainWindow!);
    registerCompletionIpc(ipcMain, mainWindow!);
    registerAppIpc(ipcMain, mainWindow!);
    registerDiagnosticsIpc(ipcMain);
    registerFileTreeIpc(ipcMain);
    registerLikeC4Ipc();

    // Workflow：先初始化运行时（事件总线/工作区钩子），再注册 IPC
    WorkflowRuntime.getInstance().initialize(() => mainWindow);
    registerWorkflowIpc(ipcMain);
    await WorkflowRuntime.getInstance().start();

    // Playwright MCP：把浏览器自动化托管到独立 worker 进程
    configurePlaywrightWorkerRuntime();

    // agent-desktop：把桌面自动化（无障碍树，无需截图）托管到独立 worker 进程
    configureDesktopWorkerRuntime();

    console.log('[Electron] All IPC handlers registered.');
}

// ── 创建主窗口 ──
let pendingWindowLoad: (() => void) | null = null;

function createMainWindow(options: { deferLoad?: boolean } = {}): BrowserWindow {
    const win = new BrowserWindow({
        width: 1400,
        height: 900,
        minWidth: 900,
        minHeight: 600,
        title: 'DeepSeek IDE Agent',
        backgroundColor: '#1e1e1e', // VS Code dark theme background
        show: false, // 等 ready-to-show 再显示，避免白屏
        webPreferences: {
            preload: PRELOAD_PATH,
            nodeIntegration: false,       // 安全：禁用 Node 集成
            contextIsolation: true,        // 安全：启用上下文隔离
            sandbox: false,                // 需要 preload 访问 Node API
            webSecurity: true,
            spellcheck: false,
        },
    });

    console.log(`[Electron] Preload path: ${PRELOAD_PATH} (exists: ${fs.existsSync(PRELOAD_PATH)})`);

    let rendererRecoveryAttempted = false;
    win.webContents.on('render-process-gone', (_event, details) => {
        console.error('[Electron] Renderer process gone:', details);
        if (details.reason === 'clean-exit' || win.isDestroyed()) return;
        if (!rendererRecoveryAttempted) {
            rendererRecoveryAttempted = true;
            setTimeout(() => {
                if (!win.isDestroyed()) win.webContents.reload();
            }, 300);
            return;
        }
        dialog.showErrorBox('渲染进程异常退出', '界面进程连续异常退出，请重启应用。');
    });

    // 只允许未打包的 E2E 进程注入远程页面，防止生产包加载任意来源并继承 preload 特权 API。
    const e2eUrl = app.isPackaged ? undefined : process.env.ELECTRON_E2E_URL;
    const isInternalUrl = (url: string) =>
        url.startsWith('file://') ||
        (!app.isPackaged && (url.startsWith('http://localhost:') || Boolean(e2eUrl && url.startsWith(e2eUrl))));
    // 外部链接交给系统浏览器；禁止新窗口继承本应用 preload 特权。
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/i.test(url)) void shell.openExternal(url);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
        if (isInternalUrl(url)) return;
        event.preventDefault();
        if (/^https?:/i.test(url)) void shell.openExternal(url);
    });

    // 加载页面（可延后到 IPC 注册完成，避免首屏请求打到尚未注册的 handler）
    const performLoad = () => {
    // 加载失败时窗口默认永不显示（只等 ready-to-show），用户表现为“双击没反应”；
    // 统一捕获并在非 E2E 场景显示窗口 + 提示。
    const onLoadFailure = (error: unknown) => {
        logMainProcessError('page load failed', error);
        if (win.isDestroyed()) return;
        win.show();
        if (!e2eUrl) {
            dialog.showErrorBox('界面加载失败', `无法加载应用界面：${error instanceof Error ? error.message : String(error)}`);
        }
    };
    if (e2eUrl) {
        console.log(`[Electron] E2E mode: loading ${e2eUrl}`);
        win.loadURL(e2eUrl).catch(onLoadFailure);
    } else if (isDev) {
        const devPort = process.env.VITE_DEV_PORT || '5174';
        const devUrl = `http://localhost:${devPort}`;
        console.log(`[Electron] Dev mode: loading ${devUrl}`);
        win.loadURL(devUrl).catch(onLoadFailure);

        // 默认不自动打开 DevTools：自动打开会触发 Chromium DevTools 内部的
        // "Unknown VE context / Autofill.enable" 等无意义的控制台错误噪音。
        // 需要调试时以 ELECTRON_DEVTOOLS=1 启动，或按 F12 手动切换。
        const openDevToolsRequested =
            process.env.ELECTRON_DEVTOOLS === '1' || process.argv.includes('--devtools');
        if (openDevToolsRequested) {
            win.webContents.openDevTools({ mode: 'detach' });
        }

        // F12 手动切换 DevTools，便于按需调试
        win.webContents.on('before-input-event', (_event, input) => {
            if (input.type === 'keyDown' && input.key === 'F12') {
                win.webContents.toggleDevTools();
            }
        });
    } else {
        // 生产模式：加载 Vite 构建的静态文件
        const indexPath = path.join(CLIENT_DIST, 'index.html');
        if (fs.existsSync(indexPath)) {
            console.log(`[Electron] Production mode: loading ${indexPath}`);
            win.loadFile(indexPath).catch(onLoadFailure);
        } else if (app.isPackaged) {
            // 打包态缺前端资源就是打包缺陷：静默回退 localhost 只会留下一个连不上的白窗口。
            dialog.showErrorBox(
                '安装包不完整',
                `未找到前端资源：${indexPath}
请重新构建生产包（pnpm run build && pnpm run pack）。`,
            );
            app.exit(1);
            return;
        } else {
            console.error(`[Electron] Build not found at ${indexPath}, falling back to dev`);
            win.loadURL('http://localhost:5174').catch(onLoadFailure);
        }
    }
    };
    if (options.deferLoad) {
        pendingWindowLoad = performLoad;
    } else {
        performLoad();
    }

    // 就绪后显示窗口
    win.once('ready-to-show', () => {
        win.show();
        win.focus();
    });

    // 窗口关闭时清理
    win.on('closed', () => {
        mainWindow = null;
    });

    // 极端情况下 ready-to-show 不触发（加载挂起），也要让窗口可见，避免“进程活着但没窗口”。
    const showFallbackTimer = setTimeout(() => {
        if (!win.isDestroyed() && !win.isVisible()) {
            console.warn('[Electron] ready-to-show timeout, showing window anyway');
            win.show();
        }
    }, 15000);
    showFallbackTimer.unref?.();
    win.once('closed', () => clearTimeout(showFallbackTimer));

    return win;
}

// ── 应用生命周期 ──
// 单实例锁按 userData 生效：agent:live 用独立 userData 启动时不应被 dev 实例挡住，
// 这里显式放开（两条命令各自一套 userData，互不干扰）。
const allowMultiInstance = process.env.ELECTRON_ALLOW_MULTI_INSTANCE === '1';
const gotSingleInstanceLock = Boolean(process.env.ELECTRON_E2E_URL) || allowMultiInstance || app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });

    app.whenReady().then(async () => {
        console.log('[Electron] App ready, creating main window...');

        // 隐藏默认菜单栏（File/Edit/View 等对 IDE 无意义）
        Menu.setApplicationMenu(null);

        // 先建窗口但先不加载页面：registerIpcHandlers 里有一串动态 import + WorkflowRuntime.start，
        // 渲染进程若抢先发 workspace:status 之类请求，会撞上 "No handler registered"。
        mainWindow = createMainWindow({ deferLoad: true });

        // 注册所有 IPC 处理器
        await registerIpcHandlers();

        // IPC 就绪后再加载页面
        const loadPendingPage = pendingWindowLoad;
        pendingWindowLoad = null;
        loadPendingPage?.();

        // macOS: 点击 dock 图标时重新创建窗口
        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                mainWindow = createMainWindow();
            }
        });
    }).catch((error) => {
        // 初始化失败时窗口可能已经显示，但所有 IPC 都未注册。必须显式退出并提示，
        // 否则应用会以“界面可点但完全无响应”的状态继续运行。
        console.error('[Electron] Fatal initialization error:', error);
        dialog.showErrorBox('应用初始化失败', error instanceof Error ? error.message : String(error));
        app.exit(1);
    });
}

let normalShutdownStarted = false;
let normalShutdownMarked = false;
app.on('before-quit', (event) => {
    if (normalShutdownMarked) return;
    event.preventDefault();
    if (normalShutdownStarted) return;

    normalShutdownStarted = true;
    // 任一 worker 的 shutdown 不返回时，不能让进程永久驻留并占住单实例锁。
    const forceExitTimer = setTimeout(() => {
        console.error('[Electron] Graceful shutdown timed out; forcing exit.');
        app.exit(1);
    }, 15000);
    forceExitTimer.unref?.();
    void (async () => {
        try {
            const { shutdownLikeC4Runtime } = await import('./likec4/likec4-runtime.js');
            await shutdownLikeC4Runtime();
        } catch (error) {
            console.error('[Electron] Failed to shutdown LikeC4 runtime:', error);
        }

        try {
            const { shutdownDiagnosticsWorker } = await import('./diagnostics/diagnostics-runtime.js');
            await shutdownDiagnosticsWorker();
        } catch (error) {
            console.error('[Electron] Failed to shutdown diagnostics worker:', error);
        }

        try {
            const { shutdownFileTreeWorker } = await import('./filetree/filetree-runtime.js');
            await shutdownFileTreeWorker();
        } catch (error) {
            console.error('[Electron] Failed to shutdown file tree worker:', error);
        }

        try {
            const { shutdownGitDiffWorker } = await import('./git/git-diff-runtime.js');
            await shutdownGitDiffWorker();
        } catch (error) {
            console.error('[Electron] Failed to shutdown Git diff worker:', error);
        }

        try {
            const { shutdownTerminalWorker } = await import('./terminal/terminal-runtime.js');
            await shutdownTerminalWorker();
        } catch (error) {
            console.error('[Electron] Failed to shutdown terminal worker:', error);
        }

        try {
            const { shutdownPlaywrightWorkers } = await import('./browser/playwright-runtime.js');
            await shutdownPlaywrightWorkers();
        } catch (error) {
            console.error('[Electron] Failed to shutdown Playwright workers:', error);
        }

        try {
            const { shutdownDesktopWorkers } = await import('./browser/desktop-runtime.js');
            await shutdownDesktopWorkers();
        } catch (error) {
            console.error('[Electron] Failed to shutdown agent-desktop workers:', error);
        }

        try {
            const { WorkflowRuntime } = await import('./workflow/workflow-runtime.js');
            await WorkflowRuntime.getInstance().shutdown();
        } catch (error) {
            console.error('[Electron] Failed to shutdown workflow runtime:', error);
        }

        try {
            const { shutdownAgentSessionRuntime } = await import('./agent/agent-runtime.js');
            await shutdownAgentSessionRuntime();
        } catch (error) {
            console.error('[Electron] Failed to shutdown Agent session workers:', error);
        } finally {
            clearTimeout(forceExitTimer);
            normalShutdownMarked = true;
            app.quit();
        }
    })();
});

// 所有窗口关闭时退出（macOS 除外）
app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
