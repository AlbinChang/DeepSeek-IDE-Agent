/**
 * 3D 渲染后端探测与启动策略（纯函数，便于单测）。
 *
 * 背景（实测 2026-12-12，RTX 3080 Laptop + Intel Iris Xe）：
 * Playwright `headless: true` 默认走 `chromium_headless_shell`——这个精简外壳**不含 GPU 栈**，
 * 无论传不传 `--use-angle=swiftshader`，`UNMASKED_RENDERER_WEBGL` 恒为 SwiftShader；
 * 只有完整 Chromium（`channel: 'chromium'` 或系统 Chrome/Edge，即 new headless）才能拿到真实 GPU。
 * 同一基准（2000 实例 @1280x720，60 帧中位）软件 37.4ms / 硬件 2.0ms。
 *
 * 因此策略是：优先用含 GPU 栈的浏览器，参数上**不强制**软件渲染；
 * 真正没有 GPU 的机器由 Chromium 自己落回 SwiftShader（保留 `--enable-unsafe-swiftshader` 许可），
 * 保证"检测到 GPU 用 GPU、检测不到用 CPU"且不白屏。
 */

export type Scene3dGpuBackend = 'hardware' | 'software' | 'unavailable';

export type Scene3dGpuPreference = 'auto' | 'hardware' | 'software';

export interface Scene3dGpuReport {
    backend: Scene3dGpuBackend;
    accelerated: boolean;
    vendor: string | null;
    renderer: string | null;
    /** 判定依据（人类可读），用于解释为什么走了软件渲染 */
    reason: string;
}

/**
 * 软件渲染特征。注意顺序：SwiftShader 的 ANGLE 字符串里同时含 `Vulkan`，
 * 必须**先**判软件，否则会被硬件规则误判成加速。
 */
const SOFTWARE_PATTERNS: RegExp[] = [
    /swiftshader/i,
    /llvmpipe/i,
    /softpipe/i,
    /lavapipe/i,
    /software\s*(rasterizer|renderer|adapter)/i,
    /microsoft\s*basic\s*render/i,
    /basic\s*render\s*driver/i,
    /mesa\s*offscreen/i,
    /gallium\s*llvmpipe/i,
];

const HARDWARE_PATTERNS: RegExp[] = [
    /nvidia|geforce|quadro|rtx\s*\d|gtx\s*\d/i,
    /radeon|amd\s|advanced\s+micro\s+devices/i,
    /intel|iris|uhd\s*graphics|arc\s*\(/i,
    /apple\s*(m\d|gpu)/i,
    /adreno|mali|powervr/i,
    /direct3d\s*11|d3d11/i,
    /metal\s*-/i,
    /vulkan\s+\d/i,
];

/**
 * 从页面的 WebGL 调试信息判定后端。拿不到标识串时保守按软件渲染处理——宁可低估性能，
 * 也不要宣称"已硬件加速"却实际没有。
 */
export function classifyScene3dRenderer(input: {
    vendor?: string | null;
    renderer?: string | null;
    webgl2?: boolean;
    webgl1?: boolean;
}): Scene3dGpuReport {
    const vendor = typeof input.vendor === 'string' && input.vendor.trim() ? input.vendor.trim() : null;
    const renderer = typeof input.renderer === 'string' && input.renderer.trim() ? input.renderer.trim() : null;
    const haystack = `${vendor ?? ''} ${renderer ?? ''}`.trim();

    if (!input.webgl2 && !input.webgl1) {
        return {
            backend: 'unavailable',
            accelerated: false,
            vendor,
            renderer,
            reason: '页面无法创建 WebGL 上下文（WebGL1/WebGL2 均不可用）',
        };
    }
    if (!haystack) {
        return {
            backend: 'software',
            accelerated: false,
            vendor,
            renderer,
            reason: '拿不到 GPU 标识字符串（可能被禁用调试扩展），按软件渲染处理',
        };
    }
    const software = SOFTWARE_PATTERNS.find((pattern) => pattern.test(haystack));
    if (software) {
        return {
            backend: 'software',
            accelerated: false,
            vendor,
            renderer,
            reason: `命中软件渲染特征（${software.source}）`,
        };
    }
    const hardware = HARDWARE_PATTERNS.find((pattern) => pattern.test(haystack));
    if (hardware) {
        return {
            backend: 'hardware',
            accelerated: true,
            vendor,
            renderer,
            reason: `命中硬件 GPU 特征（${hardware.source}）`,
        };
    }
    return {
        backend: 'software',
        accelerated: false,
        vendor,
        renderer,
        reason: '未识别的 GPU 标识，保守按软件渲染处理',
    };
}

/** 读取 SCENE3D_GPU 环境变量：auto（默认）/ hardware / software（含 cpu、off 别名） */
export function readScene3dGpuPreference(raw: unknown): Scene3dGpuPreference {
    const value = String(raw ?? '').trim().toLowerCase();
    if (value === 'software' || value === 'cpu' || value === 'off' || value === '0' || value === 'false') return 'software';
    if (value === 'hardware' || value === 'gpu' || value === 'on' || value === '1' || value === 'true') return 'hardware';
    return 'auto';
}

export interface Scene3dLaunchPlan {
    /** Playwright channel：`chromium` = 完整 Chromium（new headless，含 GPU 栈）；null = 默认 headless shell */
    channel: string | null;
    args: string[];
    preference: Scene3dGpuPreference;
    /** 本计划是否以"尝试硬件加速"为目标（false 表示显式软件渲染） */
    attemptHardware: boolean;
    note: string;
}

/** 与后端无关的稳定参数：颜色配置固定 srgb，避免截图忽明忽暗 */
const BASE_ARGS = [
    '--hide-scrollbars',
    '--mute-audio',
    '--disable-dev-shm-usage',
    '--force-color-profile=srgb',
];

/** 允许 SwiftShader：真没 GPU 时 Chromium 能自己落回软渲染，而不是直接 WebGL 失败 */
const SOFTWARE_ALLOW_ARGS = ['--enable-unsafe-swiftshader'];

/** 强软件渲染时的 ANGLE 后端选择 */
const SOFTWARE_FORCE_ARGS = ['--use-angle=swiftshader'];

/**
 * 选择启动计划。
 *
 * - `software` 偏好：保持历史上的软件路径（headless shell + 强制 ANGLE SwiftShader），用于排查与兜底。
 * - `auto`/`hardware`：用完整 Chromium 走 new headless，不强制软件渲染；
 *   真无 GPU 的机器由 Chromium 自动落回 SwiftShader（`--enable-unsafe-swiftshader` 提供许可）。
 */
export function planScene3dLaunch(options: {
    preference?: Scene3dGpuPreference;
    configuredChannel?: string | null;
    /** 上一次探测结果；仅用于日志解释，不改变计划（环境可能变化，不做负缓存） */
    probed?: Scene3dGpuReport | null;
}): Scene3dLaunchPlan {
    const preference = options.preference ?? 'auto';
    const configuredChannel = typeof options.configuredChannel === 'string' && options.configuredChannel.trim()
        ? options.configuredChannel.trim()
        : null;
    const probed = options.probed ?? null;

    if (preference === 'software') {
        return {
            channel: configuredChannel,
            args: [...BASE_ARGS, ...SOFTWARE_FORCE_ARGS, ...SOFTWARE_ALLOW_ARGS],
            preference,
            attemptHardware: false,
            note: 'SCENE3D_GPU=software：强制软件渲染（headless shell + ANGLE SwiftShader）',
        };
    }

    const probedNote = probed
        ? `上次探测：${probed.backend}（${probed.reason}）`
        : '尚未探测';
    return {
        channel: configuredChannel ?? 'chromium',
        args: [...BASE_ARGS, ...SOFTWARE_ALLOW_ARGS],
        preference,
        attemptHardware: true,
        note: `使用完整 Chromium（new headless，含 GPU 栈）；未强制软件渲染。${probedNote}`,
    };
}

/**
 * 把探测结果转成一句给模型/日志的后端说明，不含路径等机器细节。
 */
export function describeScene3dGpu(report: Scene3dGpuReport | null | undefined): string {
    if (!report) return '渲染后端未知（未探测）';
    if (report.backend === 'hardware') {
        return `GPU 硬件加速（${report.renderer || report.vendor || '已识别 GPU'}）`;
    }
    if (report.backend === 'unavailable') {
        return '无可用 WebGL 上下文';
    }
    return `CPU 软件渲染（${report.renderer || 'SwiftShader/软件光栅'}）：此机器无可用 GPU 或驱动被禁用，渲染较慢属预期`;
}