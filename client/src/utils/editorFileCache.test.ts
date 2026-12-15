import { describe, expect, it } from 'vitest';
import { getMonacoModelFilePath, normalizeEditorCacheKey } from './editorFileCache';
describe('editor file cache keys', () => { it('D:/、反斜杠、盘符与路径大小写映射到同一工作区缓存键', () => {
        const slashPath = normalizeEditorCacheKey('D:/Work/src/App.tsx', 'D:/Work');
        const backslashPath = normalizeEditorCacheKey('d:\\work\\SRC\\app.TSX', 'd:\\work');
        expect(slashPath).toBe('src/app.tsx');
        expect(backslashPath).toBe(slashPath);
    });
    it('无工作区根时仍统一 Windows 绝对路径形式', () => {
        expect(normalizeEditorCacheKey('D:/Work/File.txt')).toBe(normalizeEditorCacheKey('d:\\work\\file.TXT'));
    });
    it('优先使用 Monaco fsPath 还原 Windows 文件路径', () => { const uri = { scheme: 'file', path: '/work/src/App.tsx',
            fsPath: 'D:\\Work\\src\\App.tsx', };
        const modelPath = getMonacoModelFilePath(uri);
        expect(modelPath).toBe('D:\\Work\\src\\App.tsx');
        expect(normalizeEditorCacheKey(modelPath, 'D:/Work')).toBe(normalizeEditorCacheKey('src/App.tsx', 'D:/Work'));
    });
    it('非 file URI 不进入文件缓存', () => {
        expect(getMonacoModelFilePath({ scheme: 'git-original', path: '/x', fsPath: 'D:\\x' })).toBe('');
    });
});
