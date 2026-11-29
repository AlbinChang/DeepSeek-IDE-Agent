import { describe, expect, it } from 'vitest';
import {
    buildOfficeCliAssetUrls,
    normalizeOfficeCliEnvelope,
    officeCliAssetName,
    officeCliTag,
    formatOfficeCliFailure,
} from '@/services/OfficeCliService.js';

describe('officecli 平台资产与镜像地址', () => {
    it('按平台/架构解析 release 资产名', () => {
        expect(officeCliAssetName('win32', 'x64')).toBe('officecli-win-x64.exe');
        expect(officeCliAssetName('win32', 'arm64')).toBe('officecli-win-arm64.exe');
        expect(officeCliAssetName('darwin', 'arm64')).toBe('officecli-mac-arm64');
        expect(officeCliAssetName('linux', 'x64')).toBe('officecli-linux-x64');
        expect(() => officeCliAssetName('freebsd', 'x64')).toThrow(/不支持/);
    });

    it('预发布版本归一到不可变 tag', () => {
        expect(officeCliTag('1.0.163')).toBe('v1.0.163');
        expect(officeCliTag('1.0.122-test.1')).toBe('v1.0.122');
        expect(officeCliTag('1.0.163+build.7')).toBe('v1.0.163');
    });

    it('按镜像顺序拼接并去重、容忍结尾斜杠', () => {
        const urls = buildOfficeCliAssetUrls('1.0.163', 'officecli-win-x64.exe', [
            'https://d.officecli.ai/',
            'https://ghproxy.net/https://github.com/iOfficeAI/OfficeCLI',
            'https://d.officecli.ai',
            '   ',
        ]);
        expect(urls).toEqual([
            'https://d.officecli.ai/releases/download/v1.0.163/officecli-win-x64.exe',
            'https://ghproxy.net/https://github.com/iOfficeAI/OfficeCLI/releases/download/v1.0.163/officecli-win-x64.exe',
        ]);
    });
});

describe('officecli JSON 信封归一化', () => {
    it('解包 success/data 并保留 message 兜底', () => {
        const result = normalizeOfficeCliEnvelope({ success: true, data: 'Added slide at /slide[1]' }, 0);
        expect(result.ok).toBe(true);
        expect(result.data).toBe('Added slide at /slide[1]');

        const messageOnly = normalizeOfficeCliEnvelope({ success: true, message: 'done' }, 0);
        expect(messageOnly.data).toBe('done');
    });

    it('把结构化错误转成 code/message/suggestion', () => {
        const result = normalizeOfficeCliEnvelope({
            success: false,
            error: {
                error: 'Slide 9 not found (total: 1)',
                code: 'not_found',
                suggestion: 'Valid Slide index range: 1-1',
            },
        }, 1);
        expect(result.ok).toBe(false);
        expect(result.error).toEqual({
            code: 'not_found',
            message: 'Slide 9 not found (total: 1)',
            suggestion: 'Valid Slide index range: 1-1',
        });
        expect(formatOfficeCliFailure({ ...result, exitCode: 1, durationMs: 0 })).toContain('Valid Slide index range: 1-1');
    });

    it('提取 warnings（字符串与对象两种形态）', () => {
        const result = normalizeOfficeCliEnvelope({
            success: true,
            data: { summary: { total: 1, succeeded: 1 } },
            warnings: ['dropped: foo', { message: 'style auto-defined', code: 'advisory' }, { code: 'noop' }],
        }, 2);
        expect(result.ok).toBe(true);
        expect(result.warnings).toEqual(['dropped: foo', 'style auto-defined', 'noop']);
    });

    it('无信封的数组输出按退出码判定', () => {
        expect(normalizeOfficeCliEnvelope([{ path: '/body/p[1]' }], 0).ok).toBe(true);
        expect(normalizeOfficeCliEnvelope([], 1).ok).toBe(false);
    });

    it('batch 失败时保留逐项结果，并从首个失败项合成错误', () => {
        const result = normalizeOfficeCliEnvelope({
            success: false,
            data: {
                results: [
                    { index: 0, success: true, output: 'Added slide at /slide[1]' },
                    { index: 1, success: false, error: 'Slide 9 not found (total: 1)', code: 'not_found' },
                ],
                summary: { total: 2, succeeded: 1, failed: 1, skipped: 0, atomicRolledBack: true },
            },
        }, 1);
        expect(result.ok).toBe(false);
        expect(result.error).toEqual({
            code: 'not_found',
            message: 'Slide 9 not found (total: 1)',
            suggestion: undefined,
        });
        expect((result.data as any).summary.atomicRolledBack).toBe(true);
    });
});
