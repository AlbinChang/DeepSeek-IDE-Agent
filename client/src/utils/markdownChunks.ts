/**
 * Markdown 大文档分块工具。
 *
 * 整份文档交给单个 ReactMarkdown 解析会一次性构建全部 AST 与 DOM，
 * 200KB 文档在首帧产生明显长任务。分块后首屏只渲染首个分块，其余分块
 * 在空闲时段渐进挂载，并用 content-visibility 跳过屏外布局/绘制。
 */
export const MARKDOWN_CHUNK_THRESHOLD = 24000;
export const MARKDOWN_CHUNK_TARGET_CHARS = 12000;
export const MARKDOWN_CHUNK_MIN_CHARS = 4000;
export const MARKDOWN_CHUNK_MAX_CHARS = 20000;
export interface MarkdownChunkOptions {
    threshold?: number;
    targetChars?: number;
    minChars?: number;
    maxChars?: number;
}
const REFERENCE_DEFINITION_PATTERN = /^ {0,3}\[[^\]\n]+\]:[ \t]*\S/m;
function isAtxHeading(line: string): boolean { let index = 0;
    while (index < line.length && index < 3 && line[index] === ' ')
        index += 1;
    if (line[index] !== '#')
        return false;
    let count = 0;
    while (line[index] === '#') { count += 1;
        index += 1;
    }
    return count >= 1 && count <= 6 && (index >= line.length || line[index] === ' ' || line[index] === '\t');
}
function isThematicBreak(line: string): boolean { let index = 0;
    while (index < line.length && index < 3 && line[index] === ' ')
        index += 1;
    const marker = line[index];
    if (marker !== '*' && marker !== '-' && marker !== '_')
        return false;
    let count = 0;
    for (; index < line.length; index += 1) { const char = line[index];
        if (char === marker)
            count += 1; else if (char !== ' ' && char !== '\t')
            return false;
    }
    return count >= 3;
}
function isBlankLine(line: string): boolean { for (let index = 0; index < line.length; index += 1) {
        const char = line[index];
        if (char !== ' ' && char !== '\t' && char !== '\r')
            return false;
    }
    return true;
}
function getFenceOpening(line: string): { char: string;
    length: number;
} | null { let index = 0;
    while (index < line.length && index < 3 && line[index] === ' ')
        index += 1;
    const marker = line[index];
    if (marker !== '`' && marker !== '~')
        return null;
    let length = 0;
    while (line[index] === marker) { length += 1;
        index += 1;
    }
    if (length < 3)
        return null;
    // 反引号 fence 的 info string 不允许再出现反引号
    if (marker === '`' && line.indexOf('`', index) !== -1)
        return null;
    return { char: marker, length };
}
function isFenceClosing(line: string, char: string, minLength: number): boolean { let index = 0;
    while (index < line.length && index < 3 && line[index] === ' ')
        index += 1;
    let length = 0;
    while (index < line.length && line[index] === char) { length += 1;
        index += 1;
    }
    if (length < minLength)
        return false;
    for (; index < line.length; index += 1) { const rest = line[index];
        if (rest !== ' ' && rest !== '\t' && rest !== '\r')
            return false;
    }
    return true;
}
function findLineEnd(content: string, start: number): { lineEnd: number;
    nextStart: number;
} { const newline = content.indexOf('\n', start);
    if (newline === -1)
        return { lineEnd: content.length, nextStart: content.length };
    return { lineEnd: newline, nextStart: newline + 1 };
}
function trimLineEnding(content: string, start: number, lineEnd: number): string { let end = lineEnd;
    if (end > start && content.charCodeAt(end - 1) === 13)
        end -= 1;
    return content.slice(start, end);
}
/**
 * 在安全边界切分 Markdown，保证 chunks.join('') === content。
 * 安全边界：围栏代码块之外的空行/标题/分隔线；超过 maxChars 时优先回退到最近安全边界，
 * 极端长单行才在空白处硬切分。
 */
export function splitMarkdownIntoChunks(content: string, options: MarkdownChunkOptions = {}): string[] { if (!content)
        return [''];
    const threshold = options.threshold ?? MARKDOWN_CHUNK_THRESHOLD;
    const targetChars = Math.max(1, options.targetChars ?? MARKDOWN_CHUNK_TARGET_CHARS);
    const minChars = Math.max(1, Math.min(targetChars, options.minChars ?? MARKDOWN_CHUNK_MIN_CHARS));
    const maxChars = Math.max(targetChars, options.maxChars ?? MARKDOWN_CHUNK_MAX_CHARS);
    if (content.length <= threshold)
        return [content];
    // 引用式链接定义可能被前文引用；跨块后解析器无法解析，保守退回单文档模式。
    if (REFERENCE_DEFINITION_PATTERN.test(content))
        return [content];
    const chunks: string[] = [];
    let chunkStart = 0;
    let lastSafeBoundary: number | null = null;
    let fence: { char: string;
        length: number;
    } | null = null;
    const pushChunk = (end: number) => { if (end <= chunkStart)
            return;
        chunks.push(content.slice(chunkStart, end));
        chunkStart = end;
        lastSafeBoundary = null;
    };
    let position = 0;
    while (position < content.length) { const { lineEnd, nextStart } = findLineEnd(content, position);
        const line = trimLineEnding(content, position, lineEnd);
        if (fence) { if (isFenceClosing(line, fence.char, fence.length)) { fence = null;
                if (lineEnd - chunkStart >= targetChars && nextStart < content.length) { pushChunk(nextStart);
                }
            }
            position = nextStart;
            continue;
        }
        const heading = isAtxHeading(line);
        const thematic = !heading && isThematicBreak(line);
        // 标题/分隔线天然是顶层块边界：即使未达到 target，只要块已足够大就在其前切分。
        if ((heading || thematic) && position > chunkStart && position - chunkStart >= minChars) { pushChunk(position);
        }
        const openingFence = getFenceOpening(line);
        if (openingFence) { fence = openingFence;
            position = nextStart;
            continue;
        }
        if (isBlankLine(line)) { if (nextStart > chunkStart)
                lastSafeBoundary = nextStart;
            if (nextStart - chunkStart >= targetChars && nextStart < content.length) { pushChunk(nextStart);
            }
        } else if (heading || thematic) { lastSafeBoundary = nextStart;
        }
        // 超长块兜底：优先切到最近安全边界，否则在当前行内按空白/固定长度切分，
        // 避免单个 100KB 的段落或表格行作为一个超大 chunk 阻塞首帧。
        while (!fence && nextStart - chunkStart > maxChars) {
            let splitAt = lastSafeBoundary !== null && lastSafeBoundary > chunkStart
                ? lastSafeBoundary
                : Math.min(nextStart, chunkStart + maxChars);
            if (splitAt <= chunkStart)
                splitAt = Math.min(nextStart, chunkStart + maxChars);
            if (splitAt <= chunkStart)
                break;
            if (lastSafeBoundary === null || splitAt === chunkStart + maxChars) {
                const searchFloor = Math.max(chunkStart + 1, splitAt - Math.floor(maxChars / 4));
                for (let cursor = splitAt; cursor > searchFloor; cursor -= 1) {
                    const code = content.charCodeAt(cursor - 1);
                    if (code === 10 || code === 13 || code === 32 || code === 9) { splitAt = cursor;
                        break;
                    }
                }
            }
            pushChunk(splitAt);
        }
        position = nextStart;
    }
    if (chunkStart < content.length)
        pushChunk(content.length);
    return chunks.length > 0 ? chunks : [content];
}
/** 粗略估算未挂载分块高度，作为滚动位置恢复的占位高度。 */
export function estimateMarkdownChunkHeight(chunk: string): number { let lines = 1;
    for (let index = 0; index < chunk.length; index += 1) { if (chunk.charCodeAt(index) === 10)
            lines += 1;
    }
    const wrappedLines = lines + Math.floor(chunk.length / 90);
    return Math.max(120, Math.min(24000, wrappedLines * 22));
}
