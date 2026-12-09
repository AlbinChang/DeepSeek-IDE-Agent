import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { OfficeProcessClient, resolveOfficeWorkerEntry } from '@/office/OfficeProcessClient.js';
import type { OfficeExecutePayload, OfficeToolName } from '@/office/officeProtocol.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const clients: OfficeProcessClient[] = [];
const binaryName = process.platform === 'win32' ? 'officecli.exe' : 'officecli';
const localBinary = path.resolve(here, '..', '..', '..', '.officecli', '1.0.163', binaryName);
const binary = process.env.OFFICECLI_PATH || localBinary;
const hasBinary = existsSync(binary);
let root: string;
let workspaceRoot: string;
let workerEntry: string;

beforeAll(() => {
    const entry = resolveOfficeWorkerEntry();
    if (!entry) throw new Error('Run pnpm --dir electron run build:office-worker before this test');
    workerEntry = entry;
});
beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'office-worker-real-'));
    workspaceRoot = path.join(root, 'workspace');
    await fs.mkdir(workspaceRoot, { recursive: true });
});
afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.shutdown().catch(() => undefined)));
    await fs.rm(root, { recursive: true, force: true });
});

async function createClient(
    sessionId: string,
    env: NodeJS.ProcessEnv = {},
    maxQueueSize = 16,
): Promise<{ client: OfficeProcessClient; sessionDir: string }> {
    const sessionDir = path.join(root, sessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const client = new OfficeProcessClient({
        sessionId, sessionDir, entryPath: workerEntry,
        executeTimeoutMs: 30_000, idleTimeoutMs: 0, maxQueueSize,
        env: Object.assign(env, { OFFICE_WORKER_TEST_FAKE: env.OFFICE_WORKER_TEST_FAKE ?? '1' }),
    });
    clients.push(client);
    return { client, sessionDir };
}

function payload(
    sessionId: string,
    sessionDir: string,
    marker: string,
    toolName: OfficeToolName = 'office_help',
    params: Record<string, unknown> = {},
): OfficeExecutePayload {
    return {
        sessionId, sessionDir, workspaceRoot, toolName,
        params: { marker, ...params },
    };
}

describe('OfficeWorker real process lifecycle', () => {
    it('rejects missing and mismatched control scopes without executing them', async () => {
        const sessionId = 'controls';
        const sessionDir = path.join(root, sessionId);
        await fs.mkdir(sessionDir, { recursive: true });
        const child = spawn(process.execPath, [workerEntry], {
            env: {
                ...process.env,
                AGENT_SESSION_ID: sessionId,
                AGENT_SESSION_DIR: sessionDir,
                OFFICE_WORKER_TEST_FAKE: '1',
                OFFICE_WORKER_TEST_DELAY_MS: '1000',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        const responses: any[] = [];
        const waiters = new Map<string, Array<(message: any) => void>>();
        const ready = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('office worker ready timeout')), 10_000);
            createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
                const message = JSON.parse(line);
                if (message.type === 'ready') {
                    clearTimeout(timer);
                    expect(message.sessionId).toBe(sessionId);
                    resolve();
                    return;
                }
                if (!Number.isInteger(message.id)) return;
                responses.push(message);
                const count = responses.filter((entry) => entry.id === message.id).length;
                const key = `${message.id}:${count - 1}`;
                for (const notify of waiters.get(key) || []) notify(message);
                waiters.delete(key);
            });
        });
        const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
        const write = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`);
        const response = (id: number, occurrence = 0): Promise<any> => {
            const matches = responses.filter((message) => message.id === id);
            if (matches[occurrence]) return Promise.resolve(matches[occurrence]);
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`office response ${id}:${occurrence} timeout`)), 10_000);
                const key = `${id}:${occurrence}`;
                const listeners = waiters.get(key) || [];
                listeners.push((message) => { clearTimeout(timer); resolve(message); });
                waiters.set(key, listeners);
            });
        };
        const wrong = { sessionId: 'other', sessionDir: path.join(root, 'other') };
        const own = { sessionId, sessionDir };
        try {
            await ready;
            write({ id: 10, op: 'execute', payload: payload(sessionId, sessionDir, 'cancel-guard'), timeoutMs: 10_000 });
            write({ type: 'cancel', id: 10, ...wrong });
            await expect(response(10)).resolves.toMatchObject({ ok: false, error: { code: 'SESSION_MISMATCH' } });
            write({ type: 'cancel', id: 10 });
            await expect(response(10, 1)).resolves.toMatchObject({ ok: false, error: { code: 'SESSION_MISMATCH' } });
            write({ type: 'cancel', id: 10, ...own });
            await expect(response(10, 2)).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
            write({ id: 20, op: 'ping', ...wrong });
            await expect(response(20)).resolves.toMatchObject({ ok: false, error: { code: 'SESSION_MISMATCH' } });
            write({ id: 21, op: 'shutdown', ...wrong });
            await expect(response(21)).resolves.toMatchObject({ ok: false, error: { code: 'SESSION_MISMATCH' } });
            write({ id: 22, op: 'ping' });
            await expect(response(22)).resolves.toMatchObject({ ok: false, error: { code: 'SESSION_MISMATCH' } });
            write({ id: 23, op: 'shutdown' });
            await expect(response(23)).resolves.toMatchObject({ ok: false, error: { code: 'SESSION_MISMATCH' } });
            write({ id: 24, op: 'ping', ...own });
            await expect(response(24)).resolves.toMatchObject({ ok: true, result: { pong: true, sessionId } });
            write({ id: 25, op: 'shutdown', ...own });
            await expect(response(25)).resolves.toMatchObject({ ok: true, result: { shutdown: true } });
            await expect(exited).resolves.toBe(0);
        } finally {
            if (child.exitCode === null) child.kill();
        }
    }, 30_000);

    it('reuses one PID per session, isolates concurrent sessions and preserves B when A closes', async () => {
        const a = await createClient('session-a');
        const b = await createClient('session-b');
        const [left, right] = await Promise.all([
            a.client.execute(payload('session-a', a.sessionDir, 'A')),
            b.client.execute(payload('session-b', b.sessionDir, 'B')),
        ]);
        const firstPid = a.client.currentPid();
        expect(firstPid).toBeTypeOf('number');
        expect(firstPid).not.toBe(b.client.currentPid());
        expect(JSON.parse(left)).toMatchObject({ sessionId: 'session-a', params: { marker: 'A' } });
        expect(JSON.parse(right)).toMatchObject({ sessionId: 'session-b', params: { marker: 'B' } });

        await a.client.execute(payload('session-a', a.sessionDir, 'A2'));
        expect(a.client.currentPid()).toBe(firstPid);
        await expect(a.client.execute(payload('session-b', b.sessionDir, 'wrong')))
            .rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
        await a.client.shutdown();
        expect(b.client.isRunning()).toBe(true);
        const again = await b.client.execute(payload('session-b', b.sessionDir, 'B2'));
        expect(JSON.parse(again)).toMatchObject({ sessionId: 'session-b', params: { marker: 'B2' } });
    }, 30_000);

    it('carries more than 64KiB of Chinese output as valid NDJSON', async () => {
        const { client, sessionDir } = await createClient('unicode', { OFFICE_WORKER_TEST_LARGE_UNICODE: '1' });
        const output = await client.execute(payload('unicode', sessionDir, 'large'));
        expect(output).toHaveLength(40_000);
        expect(Buffer.byteLength(output, 'utf8')).toBe(120_000);
        expect(output.startsWith('汉')).toBe(true);
    }, 30_000);

    it('kills timed-out and cancelled work and recovers after a crash', async () => {
        const env: NodeJS.ProcessEnv = { OFFICE_WORKER_TEST_DELAY_MS: '1000' };
        const { client, sessionDir } = await createClient('lifecycle', env);
        await expect(client.execute(payload('lifecycle', sessionDir, 'timeout'), { timeoutMs: 50 }))
            .rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });

        env.OFFICE_WORKER_TEST_DELAY_MS = '1000';
        const controller = new AbortController();
        const pending = client.execute(payload('lifecycle', sessionDir, 'cancel'), { signal: controller.signal });
        setTimeout(() => controller.abort(), 20);
        await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
        // 启动期取消不会提交计算；显式关闭旧 worker 后才能让崩溃环境变量生效。
        await client.shutdown();

        env.OFFICE_WORKER_TEST_DELAY_MS = '0';
        env.OFFICE_WORKER_TEST_CRASH = '1';
        await expect(client.execute(payload('lifecycle', sessionDir, 'crash')))
            .rejects.toMatchObject({ code: 'WORKER_EXITED' });
        delete env.OFFICE_WORKER_TEST_CRASH;
        const recovered = await client.execute(payload('lifecycle', sessionDir, 'recovered'));
        expect(JSON.parse(recovered)).toMatchObject({ params: { marker: 'recovered' } });
    }, 30_000);

    it('bounds queued work instead of accepting unlimited Office commands', async () => {
        const { client, sessionDir } = await createClient('queue', { OFFICE_WORKER_TEST_DELAY_MS: '500' }, 1);
        const first = client.execute(payload('queue', sessionDir, 'first'));
        await expect(client.execute(payload('queue', sessionDir, 'second')))
            .rejects.toMatchObject({ code: 'QUEUE_FULL' });
        await expect(first).resolves.toContain('first');
    }, 30_000);
});

describe.skipIf(!hasBinary)('OfficeWorker real officecli integration', () => {
    it('serializes shared-file edits across sessions and isolates temp/default render outputs', async () => {
        const a = await createClient('real-a', { OFFICE_WORKER_TEST_FAKE: '0', OFFICECLI_PATH: binary, OFFICECLI_AUTO_INSTALL: 'false' });
        const b = await createClient('real-b', { OFFICE_WORKER_TEST_FAKE: '0', OFFICECLI_PATH: binary, OFFICECLI_AUTO_INSTALL: 'false' });
        await a.client.execute(payload('real-a', a.sessionDir, 'create', 'office_edit', {
            file: 'shared.docx', create: true,
        }));
        const [editA, editB] = await Promise.all([
            a.client.execute(payload('real-a', a.sessionDir, 'edit-a', 'office_edit', {
                file: 'shared.docx', operations: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'from-session-a' } }],
            })),
            b.client.execute(payload('real-b', b.sessionDir, 'edit-b', 'office_edit', {
                file: 'shared.docx', operations: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'from-session-b' } }],
            })),
        ]);
        expect(editA).toContain('[ok]');
        expect(editB).toContain('[ok]');
        const text = await b.client.execute(payload('real-b', b.sessionDir, 'read', 'office_read', {
            file: 'shared.docx', mode: 'text',
        }));
        expect(text).toContain('from-session-a');
        expect(text).toContain('from-session-b');

        const [renderA, renderB] = await Promise.all([
            a.client.execute(payload('real-a', a.sessionDir, 'render-a', 'office_render', { file: 'shared.docx', mode: 'html' })),
            b.client.execute(payload('real-b', b.sessionDir, 'render-b', 'office_render', { file: 'shared.docx', mode: 'html' })),
        ]);
        const outputA = path.join(a.sessionDir, 'tools', 'office', 'render', 'shared-preview.html');
        const outputB = path.join(b.sessionDir, 'tools', 'office', 'render', 'shared-preview.html');
        expect(outputA).not.toBe(outputB);
        expect(renderA).toContain(outputA);
        expect(renderB).toContain(outputB);
        expect(existsSync(outputA)).toBe(true);
        expect(existsSync(outputB)).toBe(true);
        expect(existsSync(path.join(workspaceRoot, 'shared-preview.html'))).toBe(false);
        for (const sessionDir of [a.sessionDir, b.sessionDir]) {
            const temporary = await fs.readdir(path.join(sessionDir, 'tools', 'office', 'tmp'));
            expect(temporary).toEqual([]);
        }

        await a.client.shutdown();
        const help = await b.client.execute(payload('real-b', b.sessionDir, 'help'));
        expect(help).toContain('[help] officecli');
        await expect(b.client.execute(payload('real-b', b.sessionDir, 'escape', 'office_edit', {
            file: '../escape.docx', create: true,
        }))).rejects.toThrow(/SECURITY_VIOLATION|工作区/);
    }, 180_000);
});
