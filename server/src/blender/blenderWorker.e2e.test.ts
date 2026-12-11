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
import {
    BlenderProcessClient,
    resolveBlenderPython,
    type BlenderProcessClientOptions,
} from '@/blender/BlenderProcessClient.js';
import { BLENDER_ERROR_CODES, BlenderToolError } from '@/blender/blenderProtocol.js';
import { BlenderTools } from '@/tools/BlenderTools.js';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(here, '..', '..');
const PROJECT_ROOT = path.resolve(SERVER_ROOT, '..');
const python = resolveBlenderPython();
const buildScript = path.join(PROJECT_ROOT, 'electron', 'scripts', 'build-blender-worker.mjs');
const workerEntry = path.join(PROJECT_ROOT, 'electron', 'dist', 'workers', 'blenderWorker.cjs');
const workerScript = path.join(SERVER_ROOT, 'src', 'blender', 'bpy_worker.py');

let built = false;
let buildError = '';
if (python && existsSync(buildScript)) {
    try {
        await execFileAsync(process.execPath, [buildScript], { cwd: PROJECT_ROOT, timeout: 120_000 });
        built = existsSync(workerEntry);
    } catch (error) {
        buildError = (error as Error)?.message || String(error);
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
    const client = new BlenderProcessClient({
        entryPath: workerEntry,
        pythonPath: python!,
        scriptPath: workerScript,
        workDir,
        idleTimeoutMs: 0,
        readyTimeoutMs: 30_000,
        ...overrides,
    });
    clients.push(client);
    return client;
}

async function expectToolError(promise: Promise<unknown>, code: string): Promise<BlenderToolError> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(BlenderToolError);
        expect((error as BlenderToolError).code).toBe(code);
        return error as BlenderToolError;
    }
    throw new Error(`expected rejection with ${code}`);
}

afterAll(async () => {
    await Promise.all(clients.splice(0).map((client) => client.shutdown().catch(() => undefined)));
    BlenderProcessClient.resetInstance();
});

describe.skipIf(!python || !built)('blenderWorker + bpy（真实冒烟）', () => {
    const client = createClient();

    it('reports bpy capabilities', async () => {
        const info = await client.info({ timeoutMs: 60_000 });
        expect(info.bpyVersion).toMatch(/^5\.2\.2/);
        expect(info.cyclesAvailable).toBe(true);
        expect(info.eeveeAvailable).toBe(true);
        expect(info.gltfExporterAvailable).toBe(true);
        expect(info.device).toBe('CPU');
        expect(info.headlessGpu).toBeNull();
        expect(info.eeveeRenderable).toBeNull();
        expect(info.gpu.probed).toBe(false);
        expect(info.pythonVersion).toMatch(/^3\.13\./);
    }, 60_000);

    it('runs python inside bpy and keeps the scene for later calls', async () => {
        const result = await client.runPython([
            'import bpy',
            'for obj in list(bpy.data.objects):',
            '    bpy.data.objects.remove(obj, do_unlink=True)',
            'bpy.ops.mesh.primitive_cube_add(size=2)',
            'print("cube created")',
            'result = bpy.context.object.name',
        ].join('\n'), { timeoutMs: 60_000 });
        expect(result.stdout).toContain('cube created');
        // returnValue 是 repr 摘要，字符串会带引号。
        expect(result.returnValue).toBe("'Cube'");
        expect(result.objectNames).toEqual(['Cube (MESH)']);
        expect(result.objects).toBe(1);
    }, 60_000);

    it('renders the built scene with Cycles CPU', async () => {
        const output = path.join(workDir, 'renders', 'smoke.png');
        const result = await client.render({ outputPath: output, width: 64, height: 64, samples: 1 }, { timeoutMs: 120_000 });
        expect(result.engine).toBe('CYCLES');
        expect(result.device).toBe('CPU');
        expect(result.width).toBe(64);
        expect(result.height).toBe(64);
        expect(result.samples).toBe(1);
        expect(result.bytes).toBeGreaterThan(0);
        const buffer = await fs.readFile(output);
        expect(buffer.length).toBe(result.bytes);
        expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    }, 120_000);

    it('exports glb with triangle count and bounds', async () => {
        const output = path.join(workDir, 'exports', 'smoke.glb');
        const result = await client.exportGlb({ outputPath: output }, { timeoutMs: 60_000 });
        expect(result.bytes).toBeGreaterThan(0);
        expect(result.triangles).toBe(12);
        expect(result.meshes).toBe(1);
        expect(result.bbox.min).toEqual([-1, -1, -1]);
        expect(result.bbox.max).toEqual([1, 1, 1]);
        const header = await fs.readFile(output);
        expect(header.length).toBe(result.bytes);
        expect(header.subarray(0, 4).toString('ascii')).toBe('glTF');
    }, 60_000);

    it('builds a scene from a JSON description and renders it', async () => {
        const output = path.join(workDir, 'renders', 'described.png');
        const result = await client.render({
            outputPath: output,
            width: 32,
            height: 32,
            samples: 1,
            scene: {
                objects: [
                    { type: 'cube', color: [0.2, 0.5, 0.9] },
                    { type: 'sphere', location: [1.5, 0, 0], roughness: 0.2 },
                ],
                lights: [{ type: 'sun', energy: 3 }],
            },
            camera: { location: [4, -4, 3], target: [0.5, 0, 0] },
        }, { timeoutMs: 120_000 });
        expect(result.objects).toBe(4); // 两个网格 + 一盏灯 + 自动创建的相机
        expect(result.width).toBe(32);
        expect(result.bytes).toBeGreaterThan(0);
        expect(existsSync(output)).toBe(true);
    }, 120_000);

    it('blocks network, subprocess creation and writes outside the work dir', async () => {
        const network = await expectToolError(
            client.runPython('import socket\nsocket.socket().connect(("127.0.0.1", 80))', { timeoutMs: 30_000 }),
            BLENDER_ERROR_CODES.sandboxViolation,
        );
        expect(network.message).toContain('禁止网络访问');
        const subprocess = await expectToolError(
            client.runPython('import subprocess\nsubprocess.run(["cmd", "/c", "echo hi"])', { timeoutMs: 30_000 }),
            BLENDER_ERROR_CODES.sandboxViolation,
        );
        expect(subprocess.message).toContain('禁止创建子进程');
        const outside = path.join(os.tmpdir(), 'blender-e2e-outside.txt');
        await expectToolError(
            client.runPython(`open(${JSON.stringify(outside)}, "w").write("x")`, { timeoutMs: 30_000 }),
            BLENDER_ERROR_CODES.sandboxViolation,
        );
        expect(existsSync(outside)).toBe(false);

        const inside = await client.runPython(
            'open("inside.txt", "w").write("ok")\nresult = open("inside.txt").read()',
            { timeoutMs: 30_000 },
        );
        expect(inside.returnValue).toBe("'ok'");
        expect(existsSync(path.join(workDir, 'inside.txt'))).toBe(true);
    }, 120_000);

    it('returns structured python errors with a traceback', async () => {
        const error = await expectToolError(
            client.runPython('raise ValueError("boom")', { timeoutMs: 30_000 }),
            BLENDER_ERROR_CODES.error,
        );
        expect(error.message).toBe('ValueError: boom');
        expect(error.detail).toContain('Traceback');
        const invalid = await expectToolError(client.runPython('   ', { timeoutMs: 30_000 }), BLENDER_ERROR_CODES.invalidRequest);
        expect(invalid.message).toContain('code');
    }, 60_000);

    it('rejects output paths outside the work dir', async () => {
        await expectToolError(
            client.render({ outputPath: '../outside.png', width: 8, height: 8, samples: 1 }, { timeoutMs: 30_000 }),
            BLENDER_ERROR_CODES.pathOutsideWorkDir,
        );
        await expectToolError(
            client.exportGlb({ outputPath: path.join(os.tmpdir(), 'blender-e2e-outside.glb') }, { timeoutMs: 30_000 }),
            BLENDER_ERROR_CODES.pathOutsideWorkDir,
        );
        expect(existsSync(path.join(root, 'outside.png'))).toBe(false);
    }, 60_000);

    it('times out a stuck script, kills python and recovers on the next call', async () => {
        const stuck = createClient();
        const startedAt = Date.now();
        await expectToolError(
            stuck.runPython('while True:\n    pass\n', { timeoutMs: 1_500 }),
            BLENDER_ERROR_CODES.timeout,
        );
        expect(Date.now() - startedAt).toBeLessThan(10_000);
        const info = await stuck.info({ timeoutMs: 60_000 });
        expect(info.bpyVersion).toMatch(/^5\.2\.2/);
        expect(stuck.currentPid()).toBeGreaterThan(0);
    }, 90_000);

    it('returns BLENDER_UNAVAILABLE (not a crash) when bpy cannot be imported', async () => {
        const broken = createClient({ env: { PYTHONPATH: fakeBpyDir } });
        const first = await expectToolError(broken.info({ timeoutMs: 30_000 }), BLENDER_ERROR_CODES.unavailable);
        expect(first.detail).toContain('IMPORT_BPY_FAILED');
        // 冷却期内不反复拉起 Python，直接回放同一个结构化错误。
        const second = await expectToolError(broken.info({ timeoutMs: 30_000 }), BLENDER_ERROR_CODES.unavailable);
        expect(second.message).toBe(first.message);
    }, 60_000);

    it('exposes tools that return structured results and never throw', async () => {
        const previousPythonPath = process.env.PYTHONPATH;
        process.env.BLENDER_WORKER_ENTRY = workerEntry;
        process.env.BLENDER_PYTHON = python!;
        process.env.BLENDER_WORKER_IDLE_TIMEOUT_MS = '0';
        BlenderProcessClient.resetInstance();
        try {
            const tools = new Map(BlenderTools.getDefinitions().map((definition) => [definition.name, definition]));
            expect([...tools.keys()]).toEqual([
                'get_blender_info', 'run_blender_python', 'render_blender_scene', 'export_blender_glb',
            ]);

            const info = await tools.get('get_blender_info')!.execute({}, { workspaceRoot: workDir });
            expect(info.ok).toBe(true);
            expect(info.bpyVersion).toMatch(/^5\.2\.2/);

            const rendered = await tools.get('render_blender_scene')!.execute({
                output: 'renders/tool.png', width: 64, height: 64, samples: 1,
                scene: { objects: [{ type: 'cube' }] },
            }, { workspaceRoot: workDir });
            expect(rendered.ok).toBe(true);
            expect(rendered.relativePath).toBe('renders/tool.png');
            expect(rendered.bytes).toBeGreaterThan(0);
            expect(existsSync(path.join(workDir, 'renders', 'tool.png'))).toBe(true);

            const exported = await tools.get('export_blender_glb')!.execute(
                { output: 'exports/tool.glb' }, { workspaceRoot: workDir },
            );
            expect(exported.ok).toBe(true);
            expect(exported.triangles).toBe(12);
            expect(existsSync(path.join(workDir, 'exports', 'tool.glb'))).toBe(true);

            const scripted = await tools.get('run_blender_python')!.execute(
                { code: 'result = 6 * 7' }, { workspaceRoot: workDir },
            );
            expect(scripted.ok).toBe(true);
            expect(scripted.returnValue).toBe('42');

            const outside = await tools.get('render_blender_scene')!.execute(
                { output: '../escape.png' }, { workspaceRoot: workDir },
            );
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
        } finally {
            if (previousPythonPath === undefined) delete process.env.PYTHONPATH;
            else process.env.PYTHONPATH = previousPythonPath;
            BlenderProcessClient.resetInstance();
        }
    }, 180_000);

    const gpuProbe = process.env.BLENDER_TEST_PROBE_GPU === '1' ? it : it.skip;
    gpuProbe('probes headless GPU on demand', async () => {
        const info = await client.info({ timeoutMs: 170_000, probeGpu: true });
        expect(info.gpu.probed).toBe(true);
        expect(typeof info.headlessGpu).toBe('boolean');
        expect(typeof info.eeveeRenderable).toBe('boolean');
        expect(typeof info.gpu.probeSeconds).toBe('number');
        console.log('[blender e2e] GPU probe', JSON.stringify(info.gpu));
    }, 180_000);
});
