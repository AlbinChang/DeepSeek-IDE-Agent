import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { config } from '@/config/index.js';
import {
    buildOfficeCliAssetUrls,
    normalizeOfficeCliEnvelope,
    officeCliAssetName,
    officeCliTag,
    formatOfficeCliFailure,
    OfficeCliService,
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

describe('officecli 随包二进制解析（离线生产）', () => {
    const binaryName = process.platform === 'win32' ? 'officecli.exe' : 'officecli';

    async function withPackagedResources(
        bundledVersions: string[],
        run: (resources: string) => void,
    ): Promise<void> {
        const resources = await fs.mkdtemp(path.join(os.tmpdir(), 'officecli-packaged-'));
        for (const version of bundledVersions) {
            const dir = path.join(resources, 'officecli', version);
            await fs.mkdir(dir, { recursive: true });
            await fs.writeFile(path.join(dir, binaryName), '');
        }
        const hadResourcesPath = Object.prototype.hasOwnProperty.call(process, 'resourcesPath');
        const originalResourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
        const originalHome = config.officeCli.home;
        const originalBinaryPath = config.officeCli.binaryPath;
        // 隔离开发机缓存与 OFFICECLI_PATH，确保结论只来自随包目录
        config.officeCli.home = path.join(resources, 'cache');
        config.officeCli.binaryPath = '';
        Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true, writable: true });
        try {
            run(resources);
        } finally {
            if (hadResourcesPath) {
                Object.defineProperty(process, 'resourcesPath', {
                    value: originalResourcesPath, configurable: true, writable: true,
                });
            } else {
                delete (process as unknown as { resourcesPath?: string }).resourcesPath;
            }
            config.officeCli.home = originalHome;
            config.officeCli.binaryPath = originalBinaryPath;
            await fs.rm(resources, { recursive: true, force: true });
        }
    }

    it('优先命中与配置版本一致的随包二进制', async () => {
        const configured = config.officeCli.version;
        await withPackagedResources([configured, '0.0.9-legacy'], (resources) => {
            const status = new OfficeCliService().peekStatus();
            expect(status).toMatchObject({ available: true, source: 'packaged', version: configured });
            expect(status.binaryPath).toBe(path.join(resources, 'officecli', configured, binaryName));
        });
    });

    it('配置版本缺失时回退到任意随包版本，而不是回落到下载', async () => {
        await withPackagedResources(['9.9.9'], (resources) => {
            const status = new OfficeCliService().peekStatus();
            expect(status).toMatchObject({ available: true, source: 'packaged', version: '9.9.9' });
            expect(status.binaryPath).toBe(path.join(resources, 'officecli', '9.9.9', binaryName));
        });
    });
});
