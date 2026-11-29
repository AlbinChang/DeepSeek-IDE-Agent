import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OfficeCliService } from '@/services/OfficeCliService.js';

/**
 * 真实下载/校验用例（默认跳过，避免 CI 每次拉 33MB）。
 * 本地验证：
 *   $env:OFFICECLI_INSTALL_TEST=1
 *   $env:OFFICECLI_HOME="$env:TEMP\officecli-home"
 *   $env:OFFICECLI_PATH=""   # 必须留空，走真实下载
 *   npx vitest run src/services/OfficeCliService.install.test.ts
 */
const enabled = process.env.OFFICECLI_INSTALL_TEST === '1' && !process.env.OFFICECLI_PATH;

describe.skipIf(!enabled)('officecli 安装流程（真实下载）', () => {
    it('镜像下载 + SHA256 校验后二进制可执行并回报版本', async () => {
        const service = OfficeCliService.getInstance();
        service.resetCache();

        const status = await service.ensureInstalled();
        expect(status.available).toBe(true);
        expect(status.binaryPath && existsSync(status.binaryPath)).toBe(true);

        const version = await service.getVersion();
        expect(version).toMatch(/^\d+\.\d+/);
    }, 300_000);
});
