import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { encodeApng, inspectPngChunks } from './apng.js';

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
        let value = index;
        for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        table[index] = value >>> 0;
    }
    return table;
})();

function crc32(buffer: Buffer): number {
    let crc = 0xffffffff;
    for (let index = 0; index < buffer.length; index += 1) crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
    const typeBuffer = Buffer.from(type, 'ascii');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
    return Buffer.concat([length, typeBuffer, data, crc]);
}

/** 生成纯色 RGBA PNG，用作 APNG 输入 */
function solidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
    const stride = width * 4 + 1;
    const raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y += 1) {
        const row = y * stride;
        raw[row] = 0;
        for (let x = 0; x < width; x += 1) {
            const offset = row + 1 + x * 4;
            raw[offset] = rgba[0];
            raw[offset + 1] = rgba[1];
            raw[offset + 2] = rgba[2];
            raw[offset + 3] = rgba[3];
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

function chunkTypes(png: Buffer): string[] {
    return inspectPngChunks(png).map((chunk) => chunk.type);
}

describe('APNG 封装', () => {
    it('把 PNG 帧序列封装成可循环播放的 APNG', () => {
        const frames = [
            solidPng(4, 3, [255, 0, 0, 255]),
            solidPng(4, 3, [0, 255, 0, 255]),
            solidPng(4, 3, [0, 0, 255, 255]),
        ];
        const apng = encodeApng(frames, { delayMs: 40, loops: 0 });
        const types = chunkTypes(apng);

        expect(apng.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(types[0]).toBe('IHDR');
        expect(types[1]).toBe('acTL');
        expect(types.filter((type) => type === 'fcTL')).toHaveLength(3);
        expect(types.filter((type) => type === 'fdAT')).toHaveLength(2);
        expect(types[types.length - 1]).toBe('IEND');

        const actl = inspectPngChunks(apng).find((chunk) => chunk.type === 'acTL')!;
        expect(actl.data.readUInt32BE(0)).toBe(3);
        expect(actl.data.readUInt32BE(4)).toBe(0);

        const firstControl = inspectPngChunks(apng).find((chunk) => chunk.type === 'fcTL')!;
        expect(firstControl.data.readUInt32BE(4)).toBe(4);
        expect(firstControl.data.readUInt32BE(8)).toBe(3);
        expect(firstControl.data.readUInt16BE(20)).toBe(40);
        expect(firstControl.data.readUInt16BE(22)).toBe(1000);
    });

    it('单帧也合法（没有 fdAT）', () => {
        const apng = encodeApng([solidPng(2, 2, [10, 20, 30, 255])], { delayMs: 100 });
        const types = chunkTypes(apng);
        expect(types.filter((type) => type === 'fdAT')).toHaveLength(0);
        expect(types.filter((type) => type === 'fcTL')).toHaveLength(1);
        expect(types).toContain('IDAT');
    });

    it('拒绝空输入与尺寸不一致的帧', () => {
        expect(() => encodeApng([])).toThrow(/至少需要 1 帧/);
        expect(() => encodeApng([solidPng(2, 2, [0, 0, 0, 255]), solidPng(3, 2, [0, 0, 0, 255])])).toThrow(/尺寸/);
    });
});
