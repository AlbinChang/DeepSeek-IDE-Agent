import { describe, expect, it } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { PathUtils } from './PathUtils.js';

/**
 * 第 74 轮回归：uriToPath 曾先 decodeURIComponent 再 new URL()，
 * 文件名里的 %23(#)/%3F(?) 会变成片段/查询分隔符被截断，字面 % 会抛错落到兜底分支，
 * 兜底又返回带 file:// 前缀的“路径”。以下用例锁住往返一致性与兜底行为。
 */
describe('PathUtils.uriToPath', () => {
    const roundTrip = (fileName: string) => {
        const absolute = path.join(os.tmpdir(), fileName);
        const uri = PathUtils.pathToUri(absolute);
        return { absolute, uri, restored: PathUtils.uriToPath(uri) };
    };

    it('round-trips file names containing # and ?', () => {
        for (const name of ['a#b.txt', 'a?b.txt', 'report #1?.md']) {
            const { absolute, restored } = roundTrip(name);
            expect(restored).toBe(path.normalize(absolute));
            expect(restored).not.toBe(path.normalize(path.dirname(absolute)));
        }
    });

    it('round-trips file names containing a literal percent sign', () => {
        const { absolute, restored } = roundTrip('100%b.txt');
        expect(restored).toBe(path.normalize(absolute));
    });

    it('round-trips unicode names with spaces and # mixed together', () => {
        const { absolute, restored } = roundTrip('中文 空格 #1?.txt');
        expect(restored).toBe(path.normalize(absolute));
    });

    it('decodes %20 in a well-formed URI without touching other escapes', () => {
        const uri = PathUtils.pathToUri(path.join(os.tmpdir(), 'a b#c.txt'));
        expect(uri).toContain('%23');
        expect(PathUtils.uriToPath(uri)).toBe(path.normalize(path.join(os.tmpdir(), 'a b#c.txt')));
    });

    it('keeps malformed escapes literal and never returns a file:// string', () => {
        const restored = PathUtils.uriToPath('file:///D:/tmp/100%zz.txt');
        expect(restored.toLowerCase()).not.toContain('file:');
        expect(restored).toContain('100%zz.txt');
    });

    it('passes plain paths through the fallback branch', () => {
        const plain = path.join(os.tmpdir(), 'x#y.txt');
        expect(PathUtils.uriToPath(plain)).toBe(path.normalize(plain));
    });
});