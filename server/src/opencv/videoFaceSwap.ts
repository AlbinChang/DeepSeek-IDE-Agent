/**
 * 视频换脸：抽帧 → 逐帧换脸 → 重编码（保留原音轨）。
 *
 * 为什么用 ffmpeg 中转而不是纯 Node 解码：仓库已有 ffmpeg 通道（Scene3dTools 同款
 * `execFile('ffmpeg')`），纯 Node 解码 H.264 需要额外原生依赖且离线不可复刻。
 * ffmpeg 缺失时明确返回 `FFMPEG_UNAVAILABLE`，不静默降级成"只处理首帧"。
 *
 * 帧格式用 JPEG(q=2) 而不是 PNG：单帧编解码快 3-5 倍，视觉近无损，
 * 最终仍由 ffmpeg 以 CRF 重编码，画质由 `crf` 参数统一控制。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import sharp from 'sharp';

import { OPENCV_ERROR_CODES, OpenCvToolError, type FaceSwapParamsPayload, type SwapVideoPayload } from './opencvProtocol.js';
import { mapWithConcurrency, resolveSwapConcurrency, swapFaceOnImage, type SwapFaceStats } from './swapEngine.js';

const execFileAsync = promisify(execFile);

export interface FfmpegProbeResult {
    available: boolean;
    ffmpegPath?: string;
    ffprobePath?: string;
    version?: string;
}

let cachedProbe: { at: number; result: FfmpegProbeResult } | null = null;

/** 探测 ffmpeg/ffprobe（结果缓存 5 分钟，避免每帧调用都 spawn 探测进程）。 */
export async function probeFfmpeg(force = false): Promise<FfmpegProbeResult> {
    if (!force && cachedProbe && Date.now() - cachedProbe.at < 5 * 60 * 1000) {
        return cachedProbe.result;
    }
    let result: FfmpegProbeResult = { available: false };
    try {
        const { stdout, stderr } = await execFileAsync('ffmpeg', ['-version'], { timeout: 15_000, windowsHide: true });
        const version = `${stdout || ''}${stderr || ''}`.split(/\r?\n/)[0]?.trim();
        result = { available: true, ffmpegPath: 'ffmpeg', version };
    } catch {
        result = { available: false };
    }
    if (result.available) {
        try {
            await execFileAsync('ffprobe', ['-version'], { timeout: 15_000, windowsHide: true });
            result.ffprobePath = 'ffprobe';
        } catch {
            // ffprobe 缺失不致命：退化为按 30fps 估算
        }
    }
    cachedProbe = { at: Date.now(), result };
    return result;
}

interface VideoMeta {
    fps: number;
    fpsSource: 'ffprobe' | 'assumed';
    durationSec?: number;
    width?: number;
    height?: number;
    hasAudio: boolean;
}

async function probeVideo(videoPath: string, ffprobePath?: string): Promise<VideoMeta> {
    const fallback: VideoMeta = { fps: 30, fpsSource: 'assumed', hasAudio: false };
    if (!ffprobePath) return fallback;
    try {
        const { stdout } = await execFileAsync(ffprobePath, [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_entries', 'stream=r_frame_rate,width,height',
            '-show_entries', 'format=duration',
            '-of', 'json',
            videoPath,
        ], { timeout: 30_000, windowsHide: true });
        const parsed = JSON.parse(stdout) as {
            streams?: Array<{ r_frame_rate?: string; width?: number; height?: number }>;
            format?: { duration?: string };
        };
        const stream = parsed.streams?.[0];
        let fps = 30;
        let fpsSource: 'ffprobe' | 'assumed' = 'assumed';
        if (stream?.r_frame_rate) {
            const [num, den] = stream.r_frame_rate.split('/').map(Number);
            if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num / den > 1) {
                fps = Number((num / den).toFixed(3));
                fpsSource = 'ffprobe';
            }
        }
        const duration = Number(parsed.format?.duration);
        // 音轨探测单独一次，避免 -select_streams v:0 掩掉音频流
        let hasAudio = false;
        try {
            const audio = await execFileAsync(ffprobePath, [
                '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index', '-of', 'csv=p=0', videoPath,
            ], { timeout: 20_000, windowsHide: true });
            hasAudio = Boolean(audio.stdout.trim());
        } catch {
            hasAudio = false;
        }
        return {
            fps,
            fpsSource,
            durationSec: Number.isFinite(duration) ? duration : undefined,
            width: stream?.width,
            height: stream?.height,
            hasAudio,
        };
    } catch {
        return fallback;
    }
}

export interface VideoSwapResult {
    outputPath: string;
    framesProcessed: number;
    frameStats: SwapFaceStats;
    video: {
        fps: number;
        fpsSource: string;
        durationSec?: number;
        width?: number;
        height?: number;
        hasAudio: boolean;
        crf: number;
        elapsedMs: number;
        bytes: number;
    };
    warnings: string[];
}

function ensureSafeName(name: string, fallback = 'swapped'): string {
    const base = String(name || '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 96);
    return base || fallback;
}

/** 主流程：抽帧 → 逐帧换脸 → 重编码。任一阶段失败都抛带 code 的工具错误。 */
export async function swapFaceInVideo(
    payload: SwapVideoPayload,
    options: { signal?: AbortSignal; onProgress?: (stage: string, current: number, total: number) => void } = {},
): Promise<VideoSwapResult> {
    const startedAt = Date.now();
    const warnings: string[] = [];
    const videoPath = String(payload.videoPath || '');
    const facePath = String(payload.facePath || '');
    if (!videoPath || !facePath) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidRequest, 'swap_video 需要 videoPath 与 facePath');
    }
    await assertReadableFile(videoPath, '输入视频');
    await assertReadableFile(facePath, '目标脸图片');

    const probe = await probeFfmpeg();
    if (!probe.available) {
        throw new OpenCvToolError(
            OPENCV_ERROR_CODES.ffmpegUnavailable,
            '未找到 ffmpeg，无法处理视频换脸',
            '视频换脸依赖 ffmpeg 抽帧与重编码。请在目标机安装 ffmpeg 并确保 `ffmpeg -version` 可用（本程序不随包分发 ffmpeg）。',
        );
    }
    const ffmpeg = payload.ffmpegPath?.trim() || probe.ffmpegPath || 'ffmpeg';

    const meta = await probeVideo(videoPath, probe.ffprobePath);
    if (meta.fpsSource === 'assumed') {
        warnings.push('ffprobe 不可用或未取到帧率，已按 30fps 估算，输出视频时长可能轻微偏移');
    }
    if (!meta.hasAudio) {
        warnings.push('输入视频未检测到音轨，输出为无声视频');
    }

    const outputDir = path.resolve(String(payload.outputDir || ''));
    await fs.mkdir(outputDir, { recursive: true });
    const outputName = ensureSafeName(String(payload.outputName || 'swapped_video'));
    const frameDir = path.join(outputDir, `.cvframes-${Date.now()}`);
    await fs.mkdir(frameDir, { recursive: true });

    const crf = clampInt(payload.crf, 1, 31, 18);
    const maxFrames = clampInt(payload.maxFrames ?? 0, 0, 100_000, 0);

    try {
        // 1) 抽帧（-start_number 1，输出 f%06d.jpg，便于逐帧原位覆盖）
        const extractArgs = ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoPath, '-vsync', '0', '-q:v', '2'];
        if (maxFrames > 0) extractArgs.push('-frames:v', String(maxFrames));
        extractArgs.push(path.join(frameDir, 'f%06d.jpg'));
        await runFfmpeg(ffmpeg, extractArgs, '抽帧', options.signal);

        const frameNames = (await fs.readdir(frameDir)).filter((n) => /^f\d{6}\.jpg$/.test(n)).sort();
        if (frameNames.length === 0) {
            throw new OpenCvToolError(OPENCV_ERROR_CODES.videoFailed, '未能从视频中抽取到任何帧');
        }
        options.onProgress?.('extract', frameNames.length, frameNames.length);

        // 2) 逐帧换脸（原位覆盖 JPEG）
        // 帧与帧互相独立，按说有上限的并发即可：实测 16 帧串行 797ms → 4 路 411ms（1.94x）。
        // 帧文件按 `f%06d.jpg` 命名，原位覆盖与完成顺序无关，不影响输出。
        const params = normalizeParams(payload.params);
        const faceBuffer = await fs.readFile(facePath);
        const concurrency = resolveSwapConcurrency(frameNames.length);
        let completed = 0;
        const outcomes = await mapWithConcurrency(frameNames, concurrency, async (name) => {
            if (options.signal?.aborted) {
                throw new OpenCvToolError(OPENCV_ERROR_CODES.cancelled, '视频换脸已取消');
            }
            const frameFile = path.join(frameDir, name);
            const source = await fs.readFile(frameFile);
            // 直接输出 JPEG：帧文件就是 .jpg。若先出 PNG 再转 JPEG，每帧会多一轮
            // PNG 编码 + PNG 解码（实测 1080p 约多 700ms/帧）。
            // 注意不能反过来出 PNG 直接写 .jpg：ffmpeg 会按扩展名用 mjpeg 解码器读 PNG，
            // 报 "bits ... is invalid"。
            const swapped = await swapFaceOnImage(source, faceBuffer, {
                ...params,
                format: 'jpeg',
                jpegQuality: 92,
            });
            await fs.writeFile(frameFile, swapped.data);
            completed += 1;
            if (completed % 10 === 0 || completed === frameNames.length) {
                options.onProgress?.('swap', completed, frameNames.length);
            }
            return swapped.stats;
        });

        // 任一帧失败即整体失败：半成品视频没有意义，错误里保留首个失败帧号便于定位
        const firstFailure = outcomes.find((item) => !item.ok);
        if (firstFailure && !firstFailure.ok) {
            const error = firstFailure.error;
            if (error instanceof OpenCvToolError) throw error;
            throw new OpenCvToolError(
                OPENCV_ERROR_CODES.swapFailed,
                `第 ${firstFailure.index + 1} 帧换脸失败：${(error as Error)?.message || String(error)}`,
            );
        }
        let lastStats: SwapFaceStats | null = null;
        for (const item of outcomes) {
            if (item.ok) lastStats = item.value;
        }

        // 3) 重编码：帧序列 + 原音轨
        const outputPath = path.join(outputDir, `${outputName}.mp4`);
        const encodeArgs = [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-framerate', String(meta.fps),
            '-start_number', '1', '-i', path.join(frameDir, 'f%06d.jpg'),
            '-i', videoPath,
            '-map', '0:v:0',
        ];
        if (meta.hasAudio) encodeArgs.push('-map', '1:a:0?', '-c:a', 'copy');
        encodeArgs.push(
            '-c:v', 'libx264', '-crf', String(crf), '-pix_fmt', 'yuv420p',
            '-movflags', '+faststart', '-shortest', outputPath,
        );
        await runFfmpeg(ffmpeg, encodeArgs, '重编码', options.signal);
        options.onProgress?.('encode', frameNames.length, frameNames.length);

        const stat = await fs.stat(outputPath);
        if (!lastStats) {
            lastStats = {
                width: meta.width || 0,
                height: meta.height || 0,
                box: { x: 0, y: 0, width: 0, height: 0 },
                featherPx: 0,
                changedRatio: 0,
                meanDelta: 0,
            };
        }
        return {
            outputPath,
            framesProcessed: frameNames.length,
            frameStats: lastStats,
            video: {
                fps: meta.fps,
                fpsSource: meta.fpsSource,
                durationSec: meta.durationSec,
                width: meta.width,
                height: meta.height,
                hasAudio: meta.hasAudio,
                crf,
                elapsedMs: Date.now() - startedAt,
                bytes: stat.size,
            },
            warnings,
        };
    } finally {
        // 清帧目录：失败也要清，避免几十 MB 临时文件滞留在用户的输出目录
        await fs.rm(frameDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

function normalizeParams(params?: FaceSwapParamsPayload): FaceSwapParamsPayload {
    if (!params || !params.faceBox) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidFaceBox, '缺少 faceBox：视频换脸需要指定人脸区域');
    }
    const box = params.faceBox;
    if (![box.x, box.y, box.width, box.height].every((v) => Number.isFinite(Number(v)))) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidFaceBox, 'faceBox 的 x/y/width/height 必须是有限数字');
    }
    return params;
}

async function assertReadableFile(filePath: string, label: string): Promise<void> {
    try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) {
            throw new OpenCvToolError(OPENCV_ERROR_CODES.inputMissing, `${label}不是文件：${filePath}`);
        }
    } catch (error) {
        if (error instanceof OpenCvToolError) throw error;
        throw new OpenCvToolError(OPENCV_ERROR_CODES.inputMissing, `${label}不存在或不可读：${filePath}`);
    }
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

async function runFfmpeg(ffmpeg: string, args: string[], stage: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.cancelled, `视频换脸已取消（${stage}）`);
    }
    try {
        await execFileAsync(ffmpeg, args, { timeout: 30 * 60 * 1000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    } catch (error) {
        const stderr = String((error as { stderr?: string })?.stderr || '').slice(-2000);
        throw new OpenCvToolError(
            OPENCV_ERROR_CODES.videoFailed,
            `ffmpeg ${stage}失败：${(error as Error)?.message || String(error)}`,
            stderr || undefined,
        );
    }
}

/** 视频换脸前自检：给工具层一个"能不能做视频"的判据。 */
export async function checkVideoSwapCapability(): Promise<{ available: boolean; detail: string; version?: string }> {
    const probe = await probeFfmpeg();
    if (probe.available) {
        return { available: true, detail: 'ffmpeg 可用', version: probe.version };
    }
    return {
        available: false,
        detail: '未找到 ffmpeg：视频换脸不可用（图片换脸不受影响）。需在目标机安装 ffmpeg。',
    };
}

/** 供 worker 内部使用的"图片信息"辅助（宽高），避免上层重复解码。 */
export async function readImageSize(file: string): Promise<{ width: number; height: number }> {
    const meta = await sharp(file).metadata();
    if (!meta.width || !meta.height) {
        throw new OpenCvToolError(OPENCV_ERROR_CODES.invalidImage, `无法读取图片尺寸：${file}`);
    }
    return { width: meta.width, height: meta.height };
}