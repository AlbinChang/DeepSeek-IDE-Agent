import { describe, expect, it } from 'vitest';
import {
  analyzeTextFileMetrics,
  createEditorPerformanceProfile,
  isLargeDiffContent,
  LARGE_DIFF_SIDE_CHAR_THRESHOLD,
  LARGE_TEXT_FILE_CHAR_THRESHOLD,
  LARGE_TEXT_FILE_LINE_THRESHOLD,
  LONG_LINE_CHAR_THRESHOLD,
} from './editorLargeFile';

describe('editorLargeFile', () => {
  it('单次扫描统计字符数、行数与最长行长度', () => {
    expect(analyzeTextFileMetrics('ab\r\nc\n\n12345')).toEqual({
      chars: 12,
      lines: 4,
      maxLineLength: 5,
    });
    expect(analyzeTextFileMetrics('')).toEqual({ chars: 0, lines: 1, maxLineLength: 0 });
  });

  it('按字符数、行数与长行分级大文件', () => {
    expect(createEditorPerformanceProfile({
      chars: LARGE_TEXT_FILE_CHAR_THRESHOLD - 1,
      lines: 100,
      maxLineLength: 80,
    })).toEqual({ isLargeFile: false, reason: null });

    expect(createEditorPerformanceProfile({
      chars: LARGE_TEXT_FILE_CHAR_THRESHOLD,
      lines: 100,
      maxLineLength: 80,
    })).toEqual({ isLargeFile: true, reason: 'large-chars' });

    expect(createEditorPerformanceProfile({
      chars: 10_000,
      lines: LARGE_TEXT_FILE_LINE_THRESHOLD,
      maxLineLength: 80,
    })).toEqual({ isLargeFile: true, reason: 'many-lines' });

    expect(createEditorPerformanceProfile({
      chars: LONG_LINE_CHAR_THRESHOLD + 100,
      lines: 1,
      maxLineLength: LONG_LINE_CHAR_THRESHOLD + 100,
    })).toEqual({ isLargeFile: true, reason: 'long-line' });
  });

  it('缺少精确最长行时用平均行长做保守判断', () => {
    expect(createEditorPerformanceProfile({ chars: 10_000, lines: 2 }).isLargeFile).toBe(true);
    expect(createEditorPerformanceProfile({ chars: 10_000, lines: 10 }).isLargeFile).toBe(false);
  });

  it('diff 按单侧或双侧合计体积进入大文件模式', () => {
    expect(isLargeDiffContent(100, 100)).toBe(false);
    expect(isLargeDiffContent(LARGE_DIFF_SIDE_CHAR_THRESHOLD, 0)).toBe(true);
    expect(isLargeDiffContent(250_000, 250_000)).toBe(true);
    expect(isLargeDiffContent(-1, 0)).toBe(false);
  });
});
