/** Agent ↔ Blender Worker ↔ bpy(Python) 的 NDJSON IPC 协议。 */
export const BLENDER_PROTOCOL_VERSION = 1;
/** 单条 NDJSON 消息的字节上限；超过即整行丢弃，避免半行无限增长撑爆内存。 */
export const BLENDER_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const BLENDER_OPERATIONS = ['ping', 'info', 'run_python', 'render', 'render_animation', 'export_glb',
    'import_asset', 'shutdown',] as const;
export type BlenderOperation = (typeof BLENDER_OPERATIONS)[number];
/** 需要真正转发给 bpy 进程的操作。 */
export type BlenderPythonOperation = 'info' | 'run_python' | 'render' | 'render_animation' | 'export_glb' | 'import_asset';
/** 各操作的默认超时（毫秒）。worker 与工具层共用同一份，避免两端口径不一致。 */
export const BLENDER_DEFAULT_TIMEOUT_MS: Readonly<Record<BlenderPythonOperation, number>> = Object.freeze({ info: 60000,
    run_python: 120000, render: 600000, render_animation: 1800000, export_glb: 180000, import_asset: 120000, });
export const BLENDER_MAX_TIMEOUT_MS = 1800000;
export interface BlenderRequest {
    id: number;
    op: BlenderOperation;
    payload?: Record<string, unknown>;
    /** 本次请求的耗时上限；省略时由 worker 取 BLENDER_DEFAULT_TIMEOUT_MS。 */
    timeoutMs?: number;
    /** 父进程 → worker：受限工作目录（绝对路径）。目录变化时 worker 会重启 Python 进程。 */
    workDir?: string;
}
export interface BlenderCancelRequest {
    type: 'cancel';
    id: number;
}
export type BlenderClientMessage = BlenderRequest | BlenderCancelRequest;
export interface BlenderReadyMessage {
    type: 'ready';
    protocolVersion: number;
    pid: number;
    /** 运行时标识，如 `node v20.11.0` / `CPython 3.13.3`。 */
    runtime: string;
    /** Python 侧握手时携带的 bpy 版本；Node worker 自身握手时缺省。 */
    bpyVersion?: string;
}
export interface BlenderLogMessage {
    type: 'log';
    level: 'info' | 'warn' | 'error';
    message: string;
}
/** worker → 父进程：请求进入某个耗时阶段，父进程据此放宽该请求的兜底定时器。 */
export interface BlenderProgressMessage {
    type: 'progress';
    id: number;
    /** python-start：正在拉起/重启 bpy Python 进程（含 import bpy） */
    phase: 'python-start';
}
export interface BlenderErrorPayload {
    code: string;
    message: string;
    detail?: string;
}
export type BlenderResponse = {
    id: number;
    ok: true;
    result: unknown;
} | { id: number;
    ok: false;
    error: BlenderErrorPayload;
};
export type BlenderWorkerMessage = BlenderReadyMessage | BlenderLogMessage | BlenderProgressMessage | BlenderResponse;
export const BLENDER_ERROR_CODES = {
    /** venv/bpy/worker 入口缺失、进程无法启动或崩溃过于频繁。 */
    unavailable: 'BLENDER_UNAVAILABLE', timeout: 'BLENDER_TIMEOUT',
    /** Python 侧执行失败、渲染/导出失败等一般错误。 */
    error: 'BLENDER_ERROR', cancelled: 'BLENDER_CANCELLED', workerExited: 'BLENDER_WORKER_EXITED', busy: 'BLENDER_BUSY',
    invalidRequest: 'BLENDER_INVALID_REQUEST', pathOutsideWorkDir: 'BLENDER_PATH_OUTSIDE_WORKDIR',
    sandboxViolation: 'BLENDER_SANDBOX_VIOLATION', protocol: 'BLENDER_PROTOCOL_ERROR', } as const;
export class BlenderToolError extends Error {
    public readonly code: string;
    public readonly detail?: string;
    constructor(code: string, message: string, detail?: string) { super(message);
        this.name = 'BlenderToolError';
        this.code = code;
        this.detail = detail;
    }
    public toPayload(): BlenderErrorPayload {
        return { code: this.code, message: this.message, ...(this.detail ? { detail: this.detail } : {}) };
    }
}
export function isBlenderPythonOperation(op: unknown): op is BlenderPythonOperation {
    return op === 'info' || op === 'run_python' || op === 'render' || op === 'render_animation'
        || op === 'export_glb' || op === 'import_asset';
}
export function isBlenderClientMessage(value: unknown): value is BlenderClientMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'cancel')
        return Number.isInteger(message.id);
    return Number.isInteger(message.id)
        && (BLENDER_OPERATIONS as readonly string[]).includes(String(message.op))
        && (message.payload === undefined || (typeof message.payload === 'object' && message.payload !== null))
        && (message.timeoutMs === undefined || typeof message.timeoutMs === 'number')
        && (message.workDir === undefined || typeof message.workDir === 'string');
}
export function isBlenderWorkerMessage(value: unknown): value is BlenderWorkerMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'ready') { return message.protocolVersion === BLENDER_PROTOCOL_VERSION
            && typeof message.pid === 'number'
            && typeof message.runtime === 'string';
    }
    if (message.type === 'log')
        return typeof message.message === 'string';
    if (message.type === 'progress')
        return Number.isInteger(message.id) && message.phase === 'python-start';
    return Number.isInteger(message.id)
        && typeof message.ok === 'boolean'
        && (message.ok === true || (typeof message.error === 'object' && message.error !== null));
}
export function normalizeBlenderTimeout(op: BlenderPythonOperation, requested?: number): number {
    const fallback = BLENDER_DEFAULT_TIMEOUT_MS[op];
    if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0)
        return fallback;
    return Math.min(BLENDER_MAX_TIMEOUT_MS, Math.max(1000, Math.trunc(requested)));
}
/**
 * Python 侧启动（含 import bpy）的时间上限。
 * worker 守护者用它判定启动超时；工具层兜底定时器也按同一口径留出余量，
 * 避免 Python 冷启动较慢时被工具层提前误判为超时。
 */
export const BLENDER_PYTHON_READY_TIMEOUT_DEFAULT_MS = 60000;
export function resolveBlenderPythonReadyTimeoutMs(): number {
    const raw = Number(process.env.BLENDER_PYTHON_READY_TIMEOUT_MS);
    if (!Number.isFinite(raw))
        return BLENDER_PYTHON_READY_TIMEOUT_DEFAULT_MS;
    return Math.min(600000, Math.max(1000, Math.trunc(raw)));
}
// ---------------------------------------------------------------------------
// Python 侧返回结构
// ---------------------------------------------------------------------------
export interface BlenderGpuInfo {
    /** 是否执行过无头 GPU 探测（gpu.init + 一帧 8×8 EEVEE 渲染尝试）。 */
    probed: boolean;
    /** 是否成功拿到无头 GPU 后端；未探测时为 null。 */
    headlessGpu: boolean | null;
    /** EEVEE 是否实际渲染成功；未探测时为 null。 */
    eeveeRenderable: boolean | null;
    backend: string | null;
    vendor: string | null;
    renderer: string | null;
    /** 探测耗时（秒）。 */
    probeSeconds: number | null;
    error?: string;
    eeveeError?: string;
}
export interface BlenderInfoResult {
    bpyVersion: string;
    pythonVersion: string;
    protocolVersion: number;
    pid: number;
    /** 渲染引擎枚举里静态列出的标识；Cycles 是动态注册，不在此列。 */
    engines: string[];
    cyclesAvailable: boolean;
    /** EEVEE 引擎枚举存在（不等于无头可渲染，见 eeveeRenderable）。 */
    eeveeAvailable: boolean;
    /** 是否能在无头环境拿到 GPU 后端；未探测时为 null。 */
    headlessGpu: boolean | null;
    /** EEVEE 是否已在无头环境实际渲染成功；未探测时为 null。 */
    eeveeRenderable: boolean | null;
    gpu: BlenderGpuInfo;
    gltfExporterAvailable: boolean;
    /** 本进程渲染使用的设备（Cycles CPU）。 */
    device: 'CPU';
    /** 当前场景对象数（便于确认进程内场景状态）。 */
    objects: number;
}
export interface BlenderRunPythonResult {
    stdout: string;
    stderr: string;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
    /** 代码里 `result` 变量的 repr 摘要；未设置时为 null。 */
    returnValue: string | null;
    returnValueTruncated: boolean;
    objects: number;
    /** 当前场景对象名（最多 50 个）。 */
    objectNames: string[];
    durationMs: number;
}
export type BlenderPrimitive = 'cube' | 'sphere' | 'cylinder' | 'cone' | 'plane' | 'torus' | 'monkey';
export type BlenderLightType = 'sun' | 'point' | 'area' | 'spot';
export interface BlenderSceneObjectSpec {
    type: BlenderPrimitive;
    name?: string;
    location?: number[];
    rotation?: number[];
    scale?: number[];
    /** RGBA，0..1；缺省为浅灰。 */
    color?: number[];
    metallic?: number;
    roughness?: number;
    emission?: number[];
    emissionStrength?: number;
}
export interface BlenderLightSpec {
    type: BlenderLightType;
    name?: string;
    location?: number[];
    rotation?: number[];
    energy?: number;
    color?: number[];
}
export interface BlenderSceneSpec {
    /** 是否先清空当前场景；默认 true。 */
    clear?: boolean;
    objects?: BlenderSceneObjectSpec[];
    lights?: BlenderLightSpec[];
    world?: { color?: number[];
        strength?: number;
    };
}
export interface BlenderCameraSpec {
    location?: number[];
    target?: number[];
    lens?: number;
}
/** 照片级渲染常用质量参数；render / render_animation 共用。 */
export interface BlenderRenderQualityOptions {
    /** Cycles 降噪（优先 OIDN）；默认 true，低采样也能得到干净画面。 */
    denoise?: boolean;
    /** Cycles 自适应采样；默认 true。 */
    adaptive?: boolean;
    /** 自适应采样阈值（噪声阈值），默认 0.01。 */
    adaptiveThreshold?: number;
    /** 运动模糊（动画写实关键项），默认 render=false / render_animation=true。 */
    motionBlur?: boolean;
    /** 快门开合时间（0..2），默认 0.5。 */
    motionBlurShutter?: number;
    /** 曝光（EV），省略时沿用场景设置。 */
    exposure?: number;
    /** 视图变换，如 AgX / Filmic / Standard / Khronos PBR Neutral；省略时沿用场景。 */
    viewTransform?: string;
    /** 外观，如 "AgX - Medium High Contrast"；省略时沿用场景。 */
    look?: string;
    /** 持久缓存（跨帧复用几何/BVH），动画渲染默认 true。 */
    persistentData?: boolean;
}
export interface BlenderRenderRequest extends BlenderRenderQualityOptions {
    /** 相对受限工作目录或绝对路径；必须落在工作目录内。 */
    outputPath: string;
    width?: number;
    height?: number;
    samples?: number;
    camera?: BlenderCameraSpec;
    /** 省略时渲染进程内已构建的场景。 */
    scene?: BlenderSceneSpec;
    filmTransparent?: boolean;
    /** 默认 CYCLES（CPU）。EEVEE 需要无头 GPU，未必可用。 */
    engine?: 'CYCLES' | 'EEVEE';
    /** 渲染指定动画帧；省略时使用场景当前帧。 */
    frame?: number;
}
export interface BlenderRenderResult {
    outputPath: string;
    bytes: number;
    /** 实际写出的 PNG 像素尺寸（从输出文件读回）。 */
    width: number;
    height: number;
    samples: number;
    engine: string;
    device: string;
    durationMs: number;
    objects: number;
    frame: number;
    denoised: boolean;
    adaptive: boolean;
    motionBlur: boolean;
    viewTransform: string;
    look: string;
    exposure: number;
}
export interface BlenderRenderAnimationRequest extends BlenderRenderQualityOptions {
    /** 输出目录（相对工作区或工作区内绝对路径）；帧文件写入 outputDir/frame-XXXX.png。 */
    outputDir: string;
    width?: number;
    height?: number;
    samples?: number;
    /** 起始帧；省略时用场景 frame_start。 */
    frameStart?: number;
    /** 结束帧（含）；省略时用场景 frame_end。 */
    frameEnd?: number;
    /** 抽帧步长，默认 1。 */
    frameStep?: number;
    /** 帧率（1..120），省略时用场景 fps。 */
    fps?: number;
    engine?: 'CYCLES' | 'EEVEE';
    filmTransparent?: boolean;
    camera?: BlenderCameraSpec;
    /** 省略时渲染进程内已构建的场景。 */
    scene?: BlenderSceneSpec;
}
export interface BlenderRenderAnimationResult {
    outputDir: string;
    /** 帧文件名模式，如 frame-0001.png / frame-%04d.png */
    framePattern: string;
    frameStart: number;
    frameEnd: number;
    frameStep: number;
    fps: number;
    /** 实际渲染的帧数（已按 frameStep 抽样）。 */
    frames: number;
    width: number;
    height: number;
    samples: number;
    engine: string;
    device: string;
    denoise: boolean;
    adaptive: boolean;
    motionBlur: boolean;
    /** 时间轴覆盖的时长（秒）= (frameEnd - frameStart + 1) / fps */
    durationSec: number;
    durationMs: number;
    avgFrameMs: number;
    totalBytes: number;
    /** 相对工作区的首/末帧路径。 */
    firstFrame: string;
    lastFrame: string;
    /** 首尾抽样帧路径（最多 6 个），避免长序列回包过大。 */
    frameFiles: string[];
    objects: number;
    viewTransform: string;
    look: string;
    exposure: number;
}
export interface BlenderExportGlbRequest {
    outputPath: string;
    selectedOnly?: boolean;
    applyModifiers?: boolean;
    /** 导出动画（骨骼/形态键/对象动画），默认 true。 */
    animations?: boolean;
    /** 导出蒙皮/骨骼绑定，默认 true。 */
    skins?: boolean;
    /** 导出形态键（人脸/表情 blend shapes），默认 true。 */
    morph?: boolean;
    cameras?: boolean;
    lights?: boolean;
    /** +Y Up（glTF 标准），默认 true。 */
    yup?: boolean;
    /** 仅导出场景帧范围，默认 false。 */
    frameRange?: boolean;
    frameStart?: number;
    frameEnd?: number;
    frameStep?: number;
    /** 强制逐帧采样动画（兼容骨骼/约束驱动），默认 false。 */
    forceSampling?: boolean;
}
export interface BlenderExportGlbResult {
    outputPath: string;
    bytes: number;
    triangles: number;
    /** 参与统计的网格对象数。 */
    meshes: number;
    objects: number;
    bbox: { min: number[];
        max: number[];
    };
    durationMs: number;
    animations?: number;
    skins?: number;
    morphTargets?: boolean;
}
export type BlenderImportFormat = 'gltf' | 'fbx' | 'obj' | 'stl' | 'usd';
export interface BlenderImportAssetRequest {
    /** 工作区内资产路径（绝对路径由 Node 解析后传入，Python 侧仍校验边界）。 */
    path: string;
    format: BlenderImportFormat;
    name?: string;
    location?: number[];
    rotation?: number[];
    scale?: number[];
}
export interface BlenderImportAssetResult {
    path: string;
    format: BlenderImportFormat;
    objects: number;
    objectNames: string[];
    meshes: number;
    armatures: number;
    actions: string[];
    triangles: number;
    hasSkin: boolean;
    hasMorph: boolean;
    bbox: { min: number[];
        max: number[];
    };
    root?: string;
    durationMs: number;
}
