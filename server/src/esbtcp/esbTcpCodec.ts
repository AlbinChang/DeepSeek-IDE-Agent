/**
 * ESB TCP 报文编解码（与 tcp-client `LengthCodec` / `DefaultPacketEncoder` /
 * `DefaultPacketDecoder` 的规则逐条对齐）。
 *
 * 组包：body = payload 按 encoding 编码；len = body.length + (ishead ? msglength : 0)；
 *       head = strhead ? 左补零 ASCII : 大端二进制；发送 head + body。
 * 解包：先读 msglength 字节头 → 解析总长 → bodyLen = ishead ? total - msglength : total；
 *       bodyLen < 0 判协议异常，超 maxBodyBytes 中止；循环读满 bodyLen 再按 encoding 解码。
 */
import iconv from 'iconv-lite';
import {
    ESB_TCP_ERROR_CODES,
    EsbTcpError,
    type EsbTcpMode,
    type EsbTcpProtocolConfig,
} from './esbTcpProtocol.js';

export const ESB_TCP_LIMITS = {
    msglengthMin: 1,
    /** 字符串头位数上限（够表示 10 位长度） */
    msglengthMax: 10,
    /** 二进制头最多 8 字节（对齐 LengthCodec 的 Integer.MAX_VALUE 保护） */
    binaryHeadMax: 8,
    bodyBytesDefault: 10 * 1024 * 1024,
    bodyBytesMax: 64 * 1024 * 1024,
    connectTimeoutDefaultMs: 3_000,
    connectTimeoutMaxMs: 120_000,
    readTimeoutDefaultMs: 5_000,
    readTimeoutMaxMs: 600_000,
    /** 单次请求字符串长度上限（防超长输入吃内存） */
    requestCharsMax: 4 * 1024 * 1024,
    /** 单次工具返回给模型的报文体字节上限，超出落盘 */
    resultBytesDefault: 48 * 1024,
    /** 十六进制预览默认截断字节数 */
    hexPreviewBytes: 2_048,
    sessionsMax: 32,
    sessionIdleTimeoutDefaultMs: 10 * 60 * 1000,
} as const;

export const ESB_TCP_DEFAULT_PROTOCOL: EsbTcpProtocolConfig = Object.freeze({
    msglength: 5,
    strhead: true,
    ishead: false,
    encoding: 'UTF-8',
    maxBodyBytes: ESB_TCP_LIMITS.bodyBytesDefault,
});

/** 编码名归一（iconv 认 utf8/GBK/GB18030/latin1 等别名）。 */
export function normalizeEncoding(value: unknown, label = 'encoding'): string {
    if (value === undefined || value === null || value === '') return ESB_TCP_DEFAULT_PROTOCOL.encoding;
    if (typeof value !== 'string') {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `${label} 必须是字符串，当前 ${typeof value}。`);
    }
    const raw = value.trim();
    if (!raw) return ESB_TCP_DEFAULT_PROTOCOL.encoding;
    if (!iconv.encodingExists(raw)) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.encodingFailed,
            `不支持的字符集 ${JSON.stringify(raw)}。`,
            { hint: '常用值：UTF-8 / GBK / GB18030 / ISO-8859-1。' },
        );
    }
    const canonical = raw.toUpperCase() === 'UTF-8' || raw.toUpperCase() === 'UTF8'
        ? 'UTF-8'
        : raw.toUpperCase() === 'GBK' || raw.toUpperCase() === 'CP936'
            ? 'GBK'
            : raw;
    return canonical;
}

export function normalizeMode(value: unknown, fallback: EsbTcpMode = 'SHORT'): EsbTcpMode {
    if (value === undefined || value === null || value === '') return fallback;
    const text = String(value).trim().toUpperCase();
    if (text === 'SHORT' || text === 'LONG') return text;
    throw new EsbTcpError(
        ESB_TCP_ERROR_CODES.configInvalid,
        `连接模式 ${JSON.stringify(value)} 非法；只能是 SHORT（短连接，默认）或 LONG（长连接）。`,
    );
}

function readInt(value: unknown, label: string, min: number, max: number): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const num = typeof value === 'string' ? Number(value.trim()) : Number(value);
    if (!Number.isFinite(num)) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `${label} 必须是数字，当前 ${JSON.stringify(value)}。`);
    }
    const int = Math.trunc(num);
    if (int < min || int > max) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.configInvalid,
            `${label} 必须在 ${min}~${max} 之间，当前 ${int}。`,
        );
    }
    return int;
}

function readBool(value: unknown, label: string, fallback: boolean): boolean {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const text = String(value).trim().toLowerCase();
    if (text === 'true' || text === '1' || text === 'yes') return true;
    if (text === 'false' || text === '0' || text === 'no') return false;
    throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, `${label} 必须是布尔值，当前 ${JSON.stringify(value)}。`);
}

/** 合并并校验协议参数（缺省取 base，最后回落到默认值）。 */
export function normalizeProtocol(raw: unknown, base: EsbTcpProtocolConfig = ESB_TCP_DEFAULT_PROTOCOL): EsbTcpProtocolConfig {
    if (raw === undefined || raw === null) return { ...base };
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.configInvalid, 'protocol 必须是对象（msglength/strhead/ishead/encoding/maxBodyBytes）。');
    }
    const item = raw as Record<string, unknown>;
    const msglength = readInt(item.msglength, 'protocol.msglength', ESB_TCP_LIMITS.msglengthMin, ESB_TCP_LIMITS.msglengthMax)
        ?? base.msglength;
    const strhead = readBool(item.strhead, 'protocol.strhead', base.strhead);
    if (!strhead && msglength > ESB_TCP_LIMITS.binaryHeadMax) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.configInvalid,
            `二进制头（strhead=false）最多 ${ESB_TCP_LIMITS.binaryHeadMax} 字节，当前 msglength=${msglength}。`,
        );
    }
    return {
        msglength,
        strhead,
        ishead: readBool(item.ishead, 'protocol.ishead', base.ishead),
        encoding: normalizeEncoding(item.encoding ?? base.encoding, 'protocol.encoding'),
        maxBodyBytes: readInt(item.maxBodyBytes, 'protocol.maxBodyBytes', 1, ESB_TCP_LIMITS.bodyBytesMax)
            ?? base.maxBodyBytes,
    };
}

/** 头部构造：字符串头左补零；二进制头大端对齐。 */
export function buildHead(length: number, msglength: number, strhead: boolean): Buffer {
    if (!Number.isInteger(msglength) || msglength < ESB_TCP_LIMITS.msglengthMin || msglength > ESB_TCP_LIMITS.msglengthMax) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.configInvalid,
            `msglength 必须在 ${ESB_TCP_LIMITS.msglengthMin}~${ESB_TCP_LIMITS.msglengthMax} 之间，当前 ${msglength}。`,
        );
    }
    if (strhead) {
        const raw = String(length);
        if (raw.length > msglength) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.lengthInvalid,
                `报文长度超过字符串头可表示范围：length=${length}，msglength=${msglength}。`,
                { hint: '减少报文体长度、增大 msglength，或改用二进制头（strhead=false）。' },
            );
        }
        return Buffer.from(raw.padStart(msglength, '0'), 'ascii');
    }

    if (msglength > ESB_TCP_LIMITS.binaryHeadMax) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.headParseFailed,
            `二进制报文头长度超过 ${ESB_TCP_LIMITS.binaryHeadMax} 字节，当前不支持：msglength=${msglength}。`,
        );
    }
    if (length < 0) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.lengthInvalid, `报文长度不能为负数：${length}。`);
    }
    if (msglength < 4) {
        const maxLength = 2 ** (msglength * 8) - 1;
        if (length > maxLength) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.lengthInvalid,
                `报文长度超过二进制头可表示范围：length=${length}，msglength=${msglength}（最大 ${maxLength}）。`,
            );
        }
    }
    const out = Buffer.alloc(msglength);
    let value = length;
    for (let index = msglength - 1; index >= 0; index--) {
        out[index] = value % 256;
        value = Math.floor(value / 256);
    }
    return out;
}

const INT32_MAX = 2_147_483_647;

/** 头部解析：字符串头按 ASCII 转整数；二进制头大端累加。 */
export function parseHeadLength(head: Buffer, strhead: boolean): number {
    if (strhead) {
        const text = head.toString('ascii').trim();
        if (!/^\d+$/.test(text)) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.headParseFailed,
                `字符串报文头解析失败：${JSON.stringify(text)} 不是纯数字。`,
                { hint: '确认服务端头部是左补零的十进制长度串，且 msglength/strhead 与服务端一致。' },
            );
        }
        const value = Number(text);
        if (!Number.isSafeInteger(value) || value > INT32_MAX) {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.lengthInvalid, `报文头长度值超过支持范围：${text}。`);
        }
        return value;
    }

    if (head.length > ESB_TCP_LIMITS.binaryHeadMax) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.headParseFailed,
            `二进制报文头长度超过 ${ESB_TCP_LIMITS.binaryHeadMax} 字节，当前不支持：${head.length} 字节。`,
        );
    }
    let value = 0;
    for (const byte of head) {
        value = value * 256 + byte;
    }
    if (value > INT32_MAX) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.lengthInvalid, `二进制报文头长度值超过支持范围：${value}。`);
    }
    return value;
}

/** 报文体长度推导（含 SRS 6.3 边界规则）。 */
export function bodyLengthFromTotal(totalLength: number, protocol: EsbTcpProtocolConfig): number {
    const bodyLength = protocol.ishead ? totalLength - protocol.msglength : totalLength;
    if (bodyLength < 0) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.lengthInvalid,
            `响应报文长度非法：totalLength=${totalLength}，msglength=${protocol.msglength}，ishead=${protocol.ishead}。`,
            { hint: '若服务端头部不计入总长，请把 ishead 设为 false。' },
        );
    }
    if (bodyLength > protocol.maxBodyBytes) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.lengthInvalid,
            `响应报文超过上限：${bodyLength} 字节 > maxBodyBytes=${protocol.maxBodyBytes}。`,
            { hint: '确认 ishead/msglength 是否正确；确属大报文时提高 maxBodyBytes（≤64MB）。' },
        );
    }
    return bodyLength;
}

export interface EncodedRequest {
    frame: Buffer;
    head: Buffer;
    body: Buffer;
    /** 头部声明的长度（含头时的总长） */
    declaredLength: number;
}

/** 由报文体字节组包（头部按协议参数生成）。 */
export function buildFrame(body: Buffer, protocol: EsbTcpProtocolConfig): EncodedRequest {
    if (body.length > protocol.maxBodyBytes) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.lengthInvalid,
            `请求报文超过上限：${body.length} 字节 > maxBodyBytes=${protocol.maxBodyBytes}。`,
        );
    }
    const declaredLength = body.length + (protocol.ishead ? protocol.msglength : 0);
    const head = buildHead(declaredLength, protocol.msglength, protocol.strhead);
    return { frame: Buffer.concat([head, body]), head, body, declaredLength };
}

/** 文本请求 → 帧（按 protocol.encoding 编码）。 */
export function encodeRequestText(text: string, protocol: EsbTcpProtocolConfig): EncodedRequest {
    const payload = text ?? '';
    if (payload.length > ESB_TCP_LIMITS.requestCharsMax) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.lengthInvalid,
            `请求文本过长：${payload.length} 字符 > ${ESB_TCP_LIMITS.requestCharsMax}。`,
            { hint: '拆分请求，或改用 requestHex 直接发送二进制报文体。' },
        );
    }
    let body: Buffer;
    try {
        body = iconv.encode(payload, protocol.encoding);
    } catch (error) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.encodingFailed,
            `请求编码失败（${protocol.encoding}）：${(error as Error).message}`,
        );
    }
    return buildFrame(body, protocol);
}

/** 去空白的十六进制报文体解析（支持 0x 前缀、空格、逗号、冒号分隔）。 */
export function parseHexPayload(text: string): Buffer {
    const cleaned = String(text ?? '').replace(/0x/gi, '').replace(/[\s,;:_-]/g, '');
    if (!cleaned) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'requestHex 为空。');
    }
    if (!/^[0-9a-fA-F]+$/.test(cleaned)) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.invalidRequest,
            'requestHex 含非十六进制字符（只允许 0-9a-fA-F，可含空格/冒号分隔）。',
        );
    }
    if (cleaned.length % 2 !== 0) {
        throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, `requestHex 长度为奇数（${cleaned.length}），无法组成完整字节。`);
    }
    return Buffer.from(cleaned, 'hex');
}

/** 报文体字节 → 字符串；解码失败带明确错误码。 */
export function decodeBody(body: Buffer, encoding: string): string {
    try {
        return iconv.decode(body, encoding);
    } catch (error) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.encodingFailed,
            `响应解码失败（${encoding}）：${(error as Error).message}`,
            { hint: '确认服务端返回字符集与 protocol.encoding 一致。' },
        );
    }
}

export interface HexPreview {
    hex: string;
    bytes: number;
    truncated: boolean;
}

export function toHexPreview(buffer: Buffer, maxBytes = ESB_TCP_LIMITS.hexPreviewBytes): HexPreview {
    if (buffer.length <= maxBytes) {
        return { hex: buffer.toString('hex').toUpperCase(), bytes: buffer.length, truncated: false };
    }
    return {
        hex: `${buffer.subarray(0, maxBytes).toString('hex').toUpperCase()}…`,
        bytes: buffer.length,
        truncated: true,
    };
}

export function describeProtocol(protocol: EsbTcpProtocolConfig): string {
    return `msglength=${protocol.msglength} strhead=${protocol.strhead} ishead=${protocol.ishead}`
        + ` encoding=${protocol.encoding} maxBodyBytes=${protocol.maxBodyBytes}`;
}
