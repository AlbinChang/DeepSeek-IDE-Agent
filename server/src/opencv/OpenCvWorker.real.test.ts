/**
 * opencv4Worker 真实进程测试：真正 spawn bundle，验证 NDJSON 协议、像素结果与视频链路。
 * 与 ImageWorker.real.test.ts 同构；ffmpeg 相关用例在缺失时自动跳过。
 */
import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { OpenCvProcessClient, resolveOpenCvWorkerEntry } from './OpenCvProcessClient.js';
import { OPENCV_ERROR_CODES } from './opencvProtocol.js';
import { probeFfmpeg } from './videoFaceSwap.js';

const execFileAsync = promisify(execFile);
const workerEntry = resolveOpenCvWorkerEntry(path.resolve(process.cwd(), '../electron/dist/workers/opencv4Worker.cjs'));

let tempDir = '';
let cores: OpenCvProcessClient[] = [];
let ffmpegAvailable = false;

beforeAll(async () => {
    ffmpegAvailable = (await probeFfmpeg(true)).available;
});

beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencv-real-'));
});

afterEach(async () => {
    await Promise.allSettled(cores.map((c) => c.shutdown()));
    cores = [];
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}, 60_000);

afterAll(async () => {
    await OpenCvProcessClient.shutdownAll();
});

function newClient(sessionId = 'ocv-test'): OpenCvProcessClient {
    const client = new OpenCvProcessClient({ sessionId, sessionDir: tempDir }, {
        entryPath: workerEntry ?? undefined,
        idleTimeoutMs: 0,
    });
    cores.push(client);
    return client;
}

async function makeSource(name = 'source.png', w = 320, h = 240): Promise<string> {
    const file = path.join(tempDir, name);
    await sharp({ create: { width: w, height: h, channels: 3, background: { r: 90, g: 110, b: 130 } } })
        .composite([{
            input: await sharp({ create: { width: 90, height: 90, channels: 3, background: { r: 30, g: 30, b: 200 } } }).png().toBuffer(),
            left: 115,
            top: 75,
        }])
        .png()
        .toFile(file);
    return file;
}

async function makeFace(color = { r: 235, g: 40, b: 45 }, name = 'face.png'): Promise<string> {
    const file = path.join(tempDir, name);
    await sharp({ create: { width: 60, height: 60, channels: 3, background: color } }).png().toFile(file);
    return file;
}

async function readPixel(file: string, x: number, y: number) {
    const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const idx = (y * info.width + x) * 4;
    return { r: data[idx], g: data[idx + 1], b: data[idx + 2] };
}

const entryExists = Boolean(workerEntry && existsSync(workerEntry));

describe.skipIf(!entryExists)('opencv4Worker 入口解析', () => {
    it('能从源码/打包布局里定位 bundle', () => {
        expect(workerEntry).toBeTruthy();
        expect(workerEntry!.endsWith('opencv4Worker.cjs')).toBe(true);
    });
});

describe.skipIf(!entryExists)('真实 OpenCV 进程', () => {
    it('probe 报告能力边界与 ffmpeg 状态', async () => {
        const client = newClient();
        const result = await client.probe() as any;
        expect(result.capabilities.Mat).toBe(true);
        expect(result.capabilities.resize).toBe(true);
        expect(result.capabilities.ellipse).toBe(true);
        expect(result.capabilities.gaussianBlur).toBe(true);
        // 明确的能力边界：不能假装支持
        expect(result.capabilities.seamlessClone).toBe(false);
        expect(typeof result.pid).toBe('number');
        expect(result.ffmpeg.available).toBe(ffmpegAvailable);
    }, 60_000);

    it('单图换脸：产物落盘、尺寸不变、框内变红、框外不变', async () => {
        const client = newClient();
        const source = await makeSource();
        const face = await makeFace();
        const outputDir = path.join(tempDir, 'out');
        const result = await client.call('swap_image', {
            sourcePath: source,
            facePath: face,
            params: { faceBox: { x: 115, y: 75, width: 90, height: 90 } },
            outputDir,
            outputName: 'single',
        }) as any;

        expect(result.outputPath).toBe(path.join(outputDir, 'single.png'));
        const meta = await sharp(result.outputPath).metadata();
        expect(meta.width).toBe(320);
        expect(meta.height).toBe(240);
        const center = await readPixel(result.outputPath, 160, 120);
        expect(center.r).toBeGreaterThan(190);
        expect(center.g).toBeLessThan(80);
        const corner = await readPixel(result.outputPath, 5, 5);
        expect(corner).toEqual({ r: 90, g: 110, b: 130 });
        expect(result.stats.changedRatio).toBeGreaterThan(0.05);
    }, 120_000);

    it('jpeg 输出格式生效', async () => {
        const client = newClient();
        const result = await client.call('swap_image', {
            sourcePath: await makeSource(),
            facePath: await makeFace(),
            params: { faceBox: { x: 115, y: 75, width: 90, height: 90 } },
            outputDir: path.join(tempDir, 'out-jpg'),
            outputName: 'as-jpeg',
            format: 'jpeg',
        }) as any;
        expect(result.outputPath.endsWith('.jpg')).toBe(true);
        expect((await sharp(result.outputPath).metadata()).format).toBe('jpeg');
    }, 120_000);

    it('批量：单张坏图不中断整批', async () => {
        const client = newClient();
        const goodA = await makeSource('a.png');
        const goodB = await makeSource('b.png');
        const face = await makeFace();
        const box = { faceBox: { x: 115, y: 75, width: 90, height: 90 } };
        const result = await client.call('swap_batch', {
            items: [
                { sourcePath: goodA, facePath: face, params: box, outputDir: path.join(tempDir, 'batch'), outputName: 'b1' },
                { sourcePath: path.join(tempDir, 'missing.png'), facePath: face, params: box, outputDir: path.join(tempDir, 'batch'), outputName: 'b2' },
                { sourcePath: goodB, facePath: face, params: box, outputDir: path.join(tempDir, 'batch'), outputName: 'b3' },
            ],
        }) as any;
        expect(result.succeeded).toBe(2);
        expect(result.failed).toBe(1);
        expect(result.errors[0].code).toBe(OPENCV_ERROR_CODES.inputMissing);
        expect(existsSync(path.join(tempDir, 'batch', 'b1.png'))).toBe(true);
        expect(existsSync(path.join(tempDir, 'batch', 'b3.png'))).toBe(true);
    }, 180_000);

    it('缺失输入与非数字人脸框给出明确错误码', async () => {
        const client = newClient();
        const missing = await client.call('swap_image', {
            sourcePath: path.join(tempDir, 'nope.png'),
            facePath: await makeFace(),
            params: { faceBox: { x: 0, y: 0, width: 10, height: 10 } },
            outputDir: tempDir,
            outputName: 'x',
        }).catch((error) => error);
        expect(missing.code).toBe(OPENCV_ERROR_CODES.inputMissing);

        const badBox = await client.call('swap_image', {
            sourcePath: await makeSource(),
            facePath: await makeFace(),
            params: { faceBox: { x: 'a', y: 0, width: 10, height: 10 } },
            outputDir: tempDir,
            outputName: 'y',
        }).catch((error) => error);
        expect(badBox.code).toBe(OPENCV_ERROR_CODES.invalidFaceBox);
    }, 120_000);

    it('已 abort 的请求不启动 worker', async () => {
        const client = newClient();
        const controller = new AbortController();
        controller.abort();
        await expect(client.call('swap_image', {}, { signal: controller.signal }))
            .rejects.toMatchObject({ code: OPENCV_ERROR_CODES.cancelled });
        expect(client.isRunning()).toBe(false);
    });

    it('scope 为空时拒绝创建客户端', () => {
        expect(() => new OpenCvProcessClient({ sessionId: '', sessionDir: tempDir })).toThrow(/sessionId.*sessionDir/);
        expect(() => OpenCvProcessClient.getInstance({ sessionId: 'x', sessionDir: ' ' })).toThrow(/sessionId.*sessionDir/);
    });

    it('异 scope 的 worker PID 与产物目录互相隔离', async () => {
        const dirA = path.join(tempDir, 'sa');
        const dirB = path.join(tempDir, 'sb');
        await fs.mkdir(dirA, { recursive: true });
        await fs.mkdir(dirB, { recursive: true });
        const clientA = OpenCvProcessClient.getInstance({ sessionId: 'ocv-A', sessionDir: dirA }, { entryPath: workerEntry ?? undefined, idleTimeoutMs: 0 });
        const clientB = OpenCvProcessClient.getInstance({ sessionId: 'ocv-B', sessionDir: dirB }, { entryPath: workerEntry ?? undefined, idleTimeoutMs: 0 });
        cores.push(clientA, clientB);
        const source = await makeSource('shared.png');
        const face = await makeFace();
        const params = { faceBox: { x: 115, y: 75, width: 90, height: 90 } };
        const [a, b] = await Promise.all([
            clientA.call('swap_image', { sourcePath: source, facePath: face, params, outputDir: dirA, outputName: 'x' }),
            clientB.call('swap_image', { sourcePath: source, facePath: face, params, outputDir: dirB, outputName: 'y' }),
        ]) as any[];
        expect(clientA.currentPid()).not.toBe(clientB.currentPid());
        expect(a.outputPath.startsWith(dirA)).toBe(true);
        expect(b.outputPath.startsWith(dirB)).toBe(true);
    }, 180_000);

    it('视频换脸：抽帧→逐帧→重编码，帧数一致且临时帧被清理', async () => {
        if (!ffmpegAvailable) {
            console.warn('跳视频用例：本机无 ffmpeg');
            return;
        }
        const videoPath = path.join(tempDir, 'clip.mp4');
        await execFileAsync('ffmpeg', [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=1',
            '-pix_fmt', 'yuv420p', videoPath,
        ], { timeout: 60_000, windowsHide: true });

        const client = newClient('ocv-video');
        const outputDir = path.join(tempDir, 'vout');
        const result = await client.call('swap_video', {
            videoPath,
            facePath: await makeFace(),
            params: { faceBox: { x: 115, y: 75, width: 90, height: 90 } },
            outputDir,
            outputName: 'out',
            maxFrames: 10,
        }, { timeoutMs: 180_000 }) as any;

        expect(result.framesProcessed).toBe(10);
        expect(result.outputPath.endsWith('.mp4')).toBe(true);
        const stat = await fs.stat(result.outputPath);
        expect(stat.size).toBeGreaterThan(1000);
        expect(result.video.fps).toBe(10);
        expect(result.video.width).toBe(320);
        const leftovers = (await fs.readdir(outputDir)).filter((n) => n.startsWith('.cvframes-'));
        expect(leftovers).toEqual([]);
    }, 300_000);
});