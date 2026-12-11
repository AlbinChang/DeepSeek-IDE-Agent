/**
 * Agent 工具：内嵌 Blender（bpy）Worker 的能力查询、脚本执行、Cycles CPU 渲染与 glb 导出。
 *
 * 约定：execute 永不抛异常。任何失败（bpy 未安装、worker 未启动、超时、Python 异常、
 * 路径越界）都返回 `{ ok: false, error: { code, message, detail } }`，绝不阻断 Agent。
 */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type { ToolDefinition, ToolExecutionContext } from '@/services/ToolManager.js';
import { PathUtils } from '@/utils/PathUtils.js';
import { BlenderProcessClient } from '@/blender/BlenderProcessClient.js';
import { describeBlenderEnvironment } from '@/blender/blenderEnvironment.js';
import { buildGlbFromObjects } from '@/blender/glbBuilder.js';
import { blenderSceneToScene3d, Scene3dConversionError } from '@/blender/sceneToScene3d.js';
import { validateScene3dSpec } from '@/scene3d/spec.js';
import { renderScene3dPreview } from '@/scene3d/previewRenderer.js';
import {
    BLENDER_ERROR_CODES,
    BlenderToolError,
    type BlenderCameraSpec,
    type BlenderErrorPayload,
    type BlenderRenderRequest,
    type BlenderSceneSpec,
} from '@/blender/blenderProtocol.js';

/** 回给模型的最大文本长度；Python 侧最多保留 20 万字符，这里再收一层。 */
const MAX_MODEL_TEXT_CHARS = 20_000;
const MAX_DETAIL_CHARS = 4_000;

const vector3 = {
    type: 'array',
    items: { type: 'number' },
    minItems: 3,
    maxItems: 3,
    description: '长度为 3 的数组 [x, y, z]',
};
const colorSchema = {
    type: 'array',
    items: { type: 'number' },
    minItems: 3,
    maxItems: 4,
    description: 'RGB 或 RGBA，0..1',
};

const sceneSchema = {
    type: 'object',
    description: '可选的 JSON 场景描述；省略时渲染进程内已构建的场景（可用 run_blender_python 建模）。',
    properties: {
        clear: { type: 'boolean', default: true, description: '是否先清空当前场景' },
        objects: {
            type: 'array',
            maxItems: 200,
            items: {
                type: 'object',
                properties: {
                    type: {
                        type: 'string',
                        enum: ['cube', 'sphere', 'cylinder', 'cone', 'plane', 'torus', 'monkey'],
                    },
                    name: { type: 'string' },
                    location: vector3,
                    rotation: { ...vector3, description: '欧拉角（弧度）[x, y, z]' },
                    scale: vector3,
                    color: colorSchema,
                    metallic: { type: 'number', minimum: 0, maximum: 1 },
                    roughness: { type: 'number', minimum: 0, maximum: 1 },
                    emission: colorSchema,
                    emissionStrength: { type: 'number', minimum: 0, maximum: 1000 },
                },
                required: ['type'],
            },
        },
        lights: {
            type: 'array',
            maxItems: 50,
            items: {
                type: 'object',
                properties: {
                    type: { type: 'string', enum: ['sun', 'point', 'area', 'spot'] },
                    name: { type: 'string' },
                    location: vector3,
                    rotation: { ...vector3, description: '欧拉角（弧度）[x, y, z]' },
                    energy: { type: 'number', minimum: 0 },
                    color: colorSchema,
                },
                required: ['type'],
            },
        },
        world: {
            type: 'object',
            properties: { color: colorSchema, strength: { type: 'number', minimum: 0 } },
        },
    },
};

const cameraSchema = {
    type: 'object',
    description: '相机覆盖；省略时使用场景现有相机（没有则自动按包围盒取景）。',
    properties: {
        location: vector3,
        target: { ...vector3, description: '相机注视点' },
        lens: { type: 'number', minimum: 1, maximum: 1000, description: '焦距（mm），默认 50' },
    },
};

function clip(text: string): { text: string; truncated: boolean } {
    if (text.length <= MAX_MODEL_TEXT_CHARS) return { text, truncated: false };
    return {
        text: `${text.slice(0, MAX_MODEL_TEXT_CHARS)}\n...[已截断，共 ${text.length} 字符]`,
        truncated: true,
    };
}

function toErrorPayload(error: unknown): BlenderErrorPayload {
    if (error instanceof BlenderToolError) {
        const payload = error.toPayload();
        return payload.detail
            ? { ...payload, detail: payload.detail.slice(0, MAX_DETAIL_CHARS) }
            : payload;
    }
    const message = (error as Error)?.message || String(error);
    const stack = (error as Error)?.stack ? String((error as Error).stack).slice(0, MAX_DETAIL_CHARS) : undefined;
    return { code: BLENDER_ERROR_CODES.error, message, ...(stack ? { detail: stack } : {}) };
}

async function run(
    context: ToolExecutionContext | undefined,
    handler: (workspaceRoot: string) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
    try {
        const root = String(context?.workspaceRoot || '').trim();
        if (!root) {
            throw new BlenderToolError(
                BLENDER_ERROR_CODES.invalidRequest,
                'Blender 工具需要工作区根目录（由工具上下文注入，模型无需传递）。',
            );
        }
        return { ok: true, ...(await handler(root)) };
    } catch (error) {
        return { ok: false, error: toErrorPayload(error) };
    }
}

function requireString(value: unknown, name: string): string {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${name} 必须是非空字符串。`);
    }
    return text;
}

function resolveInsideWorkspace(target: string, workspaceRoot: string): string {
    try {
        return PathUtils.resolveWritePath(target, workspaceRoot);
    } catch (error) {
        throw new BlenderToolError(
            BLENDER_ERROR_CODES.pathOutsideWorkDir,
            `输出路径必须位于工作区内：${target}`,
            (error as Error)?.message,
        );
    }
}

function optionalInt(value: unknown, name: string): number | undefined {
    if (value === undefined || value === null) return undefined;
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${name} 必须是正数。`);
    }
    return Math.trunc(number);
}

function optionalObject<T>(value: unknown, name: string): T | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `${name} 必须是对象。`);
    }
    return value as T;
}

/** 模型偶尔会把运行时身份当参数传进来；直接丢弃，由 ToolManager 注入。 */
function normalizeArgs(args: any) {
    const normalized = { ...(args || {}) };
    delete normalized.workspaceRoot;
    delete normalized.sessionId;
    delete normalized.sessionDir;
    return normalized;
}

export class BlenderTools {
    static getDefinitions(): ToolDefinition[] {
        return [
            {
                name: 'get_blender_info',
                description: '查询内嵌 Blender（bpy）Worker 的版本与渲染能力：bpy 版本、Cycles/EEVEE 是否可用、glTF 导出器、当前场景对象数。bpy 未安装时返回 BLENDER_UNAVAILABLE 结构化错误而不是抛异常。',
                parameters: {
                    type: 'object',
                    properties: {
                        probeGpu: {
                            type: 'boolean',
                            default: false,
                            description: '是否实际探测无头 GPU（初始化 GPU 后端并渲染一帧 8×8 EEVEE）。首次可能耗时数十秒；不探测时 headlessGpu / eeveeRenderable 为 null。',
                        },
                        runtime: {
                            type: 'boolean',
                            default: false,
                            description: '是否启动 Python 做运行态查询（真实 bpy 版本、Cycles/glTF 可用性、当前场景对象数）。默认 false：只读 venv 元数据做静态探测，毫秒级返回，不启动 Python。',
                        },
                    },
                    required: [],
                    additionalProperties: false,
                },
                normalizeArgs,
                execute: async (args: { probeGpu?: boolean; runtime?: boolean }, context?: ToolExecutionContext) => run(context, async (root) => {
                    const environment = describeBlenderEnvironment();
                    if (!environment.available) {
                        // 阶段 0：venv 是可选安装。未装时立刻结构化降级，不启动 Python 空等 60s 启动窗口。
                        throw new BlenderToolError(BLENDER_ERROR_CODES.unavailable, environment.hint);
                    }
                    const wantRuntime = args?.runtime === true || args?.probeGpu === true;
                    if (!wantRuntime) {
                        // 静态回答：只读 venv 元数据（bpy 版本来自 dist-info METADATA），省掉 0.9–1.1s 冷启动。
                        return {
                            source: 'static' as const,
                            runtimeStarted: false,
                            available: true,
                            bpyVersion: environment.bpyVersion,
                            pythonPath: environment.pythonPath,
                            pythonSource: environment.source,
                            venvRoot: environment.venvRoot,
                            engine: 'CYCLES',
                            cyclesAvailable: true,
                            gltfExporterAvailable: true,
                            capabilitiesSource: 'static',
                            sceneObjects: null,
                            hint: '静态探测：未启动 Python，cyclesAvailable/gltfExporterAvailable 只是预期值而非实测结果；需要运行态确认（真实 Cycles/EEVEE 探测、场景对象数）传 runtime=true；GPU 探测传 probeGpu=true。',
                        };
                    }
                    const result = await BlenderProcessClient.getInstance().info({
                        workDir: root,
                        signal: context?.abortSignal,
                        probeGpu: args?.probeGpu === true,
                    });
                    return { ...result, source: 'runtime' as const, runtimeStarted: true };
                }),
            },
            {
                name: 'run_blender_python',
                description: '在内嵌 Blender（bpy 5.2）进程里执行一段 Python，场景状态跨调用保留，可用 render_blender_scene / export_blender_glb 继续渲染或导出。仅限 bpy 与标准库操作：禁止网络、禁止创建子进程、禁止写入工作目录之外；把要返回的值赋给变量 result。失败返回结构化错误（含 traceback）。',
                parameters: {
                    type: 'object',
                    properties: {
                        code: {
                            type: 'string',
                            description: '要执行的 Python 源码。可直接 import bpy / bmesh / mathutils；需要返回值时赋值给 result。',
                        },
                    },
                    required: ['code'],
                    additionalProperties: false,
                },
                normalizeArgs,
                execute: async (args: { code?: string }, context?: ToolExecutionContext) => run(context, async (root) => {
                    const code = requireString(args?.code, 'code');
                    const result = await BlenderProcessClient.getInstance().runPython(code, {
                        workDir: root,
                        signal: context?.abortSignal,
                    });
                    const stdout = clip(result.stdout);
                    const stderr = clip(result.stderr);
                    return {
                        stdout: stdout.text,
                        stdoutTruncated: result.stdoutTruncated || stdout.truncated,
                        stderr: stderr.text,
                        stderrTruncated: result.stderrTruncated || stderr.truncated,
                        returnValue: result.returnValue,
                        returnValueTruncated: result.returnValueTruncated,
                        objects: result.objects,
                        objectNames: result.objectNames,
                        durationMs: result.durationMs,
                    };
                }),
            },
            {
                name: 'render_blender_scene',
                description: '用 Cycles CPU（无头，不需要 GPU）把 Blender 场景渲染成 PNG。可传 scene 描述直接搭建简单场景，或渲染 run_blender_python 已建好的场景。输出必须位于工作区内，返回文件字节数、实际像素尺寸与耗时。',
                parameters: {
                    type: 'object',
                    properties: {
                        output: { type: 'string', description: '输出 PNG 路径（相对工作区或工作区内绝对路径），如 renders/preview.png' },
                        width: { type: 'integer', minimum: 1, maximum: 4096, default: 512 },
                        height: { type: 'integer', minimum: 1, maximum: 4096, default: 512 },
                        samples: { type: 'integer', minimum: 1, maximum: 4096, default: 32, description: 'Cycles 采样数；预览用 8~32 即可' },
                        scene: sceneSchema,
                        camera: cameraSchema,
                        filmTransparent: { type: 'boolean', default: false, description: '是否输出透明背景（RGBA）' },
                        engine: {
                            type: 'string',
                            enum: ['cycles', 'raster'],
                            default: 'cycles',
                            description: '渲染通路。cycles：Cycles CPU 路径追踪，成品级画质，需启动 Python（约 3s/720p@32spp）。raster：scene3d 光栅预览，不启动 Python，毫秒到百毫秒级出图，但不含全局光照（无 GPU 也能用）。',
                        },
                        rasterAa: {
                            type: 'string',
                            enum: ['none', 'fxaa', 'smaa'],
                            default: 'smaa',
                            description: 'engine=raster 时的抗锯齿方式。',
                        },
                    },
                    required: ['output'],
                    additionalProperties: false,
                },
                normalizeArgs,
                execute: async (args: {
                    output?: string;
                    width?: number;
                    height?: number;
                    samples?: number;
                    scene?: BlenderSceneSpec;
                    camera?: BlenderCameraSpec;
                    filmTransparent?: boolean;
                    engine?: 'cycles' | 'raster';
                    rasterAa?: 'none' | 'fxaa' | 'smaa';
                }, context?: ToolExecutionContext) => run(context, async (root) => {
                    const outputPath = resolveInsideWorkspace(requireString(args?.output, 'output'), root);

                    if (args?.engine === 'raster') {
                        // 阶段 1：光栅预览通路，复用 scene3d 链路，不启动 Python（无 GPU 也可用）。
                        if (!args?.scene) {
                            throw new BlenderToolError(
                                BLENDER_ERROR_CODES.invalidRequest,
                                'engine=raster 需要传 scene 描述：光栅通路在 Node 侧搭场景，读不到 Python 进程内的场景。'
                                + '渲染 run_blender_python 已建好的场景请用 engine=cycles。',
                            );
                        }
                        const width = optionalInt(args?.width, 'width') ?? 512;
                        const height = optionalInt(args?.height, 'height') ?? 512;
                        let converted;
                        try {
                            converted = blenderSceneToScene3d(args.scene, args.camera, {
                                width,
                                height,
                                aa: args?.rasterAa,
                            });
                        } catch (error) {
                            if (error instanceof Scene3dConversionError) {
                                throw new BlenderToolError(
                                    error.code === 'RASTER_UNSUPPORTED_OBJECT'
                                        ? BLENDER_ERROR_CODES.invalidRequest
                                        : BLENDER_ERROR_CODES.error,
                                    error.message,
                                );
                            }
                            throw error;
                        }
                        const validation = validateScene3dSpec(converted.spec);
                        if (!validation.ok) {
                            throw new BlenderToolError(
                                BLENDER_ERROR_CODES.invalidRequest,
                                '光栅预览的场景无法转换为合法 scene3d 规格。',
                                JSON.stringify(validation.errors.slice(0, 8)),
                            );
                        }
                        const rendered = await renderScene3dPreview({
                            workspaceRoot: root,
                            spec: converted.spec,
                            width,
                            height,
                        });
                        await fs.mkdir(path.dirname(outputPath), { recursive: true });
                        // 先写临时文件再 rename：并发写同一路径不会互相截断，失败也不会留下半张图。
                        const pngTmp = `${outputPath}.${process.pid}.tmp`;
                        await fs.writeFile(pngTmp, rendered.png);
                        await fs.rename(pngTmp, outputPath);
                        return {
                            outputPath,
                            relativePath: PathUtils.getRelativePath(outputPath, root),
                            bytes: rendered.png.length,
                            width: rendered.width,
                            height: rendered.height,
                            samples: 0,
                            engine: 'RASTER',
                            device: 'software-raster (no python)',
                            durationMs: rendered.durationMs,
                            objects: Array.isArray(converted.spec.objects) ? converted.spec.objects.length : 0,
                            pixelStats: rendered.pixelStats,
                            warnings: converted.warnings,
                        };
                    }

                    const payload: BlenderRenderRequest = {
                        outputPath,
                        ...(optionalInt(args?.width, 'width') !== undefined ? { width: optionalInt(args?.width, 'width') } : {}),
                        ...(optionalInt(args?.height, 'height') !== undefined ? { height: optionalInt(args?.height, 'height') } : {}),
                        ...(optionalInt(args?.samples, 'samples') !== undefined ? { samples: optionalInt(args?.samples, 'samples') } : {}),
                        ...(optionalObject<BlenderSceneSpec>(args?.scene, 'scene') ? { scene: args!.scene } : {}),
                        ...(optionalObject<BlenderCameraSpec>(args?.camera, 'camera') ? { camera: args!.camera } : {}),
                        ...(args?.filmTransparent === true ? { filmTransparent: true } : {}),
                    };
                    const result = await BlenderProcessClient.getInstance().render(payload, {
                        workDir: root,
                        signal: context?.abortSignal,
                    });
                    return {
                        outputPath: result.outputPath,
                        relativePath: PathUtils.getRelativePath(result.outputPath, root),
                        bytes: result.bytes,
                        width: result.width,
                        height: result.height,
                        samples: result.samples,
                        engine: result.engine,
                        device: result.device,
                        durationMs: result.durationMs,
                        objects: result.objects,
                    };
                }),
            },
            {
                name: 'export_blender_glb',
                description: '把当前 Blender 场景导出为 glb（二进制 glTF），返回文件字节数、三角面数与包围盒。输出必须位于工作区内。',
                parameters: {
                    type: 'object',
                    properties: {
                        output: { type: 'string', description: '输出 glb 路径（相对工作区或工作区内绝对路径），如 exports/model.glb' },
                        selectedOnly: { type: 'boolean', default: false, description: '仅导出当前选中的对象' },
                        applyModifiers: { type: 'boolean', default: true, description: '导出时应用修改器' },
                        scene: {
                            ...sceneSchema,
                            description: '可选：直接传 scene 描述（图元列表）时，用纯 JS 在 Node 侧生成 glb，不启动 Python。'
                                + '仅支持 cube/sphere/cylinder/cone/plane/torus；含脚本建的自定义网格或修改器时请省略此参数走 bpy。',
                        },
                    },
                    required: ['output'],
                    additionalProperties: false,
                },
                normalizeArgs,
                execute: async (args: { output?: string; selectedOnly?: boolean; applyModifiers?: boolean; scene?: BlenderSceneSpec },
                    context?: ToolExecutionContext) => run(context, async (root) => {
                    const outputPath = resolveInsideWorkspace(requireString(args?.output, 'output'), root);

                    if (args?.scene) {
                        // 阶段 0：纯 JS 导出通路，不启动 Python（无 venv 也能导出图元场景）。
                        const startedAt = Date.now();
                        const built = buildGlbFromObjects(args.scene.objects || []);
                        if (built.objects === 0) {
                            throw new BlenderToolError(
                                BLENDER_ERROR_CODES.invalidRequest,
                                'scene 里没有可导出的图元对象。可用图元：cube / sphere / cylinder / cone / plane / torus。',
                                built.skipped.length ? `已跳过：${built.skipped.join(', ')}` : undefined,
                            );
                        }
                        await fs.mkdir(path.dirname(outputPath), { recursive: true });
                        const glbTmp = `${outputPath}.${process.pid}.tmp`;
                        await fs.writeFile(glbTmp, built.glb);
                        await fs.rename(glbTmp, outputPath);
                        const warnings: string[] = [];
                        if (built.skipped.length) warnings.push(`已跳过不支持的图元：${built.skipped.join(', ')}`);
                        if (args?.selectedOnly || args?.applyModifiers !== undefined) {
                            warnings.push('纯 JS 导出通路没有选择集与修改器概念，selectedOnly / applyModifiers 已忽略');
                        }
                        return {
                            outputPath,
                            relativePath: PathUtils.getRelativePath(outputPath, root),
                            bytes: built.bytes,
                            triangles: built.triangles,
                            meshes: built.meshes,
                            objects: built.objects,
                            bbox: built.bbox,
                            durationMs: Date.now() - startedAt,
                            source: 'js',
                            warnings,
                        };
                    }

                    const result = await BlenderProcessClient.getInstance().exportGlb({
                        outputPath,
                        selectedOnly: args?.selectedOnly === true,
                        applyModifiers: args?.applyModifiers !== false,
                    }, {
                        workDir: root,
                        signal: context?.abortSignal,
                    });
                    return {
                        outputPath: result.outputPath,
                        relativePath: PathUtils.getRelativePath(result.outputPath, root),
                        bytes: result.bytes,
                        triangles: result.triangles,
                        meshes: result.meshes,
                        objects: result.objects,
                        bbox: result.bbox,
                        durationMs: result.durationMs,
                    };
                }),
            },
        ];
    }
}
