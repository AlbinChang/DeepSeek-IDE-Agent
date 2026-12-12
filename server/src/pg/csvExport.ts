import { createWriteStream, type WriteStream } from 'node:fs';
import { once } from 'node:events';
import { PG_ERROR_CODES, PgToolError } from './pgProtocol.js';

export interface CsvExportFormat {
    delimiter: ',' | ';' | '\t' | '|';
    includeHeader: boolean;
    bom: boolean;
    nullValue: string;
    quoteAll: boolean;
    lineEnding: '\r\n' | '\n';
}

export function normalizeCsvExportFormat(payload: Record<string, unknown>): CsvExportFormat {
    const delimiter = payload.delimiter ?? ',';
    if (![',', ';', '\t', '|'].includes(String(delimiter))) {
        throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'delimiter 只支持逗号、分号、制表符或竖线。');
    }
    const lineEnding = payload.lineEnding ?? 'CRLF';
    if (lineEnding !== 'CRLF' && lineEnding !== 'LF') {
        throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'lineEnding 只支持 CRLF 或 LF。');
    }
    const nullValue = payload.nullValue ?? '';
    if (typeof nullValue !== 'string' || Buffer.byteLength(nullValue, 'utf8') > 1024) {
        throw new PgToolError(PG_ERROR_CODES.invalidRequest, 'nullValue 必须是不超过 1024 字节的字符串。');
    }
    return {
        delimiter: delimiter as CsvExportFormat['delimiter'],
        includeHeader: payload.includeHeader !== false,
        bom: payload.bom !== false,
        nullValue,
        quoteAll: payload.quoteAll === true,
        lineEnding: lineEnding === 'CRLF' ? '\r\n' : '\n',
    };
}

/** 无损序列化 PG 值，再按 RFC 4180 规则转义；不在内存中拼接整表。 */
export function formatCsvCell(value: unknown, format: CsvExportFormat): string {
    if (value === null || value === undefined) return escapeCsv(format.nullValue, format);
    let text: string;
    if (typeof value === 'string') text = value;
    else if (typeof value === 'bigint') text = value.toString();
    else if (value instanceof Date) text = value.toISOString();
    else if (Buffer.isBuffer(value)) text = `\\x${value.toString('hex')}`;
    else if (typeof value === 'object') {
        try {
            text = JSON.stringify(value);
        } catch {
            text = String(value);
        }
    } else text = String(value);
    return escapeCsv(text, format);
}

function escapeCsv(text: string, format: CsvExportFormat): string {
    const mustQuote = format.quoteAll
        || text.includes(format.delimiter)
        || text.includes('"')
        || text.includes('\r')
        || text.includes('\n');
    return mustQuote ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_CHUNK_SIZE = 64 * 1024;

export class CsvStreamWriter {
    private stream?: WriteStream;
    private streamError?: Error;
    private bytesValue = 0;
    private pendingText = '';

    constructor(
        private readonly filePath: string,
        private readonly format: CsvExportFormat,
    ) {}

    get bytes(): number {
        return this.bytesValue;
    }

    async open(): Promise<void> {
        const stream = createWriteStream(this.filePath, {
            flags: 'wx',
            encoding: 'utf8',
            highWaterMark: CSV_CHUNK_SIZE,
        });
        this.stream = stream;
        this.streamError = undefined;
        // 常驻 error 监听：两次 flush 之间一旦出错，避免未处理的 'error' 事件使进程崩溃。
        stream.on('error', (error: Error) => {
            this.streamError = error;
        });
        await new Promise<void>((resolve, reject) => {
            const onOpen = () => {
                stream.off('error', onError);
                resolve();
            };
            const onError = (error: Error) => {
                stream.off('open', onOpen);
                reject(error);
            };
            stream.once('open', onOpen);
            stream.once('error', onError);
        });
        if (this.format.bom) await this.writeBuffer(Buffer.from('\uFEFF', 'utf8'));
    }

    async writeHeader(columns: string[]): Promise<void> {
        if (this.format.includeHeader) await this.writeRows([columns]);
    }

    async writeRows(rows: unknown[][]): Promise<void> {
        for (const row of rows) {
            this.pendingText += `${row.map((cell) => formatCsvCell(cell, this.format)).join(this.format.delimiter)}${this.format.lineEnding}`;
            if (this.pendingText.length >= CSV_CHUNK_SIZE) await this.flush();
        }
    }

    private async flush(): Promise<void> {
        if (!this.pendingText) return;
        const buffer = Buffer.from(this.pendingText, 'utf8');
        this.pendingText = '';
        await this.writeBuffer(buffer);
    }

    private async writeBuffer(buffer: Buffer): Promise<void> {
        const stream = this.stream;
        if (this.streamError) {
            throw new PgToolError(PG_ERROR_CODES.interrupted, `CSV 导出写入失败：${this.streamError.message}`);
        }
        if (!stream || stream.destroyed) {
            throw new PgToolError(PG_ERROR_CODES.interrupted, 'CSV 导出文件流已关闭。');
        }
        this.bytesValue += buffer.length;
        if (!stream.write(buffer)) await once(stream, 'drain');
    }

    async close(): Promise<void> {
        const stream = this.stream;
        if (!stream) return;
        await this.flush();
        stream.end();
        await once(stream, 'finish');
        this.stream = undefined;
    }

    /** 失败清理：停止新写入，先让已提交的少量缓冲写完再删除临时文件。 */
    async dispose(): Promise<void> {
        const stream = this.stream;
        this.stream = undefined;
        this.pendingText = '';
        if (!stream || stream.destroyed) return;
        stream.end();
        await once(stream, 'close').catch(() => undefined);
    }
}
