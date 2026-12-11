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
 * 为什么在 JS 里做融合：`cv.Mat.roi()` 的共享语义在 wasm 绑定里不可依赖，
 * 直接对 raw 缓冲做 alpha 混合最稳、可单测（不需要 canvas/文件）。
 */
import sharp from 'sharp';
import { cv } from 'opencv-wasm';

export interface FaceBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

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

async function encodeRgba(data: Uint8Array, width: number, height: number): Promise<Buffer> {
    return await sharp(Buffer.from(data), { raw: { width, height, channels: 4 } })
        .png()
        .toBuffer();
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

/**
 * 把 `targetFace` 贴到 `source` 的指定人脸框上。
 * 纯函数（输入 Buffer → 输出 PNG Buffer + 统计），便于单测与 worker 复用。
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
    const box = clampFaceBox(options.faceBox, src.width, src.height);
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
    const alphaMask = buildFeatherMask(faceW, faceH, featherPx);

    // 目标脸在画面上的左上角（允许 offset 轻微挪位）
    const originX = box.x - Math.round((faceW - box.width) / 2) + offsetX;
    const originY = box.y - Math.round((faceH - box.height) / 2) + offsetY;

    const out = new Uint8Array(src.data);
    let blendedPixels = 0;
    let deltaSum = 0;

    for (let y = 0; y < faceH; y += 1) {
        const dstY = originY + y;
        if (dstY < 0 || dstY >= src.height) continue;
        for (let x = 0; x < faceW; x += 1) {
            const dstX = originX + x;
            if (dstX < 0 || dstX >= src.width) continue;
            const a = alphaMask[y * faceW + x];
            if (a === 0) continue;
            const srcIdx = (dstY * src.width + dstX) * 4;
            const faceIdx = (y * faceW + x) * 4;
            const w = a / 255;
            for (let c = 0; c < 3; c += 1) {
                const before = out[srcIdx + c];
                const mixed = Math.round(before * (1 - w) + faceRgba[faceIdx + c] * w);
                const clamped = mixed < 0 ? 0 : mixed > 255 ? 255 : mixed;
                deltaSum += Math.abs(clamped - before);
                out[srcIdx + c] = clamped;
            }
            // alpha 通道保持源图的（输出统一为不透明 PNG）
            out[srcIdx + 3] = 255;
            blendedPixels += 1;
        }
    }

    const data = await encodeRgba(out, src.width, src.height);
    const totalPixels = src.width * src.height;
    return {
        data,
        stats: {
            width: src.width,
            height: src.height,
            box,
            featherPx,
            changedRatio: totalPixels > 0 ? Number((blendedPixels / totalPixels).toFixed(4)) : 0,
            meanDelta: blendedPixels > 0 ? Number((deltaSum / (blendedPixels * 3)).toFixed(2)) : 0,
        },
    };
}

/** 同时把多张目标脸贴到不同框上（一帧多人）。 */
export async function swapFacesOnImage(
    source: Buffer,
    targets: Array<{ face: Buffer; options: SwapFaceOptions }>,
): Promise<SwapFaceResult> {
    let current = source;
    let last: SwapFaceResult | null = null;
    for (const item of targets) {
        last = await swapFaceOnImage(current, item.face, item.options);
        current = last.data;
    }
    if (!last) {
        const decoded = await decodeRgba(source);
        return {
            data: await encodeRgba(decoded.data, decoded.width, decoded.height),
            stats: {
                width: decoded.width,
                height: decoded.height,
                box: { x: 0, y: 0, width: decoded.width, height: decoded.height },
                featherPx: 0,
                changedRatio: 0,
                meanDelta: 0,
            },
        };
    }
    return last;
}