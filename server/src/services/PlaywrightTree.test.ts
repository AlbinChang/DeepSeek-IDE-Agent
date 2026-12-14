import { describe, expect, it } from 'vitest';

import {
    buildCascadeScript,
    buildTreeExpandScript,
    describeCascadeFailure,
    DEFAULT_CASCADE_DEADLINE_MS,
    DEFAULT_CASCADE_MAX_LEVELS,
    DEFAULT_TREE_DEADLINE_MS,
    DEFAULT_TREE_MAX_CLICKS,
    formatCascadeSummary,
    formatTreeSummary,
    FRAME_CHAIN_DEPTH_LIMIT,
    MAX_CASCADE_MAX_LEVELS,
    MAX_TREE_DEADLINE_MS,
    MAX_TREE_NODES_HARD,
    MAX_TREE_NODES_INLINE,
    MAX_TREE_ROUNDS,
    normalizeCascadePlan,
    normalizeTreePlan,
    normalizeTreeResult,
    resolveCascadeEvaluateTimeout,
    resolveTreeEvaluateTimeout,
} from '@/services/PlaywrightTree.js';

/**
 * 第 60 轮：机构树 / 多条件关联选择编排的纯函数层。
 *
 * 这里最关键的一条锁是**生成的浏览器端脚本必须语法合法**：模板串里嵌套正则与引号，
 * 历史上多次因反斜杠被工具链塌掉而产出「typecheck 通过、下发到浏览器必报
 * SyntaxError」的脚本（第 52/55 轮真实踩过），因此每个用例都 `new Function` 解析一遍。
 */
describe('normalizeTreePlan 入参归一（第 60 轮）', () => {
    it('缺省值与钳制区间', () => {
        const plan = normalizeTreePlan({});
        expect(plan.select).toBe('none');
        expect(plan.leafOnly).toBe(false);
        expect(plan.maxNodes).toBeLessThanOrEqual(MAX_TREE_NODES_HARD);
        expect(plan.maxRounds).toBe(MAX_TREE_ROUNDS);
        expect(plan.deadlineMs).toBe(DEFAULT_TREE_DEADLINE_MS);
        expect(plan.frameChain).toEqual([]);
        expect(plan.frameChainError).toBe(false);

        // 越界钳到区间而不是报错（模型写错一个数字不该整次失败）
        expect(normalizeTreePlan({ maxNodes: 9_999_999 }).maxNodes).toBe(MAX_TREE_NODES_HARD);
        expect(normalizeTreePlan({ maxNodes: 0 }).maxNodes).toBe(1);
        expect(normalizeTreePlan({ maxRounds: 9999 }).maxRounds).toBe(MAX_TREE_ROUNDS);
        // 越界是「钳到边界」而不是「回退默认值」：-5 → 下限 1000
        expect(normalizeTreePlan({ deadlineMs: -5 }).deadlineMs).toBe(1000);
        expect(normalizeTreePlan({ roundWaitMs: '2500' }).roundWaitMs).toBe(2500);
        expect(normalizeTreePlan({ roundWaitMs: 'abc' }).roundWaitMs).toBeGreaterThan(0);
    });

    it('select 三态：check / click / none，并兼容旧布尔写法', () => {
        expect(normalizeTreePlan({ select: 'check' }).select).toBe('check');
        expect(normalizeTreePlan({ select: 'click' }).select).toBe('click');
        expect(normalizeTreePlan({ select: true }).select).toBe('click');
        expect(normalizeTreePlan({ select: false }).select).toBe('none');
        expect(normalizeTreePlan({ select: 'bogus' }).select).toBe('none');
    });

    it('targetText 接受 text 别名；frameSelector 接受 iframeSelector 别名', () => {
        expect(normalizeTreePlan({ text: ' 分部A ' }).targetText).toBe('分部A');
        expect(normalizeTreePlan({ targetText: '' }).targetText).toBeUndefined();
        expect(normalizeTreePlan({ iframeSelector: '#grid' }).frameChain).toEqual(['#grid']);
    });

    it('反向锁：下钻链段数越界只标错、绝不截断（截断会静默停在浅层取错树）', () => {
        const deep = Array.from({ length: FRAME_CHAIN_DEPTH_LIMIT + 1 }, (_, i) => `#f${i}`).join('>>');
        const plan = normalizeTreePlan({ frameSelector: deep });
        expect(plan.frameChainError).toBe(true);
        expect(plan.frameChain).toEqual([]);
        const ok = normalizeTreePlan({ frameSelector: '#a>>#b' });
        expect(ok.frameChainError).toBe(false);
        expect(ok.frameChain).toEqual(['#a', '#b']);
    });
});

describe('生成的浏览器端脚本可解析（第 60 轮）', () => {
    it('树脚本：默认入参与完整入参都能被 JS 解析', () => {
        for (const plan of [
            normalizeTreePlan({}),
            normalizeTreePlan({
                rootSelector: '#orgTree', nodeSelector: 'li.node', toggleSelector: '.tw',
                targetText: 'ZhiXingA', select: 'check', leafOnly: true,
                frameSelector: '#mid>>#inner', maxNodes: 50, roundWaitMs: 1200, maxRounds: 5, deadlineMs: 30_000,
            }),
        ]) {
            const src = buildTreeExpandScript(plan);
            expect(() => new Function(src)).not.toThrow();
        }
    });

    it('级联脚本：含 reportOptions 与空 frames 两种形态都能解析', () => {
        const withOpts = buildCascadeScript(normalizeCascadePlan({
            frames: [{ selectSelector: '#prov', option: 'JS' }, { selectSelector: '#city', option: 'Nanjing' }],
            reportOptions: true,
        }));
        expect(() => new Function(withOpts)).not.toThrow();
        expect(withOpts).toContain('options:');
        const empty = buildCascadeScript(normalizeCascadePlan({ frames: [] }));
        expect(() => new Function(empty)).not.toThrow();
        expect(empty).toContain('no-frames');
    });

    it('引号与反斜杠必须被转义进脚本，不得破坏语法（反向锁：裸拼接会截断字符串）', () => {
        const nasty = 'div[data-q="x"]\\\\y';
        const src = buildTreeExpandScript(normalizeTreePlan({ rootSelector: nasty, targetText: 'a\'b"c' }));
        expect(() => new Function(src)).not.toThrow();
        // 原样出现未转义的引号意味着字符串已被截断
        expect(src).toContain(JSON.stringify(nasty));
        expect(src).toContain(JSON.stringify('a\'b"c'));
    });

    it('frame 下钻链段编进脚本；无链时不生成循环（保持主帧路径最简）', () => {
        const withChain = buildTreeExpandScript(normalizeTreePlan({ frameSelector: '#a>>#b' }));
        expect(withChain).toContain('#a');
        expect(withChain).toContain('#b');
        expect(withChain).toContain('frameLevel');
        const plain = buildTreeExpandScript(normalizeTreePlan({}));
        expect(plain).toContain('const frameDepth = 0');
    });

    it('级联脚本按顺序带出每一级选择器与选项文本', () => {
        const src = buildCascadeScript(normalizeCascadePlan({
            frames: [
                { selectSelector: '#prov', option: 'JiangSu' },
                { selectSelector: '#city', option: 'Nanjing' },
                { selectSelector: '#branch', option: 'NJ-B1' },
            ],
        }));
        for (const token of ['#prov', 'JiangSu', '#city', 'Nanjing', '#branch', 'NJ-B1']) {
            expect(src).toContain(token);
        }
        expect(src.indexOf('"#prov"')).toBeLessThan(src.indexOf('"#city"'));
        expect(src.indexOf('"#city"')).toBeLessThan(src.indexOf('"#branch"'));
    });
});

describe('normalizeTreeResult 结果归并（第 60 轮）', () => {
    const plan = normalizeTreePlan({ targetText: 'ZhiXingA', maxNodes: 2 });

    it('补齐缺失字段，同名歧义计为 targetMatches', () => {
        const result = normalizeTreeResult({
            ok: true,
            nodes: [
                { path: 'ZongHang/FenHang01/ZhiXingA', text: 'ZhiXingA', state: 'unchecked' },
                { path: 'ZongHang/FenHang02/ZhiXingA', text: 'ZhiXingA' },
            ],
            nodeCount: 2,
            leafCount: 2,
            checkedCount: 0,
            clicks: 3,
            rounds: 2,
            // 浏览器端命中 2 个同名时把 targetFound 回成计数
            targetFound: 2,
            targetPath: 'ZongHang/FenHang01/ZhiXingA',
            targetState: 'checked',
            selected: true,
            actionVerified: true,
            frameDepth: 1,
            url: 'http://x/tree.html',
        }, plan);
        expect(result.nodes).toHaveLength(2);
        expect(result.nodes[1].state).toBe('unknown');
        expect(result.nodes[1].ancestors).toEqual([]);
        expect(result.targetMatches).toBe(2);
        expect(result.selected).toBe(true);
        expect(result.actionVerified).toBe(true);
        // 反向锁：inlineNodes 受 maxNodes 限制，不能把整棵树灌回上下文
        expect(result.inlineNodes).toHaveLength(2);
    });

    it('脏数据不影响归并（节点非对象、计数非数字）', () => {
        const result = normalizeTreeResult({
            ok: true, nodes: [null, 'x', { text: 'A' }], nodeCount: 'NaN', clicks: undefined,
        } as any, plan);
        expect(result.nodes).toHaveLength(1);
        // 第 61 轮口径校准：脏计数不能当成有效值，更不能「有节点却报 0 个」
        // （旧实现 nodeCount:'NaN' → 0，与清单自相矛盾，模型据此以为树是空的）
        expect(result.nodeCount).toBe(1);
        expect(result.discovered).toBe(1);
        expect(result.recorded).toBe(1);
        expect(result.clicks).toBe(0);
        expect(result.targetFound).toBe(false);
    });

    it('反向锁：缺 actionVerified 字段（旧脚本/未验证）一律按未生效处理', () => {
        const unverified = normalizeTreeResult({
            ok: true, nodes: [], selected: true, targetPath: 'a/b', targetFound: 1,
        } as any, plan);
        expect(unverified.selected).toBe(true);
        expect(unverified.actionVerified).toBe(false);
    });

    it('inlineNodes 超过 maxNodes 时截断', () => {
        const many = Array.from({ length: 5 }, (_, i) => ({ text: `N${i}`, path: `N${i}`, state: 'unknown' }));
        const result = normalizeTreeResult({ ok: true, nodes: many, nodeCount: 5 }, plan);
        expect(result.nodeCount).toBe(5);
        expect(result.inlineNodes).toHaveLength(2);
    });
});

describe('摘要与失败文案（第 60 轮）', () => {
    const plan = normalizeTreePlan({ targetText: 'ZhiXingA', maxNodes: 200 });

    it('成功摘要含统计、目标路径与耗时', () => {
        const text = formatTreeSummary({
            nodes: [], nodeCount: 6, leafCount: 3, checkedCount: 0, clicks: 3, rounds: 2,
            truncated: false, targetFound: true, targetMatches: 1,
            targetPath: 'ZongHang/FenHang01/ZhiXingA', targetState: 'checked',
            selected: true, actionVerified: true,
            frameDepth: 1, url: '', inlineNodes: [],
        }, plan, { elapsedMs: 1030 });
        expect(text).toContain('节点 6 个');
        expect(text).toContain('展开点击 3 次');
        expect(text).toContain('ZongHang/FenHang01/ZhiXingA');
        expect(text).toContain('已点击并确认页面有反应');
        expect(text).toContain('在子帧第 1 层取树');
    });

    /**
     * 第 60 轮 E1 真实浏览器实测：点击落在展开箭头上时页面毫无变化，
     * 但 selected 仍为 true。摘要必须否认「已选中」，否则模型带着未选中的机构继续提交。
     */
    it('点击已发出但未验证生效时，摘要不得写成已选中', () => {
        const text = formatTreeSummary({
            nodes: [], nodeCount: 6, leafCount: 3, checkedCount: 0, clicks: 3, rounds: 2,
            truncated: false, targetFound: true, targetMatches: 1, targetPath: 'a/b',
            targetState: null, selected: true, actionVerified: false,
            frameDepth: 0, url: '', inlineNodes: [],
        }, plan, { elapsedMs: 900 });
        expect(text).toContain('未确认生效');
        expect(text).not.toContain('已点击并确认');
    });

    it('未找到目标与截断都给出可执行处置', () => {
        const missing = formatTreeSummary({
            nodes: [], nodeCount: 1, leafCount: 0, checkedCount: 0, clicks: 0, rounds: 1,
            truncated: false, targetFound: false, targetMatches: 0, targetPath: null,
            targetState: null, selected: false, frameDepth: 0, url: '', inlineNodes: [],
        }, plan, { elapsedMs: 500 });
        expect(missing).toContain('未找到');
        const truncatedText = formatTreeSummary({
            nodes: [], nodeCount: 200, leafCount: 0, checkedCount: 0, clicks: 9, rounds: 40,
            truncated: true, targetFound: true, targetMatches: 2, targetPath: 'a/b',
            targetState: 'unchecked', selected: false, frameDepth: 0, url: '', inlineNodes: [],
        }, plan, { elapsedMs: 900 });
        expect(truncatedText).toContain('maxNodes');
        // 反向锁：旧口径文案不得把「已勾选」写进未勾选结果
        expect(truncatedText).toContain('未勾选');
    });

    it('每一类级联失败都指明卡在哪一级并给下一步', () => {
        expect(describeCascadeFailure({ ok: false, reason: 'no-frames' }).code).toBe('cascade_no_frames');
        const field = describeCascadeFailure({ ok: false, reason: 'field-not-found', field: '#city', level: 2 });
        expect(field.code).toBe('cascade_field_not_found');
        expect(field.message).toContain('第 2 级');
        expect(field.message).toContain('原生 select');
        const opt = describeCascadeFailure({
            ok: false, reason: 'option-not-available', field: '#city', want: 'Nanjing', level: 2, available: ['--', 'Suzhou'],
        });
        expect(opt.code).toBe('cascade_option_missing');
        expect(opt.message).toContain('Nanjing');
        expect(opt.message).toContain('Suzhou');
        const nf = describeCascadeFailure({
            ok: false, reason: 'next-not-refreshed', field: '#prov', nextField: '#city', level: 1, waited: 5000, available: ['--'],
        });
        expect(nf.code).toBe('cascade_next_not_refreshed');
        expect(nf.message).toContain('levelWaitMs');
        expect(describeCascadeFailure({ ok: false, reason: 'deadline', waited: 90000, applied: [1, 2] }).code)
            .toBe('cascade_deadline');
        // frame 类失败回传的是 frameLevel，必须也能带出层号（反向锁：只看 level 会丢层号）
        const frame = describeCascadeFailure({ ok: false, reason: 'frame-unreachable', frameLevel: 3 });
        expect(frame.code).toBe('frame-unreachable');
        expect(frame.message).toContain('第 3 层');
        expect(describeCascadeFailure({ ok: false }).code).toBe('cascade_failed');
    });

    it('级联成功摘要带出已生效链路与耗时', () => {
        const text = formatCascadeSummary({
            ok: true, applied: [{}, {}], finalState: [{ value: 'JS', text: 'JiangSu' }, { value: 'NJ', text: 'Nanjing' }],
            waited: 325, url: '',
        }, { elapsedMs: 1400 });
        expect(text).toContain('2 级');
        expect(text).toContain('JiangSu');
        expect(text).toContain('Nanjing');
        expect(text).toContain('325ms');
        expect(text).toContain('1400ms');
    });
});

describe('normalizeCascadePlan（第 60 轮）', () => {
    it('丢弃缺字段的项、按 maxLevels 截断、钳制等待与预算', () => {
        const plan = normalizeCascadePlan({
            frames: [
                { selectSelector: '#a', option: 'x' },
                { selectSelector: '', option: 'y' },
                { selectSelector: '#b' },
                { selectSelector: ' #c ', option: ' z ' },
            ],
            maxLevels: 99, levelWaitMs: 99_999, deadlineMs: 10,
        });
        expect(plan.frames).toEqual([{ selector: '#a', option: 'x' }, { selector: '#c', option: 'z' }]);
        expect(plan.maxLevels).toBe(16);
        expect(plan.levelWaitMs).toBe(15_000);
        expect(plan.deadlineMs).toBe(1_000);
        expect(plan.reportOptions).toBe(false);
        expect(normalizeCascadePlan({ frames: 'nope' }).frames).toEqual([]);
        expect(normalizeCascadePlan({}).deadlineMs).toBe(DEFAULT_CASCADE_DEADLINE_MS);
    });

    /**
     * 第 61 轮 C6：`maxLevels` 旧实现归一后从未参与执行（脚本按 steps.length 循环），
     * schema 却写「默认 8、硬上限 16」—— 传 20 级会被静默截到 16 且模型以为整条链选完了。
     */
    it('反向锁：maxLevels 必须真的截断 frames，并把截断如实标出', () => {
        const many = Array.from({ length: 20 }, (_, i) => ({ selectSelector: `#f${i}`, option: `v${i}` }));
        // 缺省走 DEFAULT_CASCADE_MAX_LEVELS=8（不是硬顶 16）：旧实现归一后从不参与执行，
        // 传 20 级会静默按 16 截断且模型以为整条链选完了。
        const plan = normalizeCascadePlan({ frames: many });
        expect(plan.frames).toHaveLength(DEFAULT_CASCADE_MAX_LEVELS);
        expect(plan.maxLevels).toBe(DEFAULT_CASCADE_MAX_LEVELS);
        expect(plan.requestedLevels).toBe(20);
        expect(plan.levelsTruncated).toBe(true);

        const capped = normalizeCascadePlan({ frames: many, maxLevels: 99 });
        expect(capped.frames).toHaveLength(MAX_CASCADE_MAX_LEVELS);

        const two = normalizeCascadePlan({ frames: many, maxLevels: 2 });
        expect(two.frames.map((f) => f.selector)).toEqual(['#f0', '#f1']);
        expect(two.levelsTruncated).toBe(true);

        const fits = normalizeCascadePlan({ frames: many.slice(0, 3), maxLevels: 8 });
        expect(fits.levelsTruncated).toBe(false);
        expect(fits.requestedLevels).toBe(3);

        // 截断必须在摘要里说出来，否则模型带着「已选完」的错觉提交审批
        const text = formatCascadeSummary({ ok: true, finalState: [{ text: 'A' }, { text: 'B' }], waited: 10 }, {
            elapsedMs: 100, levelsTruncated: true, maxLevels: 2, requestedLevels: 20,
        });
        expect(text).toContain('只处理了前 2 级');
        expect(text).toContain('20');
        expect(text).not.toContain('完成 20 级');
    });
});

/**
 * 第 61 轮 C1：传输层预算与脚本内部预算的关系。
 *
 * 真实链路实测（生产 spawner + @playwright/mcp + Chrome）：上游 `--timeout-action=10000` 并
 * **不打断** `browser_evaluate` 内的长轮询（15s 睡眠 16.0s 正常返回），瓶颈是宿主自己的
 * `Math.min(180_000, deadline + 20_000)` 顶 —— deadline 可到 600s，于是宿主先抛 `tool_timeout`，
 * 而 `PlaywrightWorkerClient` 收到该码会置 connected=false 并 scheduleRecovery（**浏览器重启，
 * 丢标签页 / 未提交表单 / 会话型登录态**）。因此传输层必须恒大于脚本预算。
 */
describe('传输层与脚本预算对齐（第 61 轮 C1）', () => {
    it('传输层恒为预算 + 余量，绝不钳到预算之下', () => {
        expect(resolveTreeEvaluateTimeout(120_000)).toBe(150_000);
        expect(resolveTreeEvaluateTimeout(MAX_TREE_DEADLINE_MS)).toBe(MAX_TREE_DEADLINE_MS + 30_000);
        expect(resolveCascadeEvaluateTimeout(90_000)).toBe(120_000);
        // 反向锁：旧实现 `Math.min(180_000, deadline + 20_000)` 在长预算下会小于脚本预算
        expect(resolveTreeEvaluateTimeout(240_000)).toBeGreaterThan(240_000);
        expect(resolveCascadeEvaluateTimeout(180_000)).toBeGreaterThan(180_000);
        // 脏值回退默认预算 + 余量，不产生 NaN/负数
        expect(resolveTreeEvaluateTimeout(NaN)).toBe(DEFAULT_TREE_DEADLINE_MS + 30_000);
        expect(resolveTreeEvaluateTimeout(-5)).toBe(DEFAULT_TREE_DEADLINE_MS + 30_000);
        expect(resolveCascadeEvaluateTimeout(0)).toBe(DEFAULT_CASCADE_DEADLINE_MS + 30_000);
    });

    it('deadlineMs 上限收敛到 240s（不再允许超出传输层可达范围）', () => {
        expect(normalizeTreePlan({ deadlineMs: 600_000 }).deadlineMs).toBe(MAX_TREE_DEADLINE_MS);
        expect(normalizeTreePlan({}).deadlineMs).toBe(DEFAULT_TREE_DEADLINE_MS);
        expect(normalizeCascadePlan({ frames: [], deadlineMs: 900_000 }).deadlineMs).toBe(180_000);
    });

    it('maxClicks 有默认与硬顶（第 61 轮 C4 实测无上限时 47430 次点击）', () => {
        expect(normalizeTreePlan({}).maxClicks).toBe(DEFAULT_TREE_MAX_CLICKS);
        expect(normalizeTreePlan({ maxClicks: 99_999_999 }).maxClicks).toBe(20_000);
        expect(normalizeTreePlan({ maxClicks: 0 }).maxClicks).toBe(1);
    });
});

/**
 * 第 61 轮：按真实链路实测重写脚本口径后的形态锁。
 * 这些锁同时是反向锁 —— 断言旧缺陷写法**不得**再出现在生成的脚本里。
 */
describe('生成脚本的算法口径（第 61 轮 C2/C3/C4/C5）', () => {
    const script = buildTreeExpandScript(normalizeTreePlan({}));

    it('节点候选覆盖 div 型树（C2：只认 li 时 ElementUI 树整棵采不到却报 ok）', () => {
        for (const token of ['[role=treeitem]', '.el-tree-node', '.ant-tree-treenode', '.tree-node']) {
            expect(script).toContain(token);
        }
    });

    it('箭头识别允许事件委托，并排除已展开形态（C3 开合震荡根因）', () => {
        expect(script).toContain('COLLAPSED_HINT');
        expect(script).toContain('OPENED_HINT');
        // 反向锁：旧口径要求元素自带 onclick 或必须是 A/BUTTON，委托监听下永假
        expect(script).not.toMatch(/const clickable = !!\(el\.onclick\)/);
    });

    it('已点过的箭头不再点（C3 实测 12 个箭头被点 96 次、最终停在**全折叠**）', () => {
        expect(script).toContain('clickedToggles');
        expect(script).toContain('new WeakSet()');
        // 反向锁：旧实现每轮把 pending 全量再点一遍，无任何去重记忆
        expect(script).toContain('!clickedToggles.has(el)');
    });

    it('轮询只做计数，不再每 50ms 全量 clone 重扫（C4 性能退化）', () => {
        expect(script).toContain('refreshDiscovered');
        expect(script).toContain('discovered.size');
        // 反向锁：ownText 里出现 cloneNode(true) 即回到「每节点克隆整棵子树 + innerText 重排」
        expect(script).not.toContain('cloneNode(true)');
        // 反向锁：展开循环的终止条件不得再带 `!truncated`（首趟撞 maxNodes 就一次都不展开）
        expect(script).toMatch(/while \(rounds < MAX_ROUNDS\)/);
        expect(script).not.toMatch(/while \(rounds < MAX_ROUNDS && !truncated/);
    });

    it('区分「发现总数 / 已回清单 / 折叠残留」并回传预算耗尽标记', () => {
        for (const key of ['nodeCount: discoveredTotal', 'discovered: discoveredTotal',
            'recorded: records.length', 'collapsedRemaining: collapsedRemaining',
            'deadlineReached: deadlineReached', 'clicksCapped: clicksCapped']) {
            expect(script).toContain(key);
        }
        // 根命中但节点规则一个都不匹配时给出可执行错误（旧实现只会误报成 ok + 0 个节点）
        expect(script).toContain('tree-nodes-not-found');
        expect(script).toContain('sampleNodes');
        // 叶子占位箭头（is-leaf / switcher-noop）不算有子级、也不点
        expect(script).toContain('LEAF_HINT');
    });

    /**
     * 第 61 轮 E2E 复验（真实 Chrome，ElementUI 形态）：39 个节点的树里 DOM 实际只有 27 个叶子，
     * 首版 `isLeafMark` 用 node.querySelector(LEAF_HINT) 判定，会命中**后代**分支节点里的 `is-leaf`
     * 占位图标 → 全树被判成叶子（leafCount=39、leafOnly:true 返回 39 条而非 27 条）。
     * 占位箭头必须只归属于它自己所在的那个节点。
     */
    it('反向锁：叶子标记只认属于该节点自身的占位箭头（不得命中后代节点的图标）', () => {
        expect(script).toContain('closest(NODE_MATCH)');
        expect(script).toContain('owner === node');
        // 反向锁：出现裸的 node.querySelector(LEAF_HINT) 即回到「后代图标也算本节点」的错判
        expect(script).not.toMatch(/node\.querySelector\(\s*LEAF_HINT\s*\)/);
        // 占位箭头也不得被点（点了不产生子级，纯白耗一次往返）
        expect(script).toMatch(/if \(el\.matches && el\.matches\(LEAF_HINT\)\) return false/);
    });

    it('级联脚本的 steps 长度必须等于归一后的 frames（maxLevels 真生效）', () => {
        const plan = normalizeCascadePlan({
            frames: Array.from({ length: 20 }, (_, i) => ({ selectSelector: `#f${i}`, option: `v${i}` })),
            maxLevels: 3,
        });
        const src = buildCascadeScript(plan);
        expect(src).toContain('"#f0"');
        expect(src).toContain('"#f2"');
        expect(src).not.toContain('"#f3"');
    });
});

describe('normalizeTreeResult 的清单硬顶与诚实统计（第 61 轮 C5）', () => {
    const makeNodes = (count: number) => Array.from({ length: count }, (_, i) => ({
        text: `N${i}`, path: `N${i}`, state: 'unknown', depth: 0, ancestors: [],
    }));

    it('反向锁：maxNodes 提到 20000 也不得把整棵树灌回上下文（实测 707364 字符）', () => {
        const wide = normalizeTreeResult(
            { ok: true, nodes: makeNodes(4662), nodeCount: 4662, discovered: 4662 },
            normalizeTreePlan({ maxNodes: 20000 }),
        );
        expect(wide.inlineNodes).toHaveLength(MAX_TREE_NODES_INLINE);
        expect(wide.omittedFromInline).toBe(4662 - MAX_TREE_NODES_INLINE);
        // 统计仍如实反映总量，不能因为只回 200 条就报「树只有 200 个节点」
        expect(wide.nodeCount).toBe(4662);
        expect(wide.discovered).toBe(4662);
        expect(wide.nodes).toHaveLength(4662);
    });

    it('脏计数一律回退到清单长度，不留「有节点却报 0 个」', () => {
        for (const raw of ['NaN', '', null, undefined, true, -3, {}, [], Infinity]) {
            const result = normalizeTreeResult({ ok: true, nodes: makeNodes(4), nodeCount: raw } as any, normalizeTreePlan({}));
            expect(result.nodeCount).toBe(4);
            expect(result.discovered).toBe(4);
            expect(result.recorded).toBe(4);
        }
        // 有效值优先采用（不得被清单长度覆盖）
        const valid = normalizeTreeResult({ ok: true, nodes: makeNodes(2), nodeCount: 4662, discovered: 4662 }, normalizeTreePlan({}));
        expect(valid.nodeCount).toBe(4662);
    });
});

describe('摘要必须承认清单不完整（第 61 轮 C2/C4）', () => {
    const plan = normalizeTreePlan({ maxNodes: 200 });
    const base = {
        nodes: [], nodeCount: 10, discovered: 10, recorded: 10, leafCount: 0, checkedCount: 0,
        clicks: 0, rounds: 0, truncated: false, targetFound: false, targetMatches: 0, targetPath: null,
        targetState: null, selected: false, actionVerified: false, frameDepth: 0, url: '',
        inlineLimit: MAX_TREE_NODES_INLINE, inlineNodes: [], omittedFromInline: 0,
    } as any;

    it('仍有折叠节点时摘要必须写「清单不完整」并给 toggleSelector 出路', () => {
        const text = formatTreeSummary({ ...base, collapsedRemaining: 12 }, plan, { elapsedMs: 900 });
        expect(text).toContain('12 个节点的子级处于折叠态');
        expect(text).toContain('toggleSelector');
        expect(text).toContain('清单不完整');
    });

    it('预算耗尽与点击封顶都要说出来，不得报成正常完成', () => {
        const byDeadline = formatTreeSummary({ ...base, deadlineReached: true }, plan, { elapsedMs: 120_000 });
        expect(byDeadline).toContain('清单不完整');
        expect(byDeadline).toContain('deadlineMs');
        const byClicks = formatTreeSummary({ ...base, clicksCapped: true }, plan, { elapsedMs: 900 });
        expect(byClicks).toContain('maxClicks');
    });

    it('发现总数与已回条数分开表述，落盘时给出文件路径', () => {
        const text = formatTreeSummary(
            { ...base, nodes: new Array(4662).fill({}), nodeCount: 4662, discovered: 4662,
              inlineNodes: new Array(200).fill({}), omittedFromInline: 4462 },
            plan, { elapsedMs: 1500, nodesFile: '/tmp/trees/nodes-abc.json' },
        );
        expect(text).toContain('发现节点 4662 个');
        expect(text).toContain('已回清单 200 条');
        expect(text).toContain('/tmp/trees/nodes-abc.json');
        expect(text).toContain('read_file');
    });
});
