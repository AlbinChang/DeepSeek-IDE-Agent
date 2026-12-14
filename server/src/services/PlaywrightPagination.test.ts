import { describe, expect, it } from 'vitest';

import {
    buildAdvancePageScript,
    buildCollectPageScript,
    buildCsvChunk,
    clipPreviewCell,
    collectionLabel,
    dedupeRows,
    escapeCsvCell,
    formatCollectSummary,
    formatHeaderSummary,
    guardCsvFormulaCell,
    headersChanged,
    MAX_COLLECT_PAGES_HARD,
    normalizeCollectPlan,
    MAX_FRAME_DEPTH,
    parseFrameChain,
    rowKey,
    toCsv,
} from '@/services/PlaywrightPagination.js';

describe('PlaywrightPagination 计划归一化与脚本拼装（第 55 轮）', () => {
    it('预算钳顶：maxPages 不可越过硬上限，非法入参回退默认值', () => {
        const plan = normalizeCollectPlan({ maxPages: 100000, pageWaitMs: 999999, keyColumn: '' });
        expect(plan.maxPages).toBe(MAX_COLLECT_PAGES_HARD);
        expect(plan.pageWaitMs).toBe(25_000);
        expect(plan.keyColumn).toBe(0);
        // 第 56 轮：去重口径默认整行判重，只有显式传 key 才按主键丢行
        expect(plan.dedupe).toBe('row');
        expect(normalizeCollectPlan({ dedupe: 'KEY' }).dedupe).toBe('key');
        expect(normalizeCollectPlan({ dedupe: 'nope' }).dedupe).toBe('row');
        expect(plan.guardCsvFormula).toBe(true);
        expect(normalizeCollectPlan({ maxPages: '3', maxRows: '50' }).maxPages).toBe(3);
        expect(normalizeCollectPlan({ maxPages: 'abc' }).maxPages).toBe(20);
        expect(normalizeCollectPlan({}).pageWaitMs).toBe(8_000);
    });

    it('选择器清洗：内嵌换行（注入面）拒绝，尾随空白裁剪后保留', () => {
        const plan = normalizeCollectPlan({ tableSelector: '#grid\nbody {display:none}', nextSelector: '.next\n' });
        expect(plan.tableSelector).toBeUndefined();
        // 尾随换行会被 trim 掉，剩下的 `.next` 是合法选择器：裁剪比丢弃更符合模型入参习惯
        expect(plan.nextSelector).toBe('.next');
        expect(normalizeCollectPlan({ nextSelector: '.a\r\n.b' }).nextSelector).toBeUndefined();
        expect(normalizeCollectPlan({ tableSelector: 'x'.repeat(500) }).tableSelector).toBeUndefined();
        const ok = normalizeCollectPlan({ tableSelector: '#grid', nextSelector: '.pager .next', nextText: '下一页' });
        expect(ok.tableSelector).toBe('#grid');
        expect(ok.nextSelector).toBe('.pager .next');
        expect(ok.nextText).toBe('下一页');
    });

    it('取数脚本按选择器定位，默认取第一个 table；不使用快照 ref', () => {
        const script = buildCollectPageScript(normalizeCollectPlan({ tableSelector: '#grid' }));
        // 第 56 轮：目标文档统一走 rootDoc（未给 frameSelector 时 rootDoc === document），取表行为不变
        expect(script).toContain('rootDoc.querySelector("#grid")');
        expect(script).not.toContain('ref=');
        const fallback = buildCollectPageScript(normalizeCollectPlan({}));
        expect(fallback).toContain("rootDoc.querySelector('table')");
        expect(fallback).toContain("reason: 'table-not-found'");
    });

    it('翻页脚本支持 nextSelector、禁用判定与等待预算', () => {
        const script = buildAdvancePageScript(normalizeCollectPlan({ nextSelector: '.pager .next', pageWaitMs: 6000 }));
        expect(script).toContain('rootDoc.querySelector(".pager .next")');
        expect(script).toContain('6000');
        expect(script).toContain("aria-disabled");
        expect(script).toContain("next-disabled");
        expect(script).toContain('no-repaint');
        expect(script).not.toContain('ref=');
        // 未给选择器时按按钮可见文本匹配（兼容中文/英文分页文案）
        const byText = buildAdvancePageScript(normalizeCollectPlan({ nextText: '下一页' }));
        expect(byText).toContain('下一页');
        expect(byText).toContain('button, a, [role="button"]');
    });
});

describe('PlaywrightPagination 跨页去重（第 55 轮）', () => {
    it('rowKey 支持列序号与表头名，空主键退回整行指纹', () => {
        const headers = ['申请编号', '金额'];
        expect(rowKey(['A-1', '10'], 0, headers)).toBe('k:0=A-1');
        expect(rowKey(['A-1', '10'], '申请编号', headers)).toBe('k:申请编号=A-1');
        expect(rowKey(['A-1', '10'], 9, headers)).toBe(['r:', ['A-1', '10'].join('')].join(''));
        expect(rowKey(['', '10'], 0, headers)).toBe(['r:', ['', '10'].join('')].join(''));
    });

    it('row 口径（默认）：整行相同才算重复，同主键不同内容全部保留并计冲突', () => {
        const headers = ['申请编号', '状态'];
        const seen = new Set<string>();
        const first = dedupeRows([['A-1', '待审批'], ['A-2', '审批中']], headers, 0, seen);
        const second = dedupeRows([['A-2', '已归档'], ['A-3', '待审批'], ['A-1', '待审批']], headers, 0, seen);
        expect(first.fresh).toHaveLength(2);
        // A-2 主键重复但状态已变，属第 56 轮贴现利率矩阵那类「主键只是行标签」的表，
        // 旧口径会整页丢弃，新口径必须保留
        expect(second.fresh).toEqual([['A-2', '已归档'], ['A-3', '待审批']]);
        expect(second.duplicates).toBe(1);
        expect(second.keyConflicts).toBe(1);
    });

    it('key 口径（显式）：同主键只保留首次出现，维持第 55 轮的边界重叠去重能力', () => {
        const headers = ['申请编号', '状态'];
        const seen = new Set<string>();
        dedupeRows([['A-1', '待审批'], ['A-2', '审批中']], headers, 0, seen, 'key');
        const second = dedupeRows([['A-2', '已归档'], ['A-3', '待审批']], headers, 0, seen, 'key');
        expect(second.fresh).toEqual([['A-3', '待审批']]);
        expect(second.duplicates).toBe(1);
        expect(second.keyConflicts).toBe(0);
    });

    it('反向锁：整行判重不会把主键标记误当成行指纹（两种口径混用同一集合）', () => {
        const headers = ['申请编号', '状态'];
        const seen = new Set<string>();
        dedupeRows([['A-1', '待审批']], headers, 0, seen);
        // 同一行第二次出现必须判重（说明 row 口径真的在按整行比对）
        const again = dedupeRows([['A-1', '待审批']], headers, 0, seen);
        expect(again.fresh).toHaveLength(0);
        expect(again.duplicates).toBe(1);
        expect(again.keyConflicts).toBe(0);
    });

    it('headersChanged 只比较列结构，不比较数据', () => {
        expect(headersChanged(null, ['a'])).toBe(false);
        expect(headersChanged(['a', 'b'], ['a', 'b'])).toBe(false);
        expect(headersChanged(['a'], ['a', 'b'])).toBe(true);
        expect(headersChanged(['a', 'b'], ['a', 'c'])).toBe(true);
    });

    it('dedupeRows 按表头名解析主键索引时与 rowKey 口径一致（大小写/包含匹配/空值回退）', () => {
        const headers = ['序号', '申请编号', '状态'];
        const seen = new Set<string>();
        const first = dedupeRows([['1', 'A-1', '待审批']], headers, '申请编号', seen);
        expect(first.fresh).toEqual([['1', 'A-1', '待审批']]);
        expect(seen.has('r:1\u0001A-1\u0001待审批')).toBe(true);
        expect(seen.has('\u0002key\u0002k:申请编号=A-1')).toBe(true);

        const second = dedupeRows([['2', 'A-1', '已归档']], headers, '申请编号', new Set(seen));
        expect(second.fresh).toEqual([['2', 'A-1', '已归档']]);
        expect(second.keyConflicts).toBe(1);

        // 表头大小写不敏感命中、空主键回退整行指纹（与 rowKey 返回值一一对应）
        const lowerHeaders = ['ID', 'NAME'];
        const lowerSeen = new Set<string>();
        dedupeRows([['', 'n1'], ['A-1', 'n2']], lowerHeaders, 'id', lowerSeen);
        expect(lowerSeen.has(`r:${['', 'n1'].join('\u0001')}`)).toBe(true);
        expect(lowerSeen.has('\u0002key\u0002k:id=A-1')).toBe(true);
    });
});

describe('PlaywrightPagination CSV 保真与安全（第 55 轮）', () => {
    it('引号、逗号、换行按 RFC4180 转义', () => {
        expect(escapeCsvCell('99,500.50')).toBe('"99,500.50"');
        expect(escapeCsvCell('含"引号"')).toBe('"含""引号"""');
        expect(escapeCsvCell('第一行\n第二行')).toBe('"第一行\n第二行"');
        expect(escapeCsvCell('普通文本')).toBe('普通文本');
        expect(toCsv([['a', 'b']]).endsWith('\r\n')).toBe(false);
    });

    it('公式注入防护不破坏负金额/国际号码等正常金融数据', () => {
        expect(guardCsvFormulaCell('-1,200.50')).toBe('-1,200.50');
        expect(guardCsvFormulaCell('-1000')).toBe('-1000');
        expect(guardCsvFormulaCell('+86 13800000000')).toBe('+86 13800000000');
        expect(guardCsvFormulaCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
        expect(guardCsvFormulaCell('-SUM(A1)')).toBe("'-SUM(A1)");
        expect(guardCsvFormulaCell('-1+1')).toBe("'-1+1");
        expect(guardCsvFormulaCell('@cmd')).toBe("'@cmd");
    });

    it('首块带 BOM 与表头，后续块只追加数据行', () => {
        const first = buildCsvChunk([['A-1', '10']], ['编号', '金额'], true);
        expect(first.startsWith('﻿')).toBe(true);
        expect(first).toContain('编号,金额');
        expect(first.endsWith('\r\n')).toBe(true);
        expect(first).toBe('\ufeff\r\n编号,金额\r\nA-1,10\r\n');
        const later = buildCsvChunk([['A-2', '20']], ['编号', '金额'], false);
        expect(later.startsWith('﻿')).toBe(false);
        expect(later).not.toContain('编号,金额');
        expect(later).toBe('A-2,20\r\n');
        expect(buildCsvChunk([], ['编号'], true)).toContain('编号');
        expect(buildCsvChunk([], ['编号'], false)).toBe('');
    });
});

describe('PlaywrightPagination 摘要输出（第 55 轮）', () => {
    it('只回计数/路径/少量预览，截断时明确说明不是全量', () => {
        const text = formatCollectSummary({
            pages: 3,
            rowsCollected: 12,
            duplicates: 1,
            stopReason: 'max-pages',
            truncated: true,
            file: 'D:/x.csv',
            headers: ['编号'],
            elapsedMs: 4000,
            warnings: [],
        }, [['A-1'], ['A-2']]);
        expect(text).toContain('3 页');
        expect(text).toContain('12 行');
        expect(text).toContain('丢弃整行重复 1 行');
        expect(text).toContain('D:/x.csv');
        expect(text).toContain('truncated=true');
        expect(text).toContain('A-1');
        expect(text).not.toContain('A-3');
        expect(text).toContain('不要要求重新采集整表');
    });

    /**
     * 第 62 轮：预览只有**行数**上限（5 行），单元格长度从来无约束。
     * 采集按 `body.innerText` 整行取数，信贷/贸易单据表的备注列单格上千字很常见
     * （本仓库表单值上限即 2000 字），宽表 5 行可达数十万字符；而宿主自定义工具的
     * 对象结果不过第 49 轮模型输出预算（只处理字符串），不截断就是整份回灌。
     */
    it('反向锁：预览单元格与列名都有长度硬顶（不得整格回灌）', () => {
        const long = 'BEIZHU'.repeat(400); // 2400 字，模拟备注/审查意见列
        const headers = Array.from({ length: 200 }, (_, i) => `贴现利率矩阵列名-${i}-${long.slice(0, 40)}`);
        const rows = Array.from({ length: 5 }, (_, r) => headers.map((_, c) => `R${r}C${c}-${long}`));
        const text = formatCollectSummary({
            pages: 1, rowsCollected: 5, duplicates: 0, keyConflicts: 0,
            stopReason: 'ok', truncated: false, file: 'D:/x.csv',
            headers, elapsedMs: 1000, warnings: [],
        }, rows);
        // 整份摘要必须远小于「5 行 × 200 列 × 2400 字」的原始形态
        expect(text.length).toBeLessThan(6_000);
        expect(text).toContain('(+');
        expect(text).not.toContain(long);
        // 列数真值必须保留，不能因为截列就谎报成 100 列
        expect(text).toContain('列（200）');
        expect(text).toContain('另有');
        expect(text).toContain('列未列出');
    });

    it('clipPreviewCell 压空白、封顶并标注被裁掉的字数', () => {
        expect(clipPreviewCell('  a\n\tb  ')).toBe('a b');
        expect(clipPreviewCell('short')).toBe('short');
        const cut = clipPreviewCell('x'.repeat(300), 120);
        expect(cut.startsWith('x'.repeat(120))).toBe(true);
        expect(cut).toContain('…(+180字)');
        // 反向锁：`row.map(clipPreviewCell)` 会把 index 当 limit 传入，
        // 第 0 个单元格被裁成空串（本仓库写用例时当场踩过，必须锁住正确调用形态）
        expect(clipPreviewCell('A-1', 0)).toBe('…(+3字)');
        expect(['A-1'].map((cell) => clipPreviewCell(cell))).toEqual(['A-1']);
    });

    it('formatHeaderSummary 给全量列数、单列 60 字封顶、总长封顶', () => {
        const out = formatHeaderSummary(['编号', '金额', 'x'.repeat(500)]);
        expect(out).toContain('列（3）');
        expect(out).toContain('编号 | 金额');
        expect(out).not.toContain('x'.repeat(120));
        const many = Array.from({ length: 300 }, (_, i) => `C${i}`);
        const wide = formatHeaderSummary(many);
        expect(wide.length).toBeLessThanOrEqual(700);
        expect(wide).toContain('列（300）');
        // 原用例写死「另有 29」与上面 ≤700 的总长上限互相矛盾（列出 271 列不可能只有 700 字），
        // 改为锁语义：必须如实给出未列出的列数。
        expect(wide).toMatch(/另有 \d+ 列未列出/);
    });
});

describe('PlaywrightPagination collectionLabel（第 55 轮：本地页面留证可区分）', () => {
    it('有主机名时用主机；file:// 无主机时回退文件名词干', () => {
        expect(collectionLabel('https://credit.example.com/approval/list')).toBe('credit.example.com');
        // file:// 的 host 为空串，旧实现一律退化成 unknown-host，多份本地留证无法区分
        expect(collectionLabel('file:///D:/web-ide-agent/server/invoice-2026-01.html')).toBe('invoice-2026-01');
        expect(collectionLabel('file:///tmp/paged-list.htm')).toBe('paged-list');
        expect(collectionLabel('')).toBe('page');
        expect(collectionLabel(undefined)).toBe('page');
    });

    it('畸形/相对 URL 与隐藏文件也有确定结果，不抛异常', () => {
        expect(collectionLabel('not a url at all/list.html')).toBe('list');
        expect(collectionLabel('file:///srv/.hidden')).toBe('hidden');
        // 目录 URL 取目录名，比兜底词更可辨
        expect(collectionLabel('file:///srv/')).toBe('srv');
        expect(collectionLabel('http://')).toBe('page');
    });
});

/**
 * 第 56 轮 R56-1：目标表格在**同源 iframe** 里时，主帧选择器打不进子帧
 * （真实 Chrome 实测：子帧表格 tbody 有 3 行，主帧 `document.querySelectorAll('#matrix tbody tr')` 得 0）。
 * 旧实现固定从主帧取表，于是「主帧另有小表」时**静默采到主帧那张表并报 status=ok**，
 * 目标矩阵整块丢失（贴现利率矩阵、贸易背景审查明细正是这种布局）。
 * frameSelector 让脚本下钻到 `contentDocument`，并把「选择器没命中」与「跨域/隔离不可达」分开报。
 */
describe('PlaywrightPagination frameSelector 同源穿透（第 56 轮 R56-1）', () => {
    it('给了 frameSelector：先定位 frame，再取其 document 并区分两种失败', () => {
        const plan = normalizeCollectPlan({ frameSelector: '#grid-frame', tableSelector: '#matrix' });
        const script = buildCollectPageScript(plan);
        // 第 57 轮起单层也是「下钻链」的一个特例（段数=1），统一走循环
        expect(script).toContain('const frameChain = ["#grid-frame"];');
        expect(script).toContain('rootDoc.querySelector(frameChain[fi])');
        expect(script).toContain('contentDocument');
        expect(script).toContain('contentWindow');
        expect(script).toContain("reason: 'frame-not-found'");
        expect(script).toContain("reason: 'frame-unreachable'");
        // 取表/取 url 都走 rootDoc，而不是主帧 document
        expect(script).toContain('rootDoc.querySelector("#matrix")');
        expect(script).toContain('rootDoc.URL');
        // 可观测性：把候选数量透出，供宿主判断是否采错对象
        expect(script).toContain('tableCount');
        expect(script).toContain('frameCount');
    });

    it('翻页脚本同样在目标文档内找按钮/探针，并对子帧元素用其自身 defaultView 取样式', () => {
        const script = buildAdvancePageScript(normalizeCollectPlan({ frameSelector: '#grid-frame' }));
        expect(script).toContain('const frameChain = ["#grid-frame"];');
        expect(script).toContain('rootDoc.querySelectorAll');
        expect(script).toContain('ownerDocument');
        expect(script).toContain('defaultView');
        expect(script).not.toContain('document.querySelector(\'table\')');
    });

    it('反向锁：未给 frameSelector 时保持主帧行为，不引入 contentDocument 依赖', () => {
        const plan = normalizeCollectPlan({});
        const page = buildCollectPageScript(plan);
        const advance = buildAdvancePageScript(plan);
        expect(page).toContain('let rootDoc = document;');
        expect(page).toContain('const frameDepth = 0;');
        // 未给选择器时不引入下钻循环，也不做子帧 DOM 扫描（第 56 轮主帧路径行为不变）
        expect(page).not.toContain('frameChain');
        expect(page).not.toContain('framesIn');
        expect(page).not.toContain('contentDocument');
        expect(page).not.toContain('contentDocument');
        expect(advance).not.toContain('frame-unreachable');
        // 默认仍是「第一个 table」，但会把候选数量与帧数量报给宿主做歧义判断
        expect(page).toContain("rootDoc.querySelector('table')");
        expect(page).toContain("document.querySelectorAll('iframe, frame')");
    });

    it('iframeSelector 作为别名同样生效，非法入参被丢弃回退主帧', () => {
        expect(normalizeCollectPlan({ iframeSelector: '.f' }).frameSelector).toBe('.f');
        expect(normalizeCollectPlan({ frameSelector: '#a\n#b' }).frameSelector).toBeUndefined();
        expect(normalizeCollectPlan({ frameSelector: '' }).frameSelector).toBeUndefined();
    });
});

/**
 * 第 57 轮 R57-1：iframe 套 iframe（银行/政务系统常见 frameset 或多层嵌入）。
 * 真实 Chrome 实测（D1）：沿 `contentDocument` 逐层下钻在一次 evaluate 内可行，
 * 深层矩阵取到 3 行、深层按钮点击后 303ms 判定重绘、`pointerEvents=auto`；
 * 而旧实现只做单层 `document.querySelector`，`#mid #inner` 报 frame-not-found（G2a）、
 * 只指中间层报 table-not-found（G2b）。
 */
describe('PlaywrightPagination 多层 frame 下钻链（第 57 轮 R57-1）', () => {
    it('parseFrameChain：按 ">>" 拆段并 trim，空/undefined 得空链，越界返回 null', () => {
        expect(parseFrameChain(undefined)).toEqual([]);
        expect(parseFrameChain('#grid')).toEqual(['#grid']);
        expect(parseFrameChain('#mid>>#inner')).toEqual(['#mid', '#inner']);
        expect(parseFrameChain(' #a >> #b ')).toEqual(['#a', '#b']);
        // 空段被丢弃（尾部多余的 ">>" 不应造出一个空选择器）
        expect(parseFrameChain('#a>>')).toEqual(['#a']);
        expect(parseFrameChain('>>')).toEqual([]);
        expect(parseFrameChain(`#a${'>>#b'.repeat(MAX_FRAME_DEPTH)}`)).toBeNull();
    });

    it('CSS 后代写法（"#mid #inner"）当单层处理，不会被误拆（跨文档不成立）', () => {
        expect(parseFrameChain('#mid #inner')).toEqual(['#mid #inner']);
    });

    it('两段链生成循环下钻脚本，并带出层号/深度/子帧表格线索', () => {
        const plan = normalizeCollectPlan({ frameSelector: '#mid>>#inner', tableSelector: '#deep' });
        expect(plan.frameChain).toEqual(['#mid', '#inner']);
        expect(plan.frameChainError).toBe(false);
        const script = buildCollectPageScript(plan);
        expect(script).toContain('const frameChain = ["#mid", "#inner"];');
        expect(script).toContain('rootDoc.querySelector(frameChain[fi])');
        expect(script).toContain('rootDoc = frameDoc;');
        expect(script).toContain("reason: 'frame-not-found', frameLevel: fi + 1");
        expect(script).toContain("reason: 'frame-unreachable', frameLevel: fi + 1");
        expect(script).toContain('const frameDepth = 2;');
        expect(script).toContain('childFrameTables');
        // 翻页脚本同样逐层下钻（否则第 2 页又回主帧找按钮 → next-not-found）
        const advance = buildAdvancePageScript(plan);
        expect(advance).toContain('const frameChain = ["#mid", "#inner"];');
        expect(advance).toContain('defaultView');
    });

    it('链段数越界：置错误标记且空链，绝不截断成浅层采集', () => {
        const plan = normalizeCollectPlan({ frameSelector: `#a${'>>#b'.repeat(MAX_FRAME_DEPTH)}` });
        expect(plan.frameChainError).toBe(true);
        expect(plan.frameChain).toEqual([]);
        expect(plan.frameSelector).toBeDefined();
    });
});
