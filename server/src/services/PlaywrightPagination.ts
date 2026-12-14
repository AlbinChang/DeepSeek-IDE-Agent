/**
 * 第 55 轮：宿主侧分页表格采集编排（纯函数层）。
 *
 * 【为什么要做在宿主侧，而不是让模型自己循环翻页】
 * 真实链路实测（`@playwright/mcp` 0.0.75 + Chrome，file:// 三页表格 fixture）：
 * - 一次 `browser_evaluate` 就能完成「点下一页 → 轮询等异步重绘 → 取该页数据」，
 *   实测 1.33–1.39s/页，且 DOM 变更在 352–364ms 内即可判定；
 * - 反之让模型自己翻，每页至少 3 次工具调用（快照/点击/取数），而整页快照实测
 *   58270 字符（第 49 轮基准），10 页表格光快照就要吃掉几十万 token，
 *   还叠加第 50/51 轮确认的 ref 作废问题（翻页属同页重绘，旧 ref 立刻 `Ref eNN not found`）。
 * 本模块刻意**不用快照 ref**：全部按 CSS 选择器 / 按钮可见文本定位，
 * 因此不受陈旧 ref 守卫拦截（该守卫只作用于 ref 形态的 target）。
 *
 * 【企业场景对应】分页查询、信贷审批任务列表、贸易背景审查明细、
 * 贴现利率矩阵、代办任务列表 —— 共同诉求都是「跨页取全量 + 不重不漏 + 落盘留证」。
 * 所以这里内置跨页去重（首行主键口径）、行数/页数/字节三重预算，
 * 以及「中途失败也保住已采数据」的部分成功语义。
 *
 * 本文件不依赖 Electron / MCP，只做脚本拼装与数据整形，便于单测直接覆盖。
 */

/** 单次采集最多翻多少页（防止死循环；模型可下调，不可越过硬上限） */
export const MAX_COLLECT_PAGES_HARD = 200;
export const DEFAULT_COLLECT_PAGES = 20;

/** 最多保留多少行（贴现矩阵/大列表的兜底，避免内存与磁盘无界增长） */
export const MAX_COLLECT_ROWS_HARD = 200_000;
export const DEFAULT_COLLECT_ROWS = 50_000;

/** 落盘字节预算：超过即停止并标记截断，避免把用户磁盘写爆 */
export const MAX_COLLECT_BYTES = 64 * 1024 * 1024;

/** 整次采集的墙钟预算（默认 4 分钟；实测 1.4s/页 → 足够 100+ 页） */
export const DEFAULT_COLLECT_DEADLINE_MS = 240_000;
export const MAX_COLLECT_DEADLINE_MS = 900_000;

/** 每页等待重绘的上限（毫秒）。实测异步刷新 300ms 级，8s 足够覆盖慢查询页 */
export const DEFAULT_PAGE_WAIT_MS = 8_000;
export const MAX_PAGE_WAIT_MS = 25_000;

/** 连续多少页取不到新行就判定结束（应对按钮文字不规范的系统） */
export const STALL_PAGES_TO_STOP = 2;

export interface CollectPlan {
    /** 目标表格的 CSS 选择器；缺省取页面上第一个 table */
    tableSelector?: string;
    /**
     * 目标表格所在 iframe/frame 的 CSS 选择器（如 `#grid-frame`）。
     *
     * 第 56 轮实测：`browser_evaluate` 只在**主帧**执行，主帧的选择器打不进子帧，
     * 因此旧实现遇到「主帧另有小表 + 目标矩阵在子帧」时会**静默采到主帧那张表**
     * 并报 status=ok（贴现利率矩阵整块丢失）。给了 frameSelector 才能显式定位。
     */
    frameSelector?: string;
    /**
     * `frameSelector` 按 `>>` 拆出的下钻链（每段相对上一层文档）。
     * 第 57 轮实测（D1：`['#mid','#inner']` 取到深层 3 行、深层按钮点击 303ms 判定重绘）：
     * 多层下钻在同一次 evaluate 内完全可行，而旧实现只做一次 `querySelector`，
     * 嵌套 iframe 必然报 frame-not-found / table-not-found（G2a/G2b）。
     */
    frameChain: string[];
    /** 下钻层数超过硬上限：必须由编排层直接报错，不能截断后静默停在浅层 */
    frameChainError: boolean;
    /** 下一页按钮的 CSS 选择器；与 nextText 二选一，都缺省则按 nextText 默认词找 */
    nextSelector?: string;
    /** 下一页按钮的可见文本匹配（不区分大小写） */
    nextText?: string;
    /** 主键列（表头名或列序号）。缺省第 0 列；用于统计主键冲突，`dedupe='key'` 时作为判重键 */
    keyColumn: string | number;
    /**
     * 跨页去重口径：`row`（默认，整行相同才算重复）或 `key`（同主键只留首次出现）。
     * 见 dedupeRows 的口径说明 —— 第 56 轮实测矩阵类表格按主键判重会整页丢数据。
     */
    dedupe: 'row' | 'key';
    maxPages: number;
    maxRows: number;
    pageWaitMs: number;
    deadlineMs: number;
    /** 是否对 CSV 里的公式型单元格加前缀防护 */
    guardCsvFormula: boolean;
}

const DEFAULT_NEXT_TEXT = '下一页|下页|后一页|next|next page|>;>>|»';

/** 只接受有限正数，越界钳顶；非数字回退默认值 —— 模型传参常有单位/量级错误 */
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
    const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function cleanSelector(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    // 只挡明显危险的入参（会把内容拼进模板串）：长度与换行
    if (!trimmed || trimmed.length > 400 || /[\r\n]/.test(trimmed)) return undefined;
    return trimmed;
}

function cleanText(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 200 || /[\r\n]/.test(trimmed)) return undefined;
    return trimmed;
}

/** 主键列：表头名（不区分大小写）或列序号，都非法时退回第 0 列 */
function resolveKeyColumn(value: unknown): string | number {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed || trimmed.length > 120) return 0;
        const asIndex = Number(trimmed);
        if (Number.isInteger(asIndex) && asIndex >= 0) return asIndex;
        return trimmed;
    }
    return 0;
}

/**
 * 把用户入参收敛成可执行计划。
 * 预算一律钳到硬上限内：模型可能传 maxPages: 100000，直接放过去就是跑不完的会话。
 */
export function normalizeCollectPlan(params: Record<string, unknown>): CollectPlan {
    const maxPagesRaw = clampNumber(params.maxPages, DEFAULT_COLLECT_PAGES, 1, MAX_COLLECT_PAGES_HARD);
    const maxRowsRaw = clampNumber(params.maxRows, DEFAULT_COLLECT_ROWS, 1, MAX_COLLECT_ROWS_HARD);
    const pageWaitMs = clampNumber(params.pageWaitMs ?? params.waitMs, DEFAULT_PAGE_WAIT_MS, 500, MAX_PAGE_WAIT_MS);
    const deadlineMs = clampNumber(
        params.deadlineMs ?? params.timeoutMs,
        DEFAULT_COLLECT_DEADLINE_MS,
        5_000,
        MAX_COLLECT_DEADLINE_MS,
    );
    const frameSelector = cleanSelector(params.frameSelector ?? params.iframeSelector);
    const frameChain = parseFrameChain(frameSelector);
    return {
        tableSelector: cleanSelector(params.tableSelector ?? params.selector),
        frameSelector,
        // 越界时 chain 置空并标记错误：宁可不采，也不能停在浅层文档采错对象
        frameChain: frameChain ?? [],
        frameChainError: frameChain === null,
        nextSelector: cleanSelector(params.nextSelector),
        nextText: cleanText(params.nextText) || DEFAULT_NEXT_TEXT,
        keyColumn: resolveKeyColumn(params.keyColumn),
        dedupe: String(params.dedupe ?? '').trim().toLowerCase() === 'key' ? 'key' : 'row',
        // 行数预算至少够一页常见容量，且不超过页数 × 单页上限的合理值
        maxPages: maxPagesRaw,
        maxRows: Math.min(maxRowsRaw, maxPagesRaw * 20_000),
        pageWaitMs,
        deadlineMs,
        guardCsvFormula: params.guardCsvFormula !== false,
    };
}

/** 脚本内使用的安全字符串字面量（JSON.stringify 已覆盖引号/反斜杠/换行） */
const lit = (value: string | number): string => JSON.stringify(String(value));

/** 把主键列入参编成脚本常量：数字=列下标，字符串=表头名 */
function keyColumnLiteral(keyColumn: string | number): string {
    return typeof keyColumn === 'number' ? String(keyColumn) : lit(keyColumn);
}

/**
 * 多层 frame 的下钻链分隔符：`>>` 每段相对**上一层文档**。
 *
 * 不能用 CSS 的 `>`（那是同一文档内的子组合器，跨文档语法上不成立）——实测第 57 轮
 * 传 `frameSelector: '#mid #inner'` 会被当成主文档的后代选择器，直接 `frame-not-found`。
 */
const FRAME_CHAIN_SEP = '>>';
/** 下钻层数硬上限：真实系统极少超过 3 层，留足余量同时挡住病态入参 */
export const MAX_FRAME_DEPTH = 8;

/**
 * 把 frameSelector 拆成下钻链。
 * 层数越界时返回 `null` 而不是截断 —— 截断会静默停在错误的那一层，
 * 采到浅层同名表格（第 56 轮那类静默错数据），必须由调用方如实报错。
 */
export function parseFrameChain(selector: string | undefined): string[] | null {
    if (!selector) return [];
    const chain = selector.split(FRAME_CHAIN_SEP).map((segment) => segment.trim()).filter(Boolean);
    if (!chain.length) return [];
    return chain.length > MAX_FRAME_DEPTH ? null : chain;
}

/**
 * 生成「定位目标文档根」的前置片段：默认主帧，给了 frameSelector 就逐层下钻到该 frame 的 document。
 *
 * 实测（第 56 轮单层、第 57 轮两层 + frameset，均 http 同源、真实 Chrome）：
 * - `browser_evaluate` 只在**主帧**执行，主帧 `document.querySelector('#matrix tbody tr')` 得到 0 行
 *   （F1: hostSeesMatrix=0），而子帧内容确实在页面里（matrix tbody 实际 3 行）——旧实现据此报
 *   `next-not-found / table-not-found`，主帧小表却被当结果采走（F3: rows=1 却 status=ok）。
 * - `frameEl.contentDocument` 与 `window.frames[0].document` 在 **http(s) 同源可达**（实测都 OK:3）；
 *   跨域或 `file://`（Chrome 逐文件隔离 origin）时 `contentDocument` 为 null、`frames[i].document` 抛 SecurityError。
 * - 下钻链可循环套用（D1：`['#mid', '#inner']` 取到深层 3 行，深层按钮点击后 303ms 判定重绘，
 *   `pointerEvents` 需按该元素自己文档的 `defaultView` 取）——因此第 57 轮起支持多层。
 * 这里逐层 try/catch 并带出失败层号，让宿主能如实报「第几层没命中 / 第几层不可达」，
 * 而不是静默采错表或笼统报「选择器写错」。
 */
function frameRootPrelude(plan: CollectPlan): string {
    const chain = plan.frameChain;
    if (!chain.length) return '    let rootDoc = document;\n    const frameDepth = 0;';
    const list = chain.map((segment) => lit(segment)).join(', ');
    return `    let rootDoc = document;
    const frameChain = [${list}];
    for (let fi = 0; fi < frameChain.length; fi += 1) {
        const frameEl = rootDoc.querySelector(frameChain[fi]);
        if (!frameEl) return { ok: false, reason: 'frame-not-found', frameLevel: fi + 1 };
        let frameDoc = null;
        try { frameDoc = frameEl.contentDocument || (frameEl.contentWindow && frameEl.contentWindow.document); } catch (e) { frameDoc = null; }
        if (!frameDoc || typeof frameDoc.querySelector !== 'function') return { ok: false, reason: 'frame-unreachable', frameLevel: fi + 1 };
        rootDoc = frameDoc;
    }
    const frameDepth = ${chain.length};`;
}

/**
 * 目标文档里「还有子帧含表格」的个数 —— 只在有下钻链时注入。
 * 只作提示用（可能停在了浅一层），取不到时静默算 0，绝不影响主流程；
 * 未传 frameSelector 时宿主本来就用 frameCount 提示「从主文档取表」，不必再扫一遍子帧。
 */
const CHILD_FRAME_TABLE_PROBE = `    let childFrameTables = 0;
    try {
        const framesIn = rootDoc.querySelectorAll('iframe, frame');
        for (let ci = 0; ci < framesIn.length; ci += 1) {
            try {
                const cd = framesIn[ci].contentDocument;
                if (cd && cd.querySelectorAll('table').length > 0) childFrameTables += 1;
            } catch (e) { /* 跨域子帧按不可见处理 */ }
        }
    } catch (e) { childFrameTables = 0; }`;

/** 无下钻链时返回常量 0，保持主帧路径的脚本与第 56 轮一致（不多做 DOM 扫描） */
function childFrameTablesProbe(plan: CollectPlan): string {
    return plan.frameChain.length ? CHILD_FRAME_TABLE_PROBE : '    const childFrameTables = 0;';
}

/**
 * 生成「取当前页表格」的 evaluate 脚本。
 * 返回 `{ ok, headers, rows, url }`；找不到表格/子帧不可达时返回 `{ ok:false, reason }`，
 * 让宿主能把「选择器写错」「表格在跨域 iframe 里」与「页面没数据」区分开，而不是静默采错表。
 */
export function buildCollectPageScript(plan: CollectPlan): string {
    const tableSel = plan.tableSelector ? lit(plan.tableSelector) : "'table'";
    return `() => {
${frameRootPrelude(plan)}
    const table = rootDoc.querySelector(${tableSel});
    if (!table) return { ok: false, reason: 'table-not-found' };
    const headers = [...table.querySelectorAll('thead th')].map((th) => th.innerText.trim());
    const bodyRows = [...table.querySelectorAll('tbody tr')];
    const rows = bodyRows
        .map((tr) => [...tr.children].map((td) => td.innerText.trim()))
        .filter((cells) => cells.some((cell) => cell !== ''));
    // 把「本次实际取的是哪个表」暴露给宿主：旧实现静默取第一个 table，
    // 主文档另有小表/布局表时（实测 F3 采到 1 行的单据表）模型无从察觉目标矩阵被跳过。
    // childFrameTables：本次停留的文档里是否还有含表格的子帧 —— 嵌套页面（第 57 轮）容易
    // 只下钻到中间层就开采，浅层文档本身可能也有表格，必须给宿主提示线索。
${childFrameTablesProbe(plan)}
    return {
        ok: true, headers, rowCount: rows.length, rows,
        url: String(rootDoc.URL || location.href || ''),
        tableCount: rootDoc.querySelectorAll('table').length,
        frameCount: document.querySelectorAll('iframe, frame').length,
        frameDepth,
        childFrameTables,
    };
}`;
}

/**
 * 生成「点下一页 + 等重绘 + 返回该页数据」的单步脚本。
 *
 * 关键点（均有实测支撑）：
 * - 不用快照 ref：按 `nextSelector` 或可见文本匹配按钮，避开第 50/51 轮的 ref 作废面；
 * - 以「首格文本或 tbody 内容变化」判定重绘完成，适配 DWR/JSP 的异步刷新；
 * - 按钮缺失/禁用/等待超时分别返回可区分的 reason，供宿主判定「到底」还是「异常」；
 * - 重绘后直接在同一脚本里取数，省一次往返。
 */
export function buildAdvancePageScript(plan: CollectPlan): string {
    const tableSel = plan.tableSelector ? lit(plan.tableSelector) : "'table'";
    const findNext = plan.nextSelector
        ? `rootDoc.querySelector(${lit(plan.nextSelector)})`
        : `(() => {
            const pattern = new RegExp(${lit(plan.nextText || DEFAULT_NEXT_TEXT)}, 'i');
            const nodes = [...rootDoc.querySelectorAll('button, a, [role="button"], .next, .pager-next, li.next a, a.next, span.next')];
            return nodes.find((el) => pattern.test((el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('rel') || '').trim())) || null;
        })()`;
    return `() => {
${frameRootPrelude(plan)}
    const readTable = () => {
        const t = rootDoc.querySelector(${tableSel});
        if (!t) return null;
        const headers = [...t.querySelectorAll('thead th')].map((th) => th.innerText.trim());
        const rows = [...t.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.innerText.trim())).filter((cells) => cells.some((cell) => cell !== ''));
        return { headers, rows, rowCount: rows.length, url: String(rootDoc.URL || location.href || '') };
    };
    const next = ${findNext};
    if (!next) return { ok: false, reason: 'next-not-found' };
    const disabled = next.disabled === true
        || next.getAttribute('aria-disabled') === 'true'
        || next.getAttribute('disabled') !== null
        || next.classList.contains('disabled')
        || next.classList.contains('pager-btn-disabled')
        || (() => {
            // 子帧元素要用它自己文档的 defaultView 取样式，主帧的 getComputedStyle 跨文档不可靠
            try {
                const view = next.ownerDocument && next.ownerDocument.defaultView;
                return view ? view.getComputedStyle(next).pointerEvents === 'none' : getComputedStyle(next).pointerEvents === 'none';
            } catch (e) { return false; }
        })();
    if (disabled) return { ok: false, reason: 'next-disabled' };
    const stateOf = () => {
        const t = rootDoc.querySelector(${tableSel});
        if (!t) return null;
        const body = t.querySelector('tbody');
        const first = t.querySelector('tbody tr td');
        return { html: body ? body.innerHTML : '', first: first ? first.innerText.trim() : '', count: t.querySelectorAll('tbody tr').length };
    };
    const before = stateOf();
    if (!before) return { ok: false, reason: 'table-not-found' };
    next.click();
    return new Promise((resolve) => {
        const started = Date.now();
        const bail = () => {
            const snapshot = readTable();
            resolve(Object.assign({ ok: true, changed: false, reason: 'no-repaint', elapsedMs: Date.now() - started },
                snapshot || { headers: [], rows: [], rowCount: 0, url: String(location.href || '') }));
        };
        const timer = setTimeout(bail, ${Math.max(200, plan.pageWaitMs)});
        const tick = () => {
            const now = stateOf();
            if (!now) { clearTimeout(timer); return bail(); }
            if (now.html !== before.html || now.first !== before.first || now.count !== before.count) {
                clearTimeout(timer);
                const snapshot = readTable();
                return resolve(Object.assign({ ok: true, changed: true, elapsedMs: Date.now() - started },
                    snapshot || { headers: [], rows: [], rowCount: 0, url: String(location.href || '') }));
            }
            if (Date.now() - started >= ${Math.max(200, plan.pageWaitMs)}) { clearTimeout(timer); return bail(); }
            setTimeout(tick, 50);
        };
        tick();
    });
}`;
}

/**
 * 整行指纹：用 `\u0001` 连接 —— 数据里几乎不会出现该控制符，比 JSON.stringify 便宜且不会因
 * 单元格内的引号/逗号产生歧义。
 */
export function rowFingerprint(row: readonly string[]): string {
    return `r:${row.join('\u0001')}`;
}

/**
 * 行主键：优先取主键列，取不到（越界/空值）退回整行指纹。
 */
function findKeyColumnIndex(keyColumn: string, headers: readonly string[]): number {
    const lower = keyColumn.toLowerCase();
    for (let index = 0; index < headers.length; index += 1) {
        const header = headers[index] ?? '';
        if (header.toLowerCase() === lower || header.includes(keyColumn)) return index;
    }
    return -1;
}

function rowKeyAt(
    row: readonly string[],
    keyColumn: string | number,
    keyIndex: number,
): string | null {
    if (keyIndex < 0) return null;
    const value = (row[keyIndex] ?? '').trim();
    return value ? `k:${keyColumn}=${value}` : null;
}

export function rowKey(row: readonly string[], keyColumn: string | number, headers: readonly string[]): string {
    const keyIndex = typeof keyColumn === 'string'
        ? findKeyColumnIndex(keyColumn, headers)
        : keyColumn;
    return rowKeyAt(row, keyColumn, keyIndex) ?? rowFingerprint(row);
}

export interface DedupeResult {
    fresh: string[][];
    duplicates: number;
    /** 主键相同但整行不同而被保留的行数（说明该列不是唯一标识，见下方口径说明） */
    keyConflicts: number;
}

/**
 * 跨页去重。
 *
 * 【口径（第 56 轮真实 Chrome 实测修正）】
 * - 默认：只有**整行完全相同**才算重复。分页边界重叠时同一行会原样再出现一次，整行判重
 *   正好覆盖这种场景，且不会误删任何内容不同的行。
 * - 旧实现按 `keyColumn` 判重，在「主键列并非唯一标识」的表上是**静默丢数据**：
 *   贴现利率矩阵两页的「期限」都是 3M/6M/1Y，只有利率值不同，实测 `pages=2 rows=3 dup=3`
 *   且 status=ok —— 第 2 页整页被当作重复丢弃。信贷审批、贸易背景审查里的
 *   「客户号 + 多笔单据」「机构 + 多期限利率」都是同类结构。
 * - 因此这里保留主键信息仅用于**统计冲突**：同键不同内容时照常落盘，并累计 `keyConflicts`
 *   供上层告警（提示该列不是唯一键，如确需按键去重可显式传 `dedupe=key`）。
 *
 * `dedupe='key'`：恢复旧的按主键判重口径（同键只留首次出现），供用户明确确认主键唯一时使用。
 */
export function dedupeRows(
    rows: readonly (readonly string[])[],
    headers: readonly string[],
    keyColumn: string | number,
    seen: Set<string>,
    dedupe: 'row' | 'key' = 'row',
): DedupeResult {
    const fresh: string[][] = [];
    let duplicates = 0;
    let keyConflicts = 0;
    // 表头解析一次即可；旧实现每行都 findIndex 扫表头（宽表 × 大行数时是 O(rows × cols) 的无谓开销）
    const keyIndex = typeof keyColumn === 'string'
        ? findKeyColumnIndex(keyColumn, headers)
        : keyColumn;

    if (dedupe === 'key') {
        for (const row of rows) {
            const key = rowKeyAt(row, keyColumn, keyIndex) ?? rowFingerprint(row);
            if (seen.has(key)) {
                duplicates += 1;
                continue;
            }
            seen.add(key);
            fresh.push([...row]);
        }
        return { fresh, duplicates, keyConflicts };
    }

    for (const row of rows) {
        const fingerprint = rowFingerprint(row);
        if (seen.has(fingerprint)) {
            duplicates += 1;
            continue;
        }
        seen.add(fingerprint);
        // 主键标记另用前缀存放，与整行指纹互不占用（指纹恒以 `r:` 开头）。
        // 主键回退成整行指纹时无需再登记，省一半集合条目。
        const key = rowKeyAt(row, keyColumn, keyIndex);
        if (key) {
            const marker = `\u0002key\u0002${key}`;
            if (seen.has(marker)) keyConflicts += 1;
            else seen.add(marker);
        }
        fresh.push([...row]);
    }
    return { fresh, duplicates, keyConflicts };
}

/**
 * 回灌给模型的预览单元格长度上限（第 62 轮）。
 *
 * 第 55 轮的注释写着「刻意不包含数据本身」，但实际只约束了**预览行数**（5 行），
 * 单元格长度从来没有任何约束：采集按 `body.innerText` 整行取数，信贷/贸易单据表的
 * 备注、审查意见、摘要列单格上千字很常见（本仓库表单值上限就是 2000 字），
 * 5 行 × 30 列 × 2000 字可达**数十万字符**；而宿主自定义工具的对象结果**不过第 49 轮
 * 模型输出预算**（`boundPlaywrightModelText` 只处理字符串，第 61 轮实测 707364 字符）。
 * 因此这里只压「回灌形态」，CSV/JSON 落盘文件保留原值。
 */
export const MAX_PREVIEW_CELL_CHARS = 120;

/** 预览单元格裁剪：空白压成单空格（否则一行预览被换行撑成多行，破坏表格形态） */
export function clipPreviewCell(value: string, limit = MAX_PREVIEW_CELL_CHARS): string {
    const raw = String(value ?? '');
    const text = /\s/.test(raw) ? raw.replace(/\s+/g, ' ').trim() : raw;
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}…(+${text.length - limit}字)`;
}

/** 摘要里列名行的总长度上限：宽表（贴现利率矩阵上百列）整份列名回灌没有价值 */
export const MAX_SUMMARY_HEADER_CHARS = 600;

/** 列名摘要（第 62 轮）：给出全量列数，只回前若干列且总长度封顶 */
export function formatHeaderSummary(headers: readonly string[]): string {
    const shown: string[] = [];
    let used = 0;
    for (const header of headers) {
        const cell = clipPreviewCell(header, 60);
        const extra = (shown.length ? ' | ' : '') + cell;
        if (used + extra.length > MAX_SUMMARY_HEADER_CHARS) break;
        shown.push(cell);
        used += extra.length;
    }
    const omitted = headers.length - shown.length;
    return `列（${headers.length}）：${shown.join(' | ')}` + (omitted > 0 ? ` …（另有 ${omitted} 列未列出）` : '');
}

/** RFC4180：含引号/逗号/换行时加引号并转义内部引号 */
export function escapeCsvCell(value: string): string {
    const raw = value ?? '';
    const needsQuote = /[",\r\n]/.test(raw);
    const body = needsQuote ? raw.replace(/"/g, '""') : raw;
    return needsQuote ? `"${body}"` : body;
}

/**
 * CSV 公式注入防护（只挡真会被执行的形态，不破坏数据保真）。
 *
 * - `=` / `@` / 制表符 / CR 开头：Excel·WPS 导入时会当公式执行，一律加 `'` 前缀；
 * - `+` / `-` 开头：**只有像公式时才挡**。信贷/贸易数据里 `-1,200.50`（负金额）、
 *   `+86 13800000000`（国际号码）、贴现利率的负利率都是正常数据，
 *   加前缀会让 Excel 把撇号显示出来、等于改了用户的数，所以要求后文出现
 *   字母 / 括号 / 再运算符（如 `-SUM(A1)`、`-1+1`）才判定为公式载荷。
 */
export function guardCsvFormulaCell(value: string): string {
    const raw = value ?? '';
    if (!raw) return raw;
    const first = raw.charCodeAt(0);
    // 绝大多数普通单元格首字符不是公式前缀，避免每个格子跑两条正则
    if (first !== 61 /* = */ && first !== 64 /* @ */ && first !== 9 /* \t */ && first !== 13 /* \r */
        && first !== 43 /* + */ && first !== 45 /* - */) {
        return raw;
    }
    if (first === 61 || first === 64 || first === 9 || first === 13) return `'${raw}`;
    const rest = raw.slice(1);
    const looksLikeFormula = /[A-Za-z('"`]|[-+*/^&=]/.test(rest);
    return looksLikeFormula ? `'${raw}` : raw;
}

export function toCsv(rows: readonly (readonly string[])[], options: { guardFormula?: boolean } = {}): string {
    const guardFormula = options.guardFormula !== false;
    let out = '';
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
        if (rowIndex > 0) out += '\r\n';
        const row = rows[rowIndex];
        for (let cellIndex = 0; cellIndex < row.length; cellIndex += 1) {
            if (cellIndex > 0) out += ',';
            const cell = row[cellIndex];
            const value = guardFormula ? guardCsvFormulaCell(cell) : cell;
            out += escapeCsvCell(value);
        }
    }
    return out;
}

/** 追加写盘时只在文件为空/新建时补表头与 UTF-8 BOM（BOM 保证 Excel 正确识别中文） */
export function buildCsvChunk(
    rows: readonly (readonly string[])[],
    headers: readonly string[],
    isFirstChunk: boolean,
    options: { guardFormula?: boolean } = {},
): string {
    let out = '';
    if (isFirstChunk) {
        out = '\ufeff';
        if (headers.length) out += `\r\n${toCsv([headers], options)}`;
        if (rows.length) out += `\r\n${toCsv(rows, options)}`;
        return `${out}\r\n`;
    }
    if (rows.length) return `${toCsv(rows, options)}\r\n`;
    return '';
}

/** 表头变化提示（翻页后列数/列名不一致，说明选择器命中了多个表或页面结构变了） */
export function headersChanged(prev: readonly string[] | null, next: readonly string[]): boolean {
    if (!prev) return false;
    if (prev.length !== next.length) return true;
    return prev.some((header, index) => header !== next[index]);
}

/**
 * 采集文件名前缀。
 *
 * 主机名对 `file://`（本地页面、离线渲染的发票/单据 HTML）为空，直接沿用会全部退化成
 * `unknown-host-<时间戳>.csv`，多份本地留证就无法区分。这里无主机时退回文件名，
 * 再不行才用兜底词。纯字符串处理，不碰 fs。
 */
export function collectionLabel(url: string | undefined): string {
    const raw = String(url || '').trim();
    if (!raw) return 'page';
    let host = '';
    let pathname = '';
    try {
        const parsed = new URL(raw);
        host = parsed.host;
        pathname = decodeURIComponent(parsed.pathname || '');
    } catch {
        // 相对/畸形 URL：先去掉协议前缀再取最后一段，避免把 `http:` 这种残渣当名字
        pathname = raw.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
    }
    if (host) return host;
    const last = pathname.split('/').filter(Boolean).pop() || '';
    // 顺序要紧：先剥前导点再剥扩展名，否则 `.hidden` 会被当成扩展名整个吃掉
    const stem = last.replace(/^\.+/, '').replace(/\.[A-Za-z0-9]{1,8}$/, '');
    return stem || 'page';
}

export interface CollectSummaryInput {
    pages: number;
    rowsCollected: number;
    duplicates: number;
    /** 同主键不同内容的行数（仅 row 口径统计），>0 说明该列不是唯一标识 */
    keyConflicts?: number;
    stopReason: string;
    truncated: boolean;
    file?: string;
    jsonFile?: string;
    headers: readonly string[];
    elapsedMs: number;
    warnings: readonly string[];
    error?: string;
}

/** 预览每行最多列出的列数：200 列的贴现矩阵只回前 8 列，其余让模型读 CSV */
export const MAX_PREVIEW_COLUMNS = 8;
/** 预览单行字符硬顶：120 字/格 × 8 列仍可到 1000 字，再压一道整行上限 */
export const MAX_PREVIEW_ROW_CHARS = 600;

/**
 * 返回给模型的摘要。
 * 刻意**不包含数据本身**（第 49 轮输出预算口径）：只给计数、去重结果、落盘路径与前几行预览，
 * 10 页 × 500 行的表也不会把上下文撑爆。
 */
export function formatCollectSummary(
    input: CollectSummaryInput,
    previewRows: readonly (readonly string[])[],
    previewLimit = 5,
): string {
    const lines: string[] = [];
    lines.push(`分页采集结束：共读取 ${input.pages} 页，去重后保留 ${input.rowsCollected} 行`
        + (input.duplicates ? `（丢弃整行重复 ${input.duplicates} 行）` : '')
        + `，原因 ${input.stopReason}，耗时 ${(input.elapsedMs / 1000).toFixed(1)}s。`);
    // 主键冲突必须显式说明：只报「丢弃重复 0 行」会让模型以为没有重叠，
    // 而第 56 轮矩阵类表格恰恰是「主键重复但数据不同」——不说清就会被误读成脏数据。
    if (input.keyConflicts) {
        lines.push(`其中 ${input.keyConflicts} 行与前面某页的主键相同但内容不同，已全部保留（默认按整行判重，未丢数据）。`);
    }
    if (input.headers.length) lines.push(formatHeaderSummary(input.headers));
    if (input.file) lines.push(`CSV 已落盘：${input.file}`);
    if (input.jsonFile) lines.push(`JSON 已落盘：${input.jsonFile}`);
    if (input.truncated) {
        lines.push('⚠️ 已触及预算上限并提前停止（truncated=true）：请调大 maxPages/maxRows，或缩小采集范围后分批再采。');
    }
    for (const warning of input.warnings) lines.push(`注意：${warning}`);
    if (input.error) lines.push(`错误：${input.error}`);
    if (previewRows.length) {
        lines.push(`前 ${Math.min(previewLimit, previewRows.length)} 行预览：`);
        // 第 62 轮：预览**行数**有上限（5 行），但**单元格长度从来没有任何约束**——
        // 采集结果按 `body.innerText` 整行取回，备注/摘要/JSON 列单格上千字很常见，
        // 5 行宽表实测可把摘要本身撑到数万字符；而宿主自定义工具的对象结果
        // **不过第 49 轮的模型输出预算**（`boundPlaywrightModelText` 只处理字符串），
        // 所以这里不截断就真的整份回灌。CSV/JSON 落盘文件保留原值，只压回灌形态。
        // 注意必须写显式箭头：`row.map(clipPreviewCell)` 会把 (value, index, array) 三参传入，
        // index 顶掉 limit，第 0 个单元格直接被裁成空串（写用例时当场暴露）。
        // 第 63 轮：单元格封顶之外还要封**列数与整行长度**——200 列 × 120 字/格 × 5 行
        // 实测仍有 132695 字符，等于绕过模型预算整份回灌；这里只列前 MAX_PREVIEW_COLUMNS 列，
        // 超过 MAX_PREVIEW_ROW_CHARS 立即停并如实标注还有多少列没列出。
        for (const row of previewRows.slice(0, previewLimit)) {
            const cells: string[] = [];
            let used = 0;
            for (let column = 0; column < row.length && column < MAX_PREVIEW_COLUMNS; column += 1) {
                const cell = clipPreviewCell(row[column] ?? '');
                const extra = (cells.length ? ' | ' : '') + cell;
                if (used + extra.length > MAX_PREVIEW_ROW_CHARS) break;
                cells.push(cell);
                used += extra.length;
            }
            const omittedColumns = row.length - cells.length;
            lines.push(cells.join(' | ')
                + (omittedColumns > 0 ? ` …（另有 ${omittedColumns} 列，见 CSV）` : ''));
        }
    }
    lines.push('需要更多行请读上面的文件，不要要求重新采集整表。');
    return lines.join('\n');
}
