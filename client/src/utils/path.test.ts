/**
 * 路径归一化回归（第 83 轮 R83-1）。
 *
 * 背景：normalizeFilePath 曾在 cleanPath **之后**判断绝对性，而 cleanPath 会剥掉首个 '/'，
 * 导致 POSIX 绝对路径（/home/u/ws/src/a.ts）永远不转相对路径；isSameFilePath 随之失配，
 * macOS/Linux 上表现为「Agent 改完文件，编辑器不刷新」。
 */
import { describe, expect, it } from 'vitest';
import { isSameFilePath, normalizeFilePath, normalizeWorkspaceKey } from './path.js';
describe('normalizeFilePath（R83-1）', () => { it('把 POSIX 绝对路径转成工作区内相对路径', () => {
        expect(normalizeFilePath('/home/u/ws/src/a.ts', '/home/u/ws')).toBe('src/a.ts');
        expect(normalizeFilePath('/home/u/ws/src/a.ts', '/home/u/ws/')).toBe('src/a.ts');
    });
    it('工作区根自身归一化为空串', () => { expect(normalizeFilePath('/home/u/ws', '/home/u/ws')).toBe('');
        expect(normalizeFilePath('D:/ws', 'D:/ws')).toBe('');
    });
    it('Windows 绝对路径照旧转相对（盘符大小写不敏感）', () => { expect(normalizeFilePath('D:/ws/src/a.ts', 'd:/ws')).toBe('src/a.ts');
        expect(normalizeFilePath('D:\\ws\\src\\a.ts', 'D:/ws')).toBe('src/a.ts');
    });
    it('UNC 绝对路径转相对', () => {
        expect(normalizeFilePath('//server/share/src/a.ts', '//server/share')).toBe('src/a.ts');
    });
    it('工作区外的绝对路径与普通相对路径保持不变', () => { expect(normalizeFilePath('/other/ws/a.ts', '/home/u/ws')).toBe('other/ws/a.ts');
        expect(normalizeFilePath('src/a.ts', '/home/u/ws')).toBe('src/a.ts');
        expect(normalizeFilePath('./src/../src/a.ts', '/home/u/ws')).toBe('src/../src/a.ts');
    });
});
describe('isSameFilePath（R83-1）', () => { it('POSIX 下绝对路径与相对路径判定为同一文件', () => {
        expect(isSameFilePath('/home/u/ws/src/a.ts', 'src/a.ts', '/home/u/ws')).toBe(true);
        expect(isSameFilePath('/home/u/ws/src/a.ts', '/home/u/ws/src/a.ts', '/home/u/ws')).toBe(true);
        expect(isSameFilePath('/home/u/ws/src/a.ts', 'src/b.ts', '/home/u/ws')).toBe(false);
    });
    it('Windows 盘符路径大小写不敏感', () => { expect(isSameFilePath('D:/ws/src/A.ts', 'd:/ws/src/a.ts', 'D:/ws')).toBe(true);
        expect(isSameFilePath('D:\\ws\\src\\a.ts', 'src/a.ts', 'D:/ws')).toBe(true);
    });
    it('工作区外的同后缀文件不会被误判为同一文件', () => {
        expect(isSameFilePath('/other/ws/src/a.ts', 'src/a.ts', '/home/u/ws')).toBe(false);
    });
});
describe('normalizeWorkspaceKey', () => { it('Windows 盘符与 UNC 折叠大小写，其余保留', () => {
        expect(normalizeWorkspaceKey('D:\\Mall\\')).toBe('d:/mall');
        expect(normalizeWorkspaceKey('//Server/Share')).toBe('//server/share');
        expect(normalizeWorkspaceKey('/Home/U/WS/')).toBe('/Home/U/WS');
        expect(normalizeWorkspaceKey(undefined)).toBe('');
    });
});
