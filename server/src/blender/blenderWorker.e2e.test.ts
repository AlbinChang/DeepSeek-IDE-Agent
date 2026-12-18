/**
 * 真实 bpy 冒烟：Agent 工具 → BlenderProcessClient → 构建出的 blenderWorker.cjs → venv Python（bpy）。
 * 任何一环缺失（venv 未建、esbuild 不可用、构建失败）都整体 skip，而不是失败。
 */
import { afterAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BlenderProcessClient, resolveBlenderPython, type BlenderProcessClientOptions, } from '@/blender/BlenderProcessClient.js';
import { BLENDER_ERROR_CODES, BlenderToolError } from '@/blender/blenderProtocol.js';
import { BlenderTools } from '@/tools/BlenderTools.js';
const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(here, '..', '..');
const PROJECT_ROOT = path.resolve(SERVER_ROOT, '..');
const python = resolveBlenderPython();
const buildScript = path.join(PROJECT_ROOT, 'electron', 'scripts', 'build-blender-worker.ts');
const tsxCli = path.join(PROJECT_ROOT, 'electron', 'node_modules', 'tsx', 'dist', 'cli.mjs');
const workerEntry = path.join(PROJECT_ROOT, 'electron', 'dist', 'workers', 'blenderWorker.cjs');
const workerScript = path.join(SERVER_ROOT, 'src', 'blender', 'bpy_worker.py');
let built = false;
let buildError = '';
if (python && existsSync(buildScript) && existsSync(tsxCli)) { try {
        await execFileAsync(process.execPath, [tsxCli, buildScript], { cwd: PROJECT_ROOT, timeout: 120000 });
        built = existsSync(workerEntry);
    } catch (error) { buildError = (error as Error)?.message || String(error);
    }
}
if (python && !built) {
    console.warn(`[blender e2e] worker 构建失败，冒烟测试整体 skip：${buildError}`);
}
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-worker-e2e-'));
const workDir = path.join(root, 'workspace');
const fakeBpyDir = path.join(root, 'fake-bpy');
await fs.mkdir(workDir, { recursive: true });
await fs.mkdir(fakeBpyDir, { recursive: true });
await fs.writeFile(path.join(fakeBpyDir, 'bpy.py'), 'raise ImportError("simulated missing bpy")\n', 'utf8');
const clients: BlenderProcessClient[] = [];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function createClient(overrides: Partial<BlenderProcessClientOptions> = {}): BlenderProcessClient {
    const client = new BlenderProcessClient({ entryPath: workerEntry, pythonPath: python!, scriptPath: workerScript,
        workDir, idleTimeoutMs: 0, readyTimeoutMs: 30000, ...overrides, });
    clients.push(client);
    return client;
}
async function expectToolError(promise: Promise<unknown>, code: string): Promise<BlenderToolError> { try {
        await promise;
    } catch (error) { expect(error).toBeInstanceOf(BlenderToolError);
        expect((error as BlenderToolError).code).toBe(code);
        return error as BlenderToolError;
    }
    throw new Error(`expected rejection with ${code}`);
}
afterAll(async () => { await Promise.all(clients.splice(0).map((client) => client.shutdown().catch(() => undefined)));
    BlenderProcessClient.resetInstance();
});
describe.skipIf(!python || !built)('blenderWorker + bpy（真实冒烟）', () => { const client = createClient();
    it('reports bpy capabilities', async () => { const info = await client.info({ timeoutMs: 60000 });
        expect(info.bpyVersion).toMatch(/^5\.2\.2/);
        expect(info.cyclesAvailable).toBe(true);
        expect(info.eeveeAvailable).toBe(true);
        expect(info.gltfExporterAvailable).toBe(true);
        expect(info.device).toBe('CPU');
        expect(info.headlessGpu).toBeNull();
        expect(info.eeveeRenderable).toBeNull();
        expect(info.gpu.probed).toBe(false);
        expect(info.pythonVersion).toMatch(/^3\.13\./);
    }, 60000);
    it('runs python inside bpy and keeps the scene for later calls', async () => {
        const result = await client.runPython(['import bpy', 'for obj in list(bpy.data.objects):',
            '    bpy.data.objects.remove(obj, do_unlink=True)', 'bpy.ops.mesh.primitive_cube_add(size=2)',
            'print("cube created")', 'result = bpy.context.object.name',].join('\n'), { timeoutMs: 60000 });
        expect(result.stdout).toContain('cube created');
        // returnValue 是 repr 摘要，字符串会带引号。
        expect(result.returnValue).toBe("'Cube'");
        expect(result.objectNames).toEqual(['Cube (MESH)']);
        expect(result.objects).toBe(1);
    }, 60000);
    it('renders the built scene with Cycles CPU', async () => {
        const output = path.join(workDir, 'renders', 'smoke.png');
        const result = await client.render({ outputPath: output, width: 64, height: 64, samples: 1 }, { timeoutMs: 120000 });
        expect(result.engine).toBe('CYCLES');
        expect(result.device).toBe('CPU');
        expect(result.width).toBe(64);
        expect(result.height).toBe(64);
        expect(result.samples).toBe(1);
        expect(result.bytes).toBeGreaterThan(0);
        const buffer = await fs.readFile(output);
        expect(buffer.length).toBe(result.bytes);
        expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    }, 120000);
    it('exports glb with triangle count and bounds', async () => {
        const output = path.join(workDir, 'exports', 'smoke.glb');
        const result = await client.exportGlb({ outputPath: output }, { timeoutMs: 60000 });
        expect(result.bytes).toBeGreaterThan(0);
        expect(result.triangles).toBe(12);
        expect(result.meshes).toBe(1);
        expect(result.bbox.min).toEqual([-1, -1, -1]);
        expect(result.bbox.max).toEqual([1, 1, 1]);
        const header = await fs.readFile(output);
        expect(header.length).toBe(result.bytes);
        expect(header.subarray(0, 4).toString('ascii')).toBe('glTF');
    }, 60000);
    it('builds a scene from a JSON description and renders it', async () => {
        const output = path.join(workDir, 'renders', 'described.png');
        const result = await client.render({ outputPath: output, width: 32, height: 32, samples: 1, scene: { objects: [
                    { type: 'cube', color: [0.2, 0.5, 0.9] }, { type: 'sphere', location: [1.5, 0, 0], roughness: 0.2 },
                ], lights: [{ type: 'sun', energy: 3 }], }, camera: { location: [4, -4, 3], target: [0.5, 0, 0] },
        }, { timeoutMs: 120000 });
        expect(result.objects).toBe(4); // 两个网格 + 一盏灯 + 自动创建的相机
        expect(result.width).toBe(32);
        expect(result.bytes).toBeGreaterThan(0);
        expect(existsSync(output)).toBe(true);
    }, 120000);
    it('renders a selected animation frame with denoise / motion blur / color management', async () => {
        await client.runPython([
            'import bpy, mathutils',
            'for obj in list(bpy.data.objects): bpy.data.objects.remove(obj, do_unlink=True)',
            'bpy.ops.mesh.primitive_uv_sphere_add(radius=0.4, location=(-0.8, 0, 0))',
            'body = bpy.context.object; body.name = "Hero"',
            'body.keyframe_insert("location", frame=1)',
            'body.location = (0.8, 0, 0)',
            'body.keyframe_insert("location", frame=5)',
            'bpy.ops.mesh.primitive_plane_add(size=6, location=(0, 0, -0.41))',
            'bpy.ops.object.light_add(type="AREA", location=(0, -2, 2)); bpy.context.object.data.energy = 300',
            'bpy.ops.object.camera_add(location=(0, -4, 1.2)); cam = bpy.context.object; bpy.context.scene.camera = cam',
            'cam.rotation_euler = (mathutils.Vector((0, 0, 0)) - cam.location).to_track_quat("-Z", "Y").to_euler()',
            'scene = bpy.context.scene; scene.frame_start = 1; scene.frame_end = 5; scene.render.fps = 24',
            'result = "hero-animated"',
        ].join('\n'), { timeoutMs: 60000 });
        const output = path.join(workDir, 'renders', 'hero-f3.png');
        const result = await client.render({ outputPath: output, width: 64, height: 64, samples: 4, frame: 3,
            denoise: true, adaptive: true, adaptiveThreshold: 0.05, motionBlur: true, motionBlurShutter: 0.5,
            exposure: 0.2, viewTransform: 'AgX', look: 'AgX - Medium High Contrast', persistentData: true,
        }, { timeoutMs: 120000 });
        expect(result).toMatchObject({ frame: 3, denoised: true, adaptive: true, motionBlur: true,
            viewTransform: 'AgX', look: 'AgX - Medium High Contrast', width: 64, height: 64 });
        expect(result.exposure).toBeCloseTo(0.2, 5);
        expect(result.bytes).toBeGreaterThan(0);
        const buffer = await fs.readFile(output);
        expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
        const invalid = await expectToolError(client.render({ outputPath: output, width: 16, height: 16, samples: 1,
            viewTransform: 'Not-A-Transform', }, { timeoutMs: 30000 }), BLENDER_ERROR_CODES.invalidRequest);
        expect(invalid.message).toContain('viewTransform');
    }, 180000);
    it('renders a PNG animation sequence with frameStep, motion blur and timing stats', async () => {
        const outputDir = path.join(workDir, 'renders', 'hero-anim');
        const result = await client.renderAnimation({ outputDir, width: 64, height: 64, samples: 2,
            frameStart: 1, frameEnd: 5, frameStep: 2, fps: 12, denoise: true, adaptive: true, motionBlur: true,
            persistentData: true, }, { timeoutMs: 180000 });
        expect(result).toMatchObject({ frameStart: 1, frameEnd: 5, frameStep: 2, frames: 3, fps: 12,
            engine: 'CYCLES', denoise: true, adaptive: true, motionBlur: true, width: 64, height: 64 });
        expect(result.durationSec).toBeCloseTo(5 / 12, 3);
        expect(result.avgFrameMs).toBeGreaterThan(0);
        expect(result.framePattern).toContain('frame-');
        expect(result.firstFrame).toBe('renders/hero-anim/frame-0001.png');
        expect(result.lastFrame).toBe('renders/hero-anim/frame-0005.png');
        const files = [1, 3, 5].map((frame) => path.join(outputDir, `frame-000${frame}.png`));
        const buffers = await Promise.all(files.map((file) => fs.readFile(file)));
        for (const buffer of buffers) {
            expect(buffer.length).toBeGreaterThan(0);
            expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
        }
        // 第 1 帧与第 5 帧角色位置不同，渲染结果必须不同（证明关键帧动画生效）。
        expect(buffers[0].equals(buffers[2])).toBe(false);
        await expect(fs.stat(path.join(outputDir, 'frame-0002.png'))).rejects.toThrow();
        const invalid = await expectToolError(client.renderAnimation({ outputDir, frameStart: 5, frameEnd: 1 },
            { timeoutMs: 30000 }), BLENDER_ERROR_CODES.invalidRequest);
        expect(invalid.message).toContain('frameEnd');
    }, 240000);
    it('exports a rigged morph humanoid GLB with animations and re-imports it', async () => {
        await client.runPython([
            'import bpy',
            'for obj in list(bpy.data.objects): bpy.data.objects.remove(obj, do_unlink=True)',
            'mesh = bpy.data.meshes.new("HumanMesh")',
            'verts = [(-0.5,-0.5,0),(0.5,-0.5,0),(0.5,0.5,0),(-0.5,0.5,0),(-0.5,-0.5,1),(0.5,-0.5,1),(0.5,0.5,1),(-0.5,0.5,1)]',
            'faces = [(0,1,2,3),(4,7,6,5),(0,4,5,1),(1,5,6,2),(2,6,7,3),(3,7,4,0)]',
            'mesh.from_pydata(verts, [], faces); mesh.update()',
            'body = bpy.data.objects.new("Human", mesh); bpy.context.scene.collection.objects.link(body)',
            'body.shape_key_add(name="Basis"); smile = body.shape_key_add(name="Smile")',
            'for index, point in enumerate(smile.data): point.co.z += 0.2 if index >= 4 else 0.0',
            'body.active_shape_key_index = 1; smile = body.data.shape_keys.key_blocks["Smile"]',
            'bpy.context.view_layer.objects.active = body; bpy.context.scene.frame_set(1)',
            'smile.value = 0.0; smile.keyframe_insert("value", frame=1)',
            'smile.value = 1.0; smile.keyframe_insert("value", frame=8)',
            'arm = bpy.data.armatures.new("HumanRig"); rig = bpy.data.objects.new("Rig", arm)',
            'bpy.context.scene.collection.objects.link(rig); bpy.context.view_layer.objects.active = rig',
            'bpy.ops.object.mode_set(mode="EDIT"); bone = arm.edit_bones.new("root"); bone.head = (0,0,0); bone.tail = (0,0,1)',
            'bpy.ops.object.mode_set(mode="OBJECT")',
            'body.parent = rig; mod = body.modifiers.new("Armature", "ARMATURE"); mod.object = rig',
            'group = body.vertex_groups.new(name="root"); group.add(list(range(8)), 1.0, "REPLACE")',
            'bpy.context.view_layer.objects.active = rig; rig.pose.bones["root"].rotation_mode = "XYZ"',
            'rig.pose.bones["root"].rotation_euler = (0,0,0); rig.pose.bones["root"].keyframe_insert("rotation_euler", frame=1)',
            'rig.pose.bones["root"].rotation_euler = (0.4,0,0); rig.pose.bones["root"].keyframe_insert("rotation_euler", frame=8)',
            'scene = bpy.context.scene; scene.frame_start = 1; scene.frame_end = 8',
            'result = "human-rigged"',
        ].join('\n'), { timeoutMs: 60000 });
        const exportedPath = path.join(workDir, 'exports', 'human.glb');
        const exported = await client.exportGlb({ outputPath: exportedPath, animations: true, skins: true, morph: true,
            frameRange: true, frameStart: 1, frameEnd: 8, forceSampling: true, }, { timeoutMs: 60000 });
        expect(exported.animations).toBeGreaterThanOrEqual(1);
        expect(exported.skins).toBeGreaterThanOrEqual(1);
        expect(exported.morphTargets).toBe(true);
        expect(exported.triangles).toBeGreaterThan(0);
        expect(exported.bytes).toBeGreaterThan(0);
        const header = await fs.readFile(exportedPath);
        expect(header.subarray(0, 4).toString('ascii')).toBe('glTF');
        await client.runPython('import bpy\nfor obj in list(bpy.data.objects): bpy.data.objects.remove(obj, do_unlink=True)\nbpy.data.orphans_purge(do_recursive=True)\nresult = len(bpy.data.objects)',
            { timeoutMs: 30000 });
        const imported = await client.importAsset({ path: exportedPath, format: 'gltf', name: 'Hero',
            location: [0, 0, 1], rotation: [0, 0, 0], scale: [1.2, 1.2, 1.2], }, { timeoutMs: 60000 });
        expect(imported).toMatchObject({ format: 'gltf', root: 'Hero', hasSkin: true, hasMorph: true });
        expect(imported.meshes).toBeGreaterThanOrEqual(1);
        expect(imported.armatures).toBeGreaterThanOrEqual(1);
        expect(imported.actions.length).toBeGreaterThanOrEqual(1);
        expect(imported.triangles).toBeGreaterThanOrEqual(12);
        expect(imported.objects).toBeGreaterThanOrEqual(3);
        expect(imported.bbox.max[2]).toBeGreaterThan(0.5);
    }, 180000);
    it('runs the documented realistic human recipe from 3d-asset skill, renders frames and exports rigged GLB', async () => {
        const skillPath = path.join(SERVER_ROOT, 'src', 'config', 'skills', '3d-asset', 'SKILL.md');
        const skill = await fs.readFile(skillPath, 'utf8');
        const match = /<!-- human-recipe:start -->\s*```python\r?\n([\s\S]*?)```\s*<!-- human-recipe:end -->/.exec(skill);
        expect(match, '3d-asset SKILL.md 缺少 human-recipe 代码块').toBeTruthy();
        const built = await client.runPython(match![1], { timeoutMs: 120000 });
        expect(built.returnValue).toContain("'bones': 17");
        expect(built.returnValue).toContain("'action': 'Idle_Wave'");
        expect(built.returnValue).toContain("'has_smile': True");
        const frame1 = path.join(workDir, 'renders', 'human', 'f001.png');
        const frame26 = path.join(workDir, 'renders', 'human', 'f026.png');
        const first = await client.render({ outputPath: frame1, width: 96, height: 128, samples: 2, frame: 1,
            denoise: true, adaptive: true, motionBlur: false, }, { timeoutMs: 120000 });
        const middle = await client.render({ outputPath: frame26, width: 96, height: 128, samples: 2, frame: 26,
            denoise: true, adaptive: true, motionBlur: false, }, { timeoutMs: 120000 });
        expect(first).toMatchObject({ frame: 1, denoised: true, width: 96, height: 128 });
        expect(middle).toMatchObject({ frame: 26, denoised: true, width: 96, height: 128 });
        expect(first.bytes).toBeGreaterThan(1000);
        expect(middle.bytes).toBeGreaterThan(1000);
        const [png1, png26] = await Promise.all([fs.readFile(frame1), fs.readFile(frame26)]);
        expect(png1.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
        expect(png1.equals(png26)).toBe(false);
        const outputDir = path.join(workDir, 'renders', 'human-anim');
        const animation = await client.renderAnimation({ outputDir, width: 96, height: 128, samples: 2,
            frameStart: 1, frameEnd: 13, frameStep: 12, fps: 24, denoise: true, adaptive: true, motionBlur: true,
            persistentData: true, }, { timeoutMs: 180000 });
        expect(animation).toMatchObject({ frames: 2, motionBlur: true, denoise: true, adaptive: true });
        expect(animation.avgFrameMs).toBeGreaterThan(0);
        const frameName = (frame: number) => `frame-${String(frame).padStart(4, '0')}.png`;
        const [anim1, anim13] = await Promise.all([1, 13].map((frame) => fs.readFile(path.join(outputDir, frameName(frame)))));
        expect(anim1.equals(anim13)).toBe(false);
        const exportedPath = path.join(workDir, 'exports', 'human-skill.glb');
        const exported = await client.exportGlb({ outputPath: exportedPath, animations: true, skins: true, morph: true,
            frameRange: true, frameStart: 1, frameEnd: 48, }, { timeoutMs: 120000 });
        expect(exported.animations).toBeGreaterThanOrEqual(1);
        expect(exported.skins).toBeGreaterThanOrEqual(1);
        expect(exported.morphTargets).toBe(true);
        expect(exported.triangles).toBeGreaterThan(1000);
        expect(exported.bytes).toBeGreaterThan(10000);
    }, 300000);
    it('blocks network, subprocess creation and writes outside the work dir', async () => {
        const network = await expectToolError(client.runPython('import socket\nsocket.socket().connect(("127.0.0.1", 80))', { timeoutMs: 30000 }), BLENDER_ERROR_CODES.sandboxViolation);
        expect(network.message).toContain('禁止网络访问');
        const subprocess = await expectToolError(client.runPython('import subprocess\nsubprocess.run(["cmd", "/c", "echo hi"])', { timeoutMs: 30000 }), BLENDER_ERROR_CODES.sandboxViolation);
        expect(subprocess.message).toContain('禁止创建子进程');
        const outside = path.join(os.tmpdir(), 'blender-e2e-outside.txt');
        await expectToolError(client.runPython(`open(${JSON.stringify(outside)}, "w").write("x")`, { timeoutMs: 30000 }), BLENDER_ERROR_CODES.sandboxViolation);
        expect(existsSync(outside)).toBe(false);
        const inside = await client.runPython('open("inside.txt", "w").write("ok")\nresult = open("inside.txt").read()', { timeoutMs: 30000 });
        expect(inside.returnValue).toBe("'ok'");
        expect(existsSync(path.join(workDir, 'inside.txt'))).toBe(true);
    }, 120000);
    it('returns structured python errors with a traceback', async () => {
        const error = await expectToolError(client.runPython('raise ValueError("boom")', { timeoutMs: 30000 }), BLENDER_ERROR_CODES.error);
        expect(error.message).toBe('ValueError: boom');
        expect(error.detail).toContain('Traceback');
        const invalid = await expectToolError(client.runPython('   ', { timeoutMs: 30000 }), BLENDER_ERROR_CODES.invalidRequest);
        expect(invalid.message).toContain('code');
    }, 60000);
    it('rejects output paths outside the work dir', async () => {
        await expectToolError(client.render({ outputPath: '../outside.png', width: 8, height: 8, samples: 1 }, { timeoutMs: 30000 }), BLENDER_ERROR_CODES.pathOutsideWorkDir);
        await expectToolError(client.exportGlb({ outputPath: path.join(os.tmpdir(), 'blender-e2e-outside.glb') }, { timeoutMs: 30000 }), BLENDER_ERROR_CODES.pathOutsideWorkDir);
        expect(existsSync(path.join(root, 'outside.png'))).toBe(false);
    }, 60000);
    it('times out a stuck script, kills python and recovers on the next call', async () => {
        const stuck = createClient();
        const startedAt = Date.now();
        await expectToolError(stuck.runPython('while True:\n    pass\n', { timeoutMs: 1500 }), BLENDER_ERROR_CODES.timeout);
        expect(Date.now() - startedAt).toBeLessThan(10000);
        const info = await stuck.info({ timeoutMs: 60000 });
        expect(info.bpyVersion).toMatch(/^5\.2\.2/);
        expect(stuck.currentPid()).toBeGreaterThan(0);
    }, 90000);
    it('returns BLENDER_UNAVAILABLE (not a crash) when bpy cannot be imported', async () => {
        const broken = createClient({ env: { PYTHONPATH: fakeBpyDir } });
        const first = await expectToolError(broken.info({ timeoutMs: 30000 }), BLENDER_ERROR_CODES.unavailable);
        expect(first.detail).toContain('IMPORT_BPY_FAILED');
        // 冷却期内不反复拉起 Python，直接回放同一个结构化错误。
        const second = await expectToolError(broken.info({ timeoutMs: 30000 }), BLENDER_ERROR_CODES.unavailable);
        expect(second.message).toBe(first.message);
    }, 60000);
    it('exposes tools that return structured results and never throw', async () => {
        const previousPythonPath = process.env.PYTHONPATH;
        process.env.BLENDER_WORKER_ENTRY = workerEntry;
        process.env.BLENDER_PYTHON = python!;
        process.env.BLENDER_WORKER_IDLE_TIMEOUT_MS = '0';
        BlenderProcessClient.resetInstance();
        try { const tools = new Map(BlenderTools.getDefinitions().map((definition) => [definition.name, definition]));
            expect([...tools.keys()]).toEqual([
                'get_blender_info', 'run_blender_python', 'render_blender_scene', 'render_blender_animation',
                'import_blender_asset', 'export_blender_glb', ]);
            const info = await tools.get('get_blender_info')!.execute({}, { workspaceRoot: workDir });
            expect(info.ok).toBe(true);
            expect(info.bpyVersion).toMatch(/^5\.2\.2/);
            const rendered = await tools.get('render_blender_scene')!.execute({
                output: 'renders/tool.png', width: 64, height: 64, samples: 1, scene: { objects: [{ type: 'cube' }] },
            }, { workspaceRoot: workDir });
            expect(rendered.ok).toBe(true);
            expect(rendered.relativePath).toBe('renders/tool.png');
            expect(rendered.bytes).toBeGreaterThan(0);
            expect(existsSync(path.join(workDir, 'renders', 'tool.png'))).toBe(true);
            const exported = await tools.get('export_blender_glb')!.execute({ output: 'exports/tool.glb' }, { workspaceRoot: workDir });
            expect(exported.ok).toBe(true);
            expect(exported.triangles).toBe(12);
            expect(existsSync(path.join(workDir, 'exports', 'tool.glb'))).toBe(true);
            const scripted = await tools.get('run_blender_python')!.execute({ code: 'result = 6 * 7' }, { workspaceRoot: workDir });
            expect(scripted.ok).toBe(true);
            expect(scripted.returnValue).toBe('42');
            const outside = await tools.get('render_blender_scene')!.execute({ output: '../escape.png' }, { workspaceRoot: workDir });
            expect(outside).toMatchObject({ ok: false, error: { code: BLENDER_ERROR_CODES.pathOutsideWorkDir } });
            const missingRoot = await tools.get('get_blender_info')!.execute({}, {});
            expect(missingRoot).toMatchObject({ ok: false, error: { code: BLENDER_ERROR_CODES.invalidRequest } });
            const badArgs = await tools.get('render_blender_scene')!.execute({ width: 64 }, { workspaceRoot: workDir });
            expect(badArgs).toMatchObject({ ok: false, error: { code: BLENDER_ERROR_CODES.invalidRequest } });
            // bpy 缺失：工具返回结构化错误而不是抛异常。
            // 阶段 0 起 get_blender_info 默认只做静态探测（读 venv 元数据，看不见 PYTHONPATH 造成的 import 失败），
            // 因此这里显式请求运行态查询来覆盖原来的“bpy 坏掉”路径；断言保持不变。
            process.env.PYTHONPATH = fakeBpyDir;
            BlenderProcessClient.resetInstance();
            const unavailable = await tools.get('get_blender_info')!.execute({ runtime: true }, { workspaceRoot: workDir });
            expect(unavailable).toMatchObject({ ok: false, error: { code: BLENDER_ERROR_CODES.unavailable } });
        } finally { if (previousPythonPath === undefined)
                delete process.env.PYTHONPATH; else
                process.env.PYTHONPATH = previousPythonPath;
            BlenderProcessClient.resetInstance();
        }
    }, 180000);
    const gpuProbe = process.env.BLENDER_TEST_PROBE_GPU === '1' ? it : it.skip;
    gpuProbe('probes headless GPU on demand', async () => {
        const info = await client.info({ timeoutMs: 170000, probeGpu: true });
        expect(info.gpu.probed).toBe(true);
        expect(typeof info.headlessGpu).toBe('boolean');
        expect(typeof info.eeveeRenderable).toBe('boolean');
        expect(typeof info.gpu.probeSeconds).toBe('number');
        console.log('[blender e2e] GPU probe', JSON.stringify(info.gpu));
    }, 180000);
});
