/**
 * 3D 原子工具集：场景创建、预渲染、资产解析、清单查询、登记导入。
 *
 * 设计原则与仓库其它工具一致：动宾命名、单次只做一件事、返回紧凑文本。
 * 所有 3D 产物统一落在工作区 .3d/ 下，临时文件放 .3d/.temp/。
 */
import { promises as fs } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import * as path from 'node:path';
import { PathUtils } from '@/utils/PathUtils.js';
import { collectScene3dRefs, formatScene3dIssues, SCENE3D_MAX_DURATION, validateScene3dSpec, type Scene3dValidation, } from '@/scene3d/spec.js';
import { detectScene3dFormat, formatBytes, formatScene3dAssetInfo, inspectScene3dAsset, type Scene3dAssetInfo, } from '@/scene3d/assetInspector.js';
import { SCENE3D_MODELS_DIR, SCENE3D_RENDERS_DIR, SCENE3D_SCENES_DIR, SCENE3D_SHADERS_DIR, SCENE3D_TEXTURES_DIR, assetIdFromPath, classifyScene3dKind, ensureScene3dScaffold, formatScene3dManifestEntry, hashBuffer, hashFile, isInsideScene3dDir, isScene3dTempPath, isNonAsciiName, listScene3dAssets, normalizeAssetPath, toAssetSlug, upsertScene3dAsset, upsertScene3dAssets, type Scene3dAssetKind, } from '@/scene3d/manifest.js';
import { renderScene3dAnimation, renderScene3dPreview, renderScene3dVideo, type Scene3dAnimationRenderResult, type Scene3dRenderResult } from '@/scene3d/previewRenderer.js';
import { deriveScene3dAudioCues, formatScene3dAudioStats, renderScene3dAudio, type Scene3dAudioRenderResult, type Scene3dAudioSpec, } from '@/scene3d/audio.js';
import { encodeApng } from '@/scene3d/apng.js';
import { buildConcatFilter, buildShotSegments, buildSrt, buildXfadePlan, normalizeShots, normalizeSubtitles, pickKeyframeTimes, totalShotDuration, type Scene3dShot, type Scene3dSubtitle, type ShotSegment, } from '@/scene3d/cinematics.js';
import { checkScene3dContent, checkScene3dDirectory, checkScene3dFile, formatScene3dCheckBatch, formatScene3dCheckReport, } from '@/scene3d/assetChecker.js';
import { analyzeGlsl, checkGlslPair, checkScene3dShaders, formatGlslIssues, formatSceneShaderIssues, GLSL_MANAGED_UNIFORMS, glslStageFromPath, isGlslPath, unwrapGlslUniformValue, validateGlslUniformValue, type GlslAnalysis, type GlslDeclaration, type GlslIssue, type GlslStage, } from '@/scene3d/glsl.js';
const MODEL_EXTENSIONS = new Set(['.glb', '.gltf', '.obj', '.stl']);
const TEXTURE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.ktx2', '.hdr', '.exr']);
/** APNG 每个文件最多保留的帧数：超出按步长抽帧，避免图片体积失控 */
const MAX_APNG_FRAMES = 120;
function hasScene3dMotion(objects: unknown): boolean { const walk = (list: any[]): boolean => list.some((object) => {
        if (!object || typeof object !== 'object')
            return false;
        if (object.animate && typeof object.animate === 'object' && Object.keys(object.animate).length > 0)
            return true;
        return Array.isArray(object.children) && walk(object.children);
    });
    return Array.isArray(objects) && walk(objects);
}
function formatBounds(bounds: Scene3dRenderResult['stats']['bounds'] | undefined): string { if (!bounds)
        return 'bounds=?';
    const round = (value: number) => Math.round(value * 100) / 100;
    return `bounds=${round(bounds.size[0])}×${round(bounds.size[1])}×${round(bounds.size[2])} center=[${bounds.center.map(round).join(',')}]`;
}
function formatRenderResult(outputPath: string, result: Scene3dRenderResult, time?: number): string {
    const coverage = result.pixelStats ? `${(result.pixelStats.coverage * 100).toFixed(1)}%` : 'n/a';
    const meanLuma = result.pixelStats ? result.pixelStats.meanLuma.toFixed(3) : 'n/a';
    const animation = result.stats.animation;
    // 后端标记：让模型知道耗时是花在 GPU 还是 CPU 上，避免把"没显卡导致慢"误判成场景太重
    const backend = result.gpu
        ? (result.gpu.backend === 'hardware' ? 'gpu' : result.gpu.backend === 'software' ? 'cpu' : 'none')
        : 'unknown';
    const shaderErrors = Array.isArray(result.stats.shaderErrors) ? result.stats.shaderErrors : [];
    return [
        `[3d] ${outputPath} (${formatBytes(result.png.length)}, ${result.width}×${result.height})`,
        `tris=${result.stats.triangles} meshes=${result.stats.meshes} calls=${result.stats.drawCalls} objects=${result.stats.objects}${result.stats.shaders ? ` shaders=${result.stats.shaders}` : ''}`,
        formatBounds(result.stats.bounds),
        `coverage=${coverage} meanLuma=${meanLuma} duration=${result.durationMs}ms backend=${backend}`,
        animation
            ? `anim=${animation.duration}s@${animation.fps}fps tracks=${animation.tracks} presets=${animation.presets} t=${(time ?? 0).toFixed(2)}s`
            : '', ...(shaderErrors.length > 0
            ? ['⚠ 着色器编译/链接失败（对应材质会缺失或渲染为空）：', ...shaderErrors.slice(0, 3).map((error) => `  ${error}`)]
            : []), result.gpu?.backend === 'software'
            ? `⚠ 本次走 CPU 软件渲染（${result.gpu.renderer || 'SwiftShader'}）：机器无可用 GPU 或驱动被禁用，耗时偏大属预期，不要据此判定场景过重`
            : '', result.pixelStats && result.pixelStats.coverage < 0.005
            ? '⚠ 画面几乎为空（主体可能过小、在相机后方或材质全黑），请调整 camera/position/scale 后重渲染'
            : '', ].filter(Boolean).join('\n');
}
function resolveScenePath(workspaceRoot: string, name: string): string { const slug = toAssetSlug(name, 'scene');
    return normalizeAssetPath(`${SCENE3D_SCENES_DIR}/${slug}.scene3d.json`);
}
async function writeUtf8File(workspaceRoot: string, relPath: string, content: string): Promise<void> {
    const absolute = PathUtils.resolveWritePath(relPath, workspaceRoot);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, 'utf8');
}
async function writeBinaryFile(workspaceRoot: string, relPath: string, content: Buffer): Promise<void> {
    const absolute = PathUtils.resolveWritePath(relPath, workspaceRoot);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content);
}
async function loadSceneSpec(workspaceRoot: string, relPath: string): Promise<{ validation: Scene3dValidation;
    raw: string;
    bytes: number;
}> { const absolute = PathUtils.resolveReadPath(relPath, workspaceRoot);
    const buffer = await fs.readFile(absolute);
    const raw = buffer.toString('utf8');
    let parsed: unknown;
    try { parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (error: any) {
        throw new Error(`场景 JSON 解析失败（${relPath}）：${error?.message || error}`);
    }
    const validation = validateScene3dSpec(parsed);
    if (validation.ok && validation.spec) {
        const shaderCheck = await checkScene3dShaders(workspaceRoot, relPath, validation.spec);
        const shaderErrors = shaderCheck.issues.filter((issue) => issue.severity === 'error');
        if (shaderErrors.length > 0) {
            throw new Error(`场景着色器检查失败（${relPath}）：\n${formatSceneShaderIssues(shaderErrors)}`);
        }
    }
    return { validation, raw, bytes: buffer.length };
}
/** 复用已解析的 validation 构造与 inspect_3d_asset 一致的 scene meta，避免渲染后重新读盘/校验。 */
async function sceneMetaFromValidation(workspaceRoot: string, relPath: string, validation: Scene3dValidation): Promise<Record<string, any>> {
    const baseDir = path.posix.dirname(normalizeAssetPath(relPath));
    const sources = collectScene3dRefs(validation.spec!);
    const refs = await Promise.all(sources.map(async (src) => { if (/^(?:[a-zA-Z]:[\\/]|\/|data:|https?:)/.test(src)) {
            return { src, exists: true };
        }
        const target = path.posix.normalize(path.posix.join(baseDir, src));
        try { const absolute = PathUtils.resolveReadPath(target, workspaceRoot);
            const stat = await fs.stat(absolute);
            return { src, exists: stat.isFile(), bytes: stat.size };
        } catch { return { src, exists: false };
        }
    }));
    return { objects: validation.summary, estimatedTriangles: validation.estimatedTriangles, refs,
        name: validation.spec?.name ?? '', schema: validation.spec?.schema, };
}
async function missingRefs(workspaceRoot: string, relPath: string, spec: Record<string, any>): Promise<string[]> {
    const baseDir = path.posix.dirname(normalizeAssetPath(relPath));
    const refs = collectScene3dRefs(spec).filter((src) => !/^(?:[a-zA-Z]:[\\/]|\/|data:|https?:)/.test(src));
    const missingFlags = await Promise.all(refs.map(async (src) => {
        const target = path.posix.normalize(path.posix.join(baseDir, src));
        try { const absolute = PathUtils.resolveReadPath(target, workspaceRoot);
            const stat = await fs.stat(absolute);
            return !stat.isFile();
        } catch { return true;
        }
    }));
    const missing: string[] = [];
    refs.forEach((src, index) => { if (missingFlags[index])
            missing.push(src);
    });
    return missing;
}
function modelSpec(modelPath: string): Record<string, any> { return { schema: 'scene3d/v1',
        render: { grid: true, environment: 'studio' },
        objects: [{ type: 'model', src: normalizeAssetPath(modelPath), castShadow: true, receiveShadow: true }], };
}
/**
 * PNG 序列 → 视频（可选能力）。装了 ffmpeg 才能用；缺失时保留 APNG/PNG，工具不会失败。
 * 传入 audioPath 时把 WAV 混流进容器：MP4 → AAC，WebM → Opus（缺 libopus 时回退 Vorbis）。
 */
function encodeVideoFrames(workspaceRoot: string, framesDir: string, outputPath: string, fps: number, container: 'mp4' | 'webm', audioPath?: string): Promise<{
    ok: true;
    bytes: number;
    muxedAudio: boolean;
} | { ok: false;
    error: string;
    missing: boolean;
}> { return new Promise((resolve) => { let absoluteOutput = '';
        let absoluteFrames = '';
        let absoluteAudio = '';
        try { absoluteOutput = PathUtils.resolveWritePath(outputPath, workspaceRoot);
            absoluteFrames = PathUtils.resolveReadPath(framesDir, workspaceRoot);
            if (audioPath)
                absoluteAudio = PathUtils.resolveReadPath(audioPath, workspaceRoot);
        } catch (error: any) { resolve({ ok: false, error: String(error?.message || error), missing: false });
            return;
        }
        const encoder = container === 'mp4'
            ? ['-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']
            : ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-pix_fmt', 'yuv420p'];
        const audioCodecs: Array<string | null> = absoluteAudio
            ? (container === 'mp4' ? ['aac'] : ['libopus', 'libvorbis'])
            : [null];
        let settled = false;
        const finish = (value: { ok: true;
            bytes: number;
            muxedAudio: boolean;
        } | { ok: false;
            error: string;
            missing: boolean;
        }) => { if (settled)
                return;
            settled = true;
            resolve(value);
        };
        const attempt = (index: number) => { const audioCodec = audioCodecs[index];
            const audioArgs = audioCodec
                ? ['-i', absoluteAudio, '-map', '0:v:0', '-map', '1:a:0', '-c:a', audioCodec,
                    '-b:a', container === 'mp4' ? '192k' : '128k', '-shortest',]
                : [];
            const args = ['-y', '-loglevel', 'error', '-framerate', String(fps), '-start_number', '0',
                '-i', path.join(absoluteFrames, 'frame-%04d.png'), ...audioArgs, ...encoder, absoluteOutput,];
            execFile('ffmpeg', args, { timeout: 180000, windowsHide: true }, async (error, _stdout, stderr) => {
                if (error) { const missing = (error as any)?.code === 'ENOENT';
                    // 音轨编码器不可用时换下一个（WebM: Opus → Vorbis）
                    if (!missing && index + 1 < audioCodecs.length) { attempt(index + 1);
                        return;
                    }
                    const detail = String(stderr || '').trim().split(/\r?\n/).pop() || error.message;
                    finish({ ok: false, error: detail, missing });
                    return;
                }
                try { const stat = await fs.stat(absoluteOutput);
                    finish({ ok: true, bytes: stat.size, muxedAudio: Boolean(audioCodec) });
                } catch (statError: any) {
                    finish({ ok: false, error: String(statError?.message || statError), missing: false });
                }
            }).on('error', (error: any) => {
                finish({ ok: false, error: String(error?.message || error), missing: error?.code === 'ENOENT' });
            });
        };
        attempt(0);
    });
}
/** ffmpeg filter 里的路径转义：统一正斜杠，转义冒号与单引号 */
function escapeFilterPath(absolutePath: string): string {
    return absolutePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}
/**
 * 多镜头 PNG 序列 → 视频：每个镜头一个输入，xfade 做转场，subtitles 滤镜烧录字幕。
 * 字幕滤镜不可用（缺 libass）时自动回退为不烧录；SRT 旁挂文件始终保留。
 */
function encodeShotsVideo(workspaceRoot: string, framesDir: string, outputPath: string, fps: number, container: 'mp4' | 'webm', segments: ShotSegment[], audioPath?: string, subtitlePath?: string): Promise<{
    ok: true;
    bytes: number;
    muxedAudio: boolean;
    subtitlesBurned: boolean;
} | { ok: false;
    error: string;
    missing: boolean;
}> { return new Promise((resolve) => { let absoluteOutput = '';
        let absoluteFrames = '';
        let absoluteAudio = '';
        let absoluteSubtitle = '';
        try { absoluteOutput = PathUtils.resolveWritePath(outputPath, workspaceRoot);
            absoluteFrames = PathUtils.resolveReadPath(framesDir, workspaceRoot);
            if (audioPath)
                absoluteAudio = PathUtils.resolveReadPath(audioPath, workspaceRoot);
            if (subtitlePath)
                absoluteSubtitle = PathUtils.resolveReadPath(subtitlePath, workspaceRoot);
        } catch (error: any) { resolve({ ok: false, error: String(error?.message || error), missing: false });
            return;
        }
        const plan = buildXfadePlan(segments);
        const encoder = container === 'mp4'
            ? ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']
            : ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-pix_fmt', 'yuv420p'];
        const audioCodecs: Array<string | null> = absoluteAudio
            ? (container === 'mp4' ? ['aac'] : ['libopus', 'libvorbis'])
            : [null];
        const subtitleModes = absoluteSubtitle ? [true, false] : [false];
        const attempts: Array<{ burnSubtitles: boolean;
            audioCodec: string | null;
        }> = [];
        for (const burnSubtitles of subtitleModes) { for (const audioCodec of audioCodecs)
                attempts.push({ burnSubtitles, audioCodec });
        }
        type EncodeResult = {
            ok: true;
            bytes: number;
            muxedAudio: boolean;
            subtitlesBurned: boolean;
        } | { ok: false;
            error: string;
            missing: boolean;
        };
        let settled = false;
        const finish = (value: EncodeResult) => { if (settled)
                return;
            settled = true;
            resolve(value);
        };
        const attempt = (index: number) => { const { burnSubtitles, audioCodec } = attempts[index];
            const inputs: string[] = [];
            for (const segment of segments) {
                inputs.push('-framerate', String(fps), '-start_number', String(segment.startFrame), '-t', (segment.frameCount / fps).toFixed(4), '-i', path.join(absoluteFrames, 'frame-%04d.png'));
            }
            const audioInputIndex = segments.length;
            if (audioCodec)
                inputs.push('-i', absoluteAudio);
            const parts: string[] = [];
            let label: string;
            if (plan) { parts.push(plan.filter);
                label = `v${segments.length - 2}`;
            } else { parts.push(buildConcatFilter(segments.length));
                label = 'vout';
            }
            if (burnSubtitles) {
                parts.push(`[${label}]subtitles=filename='${escapeFilterPath(absoluteSubtitle)}'[vsub]`);
                label = 'vsub';
            }
            parts.push(`[${label}]pad=ceil(iw/2)*2:ceil(ih/2)*2[vpad]`);
            label = 'vpad';
            const args = ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', parts.join(';'),
                '-map', `[${label}]`,
                ...(audioCodec
                    ? ['-map', `${audioInputIndex}:a:0`, '-c:a', audioCodec, '-b:a', container === 'mp4' ? '192k' : '128k', '-shortest']
                    : []), ...encoder, absoluteOutput,];
            execFile('ffmpeg', args, { timeout: 300000, windowsHide: true }, async (error, _stdout, stderr) => {
                if (error) { const missing = (error as any)?.code === 'ENOENT';
                    if (!missing && index + 1 < attempts.length) { attempt(index + 1);
                        return;
                    }
                    const detail = String(stderr || '').trim().split(/\r?\n/).pop() || error.message;
                    finish({ ok: false, error: detail, missing });
                    return;
                }
                try { const stat = await fs.stat(absoluteOutput);
                    finish({ ok: true, bytes: stat.size, muxedAudio: Boolean(audioCodec), subtitlesBurned: burnSubtitles });
                } catch (statError: any) {
                    finish({ ok: false, error: String(statError?.message || statError), missing: false });
                }
            }).on('error', (error: any) => {
                finish({ ok: false, error: String(error?.message || error), missing: error?.code === 'ENOENT' });
            });
        };
        attempt(0);
    });
}
/** 单条音轨转码（MP3）。ffmpeg 缺失时保留 WAV，不阻断交付。 */
function encodeAudioFile(workspaceRoot: string, wavPath: string, outputPath: string): Promise<{ ok: true;
    bytes: number;
} | { ok: false;
    error: string;
    missing: boolean;
}> { return new Promise((resolve) => { let absoluteOutput = '';
        let absoluteWav = '';
        try { absoluteOutput = PathUtils.resolveWritePath(outputPath, workspaceRoot);
            absoluteWav = PathUtils.resolveReadPath(wavPath, workspaceRoot);
        } catch (error: any) { resolve({ ok: false, error: String(error?.message || error), missing: false });
            return;
        }
        const args = ['-y', '-loglevel', 'error', '-i', absoluteWav, '-c:a', 'libmp3lame', '-b:a', '192k', absoluteOutput];
        execFile('ffmpeg', args, { timeout: 120000, windowsHide: true }, async (error, _stdout, stderr) => {
            if (error) { const detail = String(stderr || '').trim().split(/\r?\n/).pop() || error.message;
                resolve({ ok: false, error: detail, missing: (error as any)?.code === 'ENOENT' });
                return;
            }
            try { const stat = await fs.stat(absoluteOutput);
                resolve({ ok: true, bytes: stat.size });
            } catch (statError: any) {
                resolve({ ok: false, error: String(statError?.message || statError), missing: false });
            }
        }).on('error', (error: any) => {
            resolve({ ok: false, error: String(error?.message || error), missing: error?.code === 'ENOENT' });
        });
    });
}
/** 动画音轨制备：先落 WAV，视频通道再负责混流；返回告警但不中断渲染。 */
async function prepareAnimationAudio(workspaceRoot: string, outputDir: string, spec: Record<string, any>, params: any, from: number, to: number, trackCount: number): Promise<{ audioPath: string;
    audioResult: Scene3dAudioRenderResult | null;
    audioWarnings: string[];
}> {
    const audioSpec = spec.audio && typeof spec.audio === 'object' && !Array.isArray(spec.audio)
        ? spec.audio as Scene3dAudioSpec
        : null;
    const hasExplicitCues = Array.isArray(audioSpec?.cues) && audioSpec!.cues!.length > 0;
    const hasBed = Boolean(audioSpec?.bed);
    const audioWarnings: string[] = [];
    let audioPath = '';
    let audioResult: Scene3dAudioRenderResult | null = null;
    if (params?.audio !== false && audioSpec?.enabled !== false) { const autoAllowed = audioSpec?.auto !== false;
        const derivedCues = hasExplicitCues || hasBed || !autoAllowed ? 0 : deriveScene3dAudioCues(spec).length;
        if (!hasExplicitCues && !hasBed && derivedCues === 0) {
            if (params?.audio === true) { audioWarnings.push('场景没有 audio 配置，时间轴也没有可推导的事件：音轨会是静音；请显式写 audio.cues');
            } else if (trackCount > 0 && autoAllowed) {
                audioWarnings.push('场景未配置 audio：视频无音轨。加 audio.cues、或 "audio": { "bed": "music" } 生成配乐，或 "audio": { "auto": true } 生成音效提示');
            }
        } else { const rendered = renderScene3dAudio({ audio: audioSpec, spec, duration: Math.max(0.05, to - from),
                offset: from,
                sampleRate: Number.isFinite(Number(params?.sampleRate)) ? Number(params.sampleRate) : undefined,
                auto: autoAllowed && !hasExplicitCues && !hasBed, });
            if (rendered.stats.silence && !hasExplicitCues && !hasBed) {
                audioWarnings.push('推导出的音轨为静音：时间轴没有可发声的事件');
            } else {
                audioPath = `${outputDir}/animation.wav`;
                await writeBinaryFile(workspaceRoot, audioPath, rendered.wav);
                audioResult = rendered;
                audioWarnings.push(...rendered.warnings);
            }
        }
    }
    return { audioPath, audioResult, audioWarnings };
}
function muxH264Video(workspaceRoot: string, h264: Buffer, outputPath: string, fps: number, audioPath?: string): Promise<{
    ok: true;
    bytes: number;
    muxedAudio: boolean;
} | { ok: false;
    error: string;
    missing: boolean;
}> {
    return new Promise((resolve) => { let absoluteOutput = '';
        let absoluteAudio = '';
        try { absoluteOutput = PathUtils.resolveWritePath(outputPath, workspaceRoot);
            if (audioPath)
                absoluteAudio = PathUtils.resolveReadPath(audioPath, workspaceRoot);
        } catch (error: any) { resolve({ ok: false, error: String(error?.message || error), missing: false });
            return;
        }
        const args = ['-y', '-loglevel', 'error', '-f', 'h264', '-framerate', String(fps), '-r', String(fps), '-i', 'pipe:0'];
        if (absoluteAudio)
            args.push('-i', absoluteAudio);
        args.push('-map', '0:v:0', ...(absoluteAudio ? ['-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k']
            : []), '-c:v', 'copy', '-movflags', '+faststart', absoluteOutput);
        const child = spawn('ffmpeg', args, { windowsHide: true });
        let stderr = '';
        let settled = false;
        const finish = (result: { ok: true;
            bytes: number;
            muxedAudio: boolean;
        } | { ok: false;
            error: string;
            missing: boolean;
        }) => { if (settled)
                return;
            settled = true;
            resolve(result);
        };
        child.stderr?.on('data', (chunk) => { stderr += String(chunk);
        });
        child.on('error', (error: any) => { finish({ ok: false, error: String(error?.message || error), missing: error?.code === 'ENOENT' });
        });
        child.on('close', async (code) => { if (code !== 0) {
                const detail = stderr.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`;
                finish({ ok: false, error: detail, missing: false });
                return;
            }
            try { const stat = await fs.stat(absoluteOutput);
                finish({ ok: true, bytes: stat.size, muxedAudio: Boolean(absoluteAudio) });
            } catch (statError: any) { finish({ ok: false, error: String(statError?.message || statError), missing: false });
            }
        });
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(h264);
    });
}
export class Scene3dTools {
    constructor(private workspaceRoot: string) { }
    /** 写场景 JSON + 建档（+ 可选预览渲染） */
    async createScene(params: any) { const name = String(params?.name ?? '').trim();
        if (!name)
            throw new Error('create_3d_scene 需要 name 参数（用于生成文件名与资产 id）');
        if (!params?.spec || typeof params.spec !== 'object' || Array.isArray(params.spec)) {
            throw new Error('create_3d_scene 需要 spec 对象（scene3d/v1 场景规范）');
        }
        const validation = validateScene3dSpec(params.spec);
        if (!validation.ok) {
            throw new Error(`场景规范校验失败，修正后重试：\n${formatScene3dIssues(validation)}`);
        }
        const spec = validation.spec!;
        if (!spec.name)
            spec.name = name;
        const targetPath = resolveScenePath(this.workspaceRoot, name);
        const [shaderCheck, missing] = await Promise.all([checkScene3dShaders(this.workspaceRoot, targetPath, spec),
            missingRefs(this.workspaceRoot, targetPath, spec),]);
        const shaderErrors = shaderCheck.issues.filter((issue) => issue.severity === 'error');
        if (shaderErrors.length > 0) {
            throw new Error(`场景着色器检查失败，修正后重试：\n${formatSceneShaderIssues(shaderErrors)}`);
        }
        const created = await ensureScene3dScaffold(this.workspaceRoot);
        const content = `${JSON.stringify(spec, null, 2)}\n`;
        const contentBuffer = Buffer.from(content, 'utf8');
        await writeUtf8File(this.workspaceRoot, targetPath, content);
        const bytes = contentBuffer.length;
        const hash = hashBuffer(contentBuffer);
        const warnings = Array.from(new Set([
            ...validation.warnings.map((issue) => `${issue.path}: ${issue.message}`),
            ...shaderCheck.issues
                .filter((issue) => issue.severity === 'warning')
                .map((issue) => `${issue.location}: ${issue.message}`),
            ...missing.map((src) => `引用缺失：${src}（渲染前先补齐）`),
        ]));
        let previewPath: string | undefined;
        let renderLine = '';
        let renderError = '';
        if (params.render !== false) { try {
                const rendered = await this.renderSceneSpec(spec, path.posix.dirname(targetPath), params);
                previewPath = `${SCENE3D_RENDERS_DIR}/${toAssetSlug(name, 'scene')}.png`;
                await writeBinaryFile(this.workspaceRoot, previewPath, rendered.png);
                renderLine = formatRenderResult(previewPath, rendered);
            } catch (error: any) { renderError = String(error?.message || error);
            }
        }
        const asset = await upsertScene3dAsset(this.workspaceRoot, { id: toAssetSlug(name, 'scene'), name,
            kind: 'scene', path: targetPath,
            description: typeof params.description === 'string' ? params.description : undefined,
            tags: Array.isArray(params.tags) ? params.tags.map(String).slice(0, 10) : undefined, preview: previewPath,
            bytes, hash, meta: { summary: validation.summary, estimatedTriangles: validation.estimatedTriangles,
                missingRefs: missing, }, });
        const lines = [
            `[3d] scene created: ${targetPath} (${formatBytes(bytes)})`,
            `id=${asset.id} ${validation.summary}`,
        ];
        if (isNonAsciiName(name)) { lines.push('⚠ name 含非 ASCII 字符，slug 已回退为哈希；建议传英文/pinyin name 便于资产检索');
        }
        if (created.length > 0)
            lines.push(`已初始化 .3d 目录：${created.join(', ')}`);
        if (warnings.length > 0)
            lines.push(...warnings.slice(0, 6).map((warning) => `⚠ ${warning}`));
        if (renderLine)
            lines.push(renderLine);
        if (renderError)
            lines.push(`⚠ 预览渲染失败（场景已保存）：${renderError}`);
        lines.push('下一步：渲染检查构图 → list_3d_assets 查清单 → 需要交付时把 .glb 交给 Three.js/Babylon 或导出视频。');
        return { status: 'success', path: targetPath, ...(previewPath ? { preview: previewPath } : {}),
            summary: lines.join('\n'), };
    }
    /** 写入并校验 GLSL 着色器文件（.3d/shaders/<slug>.vert.glsl + .frag.glsl），返回可用片段 */
    async createShader(params: any) { const name = String(params?.name ?? '').trim();
        if (!name)
            throw new Error('create_3d_shader 需要 name 参数（用于生成文件名与资产 id）');
        const slug = toAssetSlug(name, 'shader');
        const rawUniforms = params?.uniforms;
        if (rawUniforms !== undefined && (!rawUniforms || typeof rawUniforms !== 'object' || Array.isArray(rawUniforms))) {
            throw new Error('create_3d_shader 的 uniforms 应为对象（键为 uniform 名，值为默认值）');
        }
        const uniforms = (rawUniforms ?? {}) as Record<string, unknown>;
        const stages: Array<{ stage: GlslStage;
            inlineKey: 'vertexSource' | 'fragmentSource';
            fileKey: 'vertex' | 'fragment';
            targetPath: string;
        }> = [
            { stage: 'vertex', inlineKey: 'vertexSource', fileKey: 'vertex', targetPath: `${SCENE3D_SHADERS_DIR}/${slug}.vert.glsl` },
            { stage: 'fragment', inlineKey: 'fragmentSource', fileKey: 'fragment', targetPath: `${SCENE3D_SHADERS_DIR}/${slug}.frag.glsl` },
        ];
        const issues: GlslIssue[] = [];
        const analyses = new Map<GlslStage, GlslAnalysis>();
        const contents = new Map<GlslStage, string>();
        for (const item of stages) { const inlineRaw = params?.[item.inlineKey];
            const fileRaw = params?.[item.fileKey];
            if (inlineRaw !== undefined && typeof inlineRaw !== 'string') {
                throw new Error(`${item.inlineKey} 应为 GLSL 源码字符串`);
            }
            if (fileRaw !== undefined && (typeof fileRaw !== 'string' || !fileRaw.trim())) {
                throw new Error(`${item.fileKey} 应为工作区内 .glsl 文件路径`);
            }
            const inline = typeof inlineRaw === 'string' && inlineRaw.trim() ? inlineRaw : '';
            const filePath = typeof fileRaw === 'string' && fileRaw.trim() ? fileRaw.trim() : '';
            if (inline && filePath)
                throw new Error(`${item.fileKey} 与 ${item.inlineKey} 只能二选一`);
            if (!inline && !filePath) {
                throw new Error(`create_3d_shader 需要 ${item.inlineKey} 或 ${item.fileKey}（顶点与片元两个阶段都要提供）`);
            }
            let content: string;
            if (inline) { content = inline;
            } else { const detected = glslStageFromPath(filePath);
                if (detected && detected !== item.stage) {
                    throw new Error(`${item.fileKey} 引用了 ${detected} 阶段文件：${filePath}`);
                }
                const absolute = PathUtils.resolveReadPath(filePath, this.workspaceRoot);
                content = await fs.readFile(absolute, 'utf8');
            }
            if (!content.trim())
                throw new Error(`${item.stage} 着色器源码为空`);
            const analysis = analyzeGlsl(content, item.stage);
            analyses.set(item.stage, analysis);
            contents.set(item.stage, content);
            for (const issue of [...analysis.errors, ...analysis.warnings]) { issues.push(issue);
            }
        }
        const vertexAnalysis = analyses.get('vertex')!;
        const fragmentAnalysis = analyses.get('fragment')!;
        issues.push(...checkGlslPair(vertexAnalysis, fragmentAnalysis));
        const mergedUniforms = new Map<string, GlslDeclaration>();
        for (const analysis of [vertexAnalysis, fragmentAnalysis]) {
            for (const declaration of analysis.stats.uniforms) { const existing = mergedUniforms.get(declaration.name);
                if (existing && existing.type !== declaration.type) { issues.push({ severity: 'error',
                        code: 'GLSL_UNIFORM_STAGE_TYPE',
                        message: `uniform "${declaration.name}" 在 vertex/fragment 中类型不一致：${existing.type} vs ${declaration.type}`,
                    });
                } else if (!existing) { mergedUniforms.set(declaration.name, declaration);
                }
            }
        }
        for (const [uniformName, raw] of Object.entries(uniforms)) { if (!/^[A-Za-z_]\w*$/.test(uniformName)) {
                issues.push({ severity: 'error', code: 'SCENE3D_SHADER_UNIFORM_NAME',
                    message: `uniform 名 "${uniformName}" 不是合法 GLSL 标识符`,
                });
                continue;
            }
            const descriptor = unwrapGlslUniformValue(raw);
            if (Object.prototype.hasOwnProperty.call(GLSL_MANAGED_UNIFORMS, uniformName)) { issues.push({
                    severity: 'warning', code: 'SCENE3D_SHADER_BUILTIN_UNIFORM',
                    message: `uniform "${uniformName}" 由运行时按时间轴提供，默认值会被忽略`,
                });
                continue;
            }
            const declared = mergedUniforms.get(uniformName);
            if (!declared) { issues.push({ severity: 'warning', code: 'SCENE3D_SHADER_UNIFORM_UNKNOWN',
                    message: `着色器未声明 uniform "${uniformName}"，该配置会被忽略`,
                });
                continue;
            }
            if (descriptor.type && descriptor.type !== declared.type) { issues.push({ severity: 'error',
                    code: 'SCENE3D_SHADER_UNIFORM_TYPE',
                    message: `uniform "${uniformName}" 声明为 ${declared.type}，但配置指定 type=${descriptor.type}`,
                });
                continue;
            }
            const valueError = validateGlslUniformValue(declared.type, descriptor.value, declared.arrayLength);
            if (valueError) { issues.push({ severity: 'error', code: 'SCENE3D_SHADER_UNIFORM_TYPE',
                    message: `uniform "${uniformName}"（${declared.type}）默认值不合法：${valueError}`,
                });
            }
        }
        const errorIssues = issues.filter((issue) => issue.severity === 'error');
        if (errorIssues.length > 0) {
            throw new Error(`着色器校验失败，未写入文件：\n${formatGlslIssues(errorIssues)}`);
        }
        const created = await ensureScene3dScaffold(this.workspaceRoot);
        const targetPaths = new Map<GlslStage, string>();
        const ids: string[] = [];
        const description = typeof params?.description === 'string' ? params.description : undefined;
        const tags = Array.isArray(params?.tags) ? params.tags.map(String).slice(0, 10) : undefined;
        const writes = stages.map((item) => { const content = contents.get(item.stage)!;
            const normalizedContent = content.endsWith('\n') ? content : `${content}\n`;
            const buffer = Buffer.from(normalizedContent, 'utf8');
            targetPaths.set(item.stage, item.targetPath);
            const id = assetIdFromPath(item.targetPath);
            ids.push(id);
            const analysis = analyses.get(item.stage)!;
            return { item, normalizedContent, buffer, id, analysis, };
        });
        await Promise.all(writes.map((entry) => writeUtf8File(this.workspaceRoot, entry.item.targetPath, entry.normalizedContent)));
        await upsertScene3dAssets(this.workspaceRoot, writes.map((entry) => ({ id: entry.id,
            name: `${name} ${entry.item.stage}`,
            kind: 'shader' as const, path: entry.item.targetPath, description, tags, bytes: entry.buffer.length,
            hash: hashBuffer(entry.buffer), meta: { stage: entry.item.stage, pair: slug,
                lines: entry.analysis.stats.lines, uniforms: entry.analysis.stats.uniforms,
                varyings: entry.analysis.stats.varyings, samplers: entry.analysis.stats.samplers,
                usesTime: entry.analysis.stats.usesTime,
                ...(Object.keys(uniforms).length > 0 ? { defaultUniforms: uniforms } : {}), }, })));
        const describe = (label: string, analysis: GlslAnalysis) => `${label}: ${analysis.stats.lines} lines uniforms=${analysis.stats.uniforms.length} varyings=${analysis.stats.varyings.length}` +
            `${analysis.stats.samplers.length ? ` samplers=${analysis.stats.samplers.join(',')}` : ''}` +
            `${analysis.stats.usesTime ? ' usesTime=true' : ''}`;
        const vertexPath = targetPaths.get('vertex')!;
        const fragmentPath = targetPaths.get('fragment')!;
        const lines = [
            `[3d] shader created: ${vertexPath} + ${fragmentPath}`,
            `id=${ids.join(',')} | ${describe('vertex', vertexAnalysis)} | ${describe('fragment', fragmentAnalysis)}`,
        ];
        const uniformSummary = Array.from(mergedUniforms.values())
            .map((declaration) => `${declaration.name}(${declaration.type}${Object.prototype.hasOwnProperty.call(GLSL_MANAGED_UNIFORMS, declaration.name) ? ', runtime' : ''})`)
            .join(' ');
        if (uniformSummary)
            lines.push(`uniforms: ${uniformSummary}`);
        const warningIssues = issues.filter((issue) => issue.severity === 'warning');
        if (warningIssues.length > 0)
            lines.push(formatGlslIssues(warningIssues));
        if (created.length > 0)
            lines.push(`已初始化 .3d 目录：${created.join(', ')}`);
        const usage = { material: { shader: {
                    vertex: `../shaders/${slug}.vert.glsl`,
                    fragment: `../shaders/${slug}.frag.glsl`,
                    ...(Object.keys(uniforms).length > 0 ? { uniforms } : {}), }, }, };
        lines.push('在 .3d/scenes 场景中引用（objects[].material）：');
        lines.push(JSON.stringify(usage));
        lines.push('下一步：create_3d_scene 使用该 material.shader → render_3d_preview 验证编译与画面（返回会报告 shader 编译错误）；check_3d_asset 可静态体检 .3d/shaders。');
        return { status: 'success', vertexPath, fragmentPath, slug, materialSnippet: usage.material,
            summary: lines.join('\n'), };
    }
    /** 场景或模型 → PNG 预览 */
    async renderPreview(params: any) { const relPath = String(params?.path ?? '').trim();
        if (!relPath)
            throw new Error('render_3d_preview 需要 path 参数');
        const format = detectScene3dFormat(relPath);
        if (format === 'glsl') {
            throw new Error('render_3d_preview 不支持直接渲染 .glsl 文件：请把着色器挂到场景 objects[].material.shader 后再渲染场景');
        }
        if (!format)
            throw new Error(`不支持的 3D 资产：${relPath}（支持 .glb/.gltf/.obj/.stl/.scene3d.json）`);
        let spec: Record<string, any>;
        let baseDir: string;
        let sceneValidation: Scene3dValidation | null = null;
        let sceneBytes: number | undefined;
        if (format === 'scene3d') { const loaded = await loadSceneSpec(this.workspaceRoot, relPath);
            const { validation } = loaded;
            if (!validation.ok)
                throw new Error(`场景规范校验失败：\n${formatScene3dIssues(validation)}`);
            spec = validation.spec!;
            baseDir = path.posix.dirname(normalizeAssetPath(relPath));
            sceneValidation = validation;
            sceneBytes = loaded.bytes;
        } else { spec = modelSpec(relPath);
            baseDir = '';
        }
        if (typeof params.background === 'string' && params.background.trim()) {
            spec = { ...spec, background: params.background.trim() };
        }
        const rendered = await this.renderSceneSpec(spec, baseDir, params);
        const output = typeof params.output === 'string' && params.output.trim()
            ? normalizeAssetPath(params.output)
            : `${SCENE3D_RENDERS_DIR}/${assetIdFromPath(relPath) || 'preview'}.png`;
        await writeBinaryFile(this.workspaceRoot, output, rendered.png);
        // 已登记的资产刷新 preview；未登记且位于 .3d 内则补登，保证清单与实际产物一致。
        // 但 .3d/.temp 下的试渲染场景不建档：否则 manifest 里会堆满临时条目，check_3d_asset 报 missing。
        const archivable = isInsideScene3dDir(relPath) && !isScene3dTempPath(relPath);
        if (archivable) { let meta: Record<string, any> = {};
            let bytes: number | undefined;
            const assetName = path.posix.basename(normalizeAssetPath(relPath));
            if (sceneValidation) { meta = await sceneMetaFromValidation(this.workspaceRoot, relPath, sceneValidation);
                bytes = sceneBytes;
            } else { const inspected = await inspectScene3dAsset(this.workspaceRoot, relPath).catch(() => null);
                meta = inspected?.meta ?? {};
                bytes = inspected?.bytes;
            }
            await upsertScene3dAsset(this.workspaceRoot, { id: assetIdFromPath(relPath), name: assetName,
                kind: classifyScene3dKind(relPath), path: relPath, preview: output, bytes, meta: { ...meta,
                    lastRender: { width: rendered.width, height: rendered.height,
                        coverage: rendered.pixelStats?.coverage ?? null, triangles: rendered.stats.triangles,
                        durationMs: rendered.durationMs, }, }, });
        }
        const hint = archivable
            ? ''
            : isInsideScene3dDir(relPath)
                ? `\n提示：${relPath} 在 .3d/.temp 下，属试渲染场景，未写入 manifest；交付用的正式场景请放到 .3d/scenes。`
                : `\n提示：该文件不在 .3d 内，未写入 manifest；需要归档时调用 register_3d_asset path=${relPath}。`;
        return formatRenderResult(output, rendered, typeof params?.time === 'number' ? params.time : 0) + hint;
    }
    /** 场景时间轴 → 逐帧 PNG + APNG（可选 ffmpeg 合成 MP4/WebM） */
    async renderAnimation(params: any) { const relPath = String(params?.path ?? '').trim();
        if (!relPath)
            throw new Error('render_3d_animation 需要 path 参数（.scene3d.json）');
        const fileFormat = detectScene3dFormat(relPath);
        if (fileFormat !== 'scene3d') {
            throw new Error('render_3d_animation 只支持 .scene3d.json：动画定义在场景的 animation 时间轴里');
        }
        const loaded = await loadSceneSpec(this.workspaceRoot, relPath);
        const { validation } = loaded;
        if (!validation.ok)
            throw new Error(`场景规范校验失败：\n${formatScene3dIssues(validation)}`);
        const spec = validation.spec!;
        if (spec.shots !== undefined) { return await this.renderShots(spec, relPath, params);
        }
        let animation = spec.animation;
        if (!animation || typeof animation.duration !== 'number') { if (!hasScene3dMotion(spec.objects)) {
                throw new Error('场景没有动画：加 "animation": { "duration": N, "tracks": [...] } 或对象级 "animate": { "spin": 90 }');
            }
            // 只有 animate 预设时合成一条时间轴，导出时长由 to 控制（默认 6s）
            const duration = Math.max(1, Math.min(60, Number.isFinite(params?.to) ? Number(params.to) : 6));
            spec.animation = { duration, fps: 30, loop: true };
            animation = spec.animation;
        }
        const baseDir = path.posix.dirname(normalizeAssetPath(relPath));
        const slug = assetIdFromPath(relPath) || 'animation';
        const outputDir = normalizeAssetPath(String(params?.output ?? `${SCENE3D_RENDERS_DIR}/${slug}`).replace(/\/+$/, ''));
        const requestedFormat = ['auto', 'mp4', 'webm', 'apng'].includes(String(params?.format))
            ? String(params?.format) as 'auto' | 'mp4' | 'webm' | 'apng'
            : 'auto';
        const writeFrames = params?.frames !== false;
        const wantApng = writeFrames && params?.apng !== false;
        const wantVideo = requestedFormat !== 'apng' && params?.video !== false;
        if (!writeFrames && !wantVideo) {
            throw new Error('render_3d_animation 需要 frames=true 或 video=true 至少一项');
        }
        // 帧数超预算时按固定步长抽帧：APNG 只需能看清节奏，不必逐帧全存
        const fps = Math.max(1, Math.min(60, Math.round(params?.fps ?? animation.fps ?? 30)));
        const duration = Math.max(0, Number(animation.duration));
        const from = Math.max(0, Math.min(duration, Number.isFinite(params?.from) ? Number(params.from) : 0));
        const to = Math.max(from, Math.min(duration, Number.isFinite(params?.to) ? Number(params.to) : duration));
        const estimatedFrames = Math.max(1, Math.round((to - from) * fps));
        const apngStride = Math.max(1, Math.ceil(estimatedFrames / MAX_APNG_FRAMES));
        // 视频优先快速通道：帧不落 PNG，直接由浏览器 WebCodecs 编 H.264 分段流，ffmpeg 只做无损封装。
        // 对比旧路径：4K 725 帧每帧省掉 toDataURL PNG(~100-200ms)+base64 传输+磁盘写+ffmpeg 重编码。
        if (!writeFrames && requestedFormat !== 'webm') {
            const videoResult = await renderScene3dVideo({ workspaceRoot: this.workspaceRoot, spec, baseDir,
                width: params?.width, height: params?.height, fps, from, to,
                bitrate: params?.bitrate, encoders: params?.encoders, });
            const audio = await prepareAnimationAudio(this.workspaceRoot, outputDir, spec, params,
                videoResult.from, videoResult.to, videoResult.animation?.tracks ?? 0);
            if (!audio.audioPath)
                await fs.mkdir(PathUtils.resolveWritePath(outputDir, this.workspaceRoot), { recursive: true });
            const videoWarnings = [...videoResult.warnings];
            if (params?.apng === true)
                videoWarnings.push('frames=false 时不生成 APNG（APNG 由 PNG 序列封装）；需要 APNG 请设 frames=true');
            let videoPath = '';
            let videoBytes = 0;
            let videoHasAudio = false;
            const muxed = await muxH264Video(this.workspaceRoot, videoResult.h264, `${outputDir}/animation.mp4`,
                videoResult.fps, audio.audioPath || undefined);
            if (muxed.ok) { videoPath = `${outputDir}/animation.mp4`;
                videoBytes = muxed.bytes;
                videoHasAudio = muxed.muxedAudio;
            } else { videoWarnings.push(muxed.missing
                    ? '未找到 ffmpeg，已输出 animation.h264 裸流（可后续无损封装 MP4）'
                    : `MP4 封装失败：${muxed.error}`);
                if (muxed.missing) { videoPath = `${outputDir}/animation.h264`;
                    videoBytes = videoResult.h264.length;
                    await writeBinaryFile(this.workspaceRoot, videoPath, videoResult.h264);
                }
            }
            if (isInsideScene3dDir(relPath) && !isScene3dTempPath(relPath)) {
                const meta = await sceneMetaFromValidation(this.workspaceRoot, relPath, validation);
                await upsertScene3dAsset(this.workspaceRoot, { id: assetIdFromPath(relPath),
                    name: path.posix.basename(normalizeAssetPath(relPath)), kind: 'scene', path: relPath,
                    bytes: loaded.bytes, meta: { ...meta, lastAnimation: { fps: videoResult.fps, from: videoResult.from,
                            to: videoResult.to, frames: 0, videoFrames: videoResult.frameCount, apng: null,
                            audio: audio.audioPath || null, video: videoPath || null,
                            coverage: videoResult.coverage?.mean ?? null, durationMs: videoResult.durationMs,
                            encodeMs: videoResult.encodeMs, encoderCount: videoResult.encoderCount,
                            codec: videoResult.codec, mode: 'webcodecs', }, }, });
            }
            const coverage = videoResult.coverage
                ? `coverage min=${(videoResult.coverage.min * 100).toFixed(1)}% mean=${(videoResult.coverage.mean * 100).toFixed(1)}% max=${(videoResult.coverage.max * 100).toFixed(1)}%`
                : 'coverage=n/a';
            const lines = [
                `[3d] animation ${videoResult.from}s → ${videoResult.to}s @ ${videoResult.fps}fps = ${videoResult.frameCount} frames (WebCodecs H.264)`,
                audio.audioResult ? `audio: ${audio.audioPath} (${formatScene3dAudioStats(audio.audioResult.stats)})` : '',
                videoPath ? `video: ${videoPath} (${formatBytes(videoBytes)}${videoHasAudio ? '，含音轨' : ''})` : '',
                `${coverage} tracks=${videoResult.animation?.tracks ?? 0} presets=${videoResult.animation?.presets ?? 0} duration=${videoResult.durationMs}ms encode=${videoResult.encodeMs}ms encoders=${videoResult.encoderCount} codec=${videoResult.codec}`,
            ].filter(Boolean);
            for (const warning of [...videoWarnings, ...audio.audioWarnings].slice(0, 5))
                lines.push(`⚠ ${warning}`);
            if (videoResult.coverage && videoResult.coverage.max < 0.005)
                lines.push('⚠ 所有采样帧几乎为空：检查相机/位置/材质，动画可能整体在视野外');
            if (audio.audioResult && videoPath && videoHasAudio)
                lines.push(`音轨已混入 ${videoPath.split('.').pop()!.toUpperCase()}（${audio.audioResult.stats.channels}ch / ${audio.audioResult.stats.sampleRate}Hz）`);
            return lines.join('\n');
        }
        if (!writeFrames) {
            throw new Error('WebM/APNG 导出需要 frames=true；MP4 纯视频可设 frames=false 走 WebCodecs 快速通道');
        }
        let frameBytes = 0;
        const apngFrames: Buffer[] = [];
        const frameDirAbsolute = PathUtils.resolveWritePath(outputDir, this.workspaceRoot);
        await fs.mkdir(frameDirAbsolute, { recursive: true });
        const result = await renderScene3dAnimation({ workspaceRoot: this.workspaceRoot, spec, baseDir,
            width: params?.width, height: params?.height, fps, from, to, frames: true, onFrame: async ({ index, png }) => { frameBytes += png.length;
                if (wantApng && index % apngStride === 0 && apngFrames.length < MAX_APNG_FRAMES) {
                    apngFrames.push(png);
                }
                await fs.writeFile(path.join(frameDirAbsolute, `frame-${String(index).padStart(4, '0')}.png`), png);
            }, });
        let apngPath = '';
        let apngBytes = 0;
        let apngWarning = '';
        if (wantApng && apngFrames.length > 0) { try {
                const apng = encodeApng(apngFrames, { delayMs: Math.round((apngStride * 1000) / result.fps), loops: animation.loop === true ? 0 : 1 });
                apngPath = `${outputDir}/animation.apng`;
                await writeBinaryFile(this.workspaceRoot, apngPath, apng);
                apngBytes = apng.length;
            } catch (error: any) {
                apngWarning = `APNG 封装失败：${error?.message || error}`;
            }
        }
        // 音轨：scene.audio 有 cue/bed 时按配置合成；否则按时间轴自动推导（audio:false 关闭）。
        // WAV 零依赖先落盘，MP4/WebM 再由 ffmpeg 混流（MP4→AAC / WebM→Opus）。
        const { audioPath, audioResult, audioWarnings } = await prepareAnimationAudio(this.workspaceRoot, outputDir,
            spec, params, from, to, result.animation?.tracks ?? 0);
        let videoPath = '';
        let videoBytes = 0;
        let videoHasAudio = false;
        const videoWarnings: string[] = [];
        if (wantVideo && writeFrames) {
            const candidates: Array<'mp4' | 'webm'> = requestedFormat === 'webm' ? ['webm'] : requestedFormat === 'mp4' ? ['mp4'] : ['mp4', 'webm'];
            for (const container of candidates) {
                const encoded = await encodeVideoFrames(this.workspaceRoot, outputDir, `${outputDir}/animation.${container}`, result.fps, container, audioPath || undefined);
                if (encoded.ok) {
                    videoPath = `${outputDir}/animation.${container}`;
                    videoBytes = encoded.bytes;
                    videoHasAudio = encoded.muxedAudio;
                    break;
                }
                videoWarnings.push(encoded.missing
                    ? '未找到 ffmpeg，已跳过 MP4/WebM（APNG 与 PNG 序列可直接使用）'
                    : `${container.toUpperCase()} 编码失败：${encoded.error}`);
                if (encoded.missing)
                    break;
            }
            if (!videoPath && audioPath) { videoWarnings.push('ffmpeg 不可用：音轨已单独输出 animation.wav，需用剪辑软件与 APNG/帧序列合成');
            }
        }
        if (isInsideScene3dDir(relPath) && !isScene3dTempPath(relPath)) {
            const meta = await sceneMetaFromValidation(this.workspaceRoot, relPath, validation);
            await upsertScene3dAsset(this.workspaceRoot, { id: assetIdFromPath(relPath),
                name: path.posix.basename(normalizeAssetPath(relPath)), kind: 'scene', path: relPath,
                preview: result.frameCount > 0 ? `${outputDir}/frame-0000.png` : undefined,
                bytes: loaded.bytes, meta: { ...meta, lastAnimation: { fps: result.fps, from: result.from,
                        to: result.to, frames: result.frameCount, apng: apngPath || null, audio: audioPath || null,
                        video: videoPath || null, coverage: result.coverage?.mean ?? null,
                        durationMs: result.durationMs, }, }, });
        }
        const coverage = result.coverage
            ? `coverage min=${(result.coverage.min * 100).toFixed(1)}% mean=${(result.coverage.mean * 100).toFixed(1)}% max=${(result.coverage.max * 100).toFixed(1)}%`
            : 'coverage=n/a';
        const lines = [
            `[3d] animation ${result.from}s → ${result.to}s @ ${result.fps}fps = ${result.frameCount} frames`,
            writeFrames ? `frames: ${outputDir}/frame-0000.png … (${formatBytes(frameBytes)})` : '',
            apngPath ? `apng: ${apngPath} (${formatBytes(apngBytes)}, ${apngFrames.length} 帧，不含音轨)` : '',
            audioResult ? `audio: ${audioPath} (${formatScene3dAudioStats(audioResult.stats)})` : '',
            videoPath ? `video: ${videoPath} (${formatBytes(videoBytes)}${videoHasAudio ? '，含音轨' : ''})` : '',
            `${coverage} tracks=${result.animation?.tracks ?? 0} presets=${result.animation?.presets ?? 0} duration=${result.durationMs}ms`,
        ].filter(Boolean);
        for (const warning of [...result.warnings, ...(apngWarning ? [apngWarning] : []), ...audioWarnings, ...videoWarnings].slice(0, 5)) {
            lines.push(`⚠ ${warning}`);
        }
        if (result.coverage && result.coverage.max < 0.005) { lines.push('⚠ 所有采样帧几乎为空：检查相机/位置/材质，动画可能整体在视野外');
        }
        if (audioResult && videoPath && videoHasAudio) {
            lines.push(`音轨已混入 ${videoPath.split('.').pop()!.toUpperCase()}（${audioResult.stats.channels}ch / ${audioResult.stats.sampleRate}Hz）`);
        }
        return lines.join('\n');
    }
    /** 场景 audio → WAV（可选 MP3），用于试听、剪辑与配字幕 */
    async renderAudio(params: any) { const relPath = String(params?.path ?? '').trim();
        if (!relPath)
            throw new Error('render_3d_audio 需要 path 参数（.scene3d.json）');
        if (detectScene3dFormat(relPath) !== 'scene3d') {
            throw new Error('render_3d_audio 只支持 .scene3d.json：音效定义在场景的 audio 配置里');
        }
        const loaded = await loadSceneSpec(this.workspaceRoot, relPath);
        const { validation } = loaded;
        if (!validation.ok)
            throw new Error(`场景规范校验失败：\n${formatScene3dIssues(validation)}`);
        const spec = validation.spec!;
        const audioSpec = spec.audio && typeof spec.audio === 'object' && !Array.isArray(spec.audio)
            ? spec.audio as Scene3dAudioSpec
            : null;
        const auto = params?.auto === true;
        if (!audioSpec && !auto) {
            throw new Error('场景没有 audio 配置：加 audio.cues（如 { "at": 1.2, "sound": "pop" }）或 "bed": "music"，或传 auto=true 按时间轴自动生成音效');
        }
        if (audioSpec?.enabled === false) { throw new Error('audio.enabled=false：先把 enabled 改为 true 或删掉该字段');
        }
        const hasExplicitCues = Array.isArray(audioSpec?.cues) && audioSpec!.cues!.length > 0;
        const hasBed = Boolean(audioSpec?.bed);
        const timelineDuration = typeof spec.animation?.duration === 'number' && Number.isFinite(spec.animation.duration)
            ? spec.animation.duration
            : 6;
        const from = Math.max(0, Math.min(timelineDuration, Number.isFinite(params?.from) ? Number(params.from) : 0));
        const to = Math.max(from, Math.min(timelineDuration, Number.isFinite(params?.to) ? Number(params.to) : timelineDuration));
        const rendered = renderScene3dAudio({ audio: audioSpec, spec, duration: Math.max(0.05, to - from), offset: from,
            sampleRate: Number.isFinite(Number(params?.sampleRate)) ? Number(params.sampleRate) : undefined, auto, });
        if (rendered.stats.silence && !hasExplicitCues && !hasBed) {
            throw new Error('音轨为静音：时间轴没有可推导的事件；请显式写 audio.cues（如 pop/whoosh/chime）');
        }
        const slug = assetIdFromPath(relPath) || 'scene';
        const format = params?.format === 'mp3' ? 'mp3' : 'wav';
        const requested = String(params?.output ?? `${SCENE3D_RENDERS_DIR}/${slug}/audio.${format}`).trim();
        const extension = format === 'mp3' ? /\.mp3$/i : /\.wav$/i;
        let outputPath = normalizeAssetPath(extension.test(requested) ? requested : `${requested}.${format}`);
        let finalBytes = rendered.wav.length;
        const warnings = [...rendered.warnings];
        if (format === 'wav') { await writeBinaryFile(this.workspaceRoot, outputPath, rendered.wav);
        } else {
            const wavPath = `${outputPath.replace(/\.mp3$/i, '')}.wav`;
            await writeBinaryFile(this.workspaceRoot, wavPath, rendered.wav);
            const encoded = await encodeAudioFile(this.workspaceRoot, wavPath, outputPath);
            if (encoded.ok) { finalBytes = encoded.bytes;
                await fs.unlink(PathUtils.resolveWritePath(wavPath, this.workspaceRoot)).catch(() => undefined);
            } else { outputPath = wavPath;
                finalBytes = rendered.wav.length;
                warnings.push(encoded.missing
                    ? '未找到 ffmpeg，已保留 WAV（无压缩，播放器/剪辑软件均可直接使用）'
                    : `MP3 转码失败，已保留 WAV：${encoded.error}`);
            }
        }
        if (isInsideScene3dDir(relPath) && !isScene3dTempPath(relPath)) {
            const meta = await sceneMetaFromValidation(this.workspaceRoot, relPath, validation);
            await upsertScene3dAsset(this.workspaceRoot, { id: assetIdFromPath(relPath),
                name: path.posix.basename(normalizeAssetPath(relPath)), kind: 'scene', path: relPath,
                bytes: loaded.bytes, meta: { ...meta, lastAudio: { path: outputPath, from: Number(from.toFixed(3)),
                        to: Number(to.toFixed(3)), cues: rendered.stats.cues,
                        peakDb: Number(rendered.stats.peakDb.toFixed(2)), derived: rendered.stats.derived, }, }, });
        }
        const previewCues = Array.isArray(audioSpec?.cues) && audioSpec!.cues!.length > 0
            ? audioSpec!.cues!
            : (auto ? deriveScene3dAudioCues(spec) : []);
        const cuePreview = previewCues
            .filter((cue) => Number.isFinite(Number(cue?.at)))
            .slice(0, 6)
            .map((cue) => `${Number(cue.at).toFixed(2)}s ${cue.sound}`)
            .join(', ');
        const lines = [
            `[3d] audio ${outputPath} (${formatBytes(finalBytes)})`,
            formatScene3dAudioStats(rendered.stats),
            cuePreview ? `cues: ${cuePreview}${previewCues.length > 6 ? ' …' : ''}` : '',
            audioSpec?.bed ? `bed: ${typeof audioSpec.bed === 'string' ? audioSpec.bed : audioSpec.bed.sound ?? 'music'}` : '',
        ].filter(Boolean);
        for (const warning of warnings.slice(0, 4))
            lines.push(`⚠ ${warning}`);
        lines.push('提示：render_3d_animation 会把同一份音轨混入 MP4(AAC)/WebM(Opus)；APNG 不支持音轨。');
        return lines.join('\n');
    }
    /** 资产结构解析（模型/场景） */
    async inspectAsset(params: any) { const relPath = String(params?.path ?? '').trim();
        if (!relPath)
            throw new Error('inspect_3d_asset 需要 path 参数');
        const info: Scene3dAssetInfo = await inspectScene3dAsset(this.workspaceRoot, relPath);
        return formatScene3dAssetInfo(info);
    }
    /** manifest 查询；文件缺失会标注 missing */
    async listAssets(params: any) {
        const kind = typeof params?.kind === 'string' ? params.kind.trim() as Scene3dAssetKind : undefined;
        const { assets, total } = await listScene3dAssets(this.workspaceRoot, { kind: kind || undefined,
            tag: typeof params?.tag === 'string' ? params.tag : undefined,
            query: typeof params?.query === 'string' ? params.query : undefined, limit: params?.limit, });
        if (total === 0) { return '[3d] .3d/manifest.json 中没有匹配资产。先用 create_3d_scene / register_3d_asset 建档。';
        }
        const lines = [`[3d] assets=${total}（显示 ${assets.length}）`];
        for (const asset of assets)
            lines.push(`- ${formatScene3dManifestEntry(asset)}`);
        const missing = assets.filter((asset) => asset.missing).length;
        if (missing > 0)
            lines.push(`⚠ ${missing} 个资产文件缺失：从 manifest 移除或恢复文件`);
        return lines.join('\n');
    }
    /** 登记 / 导入资产到 .3d 并写入 manifest */
    async registerAsset(params: any) { const sourcePath = normalizeAssetPath(String(params?.path ?? '').trim());
        if (!sourcePath)
            throw new Error('register_3d_asset 需要 path 参数');
        const sourceAbsolute = PathUtils.resolveReadPath(sourcePath, this.workspaceRoot);
        const [stat] = await Promise.all([fs.stat(sourceAbsolute).catch(() => null),
            ensureScene3dScaffold(this.workspaceRoot),]);
        if (!stat || !stat.isFile())
            throw new Error(`文件不存在：${sourcePath}`);
        const extension = path.extname(sourcePath).toLowerCase();
        const isSceneSpec = sourcePath.toLowerCase().endsWith('.scene3d.json');
        const isShader = isGlslPath(sourcePath);
        const kind: Scene3dAssetKind = MODEL_EXTENSIONS.has(extension)
            ? 'model'
            : isSceneSpec
                ? 'scene'
                : isShader
                    ? 'shader'
                    : TEXTURE_EXTENSIONS.has(extension)
                        ? 'texture'
                        : classifyScene3dKind(sourcePath);
        if (!MODEL_EXTENSIONS.has(extension) && !TEXTURE_EXTENSIONS.has(extension) && !isSceneSpec && !isShader) {
            throw new Error(`不支持的资产扩展名：${extension}（模型 glb/gltf/obj/stl，贴图 png/jpg/webp/ktx2/hdr/exr，场景 .scene3d.json，着色器 .glsl）`);
        }
        const requestedName = String(params?.name ?? '').trim() || path.posix.basename(sourcePath, isSceneSpec ? '.scene3d.json' : extension);
        const slug = toAssetSlug(requestedName, kind);
        const targetDir = kind === 'model'
            ? SCENE3D_MODELS_DIR
            : kind === 'scene'
                ? SCENE3D_SCENES_DIR
                : kind === 'shader'
                    ? SCENE3D_SHADERS_DIR
                    : SCENE3D_TEXTURES_DIR;
        const shaderSuffix = sourcePath.toLowerCase().endsWith('.vert.glsl')
            ? '.vert.glsl'
            : sourcePath.toLowerCase().endsWith('.frag.glsl')
                ? '.frag.glsl'
                : extension;
        const suffix = isSceneSpec ? '.scene3d.json' : isShader ? shaderSuffix : extension;
        let targetPath = sourcePath;
        const copy = params?.copy !== false && !sourcePath.startsWith(`${targetDir}/`);
        let sourceHash: string | null = null;
        if (copy) {
            targetPath = `${targetDir}/${slug}${suffix}`;
            let absolute = PathUtils.resolveWritePath(targetPath, this.workspaceRoot);
            let version = 2;
            while (true) { const existing = await fs.stat(absolute).catch(() => null);
                if (!existing)
                    break;
                if (existing.size === stat.size) { if (sourceHash === null)
                        sourceHash = await hashFile(sourceAbsolute);
                    if ((await hashFile(absolute)) === sourceHash)
                        break;
                }
                targetPath = `${targetDir}/${slug}-v${String(version).padStart(2, '0')}${suffix}`;
                absolute = PathUtils.resolveWritePath(targetPath, this.workspaceRoot);
                version += 1;
                if (version > 99)
                    throw new Error(`目标目录中同名资产过多：${targetDir}/${slug}${suffix}`);
            }
            const alreadySameFile = normalizeAssetPath(targetPath) === sourcePath;
            if (!alreadySameFile) { await fs.mkdir(path.dirname(absolute), { recursive: true });
                await fs.copyFile(sourceAbsolute, absolute);
            }
        }
        const absolute = PathUtils.resolveWritePath(targetPath, this.workspaceRoot);
        // 登记后只需读目标文件一次：hash 与结构解析共用 buffer，避免大模型被读两遍。
        const targetBuffer = await fs.readFile(absolute);
        const inspected = MODEL_EXTENSIONS.has(extension) || isSceneSpec || isShader
            ? await inspectScene3dAsset(this.workspaceRoot, targetPath, { buffer: targetBuffer }).catch(() => null)
            : null;
        const record = await upsertScene3dAsset(this.workspaceRoot, {
            id: kind === 'shader' ? assetIdFromPath(targetPath) : toAssetSlug(requestedName, kind), name: requestedName,
            kind, path: targetPath,
            description: typeof params?.description === 'string' ? params.description : undefined,
            tags: Array.isArray(params?.tags) ? params.tags.map(String).slice(0, 10) : undefined,
            bytes: targetBuffer.length, hash: hashBuffer(targetBuffer), meta: inspected?.meta, });
        const lines = [
            `[3d] asset registered: ${record.path} (${formatBytes(targetBuffer.length)})`,
            `id=${record.id} kind=${record.kind}${copy ? `（已复制到 ${targetDir}/）` : ''}`,
        ];
        if (inspected) { lines.push(inspected.summary);
            for (const warning of inspected.warnings.slice(0, 4))
                lines.push(`⚠ ${warning}`);
        }
        if (kind === 'scene' && copy) {
            lines.push('⚠ 场景已复制到 .3d/scenes/：相对引用（../models/x.glb）按新目录解析，请 inspect_3d_asset 复核引用。');
        }
        if (isNonAsciiName(requestedName)) { lines.push('⚠ name 含非 ASCII 字符，建议补一个英文 name 便于检索');
        }
        if (kind === 'shader' && isInsideScene3dDir(record.path)) {
            lines.push('下一步：在场景 objects[].material.shader 中引用该 .glsl（相对场景文件路径，如 ../shaders/xxx.frag.glsl），再用 render_3d_preview 验证。');
        } else if (kind !== 'scene' && isInsideScene3dDir(record.path)) {
            lines.push(`下一步：render_3d_preview path=${record.path} 生成预览；或 create_3d_scene 把模型放进场景。`);
        }
        return lines.join('\n');
    }
    /** 3D 资产静态编译检查：文件 / 目录 / 写入前内容 */
    async checkAsset(params: any) { const content = typeof params?.content === 'string' ? params.content : undefined;
        const pathParam = String(params?.path ?? '').trim();
        const deep = params?.deep !== false;
        const strict = params?.strict === true;
        const maxIssues = params?.maxIssues;
        if (content !== undefined) { const explicitFormat = typeof params?.format === 'string' ? params.format : '';
            const inferred = pathParam.toLowerCase().endsWith('.scene3d.json')
                ? 'scene3d'
                : pathParam.toLowerCase().endsWith('.gltf')
                    ? 'gltf'
                    : pathParam.toLowerCase().endsWith('.obj')
                        ? 'obj'
                        : isGlslPath(pathParam)
                            ? 'glsl'
                            : '';
            const format = (explicitFormat || inferred || 'scene3d') as 'scene3d' | 'gltf' | 'obj' | 'glsl';
            if (!['scene3d', 'gltf', 'obj', 'glsl'].includes(format)) {
                throw new Error('content 预检仅支持 scene3d/gltf/obj/glsl；STL/GLB 请先写入文件');
            }
            const stage = params?.stage === 'vertex' || params?.stage === 'fragment' ? params.stage : undefined;
            const report = await checkScene3dContent(this.workspaceRoot, content, { format, deep, maxIssues,
                filePath: pathParam || undefined, stage, });
            const formatted = formatScene3dCheckReport(report, maxIssues ?? 20);
            if (strict && report.errorCount > 0) {
                throw new Error(`3D 资产编译检查未通过（${report.errorCount} 个错误）：\n${formatted}`);
            }
            return formatted;
        }
        if (!pathParam)
            throw new Error('check_3d_asset 需要 path（文件或目录）或 content');
        const absolute = PathUtils.resolveReadPath(pathParam, this.workspaceRoot);
        const stat = await fs.stat(absolute).catch(() => null);
        if (!stat)
            throw new Error(`路径不存在：${pathParam}`);
        if (stat.isDirectory()) {
            const batch = await checkScene3dDirectory(this.workspaceRoot, pathParam, { deep, maxIssues });
            if (strict && batch.errorCount > 0) {
                throw new Error(`3D 资产编译检查未通过（${batch.errorCount} 个错误，${batch.warningCount} 个告警）：\n${formatScene3dCheckBatch(batch)}`);
            }
            return formatScene3dCheckBatch(batch);
        }
        const report = await checkScene3dFile(this.workspaceRoot, pathParam, { deep, maxIssues });
        const formatted = formatScene3dCheckReport(report, maxIssues ?? 20);
        if (strict && report.errorCount > 0) {
            throw new Error(`3D 资产编译检查未通过（${report.errorCount} 个错误）：\n${formatted}`);
        }
        return formatted;
    }
    /** 单镜头场景规范：叠加镜头相机覆盖与运镜时间窗 */
    private buildShotSpec(spec: Record<string, any>, segment: ShotSegment, total: number): Record<string, any> {
        const shotCamera: Record<string, any> = { ...(spec.camera ?? {}), ...(segment.camera ?? {}) };
        if (shotCamera.motion) { shotCamera.motionFrom = segment.startTime;
            shotCamera.motionTo = segment.startTime + segment.duration;
        }
        return { ...spec, camera: shotCamera,
            animation: { ...(spec.animation ?? {}), duration: Math.max(total, Number(spec.animation?.duration) || 0) },
            shots: undefined, subtitles: undefined, };
    }
    /** 多镜头：按 shots[] 分段出帧，ffmpeg xfade 转场 + 字幕烧录 */
    private async renderShots(spec: Record<string, any>, relPath: string, params: any): Promise<string> {
        const normalized = normalizeShots(spec.shots);
        if (normalized.errors.length > 0)
            throw new Error(`shots 校验失败：${normalized.errors.join('；')}`);
        const normalizedSubtitles = normalizeSubtitles(spec.subtitles);
        if (normalizedSubtitles.errors.length > 0) {
            throw new Error(`subtitles 校验失败：${normalizedSubtitles.errors.join('；')}`);
        }
        const shots: Scene3dShot[] = normalized.shots;
        const subtitles: Scene3dSubtitle[] = normalizedSubtitles.subtitles;
        const total = totalShotDuration(shots);
        if (total > SCENE3D_MAX_DURATION)
            throw new Error(`多镜头总时长 ${total}s 超过 ${SCENE3D_MAX_DURATION}s 上限`);
        const baseDir = path.posix.dirname(normalizeAssetPath(relPath));
        const slug = assetIdFromPath(relPath) || 'animation';
        const outputDir = normalizeAssetPath(String(params?.output ?? `${SCENE3D_RENDERS_DIR}/${slug}`).replace(/\/+$/, ''));
        const fps = Math.max(1, Math.min(60, Math.round(params?.fps ?? spec.animation?.fps ?? 30)));
        const segments = buildShotSegments(shots, fps);
        const warnings: string[] = [];
        let frameBytes = 0;
        let coverageMin = Number.POSITIVE_INFINITY;
        let coverageMax = 0;
        for (const segment of segments) { const shotSpec = this.buildShotSpec(spec, segment, total);
            const result = await renderScene3dAnimation({ workspaceRoot: this.workspaceRoot, spec: shotSpec, baseDir,
                width: params?.width, height: params?.height, fps, from: segment.startTime,
                to: segment.startTime + segment.duration, frames: true, onFrame: async ({ index, png }) => {
                    frameBytes += png.length;
                    await writeBinaryFile(this.workspaceRoot, `${outputDir}/frame-${String(segment.startFrame + index).padStart(4, '0')}.png`, png);
                }, });
            if (result.coverage) { coverageMin = Math.min(coverageMin, result.coverage.min);
                coverageMax = Math.max(coverageMax, result.coverage.max);
            }
            for (const warning of result.warnings)
                warnings.push(`${segment.name}: ${warning}`);
        }
        // 音轨：与单时间轴一致，显式 cues/bed 优先，否则按时间轴自动推导
        let audioPath = '';
        const audioSpec = spec.audio && typeof spec.audio === 'object' && !Array.isArray(spec.audio)
            ? spec.audio as Scene3dAudioSpec
            : null;
        const hasExplicitCues = Array.isArray(audioSpec?.cues) && audioSpec!.cues!.length > 0;
        const hasBed = Boolean(audioSpec?.bed);
        if (params?.audio !== false && audioSpec?.enabled !== false) { const autoAllowed = audioSpec?.auto !== false;
            const derived = hasExplicitCues || hasBed || !autoAllowed ? 0 : deriveScene3dAudioCues(spec).length;
            if (hasExplicitCues || hasBed || derived > 0) { const rendered = renderScene3dAudio({ audio: audioSpec,
                    spec, duration: Math.max(0.05, total), offset: 0,
                    sampleRate: Number.isFinite(Number(params?.sampleRate)) ? Number(params.sampleRate) : undefined,
                    auto: autoAllowed && !hasExplicitCues && !hasBed, });
                if (!rendered.stats.silence || hasExplicitCues || hasBed) {
                    audioPath = `${outputDir}/animation.wav`;
                    await writeBinaryFile(this.workspaceRoot, audioPath, rendered.wav);
                } else { warnings.push('推导出的音轨为静音：时间轴没有可发声的事件');
                }
            }
        }
        // 字幕：SRT 旁挂文件始终产出，烧录成功与否如实回报
        let srtPath = '';
        if (subtitles.length > 0) {
            srtPath = `${outputDir}/subtitles.srt`;
            await writeUtf8File(this.workspaceRoot, srtPath, buildSrt(subtitles));
        }
        let videoPath = '';
        let videoBytes = 0;
        let videoHasAudio = false;
        let subtitlesBurned = false;
        if (params?.video !== false) { const requestedFormat = String(params?.format ?? 'auto');
            const candidates: Array<'mp4' | 'webm'> = requestedFormat === 'webm'
                ? ['webm']
                : requestedFormat === 'mp4'
                    ? ['mp4']
                    : ['mp4', 'webm'];
            for (const container of candidates) {
                const encoded = await encodeShotsVideo(this.workspaceRoot, outputDir, `${outputDir}/animation.${container}`, fps, container, segments, audioPath || undefined, srtPath || undefined);
                if (encoded.ok) {
                    videoPath = `${outputDir}/animation.${container}`;
                    videoBytes = encoded.bytes;
                    videoHasAudio = encoded.muxedAudio;
                    subtitlesBurned = encoded.subtitlesBurned;
                    break;
                }
                warnings.push(encoded.missing
                    ? '未找到 ffmpeg，已跳过 MP4/WebM（PNG 序列可直接使用）'
                    : `${container.toUpperCase()} 编码失败：${encoded.error}`);
                if (encoded.missing)
                    break;
            }
        }
        if (srtPath && !subtitlesBurned) { warnings.push('字幕未烧录进视频（ffmpeg 缺 libass 或未生成视频）：已保留 subtitles.srt 旁挂文件');
        }
        const totalFrames = segments.reduce((sum, segment) => sum + segment.frameCount, 0);
        const lines = [
            `[3d] shots=${segments.length} total=${total}s @${fps}fps = ${totalFrames} frames`,
            `frames: ${outputDir}/frame-0000.png … (${formatBytes(frameBytes)})`,
            segments
                .map((segment) => `- ${segment.name}: ${segment.duration}s frames=${segment.frameCount} transition=${segment.transition}${segment.transitionDuration > 0 ? `(${segment.transitionDuration}s)` : ''}`)
                .join('\n'),
            audioPath ? `audio: ${audioPath}` : '',
            srtPath ? `subtitles: ${srtPath}${subtitlesBurned ? '（已烧录进视频）' : ''}` : '',
            videoPath ? `video: ${videoPath} (${formatBytes(videoBytes)}${videoHasAudio ? '，含音轨' : ''})` : '',
            Number.isFinite(coverageMin)
                ? `coverage min=${(coverageMin * 100).toFixed(1)}% max=${(coverageMax * 100).toFixed(1)}%`
                : 'coverage=n/a', ].filter(Boolean);
        for (const warning of warnings.slice(0, 6))
            lines.push(`⚠ ${warning}`);
        lines.push('质检：用 render_3d_keyframes 抽关键帧后调用 view_image 逐张检查构图与曝光。');
        return lines.join('\n');
    }
    /** 关键帧缩略图：供 Agent 用 view_image 做画面质检 */
    async renderKeyframes(params: any) { const relPath = String(params?.path ?? '').trim();
        if (!relPath)
            throw new Error('render_3d_keyframes 需要 path 参数（.scene3d.json）');
        if (detectScene3dFormat(relPath) !== 'scene3d')
            throw new Error('render_3d_keyframes 只支持 .scene3d.json');
        const { validation } = await loadSceneSpec(this.workspaceRoot, relPath);
        if (!validation.ok)
            throw new Error(`场景规范校验失败：\n${formatScene3dIssues(validation)}`);
        const spec = validation.spec!;
        const baseDir = path.posix.dirname(normalizeAssetPath(relPath));
        const slug = assetIdFromPath(relPath) || 'keyframes';
        const outputDir = normalizeAssetPath(String(params?.output ?? `${SCENE3D_RENDERS_DIR}/${slug}/keyframes`).replace(/\/+$/, ''));
        const width = Number.isFinite(Number(params?.width)) ? Number(params.width) : 640;
        const height = Number.isFinite(Number(params?.height)) ? Number(params.height) : 360;
        const normalizedShots = normalizeShots(spec.shots);
        const shots = normalizedShots.errors.length === 0 ? normalizedShots.shots : [];
        const frames: Array<{ time: number;
            spec: Record<string, any>;
            label: string;
        }> = [];
        if (shots.length > 0) { const total = totalShotDuration(shots);
            for (const segment of buildShotSegments(shots, 30)) { frames.push({
                    time: segment.startTime + segment.duration / 2, spec: this.buildShotSpec(spec, segment, total),
                    label: `${segment.name}@${(segment.startTime + segment.duration / 2).toFixed(2)}s`,
                });
            }
        } else {
            const duration = typeof spec.animation?.duration === 'number' && Number.isFinite(spec.animation.duration)
                ? Math.max(0, spec.animation.duration)
                : 0;
            const requestedCount = Number.isFinite(Number(params?.count)) ? Math.round(Number(params.count)) : 4;
            const count = duration > 0 ? Math.max(1, Math.min(12, requestedCount)) : 1;
            for (const time of pickKeyframeTimes(duration, count)) {
                frames.push({ time, spec, label: `t=${time.toFixed(2)}s` });
            }
        }
        const lines: string[] = [];
        let bytes = 0;
        for (let index = 0; index < frames.length; index += 1) { const frame = frames[index];
            const rendered = await this.renderSceneSpec(frame.spec, baseDir, { width, height, time: frame.time });
            const output = `${outputDir}/keyframe-${String(index).padStart(4, '0')}.png`;
            await writeBinaryFile(this.workspaceRoot, output, rendered.png);
            bytes += rendered.png.length;
            const coverage = rendered.pixelStats ? `${(rendered.pixelStats.coverage * 100).toFixed(1)}%` : 'n/a';
            const luma = rendered.pixelStats ? rendered.pixelStats.meanLuma.toFixed(3) : 'n/a';
            const empty = rendered.pixelStats && rendered.pixelStats.coverage < 0.005;
            const shaderErrors = rendered.stats.shaderErrors ?? [];
            lines.push(`- ${output} ${frame.label} coverage=${coverage} meanLuma=${luma}${empty ? ' ⚠ 画面几乎为空' : ''}${shaderErrors.length > 0 ? ` ⚠ 着色器编译/链接失败：${shaderErrors[0]}` : ''}`);
        }
        return [
            `[3d] keyframes=${frames.length} (${formatBytes(bytes)}) dir=${outputDir}`,
            ...lines, '下一步：对每张关键帧调用 view_image 检查主体是否在画面内、曝光与构图是否达标。', ].join('\n');
    }
    private async renderSceneSpec(spec: Record<string, any>, baseDir: string, params: any): Promise<Scene3dRenderResult> {
        return renderScene3dPreview({ workspaceRoot: this.workspaceRoot, spec, baseDir, width: params?.width,
            height: params?.height,
            time: typeof params?.time === 'number' && Number.isFinite(params.time) ? params.time : undefined, });
    }
    static getDefinitions() { return [{ name: 'create_3d_scene',
                description: '创建/覆盖 .3d/scenes 下的 scene3d/v1 场景 JSON（文本可 diff），自动建档，默认渲染预览。做 3D 场景与算法可视化动画的首选；完整 schema 见 read_skill("3d-asset")。material.shader 可挂载 GLSL 自定义着色器（文件引用或 vertexSource/fragmentSource 内联），由运行时编译为 ShaderMaterial。',
                parameters: { type: 'object', properties: {
                        name: { type: 'string', description: '场景名，生成 kebab 文件名与资产 id；建议英文/pinyin' }, spec: {
                            type: 'object',
                            description: 'scene3d/v1 规范：{ schema, background?, camera?, render?, lights?, objects:[...], animation?, audio? }。objects 至少 1 个，type ∈ box|sphere|cylinder|cone|torus|torusKnot|plane|ring|capsule|text|line|bars|graph|model|group|particles|beam|water|instances|mesh。rotation 用角度制。真实感能力：render 支持 environment(studio|hdr|sky|city|day|dawn|golden|night|overcast；sky 需同时配 render.sky 以实时烘焙天空 IBL)、environmentIntensity/environmentBackground、toneMapping(aces|agx…)、sky 物理天空、clouds 体积云层、shadows/shadowType；post 支持 bloom(OutputPass 后显示空间，避免 HDR 泛白)/dof/colorGrade/ao(GTAO)/ssr/passes(自定义 GLSL 全屏后期，linear 可选)。water 对象=平面镜像反射水面；instances=同几何海量实例(positions/rotations/scales)；mesh=原始三角网格(vertices/indices/normals/uvs/colors)。材质支持多通道 PBR 贴图(normalMap/roughnessMap/metalnessMap/aoMap/emissiveMap/alphaMap/bumpMap/clearcoatNormalMap/transmissionMap/thicknessMap)、UV 变换(mapRepeat/mapOffset/mapRotation)、物理材质(clearcoat/transmission/thickness/ior/specularIntensity/iridescence/sheen/anisotropy/dispersion/attenuation*)。material.shader={vertex,fragment,uniforms,blending,depthWrite,depthTest} 使用 GLSL 着色器（vertex/fragment 相对路径或内联源码；内置 uniform：uTime/uResolution/uAspect/uEnvMap/uEnvIntensity/uSunDirection/uSunColor/uFogColor/uFogDensity）。算法可视化用 bars/graph/text 减少对象数量；animation={duration,fps,loop,tracks} 或 animate={spin,bob,pulse}；audio={auto,master,bed(music|pad|hum|noise),cues}，背景音乐写 bed:"music"（默认，氛围和声进行+立体声空间），auto 只推导音效提示。',
                        }, description: { type: 'string', description: '一句话描述，写入 manifest' },
                        tags: { type: 'array', items: { type: 'string' }, description: '检索标签，最多 10 个' },
                        render: { type: 'boolean', description: '是否立即渲染预览，默认 true；批量创建时可设 false' },
                        width: { type: 'number', description: '预览宽度，默认 1280' },
                        height: { type: 'number', description: '预览高度，默认 720' }, }, required: ['name', 'spec'], }, }, {
                name: 'create_3d_shader',
                description: '创建/覆盖 .3d/shaders/<slug>.vert.glsl 与 .frag.glsl（GLSL 自定义着色器），写前做静态分析（入口/输出/varying 一致性/uniform 类型/禁止 #version），写入后登记 manifest 并返回可直接放进 objects[].material 的引用片段。运行时用 three ShaderMaterial 渲染：顶点写 gl_Position，片元写 gl_FragColor；内置 uniform：uTime(float，场景时间轴秒)、uResolution(vec2)、uAspect(float)、uEnvMap(sampler2D，等距柱状环境贴图，用于真实反射)、uEnvIntensity(float)、uSunDirection(vec3)、uSunColor(vec3)、uFogColor(vec3)、uFogDensity(float)；常用 three 内置：position/normal/uv、modelMatrix/modelViewMatrix/projectionMatrix/cameraPosition。uniform 值按声明类型转换：float/int/bool/vec2-4/mat2-4/sampler2D（贴图路径相对场景文件）。复杂 3D 资产可用 Blender/脚本导出 .glb，也可用 scene3d 的 mesh/instances 原语直接生成几何。',
                parameters: { type: 'object', properties: {
                        name: { type: 'string', description: '着色器名，生成 kebab 文件名 <slug>.vert.glsl / <slug>.frag.glsl；建议英文/pinyin' },
                        vertexSource: { type: 'string', description: '顶点着色器 GLSL 源码（与 vertex 二选一）' },
                        fragmentSource: { type: 'string', description: '片元着色器 GLSL 源码（与 fragment 二选一）' },
                        vertex: { type: 'string', description: '已有的顶点着色器文件（工作区相对路径，与 vertexSource 二选一）；会复制到 .3d/shaders/<slug>.vert.glsl' },
                        fragment: { type: 'string', description: '已有的片元着色器文件（工作区相对路径，与 fragmentSource 二选一）；会复制到 .3d/shaders/<slug>.frag.glsl' },
                        uniforms: { type: 'object',
                            description: '默认 uniform 值（键为 uniform 名）：number/boolean/string/array，或 { type, value, colorSpace? }；sampler2D 用贴图路径或 data: URL。会校验类型并写入返回片段',
                        }, description: { type: 'string', description: '一句话描述，写入 manifest' },
                        tags: { type: 'array', items: { type: 'string' }, description: '检索标签，最多 10 个' }, },
                    required: ['name'], }, }, { name: 'render_3d_preview',
                description: '把 .3d 场景或 glb/gltf/obj/stl 模型渲染成 PNG（无头浏览器 + three.js），返回三角面、包围盒、像素覆盖率与耗时，用于自检构图。场景带 animation 时可用 time 定格任意时刻。',
                parameters: { type: 'object', properties: {
                        path: { type: 'string', description: '工作区相对路径（.scene3d.json 或模型文件）' },
                        width: { type: 'number', description: '宽度，默认 1280，范围 64-4096' },
                        height: { type: 'number', description: '高度，默认 720，范围 64-4096' },
                        output: { type: 'string', description: 'PNG 输出路径，默认 .3d/renders/<slug>.png' },
                        background: { type: 'string', description: '覆盖背景色，如 #0b0d12' },
                        time: { type: 'number', description: '定格时间点（秒），用于检查动画某一帧；默认 0' }, }, required: ['path'], }, }, {
                name: 'render_3d_animation',
                description: '把场景的动画导出为动画。纯视频（frames=false, apng=false）走 WebCodecs 快速通道：浏览器内 H.264 分段并行编码，ffmpeg 只做无损封装与音轨混流，4K 可提速约 10 倍且不落 PNG。默认路径导出逐帧 PNG（确定性，每帧由 setTime 计算）+ APNG（零依赖、浏览器可直接播放），装了 ffmpeg 还会合成带音轨的 MP4/WebM。场景含 shots[] 时走多镜头：按镜头分段出帧、xfade 转场、烧录 subtitles[] 字幕（另存 subtitles.srt）。音轨来自 scene.audio（显式 cues + bed 配乐，bed 支持 music|pad|hum|noise，默认 music），缺省时按时间轴自动推导音效提示（需要配乐请显式加 "bed": "music"）；MP4 混 AAC、WebM 混 Opus，同时保留 animation.wav。返回帧数、覆盖率区间、音轨峰值/RMS 与体积。',
                parameters: { type: 'object', properties: {
                        path: { type: 'string', description: '工作区相对路径（.scene3d.json，需含 animation 或对象 animate 预设）' },
                        width: { type: 'number', description: '宽度，默认 960，范围 64-4096' },
                        height: { type: 'number', description: '高度，默认 540，范围 64-4096' },
                        fps: { type: 'number', description: '帧率，默认取场景 animation.fps（30），上限 60' },
                        from: { type: 'number', description: '起始秒，默认 0' },
                        to: { type: 'number', description: '结束秒，默认 animation.duration（最长 600s）' },
                        frames: { type: 'boolean', description: '是否导出 PNG 序列，默认 true。仅需 MP4 时设 false 启用 WebCodecs 快速视频通道（跳过 PNG 落盘，4K 动画约 10 倍提速）' },
                        apng: { type: 'boolean', description: '是否封装 APNG，默认 true（零依赖，可无限循环播放；APNG 不带音轨）。纯视频导出请设 false' },
                        video: { type: 'boolean', description: '是否生成 MP4/WebM，默认 true；frames=false 时优先 WebCodecs H.264 快速通道，需要本机 ffmpeg 做无损封装与混音' },
                        audio: { type: 'boolean', description: '是否生成音轨，默认 true：有 scene.audio 用配置，否则按时间轴自动推导；false 导出无声视频' },
                        sampleRate: { type: 'number', description: '音轨采样率，默认取 audio.sampleRate（44100），范围 8000-96000' },
                        bitrate: { type: 'number', description: 'WebCodecs 视频码率（bps），默认按分辨率×帧率自动（1080p≈5Mbps、4K≈13Mbps），范围 0.5M-80M' },
                        encoders: { type: 'number', description: 'WebCodecs 并行编码器数量，默认长片 4 段、短片 2 段，范围 1-4' },
                        format: { type: 'string', enum: ['auto', 'mp4', 'webm', 'apng'], description: '视频容器偏好，默认 auto（先 mp4 再 webm）；webm 需 frames=true 走旧编码链' },
                        output: { type: 'string', description: '输出目录，默认 .3d/renders/<slug>/' }, }, required: ['path'],
                }, }, { name: 'render_3d_keyframes',
                description: '抽取场景关键帧缩略图（PNG）供画面质检：按时间轴均匀取 count 个时刻；含 shots[] 时每个镜头取中点并套用镜头相机。返回每帧路径、覆盖率与平均亮度，随后应逐张调用 view_image 检查主体是否在画面内、曝光与构图是否达标。',
                parameters: { type: 'object', properties: {
                        path: { type: 'string', description: '工作区相对路径（.scene3d.json）' },
                        count: { type: 'number', description: '关键帧数量，默认 4，范围 1-12；无时间轴时固定 1 张' },
                        width: { type: 'number', description: '宽度，默认 640，范围 64-4096' },
                        height: { type: 'number', description: '高度，默认 360，范围 64-4096' },
                        output: { type: 'string', description: '输出目录，默认 .3d/renders/<slug>/keyframes/' }, },
                    required: ['path'], }, }, { name: 'render_3d_audio',
                description: '把场景 audio 配置（cue 音效 + bed 背景配乐/环境音，bed 支持 music|pad|hum|noise，默认 music 为程序化和声进行的立体声氛围配乐）单独渲染成音轨：默认 WAV（纯 TS 合成、零依赖、可复现），format=mp3 用本机 ffmpeg 转码。返回时长、cue 数、峰值/RMS 与削波数，用于先试听、配字幕或与外录画面合成；APNG 不能带音轨。',
                parameters: { type: 'object', properties: {
                        path: { type: 'string', description: '工作区相对路径（.scene3d.json）' },
                        output: { type: 'string', description: '输出路径，默认 .3d/renders/<slug>/audio.wav' },
                        format: { type: 'string', enum: ['wav', 'mp3'], description: '输出格式，默认 wav；mp3 需要 ffmpeg，缺失时保留 WAV' },
                        from: { type: 'number', description: '起始秒，默认 0' },
                        to: { type: 'number', description: '结束秒，默认 animation.duration' },
                        auto: { type: 'boolean', description: '无 audio.cues 时按时间轴自动生成音效，默认 false' },
                        sampleRate: { type: 'number', description: '采样率，默认取 audio.sampleRate（44100）' }, },
                    required: ['path'], }, }, { name: 'inspect_3d_asset',
                description: '解析 3D 资产结构：glb/gltf 的节点/网格/三角面/材质/动画/世界包围盒；obj/stl 的顶点面数；scene3d 的校验与引用检查；glsl 的阶段/uniform/varying/静态问题。导入模型或写着色器后先调用。',
                parameters: { type: 'object', properties: { path: { type: 'string', description: '工作区相对路径' }, },
                    required: ['path'], }, }, { name: 'check_3d_asset',
                description: '3D 资产静态编译检查（不渲染）：scene3d 规范/引用/光照/相机/文字屏幕可见性（重叠·遮挡·文字压在实体几何上·出屏·裁字）、material.shader 的 GLSL 源码/uniform 类型/varying/贴图引用，独立 .glsl 文件，GLB/glTF 缓冲与索引越界、节点环、动画/蒙皮、POSITION 包围盒一致性，OBJ 面索引，STL 退化面，贴图尺寸，manifest 一致性；支持目录批量体检与 strict 抛错门禁。写文件/导入模型后与交付前必调用。注意：标签压在球体/柱体/锥体等实体几何表面属于不可接受版式，会按 SCENE3D_TEXT_OVERLAPS_GEOMETRY（ERROR）拦截，请把文字抬到物体上方留间隙或移到侧面。',
                parameters: { type: 'object', properties: {
                        path: { type: 'string', description: '工作区相对路径：文件（含 .3d/manifest.json、.glsl）或目录（如 .3d）' },
                        content: { type: 'string', description: '写入前的文本内容预检（scene3d/gltf/obj/glsl）；提供时以 content 为准' },
                        format: { type: 'string', enum: ['scene3d', 'gltf', 'obj', 'glsl'], description: 'content 的格式；缺省按 path 推断，默认 scene3d' },
                        stage: { type: 'string', enum: ['vertex', 'fragment'], description: 'format=glsl 且文件名没有 .vert/.frag 标记时的阶段' },
                        deep: { type: 'boolean', description: '是否做数据级校验（索引范围/顶点包围盒/法线/时间轴/哈希），默认 true' },
                        strict: { type: 'boolean', description: '严格门禁：发现 error 级问题时直接抛错（供 workflow 步骤阻断后续渲染），默认 false 只返回报告' },
                        maxIssues: { type: 'number', description: '最多返回条数，默认 30' }, }, required: [], }, }, {
                name: 'list_3d_assets', description: '查询 .3d/manifest.json 资产清单，可按 kind/tag/关键字过滤；文件缺失会标注 missing。',
                parameters: { type: 'object', properties: {
                        kind: { type: 'string', enum: ['scene', 'model', 'texture', 'shader'], description: '资产类型' },
                        tag: { type: 'string', description: '按标签精确过滤' },
                        query: { type: 'string', description: '在 id/name/description/path/tags 中模糊搜索' },
                        limit: { type: 'number', description: '最多返回条数，默认 50' }, }, required: [], }, }, {
                name: 'register_3d_asset',
                description: '登记/导入 3D 资产到 .3d（模型→models、贴图→textures、场景→scenes、着色器→shaders），计算哈希/三角面/包围盒/着色器统计并写入 manifest；同名不同内容自动加 -vNN。',
                parameters: { type: 'object', properties: { path: { type: 'string', description: '已有文件的工作区相对路径' },
                        name: { type: 'string', description: '资产名（生成 slug）；默认取文件名' },
                        description: { type: 'string', description: '一句话描述' },
                        tags: { type: 'array', items: { type: 'string' }, description: '检索标签，最多 10 个' },
                        copy: { type: 'boolean', description: '是否复制进 .3d 规范目录，默认 true；已在 .3d 内则原地登记' }, },
                    required: ['path'], }, },];
    }
}
