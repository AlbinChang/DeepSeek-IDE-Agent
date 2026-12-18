import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BlenderProcessClient, type BlenderProcessClientOptions } from '@/blender/BlenderProcessClient.js';
import { BLENDER_ERROR_CODES, BlenderToolError } from '@/blender/blenderProtocol.js';
// 让 worker 入口/venv 的查找根指向临时目录，避免命中仓库里真实的构建产物与 venv。
const mocks = vi.hoisted(() => ({ projectRoot: '' }));
vi.mock('@/utils/PathUtils.js', () => ({ PROJECT_ROOT: mocks.projectRoot }));
/** Node 桩 worker：按 STUB_MODE 模拟正常、挂起、崩溃、噪声输出与慢响应。 */
const WORKER_STUB = `
const fs = require('node:fs');
const mode = process.env.STUB_MODE || 'ok';
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
send({ type: 'ready', protocolVersion: 1, pid: process.pid, runtime: 'node ' + process.version });
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
        const index = buffer.indexOf('\\n');
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const request = JSON.parse(line);
        if (request.type === 'cancel') continue;
        if (request.op === 'shutdown') {
            send({ id: request.id, ok: true, result: { shutdown: true } });
            setTimeout(() => process.exit(0), 10);
            return;
        }
        if (mode === 'hang') continue;
        if (mode === 'hang-once') {
            const marker = process.env.STUB_HANG_FILE;
            if (!marker || !fs.existsSync(marker)) {
                if (marker) fs.writeFileSync(marker, String(process.pid));
                continue; // 首个进程挂死（不响应），重启后的进程正常应答
            }
        }
        if (mode === 'crash-once') {
            const marker = process.env.STUB_CRASH_FILE;
            if (!fs.existsSync(marker)) { fs.writeFileSync(marker, String(process.pid)); process.exit(3); }
        }
        if (mode === 'noisy') {
            process.stdout.write('x'.repeat(4 * 1024 * 1024 + 16) + '\\n');
            process.stdout.write('this is not json\\n');
            const full = JSON.stringify({ id: request.id, ok: true, result: { half: true } });
            process.stdout.write(full.slice(0, -1));
            setTimeout(() => { process.stdout.write('}\\n'); }, 60);
            continue;
        }
        const respond = () => send({
            id: request.id,
            ok: true,
            result: { op: request.op, code: request.payload && request.payload.code ? request.payload.code : null, pid: process.pid },
        });
        const delay = Number(process.env.STUB_DELAY_MS || 0);
        if (delay > 0) setTimeout(respond, delay); else respond();
    }
});
`;
let root = '';
let stubEntry = '';
const clients: BlenderProcessClient[] = [];
beforeAll(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-process-client-'));
    mocks.projectRoot = root;
    process.env.ELECTRON_PROJECT_ROOT = root;
    stubEntry = path.join(root, 'stub-worker.cjs');
    await fs.writeFile(stubEntry, WORKER_STUB, 'utf8');
});
afterEach(async () => { await Promise.all(clients.splice(0).map((client) => client.shutdown().catch(() => undefined)));
});
afterAll(() => { delete process.env.ELECTRON_PROJECT_ROOT;
});
function create(overrides: Partial<BlenderProcessClientOptions> = {}): BlenderProcessClient {
    const client = new BlenderProcessClient({ entryPath: stubEntry, nodePath: process.execPath,
        // 桩 worker 不会真的拉起 Python；这里只需要一个存在的路径通过前置检查。
        pythonPath: process.execPath, idleTimeoutMs: 0, readyTimeoutMs: 10000, ...overrides, });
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
describe('BlenderProcessClient', () => {
    it('returns BLENDER_UNAVAILABLE when the worker entry is missing', async () => {
        const client = create({ entryPath: path.join(root, 'missing-worker.cjs') });
        const error = await expectToolError(client.request('info'), BLENDER_ERROR_CODES.unavailable);
        expect(error.message).toContain('build:blender-worker');
        expect(client.isRunning()).toBe(false);
    });
    it('returns BLENDER_UNAVAILABLE when the venv python is missing', async () => {
        const client = create({ pythonPath: path.join(root, 'nope', 'python.exe') });
        const error = await expectToolError(client.request('info'), BLENDER_ERROR_CODES.unavailable);
        expect(error.message).toContain('blender-venv');
        expect(client.isRunning()).toBe(false);
    });
    it('completes requests one at a time in submission order', async () => {
        const client = create({ env: { STUB_MODE: 'ok', STUB_DELAY_MS: '80' } });
        const results = await Promise.all([client.request('run_python', { code: 'first' }),
            client.request('run_python', { code: 'second' }), client.request('run_python', { code: 'third' }),]) as {
            code: string;
            pid: number;
        }[];
        expect(results.map((result) => result.code)).toEqual(['first', 'second', 'third']);
        expect(new Set(results.map((result) => result.pid)).size).toBe(1);
        expect(client.isRunning()).toBe(true);
    });
    it('routes the typed helpers through the same channel', async () => {
        const client = create({ env: { STUB_MODE: 'ok' } });
        const run = await client.runPython('echo') as unknown as { pid: number;
        };
        expect(run.pid).toBeGreaterThan(0);
        const info = await client.info() as unknown as { pid: number;
        };
        expect(info.pid).toBeGreaterThan(0);
        const rendered = await client.render({ outputPath: 'a.png' }) as unknown as { pid: number;
        };
        expect(rendered.pid).toBeGreaterThan(0);
        const animation = await client.renderAnimation({ outputDir: 'anim' }) as unknown as { pid: number;
        };
        expect(animation.pid).toBeGreaterThan(0);
        const exported = await client.exportGlb({ outputPath: 'a.glb' }) as unknown as { pid: number;
        };
        expect(exported.pid).toBeGreaterThan(0);
        const imported = await client.importAsset({ path: 'a.glb', format: 'gltf' }) as unknown as { pid: number;
        };
        expect(imported.pid).toBeGreaterThan(0);
    });
    it('cancels a queued request immediately and frees its queue slot without waiting for the in-flight request', async () => {
        const client = create({ env: { STUB_MODE: 'ok', STUB_DELAY_MS: '2000' } });
        const first = client.request('info');
        const controller = new AbortController();
        const second = client.request('run_python', { code: 'second' }, { signal: controller.signal });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(client.queuedCount()).toBe(2);
        const abortedAt = Date.now();
        controller.abort();
        await expectToolError(second, BLENDER_ERROR_CODES.cancelled);
        expect(Date.now() - abortedAt).toBeLessThan(1000);
        // 排队中的请求被取消后立刻释放名额，不必等前一个长渲染（2s）结束。
        expect(client.queuedCount()).toBe(1);
        await first;
        expect(client.queuedCount()).toBe(0);
    }, 15000);
    it('tolerates oversized, malformed and half lines from the worker', async () => {
        const client = create({ env: { STUB_MODE: 'noisy' } });
        const result = await client.request('info') as { half: boolean;
        };
        expect(result.half).toBe(true);
        const next = await client.request('info') as { half: boolean;
        };
        expect(next.half).toBe(true);
    });
    it('times out with BLENDER_TIMEOUT and kills a hung worker', async () => {
        const client = create({ env: { STUB_MODE: 'hang' } });
        const startedAt = Date.now();
        await expectToolError(client.request('info', {}, { timeoutMs: 1000 }), BLENDER_ERROR_CODES.timeout);
        // worker 自己按 timeoutMs 判定；客户端兜底多等 5s。
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(5000);
        expect(Date.now() - startedAt).toBeLessThan(15000);
        // Windows 上 taskkill /T /F 拉起到生效约 0.5s。
        const deadline = Date.now() + 5000;
        while (client.isRunning() && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(client.isRunning()).toBe(false);
    }, 30000);
    it('超时重启后立即重试不会被旧进程迟到的 exit 拒绝', async () => {
        // 回归：stop() 的 1s 宽限可能先于 exit 到期并启动新进程；
        // 旧进程稍后 emit('exit') 时曾无差别清空 child/startPromise 并 rejectAll，
        // 把新进程正在执行的请求以 WORKER_EXITED 终结。
        const marker = path.join(root, `hang-${Date.now()}.marker`);
        const client = create({ env: { STUB_MODE: 'hang-once', STUB_HANG_FILE: marker } });
        await expectToolError(client.request('info', {}, { timeoutMs: 800 }), BLENDER_ERROR_CODES.timeout);
        const result = await client.request('info') as { pid: number;
        };
        expect(result.pid).toBeGreaterThan(0);
        expect(client.isRunning()).toBe(true);
    }, 30000);
    it('fails in-flight requests when the worker crashes and restarts on the next call', async () => {
        const marker = path.join(root, `crash-${Date.now()}.marker`);
        const client = create({ env: { STUB_MODE: 'crash-once', STUB_CRASH_FILE: marker } });
        await expectToolError(client.request('info'), BLENDER_ERROR_CODES.workerExited);
        const result = await client.request('info') as { pid: number;
        };
        expect(result.pid).toBeGreaterThan(0);
        expect(client.isRunning()).toBe(true);
    });
    it('cancels an in-flight request through AbortSignal', async () => {
        const client = create({ env: { STUB_MODE: 'ok', STUB_DELAY_MS: '5000' } });
        const controller = new AbortController();
        const pending = client.request('info', {}, { signal: controller.signal });
        setTimeout(() => controller.abort(), 100);
        await expectToolError(pending, BLENDER_ERROR_CODES.cancelled);
    });
    it('rejects with BLENDER_CANCELLED when the signal is already aborted', async () => {
        const client = create({ env: { STUB_MODE: 'ok' } });
        await expectToolError(client.request('info', {}, { signal: AbortSignal.abort() }), BLENDER_ERROR_CODES.cancelled);
        expect(client.isRunning()).toBe(false);
    });
    it('rejects when the queue is full', async () => {
        const client = create({ env: { STUB_MODE: 'ok', STUB_DELAY_MS: '300' }, maxQueueSize: 1 });
        const first = client.request('info');
        await expectToolError(client.request('info'), BLENDER_ERROR_CODES.busy);
        await first;
    });
    it('rejects operations that are not part of the protocol', async () => { const client = create();
        await expectToolError(client.request('exec' as any), BLENDER_ERROR_CODES.invalidRequest);
    });
    it('stops the worker after the idle timeout', async () => {
        const client = create({ env: { STUB_MODE: 'ok' }, idleTimeoutMs: 200 });
        await client.request('info');
        expect(client.isRunning()).toBe(true);
        // 空闲 200ms 后触发 taskkill；Windows 上拉起到生效约 0.5s，并行时更慢，所以轮询等待。
        const deadline = Date.now() + 8000;
        while (client.isRunning() && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(client.isRunning()).toBe(false);
    }, 15000);
});
