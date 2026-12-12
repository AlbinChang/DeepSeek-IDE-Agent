/**
 * OpenCV 计算 Worker 进程入口（独立进程，NDJSON over stdio）。
 *
 * 与 imageWorker 同构：stdout 只写协议消息，日志一律走 stderr。
 * 所有 OpenCV / sharp / ffmpeg 重计算都发生在本进程，Agent 侧只做工具调度。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

import sharp from 'sharp';
import { cv } from 'opencv-wasm';

import {
    OPENCV_ERROR_CODES,
    OPENCV_MAX_MESSAGE_BYTES,
    OPENCV_PROTOCOL_VERSION,
    OpenCvToolError,
    isOpenCvClientMessage,
    type OpenCvResponse,
    type OpenCvWorkerMessage,
    type SwapBatchPayload,
    type SwapImagePayload,
    type SwapVideoPayload,
} from './opencvProtocol.js';
import { mapWithConcurrency, resolveSwapConcurrency, swapFaceOnImage, swapFacesOnImage, type SwapFaceOptions } from './swapEngine.js';
import { checkVideoSwapCapability, probeFfmpeg, swapFaceInVideo } from './videoFaceSwap.js';

const startedAt = Date.now();
const sessionId = process.env.OPENCV_SESSION_ID?.trim() || '';
const sessionDir = process.env.OPENCV_SESSION_DIR?.trim() || '';
if (!sessionId || !sessionDir) {
    throw new Error('opencv4Worker 需要非空 OPENCV_SESSION_ID 和 OPENCV_SESSION_DIR，禁止全局共享 worker');
}
const sessionScope = { sessionId, sessionDir };

function send(message: OpenCvWorkerMessage): void {
    try {
        process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
        // stdout 已断开，进程即将退出
    }
}

function sendLog(level: 'info' | 'warn' | 'error', message: string): void {
    process.stderr.write(`[opencv-worker ${level}] ${message}\n`);
}

function sendProgress(id: number, stage: string, current: number, total: number): void {
    send({
        ...sessionScope,
        type: 'progress',
        id,
        stage,
        current,
        total,
        ...(total > 0 ? { ratio: Number((current / total).toFixed(4)) } : {}),
    });
}

// 依赖可能向 stdout 打印，必须全部转向 stderr，避免污染协议通道。
console.log = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(' ')}\n`);
};
console.info = console.log;
console.debug = console.log;
console.warn = console.log;
console.error = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(' ')}\n`);
};

const inFlight = new Map<number, { controller: AbortController; timer?: NodeJS.Timeout }>();
let closing = false;

function sanitizeName(name: string, fallback: string): string {
    const base = String(name || '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 96);
    return base || fallback;
}

/** 原子写：先写临时文件再 rename，避免崩溃时留下半个 PNG。 */
async function writeAtomic(file: string, data: Buffer): Promise<void> {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
}

function toSwapOptions(params: SwapImagePayload['params']): SwapFaceOptions {
    if (!params?.faceBox) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidFaceBox, '缺少 faceBox：需要 x/y/width/height');
    }
    const { faceBox } = params;
    if (![faceBox.x, faceBox.y, faceBox.width, faceBox.height].every((v) => Number.isFinite(Number(v)))) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidFaceBox, 'faceBox 的 x/y/width/height 必须是有限数字');
    }
    return {
        faceBox,
        featherPx: params.featherPx,
        scale: params.scale,
        offsetX: params.offsetX,
        offsetY: params.offsetY,
    };
}

async function assertFile(file: string, label: string): Promise<void> {
    try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) throw new OpenCvToolError(OPENCV_ERROR_CODES.inputMissing, `${label}不是文件：${file}`);
    } catch (error) {
        if (error instanceof OpenCvToolError) throw error;
        throw new OpenCvToolError(OPENCV_ERROR_CODES.inputMissing, `${label}不存在或不可读：${file}`);
    }
}

async function doSwapImage(payload: SwapImagePayload, signal: AbortSignal): Promise<unknown> {
    const sourcePath = String(payload.sourcePath || '');
    const facePath = String(payload.facePath || '');
    if (!sourcePath || !facePath) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidRequest, 'swap_image 需要 sourcePath 与 facePath');
    }
    await assertFile(sourcePath, '源图片');
    await assertFile(facePath, '目标脸图片');
    const outputDir = path.resolve(String(payload.outputDir || sessionDir));
    await fs.mkdir(outputDir, { recursive: true });
    const outputName = sanitizeName(String(payload.outputName || 'swapped'), 'swapped');
    const format = payload.format === 'jpeg' ? 'jpeg' : 'png';

    if (signal.aborted) throw new OpenCvToolError(OPENCV_ERROR_CODES.cancelled, '图片换脸已取消');

    const [source, face] = await Promise.all([fs.readFile(sourcePath), fs.readFile(facePath)]);
    // 直接把目标格式交给 swapEngine：需要 jpeg 时不再"先出 PNG 再转一次"
    const result = await swapFaceOnImage(source, face, {
        ...toSwapOptions(payload.params),
        format,
        jpegQuality: 92,
    });
    const data = result.data;
    const outputPath = path.join(outputDir, `${outputName}.${format === 'jpeg' ? 'jpg' : 'png'}`);
    await writeAtomic(outputPath, data);

    return {
        outputPath,
        bytes: data.length,
        format,
        stats: result.stats,
    };
}

async function doSwapBatch(payload: SwapBatchPayload, signal: AbortSignal, id: number): Promise<unknown> {
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (items.length === 0) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidRequest, 'swap_batch 的 items 不能为空');
    }
    // 每张图独立（各有自己的输出路径），并发处理不会互相覆盖；
    // 结果按输入下标对齐，保持与串行版本一致的返回顺序。
    const concurrency = resolveSwapConcurrency(items.length);
    let completed = 0;
    const outcomes = await mapWithConcurrency(items, concurrency, async (item) => {
        if (signal.aborted) throw new OpenCvToolError(OPENCV_ERROR_CODES.cancelled, '批量换脸已取消');
        try {
            return await doSwapImage(item, signal);
        } finally {
            completed += 1;
            sendProgress(id, 'batch', completed, items.length);
        }
    });

    // 取消要整体上抛（不然会被当成"部分失败"继续跑完）
    for (const outcome of outcomes) {
        if (!outcome.ok && outcome.error instanceof OpenCvToolError
            && outcome.error.code === OPENCV_ERROR_CODES.cancelled) {
            throw outcome.error;
        }
    }

    const results: unknown[] = [];
    const errors: Array<{ index: number; code: string; message: string }> = [];
    for (const outcome of outcomes) {
        if (outcome.ok) {
            results.push(outcome.value);
            continue;
        }
        // 单张失败不中断整批：批量场景里个别坏图不该让整个任务失败
        errors.push({
            index: outcome.index,
            code: outcome.error instanceof OpenCvToolError ? outcome.error.code : OPENCV_ERROR_CODES.swapFailed,
            message: (outcome.error as Error)?.message || String(outcome.error),
        });
    }
    return { results, errors, total: items.length, succeeded: results.length, failed: errors.length };
}

async function doMultiFace(payload: Record<string, unknown>): Promise<unknown> {
    // 一张图上多个不同的人脸（每个框配一张目标脸）
    const sourcePath = String(payload.sourcePath || '');
    await assertFile(sourcePath, '源图片');
    const targets = Array.isArray(payload.targets) ? payload.targets as Array<{ facePath: string; params: SwapImagePayload['params'] }> : [];
    const faces: Array<{ face: Buffer; options: SwapFaceOptions }> = [];
    for (const target of targets) {
        await assertFile(String(target.facePath || ''), '目标脸图片');
        faces.push({ face: await fs.readFile(String(target.facePath)), options: toSwapOptions(target.params) });
    }
    const result = await swapFacesOnImage(await fs.readFile(sourcePath), faces);
    const outputDir = path.resolve(String(payload.outputDir || sessionDir));
    await fs.mkdir(outputDir, { recursive: true });
    const outputName = sanitizeName(String(payload.outputName || 'multi_swapped'), 'multi_swapped');
    const outputPath = path.join(outputDir, `${outputName}.png`);
    await writeAtomic(outputPath, result.data);
    return { outputPath, bytes: result.data.length, faces: faces.length, stats: result.stats };
}

async function doProbe(): Promise<unknown> {
    const capabilities = {
        Mat: typeof cv.Mat === 'function',
        resize: typeof cv.resize === 'function',
        ellipse: typeof cv.ellipse === 'function',
        gaussianBlur: typeof cv.GaussianBlur === 'function',
        addWeighted: typeof cv.addWeighted === 'function',
        matchTemplate: typeof cv.matchTemplate === 'function',
        seamlessClone: typeof (cv as unknown as Record<string, unknown>).seamlessClone === 'function',
        imwrite: typeof (cv as unknown as Record<string, unknown>).imwrite === 'function',
    };
    const ffmpeg = await probeFfmpeg(true);
    return {
        pid: process.pid,
        node: process.version,
        uptimeMs: Date.now() - startedAt,
        capabilities,
        ffmpeg,
        notes: [
            'seamlessClone 不可用：换脸走「椭圆羽化遮罩 + alpha 混合」，属贴合式换脸，非深度学习 deepfake。',
            '自动人脸检测不可用（无 cascade 数据）：faceBox 由 Agent/用户提供，或由上游检测结果给出。',
            ffmpeg.available ? 'ffmpeg 可用：支持视频换脸。' : 'ffmpeg 缺失：仅图片换脸可用。',
        ],
    };
}

async function handleLine(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;
    if (Buffer.byteLength(line, 'utf8') > OPENCV_MAX_MESSAGE_BYTES) {
        sendLog('warn', `dropped IPC message exceeding ${OPENCV_MAX_MESSAGE_BYTES} bytes`);
        return;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        sendLog('warn', `dropped malformed IPC message: ${(error as Error).message}`);
        return;
    }

    if (!isOpenCvClientMessage(parsed)) {
        sendLog('warn', 'dropped IPC message with invalid shape');
        return;
    }

    if ('type' in parsed) {
        if (parsed.sessionId !== sessionId || parsed.sessionDir !== sessionDir) return;
        if (parsed.type === 'cancel' && inFlight.has(parsed.id)) {
            sendLog('info', `cancelling request #${parsed.id}`);
            inFlight.get(parsed.id)?.controller.abort();
        }
        return;
    }

    const request = parsed;
    if (request.sessionId !== sessionId || request.sessionDir !== sessionDir) {
        send({
            ...sessionScope,
            id: request.id,
            ok: false,
            error: new OpenCvToolError(OPENCV_ERROR_CODES.invalidRequest, 'OpenCV 请求 session scope 与 worker 不匹配').toPayload(),
        });
        return;
    }
    if (request.op === 'ping') {
        send({ ...sessionScope, id: request.id, ok: true, result: { pong: true, pid: process.pid } });
        return;
    }
    if (request.op === 'shutdown') {
        send({ ...sessionScope, id: request.id, ok: true, result: { shutdown: true } });
        void shutdown(0);
        return;
    }

    const payload = (request.payload || {}) as Record<string, unknown>;
    const controller = new AbortController();
    const timeoutMs = Number(request.timeoutMs);
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            sendLog('warn', `request #${request.id} (${request.op}) exceeded ${timeoutMs}ms, aborting`);
            controller.abort();
        }, timeoutMs)
        : undefined;
    if (timer) timer.unref?.();
    inFlight.set(request.id, { controller, timer });

    let response: OpenCvResponse;
    try {
        let result: unknown;
        switch (request.op) {
            case 'probe':
                result = await doProbe();
                break;
            case 'swap_image':
                result = await doSwapImage(payload as unknown as SwapImagePayload, controller.signal);
                break;
            case 'swap_batch':
                result = await doSwapBatch(payload as unknown as SwapBatchPayload, controller.signal, request.id);
                break;
            case 'swap_video':
                result = await swapFaceInVideo(payload as unknown as SwapVideoPayload, {
                    signal: controller.signal,
                    onProgress: (stage, current, total) => sendProgress(request.id, stage, current, total),
                });
                break;
            default:
                throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidRequest, `未知操作：${request.op}`);
        }
        response = { ...sessionScope, id: request.id, ok: true, result };
    } catch (error) {
        const toolError = error instanceof OpenCvToolError
            ? error
            : new OpenCvToolError(
                OPENCV_ERROR_CODES.swapFailed,
                (error as Error)?.message || String(error),
                (error as Error)?.stack,
            );
        response = { ...sessionScope, id: request.id, ok: false, error: toolError.toPayload() };
    } finally {
        const entry = inFlight.get(request.id);
        if (entry?.timer) clearTimeout(entry.timer);
        inFlight.delete(request.id);
    }
    send(response);
}

/** 供外部（如 worker 自检）复用的多脸能力检查。 */
export const __internals = { doMultiFace, doProbe, checkVideoSwapCapability };

async function shutdown(code = 0): Promise<void> {
    if (closing) return;
    closing = true;
    for (const entry of inFlight.values()) {
        entry.controller.abort();
        if (entry.timer) clearTimeout(entry.timer);
    }
    inFlight.clear();
    setTimeout(() => process.exit(code), 25).unref?.();
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    void handleLine(line);
});
rl.on('close', () => {
    sendLog('info', `stdin closed after ${Date.now() - startedAt}ms, shutting down`);
    void shutdown(0);
});

process.on('uncaughtException', (error) => {
    sendLog('error', `uncaughtException: ${error.stack || error.message}`);
    void shutdown(1);
});
process.on('unhandledRejection', (reason) => {
    sendLog('error', `unhandledRejection: ${String(reason)}`);
    void shutdown(1);
});
process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));

send({
    ...sessionScope,
    type: 'ready',
    protocolVersion: OPENCV_PROTOCOL_VERSION,
    pid: process.pid,
    node: process.version,
});