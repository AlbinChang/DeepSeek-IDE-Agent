import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    convertImageBatch,
    IMAGE_SINGLE_INPUT_LIMIT_BYTES,
    IMAGE_TARGET_WIDTH,
    IMAGE_TOKENS_PER_SLICE,
    IMAGE_TOTAL_BASE64_LIMIT_BYTES,
} from '@/image/imageConversion.js';
import { ImageProcessClient } from '@/image/ImageProcessClient.js';
import { IMAGE_ERROR_CODES } from '@/image/imageProtocol.js';
import { prepareVisionImages } from '@/image/VisionImageService.js';

let tempDir = '';
const workerEntry = path.resolve(process.cwd(), '../electron/dist/workers/imageWorker.cjs');

beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'image-real-worker-'));
});

afterEach(async () => {
    // Windows 上 sharp/安全扫描可能短暂持有刚写完的 WebP；清理重试不属于转换逻辑。
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}, 60_000);

async function makeImage(name: string, width: number, height: number, format: 'png' | 'jpeg' = 'png') {
    const filePath = path.join(tempDir, name);
    const pipeline = sharp({
        create: {
            width,
            height,
            channels: 3,
            background: { r: 40, g: 120, b: 210 },
        },
    });
    if (format === 'jpeg') await pipeline.jpeg({ quality: 82 }).toFile(filePath);
    else await pipeline.png().toFile(filePath);
    return filePath;
}

describe('真实图像转换核心', () => {
    it('小图放大到宽 1024，保持宽高比并输出单片 WebP', async () => {
        const input = await makeImage('small.png', 32, 16);
        const outputDir = path.join(tempDir, 'out-small');
        const result = await convertImageBatch({ inputs: [{ path: input }], outputDir, idPrefix: 'small' });

        expect(result.images).toHaveLength(1);
        expect(result.totalSlices).toBe(1);
        expect(result.images[0].resizedWidth).toBe(IMAGE_TARGET_WIDTH);
        expect(result.images[0].resizedHeight).toBe(512);
        expect(result.totalEstimatedTokens).toBe(IMAGE_TOKENS_PER_SLICE);
        const output = await sharp(await fs.readFile(result.images[0].slices[0].filePath)).metadata();
        expect(output).toMatchObject({ width: 1024, height: 512, format: 'webp' });
    });

    it('缩放后高度超过 1024 时按 1..N 竖向分片', async () => {
        const input = await makeImage('tall.png', 400, 2400);
        const outputDir = path.join(tempDir, 'out-tall');
        const result = await convertImageBatch({ inputs: [{ path: input }], outputDir, idPrefix: 'tall' });

        expect(result.images[0].resizedHeight).toBe(6144);
        expect(result.totalSlices).toBe(6);
        expect(result.images[0].slices.map((slice) => slice.index)).toEqual([1, 2, 3, 4, 5, 6]);
        for (const slice of result.images[0].slices) {
            expect(path.basename(slice.filePath)).toContain(`-part${slice.index}.webp`);
            const metadata = await sharp(await fs.readFile(slice.filePath)).metadata();
            expect(metadata.width).toBe(1024);
            expect(slice.height).toBe(1024);
        }
    });

    it('格式按内容嗅探，伪装扩展名与非图片会明确失败', async () => {
        const input = await makeImage('actual-jpeg.jpg', 64, 64, 'jpeg');
        const fake = path.join(tempDir, 'fake.png');
        await fs.writeFile(fake, 'not an image', 'utf8');
        await expect(convertImageBatch({
            inputs: [{ path: input }, { path: fake }],
            outputDir: path.join(tempDir, 'out-invalid'),
            idPrefix: 'invalid',
        })).rejects.toMatchObject({ code: IMAGE_ERROR_CODES.unsupportedFormat });
    });

    it('转换后总量达到阈值立即熔断，生产默认上限为 48MiB', async () => {
        const input = await makeImage('limit.png', 64, 64);
        expect(IMAGE_TOTAL_BASE64_LIMIT_BYTES).toBe(48 * 1024 * 1024);
        expect(IMAGE_SINGLE_INPUT_LIMIT_BYTES).toBe(32 * 1024 * 1024);
        await expect(convertImageBatch({
            inputs: [{ path: input }],
            outputDir: path.join(tempDir, 'out-limit'),
            idPrefix: 'limit',
            totalBase64LimitBytes: 1,
        })).rejects.toMatchObject({
            code: IMAGE_ERROR_CODES.sizeLimitExceeded,
            message: expect.stringContaining('超过 48MB'),
        });
    });
});

describe('独立图像转换进程', () => {
    it('已取消的请求不会启动 worker', async () => {
        const client = new ImageProcessClient({ sessionId: 'image-test', sessionDir: tempDir }, { entryPath: workerEntry, idleTimeoutMs: 0 });
        const controller = new AbortController();
        controller.abort();
        await expect(client.convert({
            inputs: [{ path: path.join(tempDir, 'unused.png') }],
            outputDir: path.join(tempDir, 'out-cancel'),
            idPrefix: 'cancel',
        }, { signal: controller.signal })).rejects.toMatchObject({ code: IMAGE_ERROR_CODES.cancelled });
        expect(client.isRunning()).toBe(false);
    });

    it('scope 缺失或为空时拒绝创建客户端，生产无默认全局池', () => {
        expect(() => new ImageProcessClient(undefined as any)).toThrow(/sessionId.*sessionDir/);
        expect(() => new ImageProcessClient({ sessionId: ' ', sessionDir: tempDir })).toThrow(/sessionId.*sessionDir/);
        expect(() => ImageProcessClient.getInstance({ sessionId: 'missing-dir', sessionDir: '' })).toThrow(/sessionId.*sessionDir/);
    });

    it('池只复用同 scope，异 scope 客户端、PID 与输出目录均隔离', async () => {
        const scopeA = { sessionId: 'image-A', sessionDir: path.join(tempDir, 'session-A') };
        const scopeB = { sessionId: 'image-B', sessionDir: path.join(tempDir, 'session-B') };
        const pooledA = ImageProcessClient.getInstance(scopeA, { entryPath: workerEntry, idleTimeoutMs: 0 });
        expect(ImageProcessClient.getInstance(scopeA)).toBe(pooledA);
        const clientB = ImageProcessClient.getInstance(scopeB, { entryPath: workerEntry, idleTimeoutMs: 0 });
        expect(clientB).not.toBe(pooledA);
        const input = await makeImage('shared-source.png', 48, 48);
        try {
            const [resultA, resultB] = await Promise.all([
                pooledA.convert({ inputs: [{ path: input }], outputDir: path.join(scopeA.sessionDir, 'images'), idPrefix: 'a' }),
                clientB.convert({ inputs: [{ path: input }], outputDir: path.join(scopeB.sessionDir, 'images'), idPrefix: 'b' }),
            ]);
            expect(pooledA.currentPid).toBeDefined();
            expect(clientB.currentPid).toBeDefined();
            expect(pooledA.currentPid()).not.toBe(clientB.currentPid());
            expect(resultA.images[0].slices[0].filePath.startsWith(scopeA.sessionDir)).toBe(true);
            expect(resultB.images[0].slices[0].filePath.startsWith(scopeB.sessionDir)).toBe(true);

            const pidB = clientB.currentPid();
            await pooledA.shutdown();
            expect(clientB.isRunning()).toBe(true);
            expect(clientB.currentPid()).toBe(pidB);
            const afterA = await clientB.convert({
                inputs: [{ path: input }],
                outputDir: path.join(scopeB.sessionDir, 'images-after-a'),
                idPrefix: 'b-after-a',
            });
            expect(afterA.images[0].slices[0].filePath.startsWith(scopeB.sessionDir)).toBe(true);
            expect(clientB.currentPid()).toBe(pidB);
        } finally {
            await Promise.allSettled([pooledA.shutdown(), clientB.shutdown()]);
        }
    });

    it('ready 上报异 session 时拒绝启动并回收 worker', async () => {
        const rogueEntry = path.join(tempDir, 'rogue-image-worker.cjs');
        await fs.writeFile(rogueEntry, `process.stdout.write(JSON.stringify({
            type: 'ready', protocolVersion: 1, pid: process.pid, node: process.version,
            sessionId: 'other-session', sessionDir: __dirname
        }) + '\\n')`, 'utf8');
        const client = new ImageProcessClient(
            { sessionId: 'expected-session', sessionDir: tempDir },
            { entryPath: rogueEntry, idleTimeoutMs: 0 },
        );
        await expect(client.convert({
            inputs: [{ path: path.join(tempDir, 'unused.png') }],
            outputDir: path.join(tempDir, 'out'),
            idPrefix: 'rogue',
        })).rejects.toMatchObject({ code: IMAGE_ERROR_CODES.workerUnavailable, message: expect.stringContaining('session 不匹配') });
    });

    it('20 张图片在独立进程中转换并直接生成 DeepSeek 可用 blocks', { timeout: 60_000 }, async () => {
        const inputs = await Promise.all(Array.from({ length: 20 }, async (_, index) => ({
            path: await makeImage(
                `stress-${String(index + 1).padStart(2, '0')}.jpg`,
                320 + (index % 3) * 40,
                240 + (index % 4) * 30,
                'jpeg',
            ),
            origin: 'path' as const,
        })));
        const client = new ImageProcessClient({ sessionId: 'image-test', sessionDir: tempDir }, { entryPath: workerEntry, idleTimeoutMs: 0 });
        const beforeRss = process.memoryUsage().rss;
        const startedAt = performance.now();
        try {
            const batch = await prepareVisionImages({
                inputs,
                outputDir: path.join(tempDir, 'out-stress'),
                idPrefix: 'stress20',
                client,
            });
            const elapsedMs = performance.now() - startedAt;
            const workerPid = client.currentPid();
            expect(workerPid).toBeDefined();
            expect(workerPid).not.toBe(process.pid);
            expect(batch.items).toHaveLength(20);
            expect(batch.totalSlices).toBeGreaterThanOrEqual(20);
            expect(batch.blocks).toHaveLength(batch.totalSlices);
            expect(batch.totalEstimatedTokens).toBe(batch.totalSlices * IMAGE_TOKENS_PER_SLICE);
            expect(batch.totalBase64Bytes).toBeGreaterThan(0);
            expect(batch.totalBase64Bytes).toBeLessThan(IMAGE_TOTAL_BASE64_LIMIT_BYTES);
            expect(batch.items.every((item) => item.resizedWidth === 1024
                && item.slices.every((slice) => slice.height <= 1024))).toBe(true);
            for (const block of batch.blocks) {
                expect(block.image_url.url.startsWith('data:image/webp;base64,')).toBe(true);
                const buffer = Buffer.from(block.image_url.url.split(',')[1], 'base64');
                expect(buffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
                expect(buffer.subarray(8, 12).toString('ascii')).toBe('WEBP');
            }
            const rssDelta = process.memoryUsage().rss - beforeRss;
            // 调用方只组装小块 base64；异常内存增长意味着计算泄漏到了调度进程。
            expect(rssDelta).toBeLessThan(512 * 1024 * 1024);
            console.log(`[image-20-stress] ${JSON.stringify({
                images: batch.items.length,
                slices: batch.totalSlices,
                totalBase64Bytes: batch.totalBase64Bytes,
                estimatedTokens: batch.totalEstimatedTokens,
                elapsedMs: Math.round(elapsedMs),
                workerPid,
                schedulerPid: process.pid,
                rssDeltaBytes: rssDelta,
            })}`);
            expect(elapsedMs).toBeLessThan(60_000);
        } finally {
            await client.shutdown();
        }
        expect(client.isRunning()).toBe(false);
    });
});
