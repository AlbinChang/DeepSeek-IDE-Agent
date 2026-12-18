import { describe, expect, it } from 'vitest';
import { BLENDER_ERROR_CODES, BlenderToolError } from '@/blender/blenderProtocol.js';
import { NdjsonLineDecoder, encodeNdjsonLine } from '@/blender/ndjson.js';
describe('NdjsonLineDecoder', () => { it('buffers half lines until the newline arrives', () => {
        const decoder = new NdjsonLineDecoder();
        expect(decoder.push('{"id":1,"op":')).toEqual([]);
        expect(decoder.pendingChars).toBeGreaterThan(0);
        expect(decoder.push('"info"}')).toEqual([]);
        expect(decoder.push('\n')).toEqual([{ ok: true, value: { id: 1, op: 'info' } }]);
        expect(decoder.pendingChars).toBe(0);
    });
    it('decodes multi-byte characters split across chunks', () => {
        const payload = Buffer.from('{"message":"中文路径"}\n', 'utf8');
        const cut = payload.indexOf(Buffer.from('中', 'utf8')) + 1;
        const decoder = new NdjsonLineDecoder();
        expect(decoder.push(payload.subarray(0, cut))).toEqual([]);
        expect(decoder.push(payload.subarray(cut))).toEqual([{ ok: true, value: { message: '中文路径' } }]);
    });
    it('handles CRLF, several lines per chunk and blank lines', () => { const decoder = new NdjsonLineDecoder();
        const lines = decoder.push('{"a":1}\r\n\r\n{"b":2}\n   \n{"c":3}\n');
        expect(lines).toEqual([{ ok: true, value: { a: 1 } }, { ok: true, value: { b: 2 } },
            { ok: true, value: { c: 3 } },]);
    });
    it('reports malformed lines without breaking the stream', () => {
        const decoder = new NdjsonLineDecoder({ maxRawChars: 10 });
        const lines = decoder.push('not json\n{"ok":true}\n');
        expect(lines[0]).toEqual({ ok: false, reason: 'malformed', raw: 'not json' });
        expect(lines[1]).toEqual({ ok: true, value: { ok: true } });
    });
    it('drops a complete oversized line and keeps parsing the next one', () => {
        const decoder = new NdjsonLineDecoder({ maxLineBytes: 64 });
        const lines = decoder.push(`${'x'.repeat(200)}\n{"id":2}\n`);
        expect(lines).toEqual([{ ok: false, reason: 'oversized', raw: '' }, { ok: true, value: { id: 2 } },]);
        expect(decoder.droppedLines).toBe(1);
    });
    it('drops an oversized line that arrives in chunks', () => {
        const decoder = new NdjsonLineDecoder({ maxLineBytes: 64 });
        expect(decoder.push('y'.repeat(40))).toEqual([]);
        expect(decoder.push('y'.repeat(40))).toEqual([]);
        // 超长行的剩余部分连同下一个换行一起丢弃，之后恢复正常。
        expect(decoder.push('tail\n{"id":3}\n')).toEqual([{ ok: true, value: { id: 3 } }]);
        expect(decoder.droppedLines).toBe(1);
        expect(decoder.pendingChars).toBe(0);
    });
    it('measures the limit in bytes, not characters', () => {
        const decoder = new NdjsonLineDecoder({ maxLineBytes: 40 });
        // 20 个三字节汉字 = 60 字节，超过 40 字节上限。
        expect(decoder.push(`${'汉'.repeat(20)}\n{"id":4}\n`)).toEqual([
            { ok: false, reason: 'oversized', raw: '' }, { ok: true, value: { id: 4 } }, ]);
    });
    it('counts 4-byte UTF-8 characters (emoji/surrogate pairs) by bytes', () => {
        const decoder = new NdjsonLineDecoder({ maxLineBytes: 40 });
        // 11 个 emoji = 22 个 UTF-16 码元、44 字节，超过 40 字节上限。
        expect(decoder.push(`${'😀'.repeat(11)}\n{"id":14}\n`)).toEqual([
            { ok: false, reason: 'oversized', raw: '' }, { ok: true, value: { id: 14 } }, ]);
    });
    it('flushes a trailing half line at EOF', () => { const decoder = new NdjsonLineDecoder();
        expect(decoder.push('{"id":5,"ok":true}')).toEqual([]);
        expect(decoder.flush()).toEqual([{ ok: true, value: { id: 5, ok: true } }]);
        expect(decoder.flush()).toEqual([]);
    });
    it('discards an unfinished oversized line at EOF', () => {
        const decoder = new NdjsonLineDecoder({ maxLineBytes: 16 });
        expect(decoder.push('z'.repeat(64))).toEqual([]);
        expect(decoder.flush()).toEqual([]);
        expect(decoder.droppedLines).toBe(1);
    });
    it('recovers after reset', () => { const decoder = new NdjsonLineDecoder();
        decoder.push('{"partial":');
        decoder.reset();
        expect(decoder.pendingChars).toBe(0);
        expect(decoder.push('{"id":6}\n')).toEqual([{ ok: true, value: { id: 6 } }]);
    });
});
describe('encodeNdjsonLine', () => { it('appends exactly one newline', () => {
        expect(encodeNdjsonLine({ id: 1, ok: true })).toBe('{"id":1,"ok":true}\n');
    });
    it('rejects messages over the byte limit with a structured error', () => { try {
            encodeNdjsonLine({ blob: 'x'.repeat(100) }, 32);
            throw new Error('expected encodeNdjsonLine to throw');
        } catch (error) { expect(error).toBeInstanceOf(BlenderToolError);
            expect((error as BlenderToolError).code).toBe(BLENDER_ERROR_CODES.protocol);
        }
    });
    it('rejects undefined', () => { expect(() => encodeNdjsonLine(undefined)).toThrow(BlenderToolError);
    });
});
