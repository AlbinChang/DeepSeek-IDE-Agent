import { ToolDefinition } from '@/services/ToolManager.js';
import * as vm from 'vm';
import * as math from 'mathjs';

// ─── 安全常量 ────────────────────────────────────────────
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TIMEOUT_MS = 30000;

// ─── 模式检测：判断是否为简单数学表达式 ─────────────────
const JS_KEYWORD_PATTERN = /\b(?:const|let|var|function|return|if|for|while|switch|try|catch|class|import|export|async|await|yield|throw|new|delete|typeof|instanceof|void|this)\b/;
const JS_SYNTAX_PATTERN = /[{};]|=>|\/\/|\/\*/;
/**
 * JS 专有方法/属性：mathjs 的表达式语法不支持（实测 `[1,2].join(' , ')` 报
 * `No access to method "join"`，白烧一轮），出现这些片段必须交给 vm 脚本模式。
 */
const JS_METHOD_PATTERN = /\.\s*(?:join|map|filter|reduce|forEach|slice|splice|push|pop|shift|unshift|sort|reverse|includes|indexOf|toString|toFixed|toPrecision|padStart|padEnd|replace|split|trim|keys|values|entries|flat|some|every|find)\s*\(|\.\s*length\b|\?\?|\?\./;

/**
 * 千分位写法：`37,637` / `1,234,567.89`（含全角逗号）。
 *
 * mathjs 把逗号当多参数分隔符，实测 `37,637-37,579` 报
 * `Unexpected operator , (char 3)`，白烧一轮。这里只在**求值失败后**才去掉，
 * 避免影响 `max(1,234)` 这类合法的多参数调用。
 */
const THOUSANDS_SEPARATOR_PATTERN = /(^|[^\d.,])(\d{1,3}(?:[,，]\d{3})+(?:\.\d+)?)(?![\d])/g;

function stripThousandsSeparators(expression: string): { text: string; changed: boolean } {
    let changed = false;
    const text = expression.replace(THOUSANDS_SEPARATOR_PATTERN, (_match, prefix: string, number: string) => {
        changed = true;
        return prefix + number.replace(/[,，]/g, '');
    });
    return { text, changed };
}

const MATH_ERROR_HINT = '（排查：数字里的千分位逗号、中文标点全角括号、一次写多条语句；'
    + '含逗号分组或需要多步计算时改用脚本模式，如 `return 37637 - 37579`）';

function isSimpleMathExpression(code: string): boolean {
    const trimmed = code.trim();
    if (!trimmed) return true;
    // 多行 → 脚本模式
    if (trimmed.includes('\n')) return false;
    // 包含 JS 关键字、语法结构或 JS 方法调用 → 脚本模式
    return !JS_KEYWORD_PATTERN.test(trimmed) && !JS_SYNTAX_PATTERN.test(trimmed) && !JS_METHOD_PATTERN.test(trimmed);
}

// ─── 函数声明检测与自动调用 ──────────────────────────────

/** 匹配 function name(params) { ... } 形式的声明，提取函数名和参数个数 */
const FUNC_DECL_PATTERN = /function\s+(\w+)\s*\(([^)]*)\)/g;

interface FuncDeclInfo {
    name: string;
    paramCount: number;
}

function extractFunctionDeclarations(script: string): FuncDeclInfo[] {
    const funcs: FuncDeclInfo[] = [];
    const seen = new Set<string>();
    let match: RegExpExecArray | null;
    // 重置 lastIndex（因为 pattern 带 g flag）
    FUNC_DECL_PATTERN.lastIndex = 0;
    while ((match = FUNC_DECL_PATTERN.exec(script)) !== null) {
        const name = match[1];
        if (seen.has(name)) continue;
        seen.add(name);
        const paramsStr = match[2].trim();
        const paramCount = paramsStr ? paramsStr.split(',').filter(p => p.trim()).length : 0;
        funcs.push({ name, paramCount });
    }
    return funcs;
}

/**
 * 为模型生成「函数已定义但未调用」的提示信息
 */
function buildFuncNotCalledHint(funcs: FuncDeclInfo[]): string {
    if (funcs.length === 0) return '';
    const names = funcs.map(f => `${f.name}(${f.paramCount > 0 ? '...' : ''})`).join('、');
    const noArg = funcs.filter(f => f.paramCount === 0);
    const withArg = funcs.filter(f => f.paramCount > 0);

    if (withArg.length > 0) {
        // 有带参函数：无法自动调用，引导模型显式调用
        return `脚本定义了函数 ${names}，但未调用任何函数因此无返回值。请在 expression 末尾添加函数调用并通过 return 返回结果。例如：return ${withArg[0].name}(<参数值>)`;
    }
    if (noArg.length > 0) {
        return `脚本定义了无参函数 ${names}，但未显式调用。工具已自动调用 ${noArg.map(f => f.name).join('、')} 并返回其结果。`;
    }
    return `脚本定义了函数 ${names}，但未调用任何函数因此无返回值。`;
}

/**
 * 把「沙箱不支持的 Node 能力」翻译成可执行的下一步。
 * 真实日志：agent 连续两次在 calculate 里写 require/await import，只拿到 `require is not defined`，
 * 第三次才改走 run_powershell_command——报错本身没有教它怎么改。
 */
export function buildSandboxErrorHint(message: string): string {
    if (/require is not defined|module is not defined|exports is not defined/i.test(message)) {
        return '（沙箱刻意不暴露 require/module/fs/process：需要读写文件或跑 Node 脚本，请改用 run_powershell_command，'
            + '或先用 write_file 落盘 .mjs 再执行；纯计算直接把数据写进脚本或用 variables 传参。）';
    }
    if (/await is only valid|Cannot use import statement|import is not defined|Unexpected token 'export'/i.test(message)) {
        return '（沙箱只跑同步脚本，不支持 import / 顶层 await：需要 Node API 时把脚本用 write_file 落盘成 .mjs，再用 run_powershell_command 执行 node。）';
    }
    if (/process is not defined/i.test(message)) {
        return '（沙箱无 process/env：需要环境变量或子进程能力请用 run_powershell_command。）';
    }
    return '';
}

// ─── 沙箱构造 ────────────────────────────────────────────

/**
 * 构造安全的 vm 沙箱上下文。
 * 仅暴露安全的全局 API + mathjs + 用户注入变量。
 * 刻意不暴露：require / process / fs / net / child_process / Buffer / setTimeout / setInterval 等。
 */
function createSandbox(
    variables: Record<string, any>,
    logs: string[],
): Record<string, any> {
    const pushLog = (prefix: string) => (...args: any[]) => {
        logs.push(prefix + args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
    const sandbox: Record<string, any> = {
        // ── 用户变量（优先级最高，允许覆盖内置） ──
        ...variables,

        // ── 日志别名：模型常写 log()/print()（实测报 log is not defined） ──
        log: pushLog(''),
        print: pushLog(''),

        // ── 安全的标准 API ──
        console: {
            log: pushLog(''),
            warn: pushLog('[warn] '),
            error: pushLog('[error] '),
        },
        JSON: { stringify: JSON.stringify.bind(JSON), parse: JSON.parse.bind(JSON) },
        Math,
        Date,
        Number,
        String,
        Array,
        Object,
        Map,
        Set,
        RegExp,
        parseInt: Number.parseInt.bind(Number),
        parseFloat: Number.parseFloat.bind(Number),
        isNaN: Number.isNaN.bind(Number),
        isFinite: Number.isFinite.bind(Number),
        Infinity,
        NaN,

        // ── mathjs 桥接（精确数学运算 + 单位转换） ──
        math: {
            evaluate: (expr: string, vars?: Record<string, any>) =>
                math.evaluate(expr, { ...variables, ...(vars || {}) }),
            unit: (value: number, unitName: string) => {
                try {
                    const u = math.unit(value, unitName);
                    // 返回单位对象的字符串表示 + 数值，避免跨 vm 上下文 Unit 对象不可用
                    return {
                        value: u.toNumber(unitName),
                        unit: unitName,
                        toString: () => u.toString(),
                        toNumber: (targetUnit: string) => u.toNumber(targetUnit),
                        to: (targetUnit: string) => {
                            const converted = u.toNumber(targetUnit);
                            return { value: converted, unit: targetUnit, toString: () => `${converted} ${targetUnit}` };
                        },
                    };
                } catch {
                    return null;
                }
            },
        },

        // ── 结果捕获槽位 ──
        __result__: undefined as any,
    };

    return vm.createContext(sandbox);
}

// ─── 脚本包装 ────────────────────────────────────────────

/**
 * 判断脚本是否存在**顶层** return（不在任何函数/块/括号内部）。
 *
 * 旧实现用 /(^|\n)\s*return\b/ 只看行首，会把嵌套 return 误判成顶层：
 * `(() => { ... return {...} })()` 被再包一层 IIFE，返回值直接丢失（实测报 no_value）。
 * 这里按括号深度 + 字符串/注释状态扫描，只有深度 0 的 return 才算顶层。
 */
function hasTopLevelReturn(script: string): boolean {
    let depth = 0;
    let quote: string | null = null;
    let i = 0;
    while (i < script.length) {
        const ch = script[i];
        if (quote) {
            if (ch === '\\') { i += 2; continue; }
            if (ch === quote) quote = null;
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
        if (ch === '/' && script[i + 1] === '/') {
            const nl = script.indexOf('\n', i);
            if (nl < 0) break;
            i = nl + 1;
            continue;
        }
        if (ch === '/' && script[i + 1] === '*') {
            const end = script.indexOf('*/', i + 2);
            if (end < 0) break;
            i = end + 2;
            continue;
        }
        if (ch === '{' || ch === '(' || ch === '[') { depth++; i++; continue; }
        if (ch === '}' || ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); i++; continue; }
        if (depth === 0 && /[A-Za-z_$]/.test(ch)) {
            let j = i;
            while (j < script.length && /[A-Za-z0-9_$]/.test(script[j])) j++;
            if (script.slice(i, j) === 'return') return true;
            i = j;
            continue;
        }
        i++;
    }
    return false;
}

/**
 * 智能包装用户脚本：
 * - 若脚本在顶层使用了 return → 包装在 IIFE 中，通过 __result__ 捕获返回值
 * - 若脚本无顶层 return → 直接追加 `__result__ =` 前缀，捕获最后一个表达式的值
 *
 * 示例：
 *   "return 2 + 3"     → "__result__ = (() => { return 2 + 3 })();"
 *   "const a=1; a+2"   → "const a=1; __result__ = a+2"
 *   "let s=0;\nfor..."  → vm 会返回最后一条语句的值（通常是 undefined），
 *                         此时用户应使用 return 或尾部表达式
 */
function executeAndCapture(script: string, sandbox: Record<string, any>, timeout: number, logs: string[]): any {
    const trimmed = script.trim();
    if (!trimmed) {
        sandbox.__result__ = undefined;
        return;
    }

    if (hasTopLevelReturn(trimmed)) {
        // 顶层 return → 函数包装为 IIFE，通过 __result__ 捕获返回值
        const wrapped = `__result__ = (() => { ${trimmed} })();`;
        vm.runInContext(wrapped, sandbox, { timeout, displayErrors: true });

        // IIFE 内定义的函数在其闭包中，外部不可见。
        // 如果 IIFE 无返回值（可能因为 return 在嵌套函数体内而非真正顶层），
        // 则重新直接执行脚本，使函数声明提升为沙箱全局，供后续自动调用逻辑使用。
        if (sandbox.__result__ === undefined) {
            const funcs = extractFunctionDeclarations(trimmed);
            if (funcs.length > 0) {
                vm.runInContext(trimmed, sandbox, { timeout, displayErrors: true });
            }
        }
    } else {
        // 无顶层 return → 直接执行，让 vm 返回最后一条语句的 completion value
        // 但对于 const/let/function 声明语句，completion value 是 undefined
        try {
            sandbox.__result__ = vm.runInContext(trimmed, sandbox, { timeout, displayErrors: true });
        } catch (e: any) {
            // 兜底：`{ return x; }` 这类单行块里的 return 未被扫描器判为顶层，
            // 直接执行会抛 Illegal return statement，此时按脚本体重新包装执行。
            if (!/Illegal return statement/.test(String(e?.message || ''))) throw e;
            vm.runInContext(`__result__ = (() => { ${trimmed} })();`, sandbox, { timeout, displayErrors: true });
        }
    }

    // ── 统一自动调用：如果结果仍为 undefined 且脚本定义了无参函数，自动调用 ──
    if (sandbox.__result__ === undefined) {
        const funcs = extractFunctionDeclarations(trimmed);
        const noArgFuncs = funcs.filter(f => f.paramCount === 0);

        if (noArgFuncs.length > 0) {
            // 自动逐个调用所有无参函数，最后一个函数的返回值作为最终结果
            for (const fn of noArgFuncs) {
                try {
                    sandbox.__result__ = vm.runInContext(
                        `${fn.name}()`,
                        sandbox,
                        { timeout, displayErrors: true },
                    );
                    logs.push(`[calculate] 自动调用无参函数 ${fn.name}() → ${JSON.stringify(sandbox.__result__)}`);
                } catch (callErr: any) {
                    logs.push(`[calculate] 自动调用 ${fn.name}() 失败: ${callErr.message}`);
                    // 继续尝试下一个无参函数
                }
            }
        }
    }
}

// ─── Tool Definition ─────────────────────────────────────

/**
 * JS 脚本执行器 (JavaScript Script Executor)
 *
 * 从纯数学计算工具升级为通用 JS 脚本执行器。
 *
 * 模式一（表达式模式）：简单单行数学表达式如 "1024 * 1024 / 20" 或 "sin(45 deg) + 1"
 *   → 使用 mathjs 引擎高精度求值，完全向后兼容。
 *
 * 模式二（脚本模式）：多行或包含 JS 语法的代码
 *   → 在 Node.js vm 沙箱中以函数体形式执行，支持变量、循环、条件、函数、数组/对象操作等。
 *   → 使用 return 或让最后一个表达式作为返回值。
 *
 * 安全约束：
 *   - vm 沙箱隔离，无 require / process / fs / net / child_process 等危险 API
 *   - 超时保护（默认 10s，最大 30s）
 *   - console.log/warn/error 的输出被捕获并返回在 logs 字段中
 */
export const CalculatorTool: ToolDefinition = {
    name: 'calculate',
    description: `精确数学计算：结论/交付物中的任何数值都必须先用本工具算出，禁止心算或估算。覆盖算术、百分比、统计、单位/进制转换、日期与字符串运算。
单行数学表达式走 mathjs；多行或含 JS 语法走 vm 沙箱脚本（可用 math.evaluate/math.unit，console 输出收集到 logs，可用 return 或末表达式返回）。沙箱无 require/process/fs/net/child_process。`,

    parameters: {
        type: 'object',
        properties: {
            expression: {
                type: 'string',
                description:
                    '单行数学表达式，或含 JS 语法的脚本内容',
            },
            variables: {
                type: 'object',
                description: '脚本变量，键值提升为顶层变量',
            },
            timeout: {
                type: 'number',
                description:
                    '脚本超时毫秒，默认 10000、最大 30000',
            },
        },
        required: ['expression'],
    },

    execute: async ({ expression, variables = {}, timeout }: {
        expression: string;
        variables?: Record<string, any>;
        timeout?: number;
    }) => {
        const effectiveTimeout = Math.min(
            typeof timeout === 'number' && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
            MAX_TIMEOUT_MS,
        );

        // ═══ 模式一：简单数学表达式（向后兼容） ═══
        if (isSimpleMathExpression(expression)) {
            try {
                const result = math.evaluate(expression, variables);
                return {
                    result,
                    status: 'success',
                    type: typeof result,
                    mode: 'math-expression',
                    metadata: {
                        formula: expression,
                        vars: Object.keys(variables),
                    },
                };
            } catch (e: any) {
                const normalized = stripThousandsSeparators(expression);
                if (normalized.changed) {
                    try {
                        const result = math.evaluate(normalized.text, variables);
                        return {
                            result,
                            status: 'success',
                            type: typeof result,
                            mode: 'math-expression',
                            hint: `已忽略千分位逗号后求值：${normalized.text}`,
                            metadata: {
                                formula: normalized.text,
                                originalFormula: expression,
                                normalized: true,
                                vars: Object.keys(variables),
                            },
                        };
                    } catch {
                        // 去逗号仍失败 → 按原错误返回
                    }
                }
                return {
                    error: `数学表达式求值失败: ${e.message}${MATH_ERROR_HINT}`,
                    status: 'error',
                    mode: 'math-expression',
                    metadata: {
                        formula: expression,
                        vars: Object.keys(variables),
                    },
                };
            }
        }

        // ═══ 模式二：JS 脚本沙箱执行 ═══
        const logs: string[] = [];
        let sandbox: Record<string, any> | null = null;

        try {
            sandbox = createSandbox(variables, logs);

            executeAndCapture(expression, sandbox!, effectiveTimeout, logs);

            const result = sandbox!.__result__;
            const funcs = extractFunctionDeclarations(expression);
            const hasUncalledParamFuncs = funcs.some(f => f.paramCount > 0) && result === undefined;

            // 构建对 LLM 友好的状态和提示
            let status: string;
            let hint: string | undefined;

            if (result === undefined) {
                if (logs.length > 0) {
                    // 只 console.log 不 return 的脚本（日志里高频出现）：日志本身就是结果，
                    // 报 no_value 会诱导模型改用 return，反而撞上 Illegal return statement。
                    status = 'success';
                    hint = '未显式 return，已把 console.log 输出作为结果返回。';
                } else if (funcs.length > 0) {
                    // 函数声明场景：可能自动调用了无参函数，也可能有带参函数无法自动调用
                    const wasAutoCalled = funcs.some(f => f.paramCount === 0);
                    status = hasUncalledParamFuncs ? 'no_value' : (wasAutoCalled ? 'success' : 'no_value');
                    hint = buildFuncNotCalledHint(funcs);
                } else {
                    // 普通脚本无返回值（如纯声明、空循环等）
                    status = 'no_value';
                    hint = '脚本执行完成但未返回任何值。请确保：1) 使用 return 语句返回计算结果；2) 确保最后一个语句是表达式（非声明语句）。';
                }
            } else {
                status = 'success';
            }

            return {
                result: result === undefined && logs.length > 0 ? logs.join('\n') : result,
                status,
                type: result === undefined && logs.length > 0 ? 'string' : typeof result,
                mode: 'js-script',
                hint,
                logs: logs.length > 0 ? logs : undefined,
                metadata: {
                    codeLength: expression.length,
                    vars: Object.keys(variables),
                    timeout: effectiveTimeout,
                },
            };
        } catch (e: any) {
            // vm 超时异常以特定消息抛出
            const isTimeout =
                e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ||
                /timed?[ -]?out/i.test(String(e.message || ''));

            return {
                error: isTimeout
                    ? `脚本执行超时（${effectiveTimeout}ms），请优化脚本逻辑或增大 timeout 参数（最大 ${MAX_TIMEOUT_MS}ms）。`
                    : `脚本执行失败: ${e.message}${buildSandboxErrorHint(String(e.message || ''))}`,
                status: 'error',
                mode: 'js-script',
                logs: logs.length > 0 ? logs : undefined,
            };
        }
    },
};
