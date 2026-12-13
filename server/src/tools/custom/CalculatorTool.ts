import { ToolDefinition } from '@/services/ToolManager.js';
import * as vm from 'vm';
import * as math from 'mathjs';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';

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
 * Node/沙箱能力标记：出现这些片段时不能交给 mathjs。
 * 实测 `require('crypto')` 走 mathjs 会得到 `Undefined function require`，
 * 再被拼上千分位/全角括号的排查提示，模型被带偏一轮。
 */
const NODE_API_PATTERN = /\b(?:require|process|Buffer|crypto|JSON|console|Math|Date|Number|String|Array|Object|Map|Set|RegExp|parseInt|parseFloat|isNaN|isFinite|__dirname|__filename|globalThis|module|exports)\b|\bmath\s*\.|import\s*\(/;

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
    // 包含 JS 关键字、语法结构、JS 方法调用或 Node 能力标记 → 脚本模式
    return !JS_KEYWORD_PATTERN.test(trimmed)
        && !JS_SYNTAX_PATTERN.test(trimmed)
        && !JS_METHOD_PATTERN.test(trimmed)
        && !NODE_API_PATTERN.test(trimmed);
}

// ─── 表达式规模预检 ─────────────────────────────────────
// math.evaluate 在宿主同步执行、无法中断：`2^1e9` 这类表达式会把事件循环卡死
// （整个服务的 IPC/流式响应全部停摆）。求值前用解析树估算规模，超限直接拒绝。
const MATH_MAX_EXPONENT = 100_000;
const MATH_MAX_DIGITS = 5_000;
const MATH_MAX_FACTORIAL = 1_000;

class MathCostError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MathCostError';
    }
}

function assertAffordableMathExpression(expression: string, variables: Record<string, any>): void {
    let root: any;
    try {
        root = (math as any).parse(expression);
    } catch {
        return; // 语法错误交给 math.evaluate 报告，保持原有错误文案
    }
    const numeric = (node: any, depth = 0): number | null => {
        if (!node || depth > 32) return null;
        switch (node.type) {
            case 'ConstantNode':
                return typeof node.value === 'number' && Number.isFinite(node.value) ? node.value : null;
            case 'SymbolNode':
                return typeof variables[node.name] === 'number' && Number.isFinite(variables[node.name])
                    ? variables[node.name] : null;
            case 'ParenthesisNode':
                return numeric(node.content, depth + 1);
            case 'UnaryMinus': {
                const inner = numeric(node.args?.[0] ?? node.content, depth + 1);
                return inner === null ? null : -inner;
            }
            case 'OperatorNode': {
                const left = numeric(node.args?.[0], depth + 1);
                const right = numeric(node.args?.[1], depth + 1);
                if (left === null) return null;
                if (node.op === '+' && right !== null) return left + right;
                if (node.op === '-' && right !== null) return left - right;
                if (node.op === '*' && right !== null) return left * right;
                if (node.op === '/' && right !== null && right !== 0) return left / right;
                return null;
            }
            default:
                return null;
        }
    };
    const visit = (node: any): void => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'OperatorNode' && node.op === '^') {
            const exponent = numeric(node.args?.[1]);
            const base = numeric(node.args?.[0]);
            if (exponent !== null && Math.abs(exponent) >= MATH_MAX_EXPONENT) {
                throw new MathCostError(`表达式规模过大：指数 ${exponent} 超出上限（${MATH_MAX_EXPONENT}），拒绝同步求值以免阻塞服务；请改用对数或脚本分段计算。`);
            }
            if (exponent !== null && base !== null && Math.abs(base) > 1) {
                const digits = Math.abs(exponent) * Math.max(1, Math.log10(Math.abs(base)));
                if (digits > MATH_MAX_DIGITS) {
                    throw new MathCostError(`表达式规模过大：结果约 ${Math.round(digits)} 位数字，超过上限（${MATH_MAX_DIGITS} 位），拒绝同步求值以免阻塞服务；请改用对数或脚本分段计算。`);
                }
            }
        }
        if (node.type === 'OperatorNode' && node.op === '!') {
            const arg = numeric(node.args?.[0]);
            if (arg !== null && arg > MATH_MAX_FACTORIAL) {
                throw new MathCostError(`表达式规模过大：阶乘 ${arg}! 超过上限（${MATH_MAX_FACTORIAL}!），拒绝同步求值以免阻塞服务。`);
            }
        }
        for (const key of ['args', 'content']) {
            const child = (node as any)[key];
            if (Array.isArray(child)) child.forEach(visit);
            else if (child) visit(child);
        }
    };
    visit(root);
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
    if (/require is not defined|require is not a function|module is not defined|exports is not defined/i.test(message)) {
        return '（沙箱不提供 CommonJS 模块加载（仅内置 crypto）：需要其他 Node 能力请改用 run_powershell_command，'
            + '或先用 write_file 落盘 .mjs 再执行；纯计算直接把数据写进脚本或用 variables 传参。）';
    }
    if (/await is only valid|Cannot use import statement|import is not defined|Unexpected token 'export'|dynamic import callback/i.test(message)) {
        return '（沙箱只跑同步脚本，不支持 import / 顶层 await：需要 Node API 时把脚本用 write_file 落盘成 .mjs，再用 run_powershell_command 执行 node。）';
    }
    if (/process is not defined/i.test(message)) {
        return '（沙箱无 process/env：需要环境变量或子进程能力请用 run_powershell_command。）';
    }
    if (/fetch is not defined|XMLHttpRequest is not defined|WebSocket is not defined/i.test(message)) {
        return '（沙箱不联网：抓网页请用 run_powershell_command 的 curl / Invoke-WebRequest，或先 read_skill("web-research")。）';
    }
    if (/setTimeout is not defined|setInterval is not defined|setImmediate is not defined/i.test(message)) {
        return '（沙箱不支持定时器/异步等待：改用同步脚本；需要轮询或等待请用 run_powershell_command。）';
    }
    return '';
}

/**
 * 声明式脚本（如 `const crypto = require('crypto')`）在无返回值时的提示。
 * 关键信息是「每次调用独立」：模型常按 REPL 习惯分两步写，第二步会找不到变量。
 */
function buildNoValueHint(script: string): string {
    const stateless = '注意每次调用都是独立沙箱，上次调用的变量不会保留；请把完整脚本放进同一次调用，或用 variables 传参。';
    if (/\brequire\s*\(\s*['"](?:node:)?crypto['"]\s*\)|\bcrypto\s*\./.test(script)) {
        return `脚本执行完成但没有返回值。${stateless}crypto 已内置为全局，无需 require：`
            + '可直接 return crypto.hash("sha256", "文本") 或 crypto.createHash("md5").update("文本").digest("hex")。';
    }
    return `脚本执行完成但没有返回值。${stateless}请确保：1) 用 return 返回计算结果；2) 最后一条语句是表达式而不是声明。`;
}

// ─── 沙箱内置的纯计算 Node 能力 ─────────────────────────
/**
 * 真实日志：模型把 calculate 当 Node REPL，直接写 `const crypto = require('crypto')`。
 * 哈希/编码本身是纯计算且无 IO，内置后这类需求不必再绕道 run_powershell_command。
 * 只放行 crypto 子集；fs/net/child_process 等模块由 require 明确拒绝并指路。
 */
type CryptoEncoding = 'hex' | 'base64' | 'base64url';

/** vm 侧 Buffer 包装标记：沙箱只与本 realm 的包装对象交互，宿主 Buffer 不进入沙箱。 */
const CALCULATE_BUFFER_MARKER = '__isCalculateBuffer';

function toHashInput(data: unknown): string | Buffer {
    // vm 侧 Buffer 包装对象：按 base64 还原真实字节，避免被当成普通对象 JSON 化
    if (data && typeof data === 'object') {
        const wrapper = data as Record<string, unknown>;
        if (wrapper[CALCULATE_BUFFER_MARKER] === true && typeof wrapper.__base64 === 'string') {
            return Buffer.from(wrapper.__base64, 'base64');
        }
    }
    if (typeof data === 'string') return data;
    if (data === undefined || data === null) return '';
    if (Buffer.isBuffer(data)) return data;
    if (typeof data === 'object') return JSON.stringify(data);
    return String(data);
}

function cryptoHash(algorithm: string, data: unknown, encoding: CryptoEncoding = 'hex'): string {
    // toHashInput 可能返回 Buffer（vm 侧 Buffer 包装还原），此时 encoding 参数被忽略
    return createHash(algorithm).update(toHashInput(data) as any, 'utf8').digest(encoding);
}

function cryptoHmac(algorithm: string, key: string, data: unknown, encoding: CryptoEncoding = 'hex'): string {
    return createHmac(algorithm, key).update(toHashInput(data) as any, 'utf8').digest(encoding);
}

function normalizeDigestEncoding(encoding: string | undefined): CryptoEncoding {
    return encoding === 'base64' || encoding === 'base64url' ? encoding : 'hex';
}

const SANDBOX_BUFFER_ENCODINGS = new Set([
    'utf8', 'utf-8', 'hex', 'base64', 'base64url', 'latin1', 'binary', 'ascii', 'utf16le', 'ucs2',
]);

function normalizeBufferEncoding(encoding: string | undefined): BufferEncoding | undefined {
    if (!encoding) return undefined;
    const lowered = encoding.toLowerCase();
    return SANDBOX_BUFFER_ENCODINGS.has(lowered) ? (lowered as BufferEncoding) : 'utf8';
}

/** 宿主侧结果统一 JSON 化后再进 vm realm：宿主对象（mathjs Unit/BigNumber 等）不会跨 realm 泄漏。 */
function safeJsonString(value: unknown): string {
    try {
        const json = JSON.stringify(value);
        return json === undefined ? 'null' : json;
    } catch {
        try {
            return JSON.stringify(String(value));
        } catch {
            return 'null';
        }
    }
}

/**
 * vm 侧引导脚本：接收「变量 JSON + 宿主桥」，在本 realm 内建出全部全局能力。
 *
 * 关键点：
 * - 宿主桥只作为安装函数的参数出现，之后只被本 realm 闭包捕获，脚本无法触达；
 * - 所有桥方法返回值都是原始值/JSON 字符串，宿主对象（Buffer/Hash/Unit）不进入沙箱；
 * - 所有桥调用都经 `call()` 包裹，宿主异常被翻译成本 realm 的 `new Error(message)`；
 * - Buffer/crypto 的链式对象也建在本 realm，`.constructor` 只会是（已禁用代码生成的）本 realm Function。
 */
const SANDBOX_BOOTSTRAP = `(function install(varsJson, bridge) {
    'use strict';
    const parse = (text) => JSON.parse(text);
    const call = (fn, ...args) => {
        try {
            return fn(...args);
        } catch (error) {
            const message = error && typeof error.message === 'string' ? error.message : String(error);
            throw new Error(message);
        }
    };
    const toLogText = (args) => args.map((item) => {
        if (typeof item === 'string') return item;
        try { return JSON.stringify(item); } catch (error) { return String(item); }
    }).join(' ');

    const vars = parse(varsJson);
    Object.keys(vars).forEach((key) => { globalThis[key] = vars[key]; });

    const pushLog = (prefix) => (...args) => call(bridge.log, prefix + toLogText(args));
    globalThis.log = pushLog('');
    globalThis.print = pushLog('');
    globalThis.console = { log: pushLog(''), warn: pushLog('[warn] '), error: pushLog('[error] ') };

    const isWrappedBuffer = (value) => Boolean(value && typeof value === 'object' && value.__isCalculateBuffer === true);
    const makeBuffer = (base64) => ({
        __isCalculateBuffer: true,
        __base64: base64,
        get length() { return call(bridge.bufferLength, base64); },
        toString(encoding) { return call(bridge.bufferToString, base64, encoding === undefined ? undefined : String(encoding)); },
        toJSON() { return parse(call(bridge.bufferToJson, base64)); },
    });
    const Buffer = {
        from(value, encoding) {
            const wrapped = isWrappedBuffer(value);
            return makeBuffer(call(
                bridge.bufferFrom,
                wrapped ? value.__base64 : value,
                encoding === undefined ? undefined : String(encoding),
                wrapped,
            ));
        },
        isBuffer(value) { return isWrappedBuffer(value); },
        byteLength(value, encoding) {
            const wrapped = isWrappedBuffer(value);
            return call(
                bridge.bufferByteLength,
                wrapped ? value.__base64 : value,
                encoding === undefined ? undefined : String(encoding),
                wrapped,
            );
        },
    };
    globalThis.Buffer = Buffer;

    const createHash = (algorithm) => {
        const stateId = call(bridge.hashCreate, String(algorithm));
        return {
            update(data, encoding) { call(bridge.hashUpdate, stateId, data, encoding === undefined ? undefined : String(encoding)); return this; },
            digest(encoding) { return call(bridge.hashDigest, stateId, encoding === undefined ? undefined : String(encoding)); },
        };
    };
    const createHmac = (algorithm, key) => {
        const stateId = call(bridge.hmacCreate, String(algorithm), String(key));
        return {
            update(data, encoding) { call(bridge.hmacUpdate, stateId, data, encoding === undefined ? undefined : String(encoding)); return this; },
            digest(encoding) { return call(bridge.hmacDigest, stateId, encoding === undefined ? undefined : String(encoding)); },
        };
    };
    const crypto = {
        __type: 'calculate.crypto',
        hash(algorithm, data, encoding) { return call(bridge.hash, String(algorithm), data, encoding === undefined ? undefined : String(encoding)); },
        hmac(algorithm, key, data, encoding) { return call(bridge.hmac, String(algorithm), String(key), data, encoding === undefined ? undefined : String(encoding)); },
        createHash,
        createHmac,
        randomBytes(size) { return makeBuffer(call(bridge.randomBytes, Number(size) || 0)); },
        randomUUID() { return call(bridge.randomUUID); },
    };
    globalThis.crypto = crypto;
    globalThis.require = (name) => {
        if (String(name === undefined ? '' : name).replace(/^node:/, '') === 'crypto') return crypto;
        throw new Error(call(bridge.unsupportedModule, String(name)));
    };
    globalThis.btoa = (value) => call(bridge.base64Encode, String(value));
    globalThis.atob = (value) => call(bridge.base64Decode, String(value));

    const evaluate = (expression, varsForMath) => parse(call(
        bridge.mathEvaluate,
        String(expression),
        varsForMath === undefined ? 'null' : JSON.stringify(varsForMath),
    ));
    const convert = (value, from, to) => call(bridge.mathConvert, Number(value), String(from), String(to));
    const makeUnit = (value, unitName) => {
        const payload = parse(call(bridge.mathUnit, Number(value), String(unitName)));
        if (!payload) return null;
        const unit = {
            value: payload.value,
            unit: payload.unit,
            toString() { return payload.text; },
            toNumber(target) { return target === undefined ? unit.value : convert(unit.value, unit.unit, String(target)); },
            to(target) {
                const converted = convert(unit.value, unit.unit, String(target));
                return { value: converted, unit: String(target), toString() { return converted + ' ' + String(target); } };
            },
        };
        return unit;
    };
    globalThis.math = { evaluate, unit: makeUnit };
    globalThis.__result__ = undefined;
})`;

function buildUnsupportedModuleMessage(name: string): string {
    const moduleName = name.replace(/^node:/, '');
    if (/^(?:fs|fs\/promises)$/.test(moduleName)) {
        return `calculate 沙箱不提供模块 "${name}"：读文件用 read_file、写文件用 write_file/replace_in_file；`
            + '需要完整 Node 脚本时先 write_file 落盘 .mjs，再用 run_powershell_command 执行 node。';
    }
    if (moduleName === 'path') {
        return 'calculate 沙箱不提供模块 "path"：路径拼接直接用字符串模板（Windows 路径可用正斜杠 /），目录扫描用 list_files。';
    }
    if (moduleName === 'os') {
        return 'calculate 沙箱不提供模块 "os"：系统/环境信息请用 get_env_info 或 run_powershell_command。';
    }
    if (/^(?:child_process|net|http|https|dgram|tls)$/.test(moduleName)) {
        return `calculate 沙箱不提供模块 "${name}"：联网/子进程请用 run_powershell_command（curl、Invoke-WebRequest 或 node 脚本）。`;
    }
    return `calculate 沙箱不提供模块 "${name}"：内置模块只有 crypto（crypto.hash/hmac/createHash）；`
        + '其他 Node 能力请先 write_file 落盘 .mjs，再用 run_powershell_command 执行 node。';
}

// ─── 沙箱构造 ────────────────────────────────────────────

/**
 * 构造 vm 沙箱上下文（根因整改版）。
 *
 * 旧实现把宿主 `Math/JSON/Date/...` 和宿主函数（crypto/Buffer/math/log）直接注入上下文，
 * 任何宿主函数的 `.constructor` 都能取到宿主 `Function`，进而 `Function('return process')()`
 * 拿到主进程（语法守卫只能挡字面量写法，拼接字符串即可绕过）。
 *
 * 现在：
 * - 上下文从空对象创建，标准全局（Math/JSON/Date/Map/...）全部用 vm realm 自带实现；
 * - `codeGeneration: { strings: false }` 关闭本 realm 的字符串代码生成，`Function()`/`eval` 抛 EvalError；
 * - 宿主能力只经 `bridge` 以闭包形式进入 bootstrap，返回值收敛为原始值/JSON，异常转成 realm 内 Error；
 * - 用户变量先 JSON 深拷贝进 realm，避免宿主对象随变量混入。
 *
 * 刻意不暴露：process / fs / net / child_process / setTimeout / setInterval 等；
 * require 只放行无 IO 的 crypto 子集，其余模块抛错并指向替代工具。
 */
function createSandbox(
    variables: Record<string, any>,
    logs: string[],
): Record<string, any> {
    const context = vm.createContext(Object.create(null), {
        name: 'calculate-sandbox',
        codeGeneration: { strings: false, wasm: false },
    });

    // createHash/createHmac 的宿主状态只留在宿主 Map 里，沙箱侧只拿到数字句柄
    const hashStates = new Map<number, any>();
    let nextHashId = 1;
    const registerHash = (hash: any) => {
        const id = nextHashId++;
        hashStates.set(id, hash);
        return id;
    };
    const takeHash = (id: number) => {
        const hash = hashStates.get(id);
        if (!hash) throw new Error('哈希对象已失效（createHash/createHmac 的结果只能 digest 一次）');
        return hash;
    };

    const bridge = {
        log: (text: string) => { logs.push(String(text)); },
        hash: (algorithm: string, data: unknown, encoding?: string) =>
            cryptoHash(String(algorithm), data, normalizeDigestEncoding(encoding)),
        hmac: (algorithm: string, key: string, data: unknown, encoding?: string) =>
            cryptoHmac(String(algorithm), String(key), data, normalizeDigestEncoding(encoding)),
        hashCreate: (algorithm: string) => registerHash(createHash(String(algorithm))),
        hashUpdate: (id: number, data: unknown, encoding?: string) => {
            takeHash(id).update(toHashInput(data), normalizeBufferEncoding(encoding));
        },
        hashDigest: (id: number, encoding?: string) => {
            const hash = takeHash(id);
            hashStates.delete(id);
            return hash.digest(normalizeDigestEncoding(encoding));
        },
        hmacCreate: (algorithm: string, key: string) => registerHash(createHmac(String(algorithm), String(key))),
        hmacUpdate: (id: number, data: unknown, encoding?: string) => {
            takeHash(id).update(toHashInput(data), normalizeBufferEncoding(encoding));
        },
        hmacDigest: (id: number, encoding?: string) => {
            const hash = takeHash(id);
            hashStates.delete(id);
            return hash.digest(normalizeDigestEncoding(encoding));
        },
        randomBytes: (size: number) =>
            randomBytes(Math.min(65536, Math.max(0, Math.floor(Number(size) || 0)))).toString('base64'),
        randomUUID: () => randomUUID(),
        bufferFrom: (value: unknown, encoding?: string, isWrapper?: boolean) => {
            if (isWrapper && typeof value === 'string') return value;
            if (typeof value === 'string') return Buffer.from(value, normalizeBufferEncoding(encoding)).toString('base64');
            if (Array.isArray(value) || ArrayBuffer.isView(value as any)) {
                return Buffer.from(value as any).toString('base64');
            }
            return Buffer.from(value === undefined || value === null ? '' : String(value), 'utf8').toString('base64');
        },
        bufferToString: (base64: string, encoding?: string) =>
            Buffer.from(String(base64), 'base64').toString(normalizeBufferEncoding(encoding) || 'utf8'),
        bufferLength: (base64: string) => Buffer.from(String(base64), 'base64').length,
        bufferToJson: (base64: string) =>
            safeJsonString({ type: 'Buffer', data: Array.from(Buffer.from(String(base64), 'base64')) }),
        bufferByteLength: (value: unknown, encoding?: string, isWrapper?: boolean) => {
            if (isWrapper && typeof value === 'string') return Buffer.from(value, 'base64').length;
            if (typeof value === 'string') return Buffer.byteLength(value, normalizeBufferEncoding(encoding));
            if (Array.isArray(value) || ArrayBuffer.isView(value as any)) return (value as any).length ?? 0;
            return Buffer.byteLength(value === undefined || value === null ? '' : String(value), 'utf8');
        },
        base64Encode: (text: string) => Buffer.from(String(text), 'binary').toString('base64'),
        base64Decode: (text: string) => Buffer.from(String(text), 'base64').toString('binary'),
        unsupportedModule: (name: string) => buildUnsupportedModuleMessage(String(name)),
        mathEvaluate: (expression: string, varsJson: string) => {
            let extra: Record<string, unknown> = {};
            if (varsJson && varsJson !== 'null') {
                try {
                    extra = JSON.parse(varsJson);
                } catch {
                    extra = {};
                }
            }
            return safeJsonString(math.evaluate(String(expression), { ...variables, ...extra }));
        },
        mathUnit: (value: number, unitName: string) => {
            try {
                const unit = math.unit(Number(value), String(unitName));
                return safeJsonString({
                    value: unit.toNumber(String(unitName)),
                    unit: String(unitName),
                    text: unit.toString(),
                });
            } catch {
                return 'null';
            }
        },
        mathConvert: (value: number, from: string, to: string) =>
            math.unit(Number(value), String(from)).toNumber(String(to)),
    };

    // 变量先 JSON 深拷贝：宿主对象/函数/原型链不会进入 sandbox
    let varsJson = '{}';
    try {
        varsJson = JSON.stringify(variables ?? {});
    } catch {
        varsJson = '{}';
    }

    const install = vm.runInContext(SANDBOX_BOOTSTRAP, context) as (varsJson: string, bridge: unknown) => void;
    install(varsJson, bridge);
    return context;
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
/**
 * 沙箱越狱语法守卫（纵深防御）。
 *
 * 沙箱已按根因整改（空上下文 + 关闭字符串代码生成 + 宿主能力经闭包桥接），
 * 本守卫作为纵深防御保留：拒绝 `.constructor`/`__proto__`/`globalThis` 等
 * 明显越权入口语法，正常计算脚本不会用到它们。
 */
const SANDBOX_ESCAPE_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
    { label: '.constructor', pattern: /\.\s*constructor\b/ },
    { label: '__proto__', pattern: /__proto__/ },
    { label: '.prototype', pattern: /\.\s*prototype\b/ },
    { label: 'globalThis', pattern: /\bglobalThis\b/ },
    // 只拦属性访问（process.env/x），允许 `typeof process` 这类安全探测。
    { label: 'process', pattern: /\bprocess\s*[.[]/ },
    { label: 'eval()', pattern: /\beval\s*\(/ },
    { label: 'Function()', pattern: /\bFunction\s*\(/ },
];

function findSandboxEscape(script: string): string | null {
    for (const { label, pattern } of SANDBOX_ESCAPE_PATTERNS) {
        if (pattern.test(script)) return label;
    }
    return null;
}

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
    description: `精确数学/数据处理：结论中的任何数值都必须先用本工具算出，禁止心算或估算；覆盖算术、百分比、统计、单位/进制/日期/字符串。
单行表达式走 mathjs；多行或含 JS 语法走纯 JS 沙箱（每次调用独立无状态，无 process/fs/联网）。已内置全局 crypto（crypto.hash/hmac/createHash）、Buffer、math；需要 Node 模块或文件/命令时改用 run_powershell_command。`,

    parameters: {
        type: 'object',
        properties: {
            expression: {
                type: 'string',
                description:
                    '单行数学表达式，或一次性完整 JS 脚本（无跨调用状态；哈希用 crypto.hash("sha256", data)，无需 require）',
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
                assertAffordableMathExpression(expression, variables);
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
                if (e instanceof MathCostError) {
                    // 规模预检拒绝：不是语法/求值错误，直接返回预检原因
                    return {
                        error: e.message,
                        status: 'error',
                        mode: 'math-expression',
                        metadata: { formula: expression, vars: Object.keys(variables) },
                    };
                }
                const normalized = stripThousandsSeparators(expression);
if (normalized.changed) {
                    try {
                        assertAffordableMathExpression(normalized.text, variables);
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
        const escapeAttempt = findSandboxEscape(expression);
        if (escapeAttempt) {
            return {
                error: `脚本包含沙箱禁止的语法 "${escapeAttempt}"：calculate 只做纯计算，不允许访问 constructor/prototype/globalThis/process 等可越权入口。`,
                status: 'error',
                mode: 'javascript',
            };
        }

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
                    hint = buildNoValueHint(expression);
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
