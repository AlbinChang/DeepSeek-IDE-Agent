/**
 * NDJSON 行编解码：处理 TCP/管道拆包造成的半行、跨块 UTF-8 多字节字符、CRLF，
 * 以及超长行的整行丢弃。client、Electron worker、测试共用同一份实现。
 */
import { BLENDER_ERROR_CODES, BLENDER_MAX_MESSAGE_BYTES, BlenderToolError } from './blenderProtocol.js';

export type NdjsonLineFailure = 'malformed' | 'oversized';
export type NdjsonLineResult =
    | { ok: true; value: unknown }
    | { ok: false; reason: NdjsonLineFailure; raw: string };

export interface NdjsonDecoderOptions {
    /** 单行字节上限；超过后丢弃该行剩余内容，直到下一个换行。 */
    maxLineBytes?: number;
    /** 解析失败时回传的原文最大字符数。 */
    maxRawChars?: number;
}

const DEFAULT_MAX_RAW_CHARS = 2_000;

export class NdjsonLineDecoder {
    private readonly maxLineBytes: number;
    private readonly maxRawChars: number;
    private readonly decoder = new TextDecoder('utf-8');
    private buffer = '';
    /** 正在丢弃一条超长行的剩余内容。 */
    private discarding = false;
    private dropped = 0;

    constructor(options: NdjsonDecoderOptions = {}) {
        this.maxLineBytes = options.maxLineBytes && options.maxLineBytes > 0
            ? options.maxLineBytes
            : BLENDER_MAX_MESSAGE_BYTES;
        this.maxRawChars = options.maxRawChars && options.maxRawChars > 0
            ? options.maxRawChars
            : DEFAULT_MAX_RAW_CHARS;
    }

    /** 因超长而被整行丢弃的行数。 */
    public get droppedLines(): number { return this.dropped; }
    /** 尚未遇到换行的缓冲字符数。 */
    public get pendingChars(): number { return this.buffer.length; }

    /** 喂入一段可能不完整的数据，返回本次能完整解析出的行。 */
    public push(chunk: string | Uint8Array): NdjsonLineResult[] {
        const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
        const results: NdjsonLineResult[] = [];
        this.buffer += text;
        for (;;) {
            const index = this.buffer.indexOf('\n');
            if (index < 0) break;
            const line = this.buffer.slice(0, index);
            this.buffer = this.buffer.slice(index + 1);
            if (this.discarding) {
                // 超长行的尾部：连同换行一起丢掉，下一行恢复正常解析。
                this.discarding = false;
                this.dropped += 1;
                continue;
            }
            const parsed = this.parse(line);
            if (parsed) results.push(parsed);
        }
        if (this.discarding) {
            this.buffer = '';
        } else if (this.overflowed(this.buffer)) {
            this.discarding = true;
            this.buffer = '';
        }
        return results;
    }

    /** 输入结束时调用：把残留的半行当作最后一行处理。 */
    public flush(): NdjsonLineResult[] {
        const tail = this.buffer;
        this.buffer = '';
        this.decoder.decode();
        if (this.discarding) {
            this.discarding = false;
            this.dropped += 1;
            return [];
        }
        const parsed = this.parse(tail);
        return parsed ? [parsed] : [];
    }

    public reset(): void {
        this.buffer = '';
        this.discarding = false;
        this.decoder.decode();
    }

    /** UTF-8 每字符最多 3 字节（BMP），先用字符数做快速排除，避免每次 push 都全量计字节。 */
    private overflowed(text: string): boolean {
        return text.length * 3 > this.maxLineBytes && Buffer.byteLength(text, 'utf8') > this.maxLineBytes;
    }

    private parse(line: string): NdjsonLineResult | null {
        const text = line.endsWith('\r') ? line.slice(0, -1) : line;
        if (this.overflowed(text)) {
            this.dropped += 1;
            return { ok: false, reason: 'oversized', raw: '' };
        }
        const trimmed = text.trim();
        if (!trimmed) return null;
        try {
            return { ok: true, value: JSON.parse(trimmed) };
        } catch {
            return { ok: false, reason: 'malformed', raw: trimmed.slice(0, this.maxRawChars) };
        }
    }
}

/** 序列化为一行 NDJSON（含结尾换行）；超过上限时抛结构化错误。 */
export function encodeNdjsonLine(value: unknown, maxBytes: number = BLENDER_MAX_MESSAGE_BYTES): string {
    if (value === undefined) {
        throw new BlenderToolError(BLENDER_ERROR_CODES.protocol, 'IPC 消息不能为 undefined。');
    }
    const line = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(line, 'utf8') > maxBytes) {
        throw new BlenderToolError(
            BLENDER_ERROR_CODES.protocol,
            `IPC 消息超过上限（${maxBytes} 字节）。`,
        );
    }
    return line;
}
