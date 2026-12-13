import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SettingsService } from './SettingsService.js';

let tempDir = '';
beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'settings-atomic-'));
});
afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
});

/**
 * settings.json 是用户 provider / 模型配置的唯一载体：直写被中断会留下半截 JSON，
 * 下次读取只能落回默认值。这里锁住「临时文件 + rename」的原子写语义。
 */
describe('SettingsService atomic write', () => {
    it('persists settings.json atomically and leaves no temp residue', async () => {
        const user = 'atomic-user';
        const base = await SettingsService.getSettings(tempDir, user);
        await SettingsService.persistSettings(tempDir, user, base);
        await SettingsService.persistSettings(tempDir, user, base);

        const file = path.join(tempDir, '.llm', 'users', user, 'settings.json');
        const raw = await fs.readFile(file, 'utf8');
        expect(() => JSON.parse(raw)).not.toThrow();
        const entries = await fs.readdir(path.dirname(file));
        expect(entries.filter((name) => name.endsWith('.tmp'))).toHaveLength(0);
    });
});