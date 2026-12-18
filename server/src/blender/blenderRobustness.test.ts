/**
 * Blender 进程健壮性与性能回归：
 * 1) Python 冷启动慢时，工具层兜底定时器不得早于 worker 自身超时误判；
 * 2) 父进程管道关闭（父进程退出）后，worker 与 Python 都必须退出，不留孤儿进程；
 * 3) 真实 bpy 的冷/热时延、渲染与导出耗时在宽松上限内（数值记录到日志）。
 */
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BlenderProcessClient, resolveBlenderPython, resolveBlenderWorkerEntry } from './BlenderProcessClient.js';
import { NdjsonLineDecoder, encodeNdjsonLine } from './ndjson.js';
const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(here, '..', '..');
const python = resolveBlenderPython();
const workerEntry = resolveBlenderWorkerEntry();
const workerScript = path.join(SERVER_ROOT, 'src', 'blender', 'bpy_worker.py');
const READY = Boolean(python && workerEntry);
/** 假 Python worker：按 FAKE_START_DELAY 延迟就绪，不依赖 bpy。 */
const FAKE_WORKER = `import json, os, sys, time
time.sleep(float(os.environ.get("FAKE_START_DELAY", "0")))
def send(message):
    sys.stdout.write(json.dumps(message) + "\\n")
    sys.stdout.flush()
send({"type": "ready", "protocolVersion": 1, "pid": os.getpid(), "runtime": "fake"})
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    message = json.loads(line)
    if message.get("type") == "cancel":
        continue
    if message.get("op") == "shutdown":
        send({"id": message["id"], "ok": True, "result": {"shutdown": True}})
        break
    send({"id": message["id"], "ok": True, "result": {"bpyVersion": "fake", "pythonVersion": "fake"}})
`;
function isAlive(pid: number): boolean { try { process.kill(pid, 0);
        return true;
    } catch (error: any) { return error?.code === 'EPERM';
    }
}
async function waitUntilGone(pid: number, timeoutMs: number): Promise<void> { const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) { if (!isAlive(pid))
            return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}
async function removeDir(directory: string): Promise<void> {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
}
describe('Blender 进程健壮性与性能', () => { it.skipIf(!READY)('Python 冷启动慢时，工具层兜底不得早于 worker 自身超时误判', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-slowstart-'));
        const script = path.join(root, 'fake_worker.py');
        await fs.writeFile(script, FAKE_WORKER, 'utf8');
        const previousDelay = process.env.FAKE_START_DELAY;
        const previousReady = process.env.BLENDER_PYTHON_READY_TIMEOUT_MS;
        // 启动耗时 8s > 操作超时 1s + 旧兜底 5s；Python 侧允许 20s 启动
        process.env.FAKE_START_DELAY = '8';
        process.env.BLENDER_PYTHON_READY_TIMEOUT_MS = '20000';
        const client = new BlenderProcessClient({ entryPath: workerEntry!, pythonPath: python!, scriptPath: script,
            workDir: root, idleTimeoutMs: 0, readyTimeoutMs: 30000, });
        try { const started = Date.now();
            const info = await client.info({ timeoutMs: 1000 });
            const elapsed = Date.now() - started;
            expect(info).toMatchObject({ bpyVersion: 'fake' });
            expect(elapsed).toBeGreaterThanOrEqual(7500);
        } finally { await client.shutdown().catch(() => undefined);
            if (previousDelay === undefined)
                delete process.env.FAKE_START_DELAY; else
                process.env.FAKE_START_DELAY = previousDelay;
            if (previousReady === undefined)
                delete process.env.BLENDER_PYTHON_READY_TIMEOUT_MS; else
                process.env.BLENDER_PYTHON_READY_TIMEOUT_MS = previousReady;
            await removeDir(root);
        }
    }, 120000);
    it.skipIf(!READY)('父进程管道关闭后 worker 与 Python 都会退出（无孤儿进程）', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-orphan-'));
        const child = spawn(process.execPath, [workerEntry!], {
            env: { ...process.env, BLENDER_PYTHON: python!, BLENDER_WORKER_SCRIPT: workerScript },
            stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, });
        try { const decoder = new NdjsonLineDecoder({ maxLineBytes: 4 * 1024 * 1024 });
            const waiters = new Map<number, (value: any) => void>();
            const progressPhases: string[] = [];
            let markReady: (() => void) | undefined;
            const ready = new Promise<void>((resolve) => { markReady = resolve; });
            child.stdout.on('data', (chunk: Buffer) => { for (const item of decoder.push(chunk)) { if (!item.ok)
                        continue;
                    const message = item.value as any;
                    if (message.type === 'ready')
                        markReady?.(); else if (message.type === 'progress')
                        progressPhases.push(`${message.id}:${message.phase}`);
                    else if (Number.isInteger(message.id))
                        waiters.get(message.id)?.(message);
                }
            });
            const request = (id: number, op: string) => new Promise<any>((resolve) => { waiters.set(id, resolve);
                child.stdin.write(encodeNdjsonLine({ id, op }));
            });
            await ready;
            const info = await request(1, 'info');
            expect(info.ok).toBe(true);
            // worker 在拉起 Python 前必须先上报 python-start，父进程据此放宽该请求的兜底定时器
            expect(progressPhases).toContain('1:python-start');
            const ping = await request(2, 'ping');
            const pythonPid = Number(ping.result?.pythonPid);
            expect(Number.isInteger(pythonPid)).toBe(true);
            expect(isAlive(pythonPid)).toBe(true);
            const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
            child.stdin.end(); // 模拟父进程退出：管道关闭
            await Promise.race([exited,
                new Promise((_resolve, reject) => setTimeout(() => reject(new Error('worker 未在 10s 内退出')), 10000)),]);
            await waitUntilGone(pythonPid, 10000);
            expect(isAlive(pythonPid)).toBe(false);
        } finally { try { child.stdin.destroy();
            }
            catch { /* ignore */ }
            try { child.kill('SIGKILL');
            }
            catch { /* ignore */ }
            await removeDir(root);
        }
    }, 120000);
    it.skipIf(!READY)('真实 bpy 动画渲染性能：多帧降噪/运动模糊/持久化渲染在预算内', async () => {
        const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-anim-perf-'));
        const client = new BlenderProcessClient({ entryPath: workerEntry!, pythonPath: python!, workDir,
            idleTimeoutMs: 0, readyTimeoutMs: 30000, });
        try {
            await client.runPython([
                'import bpy, mathutils',
                'for obj in list(bpy.data.objects): bpy.data.objects.remove(obj, do_unlink=True)',
                'bpy.ops.mesh.primitive_cube_add(size=1); cube = bpy.context.object',
                'cube.location = (-1.0, 0.0, 0.0); cube.keyframe_insert("location", frame=1)',
                'cube.location = (1.0, 0.0, 0.0); cube.keyframe_insert("location", frame=3)',
                'bpy.ops.object.light_add(type="SUN", location=(3, -3, 5))',
                'bpy.ops.object.camera_add(location=(0, -6, 2)); cam = bpy.context.object; bpy.context.scene.camera = cam',
                'cam.rotation_euler = (mathutils.Vector((0, 0, 0)) - cam.location).to_track_quat("-Z", "Y").to_euler()',
                'scene = bpy.context.scene; scene.frame_start = 1; scene.frame_end = 3',
                'result = "perf-scene"',
            ].join('\n'), { timeoutMs: 60000 });
            const started = Date.now();
            const result = await client.renderAnimation({ outputDir: 'renders/perf-anim', width: 96, height: 96,
                samples: 4, frameStart: 1, frameEnd: 3, frameStep: 1, fps: 24, denoise: true, adaptive: true,
                motionBlur: true, persistentData: true, }, { timeoutMs: 120000 });
            const elapsed = Date.now() - started;
            // eslint-disable-next-line no-console
            console.log(`[blender perf] animation frames=3 96x96x4 elapsed=${elapsed}ms avgFrame=${result.avgFrameMs}ms`);
            expect(result.frames).toBe(3);
            expect(result.totalBytes).toBeGreaterThan(0);
            expect(result.avgFrameMs).toBeLessThan(15000);
            expect(elapsed).toBeLessThan(45000);
        } finally { await client.shutdown().catch(() => undefined);
            await removeDir(workDir);
        }
    }, 180000);
    it.skipIf(!READY)('真实 bpy 时延：冷启动、热态、渲染与导出在宽松上限内', async () => {
        const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-perf-'));
        const client = new BlenderProcessClient({ entryPath: workerEntry!, pythonPath: python!, workDir,
            idleTimeoutMs: 0, readyTimeoutMs: 30000, });
        const timed = async (fn: () => Promise<unknown>): Promise<number> => { const started = Date.now();
            await fn();
            return Date.now() - started;
        };
        try { const cold = await timed(() => client.info());
            const warm = await timed(() => client.info());
            const render = await timed(() => client.render({ outputPath: 'renders/perf.png', width: 256, height: 256,
                samples: 16, scene: { objects: [{ type: 'cube' }] }, } as any));
            const glb = await timed(() => client.exportGlb({ outputPath: 'exports/perf.glb' } as any));
            // eslint-disable-next-line no-console
            console.log(`[blender perf] coldInfo=${cold}ms warmInfo=${warm}ms render256x16=${render}ms exportGlb=${glb}ms`);
            expect(warm).toBeLessThan(cold);
            expect(cold).toBeLessThan(60000);
            expect(warm).toBeLessThan(5000);
            expect(render).toBeLessThan(120000);
            expect(glb).toBeLessThan(30000);
        } finally { await client.shutdown().catch(() => undefined);
            await removeDir(workDir);
        }
    }, 300000);
});
