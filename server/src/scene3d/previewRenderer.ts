/**
 * 3D 无头预渲染：Playwright(Chromium) + three.js 运行时 → PNG。
 *
 * 流程：临时 HTTP 服务（127.0.0.1 随机端口 + 随机 token 前缀）→ 打开内联 HTML →
 * 载入 dist/three/scene-runtime.js → 渲染 → 截图 → 回收浏览器与服务。
 * 页面内同时回报三角面/包围盒/像素覆盖率，纯文本模型据此判断构图是否为空。
 */

import { createServer, type Server } from 'node:http';
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import crypto from 'node:crypto';
import { SERVER_ROOT } from '@/utils/PathUtils.js';
import { createPackagedRequire } from '@/utils/RuntimeRequire.js';
import { detectSystemBrowserChannel } from '@/utils/SystemBrowser.js';
import {
    classifyScene3dRenderer,
    describeScene3dGpu,
    planScene3dLaunch,
    readScene3dGpuPreference,
    type Scene3dGpuReport,
    type Scene3dLaunchPlan,
} from './gpuProfile.js';

export interface Scene3dRenderStats {
    objects: number;
    meshes: number;
    triangles: number;
    drawCalls: number;
    textures: number;
    geometries: number;
    animations: number;
    /** 使用自定义 GLSL ShaderMaterial 的材质数 */
    shaders?: number;
    /** WebGL 编译/链接错误（存在时对应材质会缺失或渲染为空） */
    shaderErrors?: string[];
    bounds: {
        min: [number, number, number];
        max: [number, number, number];
        size: [number, number, number];
        center: [number, number, number];
        radius: number;
    };
    durationMs: number;
    animation: Scene3dRenderAnimationInfo | null;
}

export interface Scene3dRenderAnimationInfo {
    duration: number;
    fps: number;
    loop: boolean;
    tracks: number;
    presets: number;
}

export interface Scene3dRenderPixelStats {
    coverage: number;
    meanLuma: number;
    minLuma: number;
    maxLuma: number;
    background: [number, number, number, number];
}

export interface Scene3dRenderResult {
    png: Buffer;
    stats: Scene3dRenderStats;
    pixelStats: Scene3dRenderPixelStats | null;
    width: number;
    height: number;
    durationMs: number;
    /** 本次渲染实际使用的后端（GPU 加速 / CPU 软渲染）；探测失败时为 null */
    gpu?: Scene3dGpuReport | null;
}

export interface Scene3dRenderRequest {
    workspaceRoot: string;
    /** 已校验的场景（可直接用于渲染） */
    spec: Record<string, any>;
    /** 解析 spec 内相对 src 的基准目录（工作区相对路径） */
    baseDir?: string;
    width?: number;
    height?: number;
    timeoutMs?: number;
    /** 渲染时间点（秒）；无动画时忽略 */
    time?: number;
}

export interface Scene3dAnimationRenderRequest extends Scene3dRenderRequest {
    fps?: number;
    from?: number;
    to?: number;
    /** 是否逐帧导出 PNG（默认 true） */
    frames?: boolean;
    /** 逐帧回调，便于调用方边渲染边写盘，避免大数组驻留内存 */
    onFrame?: (frame: { index: number; time: number; png: Buffer }) => Promise<void> | void;
}

export interface Scene3dAnimationRenderResult {
    width: number;
    height: number;
    fps: number;
    from: number;
    to: number;
    frameCount: number;
    coverage: { min: number; max: number; mean: number; samples: number } | null;
animation: Scene3dRenderAnimationInfo | null;
    durationMs: number;
    warnings: string[];
    /** 本次渲染实际使用的后端（GPU 加速 / CPU 软渲染）；探测失败时为 null */
    gpu?: Scene3dGpuReport | null;
}

const MIME_BY_EXT: Record<string, string> = {
    '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json',
    '.obj': 'text/plain; charset=utf-8',
    '.stl': 'model/stl',
    '.bin': 'application/octet-stream',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ktx2': 'image/ktx2',
    '.glsl': 'text/plain; charset=utf-8',
    '.vert': 'text/plain; charset=utf-8',
    '.frag': 'text/plain; charset=utf-8',
};

const MAX_VIEWPORT = 4096;
const MIN_VIEWPORT = 64;
const DEFAULT_TIMEOUT_MS = 60_000;

/** 串行化渲染：避免并发拉起多个 Chromium 拖垮桌面环境 */
let renderQueue: Promise<unknown> = Promise.resolve();

/** 首次回退成功后缓存可用的浏览器 channel，后续渲染不再逐层试探 */
let fallbackBrowserChannel: string | null = null;

/**
 * 最近一次探测到的渲染后端。只用于日志与计划解释，**不做负缓存**：
 * 同一台机器可能换显示器/插拔独显/驱动更新，下一个会话重新探测。
 */
let probedGpuReport: Scene3dGpuReport | null = null;

function isMissingBrowserExecutable(error: unknown): boolean {
    const message = String((error as Error)?.message || error);
    return /Executable doesn't exist|Please run the following command to download new browsers|browserType\.launch:.*(ENOENT|not found)/i.test(message);
}

/**
 * 拉起渲染用浏览器。
 *
 * 离线生产环境没有执行过 `playwright install`，Playwright 自带 Chromium 可能不存在；
 * 此时回退到系统 Chrome/Edge（Windows 10/11 默认带 Edge），保证 render_3d_preview 可用。
 */
async function launchPreviewBrowser(playwright: any, plan: Scene3dLaunchPlan): Promise<any> {
    const configuredChannel = String(process.env.SCENE3D_BROWSER_CHANNEL || '').trim();
    if (configuredChannel) {
        return playwright.chromium.launch({ headless: true, args: plan.args, channel: configuredChannel });
    }
    if (fallbackBrowserChannel) {
        return playwright.chromium.launch({ headless: true, args: plan.args, channel: fallbackBrowserChannel });
    }

    // 首选完整 Chromium（含 GPU 栈）；缺失则回退系统 Chrome/Edge（同样是完整浏览器）；
    // 最后才是默认 headless shell——它不含 GPU 栈，只能 SwiftShader 软渲染。
    const systemChannel = detectSystemBrowserChannel();
    const candidates: Array<{ channel?: string; label: string }> = [];
    if (plan.channel) candidates.push({ channel: plan.channel, label: `channel=${plan.channel}` });
    if (systemChannel && systemChannel !== plan.channel) {
        candidates.push({ channel: systemChannel, label: `channel=${systemChannel}` });
    }
    candidates.push({ label: '默认 headless shell' });

    let lastError: unknown = null;
    for (const [index, candidate] of candidates.entries()) {
        try {
            const browser = await playwright.chromium.launch({
                headless: true,
                args: plan.args,
                ...(candidate.channel ? { channel: candidate.channel } : {}),
            });
            if (candidate.channel) fallbackBrowserChannel = candidate.channel;
            if (index > 0) {
                console.warn(`[Scene3d] 渲染浏览器回退到 ${candidate.label}（首选 ${plan.channel ?? '默认'} 不可用）`);
            }
            return browser;
        } catch (error) {
            lastError = error;
            if (!isMissingBrowserExecutable(error)) throw error;
        }
    }
    throw lastError ?? new Error('3D 渲染浏览器启动失败：所有候选浏览器都不可用');
}

/** 页面内读取真实 WebGL 后端（UNMASKED_* 需 WEBGL_debug_renderer_info 扩展） */
const GPU_PROBE_SCRIPT = `(function(){
  try {
    var canvas = document.getElementById('scene');
    if (!canvas) return { webgl2: false, webgl1: false, vendor: null, renderer: null };
    var gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return { webgl2: false, webgl1: false, vendor: null, renderer: null };
    var debug = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      webgl2: typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext,
      webgl1: true,
      vendor: debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : String(gl.getParameter(gl.VENDOR)),
      renderer: debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER))
    };
  } catch (error) {
    return { webgl2: false, webgl1: false, vendor: null, renderer: null };
  }
})()`;

/** 探测失败不阻断渲染：拿不到后端就返回 null，渲染照常进行 */
async function probePageGpu(page: any): Promise<Scene3dGpuReport | null> {
    try {
        const raw = await withPageTimeout(page.evaluate(GPU_PROBE_SCRIPT), 'gpuProbe');
        if (!raw || typeof raw !== 'object') return null;
        return classifyScene3dRenderer(raw as { vendor?: string | null; renderer?: string | null; webgl2?: boolean; webgl1?: boolean });
    } catch {
        return null;
    }
}

/** 后端变化时打一条日志：走软渲染时把原因和启动计划一起说清，便于排查"为什么慢" */
function rememberProbedGpu(report: Scene3dGpuReport | null, plan: Scene3dLaunchPlan): void {
    if (!report) return;
    const changed = !probedGpuReport
        || probedGpuReport.backend !== report.backend
        || probedGpuReport.renderer !== report.renderer;
    probedGpuReport = report;
    if (!changed) return;
    if (report.backend === 'hardware') {
        console.info(`[Scene3d] 渲染后端：${describeScene3dGpu(report)}`);
    } else {
        console.warn(`[Scene3d] 渲染后端：${describeScene3dGpu(report)}；启动计划：${plan.note}`);
    }
}

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = renderQueue.then(task, task);
    renderQueue = next.catch(() => undefined);
    return next;
}

/** 单次渲染墙钟上限（含素材加载与逐帧截图） */
const MAX_RENDER_WALL_MS = 15 * 60_000;
/** 单次 page.evaluate 上限：Playwright 对 evaluate 不做超时，页面挂死会一直等下去 */
const PAGE_EVALUATE_TIMEOUT_MS = 120_000;

function withPageTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
            timer = setTimeout(
                () => reject(new Error(`3D 渲染页面无响应：${label} 超过 ${Math.round(PAGE_EVALUATE_TIMEOUT_MS / 1000)}s`)),
                PAGE_EVALUATE_TIMEOUT_MS,
            );
            timer.unref?.();
        }),
    ]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

export function resolveScene3dRuntimePath(): string | null {
    const candidates = [
        process.env.SCENE3D_RUNTIME,
        path.resolve(SERVER_ROOT, '..', 'electron', 'dist', 'three', 'scene-runtime.js'),
    ].filter((value): value is string => Boolean(value));
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    return null;
}

/**
 * Playwright 在打包产物里被标记为 external；utilityProcess Worker 的入口位于
 * resources/workers，无法按相对路径找到 node_modules，因此优先用主进程注入的
 * SCENE3D_REQUIRE_BASE（应用根 package.json）解析。
 */
async function loadPlaywright(): Promise<any> {
    const base = process.env.SCENE3D_REQUIRE_BASE;
    if (base) {
        try {
            return createRequire(base)('playwright');
        } catch {
            // 回退到打包感知的 require（resources/app.asar）或常规 ESM 解析
        }
    }
    try {
        return createPackagedRequire(import.meta.url)('playwright');
    } catch {
        // 开发/测试环境兜底
    }
    return import('playwright');
}

function clampViewport(value: unknown, fallback: number): number {
    const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
    return Math.max(MIN_VIEWPORT, Math.min(MAX_VIEWPORT, parsed));
}

function isInsideDirectory(parent: string, child: string): boolean {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function buildPreviewHtml(request: {
    spec: Record<string, any>;
    token: string;
    baseDir: string;
    width: number;
    height: number;
    time: number;
}): string {
    const safeSpec = JSON.stringify(request.spec).replace(/</g, '\\u003c');
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>scene3d preview</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0b0d12; }
  #scene { display: block; width: 100vw; height: 100vh; }
</style>
</head>
<body>
<canvas id="scene"></canvas>
<script src="runtime.js"></script>
<script>
(function () {
  var spec = ${safeSpec};
  var baseDir = ${JSON.stringify(request.baseDir || '')};
  var token = ${JSON.stringify(request.token)};
  var canvas = document.getElementById('scene');
  window.__scene3d = { ready: false };

  function joinPath(base, src) {
    var parts = String(base || '').split('/').concat(String(src || '').split('/'));
    var output = [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part || part === '.') continue;
      if (part === '..') { output.pop(); continue; }
      output.push(part);
    }
    return output.join('/');
  }

  function resolveUrl(src) {
    if (/^(data:|https?:|blob:|\\/)/.test(src)) return src;
    var joined = joinPath(baseDir, src);
    return '/s/' + token + '/' + joined.split('/').map(encodeURIComponent).join('/');
  }

  Scene3dRuntime
    .createPreview(canvas, spec, {
      resolveUrl: resolveUrl,
      interactive: false,
      pixelStats: true,
      width: ${request.width},
      height: ${request.height},
      time: ${request.time},
    })
    .then(function (handle) {
      var state = {
        ready: true,
        time: handle.time(),
        duration: handle.duration(),
        animation: handle.animation(),
        stats: handle.stats(),
        pixelStats: handle.pixelStats(),
      };
      state.setTime = function (time) { handle.setTime(time); return handle.time(); };
      state.capture = function () { return canvas.toDataURL('image/png'); };
      state.pixelStatsAt = function (time) { handle.setTime(time); return handle.pixelStats(); };
      window.__scene3d = state;
    })
    .catch(function (error) {
      window.__scene3d = { ready: false, error: String((error && error.message) || error) };
    });
})();
</script>
</body>
</html>`;
}

interface StaticServerHandle {
    server: Server;
    origin: string;
}

async function startStaticServer(options: {
    workspaceRoot: string;
    runtimePath: string;
    html: string;
    token: string;
}): Promise<StaticServerHandle> {
    const { workspaceRoot, runtimePath, html, token } = options;
    const runtimeBytes = await fs.readFile(runtimePath);
    const workspaceAbsolute = path.resolve(workspaceRoot);

    const server = createServer(async (req, res) => {
        try {
const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
            // 非法 percent 编码（如 /s/%zz/）会让 decodeURIComponent 抛 URIError；
            // 必须在这里按 400 拒绝，否则整页渲染会因单个坏请求变成 500。
            let pathname: string;
            try {
                pathname = decodeURIComponent(requestUrl.pathname);
            } catch {
                res.writeHead(400);
                res.end('bad request');
                return;
            }

            // 所有路由都必须带上本次渲染的随机 token，避免本机其它进程探测端口后读取工作区文件
            const prefix = `/s/${token}/`;
            if (!pathname.startsWith(prefix)) {
                res.writeHead(404);
                res.end('not found');
                return;
            }
            const relative = pathname.slice(prefix.length);

            if (relative === '' || relative === 'index.html') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(html);
                return;
            }
            if (relative === 'runtime.js') {
                res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(runtimeBytes);
                return;
            }
            if (!relative || relative.includes('\0') || relative.split('/').includes('..')) {
                res.writeHead(400);
                res.end('bad path');
                return;
            }
            const absolute = path.resolve(workspaceAbsolute, relative);
            if (!isInsideDirectory(workspaceAbsolute, absolute)) {
                res.writeHead(403);
                res.end('forbidden');
                return;
            }
            const stat = await fs.stat(absolute).catch(() => null);
            if (!stat || !stat.isFile()) {
                res.writeHead(404);
                res.end('not found');
                return;
            }
            const extension = path.extname(absolute).toLowerCase();
            res.writeHead(200, {
                'Content-Type': MIME_BY_EXT[extension] || 'application/octet-stream',
                'Content-Length': stat.size,
                'Cache-Control': 'no-store',
            });
            res.end(await fs.readFile(absolute));
        } catch (error: any) {
            res.writeHead(500);
            res.end(String(error?.message || error));
        }
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return { server, origin: `http://127.0.0.1:${port}` };
}

async function closeServer(server: Server): Promise<void> {
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

interface PreviewSession {
    page: any;
    origin: string;
    state: any;
    gpu: Scene3dGpuReport | null;
    close: () => Promise<void>;
}

async function openPreviewSession(request: {
    workspaceRoot: string;
    spec: Record<string, any>;
    baseDir?: string;
    width: number;
    height: number;
    time?: number;
    timeoutMs?: number;
}): Promise<PreviewSession> {
    const runtimePath = resolveScene3dRuntimePath();
    if (!runtimePath) {
        throw new Error(
            '缺少 3D 渲染运行时（scene-runtime.js）。请先执行 `pnpm --filter deepseek-ide-agent-electron run build:scene-runtime`，'
            + '或设置环境变量 SCENE3D_RUNTIME 指向打包产物。',
        );
    }

const plan = planScene3dLaunch({
        preference: readScene3dGpuPreference(process.env.SCENE3D_GPU),
        configuredChannel: process.env.SCENE3D_BROWSER_CHANNEL,
        probed: probedGpuReport,
    });

    let playwright: any;
    try {
        playwright = await loadPlaywright();
    } catch (error: any) {
        throw new Error(`Playwright 未安装，无法进行 3D 预渲染：${error?.message || error}`);
    }

    const token = crypto.randomUUID();
    const html = buildPreviewHtml({
        spec: request.spec,
        token,
        baseDir: (request.baseDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
        width: request.width,
        height: request.height,
        time: Number.isFinite(request.time) ? Number(request.time) : 0,
    });

    const { server, origin } = await startStaticServer({
        workspaceRoot: request.workspaceRoot,
        runtimePath,
        html,
        token,
    });

    let browser: any = null;
    const consoleErrors: string[] = [];
    try {
browser = await launchPreviewBrowser(playwright, plan);
        const page = await browser.newPage({ viewport: { width: request.width, height: request.height }, deviceScaleFactor: 1 });
        page.on('pageerror', (error: any) => consoleErrors.push(String(error?.message || error)));
        page.on('console', (message: any) => {
            if (message.type() === 'error') consoleErrors.push(message.text());
        });
        // 渲染页只允许访问本次临时服务与内存资源，防止模型内嵌 URL 发起外部请求
        await page.route('**/*', (route: any) => {
            const requestUrl = String(route.request().url());
            if (requestUrl.startsWith(origin) || requestUrl.startsWith('data:') || requestUrl.startsWith('blob:')) {
                return route.continue();
            }
            return route.abort();
        });

        await page.goto(`${origin}/s/${token}/`, { waitUntil: 'load', timeout: 20_000 });
        const timeout = Math.max(5_000, Math.min(180_000, request.timeoutMs ?? DEFAULT_TIMEOUT_MS));
        // 字符串表达式：避免 Node 侧 TS 需要 DOM lib 类型
        await page.waitForFunction(
            'Boolean(window.__scene3d && (window.__scene3d.ready || window.__scene3d.error))',
            undefined,
            { timeout, polling: 100 },
        );
        const state = await page.evaluate('window.__scene3d');
        if (!state?.ready) {
            const detail = [state?.error, ...consoleErrors.slice(-4)].filter(Boolean).join(' | ');
            throw new Error(`3D 渲染失败：${detail || '未知错误'}`);
        }
const gpu = await probePageGpu(page);
        rememberProbedGpu(gpu, plan);
        return {
            page,
            origin,
            state,
            gpu,
            close: async () => {
                await browser?.close().catch(() => undefined);
                await closeServer(server).catch(() => undefined);
            },
        };
    } catch (error) {
        if (browser) await browser.close().catch(() => undefined);
        await closeServer(server).catch(() => undefined);
        throw error;
    }
}

async function renderInternal(request: Scene3dRenderRequest): Promise<Scene3dRenderResult> {
    const startedAt = Date.now();
    const width = clampViewport(request.width, 1280);
    const height = clampViewport(request.height, 720);
    const session = await openPreviewSession({ ...request, width, height });
    try {
        const png = await session.page.screenshot({ type: 'png', animations: 'disabled' });
        return {
            png: Buffer.from(png),
            stats: session.state.stats,
pixelStats: session.state.pixelStats ?? null,
            width,
            height,
            durationMs: Date.now() - startedAt,
            gpu: session.gpu ?? null,
        };
    } finally {
        await session.close();
    }
}

const MAX_FRAMES = 900;
const MAX_ANIMATION_SECONDS = 60;

async function renderAnimationInternal(request: Scene3dAnimationRenderRequest): Promise<Scene3dAnimationRenderResult> {
    const startedAt = Date.now();
    const width = clampViewport(request.width, 960);
    const height = clampViewport(request.height, 540);
    const warnings: string[] = [];
    const session = await openPreviewSession({ ...request, width, height });
    try {
        const shaderErrors = Array.isArray(session.state.stats?.shaderErrors)
            ? (session.state.stats.shaderErrors as string[])
            : [];
        if (shaderErrors.length > 0) {
            warnings.push(`着色器编译/链接失败：${shaderErrors.slice(0, 2).join(' | ')}`);
        }
        const animation: Scene3dRenderAnimationInfo | null = session.state.animation ?? null;
        const fps = Math.max(1, Math.min(60, Math.round(request.fps ?? animation?.fps ?? 30)));
        const duration = animation?.duration ?? 0;
        const from = Math.max(0, Math.min(duration || MAX_ANIMATION_SECONDS, Number.isFinite(request.from) ? Number(request.from) : 0));
        let to = Math.min(
            duration || MAX_ANIMATION_SECONDS,
            Number.isFinite(request.to) ? Number(request.to) : (duration || Math.min(MAX_ANIMATION_SECONDS, 6)),
        );
        if (!(to > from)) to = Math.min(from + 1, duration || from + 1);
        if (to - from > MAX_ANIMATION_SECONDS) {
            warnings.push(`时长 ${(to - from).toFixed(1)}s 超过 ${MAX_ANIMATION_SECONDS}s 上限，已裁剪`);
            to = from + MAX_ANIMATION_SECONDS;
        }
        let frameCount = Math.max(1, Math.round((to - from) * fps));
        if (frameCount > MAX_FRAMES) {
            warnings.push(`帧数 ${frameCount} 超过 ${MAX_FRAMES} 上限，已按 ${MAX_FRAMES} 帧导出（有效帧率 ${(MAX_FRAMES / (to - from)).toFixed(1)}fps）`);
            frameCount = MAX_FRAMES;
        }
if (!animation) {
            warnings.push('场景没有 animation 时间轴，导出的是同一静态画面的重复帧');
        }

        // 硬截止时间：单帧 evaluate 无响应时没有它，一个挂死页面会永久占住 renderQueue，
        // 之后所有 3D 预览/导出都会排在后面一起卡死。
        const deadline = Date.now() + MAX_RENDER_WALL_MS;
        const assertDeadline = (stage: string) => {
            if (Date.now() > deadline) {
                throw new Error(`3D 动画渲染超时（${Math.round(MAX_RENDER_WALL_MS / 1000)}s，${stage} 阶段）`);
            }
        };

        let coverage: Scene3dAnimationRenderResult['coverage'] = null;
        const samples = Math.min(9, frameCount);
        if (samples > 0) {
            const values: number[] = [];
            for (let index = 0; index < samples; index += 1) {
                const time = frameCount > 1 ? from + ((to - from) * index) / (samples - 1) : from;
assertDeadline('采样');
                const stats = await withPageTimeout(
                    session.page.evaluate(
                        `(function(){var s=window.__scene3d.pixelStatsAt(${Number(time)});return s?s.coverage:null;})()`,
                    ),
                    'pixelStatsAt',
                );
                if (typeof stats === 'number') values.push(stats);
            }
            if (values.length > 0) {
                coverage = {
                    min: Math.min(...values),
                    max: Math.max(...values),
                    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
                    samples: values.length,
                };
            }
        }

        if (request.frames !== false) {
            const step = frameCount > 1 ? (to - from) / (frameCount - 1) : 0;
            for (let index = 0; index < frameCount; index += 1) {
                const time = from + step * index;
assertDeadline('逐帧截图');
                const dataUrl = await withPageTimeout(
                    session.page.evaluate(
                        `(function(){window.__scene3d.setTime(${Number(time)});return window.__scene3d.capture();})()`,
                    ),
                    `capture(frame ${index})`,
                );
                const base64 = String(dataUrl || '').slice(String(dataUrl || '').indexOf(',') + 1);
                if (!base64) throw new Error(`第 ${index} 帧截图失败`);
                await request.onFrame?.({ index, time, png: Buffer.from(base64, 'base64') });
            }
        }

        // 导出结束后回到初始时间点，便于随后截图保持一致
        await session.page.evaluate(`window.__scene3d.setTime(${Number(from)})`).catch(() => undefined);

        return {
            width,
            height,
            fps,
            from,
            to,
            frameCount: request.frames === false ? 0 : frameCount,
coverage,
            animation,
            durationMs: Date.now() - startedAt,
            warnings,
            gpu: session.gpu ?? null,
        };
    } finally {
        await session.close();
    }
}

export function renderScene3dPreview(request: Scene3dRenderRequest): Promise<Scene3dRenderResult> {
    return runExclusive(() => renderInternal(request));
}

export function renderScene3dAnimation(request: Scene3dAnimationRenderRequest): Promise<Scene3dAnimationRenderResult> {
    return runExclusive(() => renderAnimationInternal(request));
}
