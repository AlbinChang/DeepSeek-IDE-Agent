/**
 * Agent 工具：内嵌 Blender（bpy）Worker 的能力查询、脚本执行、Cycles CPU 渲染与 glb 导出。
 *
 * 约定：execute 永不抛异常。任何失败（bpy 未安装、worker 未启动、超时、Python 异常、
 * 路径越界）都返回 `{ ok: false, error: { code, message, detail } }`，绝不阻断 Agent。
 */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ToolDefinition, ToolExecutionContext } from '@/services/ToolManager.js';
import { PathUtils } from '@/utils/PathUtils.js';
import { BlenderProcessClient } from '@/blender/BlenderProcessClient.js';
import { describeBlenderEnvironment } from '@/blender/blenderEnvironment.js';
import { buildGlbFromObjects } from '@/blender/glbBuilder.js';
import { blenderSceneToScene3d, Scene3dConversionError } from '@/blender/sceneToScene3d.js';
import { validateScene3dSpec } from '@/scene3d/spec.js';
import { renderScene3dPreview } from '@/scene3d/previewRenderer.js';
import { BLENDER_ERROR_CODES, BlenderToolError, type BlenderCameraSpec, type BlenderErrorPayload, type BlenderExportGlbRequest, type BlenderImportAssetRequest, type BlenderImportFormat, type BlenderRenderAnimationRequest, type BlenderRenderRequest, type BlenderSceneSpec, } from '@/blender/blenderProtocol.js';
const execFileAsync = promisify(execFile);
/** 回给模型的最大文本长度；Python 侧最多保留 20 万字符，这里再收一层。 */
const MAX_MODEL_TEXT_CHARS = 20000;
const MAX_DETAIL_CHARS = 4000;
const IMPORT_FORMATS: BlenderImportFormat[] = ['gltf', 'fbx', 'obj', 'stl', 'usd'];
const IMPORT_FORMAT_BY_EXT: Record<string, BlenderImportFormat> = { '.glb': 'gltf', '.gltf': 'gltf', '.fbx': 'fbx',
    '.obj': 'obj', '.stl': 'stl', '.usd': 'usd', '.usdc': 'usd', '.usda': 'usd', '.usdz': 'usd', };
/** render / render_animation 共用的照片级质量参数。 */
const renderQualitySchema = {
    denoise: { type: 'boolean', default: true, description: 'Cycles 降噪（优先 OIDN）；低采样预览也能保持干净，默认 true' },
    adaptive: { type: 'boolean', default: true, description: 'Cycles 自适应采样，默认 true' },
    adaptiveThreshold: { type: 'number', minimum: 0, maximum: 1, default: 0.01, description: '自适应采样噪声阈值，默认 0.01；越小越精细' },
    motionBlur: { type: 'boolean', description: '运动模糊；render 默认 false，render_animation 默认 true（写实动画建议开启）' },
    motionBlurShutter: { type: 'number', minimum: 0, maximum: 2, default: 0.5, description: '运动模糊快门开合时间，默认 0.5' },
    exposure: { type: 'number', minimum: -20, maximum: 20, description: '曝光 EV；省略时沿用场景/Blender 默认' },
    viewTransform: { type: 'string', description: '色彩视图变换：AgX（写实推荐）/ Filmic / Standard / Khronos PBR Neutral；省略时沿用场景' },
    look: { type: 'string', description: '外观，如 "AgX - Medium High Contrast"；省略时沿用场景' },
    persistentData: { type: 'boolean', description: '跨帧复用几何/BVH；render_animation 默认 true，可显著加速长序列' },
};
const vector3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3,
    description: '长度为 3 的数组 [x, y, z]', };
const colorSchema = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 4,
    description: 'RGB 或 RGBA，0..1', };
const sceneSchema = { type: 'object', description: '可选的 JSON 场景描述；省略时渲染进程内已构建的场景（可用 run_blender_python 建模）。',
    properties: { clear: { type: 'boolean', default: true, description: '是否先清空当前场景' }, objects: { type: 'array',
            maxItems: 200, items: { type: 'object', properties: { type: { type: 'string',
                        enum: ['cube', 'sphere', 'cylinder', 'cone', 'plane', 'torus', 'monkey'], },
                    name: { type: 'string' }, location: vector3,
                    rotation: { ...vector3, description: '欧拉角（弧度）[x, y, z]' }, scale: vector3, color: colorSchema,
                    metallic: { type: 'number', minimum: 0, maximum: 1 },
                    roughness: { type: 'number', minimum: 0, maximum: 1 }, emission: colorSchema,
                    emissionStrength: { type: 'number', minimum: 0, maximum: 1000 }, }, required: ['type'], }, },
        lights: { type: 'array', maxItems: 50, items: { type: 'object', properties: {
                    type: { type: 'string', enum: ['sun', 'point', 'area', 'spot'] }, name: { type: 'string' },
                    location: vector3, rotation: { ...vector3, description: '欧拉角（弧度）[x, y, z]' },
                    energy: { type: 'number', minimum: 0 }, color: colorSchema, }, required: ['type'], }, }, world: {
            type: 'object', properties: { color: colorSchema, strength: { type: 'number', minimum: 0 } }, }, }, };
const cameraSchema = { type: 'object', description: '相机覆盖；省略时使用场景现有相机（没有则自动按包围盒取景）。', properties: { location: vector3,
        target: { ...vector3, description: '相机注视点' },
        lens: { type: 'number', minimum: 1, maximum: 1000, description: '焦距（mm），默认 50' }, }, };
function clip(text: string): { text: string;
    truncated: boolean;
} { if (text.length <= MAX_MODEL_TEXT_CHARS)
        return { text, truncated: false };
    return {
        text: `${text.slice(0, MAX_MODEL_TEXT_CHARS)}\n...[已截断，共 ${text.length} 字符]`,
        truncated: true, };
}
function toErrorPayload(error: unknown): BlenderErrorPayload { if (error instanceof BlenderToolError) {
        const payload = error.toPayload();
        return payload.detail
            ? { ...payload, detail: payload.detail.slice(0, MAX_DETAIL_CHARS) }
            : payload;
    }
    const message = (error as Error)?.message || String(error);
    const stack = (error as Error)?.stack ? String((error as Error).stack).slice(0, MAX_DETAIL_CHARS) : undefined;
    return { code: BLENDER_ERROR_CODES.error, message, ...(stack ? { detail: stack } : {}) };
}
async function run(context: ToolExecutionContext | undefined, handler: (workspaceRoot: string) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
    try { const root = String(context?.workspaceRoot || '').trim();
        if (!root) {
            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, 'Blender 工具需要工作区根目录（由工具上下文注入，模型无需传递）。');
        }
        return { ok: true, ...(await handler(root)) };
    } catch (error) { return { ok: false, error: toErrorPayload(error) };
    }
}
function requireString(value: unknown, name: string): string {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${name} 必须是非空字符串。`);
    }
    return text;
}
function resolveInsideWorkspace(target: string, workspaceRoot: string): string { try {
        return PathUtils.resolveWritePath(target, workspaceRoot);
    } catch (error) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.pathOutsideWorkDir, `输出路径必须位于工作区内：${target}`, (error as Error)?.message);
    }
}
function optionalInt(value: unknown, name: string): number | undefined { if (value === undefined || value === null)
        return undefined;
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${name} 必须是正数。`);
    }
    return Math.trunc(number);
}
function optionalObject<T>(value: unknown, name: string): T | undefined { if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${name} 必须是对象。`);
    }
    return value as T;
}
function pickBoolean(args: Record<string, unknown>, key: string, target: Record<string, unknown>): void {
    const value = args[key];
    if (value === undefined || value === null)
        return;
    if (typeof value !== 'boolean')
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${key} 必须是布尔值。`);
    target[key] = value;
}
function pickNumber(args: Record<string, unknown>, key: string, target: Record<string, unknown>, low?: number, high?: number): void {
    const value = args[key];
    if (value === undefined || value === null)
        return;
    if (typeof value !== 'number' || !Number.isFinite(value))
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${key} 必须是有限数字。`);
    if ((low !== undefined && value < low) || (high !== undefined && value > high))
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${key} 超出范围 [${low ?? '-inf'}, ${high ?? 'inf'}]。`);
    target[key] = value;
}
function pickString(args: Record<string, unknown>, key: string, target: Record<string, unknown>): void {
    const value = args[key];
    if (value === undefined || value === null)
        return;
    if (typeof value !== 'string' || !value.trim())
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${key} 必须是非空字符串。`);
    target[key] = value.trim();
}
function pickRenderOptions(args: Record<string, unknown>, target: Record<string, unknown>): void {
    pickBoolean(args, 'denoise', target);
    pickBoolean(args, 'adaptive', target);
    pickNumber(args, 'adaptiveThreshold', target, 0, 1);
    pickBoolean(args, 'motionBlur', target);
    pickNumber(args, 'motionBlurShutter', target, 0, 2);
    pickNumber(args, 'exposure', target, -20, 20);
    pickString(args, 'viewTransform', target);
    pickString(args, 'look', target);
    pickBoolean(args, 'persistentData', target);
}
function resolveInsideWorkspaceFile(target: string, workspaceRoot: string): string {
    try {
        return PathUtils.resolveWritePath(target, workspaceRoot);
    } catch (error) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.pathOutsideWorkDir, `资产路径必须位于工作区内：${target}`, (error as Error)?.message);
    }
}
function frameFileName(pattern: string, frame: number): string {
    const width = Number(/%0(\d+)d/.exec(pattern)?.[1] || 4);
    return pattern.replace(/%0\d+d/, String(frame).padStart(width, '0'));
}
/** 用 ffmpeg concat 把 PNG 序列封装为 MP4/WebM；缺失 ffmpeg 或编码失败时只返回 warning，不影响 PNG 交付。 */
async function encodeAnimationVideo(params: { outputDir: string;
    framePattern: string;
    frameStart: number;
    frameEnd: number;
    frameStep: number;
    fps: number;
    frames: number;
    format: 'mp4' | 'webm';
    crf: number;
}): Promise<{ videoPath?: string;
    videoBytes?: number;
    encoder?: string;
    warning?: string;
}> {
    const baseName = `animation.${params.format}`;
    const videoPath = path.join(params.outputDir, baseName);
    const listName = `.ffconcat-${process.pid}-${Date.now()}.txt`;
    const listPath = path.join(params.outputDir, listName);
    const videoFps = params.fps / Math.max(1, params.frameStep);
    const duration = 1 / videoFps;
    const lines = ['ffconcat version 1.0'];
    for (let frame = params.frameStart; frame <= params.frameEnd; frame += params.frameStep) {
        const name = frameFileName(params.framePattern, frame);
        lines.push(`file '${name.replace(/'/g, "'\\''")}'`, `duration ${duration.toFixed(6)}`);
    }
    lines.push(`file '${frameFileName(params.framePattern, params.frameEnd).replace(/'/g, "'\\''")}'`);
    await fs.writeFile(listPath, `${lines.join('\n')}\n`, 'utf8');
    const codecArgs = params.format === 'mp4'
        ? ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(params.crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart']
        : ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(Math.min(63, params.crf + 14)), '-pix_fmt', 'yuv420p', '-row-mt', '1'];
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listName,
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', ...codecArgs, '-r', String(Number(videoFps.toFixed(6))), baseName,];
    try {
        await execFileAsync('ffmpeg', args, { cwd: params.outputDir, windowsHide: true,
            timeout: Math.min(900000, Math.max(120000, params.frames * 500)), maxBuffer: 8 * 1024 * 1024, });
        const stat = await fs.stat(videoPath);
        return { videoPath, videoBytes: stat.size, encoder: params.format === 'mp4' ? 'ffmpeg libx264' : 'ffmpeg libvpx-vp9' };
    } catch (error) {
        const detail = (error as any)?.code === 'ENOENT'
            ? '未找到 ffmpeg'
            : String((error as any)?.stderr || (error as Error)?.message || error).trim().split(/\r?\n/).pop() || 'ffmpeg 执行失败';
        return { warning: `${detail}，已保留 PNG 序列（未生成 ${baseName}）。` };
    } finally {
        await fs.rm(listPath, { force: true }).catch(() => undefined);
    }
}
/** 模型偶尔会把运行时身份当参数传进来；直接丢弃，由 ToolManager 注入。 */
function normalizeArgs(args: any) { const normalized = { ...(args || {}) };
    delete normalized.workspaceRoot;
    delete normalized.sessionId;
    delete normalized.sessionDir;
    return normalized;
}
export class BlenderTools {
    static getDefinitions(): ToolDefinition[] { return [{ name: 'get_blender_info',
                description: '查询内嵌 Blender（bpy）Worker 的版本与渲染能力：bpy 版本、Cycles/EEVEE 是否可用、glTF 导出器、当前场景对象数。bpy 未安装时返回 BLENDER_UNAVAILABLE 结构化错误而不是抛异常。',
                parameters: { type: 'object', properties: { probeGpu: { type: 'boolean', default: false,
                            description: '是否实际探测无头 GPU（初始化 GPU 后端并渲染一帧 8×8 EEVEE）。首次可能耗时数十秒；不探测时 headlessGpu / eeveeRenderable 为 null。',
                        }, runtime: { type: 'boolean', default: false,
                            description: '是否启动 Python 做运行态查询（真实 bpy 版本、Cycles/glTF 可用性、当前场景对象数）。默认 false：只读 venv 元数据做静态探测，毫秒级返回，不启动 Python。',
                        }, }, required: [], additionalProperties: false, }, normalizeArgs, execute: async (args: {
                    probeGpu?: boolean;
                    runtime?: boolean;
                }, context?: ToolExecutionContext) => run(context, async (root) => {
                    const environment = describeBlenderEnvironment();
                    if (!environment.available) {
                        // 阶段 0：venv 是可选安装。未装时立刻结构化降级，不启动 Python 空等 60s 启动窗口。
                        throw new BlenderToolError(BLENDER_ERROR_CODES.unavailable, environment.hint);
                    }
                    const wantRuntime = args?.runtime === true || args?.probeGpu === true;
                    if (!wantRuntime) {
                        // 静态回答：只读 venv 元数据（bpy 版本来自 dist-info METADATA），省掉 0.9–1.1s 冷启动。
                        return { source: 'static' as const, runtimeStarted: false, available: true,
                            bpyVersion: environment.bpyVersion, pythonPath: environment.pythonPath,
                            pythonSource: environment.source, venvRoot: environment.venvRoot, engine: 'CYCLES',
                            cyclesAvailable: true, gltfExporterAvailable: true, capabilitiesSource: 'static',
                            sceneObjects: null,
                            hint: '静态探测：未启动 Python，cyclesAvailable/gltfExporterAvailable 只是预期值而非实测结果；需要运行态确认（真实 Cycles/EEVEE 探测、场景对象数）传 runtime=true；GPU 探测传 probeGpu=true。',
                        };
                    }
                    const result = await BlenderProcessClient.getInstance().info({ workDir: root,
                        signal: context?.abortSignal, probeGpu: args?.probeGpu === true, });
                    return { ...result, source: 'runtime' as const, runtimeStarted: true };
                }), }, { name: 'run_blender_python',
                description: '在内嵌 Blender（bpy 5.2）进程里执行一段 Python，场景状态跨调用保留，可用 render_blender_scene / render_blender_animation / export_blender_glb 继续渲染或导出；外部真人扫描/绑定资产用 import_blender_asset 导入。仅限 bpy 与标准库操作：禁止网络、禁止创建子进程、禁止写入工作目录之外；把要返回的值赋给变量 result。失败返回结构化错误（含 traceback）。',
                parameters: { type: 'object', properties: { code: { type: 'string',
                            description: '要执行的 Python 源码。可直接 import bpy / bmesh / mathutils；需要返回值时赋值给 result。', }, },
                    required: ['code'], additionalProperties: false, }, normalizeArgs, execute: async (args: {
                    code?: string;
                }, context?: ToolExecutionContext) => run(context, async (root) => {
                    const code = requireString(args?.code, 'code');
                    const result = await BlenderProcessClient.getInstance().runPython(code, { workDir: root,
                        signal: context?.abortSignal, });
                    const stdout = clip(result.stdout);
                    const stderr = clip(result.stderr);
                    return { stdout: stdout.text, stdoutTruncated: result.stdoutTruncated || stdout.truncated,
                        stderr: stderr.text, stderrTruncated: result.stderrTruncated || stderr.truncated,
                        returnValue: result.returnValue, returnValueTruncated: result.returnValueTruncated,
                        objects: result.objects, objectNames: result.objectNames, durationMs: result.durationMs, };
                }), }, { name: 'render_blender_scene',
                description: '用 Cycles CPU（无头，不需要 GPU）把 Blender 场景渲染成 PNG。可传 scene 描述直接搭建简单场景，或渲染 run_blender_python 已建好的场景。输出必须位于工作区内，返回文件字节数、实际像素尺寸与耗时。',
                parameters: { type: 'object', properties: {
                        output: { type: 'string', description: '输出 PNG 路径（相对工作区或工作区内绝对路径），如 renders/preview.png' },
                        width: { type: 'integer', minimum: 1, maximum: 4096, default: 512 },
                        height: { type: 'integer', minimum: 1, maximum: 4096, default: 512 },
                        samples: { type: 'integer', minimum: 1, maximum: 4096, default: 32, description: 'Cycles 最大采样数；预览 8~32，写实成品 64~256（开启自适应+降噪后不必盲目拉高）' },
                        frame: { type: 'integer', minimum: -100000, maximum: 100000, description: '渲染动画的指定帧（配合 run_blender_python 建的骨骼/关键帧动画做定格质检）' },
                        ...renderQualitySchema,
                        scene: sceneSchema, camera: cameraSchema,
                        filmTransparent: { type: 'boolean', default: false, description: '是否输出透明背景（RGBA）' }, engine: {
                            type: 'string', enum: ['cycles', 'raster'], default: 'cycles',
                            description: '渲染通路。cycles：Cycles CPU 路径追踪，成品级画质，需启动 Python（约 3s/720p@32spp）。raster：scene3d 光栅预览，不启动 Python，毫秒到百毫秒级出图，但不含全局光照（无 GPU 也能用）。',
                        }, rasterAa: { type: 'string', enum: ['none', 'fxaa', 'smaa'], default: 'smaa',
                            description: 'engine=raster 时的抗锯齿方式。', }, }, required: ['output'],
                    additionalProperties: false, }, normalizeArgs, execute: async (args: Record<string, any>, context?: ToolExecutionContext) => run(context, async (root) => {
                    const outputPath = resolveInsideWorkspace(requireString(args?.output, 'output'), root);
                    if (args?.engine === 'raster') {
                        // 阶段 1：光栅预览通路，复用 scene3d 链路，不启动 Python（无 GPU 也可用）。
                        if (!args?.scene) {
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, 'engine=raster 需要传 scene 描述：光栅通路在 Node 侧搭场景，读不到 Python 进程内的场景。'
                                + '渲染 run_blender_python 已建好的场景请用 engine=cycles。');
                        }
                        const width = optionalInt(args?.width, 'width') ?? 512;
                        const height = optionalInt(args?.height, 'height') ?? 512;
                        let converted;
                        try { converted = blenderSceneToScene3d(args.scene, args.camera, { width, height,
                                aa: args?.rasterAa, });
                        } catch (error) { if (error instanceof Scene3dConversionError) {
                                throw new BlenderToolError(error.code === 'RASTER_UNSUPPORTED_OBJECT'
                                    ? BLENDER_ERROR_CODES.invalidRequest
                                    : BLENDER_ERROR_CODES.error, error.message);
                            }
                            throw error;
                        }
                        const validation = validateScene3dSpec(converted.spec);
                        if (!validation.ok) {
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, '光栅预览的场景无法转换为合法 scene3d 规格。', JSON.stringify(validation.errors.slice(0, 8)));
                        }
                        const rendered = await renderScene3dPreview({ workspaceRoot: root, spec: converted.spec, width,
                            height, });
                        await fs.mkdir(path.dirname(outputPath), { recursive: true });
                        // 先写临时文件再 rename：并发写同一路径不会互相截断，失败也不会留下半张图。
                        const pngTmp = `${outputPath}.${process.pid}.tmp`;
                        await fs.writeFile(pngTmp, rendered.png);
                        await fs.rename(pngTmp, outputPath);
                        return { outputPath, relativePath: PathUtils.getRelativePath(outputPath, root),
                            bytes: rendered.png.length, width: rendered.width, height: rendered.height, samples: 0,
                            engine: 'RASTER', device: 'software-raster (no python)', durationMs: rendered.durationMs,
                            objects: Array.isArray(converted.spec.objects) ? converted.spec.objects.length : 0,
                            pixelStats: rendered.pixelStats, warnings: converted.warnings, };
                    }
                    const payload: BlenderRenderRequest = { outputPath };
                    const width = optionalInt(args?.width, 'width');
                    const height = optionalInt(args?.height, 'height');
                    const samples = optionalInt(args?.samples, 'samples');
                    if (width !== undefined) payload.width = width;
                    if (height !== undefined) payload.height = height;
                    if (samples !== undefined) payload.samples = samples;
                    if (args?.frame !== undefined && args.frame !== null) {
                        if (typeof args.frame !== 'number' || !Number.isInteger(args.frame) || args.frame < -100000 || args.frame > 100000)
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, 'frame 必须是 -100000..100000 的整数。');
                        payload.frame = args.frame;
                    }
                    const renderArgs = args as Record<string, unknown>;
                    pickRenderOptions(renderArgs, payload as unknown as Record<string, unknown>);
                    const scene = optionalObject<BlenderSceneSpec>(args?.scene, 'scene');
                    if (scene) payload.scene = scene;
                    const camera = optionalObject<BlenderCameraSpec>(args?.camera, 'camera');
                    if (camera) payload.camera = camera;
                    if (args?.filmTransparent === true) payload.filmTransparent = true;
                    const result = await BlenderProcessClient.getInstance().render(payload, { workDir: root,
                        signal: context?.abortSignal, });
                    return { outputPath: result.outputPath,
                        relativePath: PathUtils.getRelativePath(result.outputPath, root), bytes: result.bytes,
                        width: result.width, height: result.height, samples: result.samples, engine: result.engine,
                        device: result.device, durationMs: result.durationMs, objects: result.objects,
                        frame: result.frame, denoised: result.denoised, adaptive: result.adaptive,
                        motionBlur: result.motionBlur, viewTransform: result.viewTransform, look: result.look,
                        exposure: result.exposure, };
                }), }, { name: 'render_blender_animation',
                description: '把 run_blender_python 建好的 Blender 场景（骨骼/表情/关键帧动画）渲染为 PNG 序列，并可选调用本机 ffmpeg 封装 MP4/WebM。写实真人流程：先用低分辨率/低采样抽帧质检，再用 samples 64~256 + 自适应 + OIDN 降噪 + 运动模糊出成品；返回帧数、时长、平均每帧耗时与首尾帧路径。单次最多 14400 帧，超长动画请分段。',
                parameters: { type: 'object', properties: {
                        outputDir: { type: 'string', description: '输出目录（相对工作区或工作区内绝对路径），如 renders/human-anim；帧文件为 frame-XXXX.png' },
                        frameStart: { type: 'integer', minimum: -100000, maximum: 100000, description: '起始帧；省略用场景 frame_start' },
                        frameEnd: { type: 'integer', minimum: -100000, maximum: 100000, description: '结束帧（含）；省略用场景 frame_end' },
                        frameStep: { type: 'integer', minimum: 1, maximum: 1000, default: 1, description: '抽帧步长；>1 时视频按等效帧率编码' },
                        fps: { type: 'integer', minimum: 1, maximum: 120, description: '帧率，省略用场景 fps（默认 24）' },
                        width: { type: 'integer', minimum: 1, maximum: 4096, default: 512 },
                        height: { type: 'integer', minimum: 1, maximum: 4096, default: 512 },
                        samples: { type: 'integer', minimum: 1, maximum: 4096, default: 32, description: 'Cycles 最大采样数；预览 8~32，写实成品 64~256' },
                        ...renderQualitySchema,
                        engine: { type: 'string', enum: ['cycles', 'eevee'], default: 'cycles',
                            description: 'cycles=Cycles CPU 路径追踪（写实成品）；eevee 需要无头 GPU' },
                        filmTransparent: { type: 'boolean', default: false, description: '输出透明背景 PNG（视频将丢失 alpha）' },
                        videoFormat: { type: 'string', enum: ['mp4', 'webm', 'none'], default: 'mp4',
                            description: '用 ffmpeg 把 PNG 序列封装为 MP4（libx264）/WebM（libvpx-vp9）；缺失 ffmpeg 时保留 PNG 并在 warnings 说明' },
                        crf: { type: 'number', minimum: 0, maximum: 51, default: 18, description: '视频质量（越小越清晰；WebM 自动 +14 偏移）' },
                        scene: sceneSchema, camera: cameraSchema, }, required: ['outputDir'],
                    additionalProperties: false, }, normalizeArgs, execute: async (args: Record<string, any>, context?: ToolExecutionContext) => run(context, async (root) => {
                    const outputDir = resolveInsideWorkspace(requireString(args?.outputDir, 'outputDir'), root);
                    const videoFormat = args?.videoFormat === undefined || args?.videoFormat === null ? 'mp4' : String(args.videoFormat).toLowerCase();
                    if (!['mp4', 'webm', 'none'].includes(videoFormat))
                        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, 'videoFormat 只能是 mp4 / webm / none。');
                    const crf = args?.crf === undefined || args?.crf === null ? 18 : Number(args.crf);
                    if (!Number.isFinite(crf) || crf < 0 || crf > 51)
                        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, 'crf 必须在 0..51 之间。');
                    const payload: BlenderRenderAnimationRequest = { outputDir };
                    const intField = (key: string, low: number, high: number) => { const value = args?.[key];
                        if (value === undefined || value === null)
                            return;
                        if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high)
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${key} 必须是 ${low}..${high} 的整数。`);
                        (payload as unknown as Record<string, unknown>)[key] = value;
                    };
                    intField('frameStart', -100000, 100000);
                    intField('frameEnd', -100000, 100000);
                    intField('frameStep', 1, 1000);
                    intField('fps', 1, 120);
                    intField('width', 1, 4096);
                    intField('height', 1, 4096);
                    intField('samples', 1, 4096);
                    pickRenderOptions(args, payload as unknown as Record<string, unknown>);
                    if (typeof args?.filmTransparent === 'boolean')
                        payload.filmTransparent = args.filmTransparent;
                    if (args?.engine === undefined || args?.engine === null || String(args.engine).toLowerCase() === 'cycles')
                        payload.engine = 'CYCLES';
                    else if (String(args.engine).toLowerCase() === 'eevee')
                        payload.engine = 'EEVEE';
                    else
                        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, 'engine 只能是 cycles 或 eevee。');
                    const scene = optionalObject<BlenderSceneSpec>(args?.scene, 'scene');
                    if (scene) payload.scene = scene;
                    const camera = optionalObject<BlenderCameraSpec>(args?.camera, 'camera');
                    if (camera) payload.camera = camera;
                    const result = await BlenderProcessClient.getInstance().renderAnimation(payload, { workDir: root,
                        signal: context?.abortSignal, });
                    const warnings: string[] = [];
                    let video: { videoPath?: string; videoBytes?: number; encoder?: string } = {};
                    if (videoFormat !== 'none' && result.frames > 0) {
                        const encoded = await encodeAnimationVideo({ outputDir: result.outputDir, framePattern: result.framePattern,
                            frameStart: result.frameStart, frameEnd: result.frameEnd, frameStep: result.frameStep,
                            fps: result.fps, frames: result.frames, format: videoFormat as 'mp4' | 'webm', crf, });
                        if (encoded.warning)
                            warnings.push(encoded.warning);
                        if (encoded.videoPath)
                            video = { videoPath: encoded.videoPath, videoBytes: encoded.videoBytes, encoder: encoded.encoder };
                    }
                    if (payload.filmTransparent && videoFormat !== 'none')
                        warnings.push('MP4/WebM 使用 yuv420p，不保留透明通道；透明交付请使用 PNG 序列。');
                    return { ...result, relativeDir: PathUtils.getRelativePath(result.outputDir, root),
                        ...(video.videoPath ? { ...video, relativeVideoPath: PathUtils.getRelativePath(video.videoPath, root) } : {}),
                        ...(warnings.length ? { warnings } : {}) };
                }), }, { name: 'import_blender_asset',
                description: '把工作区内的高质量 3D 资产（.glb/.gltf/.fbx/.obj/.stl/.usd，如真人扫描/绑定角色）导入当前 bpy 场景；可传 location/rotation/scale 用父级 Empty 整体摆放。返回网格/骨架/动作数、三角面、包围盒以及是否带蒙皮/形态键，便于继续渲染或导出。',
                parameters: { type: 'object', properties: {
                        path: { type: 'string', description: '工作区内资产路径，如 .3d/models/human.glb' },
                        format: { type: 'string', enum: ['gltf', 'fbx', 'obj', 'stl', 'usd'], description: '省略时按扩展名推断（.glb/.gltf→gltf）' },
                        name: { type: 'string', description: '传 location/rotation/scale 时创建的父级 Empty 名称，默认 ImportedAsset' },
                        location: vector3,
                        rotation: { ...vector3, description: '欧拉角（弧度）[x, y, z]' },
                        scale: vector3, }, required: ['path'], additionalProperties: false, }, normalizeArgs, execute: async (args: Record<string, any>, context?: ToolExecutionContext) => run(context, async (root) => {
                    const rawPath = requireString(args?.path, 'path');
                    const resolved = resolveInsideWorkspaceFile(rawPath, root);
                    let stat;
                    try { stat = await fs.stat(resolved); } catch {
                        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `资产文件不存在：${rawPath}`);
                    }
                    if (!stat.isFile())
                        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `资产路径不是文件：${rawPath}`);
                    let format: BlenderImportFormat | undefined;
                    if (args?.format !== undefined && args?.format !== null) {
                        const raw = String(args.format).toLowerCase();
                        if (raw === 'glb')
                            format = 'gltf';
                        else if ((IMPORT_FORMATS as string[]).includes(raw))
                            format = raw as BlenderImportFormat;
                        else
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `不支持的 format：${args.format}；可用 ${IMPORT_FORMATS.join(' / ')}。`);
                    } else {
                        format = IMPORT_FORMAT_BY_EXT[path.extname(resolved).toLowerCase()];
                        if (!format)
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `无法从扩展名识别资产格式：${rawPath}；可用 .glb/.gltf/.fbx/.obj/.stl/.usd。`);
                    }
                    const payload: BlenderImportAssetRequest = { path: resolved, format };
                    if (typeof args?.name === 'string' && args.name.trim())
                        payload.name = args.name.trim();
                    for (const key of ['location', 'rotation', 'scale'] as const) {
                        const value = args?.[key];
                        if (value === undefined || value === null)
                            continue;
                        if (!Array.isArray(value) || value.length !== 3 || value.some((item: unknown) => typeof item !== 'number' || !Number.isFinite(item)))
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${key} 必须是 3 个有限数字。`);
                        payload[key] = value as number[];
                    }
                    const result = await BlenderProcessClient.getInstance().importAsset(payload, { workDir: root,
                        signal: context?.abortSignal, });
                    return { ...result, relativePath: PathUtils.getRelativePath(resolved, root) };
                }), }, { name: 'export_blender_glb',
                description: '把当前 Blender 场景导出为 glb（二进制 glTF），返回文件字节数、三角面数、包围盒以及 GLB 内动画/蒙皮/形态键统计。支持骨骼动画、蒙皮、形态键（真人表情）与帧范围控制；输出必须位于工作区内。', parameters: {
                    type: 'object', properties: {
                        output: { type: 'string', description: '输出 glb 路径（相对工作区或工作区内绝对路径），如 exports/model.glb' },
                        selectedOnly: { type: 'boolean', default: false, description: '仅导出当前选中的对象' },
                        applyModifiers: { type: 'boolean', default: true, description: '导出时应用修改器（bpy 5.2 下形态键仍会导出）' },
                        animations: { type: 'boolean', default: true, description: '导出动画（骨骼/形态键/对象关键帧）' },
                        skins: { type: 'boolean', default: true, description: '导出蒙皮/骨骼绑定' },
                        morph: { type: 'boolean', default: true, description: '导出形态键（人脸/表情 blend shapes）' },
                        cameras: { type: 'boolean', default: false, description: '导出场景相机' },
                        lights: { type: 'boolean', default: false, description: '导出场景灯光' },
                        yup: { type: 'boolean', default: true, description: '导出 +Y Up（Three.js 需要）' },
                        frameRange: { type: 'boolean', default: false, description: '只导出场景帧范围内的动画' },
                        frameStart: { type: 'integer', minimum: -100000, maximum: 100000, description: '可选：导出前临时设置 scene.frame_start（导出后恢复）' },
                        frameEnd: { type: 'integer', minimum: -100000, maximum: 100000, description: '可选：导出前临时设置 scene.frame_end（导出后恢复）' },
                        frameStep: { type: 'integer', minimum: 1, maximum: 1000, description: '动画采样步长，默认 1' },
                        forceSampling: { type: 'boolean', default: false, description: '强制逐帧采样动画（兼容约束/驱动器）' },
                        scene: {
                            ...sceneSchema, description: '可选：直接传 scene 描述（图元列表）时，用纯 JS 在 Node 侧生成 glb，不启动 Python。'
                                + '仅支持 cube/sphere/cylinder/cone/plane/torus；含脚本建的自定义网格、骨骼/形态键/动画时请省略此参数走 bpy。', }, },
                    required: ['output'], additionalProperties: false, }, normalizeArgs, execute: async (args: Record<string, any>, context?: ToolExecutionContext) => run(context, async (root) => {
                    const outputPath = resolveInsideWorkspace(requireString(args?.output, 'output'), root);
                    if (args?.scene) {
                        // 阶段 0：纯 JS 导出通路，不启动 Python（无 venv 也能导出图元场景）。
                        const startedAt = Date.now();
                        const built = buildGlbFromObjects(args.scene.objects || []);
                        if (built.objects === 0) {
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, 'scene 里没有可导出的图元对象。可用图元：cube / sphere / cylinder / cone / plane / torus。', built.skipped.length ? `已跳过：${built.skipped.join(', ')}` : undefined);
                        }
                        await fs.mkdir(path.dirname(outputPath), { recursive: true });
                        const glbTmp = `${outputPath}.${process.pid}.tmp`;
                        await fs.writeFile(glbTmp, built.glb);
                        await fs.rename(glbTmp, outputPath);
                        const warnings: string[] = [];
                        if (built.skipped.length)
                            warnings.push(`已跳过不支持的图元：${built.skipped.join(', ')}`);
                        if (args?.selectedOnly || args?.applyModifiers !== undefined) {
                            warnings.push('纯 JS 导出通路没有选择集与修改器概念，selectedOnly / applyModifiers 已忽略');
                        }
                        const nonDefaultJsonFlags = args?.animations === false || args?.skins === false || args?.morph === false
                            || args?.cameras === true || args?.lights === true || args?.yup === false || args?.frameRange === true
                            || args?.forceSampling === true || args?.frameStart !== undefined || args?.frameEnd !== undefined
                            || args?.frameStep !== undefined;
                        if (nonDefaultJsonFlags)
                            warnings.push('纯 JS 导出通路只生成静态图元，animations/skins/morph/帧范围等 bpy 选项已忽略');
                        return { outputPath, relativePath: PathUtils.getRelativePath(outputPath, root),
                            bytes: built.bytes, triangles: built.triangles, meshes: built.meshes,
                            objects: built.objects, bbox: built.bbox, durationMs: Date.now() - startedAt, source: 'js',
                            animations: 0, skins: 0, morphTargets: false, warnings, };
                    }
                    const payload: BlenderExportGlbRequest = { outputPath,
                        selectedOnly: args?.selectedOnly === true, applyModifiers: args?.applyModifiers !== false, };
                    for (const key of ['animations', 'skins', 'morph', 'cameras', 'lights', 'yup', 'frameRange', 'forceSampling'] as const) {
                        const value = args?.[key];
                        if (value === undefined || value === null)
                            continue;
                        if (typeof value !== 'boolean')
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${key} 必须是布尔值。`);
                        payload[key] = value;
                    }
                    for (const key of ['frameStart', 'frameEnd', 'frameStep'] as const) {
                        const value = args?.[key];
                        if (value === undefined || value === null)
                            continue;
                        const [low, high] = key === 'frameStep' ? [1, 1000] : [-100000, 100000];
                        if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high)
                            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${key} 必须是 ${low}..${high} 的整数。`);
                        payload[key] = value;
                    }
                    const result = await BlenderProcessClient.getInstance().exportGlb(payload, {
                        workDir: root, signal: context?.abortSignal, });
                    return { outputPath: result.outputPath,
                        relativePath: PathUtils.getRelativePath(result.outputPath, root), bytes: result.bytes,
                        triangles: result.triangles, meshes: result.meshes, objects: result.objects, bbox: result.bbox,
                        durationMs: result.durationMs, animations: result.animations ?? 0, skins: result.skins ?? 0,
                        morphTargets: result.morphTargets ?? false, };
                }), },];
    }
}
