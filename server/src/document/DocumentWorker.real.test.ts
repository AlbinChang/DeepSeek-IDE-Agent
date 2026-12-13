import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import sharp from 'sharp';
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
    convertTimeoutMs = 10_000,
): Promise<{ client: DocumentProcessClient; sessionDir: string }> {
    const sessionDir = path.join(root, sessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const client = new DocumentProcessClient({
        sessionId, sessionDir, entryPath: workerEntry,
        convertTimeoutMs, idleTimeoutMs: 0, maxQueueSize, env,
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

/** 生成一份只含标题和大幅图片的真实 PDF，避免把二进制测试夹具提交进仓库。 */
async function createImagePdf(): Promise<string> {
    const jpeg = await sharp({
        create: { width: 480, height: 240, channels: 3, background: { r: 30, g: 120, b: 210 } },
    }).composite([{
        input: Buffer.from('<svg width="480" height="240"><rect width="480" height="240" fill="#1e78d2"/><circle cx="240" cy="120" r="80" fill="#ffd54f"/></svg>'),
        top: 0, left: 0,
    }]).jpeg().toBuffer();
    const encoder = new TextEncoder();
    const text = 'BT /F1 20 Tf 50 790 Td (PDF image fixture) ET\nq 480 0 0 240 50 480 cm /Im1 Do Q\n';
    const objects: Array<string | null> = [
        null,
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 4 0 R >> >> /Contents 6 0 R >>',
        null,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        null,
    ];
    const bodies = objects.map(value => value === null ? null : encoder.encode(value));
    bodies[4] = Buffer.concat([
        encoder.encode(`<< /Type /XObject /Subtype /Image /Width 480 /Height 240 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`),
        jpeg,
        encoder.encode('\nendstream'),
    ]);
    bodies[6] = Buffer.concat([
        encoder.encode(`<< /Length ${encoder.encode(text).length} >>\nstream\n`),
        encoder.encode(text),
        encoder.encode('endstream'),
    ]);
    const chunks: Uint8Array[] = [encoder.encode('%PDF-1.4\n')];
    const offsets = [0];
    let offset = chunks[0].length;
    for (let index = 1; index < bodies.length; index += 1) {
        offsets.push(offset);
        const head = encoder.encode(`${index} 0 obj\n`);
        const tail = encoder.encode('\nendobj\n');
        chunks.push(head, bodies[index]!, tail);
        offset += head.length + bodies[index]!.length + tail.length;
    }
    const xref = offset;
    chunks.push(encoder.encode(
        `xref\n0 8\n0000000000 65535 f \n${offsets.slice(1).map(value => `${String(value).padStart(10, '0')} 00000 n \n`).join('')}`
        + `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
    ));
    const filePath = path.join(root, 'image-fixture.pdf');
    await fs.writeFile(filePath, Buffer.concat(chunks));
    return filePath;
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

    it('exports PDF pictures as referenced assets beside the Markdown output', async () => {
        const { client, sessionDir } = await createClient('pdf-image');
        const inputPath = await createImagePdf();
        const outputPath = path.join(sessionDir, 'tools', 'document-markdown', 'report-abc.md');
        const result = await client.convert({
            sessionId: 'pdf-image', sessionDir, inputPath, outputPath, mode: 'quality',
        });

        expect(result.imageCount).toBe(1);
        expect(result.imageBytes).toBeGreaterThan(100);
        expect(result.imagePlaceholders).toBe(0);
        expect(result.assetsDir).toBe(path.join(path.dirname(outputPath), 'report-abc-assets'));
        const markdown = await fs.readFile(outputPath, 'utf8');
        expect(markdown).not.toContain('<!-- image -->');
        const reference = markdown.match(/!\[[^\]]*\]\(([^)]+)\)/);
        expect(reference).not.toBeNull();
        const imagePath = path.resolve(path.dirname(outputPath), reference![1]);
        expect(imagePath).toBe(path.join(result.assetsDir!, 'image_000000.png'));
        const bytes = await fs.readFile(imagePath);
        expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        expect(bytes.length).toBe(result.imageBytes);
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
        // PDF quality 是 CPU 重活；并行全量负载下 10s 不够，用例层面放宽到 30s。
        const a = await createClient('pdf-quality-a', {}, 16, 30_000);
        const b = await createClient('pdf-quality-b', {}, 16, 30_000);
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
    }, 60_000);

    it('连续多轮「超时 → 重启 → 成功」不会把旧进程的迟到 exit 算到新请求上', async () => {
        // 回归：stop() 的 800ms 宽限可能先于 exit 到期并启动新进程；
        // 旧进程稍后 emit('exit') 时曾无差别清空 child/startPromise 并 rejectAll，
        // 把新进程正在执行的转换以 WORKER_EXITED 错误终结。
        const env = { DOCUMENT_WORKER_TEST_DELAY_MS: '1000' };
        const { client, sessionDir } = await createClient('timeout-loop', env);
        for (let round = 0; round < 3; round++) {
            await expect(client.convert(payload('timeout-loop', sessionDir, 'sample.docx'), { timeoutMs: 50 }))
                .rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
            const recovered = await client.convert(payload('timeout-loop', sessionDir, 'sample.docx'));
            expect(recovered.status, `round ${round}`).toBe('success');
            expect(client.isRunning(), `round ${round}`).toBe(true);
        }
    }, 120_000);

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
