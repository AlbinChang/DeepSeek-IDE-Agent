/**
 * 参数级别名归一化（LLM 容错层）。
 *
 * 模型经常把同一语义写成不同字段名：`search_in_files` 的 `query` 被写成 `pattern`
 * （它见过的 grep 类工具多用 pattern），`replace_in_file` 的 `oldText` 被写成 `old_string`。
 * 这类失败不是能力问题，只是命名习惯差异；在工具层统一收口，避免每个工具各自兼容、
 * 也避免模型靠"改一次错再试一次"白白消耗一轮上下文。
 *
 * 生效条件（全部满足才归一，宁可放过不可误伤）：
 * 1. 只处理 `schema.required` 里的字段——可选字段语义容易撞车（path/root、count/limit 等），不做推断；
 * 2. 规范字段已有值时不覆盖；
 * 3. 别名本身若是该工具 schema 已声明的属性，说明它是另一个参数，不能拿来顶替；
 * 4. 值的类型必须与规范字段的 schema 类型相容（string 字段不接受 boolean 等）。
 *
 * 类型收窄（"30" → 30、"true" → true）仍交给 ToolManager.coerceParams，本模块只搬字段。
 */
export interface ToolArgSchemaLike {
    type?: string;
    properties?: Record<string, any>;
    required?: string[];
}
export interface NormalizedToolArgs {
    args: any;
    notes: string[];
}
/**
 * 同义组：组内任意两个成员语义等价。
 * 组内成员必须"确实是同一个参数"，否则会把语义不同的字段互相顶替。
 */
const SYNONYM_GROUPS: ReadonlyArray<ReadonlyArray<string>> = Object.freeze([
    ['query', 'pattern', 'q', 'keyword', 'keywords', 'search', 'term'],
    ['path', 'filePath', 'file_path', 'dirPath', 'dir_path', 'directory', 'folder'],
    ['glob', 'include', 'filePattern', 'file_pattern'],
    ['maxResults', 'max_results', 'limit', 'max', 'count', 'topK', 'top_k'], ['startLine', 'start_line'],
    ['endLine', 'end_line'], ['contextLines', 'context_lines', 'context'],
    ['caseSensitive', 'case_sensitive', 'matchCase'], ['regex', 'isRegex', 'is_regex'],
    ['oldText', 'old_string', 'oldString', 'old_text'], ['newText', 'new_string', 'newString', 'new_text'], ]);
function groupOf(field: string): ReadonlyArray<string> | undefined { const lower = String(field).toLowerCase();
    return SYNONYM_GROUPS.find((group) => group.some((member) => member.toLowerCase() === lower));
}
/** 某个字段可接受的同义写法（用于校验失败的诊断文案）。 */
export function listArgAliases(field: string): string[] { const group = groupOf(field);
    if (!group)
        return [];
    const lower = String(field).toLowerCase();
    return group.filter((member) => member.toLowerCase() !== lower);
}
function valueCompatibleWithSchema(value: unknown, canonicalType: unknown): boolean { if (canonicalType === 'string')
        return typeof value === 'string';
    if (canonicalType === 'number' || canonicalType === 'integer') { return typeof value === 'number'
            || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)));
    }
    if (canonicalType === 'boolean') { return typeof value === 'boolean' || value === 'true' || value === 'false';
    }
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}
/**
 * 把同义写法搬到规范字段名下，并返回命中的说明（供日志/诊断）。
 * 未命中时原样返回同一个对象引用，调用方可据此零成本跳过。
 */
export function normalizeArgAliases(args: any, schema: ToolArgSchemaLike | undefined): NormalizedToolArgs {
    if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) { return { args, notes: [] };
    }
    const properties = schema.properties ?? {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (required.length === 0)
        return { args, notes: [] };
    let next: Record<string, unknown> | null = null;
    const notes: string[] = [];
    for (const canonical of required) { const current = (next ?? args) as Record<string, unknown>;
        if (current[canonical] !== undefined && current[canonical] !== null)
            continue;
        // 规范字段必须是 schema 声明过的属性，否则不往里填
        if (!Object.prototype.hasOwnProperty.call(properties, canonical))
            continue;
        const aliases = listArgAliases(canonical);
        if (aliases.length === 0)
            continue;
        const canonicalType = properties[canonical]?.type;
        const keys = Object.keys(current);
        for (const alias of aliases) { const actualKey = keys.find((key) => key === alias)
                ?? keys.find((key) => key.toLowerCase() === alias.toLowerCase());
            if (!actualKey)
                continue;
            // 别名本身是该工具的合法字段 → 它是另一个参数，不能用它顶替必填项
            if (Object.prototype.hasOwnProperty.call(properties, actualKey))
                continue;
            const value = current[actualKey];
            if (value === undefined || value === null)
                continue;
            if (!valueCompatibleWithSchema(value, canonicalType))
                continue;
            next = { ...current };
            next[canonical] = value;
            delete next[actualKey];
            notes.push(`${actualKey} → ${canonical}`);
            break;
        }
    }
    return notes.length > 0 && next ? { args: next, notes } : { args, notes: [] };
}
