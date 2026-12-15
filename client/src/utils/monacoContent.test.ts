import { describe, expect, it, vi } from 'vitest';
import { isModelDirtyAtSavedVersion, readContentAfterModelChange, readSelectionSnapshot, } from './monacoContent';
describe('readContentAfterModelChange', () => { it('普通输入存在保存版本时不读取全文，由调用方仅失效缓存', () => {
        const readFullContent = vi.fn(() => 'unexpected full read');
        const result = readContentAfterModelChange({ isFlush: false }, true, readFullContent);
        expect(result).toBeUndefined();
        expect(readFullContent).not.toHaveBeenCalled();
    });
    it('普通输入缺少保存版本时读取全文，建立可靠缓存与 dirty 基线', () => { const readFullContent = vi.fn(() => 'complete model');
        expect(readContentAfterModelChange({ isFlush: false }, false, readFullContent))
            .toBe('complete model');
        expect(readFullContent).toHaveBeenCalledOnce();
    });
    it('isFlush 时即使存在保存版本也读取全文', () => { const readFullContent = vi.fn(() => 'external agent content');
        expect(readContentAfterModelChange({ isFlush: true }, true, readFullContent))
            .toBe('external agent content');
        expect(readFullContent).toHaveBeenCalledOnce();
    });
});
describe('isModelDirtyAtSavedVersion', () => { it('编辑后 dirty，撤销回保存点恢复 clean，再次重做恢复 dirty', () => {
        const savedVersion = 10;
        const editedVersion = 11;
        const undoneVersion = savedVersion;
        const redoneVersion = 12;
        expect(isModelDirtyAtSavedVersion(editedVersion, savedVersion)).toBe(true);
        expect(isModelDirtyAtSavedVersion(undoneVersion, savedVersion)).toBe(false);
        expect(isModelDirtyAtSavedVersion(redoneVersion, savedVersion)).toBe(true);
    });
});
describe('readSelectionSnapshot', () => { function createSelectionModel(content: string) { const lineStarts = [0];
        for (let index = 0; index < content.length; index += 1) { if (content[index] === '\n')
                lineStarts.push(index + 1);
        }
        const toOffset = (lineNumber: number, column: number) => {
            const start = lineStarts[Math.max(0, lineNumber - 1)] ?? content.length;
            const lineEnd = content.indexOf('\n', start);
            const maxColumn = (lineEnd === -1 ? content.length : lineEnd) - start + 1;
            return start + Math.min(Math.max(0, column - 1), maxColumn - 1);
        };
        const toPosition = (offset: number) => { let line = 0;
            while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset)
                line += 1;
            return { lineNumber: line + 1, column: offset - lineStarts[line] + 1 };
        };
        const calls: any[] = [];
        const getValueInRange = vi.fn((range: any) => { calls.push(range);
            const start = toOffset(range.startLineNumber, range.startColumn);
            const end = toOffset(range.endLineNumber, range.endColumn);
            return content.slice(Math.min(start, end), Math.max(start, end));
        });
        return { model: { getValueInRange, getOffsetAt: (position: { lineNumber: number;
                    column: number;
                }) => toOffset(position.lineNumber, position.column),
                getPositionAt: (offset: number) => toPosition(offset), }, calls, getValueInRange, };
    }
    it('大选区只回读 maxChars 范围内的文本，同时报告真实总字符数', () => { const content = 'line1\nline2\nline3\nline4';
        const { model, getValueInRange } = createSelectionModel(content);
        const fullSelection = { startLineNumber: 1, startColumn: 1, endLineNumber: 4, endColumn: 6, };
        const ranges: any[] = [];
        const snapshot = readSelectionSnapshot(model, fullSelection, 5, (startLineNumber, startColumn, endLineNumber, endColumn) => {
            const range = { startLineNumber, startColumn, endLineNumber, endColumn };
            ranges.push(range);
            return range;
        });
        expect(snapshot).toEqual({ text: 'line1', totalChars: content.length, truncated: true });
        expect(ranges).toHaveLength(1);
        expect(ranges[0]).toEqual({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 6, });
        expect(getValueInRange).toHaveBeenCalledTimes(1);
    });
    it('小选区走完整区间读取，不标记截断', () => { const content = 'line1\nline2';
        const { model, getValueInRange } = createSelectionModel(content);
        const selection = { startLineNumber: 1, startColumn: 3, endLineNumber: 2, endColumn: 3, };
        expect(readSelectionSnapshot(model, selection, 100)).toEqual({ text: 'ne1\nli', totalChars: 6, truncated: false,
        });
        expect(getValueInRange).toHaveBeenCalledWith(selection);
    });
    it('旧模型缺少 offset API 时回退全文切片', () => { const model = { getValueInRange: vi.fn(() => 'abcdefghij') };
        expect(readSelectionSnapshot(model, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 11,
        }, 4)).toEqual({ text: 'abcd', totalChars: 10, truncated: true });
    });
});
