/**
 * APNG 封装：把同一尺寸的 PNG 帧序列拼成一张会动的 PNG。
 *
 * 为什么用它做动画交付：
 * - 零依赖：Chromium 已经给出 PNG 帧，APNG 只是搬运 IDAT → fdAT，不重新编码；
 * - 浏览器/Electron 直接播放（<img src="x.apng">），无需视频编码器；
 * - 确定性：帧内容由渲染时的 setTime 决定，不受实时录制抖动影响。
 *
 * 需要 MP4/WebM 时再由工具层调用 ffmpeg，本模块不关心。
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
        let value = index;
        for (let bit = 0; bit < 8; bit += 1) {
            value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        }
        table[index] = value >>> 0;
    }
    return table;
})();

function crc32(buffer: Buffer): number {
    let crc = 0xffffffff;
    for (let index = 0; index < buffer.length; index += 1) {
        crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

interface PngChunk {
    type: string;
    data: Buffer;
}

function readPngChunks(png: Buffer): PngChunk[] {
    if (png.length < PNG_SIGNATURE.length || !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        throw new Error('不是合法的 PNG：签名不匹配');
    }
    const chunks: PngChunk[] = [];
    let offset = PNG_SIGNATURE.length;
    while (offset + 8 <= png.length) {
        const length = png.readUInt32BE(offset);
        const type = png.toString('ascii', offset + 4, offset + 8);
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > png.length) break;
        chunks.push({ type, data: png.subarray(dataStart, dataEnd) });
        offset = dataEnd + 4;
        if (type === 'IEND') break;
    }
    return chunks;
}

function buildChunk(type: string, data: Buffer): Buffer {
    const typeBuffer = Buffer.from(type, 'ascii');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const crcBuffer = Buffer.alloc(4);
    crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
    return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}

export interface ApngOptions {
    /** 每帧停留毫秒；<=0 时按 1ms 处理 */
    delayMs?: number;
    /** 0 = 无限循环 */
    loops?: number;
}

/**
 * 把 PNG 帧序列封装成 APNG。
 * 所有帧必须尺寸/色彩类型一致（同一渲染器输出必然满足）。
 */
export function encodeApng(frames: Buffer[], options: ApngOptions = {}): Buffer {
    if (frames.length === 0) throw new Error('APNG 至少需要 1 帧');
    const delayMs = Math.max(1, Math.round(options.delayMs ?? 33));
    const loops = Math.max(0, Math.round(options.loops ?? 0));

    const parsed = frames.map((frame) => readPngChunks(frame));
    const first = parsed[0];
    const ihdr = first.find((chunk) => chunk.type === 'IHDR');
    if (!ihdr || ihdr.data.length < 13) throw new Error('PNG 缺少 IHDR');
    const width = ihdr.data.readUInt32BE(0);
    const height = ihdr.data.readUInt32BE(4);
    for (const frame of parsed.slice(1)) {
        const header = frame.find((chunk) => chunk.type === 'IHDR');
        if (!header || !header.data.equals(ihdr.data)) {
            throw new Error('APNG 帧尺寸/色彩类型必须一致');
        }
    }

    const parts: Buffer[] = [PNG_SIGNATURE, buildChunk('IHDR', ihdr.data)];
    // acTL 必须出现在第一个 IDAT 之前
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(frames.length, 0);
    actl.writeUInt32BE(loops, 4);
    parts.push(buildChunk('acTL', actl));

    let sequence = 0;
    const frameControl = () => {
        const fcTL = Buffer.alloc(26);
        fcTL.writeUInt32BE(sequence++, 0);
        fcTL.writeUInt32BE(width, 4);
        fcTL.writeUInt32BE(height, 8);
        fcTL.writeUInt32BE(0, 12);
        fcTL.writeUInt32BE(0, 16);
        fcTL.writeUInt16BE(delayMs, 20);
        fcTL.writeUInt16BE(1000, 22);
        fcTL.writeUInt8(0, 24); // APNG_DISPOSE_OP_NONE
        fcTL.writeUInt8(0, 25); // APNG_BLEND_OP_SOURCE
        return buildChunk('fcTL', fcTL);
    };

    parsed.forEach((chunks, frameIndex) => {
        parts.push(frameControl());
        for (const chunk of chunks) {
            if (chunk.type !== 'IDAT') continue;
            if (frameIndex === 0) {
                // 默认帧：保持原始 IDAT
                parts.push(buildChunk('IDAT', chunk.data));
            } else {
                const fdat = Buffer.alloc(4 + chunk.data.length);
                fdat.writeUInt32BE(sequence++, 0);
                chunk.data.copy(fdat, 4);
                parts.push(buildChunk('fdAT', fdat));
            }
        }
    });

    parts.push(buildChunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(parts);
}

/** 解析 APNG/PNG 结构，供自检与单测使用 */
export function inspectPngChunks(png: Buffer): PngChunk[] {
    return readPngChunks(png);
}
