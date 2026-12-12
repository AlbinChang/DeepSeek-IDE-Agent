/**
 * 换脸性能基准（可复跑）
 *
 * 目的：把「慢」拆成可测量的分段（解码 / 融合 / 编码 / 多人重复编码 / 视频转码），
 * 并守住阈值，防止后续改动把性能倒退回去。
 *
 * 数据用噪声图而不是纯色图：纯色 PNG 压缩率极高，编码耗时会严重低估真实照片场景。
 *
 * 基线（优化前，2026-12-12 同机实测 1920×1080 源 + 400×400 脸）：
 *   decode 99ms / PNG(默认级别6) 592ms / 融合+遮罩 154ms / 单张端到端 845ms / 三张脸 2298ms
 */
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { mapWithConcurrency, swapFaceOnImage, swapFacesOnImage } from '@/opencv/swapEngine.js';

const SOURCE_W = 1920;
const SOURCE_H = 1080;
const FACE_W = 400;
const FACE_H = 400;
const FACE_BOX = { x: 700, y: 300, width: FACE_W, height: FACE_H };
const THREE_FACES = [
    { faceBox: FACE_BOX },
    { faceBox: { x: 100, y: 100, width: 200, height: 200 } },
    { faceBox: { x: 1400, y: 500, width: 200, height: 200 } },
];

function noiseRgba(width: number, height: number, seed = 1): Buffer {
    const buffer = Buffer.allocUnsafe(width * height * 4);
    let state = seed;
    for (let index = 0; index < width * height; index += 1) {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        const offset = index * 4;
        buffer[offset] = state & 0xff;
        buffer[offset + 1] = (state >> 8) & 0xff;
        buffer[offset + 2] = (state >> 16) & 0xff;
        buffer[offset + 3] = 255;
    }
    return buffer;
}

async function pngOf(width: number, height: number, seed: number): Promise<Buffer> {
    return await sharp(noiseRgba(width, height, seed), { raw: { width, height, channels: 4 } }).png().toBuffer();
}

function median(values: number[]): number {
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.floor(sorted.length / 2)];
}

async function timeIt(task: () => Promise<unknown>, rounds: number): Promise<number> {
    // 第一轮当 warmup（JIT / wasm 页预热）
    await task();
    const samples: number[] = [];
    for (let index = 0; index < rounds; index += 1) {
        const startedAt = performance.now();
        await task();
        samples.push(performance.now() - startedAt);
    }
    return median(samples);
}

describe('换脸性能基准', () => {
    it('分段耗时与端到端吞吐', async () => {
        const source = await pngOf(SOURCE_W, SOURCE_H, 7);
        const face = await pngOf(FACE_W, FACE_H, 11);

        const decodeMs = await timeIt(
            () => sharp(source).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
            3,
        );
        const encodeDefaultMs = await timeIt(
            () => sharp(noiseRgba(SOURCE_W, SOURCE_H, 3), { raw: { width: SOURCE_W, height: SOURCE_H, channels: 4 } }).png().toBuffer(),
            3,
        );
        const encodeFastMs = await timeIt(
            () => sharp(noiseRgba(SOURCE_W, SOURCE_H, 3), { raw: { width: SOURCE_W, height: SOURCE_H, channels: 4 } })
                .png({ compressionLevel: 0 }).toBuffer(),
            3,
        );
        const swapPngMs = await timeIt(
            () => swapFaceOnImage(source, face, { faceBox: FACE_BOX }),
            3,
        );
        const swapJpegMs = await timeIt(
            () => swapFaceOnImage(source, face, { faceBox: FACE_BOX, format: 'jpeg' }),
            3,
        );
        const tripleMs = await timeIt(
            () => swapFacesOnImage(source, THREE_FACES.map((item) => ({ face, options: item }))),
            2,
        );
        const swapped = await swapFaceOnImage(source, face, { faceBox: FACE_BOX });
        // 视频旧路径的额外开销：PNG → JPEG 再编码一次（优化后已不再发生）
        const transcodeMs = await timeIt(() => sharp(swapped.data).jpeg({ quality: 92 }).toBuffer(), 3);

        const report = {
            sourcePx: `${SOURCE_W}x${SOURCE_H}`,
            decodeMs: Math.round(decodeMs),
            encodePngDefaultMs: Math.round(encodeDefaultMs),
            encodePngLevel0Ms: Math.round(encodeFastMs),
            swapPngMs: Math.round(swapPngMs),
            swapJpegMs: Math.round(swapJpegMs),
            swapThreeFacesMs: Math.round(tripleMs),
            legacyPngToJpegMs: Math.round(transcodeMs),
            encodedBytes: swapped.data.length,
            // 相对基线（845 / 2298）的加速倍数，便于直接看是否达标
            speedupSingle: Number((845 / swapPngMs).toFixed(2)),
            speedupTriple: Number((2298 / tripleMs).toFixed(2)),
        };
        console.log('[bench] ' + JSON.stringify(report));

        // 阈值基于本机实测并留有余量：只拦"整体性倒退"，不做跨机器横向比较
        // 达标线：优化前单张 845ms、三张脸 2298ms，「提升 1 倍」= 降到 50% 以内（≤422 / ≤1149）。
        // 阈值取 450 / 1400 留出机器差异余量，同时用 speedup 字段双重判定。
        expect(swapPngMs).toBeLessThan(450);
        expect(swapJpegMs).toBeLessThan(450);
        expect(tripleMs).toBeLessThan(1400);
        expect(report.speedupSingle).toBeGreaterThan(2);
        expect(report.speedupTriple).toBeGreaterThan(2);
    }, 180_000);

    it('批量并发吞吐：4 路并发应比串行快 1.5 倍以上', async () => {
        const sources = await Promise.all(
            Array.from({ length: 8 }, (_, index) => pngOf(SOURCE_W, SOURCE_H, index + 21)),
        );
        const face = await pngOf(FACE_W, FACE_H, 11);

        const serial = await timeIt(async () => {
            for (const source of sources) {
                await swapFaceOnImage(source, face, { faceBox: FACE_BOX });
            }
        }, 1);
        const pooled = await timeIt(
            () => mapWithConcurrency(sources, 4, (source) => swapFaceOnImage(source, face, { faceBox: FACE_BOX })),
            1,
        );

        console.log('[bench-pool] ' + JSON.stringify({
            frames: sources.length,
            serialMs: Math.round(serial),
            pool4Ms: Math.round(pooled),
            throughputSpeedup: Number((serial / pooled).toFixed(2)),
        }));
        // 单张延迟不变，收益全在吞吐；阈值 1.5 留机器差异余量（本机实测约 1.9~2.1x）
        expect(serial / pooled).toBeGreaterThan(1.5);
    }, 240_000);
});