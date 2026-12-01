import { describe, expect, it } from 'vitest';

import {
    ESB_TCP_DEFAULT_PROTOCOL,
    ESB_TCP_LIMITS,
    bodyLengthFromTotal,
    buildFrame,
    buildHead,
    decodeBody,
    encodeRequestText,
    normalizeEncoding,
    normalizeMode,
    normalizeProtocol,
    parseHeadLength,
    parseHexPayload,
    toHexPreview,
} from './esbTcpCodec.js';
import { ESB_TCP_ERROR_CODES, EsbTcpError } from './esbTcpProtocol.js';

const protocol = (overrides: Partial<typeof ESB_TCP_DEFAULT_PROTOCOL> = {}) => ({
    ...ESB_TCP_DEFAULT_PROTOCOL,
    ...overrides,
});

function expectCode(fn: () => unknown, code: string) {
    try {
        fn();
    } catch (error) {
        expect(error).toBeInstanceOf(EsbTcpError);
        expect((error as EsbTcpError).code).toBe(code);
        return;
    }
    throw new Error(`expected throw with code ${code}`);
}

describe('esb-tcp 头部编解码（对齐 LengthCodec）', () => {
    it('构造左补零字符串头', () => {
        expect(buildHead(25, 5, true).toString('ascii')).toBe('00025');
        expect(buildHead(0, 5, true).toString('ascii')).toBe('00000');
        expect(buildHead(123, 3, true).toString('ascii')).toBe('123');
    });

    it('字符串头超过可表示范围时报 E-PROTO-002', () => {
        expectCode(() => buildHead(123456, 5, true), ESB_TCP_ERROR_CODES.lengthInvalid);
    });

    it('构造大端二进制头', () => {
        expect([...buildHead(0x01020304, 4, false)]).toEqual([1, 2, 3, 4]);
        expect([...buildHead(1, 2, false)]).toEqual([0, 1]);
        expect([...buildHead(255, 1, false)]).toEqual([255]);
    });

    it('二进制头越界/超长时报错', () => {
        expectCode(() => buildHead(256, 1, false), ESB_TCP_ERROR_CODES.lengthInvalid);
        expectCode(() => buildHead(1, 9, false), ESB_TCP_ERROR_CODES.headParseFailed);
        expectCode(() => buildHead(-1, 4, false), ESB_TCP_ERROR_CODES.lengthInvalid);
    });

    it('解析字符串头与二进制头', () => {
        expect(parseHeadLength(Buffer.from('00025', 'ascii'), true)).toBe(25);
        expect(parseHeadLength(Buffer.from(' 012 ', 'ascii'), true)).toBe(12);
        expect(parseHeadLength(Buffer.from([0, 0, 1, 0]), false)).toBe(256);
    });

    it('非法头给出协议错误码', () => {
        expectCode(() => parseHeadLength(Buffer.from('12A45', 'ascii'), true), ESB_TCP_ERROR_CODES.headParseFailed);
        expectCode(
            () => parseHeadLength(Buffer.from('FFFFFFFFFFFFFFFF', 'hex'), false),
            ESB_TCP_ERROR_CODES.lengthInvalid,
        );
        expectCode(() => parseHeadLength(Buffer.alloc(9, 0xff), false), ESB_TCP_ERROR_CODES.headParseFailed);
    });
});

describe('esb-tcp 组包与解包', () => {
    it('ishead=false 时头部不计入总长', () => {
        const encoded = encodeRequestText('HELLO', protocol({ ishead: false }));
        expect(encoded.body.length).toBe(5);
        expect(encoded.head.toString('ascii')).toBe('00005');
        expect(encoded.frame.toString('utf8')).toBe('00005HELLO');
    });

    it('ishead=true 时总长包含头部', () => {
        const encoded = encodeRequestText('HELLO', protocol({ ishead: true }));
        expect(encoded.declaredLength).toBe(10);
        expect(encoded.head.toString('ascii')).toBe('00010');
    });

    it('GBK 编码按字节计算长度', () => {
        const encoded = encodeRequestText('中文', protocol({ encoding: 'GBK', ishead: false }));
        expect(encoded.body.length).toBe(4);
        expect(encoded.head.toString('ascii')).toBe('00004');
        expect(decodeBody(encoded.body, 'GBK')).toBe('中文');
    });

    it('UTF-8 中文按多字节计长', () => {
        expect(encodeRequestText('中文', protocol()).body.length).toBe(6);
    });

    it('请求报文超过 maxBodyBytes 时拒绝', () => {
        expectCode(
            () => encodeRequestText('HELLO', protocol({ maxBodyBytes: 4 })),
            ESB_TCP_ERROR_CODES.lengthInvalid,
        );
    });

    it('由总长推导报文体长度（含边界规则）', () => {
        expect(bodyLengthFromTotal(25, protocol({ ishead: true }))).toBe(20);
        expect(bodyLengthFromTotal(25, protocol({ ishead: false }))).toBe(25);
        expectCode(
            () => bodyLengthFromTotal(3, protocol({ ishead: true })),
            ESB_TCP_ERROR_CODES.lengthInvalid,
        );
        expectCode(
            () => bodyLengthFromTotal(9999, protocol({ ishead: false, maxBodyBytes: 10 })),
            ESB_TCP_ERROR_CODES.lengthInvalid,
        );
    });

    it('二进制头组包后可按同样规则解析', () => {
        const encoded = buildFrame(Buffer.from('OK', 'utf8'), protocol({ strhead: false, msglength: 4, ishead: true }));
        expect([...encoded.head]).toEqual([0, 0, 0, 6]);
        expect(parseHeadLength(encoded.head, false)).toBe(6);
    });

    it('十六进制报文体解析容忍分隔符与 0x 前缀', () => {
        expect([...parseHexPayload('0x00 01:02,FF')]).toEqual([0, 1, 2, 255]);
        expectCode(() => parseHexPayload('ABC'), ESB_TCP_ERROR_CODES.invalidRequest);
        expectCode(() => parseHexPayload('zz'), ESB_TCP_ERROR_CODES.invalidRequest);
        expectCode(() => parseHexPayload('  '), ESB_TCP_ERROR_CODES.invalidRequest);
    });

    it('十六进制预览超限截断', () => {
        const preview = toHexPreview(Buffer.from([1, 2, 3, 4]), 2);
        expect(preview.hex.startsWith('0102')).toBe(true);
        expect(preview.truncated).toBe(true);
        expect(preview.bytes).toBe(4);
    });
});

describe('esb-tcp 参数归一化', () => {
    it('默认协议对齐 tcp-client（msglength=5 / strhead=true / ishead=false / UTF-8）', () => {
        expect(normalizeProtocol(undefined)).toEqual({
            msglength: 5,
            strhead: true,
            ishead: false,
            encoding: 'UTF-8',
            maxBodyBytes: ESB_TCP_LIMITS.bodyBytesDefault,
        });
    });

    it('覆盖部分字段时保留其余默认值', () => {
        const merged = normalizeProtocol({ ishead: true, encoding: 'gbk' });
        expect(merged.ishead).toBe(true);
        expect(merged.encoding).toBe('GBK');
        expect(merged.msglength).toBe(5);
    });

    it('拒绝非法 msglength 与二进制头超长', () => {
        expectCode(() => normalizeProtocol({ msglength: 0 }), ESB_TCP_ERROR_CODES.configInvalid);
        expectCode(() => normalizeProtocol({ msglength: 11 }), ESB_TCP_ERROR_CODES.configInvalid);
        expectCode(() => normalizeProtocol({ msglength: 9, strhead: false }), ESB_TCP_ERROR_CODES.configInvalid);
    });

    it('校验字符集与连接模式', () => {
        expect(normalizeEncoding('utf8')).toBe('UTF-8');
        expect(normalizeEncoding('GB18030')).toBe('GB18030');
        expectCode(() => normalizeEncoding('not-a-charset'), ESB_TCP_ERROR_CODES.encodingFailed);
        expect(normalizeMode('long')).toBe('LONG');
        expectCode(() => normalizeMode('duplex'), ESB_TCP_ERROR_CODES.configInvalid);
    });
});
