/**
 * 大文件编辑器性能分级：把与内容规模相关的判断集中到纯函数中，
 * 便于在加载/模型事件中复用，也避免组件 render 阶段反复扫描全文。
 */
/** 超过该字符数进入大文件模式（关闭折行/富交互，启用 Monaco 大文件优化）。 */
export const LARGE_TEXT_FILE_CHAR_THRESHOLD = 500000;
/** 超过该行数进入大文件模式（大量行会让折行测量与折叠计算显著放大）。 */
export const LARGE_TEXT_FILE_LINE_THRESHOLD = 12000;
/** 单行超过该字符数（minified JS/JSON/长 JSON 行）时禁用 advanced wrapping/tokenization。 */
export const LONG_LINE_CHAR_THRESHOLD = 4000;
/** 单侧 diff 内容超过该字符数时进入大 diff 模式。 */
export const LARGE_DIFF_SIDE_CHAR_THRESHOLD = 300000;
/** 双侧 diff 合计超过该字符数时同样进入大 diff 模式。 */
export const LARGE_DIFF_TOTAL_CHAR_THRESHOLD = 500000;
export interface TextFileMetrics {
    chars: number;
    lines: number;
    /** 未知时可省略，由 chars/lines 推导平均行长做保守判断。 */
    maxLineLength?: number;
}
export type LargeFileReason = 'large-chars' | 'many-lines' | 'long-line' | null;
export interface EditorPerformanceProfile {
    isLargeFile: boolean;
    reason: LargeFileReason;
}
/**
 * 单次线性扫描得到字符数、行数与最长行长度。
 * 用于文件初次加载/刷新一次，避免后续热路径反复调用 model.getValue()。
 */
export function analyzeTextFileMetrics(content: string): Required<TextFileMetrics> { const chars = content.length;
    let lines = 1;
    let maxLineLength = 0;
    let currentLineLength = 0;
    for (let index = 0; index < chars; index += 1) { const code = content.charCodeAt(index);
        if (code === 13 || code === 10) { if (code === 13 && content.charCodeAt(index + 1) === 10)
                index += 1;
            if (currentLineLength > maxLineLength)
                maxLineLength = currentLineLength;
            currentLineLength = 0;
            lines += 1;
        } else { currentLineLength += 1;
        }
    }
    if (currentLineLength > maxLineLength)
        maxLineLength = currentLineLength;
    return { chars, lines, maxLineLength };
}
export function createEditorPerformanceProfile(metrics: TextFileMetrics): EditorPerformanceProfile {
    const chars = Math.max(0, metrics.chars || 0);
    const lines = Math.max(1, metrics.lines || 1);
    const averageLineLength = chars / lines;
    const hasLongLine = metrics.maxLineLength !== undefined
        ? metrics.maxLineLength >= LONG_LINE_CHAR_THRESHOLD
        : averageLineLength >= LONG_LINE_CHAR_THRESHOLD;
    const isLargeChars = chars >= LARGE_TEXT_FILE_CHAR_THRESHOLD;
    const isManyLines = lines >= LARGE_TEXT_FILE_LINE_THRESHOLD;
    let reason: LargeFileReason = null;
    if (hasLongLine)
        reason = 'long-line'; else if (isLargeChars)
        reason = 'large-chars'; else if (isManyLines)
        reason = 'many-lines';
    return { isLargeFile: reason !== null, reason };
}
export function isLargeDiffContent(originalChars: number, modifiedChars: number): boolean {
    const safeOriginal = Math.max(0, originalChars || 0);
    const safeModified = Math.max(0, modifiedChars || 0);
    return safeOriginal >= LARGE_DIFF_SIDE_CHAR_THRESHOLD
        || safeModified >= LARGE_DIFF_SIDE_CHAR_THRESHOLD
        || safeOriginal + safeModified >= LARGE_DIFF_TOTAL_CHAR_THRESHOLD;
}
