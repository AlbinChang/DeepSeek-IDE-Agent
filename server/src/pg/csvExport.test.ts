import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CsvStreamWriter, formatCsvCell, normalizeCsvExportFormat } from '@/pg/csvExport.js';

const { createWriteStreamMock } = vi.hoisted(() => ({ createWriteStreamMock: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, createWriteStream: createWriteStreamMock };
});
const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

const format = (overrides: Record<string, unknown> = {}) => normalizeCsvExportFormat(overrides);

describe('CSV export formatting', () => {
    it('escapes delimiters, quotes, newlines, nulls and structured values without truncating content', () => {
        const csv = format();
        expect(formatCsvCell('plain', csv)).toBe('plain');
        expect(formatCsvCell('a,b', csv)).toBe('"a,b"');
        expect(formatCsvCell('a"b', csv)).toBe('"a""b"');
        expect(formatCsvCell('first\r\nsecond', csv)).toBe('"first\r\nsecond"');
        expect(formatCsvCell(null, csv)).toBe('');
        expect(formatCsvCell(null, format({ nullValue: 'NULL' }))).toBe('NULL');
        expect(formatCsvCell({ a: 'b' }, csv)).toBe('"{""a"":""b""}"');
        expect(formatCsvCell(9007199254740993n, csv)).toBe('9007199254740993');
        expect(formatCsvCell(Buffer.from([0xde, 0xad]), csv)).toBe('\\xdead');
        const longSuffix = `prefix-${'x'.repeat(10000)}-suffix`;
        expect(formatCsvCell(longSuffix, csv)).toBe(longSuffix);
    });

    it('validates delimiter, line endings and null representation', () => {
        expect(() => format({ delimiter: '::' })).toThrow(/delimiter/);
        expect(() => format({ lineEnding: 'CR' })).toThrow(/lineEnding/);
        expect(() => format({ nullValue: 'x'.repeat(2000) })).toThrow(/nullValue/);
    });
});

describe('CsvStreamWriter', () => {
    let root: string;

    beforeEach(async () => {
        createWriteStreamMock.mockReset();
        createWriteStreamMock.mockImplementation(actualFs.createWriteStream);
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-csv-writer-'));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it('writes BOM, headers, escaped values and CRLF with a bounded stream', async () => {
        const target = path.join(root, 'data.csv');
        const writer = new CsvStreamWriter(target, format());
        await writer.open();
        await writer.writeHeader(['id', 'value']);
        await writer.writeRows([[1, '中文,后缀'], [2, null]]);
        await writer.close();

        const buffer = await fs.readFile(target);
        expect(buffer.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
        expect(buffer.toString('utf8')).toBe('\uFEFFid,value\r\n1,"中文,后缀"\r\n2,\r\n');
        expect(writer.bytes).toBe(buffer.length);
    });

    it('matches per-row formatting bytes for randomized Unicode, quotes, multiline and null values', async () => {
        const target = path.join(root, 'randomized.csv');
        const csv = format({ nullValue: 'NULL' });
        let seed = 0x12345678;
        const random = () => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed / 0x100000000;
        };
        const tokens: unknown[] = [
            '', 'plain', '中文', '😀𐐷', 'a,b', 'a"b', 'first\r\nsecond', 'line\nfeed',
            null, undefined, 0, -12.5, 9007199254740993n, Buffer.from([0xde, 0xad]),
            { nested: ['值', '"', '\n'] }, 'tail\u0000value', 'x'.repeat(1024),
        ];
        const rows = Array.from({ length: 500 }, () => Array.from({ length: 6 }, () => {
            const token = tokens[Math.floor(random() * tokens.length)];
            return typeof token === 'string' && random() > 0.5
                ? token.repeat(1 + Math.floor(random() * 8))
                : token;
        }));
        const writer = new CsvStreamWriter(target, csv);
        await writer.open();
        await writer.writeRows(rows);
        await writer.close();

        const expected = `\uFEFF${rows.map((row) =>
            `${row.map((cell) => formatCsvCell(cell, csv)).join(csv.delimiter)}${csv.lineEnding}`,
        ).join('')}`;
        const buffer = await fs.readFile(target);
        expect(buffer.equals(Buffer.from(expected, 'utf8'))).toBe(true);
        expect(writer.bytes).toBe(buffer.length);
    });

    it('writes approximately 64KiB Buffers and waits for drain before accepting later rows', async () => {
        const chunks: Buffer[] = [];
        const callbacks: Array<() => void> = [];
        const stream = new Writable({
            highWaterMark: 64 * 1024,
            write(chunk, _encoding, callback) {
                chunks.push(Buffer.from(chunk));
                callbacks.push(callback);
            },
        });
        createWriteStreamMock.mockImplementation(() => {
            queueMicrotask(() => stream.emit('open'));
            return stream;
        });
        const writer = new CsvStreamWriter(path.join(root, 'backpressure.csv'), format({ bom: false }));
        await writer.open();
        const writing = writer.writeRows([[ 'x'.repeat(70 * 1024) ], ['last-row']]);
        await vi.waitFor(() => expect(chunks).toHaveLength(1));

        expect(chunks[0]).toBeInstanceOf(Buffer);
        expect(chunks[0].length).toBeGreaterThanOrEqual(64 * 1024);
        callbacks.shift()!();
        await writing;
        expect(chunks).toHaveLength(1);

        const closing = writer.close();
        await vi.waitFor(() => expect(chunks).toHaveLength(2));
        expect(chunks[1].toString('utf8')).toBe('last-row\r\n');
        callbacks.shift()!();
        await closing;
        expect(writer.bytes).toBe(chunks.reduce((total, chunk) => total + chunk.length, 0));
    });

    it('propagates a chunk write failure without retrying or duplicating rows', async () => {
        const chunks: Buffer[] = [];
        const stream = new Writable({
            highWaterMark: 64 * 1024,
            write(chunk, _encoding, callback) {
                chunks.push(Buffer.from(chunk));
                callback(new Error('simulated disk failure'));
            },
        });
        createWriteStreamMock.mockImplementation(() => {
            queueMicrotask(() => stream.emit('open'));
            return stream;
        });
        const writer = new CsvStreamWriter(path.join(root, 'failure.csv'), format({ bom: false }));
        await writer.open();

        await expect(writer.writeRows([['x'.repeat(70 * 1024)], ['must-not-repeat']])).rejects.toThrow('simulated disk failure');
        expect(chunks).toHaveLength(1);
        expect(chunks[0].toString('utf8')).toBe(`${'x'.repeat(70 * 1024)}\r\n`);
        await writer.dispose();
        await expect(writer.close()).resolves.toBeUndefined();
    });

    it('streams 100,000 rows within the performance budget and preserves the final row', async () => {
        const target = path.join(root, 'performance.csv');
        const writer = new CsvStreamWriter(target, format({ bom: false }));
        const startedAt = performance.now();
        await writer.open();
        await writer.writeHeader(['id', 'payload']);
        for (let offset = 0; offset < 100_000; offset += 1000) {
            const rows = Array.from({ length: 1000 }, (_, index) => [offset + index, `value-${offset + index}`]);
            await writer.writeRows(rows);
        }
        await writer.close();
        const elapsedMs = performance.now() - startedAt;

        expect(writer.bytes).toBeGreaterThan(1_000_000);
        expect(elapsedMs).toBeLessThan(5000);
        const content = await fs.readFile(target, 'utf8');
        expect(content.startsWith('id,payload\r\n0,value-0\r\n')).toBe(true);
        expect(content.endsWith('99999,value-99999\r\n')).toBe(true);
        console.info(`[CSV export performance] 100000 rows, ${writer.bytes} bytes, ${elapsedMs.toFixed(1)}ms`);
    });
});
