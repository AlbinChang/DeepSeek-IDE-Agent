import { describe, expect, it } from 'vitest';
import sharp from 'sharp';

import { clampFaceBox, resetMaskCache, swapFaceOnImage, swapFacesOnImage } from './swapEngine.js';

/** 造一张"待换脸"的底图：灰底 + 中央蓝色块。 */
async function makeSource(width = 400, height = 300): Promise<Buffer> {
    return await sharp({ create: { width, height, channels: 3, background: { r: 100, g: 100, b: 100 } } })
        .composite([{
            input: await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 20, g: 20, b: 180 } } })
                .png().toBuffer(),
            left: 150,
            top: 100,
        }])
        .png()
        .toBuffer();
}

async function makeFace(color: { r: number; g: number; b: number }, size = 50): Promise<Buffer> {
    return await sharp({ create: { width: size, height: size, channels: 3, background: color } }).png().toBuffer();
}

async function readPixel(png: Buffer, x: number, y: number) {
    const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const idx = (y * info.width + x) * 4;
    return { r: data[idx], g: data[idx + 1], b: data[idx + 2] };
}

describe('clampFaceBox', () => {
    it('把越界框夹回画布内并保证最小 2px', () => {
        expect(clampFaceBox({ x: -10, y: -10, width: 500, height: 500 }, 100, 80))
            .toEqual({ x: 0, y: 0, width: 100, height: 80 });
        expect(clampFaceBox({ x: 90, y: 70, width: 50, height: 50 }, 100, 80))
            .toEqual({ x: 90, y: 70, width: 10, height: 10 });
        expect(clampFaceBox({ x: 0, y: 0, width: 0, height: 0 }, 100, 80).width).toBe(2);
    });
});

describe('swapFaceOnImage', () => {
    it('把目标脸贴进框内：中心变色、四角不受影响、尺寸不变', async () => {
        const source = await makeSource();
        const result = await swapFaceOnImage(source, await makeFace({ r: 240, g: 30, b: 30 }), {
            faceBox: { x: 150, y: 100, width: 100, height: 100 },
        });

        const out = await sharp(result.data).metadata();
        expect(out.width).toBe(400);
        expect(out.height).toBe(300);

        const center = await readPixel(result.data, 200, 150);
        expect(center.r).toBeGreaterThan(200);
        expect(center.g).toBeLessThan(70);
        expect(center.b).toBeLessThan(70);

        const corner = await readPixel(result.data, 5, 5);
        expect(corner).toEqual({ r: 100, g: 100, b: 100 });

        expect(result.stats.width).toBe(400);
        expect(result.stats.height).toBe(300);
        expect(result.stats.changedRatio).toBeGreaterThan(0.04);
        expect(result.stats.changedRatio).toBeLessThan(0.12);
        expect(result.stats.meanDelta).toBeGreaterThan(0);
        // 默认羽化 = 短边/8
        expect(result.stats.featherPx).toBe(13);
    });

    it('羽化让边缘出现过渡色（不是硬切）', async () => {
        const source = await makeSource();
        const result = await swapFaceOnImage(source, await makeFace({ r: 240, g: 30, b: 30 }), {
            faceBox: { x: 150, y: 100, width: 100, height: 100 },
            featherPx: 12,
        });
        // 羽化后沿中心竖线应出现多个"红与底图混合"的过渡像素，而不是硬切
        const { data, info } = await sharp(result.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        let transitional = 0;
        for (let y = 100; y < 200; y += 1) {
            const r = data[(y * info.width + 200) * 4];
            if (r > 105 && r < 235) transitional += 1;
        }
        expect(transitional).toBeGreaterThanOrEqual(8);
    });

    it('scale 放大后覆盖面积更大', async () => {
        const source = await makeSource();
        const normal = await swapFaceOnImage(source, await makeFace({ r: 240, g: 30, b: 30 }), {
            faceBox: { x: 150, y: 100, width: 100, height: 100 }, featherPx: 4,
        });
        const bigger = await swapFaceOnImage(source, await makeFace({ r: 240, g: 30, b: 30 }), {
            faceBox: { x: 150, y: 100, width: 100, height: 100 }, featherPx: 4, scale: 1.3,
        });
        expect(bigger.stats.changedRatio).toBeGreaterThan(normal.stats.changedRatio);
    });

    it('越界框不会崩，改成贴到可见区域', async () => {
        const source = await makeSource();
        const result = await swapFaceOnImage(source, await makeFace({ r: 240, g: 30, b: 30 }), {
            faceBox: { x: 380, y: 280, width: 100, height: 100 }, featherPx: 2,
        });
        expect(result.stats.box).toEqual({ x: 380, y: 280, width: 20, height: 20 });
        expect(result.data.length).toBeGreaterThan(0);
    });

    it('源图或目标脸过小时抛出可读错误', async () => {
        const tiny = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fff' } }).png().toBuffer();
        await expect(swapFaceOnImage(tiny, await makeFace({ r: 1, g: 2, b: 3 }), {
            faceBox: { x: 0, y: 0, width: 4, height: 4 },
        })).rejects.toThrow(/源图片过小/);

const tinyFace = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#fff' } }).png().toBuffer();
        await expect(swapFaceOnImage(await makeSource(), tinyFace, {
            faceBox: { x: 150, y: 100, width: 100, height: 100 },
        })).rejects.toThrow(/目标脸图片过小/);
    });
});

describe('性能优化后的正确性不变量', () => {
    it('PNG compressionLevel 0 是无损存储：中心像素精确等于目标色', async () => {
        const source = await makeSource();
        const result = await swapFaceOnImage(source, await makeFace({ r: 12, g: 200, b: 90 }), {
            faceBox: { x: 150, y: 100, width: 100, height: 100 },
            featherPx: 0,
            compressionLevel: 0,
        });
        // 提高体积换速度的前提是"无损"：这里验证解码后像素精确不变
        expect(await readPixel(result.data, 200, 150)).toEqual({ r: 12, g: 200, b: 90 });
    });

    it('多人单次编解码与逐个串行换脸结果一致', async () => {
        const source = await makeSource(400, 300);
        const faceA = await makeFace({ r: 240, g: 30, b: 30 }, 60);
        const faceB = await makeFace({ r: 20, g: 200, b: 240 }, 60);
        const boxA = { x: 120, y: 90, width: 80, height: 80 };
        const boxB = { x: 220, y: 120, width: 70, height: 70 };

        const multi = await swapFacesOnImage(source, [
            { face: faceA, options: { faceBox: boxA, featherPx: 6 } },
            { face: faceB, options: { faceBox: boxB, featherPx: 6 } },
        ]);
        // 旧实现等价物：串行两次 swapFaceOnImage（中间一次无损 PNG 往返）
        const step1 = await swapFaceOnImage(source, faceA, { faceBox: boxA, featherPx: 6 });
        const step2 = await swapFaceOnImage(step1.data, faceB, { faceBox: boxB, featherPx: 6 });

        const a = await sharp(multi.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const b = await sharp(step2.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        let maxDelta = 0;
        for (let index = 0; index < a.data.length; index += 1) {
            const delta = Math.abs(a.data[index] - b.data[index]);
            if (delta > maxDelta) maxDelta = delta;
        }
        expect(maxDelta).toBeLessThanOrEqual(2);
        expect(multi.stats.box).toEqual(boxB);
    });

    it('遮罩缓存不会串用不同羽化，清空后仍可复现同一结果', async () => {
        const source = await makeSource();
        const face = await makeFace({ r: 240, g: 30, b: 30 });
        const box = { x: 150, y: 100, width: 100, height: 100 };

        const sharpEdge = await swapFaceOnImage(source, face, { faceBox: box, featherPx: 1 });
        const softEdge = await swapFaceOnImage(source, face, { faceBox: box, featherPx: 20 });
        // 注意：羽化越大，椭圆本体被 inset 收得越多，覆盖面积反而略降
        // （实测 feather=1 → 0.0687，feather=20 → 0.0613），所以不能用 changedRatio 判方向，
        // 直接比像素：两个结果必须真的不同，否则说明缓存串用了同一张遮罩。
        const a = await sharp(sharpEdge.data).ensureAlpha().raw().toBuffer();
        const b = await sharp(softEdge.data).ensureAlpha().raw().toBuffer();
        let diffPixels = 0;
        for (let index = 0; index < a.length; index += 4) {
            if (a[index] !== b[index] || a[index + 1] !== b[index + 1] || a[index + 2] !== b[index + 2]) {
                diffPixels += 1;
            }
        }
        expect(diffPixels).toBeGreaterThan(100);

        resetMaskCache();
        const again = await swapFaceOnImage(source, face, { faceBox: box, featherPx: 1 });
        expect(again.stats).toEqual(sharpEdge.stats);
    });
});
