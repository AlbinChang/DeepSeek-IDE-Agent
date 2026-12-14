/**
 * 确定性的自然语言重复退化检测。
 *
 * 只检查 prose 的尾部周期循环；代码、表格、短文本和结构化列表不参与判定。
 * 归一化时保留字母、数字与 CJK 字符，因此空白和标点变体不会绕过检测。
 */

export interface RepetitionDiagnostic {
    kind: 'natural_language_repetition';
    channel: 'content' | 'reasoning';
    unitLength: number;
    repetitions: number;
    repeatedChars: number;
    normalizedChars: number;
    coverage: number;
    tail: boolean;
}

export interface ModelOutputQualityInput {
    content: string;
    reasoning: string;
}

const MIN_UNIT_LENGTH = 6;
const MAX_UNIT_LENGTH = 80;
const MIN_REPETITIONS = 4;
const MIN_REPEATED_CHARS = 48;
const MIN_COVERAGE = 0.65;
const MAX_SCAN_CHARS = 16_384;

const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;

function normalizeWithSourceLengths(text: string): { normalized: string; sourceLengths: number[] } {
    const normalized: string[] = [];
    const sourceLengths: number[] = [];
    const lower = text.toLowerCase();
    // 快速路径：ASCII 字母/数字直接按 code unit 判断，非 ASCII 才走 Unicode 属性正则。
    for (let index = 0; index < lower.length;) {
        const code = lower.codePointAt(index)!;
        const charLength = code > 0xFFFF ? 2 : 1;
        if (code < 0x80) {
            if ((code >= 0x61 && code <= 0x7A) || (code >= 0x30 && code <= 0x39)) {
                normalized.push(lower[index]);
                sourceLengths.push(1);
            }
        } else {
            const char = charLength === 2 ? lower.slice(index, index + 2) : lower[index];
            if (LETTER_OR_NUMBER.test(char)) {
                normalized.push(char);
                sourceLengths.push(charLength);
            }
        }
        index += charLength;
    }
    return { normalized: normalized.join(''), sourceLengths };
}

/** Remove regions where repeated text is expected and useful rather than degenerate. */
function proseOnly(text: string): string {
    const trimmed = text.trim();
    // Workflow 的合法 JSON、结构化列表可能刻意重复相同字段或状态；
    // 这些结构由 JSON/Schema 校验负责，不能仅凭归一化后的周期结构判为退化。
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
            JSON.parse(trimmed);
            return '';
        } catch {
            // 非合法 JSON 继续按普通文本检查，让截断/错误格式走原有纠错流程。
        }
    }
    const lines = text.split(/\r?\n/);
    const nonEmptyLines = lines.filter((line) => line.trim());
    const listLines = nonEmptyLines.filter((line) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line));
    if (nonEmptyLines.length > 0 && listLines.length / nonEmptyLines.length >= 0.8) return '';

    return lines
        .join('\n')
        .replace(/```[\s\S]*?(?:```|$)/g, ' ')
        .replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ')
        .replace(/`[^`\n]*`/g, ' ')
        .split(/\r?\n/)
        .filter((line) => !/^\s*\|.*\|\s*$/.test(line) && !/^\s*(?:[-:+]\s*){3,}$/.test(line))
        .join('\n');
}

function detectChannel(channel: 'content' | 'reasoning', text: string): RepetitionDiagnostic | null {
    if (!text) return null;
    const prose = proseOnly(text);
    const bounded = prose.length > MAX_SCAN_CHARS ? prose.slice(-MAX_SCAN_CHARS) : prose;
    const { normalized, sourceLengths } = normalizeWithSourceLengths(bounded);
    if (normalized.length < MIN_REPEATED_CHARS) return null;

    // Each candidate is checked in one backward pass. The fixed period cap bounds
    // total work at O(MAX_UNIT_LENGTH * MAX_SCAN_CHARS), independent of input size.
    for (let unitLength = MIN_UNIT_LENGTH; unitLength <= MAX_UNIT_LENGTH; unitLength++) {
        if (normalized.length < unitLength * MIN_REPETITIONS) continue;
        let matched = 0;
        for (let index = normalized.length - 1; index >= unitLength; index--) {
            if (normalized[index] !== normalized[index - unitLength]) break;
            matched++;
        }
        const repetitions = Math.floor(matched / unitLength) + 1;
        if (repetitions < MIN_REPETITIONS) continue;

        const repeatedChars = repetitions * unitLength;
        const coverage = repeatedChars / normalized.length;
        if (repeatedChars < MIN_REPEATED_CHARS || coverage < MIN_COVERAGE) continue;

        let repeatedSourceChars = 0;
        for (let index = normalized.length - repeatedChars; index < normalized.length; index++) {
            repeatedSourceChars += sourceLengths[index];
        }
        return {
            kind: 'natural_language_repetition',
            channel,
            unitLength,
            repetitions,
            repeatedChars: repeatedSourceChars,
            normalizedChars: normalized.length,
            coverage,
            tail: true,
        };
    }
    return null;
}

export function detectNaturalLanguageRepetition(
    input: ModelOutputQualityInput,
): RepetitionDiagnostic | null {
    return detectChannel('reasoning', input.reasoning)
        ?? detectChannel('content', input.content);
}

export class ModelOutputTruncatedToolCallError extends Error {
    public readonly code = 'MODEL_OUTPUT_TRUNCATED_TOOL_CALL';

    constructor() {
        super('模型输出达到长度上限且包含工具调用，已阻止执行可能不完整的工具参数。');
        this.name = 'ModelOutputTruncatedToolCallError';
    }
}

export class ModelOutputQualityError extends Error {
    public readonly code = 'MODEL_OUTPUT_QUALITY_DEGENERATE';

    constructor(public readonly diagnostic: RepetitionDiagnostic) {
        super(
            `模型${diagnostic.channel === 'reasoning' ? '推理' : '正文'}出现连续重复退化：`
            + `周期 ${diagnostic.unitLength} 字符，重复 ${diagnostic.repetitions} 次，`
            + `尾部覆盖率 ${(diagnostic.coverage * 100).toFixed(1)}%。`,
        );
        this.name = 'ModelOutputQualityError';
    }
}
