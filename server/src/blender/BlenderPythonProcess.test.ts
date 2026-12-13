import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BlenderPythonProcess, type BlenderPythonProcessOptions } from '@/blender/BlenderPythonProcess.js';
import { BLENDER_ERROR_CODES, BlenderToolError } from '@/blender/blenderProtocol.js';
import { resolveBlenderPython } from '@/blender/BlenderProcessClient.js';

const python = resolveBlenderPython();

/** 纯标准库桩：模拟 bpy_worker.py 的握手、正常/失败回包、崩溃、挂起与噪声输出。 */
const STUB_SOURCE = `
import json
import os
import sys
import time

sys.stdout.write(json.dumps({
    'type': 'ready', 'protocolVersion': 1, 'pid': os.getpid(), 'runtime': 'stub', 'bpyVersion': 'stub',
}) + '\\n')
sys.stdout.flush()

for raw in sys.stdin.buffer:
    text = raw.decode('utf-8', 'replace').strip()
    if not text:
        continue
    request = json.loads(text)
    if request.get('type') == 'cancel':
        sys.stderr.write('stub got cancel\\n')
        sys.stderr.flush()
        continue
    rid = request.get('id')
    op = request.get('op')
    payload = request.get('payload') or {}
    if op == 'shutdown':
        sys.stdout.write(json.dumps({'id': rid, 'ok': True, 'result': {'shutdown': True}}) + '\\n')
        sys.stdout.flush()
        break
    code = payload.get('code') or ''
    if 'CRASH' in code:
        os._exit(7)
    if 'SLEEP' in code:
        time.sleep(30)
    if 'NOISY' in code:
        sys.stdout.write('this is not json\\n')
        sys.stdout.write('{"id": ' + str(rid) + ', "ok": true, "result": {"half": ')
        sys.stdout.flush()
        time.sleep(0.1)
        sys.stdout.write('true}}\\n')
        sys.stdout.flush()
        continue
    if 'FAIL' in code:
        sys.stdout.write(json.dumps({
            'id': rid, 'ok': False,
            'error': {'code': 'BLENDER_ERROR', 'message': 'stub failure', 'detail': 'detail'},
        }) + '\\n')
        sys.stdout.flush()
        continue
    sys.stdout.write(json.dumps({
        'id': rid, 'ok': True, 'result': {'op': op, 'code': code, 'pid': os.getpid()},
    }) + '\\n')
    sys.stdout.flush()
`;

const BAD_PROTOCOL_SOURCE = `
import json
import os
import sys
import time

sys.stdout.write(json.dumps({
    'type': 'ready', 'protocolVersion': 2, 'pid': os.getpid(), 'runtime': 'stub',
}) + '\\n')
sys.stdout.flush()
time.sleep(30)
`;

let root = '';
let stub = '';
let badProtocol = '';
let workDir = '';
const started: BlenderPythonProcess[] = [];

beforeAll(async () => {
    if (!python) return;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-python-process-'));
    stub = path.join(root, 'stub_worker.py');
    badProtocol = path.join(root, 'bad_protocol.py');
    workDir = path.join(root, 'work');
    await fs.writeFile(stub, STUB_SOURCE, 'utf8');
    await fs.writeFile(badProtocol, BAD_PROTOCOL_SOURCE, 'utf8');
    await fs.mkdir(workDir, { recursive: true });
});

afterEach(async () => {
    await Promise.all(started.splice(0).map((proc) => proc.stop().catch(() => undefined)));
});

function create(overrides: Partial<BlenderPythonProcessOptions> = {}): BlenderPythonProcess {
    const proc = new BlenderPythonProcess({
        pythonPath: python!,
        scriptPath: stub,
        workDir,
        readyTimeoutMs: 10_000,
        cancelGraceMs: 100,
        stopGraceMs: 300,
        ...overrides,
    });
    started.push(proc);
    return proc;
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

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error('waitFor timed out');
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

describe.skipIf(!python)('BlenderPythonProcess', () => {
    it('handshakes, answers requests and reuses the same process', async () => {
        const proc = create();
        const first = await proc.request('info', {}, 5_000) as { op: string; pid: number };
        expect(first.op).toBe('info');
        expect(proc.ready()?.bpyVersion).toBe('stub');
        expect(proc.ready()?.pid).toBe(first.pid);
        const second = await proc.request('run_python', { code: 'ok' }, 5_000) as { code: string; pid: number };
        expect(second.code).toBe('ok');
        expect(second.pid).toBe(first.pid);
        expect(proc.isRunning()).toBe(true);
    });

    it('returns structured errors reported by python', async () => {
        const proc = create();
        const error = await expectToolError(proc.request('run_python', { code: 'FAIL' }, 5_000), BLENDER_ERROR_CODES.error);
        expect(error.message).toBe('stub failure');
        expect(error.detail).toBe('detail');
        expect(proc.isRunning()).toBe(true);
    });

    it('tolerates non-JSON noise and half lines on stdout', async () => {
        const proc = create();
        const result = await proc.request('run_python', { code: 'NOISY' }, 5_000) as { half: boolean };
        expect(result.half).toBe(true);
    });

    it('terminates python on timeout and restarts on the next request', async () => {
        const proc = create();
        const before = (await proc.request('info', {}, 5_000) as { pid: number }).pid;
        const startedAt = Date.now();
        await expectToolError(proc.request('run_python', { code: 'SLEEP' }, 1_000), BLENDER_ERROR_CODES.timeout);
        expect(Date.now() - startedAt).toBeLessThan(5_000);
        await waitFor(() => !proc.isRunning());
        const after = await proc.request('info', {}, 5_000) as { pid: number };
        expect(after.pid).not.toBe(before);
    });

    it('超时终止后立即重试不会被旧进程迟到的 exit 拒绝', async () => {
        // 回归：超时走 scheduleKill 后旧进程仍在退出窗口内；
        // 若未脱钩，重试会被写进垂死进程，随后被旧 exit 以 WORKER_EXITED 拒绝。
        const proc = create();
        const before = (await proc.request('info', {}, 5_000) as { pid: number }).pid;
        await expectToolError(proc.request('run_python', { code: 'SLEEP' }, 1_000), BLENDER_ERROR_CODES.timeout);
        const after = await proc.request('info', {}, 5_000) as { pid: number };
        expect(after.pid).not.toBe(before);
        expect(proc.isRunning()).toBe(true);
    }, 30_000);

    it('fails in-flight requests when python crashes and restarts afterwards', async () => {
        const proc = create();
        const before = (await proc.request('info', {}, 5_000) as { pid: number }).pid;
        await expectToolError(proc.request('run_python', { code: 'CRASH' }, 5_000), BLENDER_ERROR_CODES.workerExited);
        await waitFor(() => !proc.isRunning());
        const after = await proc.request('info', {}, 5_000) as { pid: number };
        expect(after.pid).not.toBe(before);
    });

    it('stops restarting after too many crashes in the window', async () => {
        const proc = create({ maxRestartsInWindow: 1, restartWindowMs: 60_000 });
        await expectToolError(proc.request('run_python', { code: 'CRASH' }, 5_000), BLENDER_ERROR_CODES.workerExited);
        await waitFor(() => !proc.isRunning());
        await expectToolError(proc.request('info', {}, 5_000), BLENDER_ERROR_CODES.unavailable);
    });

    it('cancels an in-flight request through AbortSignal', async () => {
        const proc = create();
        await proc.request('info', {}, 5_000);
        const controller = new AbortController();
        const pending = proc.request('run_python', { code: 'SLEEP' }, 30_000, controller.signal);
        setTimeout(() => controller.abort(), 100);
        await expectToolError(pending, BLENDER_ERROR_CODES.cancelled);
        await waitFor(() => !proc.isRunning());
    });

    it('does not start python for an already aborted signal', async () => {
        const proc = create();
        await expectToolError(proc.request('info', {}, 5_000, AbortSignal.abort()), BLENDER_ERROR_CODES.cancelled);
        expect(proc.isRunning()).toBe(false);
    });

    it('reports BLENDER_UNAVAILABLE when python, script or work dir is missing', async () => {
        await expectToolError(
            create({ pythonPath: path.join(root, 'nope', 'python.exe') }).request('info', {}, 1_000),
            BLENDER_ERROR_CODES.unavailable,
        );
        await expectToolError(
            create({ scriptPath: path.join(root, 'missing.py') }).request('info', {}, 1_000),
            BLENDER_ERROR_CODES.unavailable,
        );
        await expectToolError(
            create({ workDir: path.join(root, 'missing-dir') }).request('info', {}, 1_000),
            BLENDER_ERROR_CODES.unavailable,
        );
    });

    it('does not treat a protocol mismatch as ready', async () => {
        const proc = create({ scriptPath: badProtocol, readyTimeoutMs: 1_000 });
        await expectToolError(proc.request('info', {}, 5_000), BLENDER_ERROR_CODES.timeout);
        await waitFor(() => !proc.isRunning());
    });

    it('rejects operations that do not reach python', async () => {
        const proc = create();
        await expectToolError(
            (proc as any).request('ping', {}, 1_000),
            BLENDER_ERROR_CODES.invalidRequest,
        );
        expect(proc.isRunning()).toBe(false);
    });

    it('stops python and keeps stop idempotent', async () => {
        const proc = create();
        await proc.request('info', {}, 5_000);
        await proc.stop();
        expect(proc.isRunning()).toBe(false);
        await proc.stop();
        const again = await proc.request('info', {}, 5_000) as { op: string };
        expect(again.op).toBe('info');
    });
});
