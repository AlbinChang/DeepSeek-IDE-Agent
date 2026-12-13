import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileTools } from './FileTools.js';

let tempDir = '';
beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-tree-'));
});
afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
});

/**
 * 目录树整段注入 System Prompt：大仓库必须有条目上限，否则一次注入就能挤爆上下文。
 */
describe('FileTools.getDirectoryTree', () => {
    it('caps emitted entries and appends a truncation notice', async () => {
        for (let index = 0; index < 850; index += 1) {
            await fs.mkdir(path.join(tempDir, `dir-${String(index).padStart(4, '0')}`));
        }
        const tree = await FileTools.getDirectoryTree(tempDir, 5);
        const lines = tree.split('\n');
        expect(lines.length).toBeLessThanOrEqual(801);
        expect(tree).toContain('目录树已截断');
    }, 60_000);

    it('keeps the full tree when under the cap', async () => {
        await fs.mkdir(path.join(tempDir, 'alpha'));
        await fs.mkdir(path.join(tempDir, 'beta'));
        const tree = await FileTools.getDirectoryTree(tempDir, 3);
        expect(tree).toContain('alpha/');
        expect(tree).toContain('beta/');
        expect(tree).not.toContain('已截断');
    });
});