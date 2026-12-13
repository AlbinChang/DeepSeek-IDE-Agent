import { describe, expect, it } from 'vitest';
import { CalculatorTool } from './CalculatorTool.js';

// ═══════════════════════════════════════════════════════════
// 辅助：提取 execute 返回的 result 值
// ═══════════════════════════════════════════════════════════
async function calc(expression: string, variables?: Record<string, any>, timeout?: number) {
    return CalculatorTool.execute({ expression, variables: variables || {}, timeout });
}

// ═══════════════════════════════════════════════════════════
// 模式一：数学表达式模式（向后兼容）
// ═══════════════════════════════════════════════════════════
describe('calculate — 数学表达式模式', () => {
    it('基础四则运算', async () => {
        const r = await calc('1024 * 1024 / 20');
        expect(r.status).toBe('success');
        expect(r.mode).toBe('math-expression');
        expect(r.result).toBeCloseTo(52428.8, 1);
    });

    it('三角函数', async () => {
        const r = await calc('sin(45 deg) * 2');
        expect(r.status).toBe('success');
        expect(r.mode).toBe('math-expression');
        expect(r.result).toBeCloseTo(Math.SQRT2, 4);
    });

    it('带变量的表达式', async () => {
        const r = await calc('price * quantity * (1 - discount)', {
            price: 100,
            quantity: 5,
            discount: 0.1,
        });
        expect(r.status).toBe('success');
        expect(r.result).toBe(450);
        expect(r.metadata?.vars).toEqual(['price', 'quantity', 'discount']);
    });

    it('单位转换', async () => {
        const r = await calc('5 km to mile');
        expect(r.status).toBe('success');
        // mathjs 返回 Unit 对象，其数值 ≈ 3.10686
        expect(r.result?.toNumber?.('mile') ?? Number(r.result)).toBeCloseTo(3.10686, 3);
    });

    it('幂与开方', async () => {
        const r = await calc('sqrt(3^2 + 4^2)');
        expect(r.status).toBe('success');
        expect(r.result).toBe(5);
    });

    it('空表达式', async () => {
        const r = await calc('');
        expect(r.status).toBe('success');
        expect(r.result).toBeUndefined();
    });

    it('非法数学表达式', async () => {
        const r = await calc('1 / 0 + nonsense');
        expect(r.status).toBe('error');
        expect(r.error).toContain('数学表达式求值失败');
        expect(r.error).toContain('千分位');
    });

    it('千分位逗号在求值失败后自动去除', async () => {
        const r = await calc('37,637-37,579');
        expect(r.status).toBe('success');
        expect(r.result).toBe(58);
        expect(r.hint).toContain('37637-37579');
    });

    it('多参数函数里的逗号不受千分位处理影响', async () => {
        const r = await calc('max(1,234)');
        expect(r.status).toBe('success');
        expect(r.result).toBe(234);
        expect(r.hint).toBeUndefined();
    });
});

// ═══════════════════════════════════════════════════════════
// 模式二：JS 脚本模式
// ═══════════════════════════════════════════════════════════
describe('calculate — JS 脚本模式', () => {
    it('单行表达式（带 return）', async () => {
        const r = await calc('return 2 + 3 * 4');
        expect(r.status).toBe('success');
        expect(r.mode).toBe('js-script');
        expect(r.result).toBe(14);
    });

    it('多行脚本 — 变量声明 + 循环 + 累加', async () => {
        const r = await calc(`
let total = 0;
for (let i = 1; i <= 10; i++) {
    total += i * i;
}
return total;
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBe(385); // 1²+2²+...+10²
    });

    it('尾表达式作为返回值（无显式 return）', async () => {
        // 无顶层 return 时，vm 返回最后一条语句的 completion value
        // 但 const 声明的 completion value 是 undefined
        // 所以需要显式 return 或用表达式结尾
        const r = await calc(`
let a = 10;
let b = 20;
a + b
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBe(30);
    });

    it('使用注入变量处理数组', async () => {
        const r = await calc(
            'return items.filter(x => x > threshold).length',
            { items: [1, 5, 10, 3, 8, 12], threshold: 5 },
        );
        expect(r.status).toBe('success');
        expect(r.result).toBe(3); // 10, 8, 12
    });

    it('使用注入变量进行对象变换', async () => {
        const r = await calc(
            'return Object.entries(data).map(([k, v]) => ({ key: k, doubled: v * 2 }))',
            { data: { a: 1, b: 2, c: 3 } },
        );
        expect(r.status).toBe('success');
        expect(r.result).toEqual([
            { key: 'a', doubled: 2 },
            { key: 'b', doubled: 4 },
            { key: 'c', doubled: 6 },
        ]);
    });

    it('字符串处理 — 正则匹配计数', async () => {
        const r = await calc(
            'return (text.match(/TODO/g) || []).length',
            { text: '# TODO: fix bug\n// TODO: refactor\n// DONE: test\n/* TODO: optimize */' },
        );
        expect(r.status).toBe('success');
        expect(r.result).toBe(3);
    });

    it('日期运算', async () => {
        const r = await calc(`
const d1 = new Date('2026-06-15');
const d2 = new Date('2026-05-31');
return Math.ceil((d1 - d2) / (1000 * 60 * 60 * 24));
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBe(15); // 6月15日 - 5月31日 = 15天
    });

    it('条件逻辑', async () => {
        const r = await calc(`
const score = 85;
if (score >= 90) return 'A';
if (score >= 80) return 'B';
if (score >= 70) return 'C';
return 'D';
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBe('B');
    });

    it('数组 reduce 统计', async () => {
        const r = await calc(
            'return values.reduce((a, b) => a + b, 0) / values.length',
            { values: [10, 20, 30, 40, 50] },
        );
        expect(r.status).toBe('success');
        expect(r.result).toBe(30);
    });

    it('Map 操作', async () => {
        const r = await calc(`
const m = new Map();
items.forEach((item, idx) => m.set(item, idx));
return [...m.entries()];
        `.trim(), { items: ['a', 'b', 'c'] });
        expect(r.status).toBe('success');
        expect(r.result).toEqual([['a', 0], ['b', 1], ['c', 2]]);
    });

    it('math.evaluate 高精度计算', async () => {
        const r = await calc('return math.evaluate("sin(30 deg)")');
        expect(r.status).toBe('success');
        expect(r.result).toBeCloseTo(0.5, 4);
    });

    it('math.unit 单位转换', async () => {
        const r = await calc(`
const u = math.unit(100, "cm");
return u.to("inch").value;
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBeCloseTo(39.3701, 2);
    });

    it('console.log 捕获', async () => {
        const r = await calc(`
console.log("step 1: start");
const x = items.reduce((a, b) => a + b, 0);
console.log("step 2: sum =", x);
return x;
        `.trim(), { items: [1, 2, 3] });
        expect(r.status).toBe('success');
        expect(r.result).toBe(6);
        expect(r.logs).toBeDefined();
        expect(r.logs!.length).toBeGreaterThanOrEqual(2);
        expect(r.logs![0]).toContain('step 1: start');
    });

    it('语法错误 — 缺少闭合括号', async () => {
        const r = await calc('return items.filter(x => x > 5');
        expect(r.status).toBe('error');
        expect(r.mode).toBe('js-script');
        expect(r.error).toContain('脚本执行失败');
    });

    it('引用未定义变量', async () => {
        const r = await calc('return undefinedVar + 1');
        expect(r.status).toBe('error');
    });

    it('超时保护', async () => {
        // 死循环应被超时机制终止
        const r = await calc(
            'while(true) {}',
            {},
            500, // 500ms 超时
        );
        expect(r.status).toBe('error');
        expect(r.error).toContain('超时');
    });
});

// ═══════════════════════════════════════════════════════════
// 模式自动检测
// ═══════════════════════════════════════════════════════════
describe('calculate — 模式自动检测', () => {
    it('单行纯数学 → 数学模式', async () => {
        const r = await calc('3.14 * 2');
        expect(r.mode).toBe('math-expression');
    });

    it('包含 return → 脚本模式', async () => {
        const r = await calc('return 42');
        expect(r.mode).toBe('js-script');
    });

    it('包含分号 → 脚本模式', async () => {
        const r = await calc('let x = 5; x * 2');
        expect(r.mode).toBe('js-script');
    });

    it('包含大括号 → 脚本模式', async () => {
        // 单行块里的 return 不在行首，旧实现会直接执行并抛 Illegal return statement
        const r = await calc('if (true) { return 1; }');
        expect(r.mode).toBe('js-script');
        expect(r.status).toBe('success');
    });

    it('多行 → 脚本模式', async () => {
        const r = await calc('const a = 1;\nconst b = 2;\na + b');
        expect(r.mode).toBe('js-script');
    });

    it('包含 for 关键字 → 脚本模式', async () => {
        const r = await calc('for (let i=0;i<3;i++) { } return 1');
        expect(r.mode).toBe('js-script');
    });

    it('包含 const 关键字 → 脚本模式', async () => {
        const r = await calc('const x = 42; return x');
        expect(r.mode).toBe('js-script');
    });

    it('单行 JS 方法调用 → 脚本模式（mathjs 不支持 .join 等）', async () => {
        const r = await calc("[317+2*15.5, 333+2*15.5].join(' , ')");
        expect(r.mode).toBe('js-script');
        expect(r.status).toBe('success');
        expect(r.result).toBe('348 , 364');
    });

    it('单行 require → 脚本模式，不再落到 mathjs 的数学报错', async () => {
        const r = await calc("require('crypto').createHash('md5').update('a').digest('hex')");
        expect(r.mode).toBe('js-script');
        expect(r.status).toBe('success');
        expect(r.result).toBe('0cc175b9c0f1b6a831c399e269772661');
    });

    it('单行 crypto.hash → 脚本模式，不再落到 mathjs 的数学报错', async () => {
        const r = await calc("crypto.hash('sha256', 'abc')");
        expect(r.mode).toBe('js-script');
        expect(r.status).toBe('success');
        expect(r.result).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });

    it('单行 Math.* → 脚本模式，不再落到 mathjs 的数学报错', async () => {
        const r = await calc('Math.PI * 2');
        expect(r.mode).toBe('js-script');
        expect(r.status).toBe('success');
        expect(r.result).toBeCloseTo(Math.PI * 2, 6);
    });
});

// ═══════════════════════════════════════════════════════════
// 返回值捕获（真实日志回归）
// ═══════════════════════════════════════════════════════════
describe('calculate — 返回值捕获', () => {
    it('IIFE 内部的 return 不被当成顶层 return，值不丢', async () => {
        const r = await calc('(() => {\n  const a = 1;\n  return { sum: a + 1 };\n})()');
        expect(r.status).toBe('success');
        expect(r.result).toEqual({ sum: 2 });
    });

    it('箭头函数表达式（而非调用）内含 return → 不误判为顶层', async () => {
        const r = await calc('() => {\n  const lum = (hex) => 0.5;\n  return { v: lum("#64748B") };\n}');
        expect(r.status).toBe('success');
        // 箭头函数本身是尾表达式，返回值就是该函数
        expect(r.type).toBe('function');
    });

    it('箭头函数表达式作为尾表达式 → completion value', async () => {
        const r = await calc('(() => {\n  return 7 * 6;\n})()');
        expect(r.status).toBe('success');
        expect(r.result).toBe(42);
    });

    it('顶层 return 在单行且前面还有语句时不丢值', async () => {
        const r = await calc('const a=[18,11,11]; console.log(a.reduce((x,y)=>x+y,0)); return { sum: a.reduce((x,y)=>x+y,0) };');
        expect(r.status).toBe('success');
        expect(r.result).toEqual({ sum: 40 });
    });

    it('只有 console.log 没有 return → success，日志作为结果', async () => {
        const r = await calc("console.log('a', 1);\nconsole.log('b', 2);");
        expect(r.status).toBe('success');
        expect(r.result).toContain('a 1');
        expect(r.result).toContain('b 2');
        expect(r.logs!.length).toBe(2);
    });

    it('log() 别名可用', async () => {
        const r = await calc("log('sum =', 1 + 2);");
        expect(r.status).toBe('success');
        expect(r.result).toBe('sum = 3');
    });
});

// ═══════════════════════════════════════════════════════════
// 内置 crypto / Buffer（真实日志：require('crypto') 失败）
// ═══════════════════════════════════════════════════════════
describe('calculate — 内置 crypto / Buffer', () => {
    it('crypto.hash 计算 sha256', async () => {
        const r = await calc("return crypto.hash('sha256', 'abc')");
        expect(r.status).toBe('success');
        expect(r.result).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });

    it("require('crypto') + createHash 计算 md5", async () => {
        const r = await calc(
            "const crypto = require('crypto'); return crypto.createHash('md5').update('abc').digest('hex')",
        );
        expect(r.status).toBe('success');
        expect(r.result).toBe('900150983cd24fb0d6963f7d28e17f72');
    });

    it('crypto.hmac 计算 HMAC-SHA256', async () => {
        // RFC 4231 Test Case 1
        const r = await calc(
            "return crypto.hmac('sha256', 'key', 'The quick brown fox jumps over the lazy dog')",
        );
        expect(r.status).toBe('success');
        expect(r.result).toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
    });

    it('Buffer 编解码 base64', async () => {
        const r = await calc("return Buffer.from('中文').toString('base64')");
        expect(r.status).toBe('success');
        expect(r.result).toBe('5Lit5paH');
    });

    it('跨调用共享的内置 crypto 不可被篡改', async () => {
        const mutate = await calc("crypto.hash = null; return 'mutated'");
        expect(mutate.status).toBe('success');
        const r = await calc("return crypto.hash('sha256', 'abc')");
        expect(r.status).toBe('success');
        expect(r.result).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });

    it('只声明 crypto 不返回 → no_value，并提示不跨调用保留', async () => {
        const r = await calc("const crypto = require('crypto')");
        expect(r.status).toBe('no_value');
        expect(r.hint).toContain('独立沙箱');
        expect(r.hint).toContain('不会保留');
        expect(r.hint).toContain('crypto');
    });
});

// ═══════════════════════════════════════════════════════════
// 安全隔离
// ═══════════════════════════════════════════════════════════
describe('calculate — 安全隔离', () => {
    it('require 只放行 crypto，不提供 fs 等模块', async () => {
        const ok = await calc("return typeof require('crypto').createHash");
        expect(ok.status).toBe('success');
        expect(ok.result).toBe('function');

        const blocked = await calc("return require('fs')");
        expect(blocked.status).toBe('error');
        expect(blocked.error).toContain('fs');
    });

it('process 不可用', async () => {
        const r = await calc('return typeof process');
        expect(r.status).toBe('success');
        expect(r.result).toBe('undefined');
    });

    it('拒绝通过 constructor 链取宿主 process', async () => {
        const viaJson = await calc("return JSON.stringify.constructor('return process')()");
        expect(viaJson.status).toBe('error');
        expect(viaJson.error).toContain('constructor');

        const viaLog = await calc("return log.constructor('return process')()");
        expect(viaLog.status).toBe('error');
        expect(viaLog.error).toContain('constructor');
    });

    it('拼接字符串绕过语法守卫时，仍被 vm 关闭的字符串代码生成拦住', async () => {
        // 语法守卫只匹配字面量 `.constructor`；这里改用 ['constr'+'uctor'] 绕开守卫，
        // 由根因整改（空上下文 + codeGeneration.strings=false）兜住。
        const built = await calc("return ({})['constr' + 'uctor']['constr' + 'uctor']('return typeof process')()");
        expect(built.status).toBe('error');
        expect(String(built.error)).toMatch(/code generation|EvalError|disallowed/i);
    });

    it('沙箱内捕获的异常来自沙箱 realm，借它的 constructor 也无法执行代码', async () => {
        // 用拼接写法绕开语法守卫，验证真正兜住的是 realm 隔离 + 关闭代码生成
        const errorType = await calc("try { require('fs') } catch (error) { return typeof error['constr' + 'uctor']['constr' + 'uctor'] }");
        expect(errorType.status).toBe('success');
        expect(errorType.result).toBe('function');

        const rebound = await calc(
            "try { require('fs') } catch (error) { return error['constr' + 'uctor']['constr' + 'uctor']('return typeof process')() }",
        );
        expect(rebound.status).toBe('error');
        expect(String(rebound.error)).toMatch(/code generation|EvalError|disallowed/i);
    });

    it('Buffer 包装对象可直接喂给 createHash（跨 realm 字节不失真）', async () => {
        const r = await calc("return crypto.createHash('md5').update(Buffer.from('abc')).digest('hex')");
        expect(r.status).toBe('success');
        expect(r.result).toBe('900150983cd24fb0d6963f7d28e17f72');
    });

    it('math.unit 的 to()/toNumber() 在根因整改后仍可用', async () => {
        const r = await calc('const u = math.unit(100, "cm"); return { m: u.to("m").value, cm: u.toNumber("cm") };');
        expect(r.status).toBe('success');
        expect(r.result.m).toBeCloseTo(1, 6);
        expect(r.result.cm).toBeCloseTo(100, 6);
    });

    it('fs 不可用', async () => {
        const r = await calc('return typeof fs');
        expect(r.status).toBe('success');
        expect(r.result).toBe('undefined');
    });

    it('setTimeout 不可用', async () => {
        const r = await calc('return typeof setTimeout');
        expect(r.status).toBe('success');
        expect(r.result).toBe('undefined');
    });

    it('Math 可用', async () => {
        const r = await calc('return Math.PI');
        expect(r.status).toBe('success');
        expect(r.result).toBeCloseTo(3.14159, 4);
    });

    it('JSON 可用', async () => {
        const r = await calc('return JSON.stringify({ a: 1 })');
        expect(r.status).toBe('success');
        expect(r.result).toBe('{"a":1}');
    });
});

// ═══════════════════════════════════════════════════════════
// 函数声明自动调用 & 无返回值提示
// ═══════════════════════════════════════════════════════════
describe('calculate — 函数声明自动调用与提示', () => {
    it('无参函数声明 → 自动调用并返回结果', async () => {
        const r = await calc(`
function computeAnswer() {
    const a = 20;
    const b = 22;
    return a + b;
}
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBe(42);
        expect(r.logs).toBeDefined();
        expect(r.logs!.some((l: string) => l.includes('自动调用无参函数 computeAnswer()'))).toBe(true);
    });

    it('多个无参函数 → 最后一个的返回值作为结果', async () => {
        const r = await calc(`
function first() { return 1; }
function second() { return 2; }
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBe(2);
    });

    it('带参函数 → 不自动调用，返回 no_value + hint', async () => {
        const r = await calc(`
function srgbToLinear(v) {
    v = v / 255;
    return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1/2.4) - 0.055;
}
        `.trim());
        expect(r.status).toBe('no_value');
        expect(r.result).toBeUndefined();
        expect(r.hint).toBeDefined();
        expect(r.hint).toContain('srgbToLinear');
        expect(r.hint).toContain('return srgbToLinear');
    });

    it('带参函数 + 显式调用 → 正常返回结果（不受自动调用影响）', async () => {
        const r = await calc(`
function double(x) { return x * 2; }
return double(21);
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBe(42);
    });

    it('函数声明 + 尾表达式调用 → vm completion value', async () => {
        const r = await calc(`
function triple(x) { return x * 3; }
triple(7)
        `.trim());
        expect(r.status).toBe('success');
        expect(r.result).toBe(21);
    });

    it('纯声明无函数 → 返回 no_value + 通用提示', async () => {
        const r = await calc('const a = 1; let b = 2;');
        expect(r.status).toBe('no_value');
        expect(r.result).toBeUndefined();
        expect(r.hint).toContain('return');
        expect(r.hint).toContain('表达式');
    });

    it('无参函数内部抛错 → 记录日志但不影响状态', async () => {
        const r = await calc(`
function badFunc() { throw new Error('oops'); }
function goodFunc() { return 'ok'; }
        `.trim());
        // badFunc 自动调用失败，goodFunc 自动调用成功
        expect(r.status).toBe('success');
        expect(r.result).toBe('ok');
        expect(r.logs).toBeDefined();
        expect(r.logs!.some((l: string) => l.includes('badFunc() 失败'))).toBe(true);
    });
});

describe('calculate — 沙箱限制的报错引导', () => {
    it('require 非 crypto 模块时指向 read_file / run_powershell_command', async () => {
        // 真实日志：agent 把 calculate 当 Node REPL，写 require('fs') 读文件
        const r = await calc("const fs = require('fs'); return fs.readFileSync('a.txt', 'utf8');");
        expect(r.status).toBe('error');
        expect(r.error).toContain('fs');
        expect(r.error).toContain('read_file');
        expect(r.error).toContain('run_powershell_command');
        expect(r.error).not.toContain('require is not defined');
    });

    it('顶层 await / import 报错时给 .mjs 落盘路径', async () => {
        const r = await calc("const m = await import('node:fs'); return 1;");
        expect(r.status).toBe('error');
        expect(r.error).toContain('.mjs');
        expect(r.error).toContain('run_powershell_command');
    });

it('普通运行时错误不附加沙箱说明', async () => {
        const r = await calc('throw new Error("boom");');
        expect(r.status).toBe('error');
        expect(r.error).toContain('boom');
        expect(r.error).not.toContain('沙箱');
    });
});

// ═══════════════════════════════════════════════════════════
// 表达式规模预检：math.evaluate 在宿主同步执行不可中断，
// 2^1e9 这类输入会卡死事件循环，必须在求值前拒绝。
// ═══════════════════════════════════════════════════════════
describe('calculate — 表达式规模预检', () => {
    it('拒绝超大指数并在毫秒级返回（不阻塞事件循环）', async () => {
        const started = Date.now();
        const r = await calc('2^100000000');
        expect(r.status).toBe('error');
        expect(r.error).toContain('规模过大');
        expect(Date.now() - started).toBeLessThan(500);
    });

    it('拒绝估算超限（位数）的结果', async () => {
        const r = await calc('10^6000');
        expect(r.status).toBe('error');
        expect(r.error).toContain('规模过大');
    });

    it('变量驱动的超大指数同样被拦截', async () => {
        const r = await calc('2^n', { n: 1e9 });
        expect(r.status).toBe('error');
        expect(r.error).toContain('规模过大');
    });

    it('拒绝超大阶乘', async () => {
        const r = await calc('5000!');
        expect(r.status).toBe('error');
        expect(r.error).toContain('规模过大');
    });

    it('正常规模表达式不受影响', async () => {
        const r = await calc('2^10');
        expect(r.status).toBe('success');
        expect(r.result).toBe(1024);
    });
});
