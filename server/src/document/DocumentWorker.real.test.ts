import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DocumentProcessClient, resolveDocumentWorkerEntry } from '@/document/DocumentProcessClient.js';
import type { DocumentConvertPayload } from '@/document/documentProtocol.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, '__fixtures__');
const clients: DocumentProcessClient[] = [];
let root: string;
let workerEntry: string;

beforeAll(async () => {
    const entry = resolveDocumentWorkerEntry();
    if (!entry) throw new Error('Run pnpm --dir electron run build:document-worker before this test');
    workerEntry = entry;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'document-worker-real-'));
});
afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.shutdown().catch(() => undefined)));
});

async function createClient(
    sessionId: string,
    env: NodeJS.ProcessEnv = {},
    maxQueueSize = 16,
): Promise<{ client: DocumentProcessClient; sessionDir: string }> {
    const sessionDir = path.join(root, sessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const client = new DocumentProcessClient({
        sessionId, sessionDir, entryPath: workerEntry,
        convertTimeoutMs: 10_000, idleTimeoutMs: 0, maxQueueSize, env,
    });
    clients.push(client);
    return { client, sessionDir };
}

function payload(
    sessionId: string,
    sessionDir: string,
    file: string,
    mode: 'quality' | 'fast' = 'quality',
): DocumentConvertPayload {
    return {
        sessionId, sessionDir, mode,
        inputPath: path.join(fixtures, file),
        outputPath: path.join(sessionDir, `${mode}-${file}.md`),
    };
}

describe('DocumentWorker real process', () => {
    it('rejects missing and mismatched control scopes without executing them', async () => {
        const sessionId = 'controls';
        const sessionDir = path.join(root, sessionId);
        await fs.mkdir(sessionDir, { recursive: true });
        const child = spawn(process.execPath, [workerEntry], {
            env: {
                ...process.env,
                AGENT_SESSION_ID: sessionId,
                AGENT_SESSION_DIR: sessionDir,
                DOCUMENT_WORKER_TEST_DELAY_MS: '1000',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        const responses: any[] = [];
        const waiters = new Map<string, Array<(message: any) => void>>();
        const ready = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('document worker ready timeout')), 10_000);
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
                const timer = setTimeout(() => reject(new Error(`document response ${id}:${occurrence} timeout`)), 10_000);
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
            write({ id: 10, op: 'convert', payload: payload(sessionId, sessionDir, 'sample.docx'), timeoutMs: 10_000 });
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

    it('converts DOCX and PPTX with headings, tables and UTF-8 content', async () => {
        const { client, sessionDir } = await createClient('office');
        const docx = await client.convert(payload('office', sessionDir, 'sample.docx'));
        expect(docx.status).toBe('success');
        expect(docx.headings).toBeGreaterThanOrEqual(5);
        expect(docx.tableRows).toBeGreaterThanOrEqual(5);
        expect(docx.preview).toContain('季度产品分析报告');
        expect(docx.preview).toContain('99.1%');
        expect(await fs.readFile(docx.outputPath, 'utf8')).toContain("convertDocument('report.docx')");
        const pptx = await client.convert(payload('office', sessionDir, 'sample.pptx'));
        expect(pptx.headings).toBeGreaterThanOrEqual(5);
        expect(pptx.tableRows).toBeGreaterThanOrEqual(5);
        expect(pptx.preview).toContain('季度产品分析报告');
        expect(client.currentPid()).toBeTypeOf('number');
    }, 30_000);

    it('supports explicit PDF fast degradation and structured quality dependency errors', async () => {
        const { client, sessionDir } = await createClient('pdf');
        const fast = await client.convert(payload('pdf', sessionDir, 'sample.pdf', 'fast'));
        expect(fast.degraded).toBe(true);
        expect(fast.warnings[0]).toContain('不保证标题、表格结构');
        expect(fast.preview).toContain('Docling CPU Evaluation');
        const quality = await client.convert(payload('pdf', sessionDir, 'sample.pdf', 'quality'));
        expect(quality.degraded).toBe(false);
        expect(quality.headings).toBeGreaterThan(0);
        expect(quality.tableRows).toBeGreaterThan(0);
        expect(quality.warnings).toContain('已按页面几何修正 2 个双栏区块的阅读顺序。');
        const markdown = await fs.readFile(quality.outputPath, 'utf8');
        expect(markdown.indexOf('Left column')).toBeLessThan(markdown.indexOf('Right column'));
        expect(markdown.indexOf('Right column')).toBeLessThan(markdown.indexOf('5. Conclusion'));

        const repeated = await client.convert({
            ...payload('pdf', sessionDir, 'sample.pdf', 'quality'),
            outputPath: path.join(sessionDir, 'quality-repeated.md'),
        });
        expect(repeated.status).toBe('success');
        expect(repeated.durationMs).toBeGreaterThan(0);
        expect(await fs.readFile(repeated.outputPath, 'utf8')).toBe(markdown);
    }, 30_000);

    it('isolates concurrent sessions and disposing A does not affect B', async () => {
        const a = await createClient('session-a');
        const b = await createClient('session-b');
        const [left, right] = await Promise.all([
            a.client.convert(payload('session-a', a.sessionDir, 'sample.docx')),
            b.client.convert(payload('session-b', b.sessionDir, 'sample.pptx')),
        ]);
        expect(a.client.currentPid()).not.toBe(b.client.currentPid());
        expect(left.outputPath).not.toBe(right.outputPath);
        expect(left.preview).toContain('```javascript');
        expect(right.preview).not.toContain('```javascript');
        await expect(a.client.convert({
            ...payload('session-b', b.sessionDir, 'sample.docx'),
            sessionId: 'session-b', sessionDir: b.sessionDir,
        })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
        await a.client.shutdown();
        expect(b.client.isRunning()).toBe(true);
        const again = await b.client.convert(payload('session-b', b.sessionDir, 'sample.docx'));
        expect(again.sessionId).toBe('session-b');
    }, 30_000);

    it('runs PDF quality concurrently in two isolated CPU workers', async () => {
        const a = await createClient('pdf-quality-a');
        const b = await createClient('pdf-quality-b');
        const [left, right] = await Promise.all([
            a.client.convert(payload('pdf-quality-a', a.sessionDir, 'sample.pdf', 'quality')),
            b.client.convert(payload('pdf-quality-b', b.sessionDir, 'sample.pdf', 'quality')),
        ]);
        expect(a.client.currentPid()).not.toBe(b.client.currentPid());
        expect(left.outputPath).not.toBe(right.outputPath);
        expect(left.status).toBe('success');
        expect(right.status).toBe('success');
        expect(left.warnings).toContain('已按页面几何修正 2 个双栏区块的阅读顺序。');
        expect(right.warnings).toContain('已按页面几何修正 2 个双栏区块的阅读顺序。');
    }, 60_000);

    it('kills timed-out work and recovers on the next conversion', async () => {
        const env = { DOCUMENT_WORKER_TEST_DELAY_MS: '1000' };
        const { client, sessionDir } = await createClient('timeout', env);
        await expect(client.convert(payload('timeout', sessionDir, 'sample.docx'), { timeoutMs: 50 }))
            .rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
        env.DOCUMENT_WORKER_TEST_DELAY_MS = '0';
        const recovered = await client.convert(payload('timeout', sessionDir, 'sample.docx'));
        expect(recovered.status).toBe('success');
    }, 30_000);

    it('honors cancellation and restarts after a worker crash', async () => {
        const env: NodeJS.ProcessEnv = { DOCUMENT_WORKER_TEST_DELAY_MS: '1000' };
        const { client, sessionDir } = await createClient('lifecycle', env);
        const controller = new AbortController();
        const pending = client.convert(payload('lifecycle', sessionDir, 'sample.docx'), { signal: controller.signal });
        setTimeout(() => controller.abort(), 20);
        await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
        // 启动期取消不会提交计算，也不会重启 worker；显式关闭后才能让崩溃环境变量生效。
        await client.shutdown();
        env.DOCUMENT_WORKER_TEST_DELAY_MS = '0';
        env.DOCUMENT_WORKER_TEST_CRASH = '1';
        await expect(client.convert(payload('lifecycle', sessionDir, 'sample.docx')))
            .rejects.toMatchObject({ code: 'WORKER_EXITED' });
        delete env.DOCUMENT_WORKER_TEST_CRASH;
        const recovered = await client.convert(payload('lifecycle', sessionDir, 'sample.docx'));
        expect(recovered.status).toBe('success');
    }, 30_000);

    it('bounds queued work instead of accepting unlimited conversions', async () => {
        const env = { DOCUMENT_WORKER_TEST_DELAY_MS: '500' };
        const { client, sessionDir } = await createClient('queue', env, 1);
        const first = client.convert(payload('queue', sessionDir, 'sample.docx'));
        await expect(client.convert(payload('queue', sessionDir, 'sample.pptx')))
            .rejects.toMatchObject({ code: 'QUEUE_FULL' });
        await expect(first).resolves.toMatchObject({ status: 'success' });
    }, 30_000);
});
