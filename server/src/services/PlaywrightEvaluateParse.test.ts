import { describe, expect, it } from 'vitest';

import { parseEvaluateJsonValue } from '@/services/BrowserMcpAdapter.js';

/**
 * 第 55 轮：`browser_evaluate` 返回值解析。
 *
 * 缺陷来源（真实 Chrome + @playwright/mcp 0.0.75 实测）：MCP 在 `### Result` 的 JSON **之后**
 * 追加 `### Ran Playwright code` 段落，并把我们传入的脚本原文带回 —— 脚本里满是花括号与方括号。
 * 旧实现用 `lastIndexOf('}')` 取结束边界，实测把边界从真实结束位 483 一路吃到 2051，
 * `JSON.parse` 抛 "Unexpected non-whitespace character after JSON"，方法静默返回 null。
 * 桩用例返回裸 JSON（无尾随段落），因此 formRemember / formRecall 的解析失效在测试里长期不可见。
 * 下面第一条用例的文本形状即探针抓到的真实返回结构。
 */

const PAYLOAD = {
    changed: true,
    elapsedMs: 358,
    headers: ['申请编号', '客户名称', '金额', '状态'],
    rowCount: 5,
    rows: [['A-1006', '己公司', '45000', '待审批']],
};

/** 真实 MCP 返回：Result JSON 后面跟着回显脚本的代码块（含大量花括号） */
const REAL_SHAPE = '### Result\n'
    + JSON.stringify(PAYLOAD, null, 2)
    + '\n### Ran Playwright code\n```js\n'
    + "await page.evaluate('(waitForMs) => { const t = () => { if (x) { return { ok: 1 } } }; return new Promise((resolve) => { resolve(1) }) }');\n"
    + '```\n';

describe('parseEvaluateJsonValue（第 55 轮：真实 MCP 返回形态）', () => {
    it('尾随代码块含花括号时仍能取到 Result JSON（旧 lastIndexOf 法在此必然失败）', () => {
        const parsed = parseEvaluateJsonValue<typeof PAYLOAD>(REAL_SHAPE);
        expect(parsed).not.toBeNull();
        expect(parsed?.changed).toBe(true);
        expect(parsed?.elapsedMs).toBe(358);
        expect(parsed?.headers).toEqual(['申请编号', '客户名称', '金额', '状态']);
        expect(parsed?.rows).toEqual([['A-1006', '己公司', '45000', '待审批']]);
    });

    it('反向锁：旧取边界方式对同一真实文本拿不到 JSON', () => {
        // 复现缺陷本身，防止将来有人把配平扫描"优化"回 lastIndexOf
        const trimmed = REAL_SHAPE.trim();
        const start = trimmed.indexOf('{');
        const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
        let naiveOk = true;
        try {
            JSON.parse(trimmed.slice(start, end + 1));
        } catch {
            naiveOk = false;
        }
        expect(naiveOk).toBe(false);
        expect(end).toBeGreaterThan(trimmed.indexOf('### Ran Playwright code'));
    });

    it('兼容裸 JSON 与只有 Result 段的旧形态（桩与历史用例不回归）', () => {
        expect(parseEvaluateJsonValue<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
        expect(parseEvaluateJsonValue<{ a: number }>('### Result\n{"a":1}\n')).toEqual({ a: 1 });
    });

    it('字符串字面量内的括号与转义不参与配平', () => {
        const src = '### Result\n'
            + JSON.stringify({ amount: '1,200{元}', note: 'he said "a]b"', path: 'C:\\tmp\\a{b' })
            + '\n### Ran Playwright code\n```js\n})();\n```\n';
        const parsed = parseEvaluateJsonValue<{ amount: string; note: string; path: string }>(src);
        expect(parsed?.amount).toBe('1,200{元}');
        expect(parsed?.note).toBe('he said "a]b"');
        expect(parsed?.path).toBe('C:\\tmp\\a{b');
    });

    it('顶层数组（表格取数常见形态）同样可解析', () => {
        const src = '### Result\n[["A","B"],["C","D"]]\n### Ran Playwright code\n```js\nconst arr = [1,2];\n```\n';
        expect(parseEvaluateJsonValue<string[][]>(src)).toEqual([['A', 'B'], ['C', 'D']]);
    });

    it('首个候选不是合法 JSON 时继续找下一个起点', () => {
        const src = '### Result (debug{ in marker)\n' + JSON.stringify({ href: 'https://x.test/a' }) + '\n```\n}';
        expect(parseEvaluateJsonValue<{ href: string }>(src)).toEqual({ href: 'https://x.test/a' });
    });

    it('无 JSON / 永不闭合 / 空文本都安全返回 null，不抛不挂', () => {
        expect(parseEvaluateJsonValue('### Result\nno json here')).toBeNull();
        expect(parseEvaluateJsonValue('')).toBeNull();
        expect(parseEvaluateJsonValue('### Ran Playwright code\n```js\nconst o = { a: 1;\n```')).toBeNull();
        expect(parseEvaluateJsonValue('{'.repeat(5000))).toBeNull();
    });
});
