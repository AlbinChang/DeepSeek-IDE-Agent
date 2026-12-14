/**
 * 第 60 轮：机构树 / 级联关联选择的宿主侧编排（纯函数层）。
 * 第 61 轮：真实链路复验后重写树展开算法（见下方「第 61 轮实测」）。
 *
 * 【为什么值得做在宿主侧】真实 Chrome + @playwright/mcp 0.0.75 实测（第 60 轮 P1/P2）：
 * - 折叠状态的子节点**完全不进快照**（P1: 初始快照 310 字符、`snapHasLeaf=false`；按提示词
 *   推荐的「点箭头 → 重快照」逐级展开，两轮快照各 429 字符仍 `hasLeaf=false`），
 *   因为上游快照按可见性/无障碍树出节点。模型只能靠 DOM 才能看到隐藏行。
 * - 同一次 `browser_evaluate` 里「循环点展开箭头 + 收集节点」**可行**：P2 实测 1028ms 内
 *   `clicks=3` 展开全部、取到全部 6 个节点（含 3 个叶子 checkbox）。
 * - 级联（省→市→支行）的异步刷新可以在脚本内轮询判定：P3 实测 `waited=150ms` 拿到
 *   `cityOpts=[Nanjing,Suzhou]`、二级 `waited=175ms` 拿到 `branchOpts=[NJ-B1,NJ-B2]`。
 *
 * 【第 61 轮实测（真实宿主链路：生产 spawner + @playwright/mcp + Chrome）】
 * - C2: ElementUI 的 div 型树（`<i class="el-tree-node__expand-icon el-icon-caret-right">` 空文本、
 *   无 aria、事件走委托）旧实现**整棵采不到**：DOM 39 个节点、12 个折叠，工具却回
 *   `status:ok、nodeCount:0、clicks:0、warnings:[]`。根因：节点只认 `li`，箭头又要求元素
 *   自带 onclick 或 A/BUTTON 才算可点（委托监听下永远为假）。
 * - C4: 4662 节点的树用默认参数 `clicks=0、rounds=0、truncated=true` —— 隐藏行本就在 DOM 里，
 *   首趟采集即撞 maxNodes 上限，而展开循环的条件是 `!truncated`，于是**一次都没展开**就返回。
 *   放宽 maxNodes 后又因「每轮把全部箭头再点一遍」变成 `clicks=47430、42.4s`。
 * - C3: 箭头字形不切换的老系统（DWR/JSP 图片按钮不换图）下，重复点击使开合震荡，
 *   实测 `rounds=8（打满）、clicks=96（12 个箭头各点 8 次）、openSubs=0` —— 最终停在**全折叠**。
 * - C5: 宿主自定义工具的对象结果不过模型输出预算（`boundPlaywrightModelText` 只处理字符串），
 *   实测单次 `browser_tree_expand` 回灌 **707364 字符**。
 * 因此本版：节点候选覆盖 div 型树、箭头按 class/字形/aria 且允许委托监听、
 * 已点过的箭头不再点（WeakSet）、轮询只看「发现节点数」这种廉价计数、
 * 记录条数上限不再阻断展开、区分「发现总数 / 已回清单」并回传折叠残留与预算耗尽标记。
 *
 * 本文件只负责**入参归一、浏览器端脚本生成、结果口径归并、摘要文本**，不碰浏览器；
 * 编排与落盘在适配层（BrowserMcpAdapter），与第 55 轮 PlaywrightPagination.ts 同一分层。
 */

/** 复用第 57 轮口径：下钻链分隔符每段相对上一层文档 */
import { MAX_FRAME_DEPTH, parseFrameChain } from './PlaywrightPagination.js';

export { MAX_FRAME_DEPTH, parseFrameChain };

/** 下钻链层数上限的文案常量（宿主报错引用，避免多处硬编码同一个数字） */
export const FRAME_CHAIN_DEPTH_LIMIT = MAX_FRAME_DEPTH;

/** 一轮「点展开 → 等重绘」的等待上限；实测同级刷新在 150–305ms 内完成 */
export const DEFAULT_TREE_ROUND_WAIT_MS = 3_000;
export const MAX_TREE_ROUND_WAIT_MS = 10_000;

/** 展开轮次硬上限（每轮把当前所有「未点过且仍是折叠态」的箭头点一遍） */
export const MAX_TREE_ROUNDS = 40;

/**
 * 回灌给模型的清单条数上限（硬顶）。
 * 第 61 轮 C5 实测：`maxNodes` 允许 20000 且 inlineNodes 直接取 `slice(0, maxNodes)`，
 * 单次调用把 **707364 字符**塞进上下文；宿主对象结果不受第 49 轮 16000 字符预算约束
 * （`boundPlaywrightModelText` 只处理字符串），所以这里必须自带硬顶，超出部分由适配层落盘。
 */
export const MAX_TREE_NODES_INLINE = 200;

/** 节点总数硬上限（发现并记录的上限，防止把整棵行政区域树留在内存里） */
export const MAX_TREE_NODES_HARD = 20_000;

/**
 * 点击次数硬上限。第 61 轮 C4 实测无上限时 47430 次点击；即使已按「点过的不再点」去重，
 * 仍要给异常页面（点击又动态造出箭头的树）留一道闸。
 */
export const DEFAULT_TREE_MAX_CLICKS = 3_000;
export const MAX_TREE_CLICKS = 20_000;

/** 整体预算默认值 / 硬上限（见 `resolveTreeEvaluateTimeout`：必须小于传输层预算） */
export const DEFAULT_TREE_DEADLINE_MS = 120_000;
export const MAX_TREE_DEADLINE_MS = 240_000;

/**
 * 传输层在第 61 轮必须比脚本内部预算更长，否则会出现「宿主先把调用杀掉」：
 * `PlaywrightWorkerClient` 收到 `tool_timeout` 会置 `connected=false` 并 `scheduleRecovery`
 * （浏览器重启，丢标签页、未提交表单与会话型登录态）。
 * 旧实现 `Math.min(180_000, deadlineMs + 20_000)` 而 `deadlineMs` 上限 600_000 → 必然错配。
 */
export const TREE_TRANSPORT_GRACE_MS = 30_000;

/** 树脚本传输层超时 = 脚本预算 + 余量（绝不钳到预算之下） */
export function resolveTreeEvaluateTimeout(deadlineMs: number): number {
    const budget = Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : DEFAULT_TREE_DEADLINE_MS;
    return budget + TREE_TRANSPORT_GRACE_MS;
}

/** 级联字段轮次上限 */
export const DEFAULT_CASCADE_MAX_LEVELS = 8;
export const MAX_CASCADE_MAX_LEVELS = 16;

/** 级联预算默认值 / 硬上限 / 传输层余量（同 resolveTreeEvaluateTimeout 的教训） */
export const DEFAULT_CASCADE_LEVEL_WAIT_MS = 5_000;
export const MAX_CASCADE_LEVEL_WAIT_MS = 15_000;
export const DEFAULT_CASCADE_DEADLINE_MS = 90_000;
export const MAX_CASCADE_DEADLINE_MS = 180_000;

export function resolveCascadeEvaluateTimeout(deadlineMs: number): number {
    const budget = Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : DEFAULT_CASCADE_DEADLINE_MS;
    return budget + TREE_TRANSPORT_GRACE_MS;
}

/** 勾选路径分段连接符（`总部/分部A/支行A1`） */
export const TREE_PATH_SEP = '/';

/** 节点状态枚举 */
export type TreeNodeState = 'checked' | 'unchecked' | 'unknown';

export interface TreeNode {
    /** 从根到该节点的路径文本（`TREE_PATH_SEP` 连接） */
    path: string;
    /** 该节点自身文本 */
    text: string;
    depth: number;
    state: TreeNodeState;
    /** 祖先节点文本（不含自身），用于"选到某节点"时核对层级 */
    ancestors: string[];
}

export interface TreePlan {
    /** 树根 CSS 选择器；缺省自动探测（ul.tree / .ztree / .el-tree / 第一个 ul） */
    rootSelector?: string;
    /** 节点 CSS 选择器；缺省按 li/[role=treeitem]/.el-tree-node/.ant-tree-treenode 等识别 */
    nodeSelector?: string;
    /** 展开箭头 CSS 选择器；缺省按字形/折叠 class/aria-expanded 识别（含事件委托型） */
    toggleSelector?: string;
    /** 目标节点文本（包含匹配，不区分大小写）；命中即停止展开 */
    targetText?: string;
    /** 下钻链（每段相对上一层文档，`>>` 分隔） */
    frameSelector?: string;
    frameChain: string[];
    frameChainError: boolean;
    /** 命中目标后的动作：none 只取清单；click 点节点文本；check 勾选该节点的 checkbox */
    select: 'none' | 'click' | 'check';
    /** 只返回叶子节点 */
    leafOnly: boolean;
    /** 记录清单条数上限（默认 200，可提高以取更多节点，但回灌仍受 MAX_TREE_NODES_INLINE 硬顶） */
    maxNodes: number;
    /** 点击次数上限（异常页面防失控） */
    maxClicks: number;
    /** 单轮等待上限（点完箭头后轮询发现节点数增长） */
    roundWaitMs: number;
    /** 展开轮次上限 */
    maxRounds: number;
    deadlineMs: number;
}

const clampInt = (raw: unknown, fallback: number, min: number, max: number): number => {
    // 「没传」与「传了 0/空串」必须区分：`Number('')` 与 `Number(undefined→'')` 分别是 0 与 NaN，
    // 若只判 isFinite，未传参会被当成 0 钳到下界（实测把 maxNodes 缺省变成 1、预算变成下限）。
    if (raw === undefined || raw === null) return fallback;
    if (typeof raw === 'string' && !raw.trim()) return fallback;
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
};

const optionalText = (raw: unknown): string | undefined => {
    const value = typeof raw === 'string' ? raw.trim() : '';
    return value || undefined;
};

/** JS 字面量编码：选择器/文本一律走 JSON，避免引号与反斜杠破坏脚本 */
const lit = (value: string | number): string => JSON.stringify(String(value));

/**
 * 归一 `browser_tree_expand` 入参。
 * 越界值一律钳到区间而不是报错，避免模型因一个数字被拒后反复瞎试；
 * 但 frame 链段数越界必须标错（截断会静默停在浅层，与第 56 轮同类危害）。
 */
export function normalizeTreePlan(params: Record<string, unknown>): TreePlan {
    const chain = parseFrameChain(optionalText(params.frameSelector ?? params.iframeSelector));
    return {
        rootSelector: optionalText(params.rootSelector),
        nodeSelector: optionalText(params.nodeSelector),
        toggleSelector: optionalText(params.toggleSelector),
        targetText: optionalText(params.targetText ?? params.text),
        frameSelector: optionalText(params.frameSelector ?? params.iframeSelector),
        frameChain: chain ?? [],
        frameChainError: chain === null,
        select: params.select === 'check' ? 'check' : (params.select === 'click' || params.select === true ? 'click' : 'none'),
        leafOnly: params.leafOnly === true,
        maxNodes: clampInt(params.maxNodes, MAX_TREE_NODES_INLINE, 1, MAX_TREE_NODES_HARD),
        maxClicks: clampInt(params.maxClicks, DEFAULT_TREE_MAX_CLICKS, 1, MAX_TREE_CLICKS),
        roundWaitMs: clampInt(params.roundWaitMs, DEFAULT_TREE_ROUND_WAIT_MS, 200, MAX_TREE_ROUND_WAIT_MS),
        maxRounds: clampInt(params.maxRounds, MAX_TREE_ROUNDS, 1, MAX_TREE_ROUNDS),
        deadlineMs: clampInt(params.deadlineMs, DEFAULT_TREE_DEADLINE_MS, 1_000, MAX_TREE_DEADLINE_MS),
    };
}

/** 「定位目标文档根」前置片段：口径同第 57 轮 frameRootPrelude，报错带层号 */
function frameRootPrelude(chain: string[]): string {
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
 * 生成「展开整棵树并回传节点清单」的浏览器端脚本。
 * 返回 `{ ok, nodes, nodeCount, discovered, collapsedRemaining, deadlineReached, clicks, clicksCapped,
 *   rounds, truncated, targetFound, targetState, actionVerified, frameDepth, ... }`。
 *
 * 关键口径（第 61 轮按实测重做）：
 * - **节点候选覆盖 div 型树**：`li` 之外再认 `[role=treeitem]`、`.el-tree-node`、`.ant-tree-treenode`
 *   等（C2：只认 li 时 ElementUI 树整棵采不到却报 ok）；
 * - **箭头识别允许事件委托**：不再要求元素自带 onclick / 是 A、BUTTON（委托监听下永假），
 *   改按「折叠语义 + 自身可见」判定，并排除已展开形态（`is-expanded` 等）以免反向折叠；
 * - **点过的箭头不再点**（WeakSet）：C3 实测重复点击使老系统开合震荡、最终停在**全折叠**；
 * - **轮询只用廉价计数**：`discovered.size` 增长即判定重绘，不再每 50ms 全量 cloneNode 重扫（C4）；
 * - **记录条数上限不阻断展开**：C4 实测首趟就撞 200 上限导致一次都没展开就返回；
 * - `nodeCount`=DOM 实际发现数、`nodes`=已回清单（受上限约束）、`collapsedRemaining`=仍未展开的节点数，
 *   三者分开，避免把「清单被截断」误读成「树没这么多节点」；
 * - 节点身份用 DOM 元素（Set）而非文本，避免同名节点（多个"营业部"）被合并丢节点；
 * - 折叠态节点也采集（`offsetParent` 只作为 `visible` 标记）—— 隐藏行在 DOM 里存在（第 60 轮 P1）。
 */
export function buildTreeExpandScript(plan: TreePlan): string {
    const rootSel = plan.rootSelector ? lit(plan.rootSelector) : "null";
    const nodeSel = plan.nodeSelector ? lit(plan.nodeSelector) : "null";
    const toggleSel = plan.toggleSelector ? lit(plan.toggleSelector) : "null";
    const target = plan.targetText ? lit(plan.targetText) : "null";
    return `async () => {
${frameRootPrelude(plan.frameChain)}
    const deadline = Date.now() + ${plan.deadlineMs};
    const MAX_NODES = ${plan.maxNodes};
    const MAX_CLICKS = ${plan.maxClicks};
    const ROUND_WAIT = ${plan.roundWaitMs};
    const MAX_ROUNDS = ${plan.maxRounds};
    const SEPARATOR = ${lit(TREE_PATH_SEP)};

    // 节点候选：既认原生 ul/li 树，也认 ElementUI / AntD / Angular / role=tree 的 div 型树。
    // 第 61 轮 C2 真实链路实测：只认 li 时 div 型树整棵采不到，却回 status:ok 且「节点 0 个」。
    const NODE_MATCH = ${nodeSel} || 'li, [role=treeitem], .el-tree-node, .ant-tree-treenode, .tree-node, .dynatree-node, .ztree li';

    let roots = [];
    const rootSel = ${rootSel};
    if (rootSel) {
        roots = Array.from(rootDoc.querySelectorAll(rootSel));
        if (!roots.length) return { ok: false, reason: 'tree-root-not-found', frameDepth: frameDepth, rootSel: rootSel };
    } else {
        const guesses = ['ul.tree', 'ul.ztree', 'ul.ztree_ul', '.ztree', '.tree-demo', '.el-tree', '.el-tree-node',
                         '.ant-tree', '.arco-tree', '[role=tree]', '[role=treeitem]', 'ul', 'div.tree'];
        for (const guess of guesses) {
            const hits = Array.from(rootDoc.querySelectorAll(guess));
            if (hits.length) { roots = hits; break; }
        }
        if (!roots.length) {
            const anyList = Array.from(rootDoc.querySelectorAll('ul, ol'));
            roots = anyList.length ? [anyList[0]] : [];
        }
        if (!roots.length) return { ok: false, reason: 'tree-root-not-found', frameDepth: frameDepth, rootSel: null };
    }

    const toggleSel = ${toggleSel};
    const targetText = ${target};
    const LEAF_ONLY = ${plan.leafOnly === true};
    // 'none' | 'click' | 'check'（实测点节点文本可让只读机构框回填；勾选则针对多选机构的 checkbox）
    const SELECT_MODE = ${lit(plan.select)};
    const SELECT_TARGET = SELECT_MODE !== 'none';

    // 展开箭头的通用形态（第 60 轮 E1 实测：不排除会把箭头字形 +/- 混进节点文本，
    // 路径变成「+ZongHang/+FenHang01/-ZhiXingA」，模型据此匹配的 targetText 全部落空）
    const TOGGLE_GUESS = '.tw, .switch, .toggle, .expand, .tree-ico, .fopen, .fclosed, '
        + '.ico_open, .ico_close, .node_ico, .el-tree-node__expand-icon, .ant-tree-switcher, [aria-expanded]';
    // 折叠语义（class 名）与已展开语义：已展开的必须排除，否则点它会反向折叠（第 61 轮 C3 震荡根因之一）
    const COLLAPSED_HINT = /(ico_close|closed|collaps|fold|fopen|switch|expand|tw\\b|toggle|caret|arrow|chevron|tree-ico)/i;
    const OPENED_HINT = /(is-expanded|expanded|ico_open|is-open|open(ed)?\\b|unfold|expanded_true)/i;
    // 叶子标记（第 61 轮 C2 复验实测）：ElementUI 的 is-leaf、AntD 的 switcher-noop 是「永久无子级」的占位箭头。
    // 不剔除时叶子节点也被当成「有子级且可展开」——leafCount 恒 0，传 leafOnly:true 直接得到空清单，
    // 还会对占位箭头反复点击。必须与可展开箭头区分开。
    const LEAF_HINT = '.is-leaf, [class*="switcher-noop"], [class*="expand-icon-noop"], .no-children, .tree-leaf';
    // 节点自身文本：只走子节点遍历取文本，**不 cloneNode**（第 61 轮 C4 性能复验：
    // 旧实现每发现一个节点就克隆其整棵子树并读 innerText 触发重排，39 个节点的树耗 10.1s）。
    const textCache = new WeakMap();
    const SKIP_TEXT_TAGS = { UL: 1, OL: 1, INPUT: 1, TEXTAREA: 1, SELECT: 1, BUTTON: 1, SCRIPT: 1, STYLE: 1 };
    const ownText = (node) => {
        if (textCache.has(node)) return textCache.get(node);
        let value = '';
        const kids = node.childNodes || [];
        for (let i = 0; i < kids.length; i += 1) {
            const kid = kids[i];
            if (kid.nodeType === 3) { value += kid.nodeValue || ''; continue; }
            if (kid.nodeType !== 1) continue;
            if (SKIP_TEXT_TAGS[kid.tagName]) continue;
            // 子级容器（div 型树的 children 块）与展开箭头都不算节点自身文本
            if (kid.matches && (kid.matches(NODE_MATCH) || kid.matches('[class*="children"], [role=group], .sub'))) continue;
            if (kid.matches && kid.matches(TOGGLE_GUESS)) continue;
            value += kid.textContent || '';
        }
        const cleaned = String(value || '').replace(/\\s+/g, ' ').trim();
        textCache.set(node, cleaned);
        return cleaned;
    };
    // 可点元素按优先级逐个取（第 60 轮 E1 实测：写成「:scope > .lbl, :scope > span」这种
    // 逗号选择器时 querySelector 取的是**文档序**第一个匹配，会命中排在标签前面的箭头 span，
    // 于是点击落在箭头上、页面毫无反应，却仍报 selected:true（谎报成功））
    const ACTION_CANDIDATES = [':scope > .lbl', ':scope > .node-name', ':scope > .tree-name',
        ':scope > .node-text', ':scope > a', ':scope > label',
        '.el-tree-node__content', '.ant-tree-node-content-wrapper', '[role=treeitem]'];
    const pickActionable = (node) => {
        for (const sel of ACTION_CANDIDATES) {
            try {
                const el = node.querySelector(sel);
                // 命中的必须是标签本身：箭头 span 常排在标签前面，点它会只展开不选中
                if (el && !(el.matches && el.matches(TOGGLE_GUESS))) return el;
            } catch (e) { /* 个别内核不认 :scope，跳过该候选继续 */ }
        }
        // 兜底：直接子元素里第一个「非箭头、非子列表、且有自己的文本」的元素
        const kids = Array.from(node.children || []);
        for (const kid of kids) {
            if (kid.tagName === 'UL' || kid.tagName === 'OL') continue;
            if (kid.matches && kid.matches(TOGGLE_GUESS)) continue;
            if (String(kid.textContent || '').trim()) return kid;
        }
        return node;
    };
    const bodyLen = () => {
        try { return String(rootDoc.body.innerText || rootDoc.body.textContent || '').length; } catch (e) { return -1; }
    };
    const isHiddenEl = (el) => {
        try {
            const win = el.ownerDocument.defaultView || window;
            const style = win.getComputedStyle(el);
            if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
        } catch (e) { /* 取不到样式按未隐藏处理 */ }
        return !!el.hidden;
    };
    // 自身是否可测得尺寸（折叠容器里的箭头要等父级展开后才点得动，点隐藏的箭头等于白点）
    const isMeasurable = (el) => {
        try { return !!(el.offsetWidth || el.offsetHeight || (el.getClientRects && el.getClientRects().length)); } catch (e) { return true; }
    };
    const subOf = (node) => {
        try {
            return node.querySelector(':scope > ul, :scope > ol, :scope > .sub, :scope > .el-tree-node__children, :scope > .ant-tree-child-tree, :scope > [class*="children"], :scope > [role=group]');
        } catch (e) { return null; }
    };
    // 叶子占位箭头（is-leaf / switcher-noop）不得算「有子级」：否则 leafCount 恒 0、
    // 传 leafOnly:true 直接得到空清单（第 61 轮 C2 复验实测），还会反复点占位箭头。
    // 第 61 轮 E2E 复验修正：只认**属于该节点自身**的占位箭头 —— 旧写法直接在节点内部
    // 查一个占位标记，会命中后端子节点里的叶子图标，
    // 39 个节点的树全部被判成叶子（实测 leafCount=39、DOM 实际 27）。
    const isLeafMark = (node) => {
        try {
            if (node.matches && node.matches(LEAF_HINT)) return true;
            const marks = node.querySelectorAll ? node.querySelectorAll(LEAF_HINT) : [];
            for (const mark of marks) {
                const owner = mark.closest ? mark.closest(NODE_MATCH) : null;
                if (owner === node) return true;
            }
            return false;
        } catch (e) { return false; }
    };
    const hasKids = (node) => {
        if (isLeafMark(node)) return false;
        return !!subOf(node) || node.getAttribute('aria-expanded') !== null
            || !!(node.querySelector && node.querySelector(TOGGLE_GUESS));
    };

    // 折叠箭头识别（第 61 轮 C2 重写）：显式选择器优先；否则按字形 / 折叠 class / aria-expanded 猜。
    // 关键放宽：**不再要求元素自带 onclick 或是 A/BUTTON** —— 企业系统的展开多走事件委托
    // （document 上挂 handler），旧口径下这类箭头永远不算「可点」，于是 clicks=0、整棵树没展开却报 ok。
    const findToggles = () => {
        let pool = [];
        if (toggleSel) {
            pool = Array.from(rootDoc.querySelectorAll(toggleSel));
        } else {
            pool = Array.from(rootDoc.querySelectorAll(TOGGLE_GUESS + ', i, span, button, a, [class*="expand"], [class*="switch"], [class*="toggle"]'));
        }
        return pool.filter((el) => {
            const glyph = String(el.textContent || '').trim();
            const cls = String(el.className || '');
            const expanded = el.getAttribute ? el.getAttribute('aria-expanded') : null;
            const collapsedByAria = expanded === 'false';
            const looksCollapsed = glyph === '+' || glyph === '>' || glyph === '▶' || glyph === '▸'
                || glyph === '»' || glyph === '＋' || glyph === '右';
            const collapsedByClass = COLLAPSED_HINT.test(cls) && !OPENED_HINT.test(cls);
            if (!collapsedByAria && !looksCollapsed && !collapsedByClass) return false;
            if (OPENED_HINT.test(cls) && !collapsedByAria && !looksCollapsed) return false;
            // 叶子占位箭头不点（点了也不会有子级，纯白耗一次往返）
            try { if (el.matches && el.matches(LEAF_HINT)) return false; } catch (e) { /* 个别内核不认该选择器 */ }
            return isMeasurable(el);
        });
    };

    // 发现集合与记录集合分离：轮询只查 size（不 clone、不读 innerText），
    // 记录条数撞上限也不再阻断展开（第 61 轮 C4：首趟撞 200 上限 → 一次都没展开就返回）。
    const discovered = new Set();
    const recorded = new Set();
    const records = [];
    const elements = [];
    let truncated = false;

    const refreshDiscovered = () => {
        for (const rootEl of roots) {
            if (rootEl.matches && rootEl.matches(NODE_MATCH)) discovered.add(rootEl);
            const found = rootEl.querySelectorAll(NODE_MATCH);
            for (const node of found) discovered.add(node);
        }
        return discovered.size;
    };

    const ancestorsOf = (node) => {
        const chainTexts = [];
        let walk = node.parentElement;
        let guard = 0;
        while (walk && walk !== rootDoc.body && guard < 64) {
            guard += 1;
            if (walk.matches && walk.matches(NODE_MATCH)) {
                const at = ownText(walk);
                if (at) chainTexts.unshift(at);
            }
            walk = walk.parentElement;
        }
        return chainTexts;
    };

    const collect = () => {
        for (const li of discovered) {
            if (recorded.has(li)) continue;
            const text = ownText(li);
            if (!text) continue;
            const ancestors = ancestorsOf(li);
            const cb = li.querySelector(':scope > input[type=checkbox], :scope > label > input[type=checkbox], .el-tree-node__checkbox, [role=checkbox]');
            const state = cb && cb.checked ? 'checked' : (cb ? 'unchecked' : 'unknown');
            const kids = hasKids(li);
            records.push({
                path: ancestors.concat([text]).join(SEPARATOR),
                text: text,
                depth: ancestors.length,
                state: state,
                ancestors: ancestors,
                leaf: !kids,
                hasChildren: kids,
                expanded: kids ? !findSubHidden(li) : null,
                visible: li.offsetParent !== null,
            });
            elements.push(li);
            recorded.add(li);
            if (records.length >= MAX_NODES) { truncated = true; return; }
        }
    };

    // 子列表是否处于隐藏态（class/display 都看，实测上游快照与 class 无关，只看可见性）
    function findSubHidden(node) {
        const sub = subOf(node);
        if (!sub) return false;
        if (isHiddenEl(sub)) return true;
        try {
            const style = (sub.ownerDocument.defaultView || window).getComputedStyle(sub);
            if (style && (style.height === '0px' && style.overflow === 'hidden')) return true;
        } catch (e) { /* 取不到样式按未折叠处理 */ }
        return false;
    }

    // 仍未展开的节点数（不管箭头能不能识别）—— 这是「清单是否完整」的诚实指标
    const countCollapsed = () => {
        let count = 0;
        for (const node of discovered) {
            const sub = subOf(node);
            if (sub && isHiddenEl(sub)) count += 1;
        }
        return count;
    };

    if (!refreshDiscovered()) {
        const tags = [];
        for (const rootEl of roots.slice(0, 8)) {
            const cls = String(rootEl.className || '').trim();
            tags.push(cls ? rootEl.tagName.toLowerCase() + '.' + cls.split(/\\s+/).slice(0, 2).join('.') : rootEl.tagName.toLowerCase());
        }
        return { ok: false, reason: 'tree-nodes-not-found', frameDepth: frameDepth, rootSel: rootSel || null,
                 rootCount: roots.length, sampleNodes: tags.slice(0, 6) };
    }
    collect();

    let clicks = 0;
    let clicksCapped = false;
    let rounds = 0;
    let deadlineReached = false;
    let targetFound = targetText ? records.some((r) => r.text.indexOf(targetText) >= 0) : null;
    const clickedToggles = new WeakSet();

    while (rounds < MAX_ROUNDS) {
        // 命中目标即停（除非还要勾选取值）
        if (targetText && targetFound && !SELECT_TARGET) break;
        if (Date.now() >= deadline) { deadlineReached = true; break; }
        const pending = findToggles().filter((el) => !clickedToggles.has(el));
        if (!pending.length) break;
        const before = discovered.size;
        for (const el of pending) {
            if (Date.now() >= deadline) { deadlineReached = true; break; }
            if (clicks >= MAX_CLICKS) { clicksCapped = true; break; }
            clickedToggles.add(el);
            try { el.click(); clicks += 1; } catch (e) { /* 单个箭头点不动不影响其余 */ }
        }
        rounds += 1;
        // 轮询「发现节点数」是否增长（异步加载的子级），只看计数，不做整树 clone
        const until = Date.now() + ROUND_WAIT;
        let grew = false;
        while (Date.now() < until) {
            if (refreshDiscovered() > before) { grew = true; break; }
            await new Promise((res) => setTimeout(res, 50));
        }
        refreshDiscovered();
        collect();
        targetFound = targetText ? records.some((r) => r.text.indexOf(targetText) >= 0) : null;
        // 没有新节点、且没有未点过的箭头 —— 已无可展开对象，停止（旧口径还会白等满 ROUND_WAIT）
        if (!grew && !findToggles().some((el) => !clickedToggles.has(el))) break;
        if (clicksCapped || deadlineReached) break;
    }

    refreshDiscovered();
    collect();
    const collapsedRemaining = countCollapsed();

    let targetState = null;
    let targetPath = null;
    let selected = false;
    // selected 只表示「点击已发出」；actionVerified 才表示页面确实有反应。
    // 第 60 轮 E1 实测：点击落在展开箭头上时页面毫无变化，却回 selected:true（谎报成功），
    // 模型据此认为机构已选中并继续提交审批单 —— 必须把两者分开回传。
    let actionVerified = false;
    if (targetText) {
        const hit = records.filter((r) => r.text.indexOf(targetText) >= 0);
        if (hit.length) {
            targetPath = hit[0].path;
            targetState = hit[0].state;
            if (hit.length > 1) targetFound = hit.length;
        }
        if (SELECT_TARGET && hit.length) {
            const idx = records.indexOf(hit[0]);
            const li = idx >= 0 ? elements[idx] : null;
            if (li) {
                const boxOf = (node) => node.querySelector(':scope > input[type=checkbox], :scope > label > input[type=checkbox], .el-tree-node__checkbox, [role=checkbox]');
                const bodyBefore = bodyLen();
                try {
                    if (SELECT_MODE === 'check') {
                        const box = boxOf(li);
                        if (box) {
                            // 实测给 value 赋值不会改变勾选，必须点 checkbox 本体（或置 checked 后派发事件）
                            if (!box.checked) box.click();
                            if (!box.checked) {
                                box.checked = true;
                                const w = box.ownerDocument.defaultView || window;
                                box.dispatchEvent(new w.Event('change', { bubbles: true }));
                                box.dispatchEvent(new w.Event('click', { bubbles: true }));
                            }
                            actionVerified = box.checked === true;
                        } else {
                            // 没有 checkbox 就退回点节点标签（单选机构树）
                            pickActionable(li).click();
                            actionVerified = bodyLen() !== bodyBefore;
                        }
                    } else {
                        pickActionable(li).click();
                        actionVerified = bodyLen() !== bodyBefore;
                    }
                    selected = true;
                } catch (e) { selected = false; actionVerified = false; }
                // collect() 按 recorded 去重、不会重读已采集节点的状态，因此动作后的勾选态必须
                // 直接回到该 DOM 元素上取并写回 record，否则 checkedCount/targetState 是动作前的旧值
                // （第 60 轮 E2 实测：页面已 checked:1，工具仍回 checkedCount=0）。
                const boxAfter = boxOf(li);
                if (boxAfter) {
                    const next = boxAfter.checked ? 'checked' : 'unchecked';
                    hit[0].state = next;
                    targetState = next;
                }
            }
        }
    }

    const leafCount = records.filter((r) => r.leaf).length;
    const checkedCount = records.filter((r) => r.state === 'checked').length;
    const returned = LEAF_ONLY ? records.filter((r) => r.leaf) : records;
    const discoveredTotal = discovered.size;

    return {
        ok: true,
        nodes: returned,
        nodeCount: discoveredTotal,
        discovered: discoveredTotal,
        recorded: records.length,
        collapsedRemaining: collapsedRemaining,
        deadlineReached: deadlineReached,
        clicksCapped: clicksCapped,
        leafCount: leafCount,
        checkedCount: checkedCount,
        clicks: clicks,
        rounds: rounds,
        truncated: truncated,
        maxNodes: MAX_NODES,
        targetFound: targetFound,
        targetPath: targetPath,
        targetState: targetState,
        selected: selected,
        actionVerified: actionVerified,
        frameDepth: frameDepth,
        url: String(rootDoc.URL || ''),
    };
}`;
}

export interface TreeProbeResult {
    ok?: boolean;
    reason?: string;
    /** tree-root-not-found / tree-nodes-not-found 时回传实际用过的根选择器，便于模型改对 */
    rootSel?: unknown;
    rootCount?: unknown;
    sampleNodes?: unknown;
    frameLevel?: unknown;
    frameDepth?: unknown;
    nodes?: unknown;
    nodeCount?: unknown;
    discovered?: unknown;
    recorded?: unknown;
    collapsedRemaining?: unknown;
    deadlineReached?: unknown;
    clicksCapped?: unknown;
    leafCount?: unknown;
    checkedCount?: unknown;
    clicks?: unknown;
    rounds?: unknown;
    truncated?: unknown;
    targetFound?: unknown;
    targetPath?: unknown;
    targetState?: unknown;
    selected?: unknown;
    actionVerified?: unknown;
    url?: unknown;
}

const asState = (raw: unknown): TreeNodeState =>
    (raw === 'checked' || raw === 'unchecked' ? raw : 'unknown');

/**
 * 把浏览器端结果归并成宿主口径。
 * 浏览器端偶尔会回 `state:'unknown'` 与 `leaf/hasChildren` 缺失，这里统一补齐，
 * 并给出「目标节点有 N 个同名」这类模型必须知道的歧义信号（多选机构树常见）。
 *
 * 第 61 轮 C5：`inlineNodes` 除受 `maxNodes` 约束外，再加 `MAX_TREE_NODES_INLINE` 硬顶
 * （实测 `maxNodes: 20000` 时单次回灌 707364 字符），差额由适配层落盘后给路径。
 */
export function normalizeTreeResult(payload: TreeProbeResult, plan: TreePlan) {
    const rawNodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    const nodes: TreeNode[] = rawNodes
        .filter((node): node is Record<string, unknown> => !!node && typeof node === 'object')
        .map((node) => ({
            path: String(node.path ?? node.text ?? ''),
            text: String(node.text ?? ''),
            depth: Number.isFinite(Number(node.depth)) ? Number(node.depth) : 0,
            state: asState(node.state),
            ancestors: Array.isArray(node.ancestors) ? node.ancestors.map((a) => String(a)) : [],
        }));

    const targetMatches = Number.isFinite(Number(payload.targetFound)) && Number(payload.targetFound) > 1
        ? Number(payload.targetFound)
        : (payload.targetPath ? 1 : 0);

    const inlineLimit = Math.max(1, Math.min(plan.maxNodes, MAX_TREE_NODES_INLINE));
    const inlineNodes = nodes.slice(0, inlineLimit);
    // 脏计数不得当成有效值，也不得把「有节点却报 0 个」留下（第 61 轮口径校准：
    // 旧实现 `Number(payload.nodeCount ?? nodes.length) || 0` 在 nodeCount='NaN' 时回 0，
    // 而 nodes 里明明有记录 —— 统计与清单自相矛盾，模型据此以为树是空的）。
    const finiteCount = (raw: unknown): number | null => {
        // 只认 number 与非空数字串：`Number([])` 是 0、`Number(true)` 是 1，
        // 不先卡类型就会把脏值当成「有效计数」（实测 `nodeCount: []` 直接归成 0）。
        if (typeof raw !== 'number' && typeof raw !== 'string') return null;
        if (typeof raw === 'string' && !raw.trim()) return null;
        const num = Number(raw);
        return Number.isFinite(num) && num >= 0 ? num : null;
    };
    const discovered = finiteCount(payload.discovered) ?? finiteCount(payload.nodeCount) ?? nodes.length;
    const recorded = finiteCount(payload.recorded) ?? nodes.length;

    return {
        nodes,
        nodeCount: discovered,
        discovered,
        recorded,
        collapsedRemaining: Number(payload.collapsedRemaining ?? 0) || 0,
        deadlineReached: payload.deadlineReached === true,
        clicksCapped: payload.clicksCapped === true,
        leafCount: Number(payload.leafCount ?? 0) || 0,
        checkedCount: Number(payload.checkedCount ?? 0) || 0,
        clicks: Number(payload.clicks ?? 0) || 0,
        rounds: Number(payload.rounds ?? 0) || 0,
        truncated: payload.truncated === true,
        targetFound: Boolean(payload.targetPath) || Number(payload.targetFound ?? 0) > 0,
        targetMatches,
        targetPath: payload.targetPath ? String(payload.targetPath) : null,
        targetState: payload.targetState ? asState(payload.targetState) : null,
        selected: payload.selected === true,
        // 没回传该字段的旧脚本按「未验证」处理，绝不把「点了」当成「选中了」
        actionVerified: payload.actionVerified === true,
        frameDepth: Number(payload.frameDepth ?? 0) || 0,
        url: String(payload.url ?? ''),
        inlineLimit,
        inlineNodes,
        omittedFromInline: Math.max(0, nodes.length - inlineNodes.length),
    };
}

/**
 * 摘要文本：只给统计 + 前若干节点，完整清单靠 `nodes` 字段（且已按硬顶截断）。
 * 沿用第 55 轮「不把整份数据灌回上下文」的口径。
 */
export function formatTreeSummary(
    result: ReturnType<typeof normalizeTreeResult>,
    plan: TreePlan,
    meta: { elapsedMs: number; nodesFile?: string } = { elapsedMs: 0 },
): string {
    const parts: string[] = [];
    const discovered = result.discovered || result.nodeCount;
    // 「已回清单」必须是**实际回灌给模型的条数**（inlineNodes），不是记录总数：
    // 第 61 轮 C5 实测宿主只回 `inlineNodes`，摘要若写记录条数就是「摘要说 4662 条、正文只有 200 条」的自相矛盾。
    parts.push(`发现节点 ${discovered} 个（已回清单 ${result.inlineNodes.length} 条、叶子 ${result.leafCount}、已勾选 ${result.checkedCount}）`);
    parts.push(`展开点击 ${result.clicks} 次 / ${result.rounds} 轮，耗时 ${Math.round(meta.elapsedMs)}ms`);
    if (plan.targetText) {
        parts.push(result.targetFound
            ? `目标「${plan.targetText}」已找到${result.targetPath ? `：${result.targetPath}` : ''}`
                + (result.targetState && result.targetState !== 'unknown' ? `（${result.targetState === 'checked' ? '已勾选' : '未勾选'}）` : '')
                + (result.selected
                    ? (result.actionVerified ? '，已点击并确认页面有反应' : '，点击已发出但**未确认生效**（页面无可观测变化）')
                    : '')
                + (result.targetMatches > 1 ? `；注意：${result.targetMatches} 个同名节点，已取第一个，需要更精确请补路径或改用唯一文本` : '')
            : `目标「${plan.targetText}」未找到：可能树未加载完、文本不同（含空格/括号）或层级超出轮次上限`);
    }
    // 第 61 轮 C2/C4：折叠残留与预算耗尽必须显式说出来，否则「采到一半」看起来像「树就这么大」
    if (result.collapsedRemaining > 0) {
        parts.push(`**仍有 ${result.collapsedRemaining} 个节点的子级处于折叠态未展开**：本工具没能识别它们的展开箭头，`
            + '清单不完整；请传 toggleSelector（如 ".el-tree-node__expand-icon"、"span.tw"）重试，或先手动展开一层再采');
    }
    if (result.deadlineReached) parts.push(`展开未走完（已达 deadlineMs=${plan.deadlineMs}ms），清单不完整：可调大 deadlineMs 或加 rootSelector 缩小范围`);
    if (result.clicksCapped) parts.push(`点击次数已达 maxClicks=${plan.maxClicks} 上限，未继续展开`);
    if (result.truncated || result.omittedFromInline > 0) {
        parts.push(`清单已截断（maxNodes=${plan.maxNodes}、单次回灌上限 ${result.inlineLimit}）`
            + (meta.nodesFile ? `；完整清单已落盘 ${meta.nodesFile}，用 read_file 分段读` : '；需要更多节点请调大 maxNodes'));
    }
    if (result.frameDepth > 0) parts.push(`在子帧第 ${result.frameDepth} 层取树`);
    return parts.join('；');
}

/** 归一 `browser_cascade_select` 入参 */
export interface CascadePlan {
    frames: Array<{ selector: string; option: string }>;
    frameChain: string[];
    frameChainError: boolean;
    maxLevels: number;
    /** 传入的级数超过 maxLevels（第 61 轮 C6：旧实现把该参数归一后从未使用，schema 承诺未兑现） */
    levelsTruncated: boolean;
    requestedLevels: number;
    levelWaitMs: number;
    deadlineMs: number;
    reportOptions: boolean;
}

export function normalizeCascadePlan(params: Record<string, unknown>): CascadePlan {
    const raw = Array.isArray(params.frames) ? params.frames : [];
    const valid = raw
        .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        .map((item) => ({ selector: String(item.selectSelector ?? '').trim(), option: String(item.option ?? '').trim() }))
        .filter((step) => step.selector && step.option);
    const maxLevels = clampInt(params.maxLevels, DEFAULT_CASCADE_MAX_LEVELS, 1, MAX_CASCADE_MAX_LEVELS);
    const chain = parseFrameChain(optionalText(params.frameSelector ?? params.iframeSelector));
    return {
        // maxLevels 必须真的生效：静默丢掉后面几级会让模型以为整条链都选完了
        frames: valid.slice(0, maxLevels),
        frameChain: chain ?? [],
        frameChainError: chain === null,
        maxLevels,
        levelsTruncated: valid.length > maxLevels,
        requestedLevels: valid.length,
        levelWaitMs: clampInt(params.levelWaitMs, DEFAULT_CASCADE_LEVEL_WAIT_MS, 200, MAX_CASCADE_LEVEL_WAIT_MS),
        deadlineMs: clampInt(params.deadlineMs, DEFAULT_CASCADE_DEADLINE_MS, 1_000, MAX_CASCADE_DEADLINE_MS),
        reportOptions: params.reportOptions === true,
    };
}

/**
 * 生成「按依赖顺序逐级选择关联下拉」脚本：每一级 `赋 value + 派发 change` 后轮询下一级
 * **是否新增了选项**，新增即判定刷新完成（实测 150–175ms；旧路径每级要「选→快照→选」）。
 * 只走 value 赋值，不依赖快照 ref，因此不受第 50 轮陈旧 ref 守卫拦截。
 */
export function buildCascadeScript(plan: CascadePlan): string {
    const steps = plan.frames.map((step) => `{ sel: ${lit(step.selector)}, want: ${lit(step.option) }}`).join(', ');
    const withOptions = plan.reportOptions === true;
    return `async () => {
${frameRootPrelude(plan.frameChain)}
    const steps = [${steps}];
    const LEVEL_WAIT = ${plan.levelWaitMs};
    const DEADLINE = Date.now() + ${plan.deadlineMs};
    if (!steps.length) return { ok: false, reason: 'no-frames' };

    const resolve = (sel) => {
        const el = rootDoc.querySelector(sel);
        if (!el) return null;
        return el.tagName === 'SELECT' ? el : null;
    };

    const applied = [];
    let waitedTotal = 0;

    for (let i = 0; i < steps.length; i += 1) {
        if (Date.now() >= DEADLINE) return { ok: false, reason: 'deadline', applied: applied, waited: waitedTotal };
        const el = resolve(steps[i].sel);
        if (!el) {
            return { ok: false, reason: 'field-not-found', field: steps[i].sel, level: i + 1,
                     applied: applied, hint: 'CSS 选择器在该层文档里找不到 select（自研下拉不是原生 select，需先点展开再点选项）' };
        }
        const hasOption = Array.prototype.some.call(el.options, (o) => o.value === steps[i].want
            || String(o.textContent || '').trim().indexOf(steps[i].want) >= 0);
        if (!hasOption) {
            const avail = Array.prototype.slice.call(el.options, 0, 20)
                .map((o) => String(o.textContent || o.value).trim()).filter(Boolean);
            return { ok: false, reason: 'option-not-available', field: steps[i].sel, want: steps[i].want,
                     level: i + 1, available: avail, applied: applied,
                     hint: '该级选项还没刷出来（依赖顺序错了或异步未完成），或文本写法不同' };
        }
        // 先按 value 命中，取不到再按可见文本（第 51 轮：select_option 按 value、fill_form 按文本）
        let hit = Array.prototype.slice.call(el.options).find((o) => o.value === steps[i].want);
        if (!hit) hit = Array.prototype.slice.call(el.options).find((o) => String(o.textContent || '').trim().indexOf(steps[i].want) >= 0);
        el.value = hit.value;
        const doc = el.ownerDocument;
        const win = doc.defaultView || window;
        el.dispatchEvent(new win.Event('change', { bubbles: true }));
        el.dispatchEvent(new win.Event('input', { bubbles: true }));
        applied.push({ field: steps[i].sel, value: hit.value, text: String(hit.textContent || hit.value).trim() });

        const next = i + 1 < steps.length ? resolve(steps[i + 1].sel) : null;
        if (!next) continue;
        const before = next.options.length;
        const beforeValues = Array.prototype.slice.call(next.options).map((o) => o.value).join('|');
        const until = Date.now() + LEVEL_WAIT;
        let refreshed = false;
        while (Date.now() < until) {
            const nowValues = Array.prototype.slice.call(next.options).map((o) => o.value).join('|');
            if (nowValues !== beforeValues || next.options.length > before) { refreshed = true; break; }
            await new Promise((res) => setTimeout(res, 40));
            waitedTotal += 40;
        }
        if (!refreshed) {
            const avail = Array.prototype.slice.call(next.options, 0, 20)
                .map((o) => String(o.textContent || o.value).trim()).filter(Boolean);
            return { ok: false, reason: 'next-not-refreshed', field: steps[i].sel, nextField: steps[i + 1].sel,
                     level: i + 1, waited: waitedTotal, available: avail, applied: applied,
                     hint: '选完本级后下一级选项没变化：可能该级无联动、或联动走 ajax 且比等待上限更慢' };
        }
    }

    const finalState = [];
    for (const step of steps) {
        const el = resolve(step.sel);
        if (!el) continue;
        const selectedOpt = el.options && el.options[el.selectedIndex];
        finalState.push({ field: step.sel, value: el.value, text: selectedOpt ? String(selectedOpt.textContent || '').trim() : ''${withOptions ? ', options: Array.prototype.slice.call(el.options).map((o) => String(o.textContent || o.value).trim())' : ''} });
    }
    return { ok: true, applied: applied, finalState: finalState, waited: waitedTotal, url: String(rootDoc.URL || '') };
}`;
}

export interface CascadeProbeResult {
    ok?: boolean;
    reason?: string;
    field?: unknown;
    nextField?: unknown;
    want?: unknown;
    level?: unknown;
    available?: unknown;
    applied?: unknown;
    finalState?: unknown;
    waited?: unknown;
    hint?: unknown;
    url?: unknown;
    frameLevel?: unknown;
}

/** 级联失败分类：把「字段找不到 / 选项未刷出 / 联动未生效」区分开，避免模型反复瞎试 */
export function describeCascadeFailure(payload: CascadeProbeResult): { code: string; message: string } {
    // frame 类失败由脚本回传 frameLevel（不是 level），两者都要认，否则报错丢掉层号
    const level = Number(payload.level ?? payload.frameLevel);
    const levelLabel = Number.isFinite(level) && level > 0 ? `第 ${level} 级` : '该级';
    const available = Array.isArray(payload.available) ? payload.available.slice(0, 12).map(String).join(', ') : '';
    switch (payload.reason) {
        case 'no-frames':
            return { code: 'cascade_no_frames', message: 'frames 为空或每项缺 selectSelector/option：需要 [{ selectSelector, option }, …] 按依赖顺序排列' };
        case 'field-not-found':
            return { code: 'cascade_field_not_found', message: `${levelLabel}「${String(payload.field ?? '')}」在该层文档里不是原生 select`
                + '（自研下拉/树形下拉需先点展开再点选项，或改用 browser_evaluate 调用页面自己的联动函数）' };
        case 'option-not-available':
            return { code: 'cascade_option_missing', message: `${levelLabel}「${String(payload.field ?? '')}」里没有选项「${String(payload.want ?? '')}」`
                + (available ? `；当前可选：${available}` : '；当前无任何选项')
                + '（依赖顺序必须从最上级开始，或该级需要更长的 levelWaitMs）' };
        case 'next-not-refreshed':
            return { code: 'cascade_next_not_refreshed', message: `选完${levelLabel}「${String(payload.field ?? '')}」后，下一级「${String(payload.nextField ?? '')}」的选项没有变化`
                + (available ? `；下一级当前：${available}` : '')
                + '：可能该级本就无联动（可只传需要设置的级），或联动走 ajax 慢于等待上限（调大 levelWaitMs）' };
        case 'deadline':
            return { code: 'cascade_deadline', message: `级联选择在 ${String(payload.waited ?? 0)}ms 轮询后超过总预算未走完，已完成 ${Array.isArray(payload.applied) ? payload.applied.length : 0} 级` };
        case 'frame-not-found':
        case 'frame-unreachable':
            return { code: String(payload.reason), message: `frame 下钻失败${Number.isFinite(level) ? `（第 ${level} 层）` : ''}：请核对 frameSelector 每段是否相对上一层文档` };
        default:
            return { code: 'cascade_failed', message: `级联选择失败：${String(payload.reason ?? 'unparsable-result')}` };
    }
}

/** 级联成功摘要（含已生效值，模型可据此判断是否真的选上） */
export function formatCascadeSummary(
    payload: CascadeProbeResult,
    meta: { elapsedMs: number; levelsTruncated?: boolean; maxLevels?: number; requestedLevels?: number } = { elapsedMs: 0 },
): string {
    const finalState = Array.isArray(payload.finalState) ? payload.finalState : [];
    const shown = finalState
        .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        .map((item) => `${String(item.text || item.value || '')}`).filter(Boolean);
    return `已按依赖顺序完成 ${finalState.length} 级关联选择${shown.length ? `：${shown.join(' → ')}` : ''}；`
        + `联动轮询等待 ${Number(payload.waited ?? 0)}ms，整体 ${Math.round(meta.elapsedMs)}ms`
        + (meta.levelsTruncated
            ? `；注意：传入 ${meta.requestedLevels} 级、只处理了前 ${meta.maxLevels} 级（maxLevels 上限），其余级未选`
            : '');
}
