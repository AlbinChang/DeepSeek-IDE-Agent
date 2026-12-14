import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { config } from '@/config/index.js';
import {
    buildOfficeCliAssetUrls,
    normalizeOfficeCliEnvelope,
    officeCliAssetName,
    officeCliTag,
    formatOfficeCliFailure,
    OfficeCliService,
} from '@/services/OfficeCliService.js';
import { OfficeMcpTransportError } from '@/services/OfficeMcpClient.js';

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

describe('officecli MCP 持久进程回退与结果归一化', () => {
    function setupService(cwd: string) {
        const service = new OfficeCliService();
        const binaryPath = 'fake-officecli';
        (service as any).ensureInstalled = async () => ({
            available: true,
            version: '1.0.0',
            binaryPath,
            source: 'env',
        });
        const spawnOnce = vi.fn(async () => ({
            ok: true,
            exitCode: 0,
            data: { fromSpawn: true },
            durationMs: 1,
        }));
        (service as any).spawnOnce = spawnOnce;
        const attachClient = (client: any) => {
            (service as any).mcpClient = client;
            (service as any).mcpClientKey = `${binaryPath}\u0000${cwd}`;
        };
        return { service, attachClient, spawnOnce };
    }

    it('normalizes tool payloads and avoids spawning a cold process', async () => {
        const cwd = process.cwd();
        const { service, attachClient, spawnOnce } = setupService(cwd);
        const callCommand = vi.fn(async () => ({
            text: JSON.stringify({ success: true, data: { slides: 2 } }),
            isError: false,
            content: [],
        }));
        attachClient({ callCommand, isDisposed: false, dispose: vi.fn(async () => undefined) });

        const result = await service.run(['view', 'demo.pptx', 'outline', '--json'], { cwd });

        expect(result.ok).toBe(true);
        expect(result.data).toEqual({ slides: 2 });
        expect(callCommand).toHaveBeenCalledWith(
            ['view', 'demo.pptx', 'outline', '--json'],
            expect.objectContaining({ timeoutMs: config.officeCli.timeoutMs }),
        );
        expect(spawnOnce).not.toHaveBeenCalled();
    });

    it('maps MCP tool-level errors with the structured CLI error code', async () => {
        const cwd = process.cwd();
        const { service, attachClient } = setupService(cwd);
        attachClient({
            callCommand: async () => ({
                text: JSON.stringify({
                    success: false,
                    error: { code: 'missing_argument', error: 'Either --type or --from must be specified.' },
                }),
                isError: true,
                content: [],
            }),
            isDisposed: false,
            dispose: vi.fn(async () => undefined),
        });

        const result = await service.run(['add', 'demo.docx', '/body', '--json'], { cwd });

        expect(result.ok).toBe(false);
        expect(result.error?.code).toBe('missing_argument');
        expect(result.error?.message).toContain('Either --type or --from');
    });

    it('falls back to spawnOnce when MCP startup fails and circuit-breaks after repeated failures', async () => {
        const cwd = process.cwd();
        const { service, attachClient, spawnOnce } = setupService(cwd);
        const callCommand = vi.fn(async () => {
            throw new OfficeMcpTransportError('startup', 'mcp not supported', { phase: 'startup' });
        });
        const attachFailingClient = () => {
            attachClient({ callCommand, isDisposed: false, dispose: vi.fn(async () => undefined) });
        };
        attachFailingClient();

        const first = await service.run(['view', 'demo.docx', 'outline', '--json'], { cwd });
        attachFailingClient();
        const second = await service.run(['view', 'demo.docx', 'text'], { cwd, json: false });
        // 第二次失败后进入短暂熔断：后续调用直接走 spawnOnce，不再尝试启动 MCP。
        const third = await service.run(['view', 'demo.docx', 'outline', '--json'], { cwd });

        expect(first.ok).toBe(true);
        expect(second.ok).toBe(true);
        expect(third.ok).toBe(true);
        expect((first.data as any).fromSpawn).toBe(true);
        expect(spawnOnce).toHaveBeenCalledTimes(3);
        expect(callCommand).toHaveBeenCalledTimes(2);
    });

    it('returns timeout results without falling back to another cold process', async () => {
        const cwd = process.cwd();
        const { service, attachClient, spawnOnce } = setupService(cwd);
        attachClient({
            callCommand: async () => {
                throw new OfficeMcpTransportError('timeout', 'timeout', { phase: 'request' });
            },
            isDisposed: false,
            dispose: vi.fn(async () => undefined),
        });

        const result = await service.run(['view', 'demo.docx', 'outline', '--json'], { cwd, timeoutMs: 50 });

        expect(result.ok).toBe(false);
        expect(result.error?.code).toBe('timeout');
        expect(result.exitCode).toBeNull();
        expect(spawnOnce).not.toHaveBeenCalled();
    });
});
