/**
 * OpenCV 原子工具集：能力自检、单图换脸、批量换脸、视频换脸。
 *
 * 分工约定（与 image/office 工具一致）：
 * - 本文件只做参数归一化、路径解析、结果格式化；
 * - 所有像素运算都在 opencv4Worker 独立进程里完成，Agent 只调度；
 * - 换脸几何驱动（faceBox）由调用方给出：本环境没有可靠的自动人脸检测数据源
 *   （Haar cascade XML 无法随包分发、face-api 依赖原生 tfjs），故不假装"自动检测"。
 *
 * 产物统一落在工作区 `swap_face/images`（图片）与 `swap_face/videos`（视频），临时帧由 worker 自行清理。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { OpenCvProcessClient } from '@/opencv/OpenCvProcessClient.js';

/** 换脸资产统一落在工作区 `swap_face/` 下（用户指定的资产目录）。 */
export const OPENCV_ASSETS_DIR = 'swap_face';
export const OPENCV_IMAGES_DIR = 'swap_face/images';
export const OPENCV_VIDEOS_DIR = 'swap_face/videos';

/** 换脸资产目录解析（纯函数，便于单测断言路径约定）。 */
export function swapFaceDir(workspaceRoot: string, kind: 'images' | 'videos'): string {
    return path.resolve(workspaceRoot, kind === 'videos' ? OPENCV_VIDEOS_DIR : OPENCV_IMAGES_DIR);
}

interface ToolContextLike {
    sessionId?: string;
    sessionDir?: string;
    abortSignal?: AbortSignal;
}

function requireSession(context: ToolContextLike | undefined) {
    const sessionId = context?.sessionId?.trim();
    const sessionDir = context?.sessionDir?.trim();
    if (!sessionId || !sessionDir) {
        throw new Error('opencv 工具需要非空 sessionId 和 sessionDir，拒绝退化为共享 worker。');
    }
    return { sessionId, sessionDir };
}

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export class OpenCv4Tools {
    constructor(private readonly workspaceRoot: string) {}

    /** 输入路径：绝对路径直接用，相对路径按工作区解析；必须存在。 */
    private async resolveInput(input: string, label: string): Promise<string> {
        const raw = String(input || '').trim();
        if (!raw) throw new Error(`${label}不能为空`);
        const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(this.workspaceRoot, raw);
        try {
            const stat = await fs.stat(abs);
            if (!stat.isFile()) throw new Error(`${label}不是文件：${raw}`);
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                throw new Error(`${label}不存在：${raw}`);
            }
            throw error;
        }
        return abs;
    }

    /** 输出目录固定在工作区 `swap_face/` 下（按类型分子目录），不接受任意路径，避免写穿。 */
    private async ensureOutputDir(kind: 'images' | 'videos'): Promise<string> {
        const dir = swapFaceDir(this.workspaceRoot, kind);
        await fs.mkdir(dir, { recursive: true });
        return dir;
    }

    private normalizeBox(params: Record<string, any>, labelPrefix = ''): {
        x: number; y: number; width: number; height: number;
    } {
        const box = params.box && typeof params.box === 'object' ? params.box : {
            x: params[`${labelPrefix}x`] ?? params.x,
            y: params[`${labelPrefix}y`] ?? params.y,
            width: params[`${labelPrefix}width`] ?? params.width,
            height: params[`${labelPrefix}height`] ?? params.height,
        };
        const nums = [box.x, box.y, box.width, box.height].map((v) => Number(v));
        if (!nums.every((v) => Number.isFinite(v))) {
            throw new Error('需要人脸框：用 box:{x,y,width,height} 或 x/y/width/height，均为有限数字（像素坐标，左上角原点）');
        }
        const [x, y, width, height] = nums;
        if (width <= 0 || height <= 0) {
            throw new Error('人脸框 width/height 必须大于 0');
        }
        return { x, y, width, height };
    }

    private buildParams(params: Record<string, any>) {
        return {
            faceBox: this.normalizeBox(params),
            ...(params.feather !== undefined ? { featherPx: Number(params.feather) } : {}),
            ...(params.scale !== undefined ? { scale: Number(params.scale) } : {}),
            ...(params.offsetX !== undefined ? { offsetX: Number(params.offsetX) } : {}),
            ...(params.offsetY !== undefined ? { offsetY: Number(params.offsetY) } : {}),
        };
    }

    async inspect(params: Record<string, any>, context?: ToolContextLike): Promise<string> {
        const session = requireSession(context);
        const result = await OpenCvProcessClient.getInstance(session).probe({ signal: context?.abortSignal }) as any;
        const caps = result?.capabilities || {};
        const enabled = Object.entries(caps).filter(([, v]) => v === true).map(([k]) => k);
        const missing = Object.entries(caps).filter(([, v]) => v !== true).map(([k]) => k);
        const ffmpeg = result?.ffmpeg || {};
        const lines = [
            `OpenCV Worker: pid=${result?.pid} node=${result?.node} uptime=${Math.round((result?.uptimeMs || 0) / 1000)}s`,
            `可用能力: ${enabled.join(', ') || '无'}`,
            `不可用: ${missing.join(', ') || '无'}`,
            `ffmpeg: ${ffmpeg.available ? `可用（${String(ffmpeg.version || '').slice(0, 60)}）` : '缺失 → 视频换脸不可用，图片换脸不受影响'}`,
        ];
        for (const note of result?.notes || []) lines.push(`说明: ${note}`);
        return lines.join('\n');
    }

    async swapImage(params: Record<string, any>, context?: ToolContextLike): Promise<string> {
        const session = requireSession(context);
        const startedAt = Date.now();
        const sourcePath = await this.resolveInput(params.source ?? params.sourcePath, '源图片');
        const facePath = await this.resolveInput(params.face ?? params.facePath, '目标脸图片');
        const outputDir = await this.ensureOutputDir('images');
        const outputName = String(params.output || params.outputName || `swap_${Date.now()}`)
            .replace(/\.(png|jpe?g)$/i, '');
        const format = String(params.format || 'png').toLowerCase() === 'jpeg' ? 'jpeg' : 'png';

        const result = await OpenCvProcessClient.getInstance(session).call('swap_image', {
            sourcePath,
            facePath,
            params: this.buildParams(params),
            outputDir,
            outputName,
            format,
        }, { signal: context?.abortSignal }) as any;

        const stats = result?.stats || {};
        return [
            `已换脸 → ${path.relative(this.workspaceRoot, result.outputPath)}`,
            `尺寸 ${stats.width}x${stats.height}，框 (${stats.box?.x},${stats.box?.y},${stats.box?.width}x${stats.box?.height})，羽化 ${stats.featherPx}px`,
            `覆盖 ${(Number(stats.changedRatio || 0) * 100).toFixed(1)}% 画面，平均变化 ${stats.meanDelta}/255，产物 ${formatBytes(result.bytes)}`,
            `耗时 ${Date.now() - startedAt}ms（计算在 opencv4Worker 内完成）`,
        ].join('\n');
    }

    async swapBatch(params: Record<string, any>, context?: ToolContextLike): Promise<string> {
        const session = requireSession(context);
        const startedAt = Date.now();
        const facePath = await this.resolveInput(params.face ?? params.facePath, '目标脸图片');
        const sourcesRaw = Array.isArray(params.sources) ? params.sources : [];
        if (sourcesRaw.length === 0) throw new Error('批量换脸需要 sources: [图片路径...]（至少 1 个）');
        if (sourcesRaw.length > 50) throw new Error('单次批量换脸最多 50 张，请分批调用');
        const outputDir = await this.ensureOutputDir('images');
        const paramsBase = this.buildParams(params);

        const items = [];
        for (let i = 0; i < sourcesRaw.length; i += 1) {
            const sourcePath = await this.resolveInput(String(sourcesRaw[i]), `第 ${i + 1} 张源图片`);
            items.push({
                sourcePath,
                facePath,
                params: paramsBase,
                outputDir,
                outputName: `${String(params.prefix || 'batch')}_${String(i + 1).padStart(3, '0')}`,
                format: 'png' as const,
            });
        }

        const result = await OpenCvProcessClient.getInstance(session).call('swap_batch', { items }, {
            signal: context?.abortSignal,
            timeoutMs: Math.max(180_000, items.length * 20_000),
        }) as any;

        const lines = [
            `批量换脸完成：成功 ${result?.succeeded}/${result?.total}，失败 ${result?.failed}`,
            `产物目录 ${OPENCV_IMAGES_DIR}/，耗时 ${Date.now() - startedAt}ms`,
        ];
        for (const item of (result?.results || []).slice(0, 10)) {
            lines.push(`  ✓ ${path.basename(item.outputPath)}（覆盖 ${(Number(item.stats?.changedRatio || 0) * 100).toFixed(1)}%）`);
        }
        if ((result?.results || []).length > 10) lines.push(`  … 其余 ${result.results.length - 10} 张省略`);
        for (const err of result?.errors || []) {
            lines.push(`  ✗ #${err.index + 1} [${err.code}] ${err.message}`);
        }
        return lines.join('\n');
    }

    async swapVideo(params: Record<string, any>, context?: ToolContextLike): Promise<string> {
        const session = requireSession(context);
        const startedAt = Date.now();
        const videoPath = await this.resolveInput(params.video ?? params.videoPath, '输入视频');
        const facePath = await this.resolveInput(params.face ?? params.facePath, '目标脸图片');
        const outputDir = await this.ensureOutputDir('videos');
        const outputName = String(params.output || params.outputName || `swapvideo_${Date.now()}`)
            .replace(/\.mp4$/i, '');

        const result = await OpenCvProcessClient.getInstance(session).call('swap_video', {
            videoPath,
            facePath,
            params: this.buildParams(params),
            outputDir,
            outputName,
            ...(params.crf !== undefined ? { crf: Number(params.crf) } : {}),
            ...(params.maxFrames !== undefined ? { maxFrames: Number(params.maxFrames) } : {}),
            ...(params.ffmpegPath ? { ffmpegPath: String(params.ffmpegPath) } : {}),
        }, {
            signal: context?.abortSignal,
            timeoutMs: Math.max(30 * 60 * 1000, Number(params.timeoutMs) || 0),
        }) as any;

        const video = result?.video || {};
        const lines = [
            `视频换脸完成 → ${path.relative(this.workspaceRoot, result.outputPath)}`,
            `处理 ${result.framesProcessed} 帧 @ ${video.fps}fps（${video.fpsSource}），时长 ${video.durationSec ? video.durationSec.toFixed(1) : '未知'}s，CRF ${video.crf}`,
            `画面 ${video.width || '?'}x${video.height || '?'}，音轨 ${video.hasAudio ? '已保留' : '无'}，产物 ${formatBytes(video.bytes)}`,
            `耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s（worker 内部 ${(Number(video.elapsedMs || 0) / 1000).toFixed(1)}s）`,
        ];
        for (const warning of result.warnings || []) lines.push(`注意: ${warning}`);
        return lines.join('\n');
    }

    static getDefinitions() {
        const boxProps = {
            box: {
                type: 'object',
                description: '人脸框（像素，左上角原点）：{x,y,width,height}。视频换脸时全程使用同一个框（固定机位），移动镜头请分段调用。',
                properties: {
                    x: { type: 'number' }, y: { type: 'number' },
                    width: { type: 'number' }, height: { type: 'number' },
                },
                required: ['x', 'y', 'width', 'height'],
            },
            x: { type: 'number', description: '人脸框左上角 x（也可直接传 x/y/width/height，与 box 二选一）' },
            y: { type: 'number', description: '人脸框左上角 y' },
            width: { type: 'number', description: '人脸框宽' },
            height: { type: 'number', description: '人脸框高' },
            feather: { type: 'number', description: '边缘羽化像素，默认人脸框短边/8（0 = 硬边）' },
            scale: { type: 'number', description: '目标脸相对框的填充系数，默认 1；0.9 留边、1.1 更贴满' },
            offsetX: { type: 'number', description: '目标脸水平微调像素，默认 0' },
            offsetY: { type: 'number', description: '目标脸垂直微调像素，默认 0' },
        };

        return [
            {
                name: 'inspect_opencv',
                description: '自检 OpenCV 计算 Worker 的能力：可用 API（Mat/resize/ellipse/GaussianBlur）、是否支持视频（ffmpeg 是否存在）、以及换脸效果边界。做换脸前先调一次，确认视频能力。计算在独立 worker 进程，Agent 不参与运算。',
                parameters: { type: 'object', properties: {} },
            },
            {
                name: 'swap_face_image',
                description: '把目标人脸图贴到源图的指定人脸框上（贴合式换脸：椭圆羽化遮罩 + alpha 混合，非深度学习 deepfake）。产物落在工作区 swap_face/images/。返回覆盖比例与平均变化量，可据此判断是否真的换上了。',
                parameters: {
                    type: 'object',
                    properties: {
                        source: { type: 'string', description: '源图片路径（工作区相对或绝对）' },
                        face: { type: 'string', description: '目标人脸图片路径' },
                        ...boxProps,
                        output: { type: 'string', description: '产物文件名（不含扩展名），默认 swap_<时间戳>' },
                        format: { type: 'string', enum: ['png', 'jpeg'], description: '输出格式，默认 png' },
                    },
                    required: ['source', 'face'],
                },
            },
            {
                name: 'swap_face_batch',
                description: '同一张目标脸批量贴到多张源图的同一人脸框上（固定机位截图序列/连拍）。单张失败不中断整批，返回成功数与失败原因。最多 50 张。',
                parameters: {
                    type: 'object',
                    properties: {
                        sources: { type: 'array', items: { type: 'string' }, description: '源图片路径数组，最多 50 个' },
                        face: { type: 'string', description: '目标人脸图片路径' },
                        ...boxProps,
                        prefix: { type: 'string', description: '产物文件名前缀，默认 batch' },
                    },
                    required: ['sources', 'face'],
                },
            },
            {
                name: 'swap_face_video',
                description: '视频换脸：ffmpeg 抽帧 → 逐帧贴脸 → 重编码并保留原音轨，全程在 opencv4Worker 内计算。适用于固定机位、人脸位置基本不动的视频；移动镜头请切段处理。需要目标机装有 ffmpeg，缺失时明确报 FFMPEG_UNAVAILABLE。',
                parameters: {
                    type: 'object',
                    properties: {
                        video: { type: 'string', description: '输入视频路径（工作区相对或绝对，常见 mp4/mov）' },
                        face: { type: 'string', description: '目标人脸图片路径' },
                        ...boxProps,
                        output: { type: 'string', description: '产物文件名（不含 .mp4），默认 swapvideo_<时间戳>' },
                        crf: { type: 'number', description: 'x264 质量 1-31，越小越清晰，默认 18' },
                        maxFrames: { type: 'number', description: '只处理前 N 帧（快速验证用），默认全片' },
                        ffmpegPath: { type: 'string', description: 'ffmpeg 可执行文件路径，默认从 PATH 查找' },
                    },
                    required: ['video', 'face'],
                },
            },
        ];
    }
}