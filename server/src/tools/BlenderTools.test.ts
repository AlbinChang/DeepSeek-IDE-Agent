import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlenderTools } from './BlenderTools.js';
import { BlenderProcessClient, resolveBlenderPython, resolveBlenderWorkerEntry } from '@/blender/BlenderProcessClient.js';
const HAS_BPY = resolveBlenderPython() !== null;
const HAS_WORKER = resolveBlenderWorkerEntry() !== null;
const forward = (value: string) => value.replace(/\\/g, '/');
const tool = (name: string) => { const def = BlenderTools.getDefinitions().find((entry) => entry.name === name);
    if (!def)
        throw new Error(`缺少工具定义：${name}`);
    return def;
};
describe('Blender 工具层', () => { let workspaceRoot = '';
    afterEach(async () => {
        vi.restoreAllMocks();
        // Python 进程的工作目录就是临时工作区：必须先等 worker 退出，否则 Windows 下 rm 会 EBUSY
        await BlenderProcessClient.getInstance().shutdown().catch(() => undefined);
        BlenderProcessClient.resetInstance();
        if (workspaceRoot) {
            await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
            workspaceRoot = '';
        }
    });
    it('注册 6 个工具，且都带 execute 与 normalizeArgs', () => { const definitions = BlenderTools.getDefinitions();
        expect(definitions.map((def) => def.name)).toEqual(['get_blender_info', 'run_blender_python',
            'render_blender_scene', 'render_blender_animation', 'import_blender_asset', 'export_blender_glb',]);
        for (const def of definitions) { expect(typeof def.execute).toBe('function');
            expect(typeof def.normalizeArgs).toBe('function');
            expect(Array.isArray(def.parameters.required)).toBe(true);
        }
    });
    it('render_blender_scene 透传 frame 与写实质量参数，并返回实际生效设置', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const outputPath = forward(path.join(workspaceRoot, 'renders', 'frame.png'));
        const renderSpy = vi.spyOn(BlenderProcessClient.prototype, 'render').mockResolvedValue({ outputPath,
            bytes: 123, width: 64, height: 64, samples: 16, engine: 'CYCLES', device: 'CPU', durationMs: 10,
            objects: 3, frame: 12, denoised: false, adaptive: true, motionBlur: true, viewTransform: 'AgX',
            look: 'AgX - Punchy', exposure: 0.5, });
        const result = await tool('render_blender_scene').execute({ output: 'renders/frame.png', width: 64, height: 64,
            samples: 16, frame: 12, denoise: false, adaptive: true, adaptiveThreshold: 0.02, motionBlur: true,
            motionBlurShutter: 0.4, exposure: 0.5, viewTransform: 'AgX', look: 'AgX - Punchy',
            persistentData: true, }, { workspaceRoot });
        expect(result).toMatchObject({ ok: true, frame: 12, denoised: false, motionBlur: true,
            viewTransform: 'AgX', exposure: 0.5, relativePath: 'renders/frame.png' });
        expect(renderSpy).toHaveBeenCalledWith(expect.objectContaining({ outputPath, width: 64, height: 64, samples: 16,
            frame: 12, denoise: false, adaptive: true, adaptiveThreshold: 0.02, motionBlur: true,
            motionBlurShutter: 0.4, exposure: 0.5, viewTransform: 'AgX', look: 'AgX - Punchy',
            persistentData: true, }), expect.objectContaining({ workDir: workspaceRoot }));
    });
    it('render_blender_animation 校验参数、透传请求并返回相对目录', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const renderSpy = vi.spyOn(BlenderProcessClient.prototype, 'renderAnimation');
        const badFrame = await tool('render_blender_animation').execute({ outputDir: 'renders/anim', frameStart: 1.5 },
            { workspaceRoot });
        expect(badFrame).toMatchObject({ ok: false, error: { code: 'BLENDER_INVALID_REQUEST' } });
        const badVideo = await tool('render_blender_animation').execute({ outputDir: 'renders/anim', videoFormat: 'gif' },
            { workspaceRoot });
        expect(badVideo).toMatchObject({ ok: false, error: { code: 'BLENDER_INVALID_REQUEST' } });
        const badCrf = await tool('render_blender_animation').execute({ outputDir: 'renders/anim', crf: 99 },
            { workspaceRoot });
        expect(badCrf).toMatchObject({ ok: false, error: { code: 'BLENDER_INVALID_REQUEST' } });
        const outside = await tool('render_blender_animation').execute({ outputDir: '../outside' }, { workspaceRoot });
        expect(outside).toMatchObject({ ok: false, error: { code: 'BLENDER_PATH_OUTSIDE_WORKDIR' } });
        expect(renderSpy).not.toHaveBeenCalled();
        const outputDir = forward(path.join(workspaceRoot, 'renders', 'anim'));
        renderSpy.mockResolvedValue({ outputDir, framePattern: 'frame-%04d.png', frameStart: 1, frameEnd: 3,
            frameStep: 1, fps: 12, frames: 3, width: 64, height: 64, samples: 8, engine: 'CYCLES', device: 'CPU',
            denoise: true, adaptive: true, motionBlur: true, durationSec: 0.25, durationMs: 300, avgFrameMs: 100,
            totalBytes: 300, firstFrame: 'renders/anim/frame-0001.png', lastFrame: 'renders/anim/frame-0003.png',
            frameFiles: ['renders/anim/frame-0001.png', 'renders/anim/frame-0003.png'], objects: 3,
            viewTransform: 'AgX', look: 'None', exposure: 0, });
        const result = await tool('render_blender_animation').execute({ outputDir: 'renders/anim', frameStart: 1,
            frameEnd: 3, fps: 12, width: 64, height: 64, samples: 8, videoFormat: 'none', motionBlur: true,
            denoise: true, adaptive: true, }, { workspaceRoot });
        expect(result).toMatchObject({ ok: true, relativeDir: 'renders/anim', frames: 3,
            firstFrame: 'renders/anim/frame-0001.png' });
        expect(renderSpy).toHaveBeenCalledWith(expect.objectContaining({ outputDir, frameStart: 1, frameEnd: 3,
            fps: 12, width: 64, height: 64, samples: 8, engine: 'CYCLES',
            motionBlur: true, denoise: true, adaptive: true, }), expect.objectContaining({ workDir: workspaceRoot }));
    });
    it('import_blender_asset 校验路径/格式并透传导入参数', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const importSpy = vi.spyOn(BlenderProcessClient.prototype, 'importAsset');
        const outside = await tool('import_blender_asset').execute({ path: '../outside.glb' }, { workspaceRoot });
        expect(outside).toMatchObject({ ok: false, error: { code: 'BLENDER_PATH_OUTSIDE_WORKDIR' } });
        const missing = await tool('import_blender_asset').execute({ path: 'models/missing.glb' }, { workspaceRoot });
        expect(missing).toMatchObject({ ok: false, error: { code: 'BLENDER_INVALID_REQUEST' } });
        await mkdir(path.join(workspaceRoot, 'models'), { recursive: true });
        await writeFile(path.join(workspaceRoot, 'models', 'hero.glb'), 'glTF');
        await writeFile(path.join(workspaceRoot, 'models', 'notes.txt'), 'x');
        const unsupported = await tool('import_blender_asset').execute({ path: 'models/notes.txt' }, { workspaceRoot });
        expect(unsupported).toMatchObject({ ok: false, error: { code: 'BLENDER_INVALID_REQUEST' } });
        expect(importSpy).not.toHaveBeenCalled();
        importSpy.mockResolvedValue({ path: 'models/hero.glb', format: 'gltf', objects: 3, objectNames: ['Hero (EMPTY)'],
            meshes: 1, armatures: 1, actions: ['Idle'], triangles: 12,
            hasSkin: true, hasMorph: true, bbox: { min: [0, 0, 0], max: [1, 1, 1] }, root: 'Hero', durationMs: 20, });
        const result = await tool('import_blender_asset').execute({ path: 'models/hero.glb', name: 'Hero',
            location: [1, 0, 0], scale: [2, 2, 2], }, { workspaceRoot });
        expect(result).toMatchObject({ ok: true, relativePath: 'models/hero.glb', hasSkin: true, hasMorph: true,
            triangles: 12 });
        expect(importSpy).toHaveBeenCalledWith(expect.objectContaining({ path: forward(path.join(workspaceRoot, 'models', 'hero.glb')),
            format: 'gltf', name: 'Hero', location: [1, 0, 0], scale: [2, 2, 2], }),
            expect.objectContaining({ workDir: workspaceRoot }));
    });
    it('export_blender_glb 把动画/蒙皮/形态键选项透传给客户端', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const outputPath = forward(path.join(workspaceRoot, 'exports', 'hero.glb'));
        const exportSpy = vi.spyOn(BlenderProcessClient.prototype, 'exportGlb').mockResolvedValue({ outputPath,
            bytes: 999, triangles: 12, meshes: 1, objects: 3, bbox: { min: [0, 0, 0], max: [1, 1, 1] },
            durationMs: 30, animations: 2, skins: 1, morphTargets: true, });
        const result = await tool('export_blender_glb').execute({ output: 'exports/hero.glb', animations: false,
            skins: true, morph: true, cameras: true, lights: false, yup: false, frameRange: true, frameStart: 1,
            frameEnd: 12, frameStep: 2, forceSampling: true, }, { workspaceRoot });
        expect(result).toMatchObject({ ok: true, animations: 2, skins: 1, morphTargets: true });
        expect(exportSpy).toHaveBeenCalledWith(expect.objectContaining({ outputPath, animations: false, skins: true,
            morph: true, cameras: true, lights: false, yup: false, frameRange: true, frameStart: 1, frameEnd: 12,
            frameStep: 2, forceSampling: true, }), expect.objectContaining({ workDir: workspaceRoot }));
    });
    it('normalizeArgs 丢弃模型误传的运行时身份参数', () => { const normalized = tool('get_blender_info').normalizeArgs!({
            workspaceRoot: 'x', sessionId: 'y', sessionDir: 'z', probeGpu: true, });
        expect(normalized).toEqual({ probeGpu: true });
    });
    it('缺少工作区根时返回结构化错误而不抛异常', async () => { const result = await tool('get_blender_info').execute({}, undefined);
        expect(result.ok).toBe(false);
        expect(result.error.code).toBe('BLENDER_INVALID_REQUEST');
    });
    it('render_blender_scene 拒绝工作区外的输出路径', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const result = await tool('render_blender_scene').execute({ output: '../outside.png' }, { workspaceRoot });
        expect(result.ok).toBe(false);
        expect(['BLENDER_PATH_OUTSIDE_WORKDIR', 'BLENDER_INVALID_REQUEST']).toContain(result.error.code);
    });
    it('run_blender_python 缺少 code 时返回结构化错误', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const result = await tool('run_blender_python').execute({}, { workspaceRoot });
        expect(result.ok).toBe(false);
        expect(result.error.code).toBe('BLENDER_INVALID_REQUEST');
    });
    it.skipIf(!HAS_BPY || !HAS_WORKER)('真实 bpy：info → run_python → render(定格/动画) → export/import_glb 全链路', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const info = await tool('get_blender_info').execute({}, { workspaceRoot });
        expect(info.ok).toBe(true);
        expect(JSON.stringify(info)).toMatch(/5\.\d+\.\d+/);
        const run = await tool('run_blender_python').execute({ code: 'import bpy\nresult = bpy.app.version_string' }, { workspaceRoot });
        expect(run.ok).toBe(true);
        // returnValue 是 Python 侧 JSON 序列化后的值（字符串会带引号），按版本号本身断言
        expect(String(run.returnValue)).toMatch(/5\.\d+\.\d+/);
        const render = await tool('render_blender_scene').execute({ output: 'renders/tool.png', width: 64, height: 64, samples: 4, scene: { objects: [{ type: 'cube' }] } }, { workspaceRoot });
        expect(render.ok).toBe(true);
        expect(Number(render.bytes)).toBeGreaterThan(0);
        const animate = await tool('run_blender_python').execute({ code: [
            'import bpy', 'cube = next(obj for obj in bpy.data.objects if obj.type == "MESH")', 'cube.name = "Hero"',
            'cube.location = (-1.0, 0.0, 0.0)', 'cube.keyframe_insert("location", frame=1)',
            'cube.location = (1.0, 0.0, 0.0)', 'cube.keyframe_insert("location", frame=3)',
            'bpy.context.scene.frame_start = 1', 'bpy.context.scene.frame_end = 3', 'result = cube.name',].join('\n'), }, { workspaceRoot });
        expect(animate).toMatchObject({ ok: true, returnValue: "'Hero'" });
        const framed = await tool('render_blender_scene').execute({ output: 'renders/frame2.png', width: 48, height: 48,
            samples: 2, frame: 2, denoise: true, adaptive: true, motionBlur: false, viewTransform: 'AgX', }, { workspaceRoot });
        expect(framed).toMatchObject({ ok: true, frame: 2, denoised: true, adaptive: true, viewTransform: 'AgX' });
        const animation = await tool('render_blender_animation').execute({ outputDir: 'renders/anim', width: 48, height: 48,
            samples: 1, frameStart: 1, frameEnd: 3, frameStep: 1, fps: 12, videoFormat: 'none', denoise: true,
            adaptive: true, motionBlur: true, }, { workspaceRoot });
        expect(animation.ok).toBe(true);
        expect(animation).toMatchObject({ frames: 3, fps: 12, engine: 'CYCLES', denoise: true, motionBlur: true });
        expect(Number(animation.totalBytes)).toBeGreaterThan(0);
        const frames = await Promise.all([1, 2, 3].map((frame) => readFile(path.join(workspaceRoot, 'renders', 'anim', `frame-000${frame}.png`))));
        expect(frames.every((buffer) => buffer.length > 0)).toBe(true);
        expect(frames[0].equals(frames[2])).toBe(false);
        const video = await tool('render_blender_animation').execute({ outputDir: 'renders/anim-video', width: 32,
            height: 32, samples: 1, frameStart: 1, frameEnd: 3, frameStep: 1, fps: 12, videoFormat: 'mp4', crf: 28,
            denoise: false, adaptive: false, motionBlur: false, }, { workspaceRoot });
        expect(video.ok).toBe(true);
        if (video.videoPath) {
            expect(video.relativeVideoPath).toBe('renders/anim-video/animation.mp4');
            expect(Number(video.videoBytes)).toBeGreaterThan(0);
            const mp4 = await readFile(path.join(workspaceRoot, 'renders', 'anim-video', 'animation.mp4'));
            expect(mp4.subarray(4, 8).toString('ascii')).toBe('ftyp');
        } else {
            expect(JSON.stringify(video.warnings)).toContain('ffmpeg');
        }
        const glb = await tool('export_blender_glb').execute({ output: 'exports/tool.glb', frameRange: true,
            frameStart: 1, frameEnd: 3, animations: true, skins: true, morph: true, }, { workspaceRoot });
        expect(glb).toMatchObject({ ok: true, animations: 1 });
        expect(Number(glb.bytes)).toBeGreaterThan(0);
        const imported = await tool('import_blender_asset').execute({ path: 'exports/tool.glb', name: 'HeroCopy',
            location: [2, 0, 0], scale: [1, 1, 1], }, { workspaceRoot });
        expect(imported).toMatchObject({ ok: true, relativePath: 'exports/tool.glb', root: 'HeroCopy' });
        expect(Number(imported.meshes)).toBeGreaterThanOrEqual(1);
        expect(Number(imported.triangles)).toBeGreaterThanOrEqual(12);
    }, 300000);
});
