/**
 * 面部替换的核心计算（OpenCV 负责几何与遮罩，sharp 负责编解码）。
 *
 * 为什么不用 `seamlessClone`：项目采用的 `opencv-wasm` 是官方 wasm 构建，photo 模块未编入，
 * `cv.seamlessClone` 为 undefined。这里用「椭圆遮罩 + 高斯羽化 + 逐像素 alpha 混合」替代，
 * 效果是"贴合式换脸"（边缘羽化、可调节），不是深度学习 deepfake。
 *
 * 为什么编解码交给 sharp：`opencv-wasm` 没有 `imwrite/imread` 的文件能力，
 * 而 sharp 已是既有依赖且离线可用；OpenCV 只处理 raw 像素。
 *
 * 性能约定（2026-12-12 优化，实测 1080p 单张 845ms → 见 swapPerformance.test.ts）：
 * - 全图编码是绝对大头（PNG 默认级别下 480ms / 845ms），因此默认 `compressionLevel: 0`（只存储不压缩，
 *   1080p 实测 480ms → 28ms，代价是 PNG 体积约 +43%；需要小体积可显式传 1-9）；
 * - 视频逐帧直接输出 JPEG，避免「PNG 编码 + PNG 解码」的中间往返；
 * - 多人换脸只解码/编码一次全图，而不是每张脸各来一遍；
 * - 羽化遮罩按 (w,h,feather) 缓存，视频/批量场景不必每帧重算 ellipse + GaussianBlur。
 */
import sharp from 'sharp';
import { cv } from 'opencv-wasm';

export interface FaceBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type SwapOutputFormat = 'png' | 'jpeg';

export interface SwapFaceOptions {
    /** 源画面上要替换的人脸区域（像素坐标，左上角原点） */
    faceBox: FaceBox;
    /** 羽化半径（像素），0 表示硬边；默认按区域短边 1/8 自动取值 */
    featherPx?: number;
    /** 目标脸相对框的填充系数，1=填满；>1 放大、<1 缩小 */
    scale?: number;
    /** 目标脸在框内的偏移（像素，正数向右/向下） */
    offsetX?: number;
    offsetY?: number;
    /** 输出格式，默认 png。视频逐帧用 jpeg 可省掉一次全图 PNG 往返。 */
    format?: SwapOutputFormat;
    /**
     * PNG 压缩级别 0-9，默认 0（只存储）。
     * 0 是唯一能显著加速的档位（1080p 编码约 28ms，旧默认 6 约 480ms），代价是体积约 +43%；
     * 传 1-9 会变慢，且 1 的体积与 0 几乎相同、2 以上才回到旧体积。
     */
    compressionLevel?: number;
    /** JPEG 质量 40-100，默认 92 */
    jpegQuality?: number;
}

export interface SwapFaceStats {
    width: number;
    height: number;
    box: FaceBox;
    featherPx: number;
    /** 参与混合的像素占整图比例 */
    changedRatio: number;
    /** 框内平均像素变化量（0-255），用于自检"是否真的换了" */
    meanDelta: number;
}

export interface SwapFaceResult {
    data: Buffer;
    stats: SwapFaceStats;
}

/** 把框夹到画布内，并保证宽高至少 2px。越界框会让融合写出数组边界。 */
export function clampFaceBox(box: FaceBox, width: number, height: number): FaceBox {
    const x = Math.max(0, Math.min(width - 2, Math.round(Number(box?.x) || 0)));
    const y = Math.max(0, Math.min(height - 2, Math.round(Number(box?.y) || 0)));
    const maxW = width - x;
    const maxH = height - y;
    const w = Math.max(2, Math.min(maxW, Math.round(Number(box?.width) || 0)));
    const h = Math.max(2, Math.min(maxH, Math.round(Number(box?.height) || 0)));
    return { x, y, width: w, height: h };
}

async function decodeRgba(input: Buffer): Promise<{ data: Uint8Array; width: number; height: number }> {
    const { data, info } = await sharp(input)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    return { data: new Uint8Array(data), width: info.width, height: info.height };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = Math.round(Number(value));
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, parsed));
}

/**
 * 编码 raw RGBA。
 * - PNG：默认 compressionLevel 3（默认 6 在 1080p 上要多花约 400ms，换来的压缩收益很小）；
 * - JPEG：先 flatten 到白底，避免 alpha 边缘发黑。
 */
async function encodeRgba(
    data: Uint8Array,
    width: number,
    height: number,
    options: Pick<SwapFaceOptions, 'format' | 'compressionLevel' | 'jpegQuality'> = {},
): Promise<Buffer> {
    const image = sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
        raw: { width, height, channels: 4 },
    });
    if (options.format === 'jpeg') {
        return await image
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: clampInt(options.jpegQuality, 40, 100, 92) })
            .toBuffer();
    }
    return await image
        .png({ compressionLevel: clampInt(options.compressionLevel, 0, 9, 0), adaptiveFiltering: false })
        .toBuffer();
}

// ============================================================
// 羽化遮罩（带缓存）
// ============================================================

/** 遮罩缓存上限（字节）：单张 400x400 遮罩 160KB，8MB 可放约 50 张 */
const MASK_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const maskCache = new Map<string, Uint8Array>();
let maskCacheBytes = 0;

function maskCacheKey(w: number, h: number, featherPx: number): string {
    return `${w}x${h}:${featherPx}`;
}

/**
 * 生成羽化后的椭圆 alpha 遮罩（0-255）。
 * OpenCV 只做这一步：椭圆填充 + 高斯模糊，输出长度 = w*h 的灰度缓冲。
 */
function buildFeatherMask(w: number, h: number, featherPx: number): Uint8Array {
    const mask = new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(0));
    const inset = Math.max(0, Math.round(featherPx));
    const axes = {
        width: Math.max(1, Math.floor(w / 2) - inset),
        height: Math.max(1, Math.floor(h / 2) - inset),
    };
    cv.ellipse(
        mask,
        { x: Math.floor(w / 2), y: Math.floor(h / 2) },
        axes,
        0,
        0,
        360,
        new cv.Scalar(255),
        -1,
        cv.LINE_AA,
    );
    if (featherPx > 0) {
        const k = Math.max(3, Math.round(featherPx * 2 + 1) | 1);
        cv.GaussianBlur(mask, mask, new cv.Size(k, k), 0, 0, cv.BORDER_DEFAULT);
    }
    const out = new Uint8Array(mask.data.length);
    out.set(mask.data);
    mask.delete();
    return out;
}

/**
 * 取遮罩（LRU 缓存）。视频/批量场景里 (尺寸, 羽化) 通常固定，
 * 缓存后每帧省掉一次 ellipse + GaussianBlur（实测约 20-40ms/帧）。
 */
export function getFeatherMask(w: number, h: number, featherPx: number): Uint8Array {
    const key = maskCacheKey(w, h, featherPx);
    const cached = maskCache.get(key);
    if (cached) {
        // 命中后提到队尾（Map 保序，等价于 LRU）
        maskCache.delete(key);
        maskCache.set(key, cached);
        return cached;
    }
    const mask = buildFeatherMask(w, h, featherPx);
    maskCache.set(key, mask);
    maskCacheBytes += mask.length;
    while (maskCacheBytes > MASK_CACHE_MAX_BYTES && maskCache.size > 1) {
        const oldestKey = maskCache.keys().next().value as string;
        const evicted = maskCache.get(oldestKey);
        maskCache.delete(oldestKey);
        maskCacheBytes -= evicted?.length || 0;
    }
    return mask;
}

/** 仅测试使用：清空遮罩缓存并返回清理的字节数 */
export function resetMaskCache(): number {
    const bytes = maskCacheBytes;
    maskCache.clear();
    maskCacheBytes = 0;
    return bytes;
}

/** 用 OpenCV 把目标脸缩放到目标尺寸；失败时抛错由调用方转成工具错误。 */
function resizeWithOpenCv(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
    const sMat = new cv.Mat(sh, sw, cv.CV_8UC4);
    sMat.data.set(src);
    const dMat = new cv.Mat();
    cv.resize(sMat, dMat, new cv.Size(dw, dh), 0, 0, cv.INTER_LINEAR);
    const out = new Uint8Array(dMat.data.length);
    out.set(dMat.data);
    sMat.delete();
    dMat.delete();
    return out;
}

// ============================================================
// 融合
// ============================================================

interface PreparedLayer {
    box: FaceBox;
    featherPx: number;
    faceW: number;
    faceH: number;
    originX: number;
    originY: number;
    faceRgba: Uint8Array;
    mask: Uint8Array;
}

/** 解码目标脸 → 缩放 → 取遮罩 → 算出落点，供一次或多次融合复用 */
async function prepareLayer(
    srcWidth: number,
    srcHeight: number,
    targetFace: Buffer,
    options: SwapFaceOptions,
): Promise<PreparedLayer> {
    const box = clampFaceBox(options.faceBox, srcWidth, srcHeight);
    const scale = Number.isFinite(options.scale) && Number(options.scale) > 0 ? Number(options.scale) : 1;
    const offsetX = Math.round(Number(options.offsetX) || 0);
    const offsetY = Math.round(Number(options.offsetY) || 0);

    const target = await decodeRgba(targetFace);
    if (target.width < 4 || target.height < 4) {
        throw new Error(`目标脸图片过小（${target.width}x${target.height}），至少需要 4x4`);
    }

    // 目标脸按框尺寸（含 scale）缩放；OpenCV 完成缩放，保持与遮罩同尺寸
    const faceW = Math.max(2, Math.round(box.width * scale));
    const faceH = Math.max(2, Math.round(box.height * scale));
    const faceRgba = resizeWithOpenCv(target.data, target.width, target.height, faceW, faceH);

    const featherPx = options.featherPx !== undefined
        ? Math.max(0, Math.min(64, Math.round(Number(options.featherPx) || 0)))
        : Math.max(0, Math.min(64, Math.round(Math.min(box.width, box.height) / 8)));
    const mask = getFeatherMask(faceW, faceH, featherPx);

    return {
        box,
        featherPx,
        faceW,
        faceH,
        // 目标脸在画面上的左上角（允许 offset 轻微挪位）
        originX: box.x - Math.round((faceW - box.width) / 2) + offsetX,
        originY: box.y - Math.round((faceH - box.height) / 2) + offsetY,
        faceRgba,
        mask,
    };
}

interface FuseOutcome {
    blendedPixels: number;
    deltaSum: number;
}

/**
 * 把一层目标脸就地融合进 `out`。
 *
 * 性能点：把每行的横向区间先在循环外夹好，内层不再逐像素做越界判断；
 * alpha=255 的像素走直拷贝快路径（数学上与原公式结果一致）。
 * 融合数学与优化前完全一致，保证产物像素不变。
 */
function fuseFaceInto(
    out: Uint8Array,
    outWidth: number,
    outHeight: number,
    layer: PreparedLayer,
): FuseOutcome {
    let blendedPixels = 0;
    let deltaSum = 0;

    const startY = Math.max(0, -layer.originY);
    const endY = Math.min(layer.faceH, outHeight - layer.originY);
    const startX = Math.max(0, -layer.originX);
    const endX = Math.min(layer.faceW, outWidth - layer.originX);
    if (startX >= endX || startY >= endY) return { blendedPixels, deltaSum };

    for (let y = startY; y < endY; y += 1) {
        const dstRow = (layer.originY + y) * outWidth;
        const faceRow = y * layer.faceW;
        for (let x = startX; x < endX; x += 1) {
            const a = layer.mask[faceRow + x];
            if (a === 0) continue;
            const dstIdx = (dstRow + layer.originX + x) * 4;
            const faceIdx = (faceRow + x) * 4;
            if (a === 255) {
                const r = layer.faceRgba[faceIdx];
                const g = layer.faceRgba[faceIdx + 1];
                const b = layer.faceRgba[faceIdx + 2];
                deltaSum += Math.abs(r - out[dstIdx]) + Math.abs(g - out[dstIdx + 1]) + Math.abs(b - out[dstIdx + 2]);
                out[dstIdx] = r;
                out[dstIdx + 1] = g;
                out[dstIdx + 2] = b;
            } else {
                const w = a / 255;
                const inv = 1 - w;
                for (let c = 0; c < 3; c += 1) {
                    const before = out[dstIdx + c];
                    const mixed = Math.round(before * inv + layer.faceRgba[faceIdx + c] * w);
                    deltaSum += Math.abs(mixed - before);
                    out[dstIdx + c] = mixed;
                }
            }
            // alpha 通道保持源图的（输出统一为不透明）
            out[dstIdx + 3] = 255;
            blendedPixels += 1;
        }
    }
    return { blendedPixels, deltaSum };
}

function buildStats(
    width: number,
    height: number,
    box: FaceBox,
    featherPx: number,
    fused: FuseOutcome,
): SwapFaceStats {
    const totalPixels = width * height;
    return {
        width,
        height,
        box,
        featherPx,
        changedRatio: totalPixels > 0 ? Number((fused.blendedPixels / totalPixels).toFixed(4)) : 0,
        meanDelta: fused.blendedPixels > 0
            ? Number((fused.deltaSum / (fused.blendedPixels * 3)).toFixed(2))
            : 0,
    };
}

/**
 * 把 `targetFace` 贴到 `source` 的指定人脸框上。
 * 纯函数（输入 Buffer → 输出编码后的 Buffer + 统计），便于单测与 worker 复用。
 */
export async function swapFaceOnImage(
    source: Buffer,
    targetFace: Buffer,
    options: SwapFaceOptions,
): Promise<SwapFaceResult> {
    const src = await decodeRgba(source);
    if (src.width < 8 || src.height < 8) {
        throw new Error(`源图片过小（${src.width}x${src.height}），至少需要 8x8`);
    }
    const layer = await prepareLayer(src.width, src.height, targetFace, options);

    // decodeRgba 已经产出独立缓冲，直接就地融合，省掉一次整图拷贝
    const fused = fuseFaceInto(src.data, src.width, src.height, layer);
    const data = await encodeRgba(src.data, src.width, src.height, options);
    return {
        data,
        stats: buildStats(src.width, src.height, layer.box, layer.featherPx, fused),
    };
}

/** 同时把多张目标脸贴到不同框上（一帧多人）。整图只解码/编码一次。 */
export async function swapFacesOnImage(
    source: Buffer,
    targets: Array<{ face: Buffer; options: SwapFaceOptions }>,
    encodeOptions: Pick<SwapFaceOptions, 'format' | 'compressionLevel' | 'jpegQuality'> = {},
): Promise<SwapFaceResult> {
    const src = await decodeRgba(source);
    if (src.width < 8 || src.height < 8) {
        throw new Error(`源图片过小（${src.width}x${src.height}），至少需要 8x8`);
    }

    // 一次解码，逐层就地融合；原实现是「每层 decode + encode 一次全图」，多人时成倍浪费
    let blendedPixels = 0;
    let deltaSum = 0;
    let lastBox: FaceBox = { x: 0, y: 0, width: src.width, height: src.height };
    let lastFeather = 0;

    for (const item of targets) {
        const layer = await prepareLayer(src.width, src.height, item.face, item.options);
        const fused = fuseFaceInto(src.data, src.width, src.height, layer);
        blendedPixels += fused.blendedPixels;
        deltaSum += fused.deltaSum;
        lastBox = layer.box;
        lastFeather = layer.featherPx;
    }

    const data = await encodeRgba(src.data, src.width, src.height, encodeOptions);
    return {
        data,
        stats: buildStats(src.width, src.height, lastBox, lastFeather, { blendedPixels, deltaSum }),
    };
}

// ============================================================
// 批量/逐帧并发
// ============================================================

/**
 * 解析换脸并发度。
 *
 * 为什么不按 CPU 核数开满：实测（16 张 1080p）串行 797ms、2 路 510ms(1.56x)、
 * 4 路 411ms(1.94x)、8 路 397ms(2.01x)——4 路之后基本被内存带宽卡住，
 * 再翻倍只多 3% 却成倍占内存。因此默认 4，可用 OPENCV_SWAP_CONCURRENCY 调整（上限 8）。
 */
export function resolveSwapConcurrency(total: number, env: NodeJS.ProcessEnv = process.env): number {
    const raw = Number(env.OPENCV_SWAP_CONCURRENCY);
    const configured = Number.isFinite(raw) && raw >= 1 ? Math.min(8, Math.floor(raw)) : 4;
    return Math.max(1, Math.min(configured, Math.max(1, total)));
}

export type MapOutcome<R> =
    | { index: number; ok: true; value: R }
    | { index: number; ok: false; error: unknown };

/**
 * 有上限的并发映射：结果按输入下标对齐（顺序稳定），单个失败不影响其它项。
 * 逐帧/批量两条路径共用，避免各写一份调度逻辑。
 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    task: (item: T, index: number) => Promise<R>,
): Promise<Array<MapOutcome<R>>> {
    const outcomes: Array<MapOutcome<R>> = new Array(items.length);
    const workers = Math.max(1, Math.min(limit, items.length));
    let cursor = 0;
    await Promise.all(Array.from({ length: workers }, async () => {
        while (true) {
            const index = cursor;
            cursor += 1;
            if (index >= items.length) return;
            try {
                outcomes[index] = { index, ok: true, value: await task(items[index], index) };
            } catch (error) {
                outcomes[index] = { index, ok: false, error };
            }
        }
    }));
    return outcomes;
}