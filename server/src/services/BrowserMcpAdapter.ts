/**
 * BrowserMcpAdapter — Playwright MCP 浏览器自动化适配器
 *
 * 设计理念：
 * - 纯适配器模式：不自己实现浏览器会话，直接桥接 Playwright MCP 的原生工具
 * - Agent 初始化阶段即建立连接，获取工具定义 / 资源定义 / 提示模板
 * - MCP Client 与它拉起的浏览器托管在独立 Worker 进程里（PlaywrightWorkerClient
 *   负责超时看门狗与退避重建），僵死时连进程树一起杀掉重建，不再拖垮主进程
 *
 * 架构参考：
 * - McpService 的 Client 管理 + 工具桥接模式
 * - 遵循 user+workspace 隔离策略
 */

import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import type { ToolDefinition } from '@/services/ToolManager.js';
import { resolveBrowserChannel } from '@/utils/SystemBrowser.js';
import { getBeijingLogTimePrefix } from '@/utils/TimeUtils.js';
import { PlaywrightWorkerClient } from '@/services/PlaywrightWorkerClient.js';
import { ChildProcessPlaywrightSpawner } from '@/services/childProcessPlaywrightSpawner.js';
import {
    isBrowserSessionUnhealthy,
    prepareNavigation,
} from '@/services/PlaywrightNavigation.js';
import {
    buildAdvancePageScript,
    buildCollectPageScript,
    buildCsvChunk,
    clipPreviewCell,
    collectionLabel,
    dedupeRows,
    formatCollectSummary,
    headersChanged,
    MAX_COLLECT_BYTES,
    MAX_FRAME_DEPTH,
    normalizeCollectPlan,
    STALL_PAGES_TO_STOP,
} from '@/services/PlaywrightPagination.js';
import type {
    PlaywrightMcpLaunchConfig,
    PlaywrightNativePromptDescriptor,
    PlaywrightNativeResourceDescriptor,
    PlaywrightNativeToolDescriptor,
    PlaywrightWorkerSpawner,
    PlaywrightWorkerSpawnRequest,
} from '@/services/playwrightWorkerProtocol.js';
import {
    buildApplyFormFieldsScript,
    COLLECT_FORM_FIELDS_SCRIPT,
    CURRENT_PAGE_URL_SCRIPT,
    formatFormMemorySummary,
    formatStorageStateSummary,
    evaluateStorageStateFreshness,
    formMemoryFile,
    hostOfUrl,
    listFormMemories,
    limitStorageSummaryForModel,
    MAX_FORM_MEMORY_FILES,
    normalizeStorageState,
    playwrightStateRoot,
    pruneFormMemories,
    readFormMemory,
    readStorageStateFile,
    removeStorageStateFile,
    resolvePlaywrightPersistMode,
    safeSegment,
    sanitizeFormFields,
    selectFormMemory,
    shouldAdoptStorageState,
    storageStateFile,
    summarizeStorageState,
    withStorageCapability,
    writeFormMemory,
    writeStorageStateFile,
    type PlaywrightStorageSnapshot,
} from '@/services/PlaywrightStateStore.js';
import {
    buildCascadeScript,
    buildTreeExpandScript,
    describeCascadeFailure,
    formatCascadeSummary,
    formatTreeSummary,
    FRAME_CHAIN_DEPTH_LIMIT,
    normalizeCascadePlan,
    normalizeTreePlan,
    normalizeTreeResult,
    resolveCascadeEvaluateTimeout,
    resolveTreeEvaluateTimeout,
    type CascadeProbeResult,
    type TreeProbeResult,
} from '@/services/PlaywrightTree.js';

const getTS = () => getBeijingLogTimePrefix();

// ============================================================
// 类型定义
// ============================================================

/** Playwright MCP 原生工具描述（与 Worker 协议共用同一结构） */
export type PlaywrightNativeTool = PlaywrightNativeToolDescriptor;

/** Playwright MCP 原生资源描述 */
export type PlaywrightNativeResource = PlaywrightNativeResourceDescriptor;

/** Playwright MCP 原生提示模板 */
export type PlaywrightNativePrompt = PlaywrightNativePromptDescriptor;

/** Agent 会话必须显式提供；standalone 只能由测试/独立入口明确声明。 */
export type BrowserSessionScope =
    | { sessionId: string; sessionDir?: string; standalone?: false }
    | { standalone: true; sessionId?: string; sessionDir?: string };

interface ResolvedBrowserSessionScope {
    sessionId: string;
    sessionDir?: string;
    scopeKind: 'session' | 'standalone';
}

/** 适配器连接状态 */
interface AdapterState {
    /**
     * Worker 监督器：MCP Client 与 Chrome 都跑在独立进程里。
     * 这里只持有句柄，不再直接持有 transport/client——旧实现把僵死的 MCP 连接
     * 留在主进程内存里，超时后既杀不掉也无法感知，只能重启应用。
     */
    worker: PlaywrightWorkerClient;
    connected: boolean;
    tools: PlaywrightNativeToolDescriptor[];
    resources: PlaywrightNativeResourceDescriptor[];
    prompts: PlaywrightNativePromptDescriptor[];
lastConnectedAt: number;
    errorCount: number;
    lastError?: string;
    /**
     * 连续「后端动作超时」计数（见 {@link isBackendActionTimeout}）。
     * 单次动作超时不代表后端僵死，累计到阈值才重建会话；成功调用后清零。
     */
    backendTimeoutStreak?: number;
    /**
     * 快照 ref 是否已失效（见 {@link invalidatesSnapshotRefs}）。
     *
     * 第 50 轮实测：`browser_navigate` 之后复用上一页快照的 ref、以及跨 tab 使用另一 tab 的 ref，
     * 上游都**不报错而是静默命中另一个同编号元素**（探针3 E2f / 探针4 F2b，均 isError=false）。
     * 这里只做「已知失效」标记：换页、切 tab 后置 true，成功 `browser_snapshot` 后置 false，
     * 初值 false（没导航过就不拦截），因此不影响任何沿用当前快照 ref 的正常流程。
     */
    refsStale?: boolean;
    /** 上一次快照回显的文档 URL，用于识别「交互工具自己跳转了页面」 */
    lastSnapshotUrl?: string;
    /** 登录态持久化所需的上下文：关闭/重建前要据此把 cookie 落盘到工作区 */
    persist: {
        userId: string;
        workspaceRoot: string;
        scope: ResolvedBrowserSessionScope;
        sessionRoot: string;
    };
}

// ============================================================
// 常量
// ============================================================

/** 桥接工具名前缀 */
export const PLAYWRIGHT_MCP_PREFIX = 'playwright';

/** 工具名前缀分隔符 */
const TOOL_NAME_SEPARATOR = '__';

/** 连接失败熔断阈值 */
const CIRCUIT_BREAKER_THRESHOLD = 3;

/** 默认工具调用超时（ms） */
const DEFAULT_TOOL_TIMEOUT = 30_000;

/**
 * 断连后等待监督器自愈的时间（ms）。
 * 超时重置的恢复通常只需 1 次退避（500ms），给 3s 足够覆盖两次退避。
 */
const RECOVERY_WAIT_MS = 3_000;

/**
 * 导航类工具：真实耗时由 `--timeout-navigation` 决定（默认 120s），
 * 旧的统一 30s 宿主超时会把「页面还在正常加载」误判成僵死。
 */
const NAVIGATION_TOOL_NAMES = new Set([
    'browser_navigate',
    'browser_navigate_back',
    'browser_wait_for',
]);

/** 这些工具可能等待导航、上传或执行调用方提供的异步代码，不能固定按 30s 动作预算处理。 */
const NAVIGATION_CAPABLE_TOOL_NAMES = new Set([
    'browser_evaluate',
    'browser_run_code_unsafe',
    'browser_file_upload',
    'browser_pdf_save',
]);

// ============================================================
// 登录态 / 表单记忆工具（MCP 原生没有，由适配器实现）
// ============================================================

/** 自定义工具名（不含 `playwright__` 前缀，前缀由 buildPlaywrightToolName 统一加） */
export const PLAYWRIGHT_STATE_TOOL_NAMES = {
    cookieSave: 'browser_cookie_save',
    cookieRestore: 'browser_cookie_restore',
    cookieStatus: 'browser_cookie_status',
    cookieForget: 'browser_cookie_forget',
    formRemember: 'browser_form_remember',
    formRecall: 'browser_form_recall',
    formList: 'browser_form_list',
    collectTable: 'browser_collect_table',
    treeExpand: 'browser_tree_expand',
    cascadeSelect: 'browser_cascade_select',
} as const;

const STATE_TOOL_SET: Set<string> = new Set(Object.values(PLAYWRIGHT_STATE_TOOL_NAMES));

interface StateToolSpec {
    name: string;
    description: string;
    properties: Record<string, unknown>;
    required?: string[];
}

/**
 * 登录态/表单工具定义。
 *
 * 这些工具刻意做成"一句话就能用"：Agent 不需要理解 storageState 格式，
 * 登录成功后调一次 `browser_cookie_save`，下次会话启动时会自动加载。
 */
const STATE_TOOL_SPECS: StateToolSpec[] = [
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave,
        description:
            '保存当前浏览器的登录态（cookies + localStorage）到工作区 `.playwright/state/`，'
            + '下次自动化测试启动浏览器时自动加载（**仅 `default` 标签会被启动自动加载**，其它 label 需显式 restore）。'
            + '手动登录成功后调用一次即可；守卫按 cookie **取值**判定变化，因此重新登录换了 JSESSIONID/令牌也会更新，'
            + '但当前 cookie 比已保存的少（停在登出页/切号中途）不会覆盖，需要覆盖时显式 `force: true`。',
        properties: {
            label: {
                type: 'string',
                description: '登录态标识，用于同一工作区内存多套账号（如 admin / tester）。默认 default；'
                    + '非 default 标签不会被启动自动加载，使用前需显式调用 browser_cookie_restore 并传同一 label。',
            },
        },
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.cookieRestore,
        description:
            '把已保存的登录态恢复到当前浏览器。注意：会先清空当前 cookies 与 localStorage 再恢复，'
            + '用于切换账号或修正串号，不是"每个测试都调用"的步骤（启动时已自动加载 `default`）。'
            + '使用 `label` 保存的非 default 登录态，必须靠本工具显式恢复。',
        properties: { label: { type: 'string', description: '要恢复的登录态标识，默认 default。' } },
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.cookieStatus,
        description: '查看当前工作区已保存的登录态摘要（域名、cookie 数量、会话型数量、过期时间）。不输出 cookie 值。',
        properties: { label: { type: 'string', description: '要查看的登录态标识，默认 default。' } },
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.cookieForget,
        description: '删除已保存的登录态（用于退出共享登录或清理失效账号）。必须显式传 confirm: true。',
        properties: {
            label: { type: 'string', description: '要删除的登录态标识，默认 default。' },
            confirm: { type: 'boolean', description: '确认删除，必须为 true。' },
        },
        required: ['confirm'],
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.formRemember,
        description:
            '记住当前页面表单已填写的字段值，保存到工作区 `.playwright/forms/<站点>/`，'
            + '下次可用 browser_form_recall 自动回填，减少重复输入。'
            + '密码、文件、隐藏域、验证码/令牌类字段一律不记录。',
        properties: {
            label: { type: 'string', description: '表单记忆标识（如同一业务的不同表单），默认 default。同一站点不同页面（列表查询条件 vs 详情审批表单）请用不同 label，否则后写会覆盖先写。' },
        },
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.formRecall,
        description:
            '把已记住的表单值回填到当前页面，按 name / id / placeholder 匹配，并触发 input/change 事件'
            + '（React/Vue 受控组件同样生效）。返回填充成功与未匹配的字段数。',
        properties: {
            label: { type: 'string', description: '要回填的表单记忆标识，默认 default。' },
        },
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.formList,
        description: '列出当前工作区已记住的表单（站点、字段数、保存时间）。',
        properties: {},
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.collectTable,
        description:
            '【分页表格一次性取全量】自动「读当前页 → 点下一页 → 等异步重绘 → 再读」逐页采集，'
            + '跨页去重后边采边追加写入工作区 `.temp/playwright-mcp/files/collections/*.csv`（带 UTF-8 BOM，Excel 直接打开），'
            + '只返回列名、页数、行数与文件路径，不把数据灌回上下文。'
            + '适用于分页查询、信贷审批任务列表、贸易背景审查明细、贴现利率矩阵、代办任务列表等多页表格。'
            + '前提：浏览器已停在列表页第一页。按 CSS 选择器/按钮文字定位，不使用快照 ref，因此不受翻页导致的 ref 作废影响；'
            + '**表格在 iframe 里时必须传 frameSelector**（如 "#grid-frame"）指定该 frame，否则本工具只会读到主文档里的表；'
            + '主文档往往另有小表/布局表，不传 frameSelector 会采错对象。**iframe 套 iframe 时把 frameSelector 写成 ">>" 分隔的下钻链**'
            + '（如 "#mid>>#inner"，每段相对上一层文档，最多 8 层；实测第 57 轮两层深层矩阵可一次采完）——'
            + 'CSS 后代写法 "#mid #inner" 跨文档不成立，会报 frame-not-found。子帧需与主文档同源（http(s)）；'
            + '跨域或 file:// 隔离时返回 frame-unreachable（报错带失败层号）并改用 browser_run_code_unsafe。'
            + '不确定结构时先用 browser_evaluate 看清表头与下一页按钮，再调本工具。',
        properties: {
            tableSelector: { type: 'string', description: '表格 CSS 选择器，如 "#grid"、"table.list"。缺省取目标文档第一个 table。' },
            frameSelector: { type: 'string', description: '表格所在 iframe 的选择器，如 "#grid-frame"。同源时可穿透；嵌套 iframe 用 ">>" 分隔下钻链（如 "#mid>>#inner"，每段相对上一层文档）。跨域/file:// 返回 frame-unreachable。' },
            nextSelector: { type: 'string', description: '下一页按钮 CSS 选择器（相对目标文档），如 ".pager .next"。与 nextText 二选一。' },
            nextText: { type: 'string', description: '下一页按钮可见文本正则片段（不区分大小写），默认匹配「下一页|下页|后一页|next|>»」。' },
            keyColumn: { type: 'string', description: '主键列：表头名（如「申请编号」）或列序号（从 0 开始）。缺省第 0 列，仅用于统计主键冲突并告警，默认不参与丢行判断。' },
            dedupe: { type: 'string', enum: ['row', 'key'], description: '跨页去重口径。默认 row（整行完全相同才算重复，不会丢内容不同的行）；确认该列唯一时才用 key（同主键只保留首次出现）。利率矩阵、机构×期限等多对一表必须用 row。' },
            maxPages: { type: 'number', description: '最多翻多少页，默认 20，硬上限 200。' },
            maxRows: { type: 'number', description: '最多保留多少行，默认 50000。' },
            pageWaitMs: { type: 'number', description: '单页等待重绘上限（毫秒），默认 8000，最大 25000。慢查询页可调大。' },
            deadlineMs: { type: 'number', description: '整次采集墙钟预算（毫秒），默认 240000。到点按部分成功返回，已采数据不丢。' },
        },
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.treeExpand,
        description:
            '【机构树/树形选择一次性取节点并选中】自动「点展开箭头 → 轮询等新节点 → 收集全部节点」，'
            + '在**一次调用内**展开整棵树并返回节点路径清单，可选按文本命中目标节点并点击选中。'
            + '适用于信贷审批机构树、贸易背景审查的多条件关联选择（选机构→选产品→选期限）。'
            + '**为什么必须用它而不是手工逐级展开**：实测折叠状态的子节点完全不进 `browser_snapshot`'
            + '（第 60 轮 P1：按提示词逐级「点箭头→重快照」两轮后快照仍不含叶子节点），'
            + '而本工具走 `browser_evaluate` 直接读 DOM，实测一次调用 1.0s 展开全部 6 个节点。'
            + '不使用快照 ref，因此不受翻页/重绘导致的 ref 作废影响。'
            + '树在 iframe 里时必须传 frameSelector（同源，嵌套用 ">>" 下钻链，最多 ' + FRAME_CHAIN_DEPTH_LIMIT + ' 层）。'
            + '注意：本工具用脚本点击展开，不产生快照；选中后需要核对回显值时用 browser_evaluate 读那个只读框。',
        properties: {
            rootSelector: { type: 'string', description: '树根 CSS 选择器，如 "#orgTree"、"ul.ztree"。缺省自动探测（ul.tree/.ztree/.el-tree/.ant-tree/[role=tree]/第一个 ul）。' },
            nodeSelector: { type: 'string', description: '节点 CSS 选择器（相对树根）。缺省自动识别 li / [role=treeitem] / .el-tree-node / .ant-tree-treenode / .tree-node；'
                + '自研组件类名不同时报 tree-nodes-not-found 并回传根下实际元素，此时必须显式传本参数。' },
            toggleSelector: { type: 'string', description: '展开箭头 CSS 选择器，如 ".tw"、".el-tree-node__expand-icon"。缺省按字形(+ / > / ▶)、折叠 class 与 aria-expanded 自动识别（支持事件委托型）。'
                + '回传 collapsedRemaining>0 说明有些箭头没认出来，必须补本参数重试，否则清单不完整。' },
            targetText: { type: 'string', description: '目标节点可见文本（包含匹配，不区分大小写），如「分部A」。给了就只展开到能找到它，并回传其完整路径。' },
            select: { type: 'string', enum: ['none', 'click', 'check'], description: '命中目标后的动作：none 只取清单（默认）；click 点节点文本（实测可让只读机构框回填「总部/分部A」）；check 勾选 checkbox（多选机构树）。' },
            leafOnly: { type: 'boolean', description: '只返回叶子节点（机构树常只需可选末级）。' },
            frameSelector: { type: 'string', description: '树所在 iframe 选择器；嵌套用 ">>" 下钻链（每段相对上一层文档）。跨域/file:// 返回 frame-unreachable。' },
            maxNodes: { type: 'number', description: '记录节点上限，默认 200，可提到 20000。注意：**单次回灌给模型的清单硬顶 200 条**，'
                + '超出部分自动落盘并回传 nodesFile（实测 70 万字符整树回灌会直接挤掉上下文）；提高本参数只是多记录、不多回灌。' },
            maxClicks: { type: 'number', description: '点击展开箭头次数上限，默认 3000，最大 20000（异常页面防失控；已点过的箭头不会重复点）。' },
            maxRounds: { type: 'number', description: '展开轮次上限，默认 40（每轮只点「尚未点过且仍是折叠态」的箭头）。' },
            roundWaitMs: { type: 'number', description: '单轮等新节点出现的上限（毫秒），默认 3000，最大 10000。异步加载子级的慢树可调大。' },
            deadlineMs: { type: 'number', description: '整次调用墙钟预算（毫秒），默认 120000，最大 240000。'
                + '传输层超时固定为该预算 +30s，不会再出现「宿主先杀掉调用导致浏览器重启」。' },
        },
    },
    {
        name: PLAYWRIGHT_STATE_TOOL_NAMES.cascadeSelect,
        description:
            '【多条件关联下拉按依赖顺序一次选完】按传入顺序对每一级 select 赋值并派发 change，'
            + '然后**轮询下一级选项是否刷新**，刷新了才继续选下一级，一次调用完成整条联动链。'
            + '适用于省→市→支行、产品→期限等级联条件（实测一级 150ms、二级 175ms 判定刷新完成）。'
            + '与 `browser_fill_form` 的区别：后者一视同仁顺序填值、不等联动，跳级填会得到空下拉；'
            + '本工具会等刷新并在失败时指明卡在哪一级。只走 value/可见文本匹配，不依赖快照 ref。'
            + '仅支持**原生 select**；自研下拉面板（AntD/ElementUI）需先点展开再点选项，不适用本工具。',
        properties: {
            frames: {
                type: 'array',
                description: '按依赖顺序排列的各级选择，如 [{ selectSelector: "#prov", option: "JiangSu" }, { selectSelector: "#city", option: "Nanjing" }]。',
                items: {
                    type: 'object',
                    properties: {
                        selectSelector: { type: 'string', description: '该级 select 的 CSS 选择器（相对目标文档）。' },
                        option: { type: 'string', description: '要选中的选项：先按 value 精确命中，取不到再按可见文本包含匹配。' },
                    },
                    required: ['selectSelector', 'option'],
                },
            },
            frameSelector: { type: 'string', description: '下拉所在 iframe 选择器；嵌套用 ">>" 下钻链（每段相对上一层文档）。' },
            levelWaitMs: { type: 'number', description: '单级等下一级选项刷新的上限（毫秒），默认 5000，最大 15000。ajax 慢的联动可调大。' },
            maxLevels: { type: 'number', description: '最多处理多少级，默认 8，硬上限 16。**超出部分不会执行**，'
                + '并在摘要里写明「传入 N 级、只处理前 M 级」（第 61 轮实测：旧版该参数归一后未参与执行，静默丢级）。' },
            deadlineMs: { type: 'number', description: '整次调用墙钟预算（毫秒），默认 90000，最大 180000。传输层固定为预算 +30s。' },
            reportOptions: { type: 'boolean', description: '回传每级当前可选项（用于核对联动结果或给模型做下一步选择）。' },
        },
        required: ['frames'],
    },
];

/** 自动保存节流默认值（ms）：过于频繁导出 storageState 会拖慢每一步操作 */
const DEFAULT_AUTOSAVE_INTERVAL_MS = 60_000;

/** 关闭/重建前抢救登录态的时间上限，避免卡住退出流程 */
const STATE_CAPTURE_TIMEOUT_MS = 5_000;

/**
 * 分页采集落盘文件保留上限（第 55 轮）。
 *
 * 采集文件是「同一份线上数据的副本」，不像截图/PDF 那样具有唯一留证价值，
 * 因此按 mtime 保留最新若干份即可，避免长期使用写爆磁盘。
 * 留证类产物（截图/PDF/发票）不在此列——其裁剪策略仍待用户确认（第 52 轮挂账）。
 */
const MAX_COLLECTION_FILES = 20;
/** 第 61 轮 C5：机构树完整清单落盘份数上限（与采集同口径，避免写爆 .temp） */
const MAX_TREE_NODE_FILES = 20;

/**
 * 可能改变登录态的交互工具：这些工具成功后触发节流自动保存。
 *
 * 补齐 tab 切换/后退/拖拽类动作：企业系统登录后常跳新 tab 或回跳来源页，
 * JSESSIONID 等会话型 cookie 正是在这几步之后才齐；漏掉这些动作会让
 * 「已登录但登录态没落盘」，下次启动仍要求重新登录。
 */
const STATE_CHANGING_TOOL_NAMES = new Set([
    'browser_navigate',
    'browser_navigate_back',
    'browser_click',
    'browser_type',
    'browser_fill_form',
    'browser_select_option',
    'browser_press_key',
    'browser_drag',
    'browser_drop',
    'browser_tabs',
]);

/**
 * MCP 的 `--image-responses` 取值，默认 `omit`。
 *
 * `browser_take_screenshot` 在 MCP 侧总是先把 PNG 写进磁盘，正文里给
 * `- [Screenshot of ...](相对路径)`；只有额外附加的 image 内容块受此开关影响。
 * 本仓库的工具消息 content 只能是字符串（见 AgentTurnEngine 的 role:'tool' 分支），
 * image 块到了适配层必然被丢弃，但 MCP 仍会为它执行一次 PNG/JPEG 解码 + 缩放
 * （`scaleImageToFitMessage`，约 1.15MB 像素预算），再把 base64 走完整 IPC。
 * 也就是说默认配置下每张截图都在白耗 CPU 和内存，模型却永远看不到它，故收敛为 omit。
 *
 * 需要给支持图片的客户端透传时显式设 BROWSER_MCP_IMAGE_RESPONSES=allow
 * （兼容上游变量名 PLAYWRIGHT_MCP_IMAGE_RESPONSES）。
 */
export function resolvePlaywrightImageResponses(env: NodeJS.ProcessEnv = process.env): 'allow' | 'omit' {
    const raw = String(env.BROWSER_MCP_IMAGE_RESPONSES || env.PLAYWRIGHT_MCP_IMAGE_RESPONSES || '')
        .trim()
        .toLowerCase();
    return raw === 'allow' ? 'allow' : 'omit';
}

/** image 块被丢弃时给模型的替代路径说明（避免它以为截图失败而反复重拍） */
const IMAGE_BLOCK_OMITTED_HINT =
    '[图片内容块未回传：截图已落盘，正文中 `Screenshot of` 后面的链接即相对工作区的路径；'
    + '需要看图时用 view_image 读取该路径，不要重复截图。]';

/**
 * 默认追加的 MCP capability（在 `storage` 之外）。
 *
 * 实测（@playwright/mcp 0.0.75）：`filteredTools()` 只放行
 * `capability.startsWith("core") || config.capabilities?.includes(capability)`，
 * 而 `browser_pdf_save` 属于 `capability:"pdf"`。我们过去只追加 `storage`，
 * 导致「发票渲染 / 凭证留证」最合适的整页 PDF 存档能力**根本没有暴露给 Agent**
 * （探针 `listTools()` 确认 `browser_pdf_save exposed=false`）；headless 与 headed
 * 下 PDF 生成本身都可用。因此默认追加 `pdf`。
 *
 * 设 `BROWSER_MCP_ENABLE_PDF=false` 可退回上游默认（不暴露 pdf 工具）。
 * 另外 `vision`（坐标类 `browser_mouse_*`）与 `devtools` 仍按需由用户显式开启：
 * 它们会一次多注入十几个工具定义，白耗上下文，且快照/选择器路径已够用。
 */
export function resolvePlaywrightDefaultCaps(env: NodeJS.ProcessEnv = process.env): string[] {
    return String(env.BROWSER_MCP_ENABLE_PDF || 'true').trim().toLowerCase() === 'false'
        ? []
        : ['pdf'];
}

/**
 * 输出型工具的产物落点根目录。
 *
 * 放在工作区 `.temp/` 下（与 `PlaywrightNavigation` 的 `.temp/playwright-mcp/view` 同处
 * 一个约定，且 `IgnorePaths` 已忽略 `.temp`），既能被 `read_file`/`view_image` 直接读到，
 * 又不会污染用户工作区根、不会被当成工程产物提交。
 */
export function playwrightFilesRoot(workspaceRoot: string): string {
    return path.join(workspaceRoot, '.temp', 'playwright-mcp', 'files');
}

/**
 * 这些工具的 `filename` 是 MCP **写出的产物路径**（截图、快照、PDF、导出结果）。
 *
 * 不含 `browser_run_code_unsafe` / `browser_set_storage_state`：它们的 `filename` 是
 * **输入**（读取代码文件 / 读取登录态文件），改写会让 MCP 找不到文件而直接失败。
 */
const PLAYWRIGHT_OUTPUT_FILENAME_TOOLS: ReadonlySet<string> = new Set([
    'browser_take_screenshot',
    'browser_snapshot',
    'browser_pdf_save',
    'browser_evaluate',
    'browser_console_messages',
    'browser_network_requests',
    'browser_network_request',
    'browser_storage_state',
    'browser_start_video',
    'browser_start_tracing',
]);

const isInsideRoot = (root: string, candidate: string): boolean => {
    const rel = path.relative(path.resolve(root), path.resolve(candidate));
    return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * 把输出型工具的 `filename` 收敛到 `.temp/playwright-mcp/files` 下的绝对路径。
 *
 * 实测（第 47 轮探针）两条真实缺陷：
 * 1. MCP 的 `resolveClientFile()` 对**显式 filename** 走 `workspaceFile(filename, 子进程 cwd)`，
 *    即裸文件名会落在**工作区根**（截图/PDF 污染用户工程目录，还会被 git 追踪）；
 * 2. 该分支**不会创建父目录**（只有不传 filename 的 `outputFile()` 会 `mkdir -p`），
 *    于是 `filename: 'shots/a.png'` 必然 `ENOENT`——这正是第 45/46 轮提示词里警告的现象。
 *
 * 改成宿主侧先 `mkdir` 再传绝对路径，两个问题一起消除：产物集中在 `.temp` 下、
 * 允许 `shots/invoice-1.png` 这类子目录、绝对路径（如内部登录态导出）也照样补建目录。
 * 越出 files 根的相对路径（`../x.png`）折回根内安全文件名，避免写到工作区外。
 */
export function resolvePlaywrightOutputFile(filename: string, workspaceRoot: string): string {
    const filesRoot = playwrightFilesRoot(workspaceRoot);
    if (path.isAbsolute(filename)) return path.normalize(filename);
    const candidate = path.resolve(filesRoot, filename);
    if (!isInsideRoot(filesRoot, candidate)) {
        return path.join(filesRoot, safeSegment(path.basename(filename), 'output'));
    }
    return candidate;
}

/**
 * MCP 侧「单次动作超时」信号：`TimeoutError: browserBackend.callTool: Timeout 5000ms exceeded.`
 *
 * 第 48 轮探针4 实测：`browser_fill_form` 对 `<select multiple>` 走 5s 动作超时抛出该串，
 * 但**紧随其后的 `browser_evaluate`、`browser_select_option`、`browser_snapshot` 全部正常**，
 * 说明只是那一次动作没做完，浏览器后端仍然可用。
 * 旧实现把任何含 `browserBackend.callTool` 的报错都当成整链僵死，直接 `worker.restart()`，
 * 于是一次普通的 5s 动作超时就白丢掉：所有标签页、未提交表单（信贷审批录单到一半）、
 * 以及尚未落盘的会话型登录态。
 *
 * 真正的整链僵死仍然要重建（旧日志里就是靠它止血），因此这里改为「连续命中才重建」，
 * 见 {@link BACKEND_TIMEOUT_RESTART_STREAK}。`Target closed` 一类无歧义信号不受影响。
 */
export function isBackendActionTimeout(text: string): boolean {
    return /browserBackend\.callTool:\s*Timeout\b/i.test(String(text || ''));
}

/** 连续几次「后端动作超时」才判定会话需要重建（1 次可能是偶发的慢动作） */
const BACKEND_TIMEOUT_RESTART_STREAK = 2;

/**
 * 快照 ref 的形态（第 50 轮实测）：主文档是 `e<N>`，子 frame 元素带 frame 序号前缀 `f<N>e<M>`。
 * 只有这种编号型 ref 会跨文档/跨 tab 撞号；CSS、XPath、`text=` 等选择器不受影响。
 */
const SNAPSHOT_REF_PATTERN = /^(?:f\d+)?e\d+$/i;

/** 定位串是否形似快照 ref（而非稳定选择器） */
export function isSnapshotRefLike(value: unknown): boolean {
    return typeof value === 'string' && SNAPSHOT_REF_PATTERN.test(value.trim());
}

/**
 * 会把定位串当 ref 解析、且**会真的改动页面**的交互工具。
 *
 * 只拦这几个：`browser_snapshot`/`browser_take_screenshot` 等只读工具即便 ref 过期也只是读错，
 * 且模型必须靠它们才能取到新 ref——拦住就等于把恢复路径一起堵死。
 */
const REF_BINDING_TOOL_NAMES = new Set([
    'browser_click',
    'browser_type',
    'browser_hover',
    'browser_drop',
    'browser_select_option',
    'browser_drag',
    'browser_fill_form',
]);

/** 这几个调用直接换掉当前文档，上一份快照的编号立即不可信 */
const REF_INVALIDATING_TOOLS = new Set([
    'browser_navigate',
    'browser_navigate_back',
    'browser_navigate_forward',
]);

/** `browser_tabs` 只有真切了当前 tab 才作废 ref；`list` 是只读 */
const TABS_ACTIONS_INVALIDATING_REFS = new Set(['select', 'close', 'new']);

/**
 * 本次调用是否会让上一次快照的 ref 作废。
 *
 * 第 50 轮探针3/4 实测（真实 MCP 子进程，两个内容不同的页面做确定性对照）：
 * - 每个 tab 的快照都从 `e1` 重新编号（探针3 E2e：tab0 与 tab1 首 ref 同为 `e1`）；
 * - 切回 tab0 后用 tab1 的 `e2` 点击 → **isError=false、无任何失效提示**，实际点中 tab0 的另一个按钮（E2f）；
 * - `browser_navigate` 到另一页后复用上一页的 `e2` → **同样 isError=false 静默误命中**（F2b）。
 * 上游只在「当前快照里根本没这个编号」时才报 `Ref eNNNN not found`（F3/E2h），
 * 也就是说**跨文档/跨 tab 的串号完全没有防护**。信贷审批、贸易背景审查这类页面上
 * 误点「通过/驳回」后果严重，因此宿主侧必须自己记账。
 */
export function invalidatesSnapshotRefs(nativeToolName: string, args: Record<string, unknown>): boolean {
    if (REF_INVALIDATING_TOOLS.has(nativeToolName)) return true;
    if (nativeToolName === 'browser_tabs') {
        const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : '';
        return TABS_ACTIONS_INVALIDATING_REFS.has(action);
    }
    return false;
}

/** 收集交互参数里形似快照 ref 的定位串（含 `browser_fill_form` 的字段级 target、drag 的两端） */
export function collectRefLikeTargets(nativeToolName: string, args: Record<string, unknown>): string[] {
    if (!REF_BINDING_TOOL_NAMES.has(nativeToolName) || !args || typeof args !== 'object') return [];
    const found: string[] = [];
    for (const key of ['target', 'startTarget', 'endTarget']) {
        if (isSnapshotRefLike(args[key])) found.push(String(args[key]).trim());
    }
    if (Array.isArray(args.fields)) {
        for (const item of args.fields as unknown[]) {
            const target = (item as Record<string, unknown> | null)?.target;
            if (isSnapshotRefLike(target)) found.push(String(target).trim());
        }
    }
    return found;
}

/** 拦下陈旧 ref 时的说明：先讲后果、再给恢复动作，避免模型当成页面坏了去重导航丢表单 */
function buildStaleRefMessage(nativeToolName: string, refs: string[]): string {
    return [
        `${nativeToolName} 的定位参数 ${refs.join('、')} 形似上一次快照的 ref，但当前文档已经换过（导航、切 tab 或页面自行跳转）。`,
        '实测上游对这种编号**不报错、不提示失效，而是静默命中同编号的另一个元素**'
        + '（`browser_navigate` 之后复用旧 ref、以及跨 tab 使用另一 tab 的 ref 都如此），'
        + '在审批/提交类页面极易点错按钮。',
        '本次调用**未下发浏览器**，页面状态没有任何变化。',
        '下一步：先 `browser_snapshot`（大页面配合 `depth` 或限定 `target` 区域）取新 ref，'
        + '或改用稳定的 CSS/XPath 选择器重试；不要沿用上面的编号。',
    ].join(' ');
}

/** 从 MCP 原始结果里取正文与图片块数（一次遍历，供格式化/健康度/URL 守卫共用） */
function extractMcpContent(raw: unknown): { text: string; imageBlocks: number; hasText: boolean } {
    const content = (raw as Record<string, unknown> | null)?.content;
    if (!Array.isArray(content)) return { text: '', imageBlocks: 0, hasText: false };
    let text = '';
    let hasText = false;
    let imageBlocks = 0;
    for (const item of content as Array<Record<string, unknown>>) {
        if (item?.type === 'text' && typeof item.text === 'string') {
            if (hasText) text += '\n';
            text += String(item.text);
            hasText = true;
        } else if (item?.type === 'image') {
            imageBlocks += 1;
        }
    }
    return { text, imageBlocks, hasText };
}

/** 从 MCP 原始结果里取正文（与新守卫局部复用，不改动既有调用链路） */
function extractMcpResultText(raw: unknown): string {
    return extractMcpContent(raw).text;
}

/** 从结果正文里取当前文档 URL（用于识别「工具自己触发了跳转」） */
export function extractMcpPageUrl(text: string): string | null {
    const source = String(text || '');
    // 常见快照形态 `- Page URL:` 出现在正文前几行，用 indexOf 提前命中，
    // 避免对 60KB+ 快照整篇跑正则；格式变体再退回正则兜底。
    const marker = '- Page URL:';
    const index = source.indexOf(marker);
    if (index === 0 || (index > 0 && source.charCodeAt(index - 1) === 10)) {
        const lineEnd = source.indexOf('\n', index);
        const value = source.slice(index + marker.length, lineEnd < 0 ? source.length : lineEnd).trim();
        return value || null;
    }
    const hit = /^-\s*Page URL:\s*(.+)$/m.exec(source);
    const value = hit?.[1]?.trim();
    return value ? value : null;
}

/**
 * 上游参数方言归一化。
 *
 * 第 48 轮探针3/4 实测（真实 MCP 子进程，非静态推断）：
 * - 41 个工具的 schema 都声明 `additionalProperties:false`，但运行时是 **strip**：
 *   多余键（`intent`、字段内 `ref`、`wait_for` 未知键）实测全部成功 → 不需要删键。
 * - 真正的失败面是**必需参数名/枚举不匹配**：zod 直接拒绝，2ms 返回，浏览器一点没动。
 *   高频写错形态（模型按通用 Playwright 习惯写）：
 *   `ref`/`selector` 代替 `target`；`browser_select_option` 传 `value` 而非 `values` 数组；
 *   `browser_evaluate` 传 `expression`/`script` 而非 `function`；`browser_press_key` 传 `keycode`；
 *   `browser_drag` 传 `source`/`target` 而非 `startTarget`/`endTarget`；
 *   `browser_fill_form` 的 `type` 枚举是 `textbox|checkbox|radio|combobox|slider`，
 *   **没有 `select`**，写成 `select` 会让**整批字段一个都不填**（已填好的好字段一起被丢）。
 *
 * 归一化只在「目标字段缺失/取值不在枚举内」时介入，合法调用一律原样透传；
 * 只做有实测依据的等价映射，语义不明确的（如 `element` 到底是描述还是选择器）不动。
 */
export interface NormalizedPlaywrightArgs {
    params: Record<string, unknown>;
    /** 实际发生的变化（供日志与提示词一致性测试） */
    changes: string[];
}

/** 元素定位类参数：上游统一叫 `target` */
const TARGET_ALIASES = ['ref', 'selector', 'css', 'xpath', 'elementRef'] as const;

const pickAlias = (
    params: Record<string, unknown>,
    aliases: readonly string[],
): { key: string; value: string } | null => {
    for (const key of aliases) {
        const value = params[key];
        if (typeof value === 'string' && value.trim()) return { key, value };
    }
    return null;
};

/** 把别名字段并入上游要求的字段名（不删原键：运行时是 strip，删键反而易误伤） */
const normalizeTarget = (
    params: Record<string, unknown>,
    changes: string[],
    label: string,
): void => {
    if (typeof params.target === 'string' && params.target.trim()) return;
    const alias = pickAlias(params, TARGET_ALIASES);
    if (!alias) return;
    params.target = alias.value;
    changes.push(`${label}: ${alias.key} → target`);
};

/** `browser_fill_form` 的字段类型枚举（上游实测值，勿凭印象增删） */
const FILL_FIELD_TYPES = ['textbox', 'checkbox', 'radio', 'combobox', 'slider'] as const;

/** 有实测依据的类型等价映射 */
const FILL_TYPE_SYNONYMS: Record<string, string> = {
    select: 'combobox',
    dropdown: 'combobox',
    selectbox: 'combobox',
    listbox: 'combobox',
    multiselect: 'combobox',
    text: 'textbox',
    input: 'textbox',
    textarea: 'textbox',
    string: 'textbox',
    checkboxgroup: 'checkbox',
    check: 'checkbox',
};

export function normalizePlaywrightToolArgs(
    nativeToolName: string,
    rawParams: Record<string, unknown>,
): NormalizedPlaywrightArgs {
    const changes: string[] = [];
    if (!rawParams || typeof rawParams !== 'object') return { params: rawParams, changes };
    const params: Record<string, unknown> = { ...rawParams };

    switch (nativeToolName) {
        case 'browser_click':
        case 'browser_type':
        case 'browser_hover':
        case 'browser_drop':
        case 'browser_snapshot':
        case 'browser_take_screenshot':
        case 'browser_select_option':
            normalizeTarget(params, changes, nativeToolName);
            break;
        default:
            break;
    }

    if (nativeToolName === 'browser_evaluate') {
        if (typeof params.function !== 'string' || !params.function.trim()) {
            const alias = pickAlias(params, ['expression', 'script', 'code', 'fn']);
            if (alias) {
                params.function = alias.value;
                changes.push(`browser_evaluate: ${alias.key} → function`);
            }
        }
    }

    if (nativeToolName === 'browser_press_key') {
        if (typeof params.key !== 'string' || !params.key.trim()) {
            const alias = pickAlias(params, ['keycode', 'keyCode', 'keyName']);
            if (alias) {
                params.key = alias.value;
                changes.push(`browser_press_key: ${alias.key} → key`);
            }
        }
    }

    if (nativeToolName === 'browser_drag') {
        if (typeof params.startTarget !== 'string' || !params.startTarget.trim()) {
            const alias = pickAlias(params, ['startRef', 'source', 'sourceTarget', 'startSelector']);
            if (alias) {
                params.startTarget = alias.value;
                changes.push(`browser_drag: ${alias.key} → startTarget`);
            }
        }
        if (typeof params.endTarget !== 'string' || !params.endTarget.trim()) {
            const alias = pickAlias(params, ['endRef', 'endSelector', 'target', 'destination']);
            if (alias) {
                params.endTarget = alias.value;
                changes.push(`browser_drag: ${alias.key} → endTarget`);
            }
        }
    }

    // browser_select_option 的 values 必须是数组：模型常按 Playwright 习惯传单值
    if (nativeToolName === 'browser_select_option') {
        normalizeTarget(params, changes, nativeToolName);
        if (!Array.isArray(params.values)) {
            const single = params.value ?? params.optionValue ?? params.option;
            if (typeof single === 'string' && single.trim()) {
                params.values = [single];
                changes.push('browser_select_option: value → values[]');
            } else if (Array.isArray(single)) {
                params.values = single.map((item) => String(item));
                changes.push('browser_select_option: value[] → values');
            }
        }
    }

    if (nativeToolName === 'browser_fill_form' && Array.isArray(params.fields)) {
        const fields = (params.fields as unknown[]).map((item, index) => {
            if (!item || typeof item !== 'object') return item;
            const field: Record<string, unknown> = { ...(item as Record<string, unknown>) };
            const at = `fields[${index}]`;
            if (typeof field.target !== 'string' || !field.target.trim()) {
                const alias = pickAlias(field, TARGET_ALIASES);
                if (alias) {
                    field.target = alias.value;
                    changes.push(`${at}: ${alias.key} → target`);
                }
            }
            // name 是必填（仅用于人类可读描述）：缺失时用 target 兜底，避免整批被拒
            if (typeof field.name !== 'string' || !field.name.trim()) {
                if (typeof field.target === 'string' && field.target.trim()) {
                    field.name = field.target;
                    changes.push(`${at}: name ← target`);
                }
            }
            const rawType = typeof field.type === 'string' ? field.type.trim().toLowerCase() : '';
            if (rawType && !FILL_FIELD_TYPES.includes(rawType as typeof FILL_FIELD_TYPES[number])) {
                const mapped = FILL_TYPE_SYNONYMS[rawType.replace(/[\s_-]/g, '')];
                if (mapped) {
                    field.type = mapped;
                    changes.push(`${at}: type ${rawType} → ${mapped}`);
                }
            }
            return field;
        });
        params.fields = fields;
    }

    if (nativeToolName === 'browser_handle_dialog' && typeof params.accept !== 'boolean') {
        const action = typeof params.action === 'string' ? params.action.trim().toLowerCase() : '';
        if (action === 'accept' || action === 'dismiss') {
            params.accept = action === 'accept';
            changes.push(`browser_handle_dialog: action=${action} → accept`);
        }
    }

    if (nativeToolName === 'browser_tabs' && typeof params.action === 'string') {
        const action = params.action.trim().toLowerCase();
        if (action === 'create' || action === 'open' || action === 'add') {
            params.action = 'new';
            changes.push(`browser_tabs: action ${action} → new`);
        } else if (action === 'switch' || action === 'activate' || action === 'focus') {
            params.action = 'select';
            changes.push(`browser_tabs: action ${action} → select`);
        }
    }

    if (changes.length) {
        console.log(
            `${getTS()} [BrowserMcpAdapter] 🔧 参数归一化（${nativeToolName}）: ${changes.join('; ')}`,
        );
    }
    return { params, changes };
}

/**
 * 把上游错误文本翻译成可执行提示。
 *
 * 第 48 轮实测的三类高频失败，原始信息都不足以让模型改对：
 * 1. **zod 参数拒绝**：正文是一段 JSON 数组（`path:["target"]`、`invalid_value` 等），
 *    浏览器**一点都没动**（2ms 返回）。模型常把它当成「页面问题」去重复同一参数，
 *    或以为操作已生效继续往下走。必须显式说明「未执行」并给出正确参数名/枚举。
 * 2. **弹窗/文件选择器占用**：`does not handle the modal state.` 时 `browser_snapshot`、
 *    `browser_evaluate`、`browser_take_screenshot` 全部被拒。模型不知道这是全局阻塞，
 *    会反复重拍/重取快照。必须指向唯一出路（先 `browser_handle_dialog` / `browser_file_upload`）。
 * 3. **后端动作超时**：`browserBackend.callTool: Timeout Nms exceeded` 只是这一次动作没做完，
 *    会话通常仍可用（探针4 实测后续调用全部成功）。不提示的话模型会当成页面坏了重导航，
 *    丢掉录单到一半的表单。
 */
export function appendPlaywrightErrorHint(text: string): string {
    const raw = String(text || '');
    if (!raw || raw.includes('[参数与后续动作提示]')) return raw;

    const hints: string[] = [];

    // 1) zod 校验失败：数组形态的 issue 列表
    if (/"code"\s*:\s*"invalid_(type|value)"/.test(raw) || /\binvalid_(type|value)\b/.test(raw)) {
        const paths = [...raw.matchAll(/"path"\s*:\s*\[([^\]]*)\]/g)]
            .map((m) => m[1].replace(/"|\s/g, ''))
            .filter(Boolean);
        const uniqPaths = Array.from(new Set(paths)).slice(0, 6);
        hints.push(
            `- 这是**参数校验失败，浏览器没有执行任何动作**（不是页面或元素问题）。`
            + (uniqPaths.length ? `不合规字段：${uniqPaths.join('、')}。` : ''),
        );
        hints.push(
            '- 正确写法：元素定位参数一律叫 `target`（取 `browser_snapshot` 里的 ref 或唯一选择器），'
            + '`browser_select_option` 用 `values` 字符串数组，`browser_evaluate` 用 `function`，'
            + '`browser_press_key` 用 `key`，`browser_drag` 用 `startTarget`/`endTarget`。',
        );
        hints.push(
            '- `browser_fill_form` 的字段 `type` **只能是** `textbox|checkbox|radio|combobox|slider`'
            + '（没有 `select`；下拉含多选都用 `combobox`），且每个字段必须给 `target`。'
            + '只要有一个字段不合规，**整批字段一个都不会填**，必须重新校验全部字段。',
        );
        hints.push('- 不要原样重试同一参数；先按上面纠正，再重新 `browser_snapshot` 确认元素还在。');
    }

    // 2) 原生弹窗 / 文件选择器占用
    if (/does not handle the modal state|only be used when there is related modal state/i.test(raw)) {
        hints.push(
            '- 当前有**浏览器原生模态状态占用页面**（alert/confirm/prompt/beforeunload 或文件选择器）：'
            + '此时 `browser_snapshot`、`browser_evaluate`、`browser_take_screenshot` 等读取类工具**全部会被拒绝**，'
            + '重复调用没有意义。',
        );
        hints.push(
            '- 按报错里 `can be handled by` 指定的工具处理：对话框用 `browser_handle_dialog`（`accept` 必填布尔），'
            + '文件选择器用 `browser_file_upload`（不需要上传时省略 `paths` 即取消选择器）。'
            + '处理完再重新快照。注意：原生对话框之外的 `<dialog>`/自研遮罩**不属于**这种阻塞，别用 handle_dialog。',
        );
    }

    // 3) 后端单次动作超时
    if (isBackendActionTimeout(raw)) {
        hints.push(
            '- 这是**单次动作在 MCP 侧超时**，会话通常仍可用（不要默认页面已坏）：'
            + '先用 `browser_snapshot` 或 `browser_evaluate` 复核操作是否其实已生效，再决定要不要重做；'
            + '下拉多选、拖拽等 `browser_fill_form` 覆盖不好的交互改用 `browser_select_option`/`browser_drag`/`browser_run_code_unsafe`；'
            + '确实需要更长时间时调大 `BROWSER_MCP_TIMEOUT_ACTION`。',
        );
    }

    // 4) 第 51 轮实测：只读/禁用字段把整批 fill_form 或单个 browser_type 拖到动作超时。
    //    上游 Call log 会留下 `locator resolved to <input ... readonly>` 这类原文，
    //    Playwright 的 fill 要等字段变为「可编辑」，只读框永远等不到，于是耗满动作预算，
    //    而报错串只是一句 Timeout——模型看不出是字段属性问题，会反复重试或误判页面坏了。
    if (isBackendActionTimeout(raw) && /\breadonly\b|\bdisabled\b/i.test(raw)) {
        hints.push(
            '- 超时的直接原因是**目标字段只读或被禁用**（上面 Call log 里的 `readonly`/`disabled`）：'
            + 'Playwright 的 `fill` 会一直等它变为可编辑，因此再调大超时也不会成功。',
        );
        hints.push(
            '- 机构名称、客户编号、审批状态这类**只读/禁用回显框不要放进 `browser_fill_form`**：'
            + '上游按 `fields` 顺序逐个执行，卡在哪个字段，**它之后的字段就全部不再执行**'
            + '（实测只读框排在前面时，同批的正常下拉一个都没落值）。'
            + '只读框改用 `browser_evaluate` 赋值并派发 `input`/`change`（实测 `readonly` 不影响脚本赋值），'
            + '其余可编辑字段单独重填或重排到它之前。',
        );
    }

    // 5) 第 51 轮实测（探针3 Z2 / 探针4 Y1–Y3）：`browser_fill_form` 的 combobox 按**可见文本**匹配，
    //    传 `<option value="x">` 的 value 属性会一直报 "did not find some options" 直到等满动作预算。
    //    这正好与 `browser_select_option`（按 value 匹配）相反，模型极易写混。
    if (/did not find some options/i.test(raw)) {
        hints.push(
            '- 这是 `browser_fill_form` 给 **combobox 传了 `<option>` 的 `value` 属性**：上游按**下拉里的可见文本**匹配选项，'
            + '实测传 `"x"` 等满 3542ms 超时、传 `"选项X"` 仅 10ms 成功；子串（`"X"`）也不匹配，必须整段文本一致。',
        );
        hints.push(
            '- 改法：把该字段的 `value` 换成可见文本重试；若只知道 option 的 value、拿不到显示文本，'
            + '改用 `browser_select_option` 传 `values` 数组（它**按 value 属性匹配**，实测单值/多选各 12ms 成功）。',
        );
    }

    if (!hints.length) return raw;
    return `${raw}\n\n[参数与后续动作提示]\n${hints.join('\n')}`;
}

/**
 * 模型侧单次工具输出的字符预算。
 *
 * 实测（第 49 轮探针1/2，60 行 x 13 列 + 40 层嵌套 DOM 的贴现利率矩阵页）：
 * - `browser_snapshot` 整页 = **58270 字符 / 102 KiB**（≈3 万 token），一次就吃掉大块上下文；
 *   分页采集几十页必然撑爆，而且这条路径此前**没有任何宿主兜底**（旧指引只是提醒模型"注意别撑爆"）。
 * - `browser_evaluate` 取整页 `innerText` = 18309 字符；只取 3 列 = 3383 字符。
 * - `browser_snapshot` 传 `target:'table'` 只降到 53801 字符（**作用域几乎不省**）；
 *   真正有效的是 `depth`：depth=3 → 20230，depth=1 → 2899。
 * - 交互类响应（navigate/click）本身只有 0.2–0.3 KiB，不需要处理。
 *
 * 默认 16000 字符：约为整页快照的 1/3.6，足够装下常见表单快照，又不至于单次占用上万 token。
 * 设 `BROWSER_MCP_MAX_TEXT_CHARS=0` 关闭兜底（完整原文照回）；非法值回退默认。
 */
export function resolvePlaywrightMaxTextChars(env: NodeJS.ProcessEnv = process.env): number {
    const raw = Number(env.BROWSER_MCP_MAX_TEXT_CHARS);
    if (!Number.isFinite(raw)) return DEFAULT_MODEL_TEXT_BUDGET;
    return raw > 0 ? Math.floor(raw) : 0;
}

const DEFAULT_MODEL_TEXT_BUDGET = 16_000;

/**
 * 动作后的页面安静等待（ms）。@playwright/mcp 的 waitForCompletion 默认会为每个
 * 动作/脚本调用额外等 500ms（1.61 alpha 甚至因 bug 固定等 1000ms）；多数同步 DOM 更新
 * 在动作完成时已落定，网络请求本身仍会被 waitForCompletion 追踪等待。降到 100ms 并
 * 允许用 BROWSER_MCP_SETTLE_MS 调整（0 关闭，非法/负数回退默认）。
 */
export const DEFAULT_PLAYWRIGHT_SETTLE_MS = 100;

export function resolvePlaywrightSettleMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.BROWSER_MCP_SETTLE_MS;
    if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_PLAYWRIGHT_SETTLE_MS;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PLAYWRIGHT_SETTLE_MS;
    return Math.min(30_000, Math.floor(parsed));
}

/** 截断后返回给模型的预览结构（头部为主，尾部保留分页/按钮等收尾信息） */
const MODEL_TEXT_HEAD_RATIO = 0.7;
const MODEL_TEXT_TAIL_RATIO = 0.3;

/**
 * 规划超长输出的截断方案（纯函数，便于测试）。
 * `budget <= 0` 或未超预算时 `truncated=false`，调用方必须原样返回、不得落盘。
 */
export function planPlaywrightTextTruncate(
    text: string,
    budget: number,
): { truncated: boolean; head: string; tail: string; totalChars: number } {
    const totalChars = text.length;
    if (budget <= 0 || totalChars <= budget) {
        return { truncated: false, head: text, tail: '', totalChars };
    }
    const headLen = Math.max(1, Math.floor(budget * MODEL_TEXT_HEAD_RATIO));
    const tailLen = Math.max(1, Math.floor(budget * MODEL_TEXT_TAIL_RATIO));
    let head = text.slice(0, headLen);
    let tailStart = Math.max(headLen, totalChars - tailLen);
    let tail = text.slice(tailStart);

    // 必须落在**整行边界**：快照是 YAML 形态，按字符切会把 `ref=e123` 截成 `ref=e12`，
    // 模型拿这个半截 ref 去交互必然失败重试（等于把预览变成错误信息源）。
    const headBreak = head.lastIndexOf('\n');
    if (headBreak > 0) head = head.slice(0, headBreak);
    const tailBreak = tail.indexOf('\n');
    if (tailBreak >= 0 && tailBreak + 1 < tail.length) tail = tail.slice(tailBreak + 1);

    return { truncated: true, head, tail, totalChars };
}

/** 超长输出落盘子目录（我们自建，只清理自己写的 `dump-` 前缀文件） */
const TRUNCATED_DUMP_DIR = 'truncated';
/** 落盘保留份数：分页采集会反复触发，不能无上限堆积在 `.temp` */
const TRUNCATED_DUMP_KEEP = 20;

/** 按 mtime 保留最新 N 份 `dump-*`，失败静默（只是回收磁盘） */
async function pruneTruncatedDumps(dir: string): Promise<void> {
    try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const dumps = entries
            .filter((e) => e.isFile() && e.name.startsWith('dump-'))
            .map((e) => path.join(dir, e.name));
        if (dumps.length <= TRUNCATED_DUMP_KEEP) return;
        const stats = await Promise.all(dumps.map(async (file) => {
            try {
                return { file, mtime: (await fs.stat(file)).mtimeMs };
            } catch {
                return { file, mtime: 0 };
            }
        }));
        for (const item of stats.sort((a, b) => b.mtime - a.mtime).slice(TRUNCATED_DUMP_KEEP)) {
            await fs.rm(item.file, { force: true }).catch(() => undefined);
        }
    } catch {
        // 目录还没建或权限异常，忽略
    }
}

/**
 * 模型侧输出预算兜底：超过预算时把**完整原文落盘**，只回头尾预览 + 续读路径。
 *
 * 为什么必须做：探针实测一次整页快照就有 58270 字符（≈3 万 token），而旧实现只在提示词里
 * 提醒模型"注意别撑爆"，没有任何硬约束——分页采集几十页时上下文直接被挤掉，表现为"越翻越傻"
 * 或直接超限报错，用户侧完全看不出是快照体积造成的。
 *
 * 只在 `executeTool`（模型侧）生效：`callNativeTool` 自己拼原始文本、不经 `formatResult`，
 * 服务端编排（表单采集、URL 探测等）继续拿完整原文，不受影响。
 * 落盘失败时**宁可回超长原文也不丢数据**（截断丢内容比多耗 token 更糟）。
 */
export async function boundPlaywrightModelText(
    formatted: unknown,
    workspaceRoot: string,
    nativeToolName: string,
): Promise<unknown> {
    // 第 64 轮：`formatResult` 对「只有 structuredContent 没有 text」的工具返回对象，
    // 这类结果原先直接 `return formatted` 绕过预算（宽表 79459 字符实测原样回灌）。
    // 结构化结果按 JSON 序列化后走同一套预算；未超预算时仍返回**原对象**，不改变调用方形态。
    const isStructured = formatted !== null && typeof formatted === 'object';
    // 错误对象刻意不截断：它带的是"参数与后续动作提示"（第 48 轮），截掉尾部反而
    // 把可执行指引切坏；体积也远小于快照/结构化表格。
    if (isStructured) {
        const record = formatted as Record<string, unknown>;
        if (record.isError === true || record.status === 'error') return formatted;
    }
    let payload: string;
    if (typeof formatted === 'string') {
        payload = formatted;
    } else if (isStructured) {
        try {
            payload = JSON.stringify(formatted);
        } catch {
            // 循环引用等无法序列化的对象：保持原样（无预算可用，但至少不崩）
            return formatted;
        }
    } else {
        return formatted;
    }
    const budget = resolvePlaywrightMaxTextChars(process.env);
    const plan = planPlaywrightTextTruncate(payload, budget);
    if (!plan.truncated) return formatted;

    const dir = path.join(playwrightFilesRoot(workspaceRoot), TRUNCATED_DUMP_DIR);
    const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const target = path.join(
        dir,
        `dump-${stamp}-${safeSegment(nativeToolName, 'tool')}.${isStructured ? 'json' : 'txt'}`,
    );
    try {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(target, payload, 'utf-8');
    } catch (err: any) {
        console.warn(
            `${getTS()} [BrowserMcpAdapter] ⚠ 超长输出落盘失败，改回完整返回: ${err?.message || err}`,
        );
        return formatted;
    }
    await pruneTruncatedDumps(dir).catch(() => undefined);

    const rel = path.relative(workspaceRoot, target);
    console.warn(
        `${getTS()} [BrowserMcpAdapter] ✂ ${nativeToolName} 输出 ${plan.totalChars} 字符超过模型预算 `
        + `${budget}，已落盘 ${rel}`,
    );
    return [
        `[输出过长已截断：原文 ${plan.totalChars} 字符，此处仅保留头 ${plan.head.length} + 尾 ${plan.tail.length} 字符]`,
        plan.head,
        '\n\n……（中间省略，未回传）……\n\n',
        plan.tail,
        `\n[完整原文] ${rel}（相对工作区根）`,
        '[后续动作] 需要被省略的部分时，**不要重跑本工具**：用 `read_file` 带 offset/limit 分段读该文件；',
        '只要少量字段就改用 `browser_evaluate` 精确取值；整页快照太大时用 `browser_snapshot` 的 `depth`（实测 depth=3 缩到 20%、depth=1 缩到 5%，`target` 作用域几乎不省）；',
        '翻页采集请每页只取需要的列并 `write_file` 追加落盘，最后汇总。',
    ].join('\n');
}

/**
 * 计算单个工具调用的宿主超时。
 * 必须给 MCP CLI 自身的预算留出余量，否则会在 CLI 还正常工作时就把它杀掉。
 */
export function resolvePlaywrightToolTimeout(
    nativeToolName: string,
    env: NodeJS.ProcessEnv = process.env,
    args: Record<string, unknown> = {},
): number {
    const readPositive = (value: string | undefined, fallback: number): number => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };

    const opensNavigableTab = nativeToolName === 'browser_tabs'
        && (args.action === 'new' || args.action === 'create')
        && typeof args.url === 'string' && args.url.trim().length > 0;
    if (NAVIGATION_TOOL_NAMES.has(nativeToolName)
        || NAVIGATION_CAPABLE_TOOL_NAMES.has(nativeToolName)
        || opensNavigableTab) {
        const navigationBudget = readPositive(env.BROWSER_MCP_TIMEOUT_NAVIGATION, 120_000);
        return Math.max(DEFAULT_TOOL_TIMEOUT, navigationBudget + 30_000);
    }
    const actionBudget = readPositive(env.BROWSER_MCP_TIMEOUT_ACTION, 10_000);
    return Math.max(DEFAULT_TOOL_TIMEOUT, actionBudget + 20_000);
}

/** 构建桥接工具名 */
export function buildPlaywrightToolName(nativeToolName: string): string {
    return `${PLAYWRIGHT_MCP_PREFIX}${TOOL_NAME_SEPARATOR}${nativeToolName}`;
}

/** 解析桥接工具名 */
export function parsePlaywrightToolName(agentToolName: string): { nativeToolName: string } | null {
    const idx = agentToolName.indexOf(TOOL_NAME_SEPARATOR);
    if (idx <= 0) return null;
    const prefix = agentToolName.slice(0, idx);
    if (prefix !== PLAYWRIGHT_MCP_PREFIX) return null;
    return {
        nativeToolName: agentToolName.slice(idx + TOOL_NAME_SEPARATOR.length),
    };
}

// ============================================================
// BrowserMcpAdapter
// ============================================================

/**
 * 从 openIndex 起做字符串感知的括号配平，返回与之配平的闭合括号下标；未配平返回 -1。
 * 必须跳过字符串字面量内的括号与转义，否则 `"金额": "A{B"` 之类内容会把边界算错。
 */
function findBalancedJsonEnd(source: string, openIndex: number): number {
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    for (let i = openIndex; i < source.length; i += 1) {
        const ch = source[i];
        if (inString) {
            if (escaped) { escaped = false; continue; }
            if (ch === '\\') { escaped = true; continue; }
            if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{' || ch === '[') { stack.push(ch); continue; }
        if (ch === '}' || ch === ']') {
            const open = stack[stack.length - 1];
            if (!((ch === '}' && open === '{') || (ch === ']' && open === '['))) return -1;
            stack.pop();
            if (stack.length === 0) return i;
        }
    }
    return -1;
}

/**
 * 扫描起点上限：真实返回的首个 '{' 通常就是 Result JSON，一次即中；
 * 设上限只为挡住病态输入（脚本原文里上百个不配平的 '{'）退化成效应扫描。
 */
const MAX_JSON_SCAN_STARTS = 64;

/** 见 BrowserMcpAdapter.parseEvaluateJson 的注释说明（独立成函数便于单测直接覆盖真实返回形态）。 */
export function parseEvaluateJsonValue<T>(text: string): T | null {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    let visited = 0;
    for (let start = 0; start < trimmed.length; start += 1) {
        const ch = trimmed[start];
        if (ch !== '{' && ch !== '[') continue;
        if (visited >= MAX_JSON_SCAN_STARTS) return null;
        visited += 1;
        const end = findBalancedJsonEnd(trimmed, start);
        if (end <= start) continue;
        try {
            return JSON.parse(trimmed.slice(start, end + 1)) as T;
        } catch {
            // 该起点配平后仍不是合法 JSON，继续找下一个起点
        }
    }
    return null;
}

export class BrowserMcpAdapter {
    private static instance: BrowserMcpAdapter;

    /**
     * Worker 启动器：Electron 主进程注入 utilityProcess 版本；
     * 未注入时（纯 Node / 本地调试）回退到 child_process.fork。
     */
    private static workerSpawner: PlaywrightWorkerSpawner | null = null;
    /** Worker bundle 路径；为空时按约定目录探测 */
    private static workerEntry: string | null = null;

    /** scopeKind\u0000sessionId\u0000userId\u0000workspaceRoot → AdapterState */
    private connections = new Map<string, AdapterState>();
    /** key → 连续连接失败状态；不随 AdapterState 重建而清零。 */
    private connectionFailures = new Map<string, { count: number; retryAfter: number; lastError: string }>();

    /** userId+workspace → 上次自动保存登录态的时间（节流用） */
    private lastAutoSaveAt = new Map<string, number>();

    private constructor() {}

    public static getInstance(): BrowserMcpAdapter {
        if (!BrowserMcpAdapter.instance) {
            BrowserMcpAdapter.instance = new BrowserMcpAdapter();
        }
        return BrowserMcpAdapter.instance;
    }

    /**
     * 注入 Worker 运行时（由 Electron 主进程在启动时调用）。
     * 不注入时自动使用 child_process 版本，保证非 Electron 环境同样具备隔离能力。
     */
    public static configureWorkerRuntime(options: {
        spawner?: PlaywrightWorkerSpawner | null;
        entry?: string | null;
    }): void {
        BrowserMcpAdapter.workerSpawner = options.spawner ?? null;
        BrowserMcpAdapter.workerEntry = options.entry ?? null;
    }

    /** 解析 Worker bundle 路径（开发/打包两种布局） */
    public static resolveWorkerEntry(): string | null {
        if (BrowserMcpAdapter.workerEntry && existsSync(BrowserMcpAdapter.workerEntry)) {
            return BrowserMcpAdapter.workerEntry;
        }
        const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath || '';
        const candidates = [
            path.resolve(process.cwd(), 'dist', 'workers', 'playwrightMcpWorker.cjs'),
            path.resolve(process.cwd(), 'workers', 'playwrightMcpWorker.cjs'),
            // 从仓库根目录启动（如独立 server 进程）时指向 electron 产物
            path.resolve(process.cwd(), 'electron', 'dist', 'workers', 'playwrightMcpWorker.cjs'),
            path.resolve(process.cwd(), '..', 'dist', 'workers', 'playwrightMcpWorker.cjs'),
            resourcesPath ? path.resolve(resourcesPath, 'workers', 'playwrightMcpWorker.cjs') : '',
        ].filter(Boolean);
        return candidates.find((candidate) => existsSync(candidate)) || null;
    }

    private static resolveWorkerSpawner(): PlaywrightWorkerSpawner {
        if (BrowserMcpAdapter.workerSpawner) return BrowserMcpAdapter.workerSpawner;
        const entry = BrowserMcpAdapter.resolveWorkerEntry();
        if (!entry) {
            throw new Error(
                '未找到 Playwright Worker bundle（playwrightMcpWorker.cjs）。'
                + '请先执行 `pnpm --filter deepseek-ide-agent-electron run build:playwright-worker`。',
            );
        }
        BrowserMcpAdapter.workerSpawner = new ChildProcessPlaywrightSpawner({ entry, env: process.env });
        return BrowserMcpAdapter.workerSpawner;
    }

    /** 显式会话优先；Agent worker 可从注入环境恢复。其余场景必须显式 standalone。 */
    private static resolveScope(
        options: BrowserSessionScope | string,
        sessionDir?: string,
    ): ResolvedBrowserSessionScope {
        const clean = (value: string | undefined): string | undefined => value?.trim() || undefined;
        const explicitSessionId = clean(typeof options === 'string' ? options : options?.sessionId);
        const explicitSessionDir = clean(sessionDir) || clean(typeof options === 'string' ? undefined : options?.sessionDir);
        if (explicitSessionId) {
            return {
                sessionId: explicitSessionId,
                sessionDir: explicitSessionDir,
                scopeKind: 'session',
            };
        }

        const environmentSessionId = clean(process.env.AGENT_SESSION_ID);
        if (environmentSessionId) {
            return {
                sessionId: environmentSessionId,
                sessionDir: explicitSessionDir || clean(process.env.AGENT_SESSION_DIR),
                scopeKind: 'session',
            };
        }

        if (typeof options === 'object' && options?.standalone === true) {
            return {
                sessionId: 'standalone',
                sessionDir: explicitSessionDir,
                scopeKind: 'standalone',
            };
        }
        throw new Error('Playwright Agent 调用缺少 session scope；仅测试/独立入口可显式传 { standalone: true }。');
    }

    /** session + user + workspace 三元隔离；standalone 与同名显式会话也不会合并。 */
    private static sessionKey(scope: ResolvedBrowserSessionScope, userId: string, workspaceRoot: string): string {
        return `${scope.scopeKind}\u0000${scope.sessionId}\u0000${userId}\u0000${workspaceRoot}`;
    }

    private static workerScope(
        scope: ResolvedBrowserSessionScope,
        userId: string,
        workspaceRoot: string,
    ): PlaywrightWorkerSpawnRequest {
        return {
            sessionId: scope.sessionId,
            scopeKind: scope.scopeKind,
            sessionDir: scope.sessionDir,
            userId,
            workspaceRoot,
        };
    }

    // ============================================================
    // 生命周期管理
    // ============================================================

    /**
     * 为指定用户+workspace 连接 Playwright MCP 服务器
     * 应在 workspace 初始化时调用（与 McpService.connectAll 同级）
     */
    async connect(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): Promise<void> {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const failure = this.connectionFailures.get(key);
        if (failure && failure.count >= CIRCUIT_BREAKER_THRESHOLD && failure.retryAfter > Date.now()) {
            console.warn(
                `${getTS()} [BrowserMcpAdapter] Circuit open; skip reconnect for ${Math.ceil((failure.retryAfter - Date.now()) / 1000)}s`
                + ` (${failure.lastError})`,
            );
            return;
        }

        // 已有连接则跳过
        if (this.connections.has(key)) {
            const existing = this.connections.get(key)!;
            if (existing.connected) {
                console.log(`${getTS()} [BrowserMcpAdapter] Already connected for user ${userId} @ ${workspaceRoot}`);
                return;
            }
            // 连接断开则清理重建
            await this.disconnect(userId, workspaceRoot, scope);
        }

        const startedAt = Date.now();
        console.log(`${getTS()} [BrowserMcpAdapter] Connecting Playwright MCP for user ${userId} @ ${workspaceRoot}...`);

        let spawner: PlaywrightWorkerSpawner;
        try {
            spawner = BrowserMcpAdapter.resolveWorkerSpawner();
        } catch (err: any) {
            // Worker bundle 缺失属于部署问题，直接失败并保留原状态，不抛给调用方
            console.error(`${getTS()} [BrowserMcpAdapter] ❌ Worker runtime unavailable: ${err?.message || err}`);
            return;
        }

        const state: AdapterState = {
            worker: new PlaywrightWorkerClient({
                spawner,
                scope: BrowserMcpAdapter.workerScope(scope, userId, workspaceRoot),
                onStateChange: (connected, reason) => {
                    const current = this.connections.get(key);
                    if (!current || current !== state) return;
                    if (connected !== current.connected) {
                        console.log(
                            `${getTS()} [BrowserMcpAdapter] Worker state → ${connected ? 'connected' : 'disconnected'}`
                            + (reason ? ` (${reason})` : ''),
                        );
                    }
                    current.connected = connected;
                    if (!connected && reason) {
                        current.lastError = reason;
                    }
                },
            }),
            connected: false,
            tools: [],
            resources: [],
            prompts: [],
lastConnectedAt: 0,
            errorCount: 0,
            persist: {
                userId,
                workspaceRoot,
                scope,
                sessionRoot: BrowserMcpAdapter.sessionRoot(workspaceRoot, scope),
            },
        };

        try {
            const launchConfig = await this.buildLaunchConfig(workspaceRoot, scope, userId);
            const result = await state.worker.connect(launchConfig, true);

            state.connected = true;
            state.tools = result.tools;
            state.resources = result.resources;
            state.prompts = result.prompts;
            state.lastConnectedAt = startedAt;
            state.errorCount = 0;
            state.lastError = undefined;
            this.connectionFailures.delete(key);

            this.connections.set(key, state);

            const duration = Date.now() - startedAt;
            console.log(
                `${getTS()} [BrowserMcpAdapter] ✅ Connected Playwright MCP via worker `
                + `(${result.tools.length} tools, ${result.resources.length} resources, `
                + `${result.prompts.length} prompts, ${duration}ms, worker pid=${result.pid ?? 'n/a'})`,
            );
        } catch (err: any) {
            const previous = this.connectionFailures.get(key)?.count || 0;
            const count = previous + 1;
            const retryAfter = count >= CIRCUIT_BREAKER_THRESHOLD ? Date.now() + 60_000 : 0;
            state.connected = false;
            state.errorCount = count;
            state.lastError = String(err?.message || err);
            this.connectionFailures.set(key, { count, retryAfter, lastError: state.lastError });
            this.connections.set(key, state);
            console.error(`${getTS()} [BrowserMcpAdapter] ❌ Failed to connect: ${state.lastError}`);

            // 连接失败不保留半死状态：杀掉 worker，下次 connect 会重新拉起干净进程
            try { await state.worker.dispose(); } catch {}
        }
    }

    /**
     * 构建 Playwright MCP 启动配置。
     *
     * 注意：Electron 主进程下 process.execPath 指向 electron.exe 而非 node.exe。
     * 若不加区分地把 electron.exe 当作 Node 可执行文件去启动 Playwright MCP CLI，
     * Electron 会尝试把该 CLI 脚本当作应用入口加载（而不是以纯 Node 脚本运行），
     * 导致 MCP stdio 握手失败。因此设置 ELECTRON_RUN_AS_NODE=1 强制子进程以纯
     * Node 进程运行；非 Electron 环境下该变量被忽略。
     */
    private static sessionRoot(workspaceRoot: string, scope: ResolvedBrowserSessionScope): string {
        return scope.sessionDir
            ? path.join(scope.sessionDir, 'tools', 'playwright')
            : path.join(
                workspaceRoot,
                '.temp',
                'playwright-mcp',
                'sessions',
                Buffer.from(`${scope.scopeKind}:${scope.sessionId}`, 'utf8').toString('base64url'),
            );
    }

    private async buildLaunchConfig(
        workspaceRoot: string,
        scope: ResolvedBrowserSessionScope,
        userId: string,
    ): Promise<PlaywrightMcpLaunchConfig> {
        // 1. 解析 Playwright MCP CLI 路径，并为每个会话建立独立输出与浏览器 profile。
        const cliPath = BrowserMcpAdapter.resolveMcpCliPath();
        const sessionRoot = BrowserMcpAdapter.sessionRoot(workspaceRoot, scope);
        const outputRoot = path.join(sessionRoot, 'output');
        const persistMode = resolvePlaywrightPersistMode(process.env);
        // storage/profile 的落点由「工作区 + userId」决定（跨会话稳定）；
        // 只有 off 模式才退回会话级临时目录。
        const userDataDir = persistMode === 'profile'
            ? path.join(playwrightStateRoot(workspaceRoot, userId), 'profile')
            : path.join(sessionRoot, 'profile');
        const savedStateFile = persistMode === 'storage' ? storageStateFile(workspaceRoot, userId) : '';
        // 第 60 轮 R60-2（真实浏览器实测）：**文件存在 ≠ 登录态可用**。读档会丢掉已过期 cookie，
        // 一份全部过期的登录态读出来是空壳；旧实现只看 existsSync 就注入 --storage-state，
        // 结果浏览器仍未登录（document.cookie 为空），而工具一律报「已保存/会自动加载」，
        // 模型据此跳过登录。这里改为按内容判定可用性。
        let hasUsableSavedState = false;
        if (savedStateFile && existsSync(savedStateFile)) {
            const saved = await readStorageStateFile(savedStateFile);
            hasUsableSavedState = evaluateStorageStateFreshness(saved).usable;
            if (!hasUsableSavedState) {
                console.warn(
                    `${getTS()} [BrowserMcpAdapter] 已保存的登录态已失效（cookie 全部过期或值被置空），`
                    + '本次启动不注入，需重新登录',
                );
            }
        }
        await Promise.all([
            fs.mkdir(outputRoot, { recursive: true }),
            ...(persistMode === 'profile' ? [fs.mkdir(userDataDir, { recursive: true })] : []),
        ]);

        // 2. 构建启动参数
        // 离线部署时用户配置的 chrome 可能不存在（Playwright MCP 只认已安装浏览器），
        // 缺失时回退 Edge，避免整个 browser_* 工具组在目标机器上不可用。
        const requestedBrowser = String(process.env.BROWSER_MCP_BROWSER || 'chrome').trim();
        const browserChannel = resolveBrowserChannel(requestedBrowser);
        const requestedChannel = requestedBrowser.toLowerCase();
        if ((requestedChannel === 'chrome' || requestedChannel === 'msedge') && browserChannel !== requestedChannel) {
            console.warn(
                `${getTS()} [BrowserMcpAdapter] 未检测到 ${requestedBrowser}，回退浏览器 channel=${browserChannel}`,
            );
        }

const cliArgs: string[] = [
            cliPath,
            '--browser',
            browserChannel,
            '--output-dir',
            outputRoot,
            // storage/off：profile 只放内存（isolated），登录态由 storageState 文件承载，
            // 多会话可并行，不会像持久 profile 那样互相抢 Chrome 的 profile 锁。
            ...(persistMode === 'profile' ? ['--user-data-dir', userDataDir] : ['--isolated']),
            // browser_storage_state / browser_set_storage_state 属于 opt-in 能力，
            // 不显式追加 storage，桥接层就完全没有 cookie 工具；
            // 同理 browser_pdf_save 属于 pdf 能力，不追加就永远看不到「发票转 PDF」。
            '--caps',
            withStorageCapability(process.env.BROWSER_MCP_CAPS, resolvePlaywrightDefaultCaps(process.env)),
            // 已保存的登录态在浏览器启动时直接注入（--storage-state 仅对 isolated 生效）
            ...(hasUsableSavedState && savedStateFile ? ['--storage-state', savedStateFile] : []),
            '--timeout-navigation',
            String(process.env.BROWSER_MCP_TIMEOUT_NAVIGATION || '120000'),
            '--timeout-action',
            String(process.env.BROWSER_MCP_TIMEOUT_ACTION || '10000'),
            // 覆盖上游默认 500ms settle（1.61 alpha 还会因 bug 固定睡 1000ms）；
            // 仅当 MCP 实际解析到的 playwright-core 支持该参数时下发，避免旧依赖安装启动失败
            ...(BrowserMcpAdapter.mcpCliSupportsSettle(cliPath)
                ? ['--timeout-settle', String(resolvePlaywrightSettleMs(process.env))]
                : []),
            // 截图/视觉内容块默认不回传（详见 resolvePlaywrightImageResponses）：
            // 适配层无法把 image 放进 role:'tool' 字符串消息，MCP 侧的解码缩放与
            // base64 IPC 全是白耗。图片统一走「落盘 + view_image」通道。
            '--image-responses',
            resolvePlaywrightImageResponses(process.env),
        ];

        // 允许访问 file:// 本地 HTML 文件（默认开启，方便预览本地页面）
        // 关闭方式：设置 BROWSER_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS=false
        if (String(process.env.BROWSER_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS || 'true').toLowerCase() !== 'false') {
            cliArgs.push('--allow-unrestricted-file-access');
        }

        // headless 模式（默认非 headless，方便调试）
        if (String(process.env.BROWSER_MCP_HEADLESS || '').toLowerCase() === 'true') {
            cliArgs.push('--headless');
        }

        // 忽略 HTTPS 证书错误（本地开发服务器常用自签名证书）
        if (String(process.env.BROWSER_MCP_IGNORE_HTTPS_ERRORS || '').toLowerCase() === 'true') {
            cliArgs.push('--ignore-https-errors');
        }

        // 禁用沙箱（Docker/CI 环境需要）
        if (String(process.env.BROWSER_MCP_NO_SANDBOX || '').toLowerCase() === 'true') {
            cliArgs.push('--no-sandbox');
        }

        // 自定义视口大小
        const viewportSize = String(process.env.BROWSER_MCP_VIEWPORT_SIZE || '').trim();
        if (viewportSize) {
            cliArgs.push('--viewport-size', viewportSize);
        }

// 隔离模式（off）：每次会话独立内存 profile，不加载也不保存登录态。
        // 注意 storage 模式已经在上面 push 过 --isolated，不要重复添加。
        if (persistMode === 'off') {
            cliArgs.push('--isolated');
        }

        if (persistMode === 'profile') {
            // 持久 profile 会被 Chrome 独占，同工作区并发会话会冲突或串号，启动时就提醒。
            console.warn(
                `${getTS()} [BrowserMcpAdapter] 持久 profile 模式：同一工作区同时只应有一个浏览器会话`
                + `（profile=${userDataDir}）`,
            );
        }

        return {
            command: process.execPath,
            args: cliArgs,
            cwd: workspaceRoot,
            env: {
                ...(process.env as Record<string, string>),
                ELECTRON_RUN_AS_NODE: '1',
            },
        };
    }

    /**
     * 工具调用前改写参数。
     *
     * 两类改写：
     * 1. `browser_navigate`：目标是把浏览器当文档渲染的 SVG 会让 `@playwright/mcp`
     *    内部僵死 30s（详见 PlaywrightNavigation 的实测矩阵），因此改写成自动生成的 HTML 包装页。
     * 2. 输出型工具的 `filename`：收敛到工作区 `.temp/playwright-mcp/files` 下并预建父目录
     *    （详见 {@link resolvePlaywrightOutputFile}，第 47 轮实测的两条上游行为）。
     */
    private async prepareToolParams(
        nativeToolName: string,
        params: Record<string, unknown>,
        workspaceRoot: string,
        scope: ResolvedBrowserSessionScope,
    ): Promise<{ params: Record<string, unknown>; rewrittenFrom?: string; preparedUrl?: string }> {
        // 先归一化参数方言（上游 zod 严格校验必需字段，写错就 2ms 失败、浏览器一点没动）
        const { params: normalized } = normalizePlaywrightToolArgs(nativeToolName, params);

        if (nativeToolName !== 'browser_navigate') {
            return await this.prepareOutputFilename(nativeToolName, normalized, workspaceRoot);
        }
        const url = typeof normalized.url === 'string' ? normalized.url : '';
        if (!url) return { params: normalized };

        try {
            const prepared = await prepareNavigation(url, {
                workspaceRoot,
                sessionDir: BrowserMcpAdapter.sessionRoot(workspaceRoot, scope),
            });
            if (!prepared.rewrittenFrom) return { params: normalized };
            console.log(
                `${getTS()} [BrowserMcpAdapter] 🎞  SVG 导航改写为 HTML 包装页: ${prepared.rewrittenFrom} → ${prepared.url}`,
            );
            return {
                params: { ...normalized, url: prepared.url },
                rewrittenFrom: prepared.rewrittenFrom,
                preparedUrl: prepared.url,
            };
        } catch (err: any) {
            // 改写失败就按原样交给 MCP（保持既有行为），由上层超时兜底
            console.warn(`${getTS()} [BrowserMcpAdapter] SVG 导航改写失败，回退原样: ${err?.message || err}`);
            return { params: normalized };
        }
    }

    /**
     * 把输出型工具的 `filename` 收敛到 `.temp/playwright-mcp/files` 下并预建父目录。
     *
     * 非白名单工具、无 filename、filename 非字符串或空白时原样返回（零副作用）。
     * `mkdir` 失败不阻断调用——仍把改写后的绝对路径交给 MCP，让它按自身逻辑报错，
     * 不至于因宿主侧文件系统异常把一次本来能成功的截图/导出彻底打死。
     */
    private async prepareOutputFilename(
        nativeToolName: string,
        params: Record<string, unknown>,
        workspaceRoot: string,
    ): Promise<{ params: Record<string, unknown> }> {
        if (!PLAYWRIGHT_OUTPUT_FILENAME_TOOLS.has(nativeToolName)) return { params };
        const raw = params.filename;
        if (typeof raw !== 'string' || !raw.trim()) return { params };

        const target = resolvePlaywrightOutputFile(raw.trim(), workspaceRoot);

        // 即使路径未被改写（本就是规范化的绝对路径），也必须补建父目录：
        // 上游显式 filename 分支从不 mkdir，否则照样 ENOENT。
        try {
            await fs.mkdir(path.dirname(target), { recursive: true });
        } catch (err: any) {
            console.warn(
                `${getTS()} [BrowserMcpAdapter] ⚠ 预建产物目录失败（交给 MCP 自行处理）: `
                + `${path.dirname(target)} — ${err?.message || err}`,
            );
        }
        if (target === raw) return { params };
        return { params: { ...params, filename: target } };
    }

    /** 把结果文本里出现过的包装页 URL 还原成用户请求的原始 URL */
    private restoreOriginalUrl(formatted: unknown, originalUrl: string, preparedUrl: string): unknown {
        if (typeof formatted !== 'string') return formatted;
        return formatted.split(preparedUrl).join(originalUrl);
    }

    /**
     * 记录会话健康度。
     *
     * MCP 的 `isError` 结果并不代表「这次调用只是失败」：带 `browserBackend.callTool`
     * 前缀的超时、以及 `Target page, context or browser has been closed` 意味着浏览器
     * 后端已经僵死，继续复用只会让后续每个调用都白等 30s（真实日志里就是这样连锁失败的）。
     * 这里主动让监督器重建 worker，让下一次调用拿到干净的浏览器。
     *
     * 注意不要把普通的 `page.goto: Timeout 120000ms exceeded` 也算进来——那只是这一次
     * 导航慢，重建会连带丢掉当前标签与会话。
     */
    /**
     * 维护快照 ref 的新鲜度（见 {@link invalidatesSnapshotRefs}）。
     *
     * 只在成功回包上判定：调用失败时页面状态未知，维持原有标记比猜测更安全。
     * `browser_snapshot` 成功是唯一的续期入口——探针4 F1b/F2a 实测 `browser_click` 与
     * `browser_navigate` 的响应虽含 `### Snapshot`，但**不回传任何 `ref=`**，无法从中收割可用 ref。
     */
    private trackSnapshotRefs(
        state: AdapterState,
        nativeToolName: string,
        callParams: Record<string, unknown>,
        rawResult: unknown,
        resultText?: string,
    ): void {
        if (!rawResult || typeof rawResult !== 'object') return;
        if ((rawResult as Record<string, unknown>).isError) return;

        if (invalidatesSnapshotRefs(nativeToolName, callParams)) {
            state.refsStale = true;
            state.lastSnapshotUrl = undefined;
            return;
        }

        const url = extractMcpPageUrl(resultText ?? extractMcpResultText(rawResult));
        if (nativeToolName === 'browser_snapshot') {
            state.refsStale = false;
            if (url) state.lastSnapshotUrl = url;
            return;
        }
        // 交互工具自己触发了跳转（表单提交重定向、SPA 换页）：文档变了，编号同样不可信
        if (url && state.lastSnapshotUrl && url !== state.lastSnapshotUrl) {
            state.refsStale = true;
            state.lastSnapshotUrl = undefined;
        }
    }

    private noteSessionHealth(
        state: AdapterState,
        rawResult: unknown,
        nativeToolName: string,
        resultText?: string,
    ): void {
        if (!rawResult || typeof rawResult !== 'object') return;
        const result = rawResult as Record<string, unknown>;
        if (!result.isError) {
            // 后端还能干活，之前的动作超时计数作废
            if (state.backendTimeoutStreak) state.backendTimeoutStreak = 0;
            return;
        }

        const text = resultText ?? extractMcpResultText(rawResult);
        if (!isBrowserSessionUnhealthy(text)) return;
        // 一次僵死只触发一次重建（重建期间 connected 已经是 false）
        if (!state.connected) return;

        // 第 48 轮实测：`browserBackend.callTool: Timeout Nms exceeded` 只是那一次动作超时，
        // 后续 snapshot/evaluate 实测全部正常。单次不重建，避免白丢标签页、未提交表单和
        // 会话型登录态（企业录单场景代价极高）；连续命中才按整链僵死处理。
        if (isBackendActionTimeout(text)) {
            const streak = (state.backendTimeoutStreak || 0) + 1;
            state.backendTimeoutStreak = streak;
            if (streak < BACKEND_TIMEOUT_RESTART_STREAK) {
                console.warn(
                    `${getTS()} [BrowserMcpAdapter] ⏱ ${nativeToolName} 后端动作超时（连续 ${streak}/`
                    + `${BACKEND_TIMEOUT_RESTART_STREAK} 次），暂不重建会话；若确实是慢操作，`
                    + '可调大 BROWSER_MCP_TIMEOUT_ACTION 或改用 browser_evaluate/browser_run_code_unsafe',
                );
                return;
            }
        }

        state.connected = false;
        // 会话重建后所有标签页都没了，旧 ref 一并作废（与陈旧 ref 守卫口径一致）
        state.refsStale = true;
        state.lastSnapshotUrl = undefined;
        state.lastError = `浏览器会话已失效（${nativeToolName}）`;
        console.warn(
            `${getTS()} [BrowserMcpAdapter] ⚠️ ${nativeToolName} 返回 MCP 级错误，判定浏览器已僵死，重建 worker`,
        );
void (async () => {
            // 浏览器已僵死，仍先抢救一次登录态：多数「页面关闭但 context 存活」的场景下
            // storageState 还能导出，抢在 kill 前落盘可省掉下一轮重新登录。
            await this.captureStorageStateBestEffort(state, `unhealthy:${nativeToolName}`);
            await state.worker.restart(`unhealthy_result:${nativeToolName}`);
        })().catch((err: any) => {
            console.error(`${getTS()} [BrowserMcpAdapter] worker restart failed: ${err?.message || err}`);
        });
    }

    /**
     * 断开指定用户+workspace 的 Playwright MCP 连接
     */
    async disconnect(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): Promise<void> {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const state = this.connections.get(key);
        if (!state) return;

        console.log(`${getTS()} [BrowserMcpAdapter] Disconnecting Playwright MCP for user ${userId} @ ${workspaceRoot}`);
        // 关闭前把最新登录态落盘（best-effort，失败不影响关闭流程）
        await this.captureStorageStateBestEffort(state, 'disconnect');
        try { await state.worker.dispose(); } catch (err: any) {
            console.warn(`${getTS()} [BrowserMcpAdapter] Worker dispose failed: ${err?.message || err}`);
        }
        this.connections.delete(key);
        // 节流表按 userId+workspace 记账（不含 sessionId），必须按同一口径回收；
        // 只删连接 key 会让每次重连都留下一条永不回收的记录（第 22 轮起挂账项）。
        this.lastAutoSaveAt.delete(
            BrowserMcpAdapter.autoSaveKey(state.persist.userId, state.persist.workspaceRoot),
        );
    }

    /**
     * 登录态自动保存的节流 key：userId + workspaceRoot。
     * 分隔符用 NUL（不会出现在路径与用户名里），构造方式只此一处，避免记账与回收口径漂移。
     */
    private static autoSaveKey(userId: string, workspaceRoot: string): string {
        return [userId, workspaceRoot].join('\u0000');
    }

    /** 关闭所有 worker（应用退出时调用） */
    async shutdown(): Promise<void> {
        const states = Array.from(this.connections.values());
        this.connections.clear();
        this.connectionFailures.clear();
        // 节流表按 userId+workspace 记账，进程退出时一并清空（disconnect 已逐个回收，这里是兜底）
        this.lastAutoSaveAt.clear();
        // 退出前逐个抢救登录态；allSettled 保证某个僵死浏览器不会拖住整体退出
        await Promise.allSettled(states.map(async (state) => {
            await this.captureStorageStateBestEffort(state, 'shutdown');
            await state.worker.dispose();
        }));
    }

    /**
     * 获取连接状态
     */
    getConnectionState(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): AdapterState | undefined {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        return this.connections.get(BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot));
    }

    /**
     * 判断是否已连接
     */
    isConnected(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): boolean {
        return this.getConnectionState(userId, workspaceRoot, options, sessionDir)?.connected ?? false;
    }

    // ============================================================
    // 工具桥接
    // ============================================================

    /**
     * 生成所有 Playwright MCP 桥接工具的 ToolDefinition
     * 在 Agent 初始化阶段调用，注册到 ToolManager
     */
    getBridgeToolDefinitions(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): ToolDefinition[] {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);
        if (!state || !state.connected) {
            console.warn(`${getTS()} [BrowserMcpAdapter] Not connected, returning 0 bridge tools`);
            return [];
        }

        const definitions: ToolDefinition[] = [];

        for (const nativeTool of state.tools) {
            const agentName = buildPlaywrightToolName(nativeTool.name);
            const description = this.buildToolDescription(nativeTool);

            definitions.push({
                name: agentName,
                description,
                parameters: {
                    type: 'object',
                    properties: nativeTool.inputSchema.properties || {},
                    required: nativeTool.inputSchema.required || [],
                },
                execute: async (params: any, context?: any) => {
                    const resolvedUserId = context?.userId || userId;
                    const wsRoot = context?.workspaceRoot || workspaceRoot;
                    // ToolExecutionContext 可切换到另一个显式 Agent 会话；无上下文时保持定义本身的 scope。
                    const sessionScope: BrowserSessionScope = context?.sessionId
                        ? { sessionId: context.sessionId, sessionDir: context.sessionDir }
                        : scope.scopeKind === 'standalone'
                            ? { standalone: true, sessionDir: scope.sessionDir }
                            : { sessionId: scope.sessionId, sessionDir: scope.sessionDir };
                    return await this.executeTool(
                        agentName, params, resolvedUserId, wsRoot, sessionScope, undefined, context?.abortSignal,
                    );
                },
            });
        }

definitions.push(...this.buildStateToolDefinitions(scope, userId, workspaceRoot));
        console.log(`${getTS()} [BrowserMcpAdapter] Built ${definitions.length} Playwright bridge tool definitions`);
        return definitions;
    }

    /**
     * 生成 Playwright MCP 工具的 OpenAI function-calling 元数据
     */
    getBridgeToolsMetadata(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): Array<{
        type: 'function';
        function: { name: string; description: string; parameters: unknown };
    }> {
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);
        if (!state || !state.connected) return [];

        const metadata = state.tools.map((nativeTool) => {
            const agentName = buildPlaywrightToolName(nativeTool.name);
            const description = this.buildToolDescription(nativeTool);

            return {
                type: 'function' as const,
                function: {
                    name: agentName,
                    description,
                    parameters: {
                        type: 'object',
                        properties: nativeTool.inputSchema.properties || {},
                        required: nativeTool.inputSchema.required || [],
                    },
                },
            };
        });

const stateTools = STATE_TOOL_SPECS.map((spec) => ({
            type: 'function' as const,
            function: {
                name: buildPlaywrightToolName(spec.name),
                description: spec.description,
                parameters: {
                    type: 'object',
                    properties: spec.properties,
                    required: spec.required || [],
                },
            },
        }));
        return [...metadata, ...stateTools];
    }

    /**
     * 构建桥接工具的描述文本
     */
    private buildToolDescription(nativeTool: PlaywrightNativeTool): string {
        return nativeTool.description?.trim() || nativeTool.name;
    }

    // ============================================================
    // 工具执行
    // ============================================================

    /**
     * 执行 Playwright MCP 工具调用
     */
    async executeTool(
        agentToolName: string,
        params: Record<string, unknown>,
        userId: string,
        workspaceRoot: string,
        options: BrowserSessionScope | string, sessionDir?: string, abortSignal?: AbortSignal,
    ): Promise<unknown> {
        const parsed = parsePlaywrightToolName(agentToolName);
        if (!parsed) {
            return { status: 'error', message: `无效的 Playwright 工具名: ${agentToolName}` };
        }

        const { nativeToolName } = parsed;
        // 登录态/表单工具没有对应 MCP 原生工具，直接由适配器实现；
        // 但依然走本方法，以复用取消、超时与健康度处理。
        if (STATE_TOOL_SET.has(nativeToolName)) {
            // 分页采集会连续跑几十次调用（最长到 deadline），必须把取消信号传下去，
            // 否则用户停止会话后浏览器还在翻页取数。
            return await this.executeStateTool(
                nativeToolName, params || {}, userId, workspaceRoot, options, sessionDir, abortSignal,
            );
        }
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const state = this.connections.get(key);

        if (!state) {
            return { status: 'error', message: 'Playwright MCP 适配器未初始化，请先初始化工作区' };
        }
        if (abortSignal?.aborted) {
            return { status: 'error', code: 'tool_cancelled', message: 'Playwright 操作已取消，未执行' };
        }

        if (!state.connected) {
            // 自愈窗口内（超时后监督器正在退避重建）优先等它自己恢复，
            // 避免每次工具调用都重建整个 worker 进程。
            const recovered = await state.worker.waitForConnected(RECOVERY_WAIT_MS);
            if (recovered) {
                console.log(`${getTS()} [BrowserMcpAdapter] Worker recovered automatically, retrying ${nativeToolName}`);
            } else if (state.errorCount < CIRCUIT_BREAKER_THRESHOLD) {
                // 自动恢复没赶上，主动重建一次（熔断阈值内）
                console.log(`${getTS()} [BrowserMcpAdapter] Attempting reconnect...`);
                await this.connect(userId, workspaceRoot, scope);
            }

            const newState = this.connections.get(key);
            if (newState?.connected) {
                return await this.executeTool(agentToolName, params, userId, workspaceRoot, scope, undefined, abortSignal);
            }
            return {
                status: 'error',
                message: `Playwright MCP 未连接（${newState?.lastError || state.lastError || '未知原因'}）`,
            };
        }

        const startedAt = Date.now();

        try {
            const { params: callParams, rewrittenFrom, preparedUrl } = await this.prepareToolParams(
                nativeToolName,
                params || {},
                workspaceRoot,
                scope,
            );
            // R50-2：陈旧快照 ref 守卫（只作用于模型侧；callNativeTool 的服务端编排不受影响）。
            // 上游只校「当前快照里有没有这个编号」，不校文档归属：同页 DOM 重建后会报
            // `Ref e1 not found`（探针4 F3），但换页（F2b）与跨 tab（探针3 E2f）都静默误命中。
            // 因此在真正下发前拦下来，宁可多一次快照也不让模型点错按钮。
            if (state.refsStale) {
                const staleRefs = Array.from(new Set(collectRefLikeTargets(nativeToolName, callParams)));
                if (staleRefs.length) {
                    console.warn(
                        `${getTS()} [BrowserMcpAdapter] ⛔ ${nativeToolName} 使用了已作废的快照 ref`
                        + `（${staleRefs.join(', ')}），本次调用未下发浏览器`,
                    );
                    return {
                        status: 'error',
                        code: 'stale_snapshot_ref',
                        isError: true,
                        message: buildStaleRefMessage(nativeToolName, staleRefs),
                    };
                }
            }

            // 超时必须在归一化**之后**算：`browser_tabs` 的 action 会被纠正成上游枚举值
            // （open/create→new），用原始 params 判定会漏掉导航级预算而误按动作预算杀掉。
            const timeout = resolvePlaywrightToolTimeout(nativeToolName, process.env, callParams);
            const result = await state.worker.callTool(nativeToolName, callParams, timeout, abortSignal);

            const duration = Date.now() - startedAt;
            console.log(`${getTS()} [BrowserMcpAdapter] ✅ ${agentToolName} (${duration}ms)`);

            // 一次提取正文并复用给格式化/健康度/URL 守卫，避免对 60KB+ 快照重复遍历拼接
            const extracted = extractMcpContent(result);
            const formatted = this.formatResult(result, extracted);
            this.noteSessionHealth(state, result, nativeToolName, extracted.text);
            this.trackSnapshotRefs(state, nativeToolName, callParams, result, extracted.text);
            // 模型侧输出预算兜底（第 49 轮）：整页快照实测 58270 字符 ≈3 万 token，
            // 旧实现只在提示词里提醒"注意别撑爆"而无硬约束，分页采集几十页会把上下文挤掉。
            // 只作用于本方法（模型侧）；callNativeTool 不经 formatResult，服务端编排仍拿完整原文。
            const bounded = await boundPlaywrightModelText(formatted, workspaceRoot, nativeToolName);
            // 交互成功后按节流策略把登录态落盘；不阻塞本次工具返回
            void this.maybeAutoSaveStorageState(state, nativeToolName).catch((err: any) => {
                console.warn(`${getTS()} [BrowserMcpAdapter] 自动保存登录态失败: ${err?.message || err}`);
            });
            return rewrittenFrom && preparedUrl
                ? this.restoreOriginalUrl(bounded, rewrittenFrom, preparedUrl)
                : bounded;
        } catch (err: any) {
            const duration = Date.now() - startedAt;
            state.errorCount += 1;
            state.lastError = String(err?.message || err);
            console.error(`${getTS()} [BrowserMcpAdapter] ❌ ${agentToolName} failed (${duration}ms): ${state.lastError}`);

            // 连接级故障（超时/进程退出/协议中断）由监督器负责重建，
            // 这里只需读取最新状态，避免把已自动恢复的连接误标为断开。
            state.connected = state.worker.getStatus().connected;

            const code = String(err?.code || 'tool_error');
            const browserReset = code === 'tool_timeout' || code === 'worker_timeout' || code === 'worker_exited';
            return {
                status: 'error',
                code,
                message: `Playwright 工具 "${nativeToolName}" 执行失败: ${state.lastError}`
                    + (browserReset ? '（浏览器已重启，所有标签页/未提交表单/会话型登录态可能丢失，请重新导航并校验页面）' : ''),
                toolName: agentToolName,
                durationMs: duration,
                browserReset,
            };
        }
    }

// ============================================================
    // 登录态 / 表单记忆
    // ============================================================

    /** 生成自定义工具定义；execute 统一走 executeTool，复用取消与健康度处理 */
    private buildStateToolDefinitions(
        scope: ResolvedBrowserSessionScope,
        userId: string,
        workspaceRoot: string,
    ): ToolDefinition[] {
        return STATE_TOOL_SPECS.map((spec) => ({
            name: buildPlaywrightToolName(spec.name),
            description: spec.description,
            parameters: {
                type: 'object',
                properties: spec.properties,
                required: spec.required || [],
            },
            execute: async (params: any, context?: any) => {
                const resolvedUserId = context?.userId || userId;
                const wsRoot = context?.workspaceRoot || workspaceRoot;
                const sessionScope: BrowserSessionScope = context?.sessionId
                    ? { sessionId: context.sessionId, sessionDir: context.sessionDir }
                    : scope.scopeKind === 'standalone'
                        ? { standalone: true, sessionDir: scope.sessionDir }
                        : { sessionId: scope.sessionId, sessionDir: scope.sessionDir };
                return await this.executeTool(
                    buildPlaywrightToolName(spec.name),
                    params || {},
                    resolvedUserId,
                    wsRoot,
                    sessionScope,
                    undefined,
                    context?.abortSignal,
                );
            },
        }));
    }

    /**
     * 调原生工具并把 content 文本拼成字符串（isError 时抛出）。
     *
     * 第 61 轮 C7：`abortSignal` 必须透传。`PlaywrightWorkerClient.callTool` 早已支持第 4 参
     * （`withCallAbort` 会向 worker 发 `mcp.cancel`），但旧签名把它吞掉了 —— 结果是用户停止会话后，
     * `browser_tree_expand`（实测最长 42s）、分页采集这类长编排仍在浏览器里继续点展开、取数。
     */
    private async callNativeText(
        state: AdapterState,
        nativeToolName: string,
        args: Record<string, unknown>,
        timeoutMs: number,
        abortSignal?: AbortSignal,
    ): Promise<string> {
        const raw = await state.worker.callTool(nativeToolName, args, timeoutMs, abortSignal);
        const result = raw as Record<string, unknown>;
        const parts: string[] = [];
        if (Array.isArray(result?.content)) {
            for (const item of result.content as Array<Record<string, unknown>>) {
                if (item?.type === 'text' && typeof item.text === 'string') parts.push(String(item.text));
            }
        }
        const text = parts.join('\n');
        if (result?.isError) {
            throw new Error(text || `${nativeToolName} 执行失败`);
        }
        return text;
    }

    /**
     * 把 `browser_evaluate` 的文本结果解析成 JSON。
     *
     * 【为什么必须前向配平扫描，而不是取 lastIndexOf 边界】
     * 实测（@playwright/mcp 0.0.75 + 真实 Chrome）`browser_evaluate` 的返回文本形如：
     *   ### Result
{...我们的 JSON...}
### Ran Playwright code
```js
await page.evaluate('脚本原文');
```
     * 尾部那段会**原样带回我们传入的脚本**，而脚本里满是花括号与方括号。旧实现用
     * `Math.max(lastIndexOf('}'), lastIndexOf(']'))` 取结束边界，会把边界一直吃到代码块末尾
     * （实测首个 '{'=11、JSON 真实结束=483，而 lastIndexOf('}')=2051），
     * JSON.parse 必然抛 "Unexpected non-whitespace character after JSON"，本方法于是静默返回 null。
     * 桩用例返回的是裸 JSON（没有尾随段落），所以这个缺陷在真实环境里长期不可见：
     * formRemember 永远报「未能从当前页面读取表单字段」，formRecall 的站点判定也拿不到 href
     * （第 44 轮修的跨站错配因此在真实链路未生效）。第 55 轮真实浏览器探针实测确认。
     *
     * 正确做法：从第一个候选起点做**字符串感知的括号配平扫描**，取第一个能自洽闭合的 JSON 值，
     * 后续附加段落自然被忽略；配平成功但仍非法 JSON 时再试下一个起点。
     */
    private parseEvaluateJson<T>(text: string): T | null {
        return parseEvaluateJsonValue<T>(text);
    }

    /**
     * 导出浏览器当前 storageState；失败返回 null（best-effort，不抛）。
     *
     * 【为什么必须传绝对路径】MCP 的 `resolveClientFile()` 对**显式 filename** 走
     * `workspaceFile(filename, _clientWorkspace)`，而 `_clientWorkspace` 在 stdio
     * 模式下取子进程 `process.cwd()`（即我们传的 `cwd = workspaceRoot`），**不是**
     * `--output-dir`；只有不传 filename 的自动命名分支才走 `outputFile()` 落 output 目录。
     * 实测（@playwright/mcp 0.0.75）：裸文件名 `storage-state-x.json` 会落在工作区根，
     * 导致这里的读取端永远找不到（表现为登录态保存/恢复与自动保存整条静默 `capture-failed`），
     * 并把含 cookie 明文的文件堆积在用户工作区根。传 output 目录内的绝对路径可让文件
     * 精确落盘，且在关闭 `--allow-unrestricted-file-access` 时仍通过 `checkFile` 的
     * 「outputDir 之内」判定，不受影响。
     */
    private async captureStorageState(state: AdapterState): Promise<PlaywrightStorageSnapshot | null> {
        const outputRoot = path.join(state.persist.sessionRoot, 'output');
        try {
            await fs.mkdir(outputRoot, { recursive: true });
        } catch {
            return null;
        }
        const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const fileName = `storage-state-${stamp}.json`;
        // 绝对路径：绕过 MCP「显式 filename 按 cwd 解析」的行为，确保落进 output 目录
        const targetFile = path.join(outputRoot, fileName);
        try {
            await state.worker.callTool(
                'browser_storage_state',
                { filename: targetFile },
                STATE_CAPTURE_TIMEOUT_MS,
            );
        } catch (err: any) {
            console.warn(`${getTS()} [BrowserMcpAdapter] 导出登录态失败: ${err?.message || err}`);
            return null;
        }
        const resolved = await this.resolveCapturedStateFile(outputRoot, fileName);
        if (!resolved) return null;
        // 只清理本次导出产生的文件；兜底命中的其它 storage-state 文件可能由用户放置，不要删
        const isOwnFile = path.basename(resolved) === fileName;
        try {
            const raw = await fs.readFile(resolved, 'utf-8');
            return normalizeStorageState(JSON.parse(raw));
        } catch (err: any) {
            console.warn(`${getTS()} [BrowserMcpAdapter] 解析登录态失败: ${err?.message || err}`);
            return null;
        } finally {
            if (isOwnFile) {
                await fs.rm(resolved, { force: true }).catch(() => undefined);
            }
        }
    }

    /** 定位导出文件：先精确名，再退回 output 目录下最新的 storage-state*.json */
    private async resolveCapturedStateFile(outputRoot: string, fileName: string): Promise<string | null> {
        const exact = path.join(outputRoot, fileName);
        // 文件写入偶有异步 flush，精确文件短暂不可见时给几次机会，避免误判「导出失败」
        for (let attempt = 0; attempt < 3; attempt += 1) {
            if (existsSync(exact)) return exact;
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        try {
            const entries = await fs.readdir(outputRoot, { withFileTypes: true });
            const candidates: Array<{ file: string; mtime: number }> = [];
            for (const entry of entries) {
                if (!entry.isFile() || !/^storage-state.*\.json$/i.test(entry.name)) continue;
                const full = path.join(outputRoot, entry.name);
                const stat = await fs.stat(full).catch(() => null);
                if (stat) candidates.push({ file: full, mtime: stat.mtimeMs });
            }
            candidates.sort((left, right) => right.mtime - left.mtime);
            return candidates[0]?.file || null;
        } catch {
            return null;
        }
    }

    /**
     * 保存当前登录态到工作区。
     * `force=false` 时遵守超集守卫：cookie 变少（登出页/切账号中途）不覆盖，
     * 避免一次失败的跑批把已经能复用的登录态毁掉。
     */
    private async persistStorageState(
        state: AdapterState,
        options: { force?: boolean; label?: string } = {},
    ): Promise<{
        saved: boolean;
        reason: 'adopted' | 'forced' | 'empty' | 'subset' | 'unchanged' | 'capture-failed';
        summary?: ReturnType<typeof summarizeStorageState>;
        file: string;
    }> {
        const label = options.label || 'default';
        const file = storageStateFile(state.persist.workspaceRoot, state.persist.userId, label);
        const captured = await this.captureStorageState(state);
        if (!captured) {
            return { saved: false, reason: 'capture-failed', file };
        }
        const previous = await readStorageStateFile(file);
        if (!options.force) {
            const decision = shouldAdoptStorageState(captured, previous);
            if (!decision.adopt) {
                const reason: 'empty' | 'subset' | 'unchanged' | 'capture-failed' =
                    decision.reason === 'empty' || decision.reason === 'subset' || decision.reason === 'unchanged'
                        ? decision.reason
                        : 'capture-failed';
                return {
                    saved: false,
                    reason,
                    summary: summarizeStorageState(captured),
                    file,
                };
            }
        }
        const { bytes } = await writeStorageStateFile(file, captured);
        const summary = summarizeStorageState(captured);
        console.log(
            `${getTS()} [BrowserMcpAdapter] 💾 登录态已保存（label=${label}, ${summary.cookieCount} cookies, `
            + `${summary.domains.length} domains, ${bytes}B${options.force ? ', force' : ''}）`,
        );
        return { saved: true, reason: options.force ? 'forced' : 'adopted', summary, file };
    }

    /** 关闭/重建前的抢救保存：任何失败都不影响主流程 */
    private async captureStorageStateBestEffort(state: AdapterState, reason: string): Promise<void> {
        if (resolvePlaywrightPersistMode(process.env) !== 'storage') return;
        // 不能只看 adapter 的 connected：浏览器僵死时它已经被标记 false，
        // 但 worker 仍可能持有可导出 storageState 的 context——正是最需要抢救的时刻。
        if (!state.connected && !state.worker.getStatus().connected) return;
        try {
            const result = await this.persistStorageState(state);
            if (!result.saved) {
                console.log(`${getTS()} [BrowserMcpAdapter] 登录态未覆盖（${reason}）：${result.reason}`);
            }
        } catch (err: any) {
            console.warn(`${getTS()} [BrowserMcpAdapter] 登录态抢救失败（${reason}）: ${err?.message || err}`);
        }
    }

    /** 交互类工具成功后的节流自动保存（默认 60s 一次，0 关闭） */
    private async maybeAutoSaveStorageState(state: AdapterState, nativeToolName: string): Promise<void> {
        if (!STATE_CHANGING_TOOL_NAMES.has(nativeToolName)) return;
        if (resolvePlaywrightPersistMode(process.env) !== 'storage') return;
        const rawInterval = Number(process.env.BROWSER_MCP_COOKIE_AUTOSAVE_MS);
        const throttle = Number.isFinite(rawInterval) && rawInterval >= 0
            ? rawInterval
            : DEFAULT_AUTOSAVE_INTERVAL_MS;
        if (throttle <= 0) return;

        const key = BrowserMcpAdapter.autoSaveKey(state.persist.userId, state.persist.workspaceRoot);
        const last = this.lastAutoSaveAt.get(key) || 0;
        if (Date.now() - last < throttle) return;
        this.lastAutoSaveAt.set(key, Date.now());
        await this.captureStorageStateBestEffort(state, `autosave:${nativeToolName}`);
    }

    /** 执行登录态/表单记忆工具 */
    private async executeStateTool(
        toolName: string,
        params: Record<string, unknown>,
        userId: string,
        workspaceRoot: string,
        options: BrowserSessionScope | string,
        sessionDir?: string,
        abortSignal?: AbortSignal,
    ): Promise<unknown> {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        const state = this.connections.get(key);
        const mode = resolvePlaywrightPersistMode(process.env);
        const label = typeof params.label === 'string' && params.label.trim() ? params.label.trim() : 'default';
        const file = storageStateFile(workspaceRoot, userId, label);

        switch (toolName) {
            case PLAYWRIGHT_STATE_TOOL_NAMES.cookieStatus: {
                const snapshot = await readStorageStateFile(file);
                if (!snapshot) {
                    return {
                        status: 'ok',
                        saved: false,
                        mode,
                        label,
                        text: `当前工作区还没有保存登录态（${label}）。登录成功后调用 browser_cookie_save，`
                            + '下次启动浏览器会自动加载。',
                    };
                }
                const summary = summarizeStorageState(snapshot);
                // 第 62 轮：宿主工具的对象结果不过第 49 轮模型输出预算（只处理字符串），
                // 因此回灌给模型的数组字段必须自带硬顶（SSO 多子域场景域名可达上百个，
                // 而文本摘要早已只显 8 个，对象里再塞整份数组纯属浪费上下文）。
                const modelSummary = limitStorageSummaryForModel(summary);
                const stat = await fs.stat(file).catch(() => null);
                const base = formatStorageStateSummary(summary, { path: file, savedAt: stat?.mtimeMs });
                // 第 60 轮 R60-2：读档会丢掉过期 cookie，因此「文件能读到」不等于「登录态可用」。
                // 旧实现在全过期时回 saved:true + 「cookie 0 个」，模型据此以为无需登录而直接跑后续步骤。
                const freshness = evaluateStorageStateFreshness(snapshot);
                if (!freshness.usable) {
                    return {
                        status: 'ok',
                        saved: false,
                        expired: true,
                        mode,
                        label,
                        summary: modelSummary,
                        text: `${label}：登录态文件存在但**已失效**（保存的 cookie 全部过期或值已被置空，实际可用 0 条）。`
                            + '启动时不会被注入，后续步骤需要重新登录；重新登录后再调用 browser_cookie_save。',
                    };
                }
                const hoursLeft = freshness.expiresInMs === null
                    ? null
                    : Math.round((freshness.expiresInMs / 3_600_000) * 10) / 10;
                return {
                    status: 'ok',
                    saved: true,
                    usable: true,
                    nearExpiry: freshness.nearExpiry,
                    expiresInMs: freshness.expiresInMs,
                    mode,
                    label,
                    summary,
                    text: base
                        + (freshness.nearExpiry
                            ? `。注意：最早过期的 cookie 约 ${hoursLeft} 小时后到期，到期后需重新登录`
                            : (summary.sessionCookieCount > 0 && summary.earliestExpiry === null
                                ? '。（均为会话型 cookie，浏览器进程结束即失效，跨启动复用依赖保存时机）'
                                : '')),
                };
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.cookieForget: {
                if (params.confirm !== true) {
                    return {
                        status: 'error',
                        code: 'confirm_required',
                        message: `删除登录态（${label}）不可恢复，需要显式传 confirm: true`,
                    };
                }
                const removed = await removeStorageStateFile(file);
                return {
                    status: 'ok',
                    removed,
                    label,
                    text: removed ? `已删除登录态（${label}）` : `没有找到登录态（${label}），无需删除`,
                };
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.cookieSave: {
                if (!state?.connected) {
                    return { status: 'error', code: 'mcp_not_connected', message: 'Playwright MCP 未连接，无法导出登录态' };
                }
                const force = params.force === true;
                const result = await this.persistStorageState(state, { force, label });
                if (!result.saved) {
                    const hint = result.reason === 'empty'
                        ? '当前浏览器没有可用 cookie（可能停在未登录页或页面未打开）'
                        : result.reason === 'subset'
                            ? '当前 cookie 比已保存的少（可能在登出页/切账号中途），为避免覆盖未保存；'
                                + '确认要以当前状态覆盖请传 force: true'
                            : result.reason === 'unchanged'
                                ? '与已保存内容一致，无需更新'
                                : '导出失败（浏览器可能尚未打开页面）';
                    return {
                        status: result.reason === 'capture-failed' ? 'error' : 'ok',
                        saved: false,
                        reason: result.reason,
                        label,
                        mode,
                        text: `${label}：${hint}`,
                    };
                }
                return {
                    status: 'ok',
                    saved: true,
                    label,
                    mode,
                    autoLoaded: label === 'default',
                    // 同 cookie_status：对象结果不过模型输出预算，域名字段必须截断（计数走 domainCount）
                    summary: limitStorageSummaryForModel(result.summary),
                    text: `已保存登录态（${label}）：${formatStorageStateSummary(result.summary!, { path: result.file })}`
                        // 第 59 轮 R59-2（真实浏览器实测）：启动注入只读 default 标签，
                        // 非 default 静默不生效会被当成「登录态复用失败」反复重登。
                        + (label === 'default'
                            ? ''
                            : `。注意：只有 default 标签会在下次启动浏览器时自动加载；`
                              + `${label} 需要在会话开始显式调用 browser_cookie_restore（label=${label}），`
                              + '或改用 default 保存。'),
                };
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.cookieRestore: {
                if (!state?.connected) {
                    return { status: 'error', code: 'mcp_not_connected', message: 'Playwright MCP 未连接，无法恢复登录态' };
                }
                const snapshot = await readStorageStateFile(file);
                // 纯 localStorage 的 SPA（token 放 localStorage、无 cookie）同样是有效登录态，
                // 旧口径只看 cookies.length 会把它判成「没有可恢复的登录态」。
                const hasState = Boolean(snapshot)
                    && (snapshot!.cookies.length > 0
                        || snapshot!.origins.some((origin) => (origin.localStorage?.length || 0) > 0));
                if (!hasState) {
                    return { status: 'error', message: `没有找到可恢复的登录态（${label}）` };
                }
                let text = '';
                try {
                    text = await this.callNativeText(
                        state,
                        'browser_set_storage_state',
                        { filename: file },
                        DEFAULT_TOOL_TIMEOUT,
                    );
                } catch (err: any) {
                    // 文件在宿主侧可读、但 MCP 侧拒绝加载（路径越界 / 上游按 cwd 解析失败）时，
                    // 抛错会让模型只看到一句英文栈信息；这里给出可执行的下一步。
                    return {
                        status: 'error',
                        code: 'restore_failed',
                        label,
                        file,
                        message: `恢复登录态失败（${label}）：${err?.message || err}。`
                            + '请确认 `.playwright/state/` 未被移动，或改用 browser_cookie_save 重新登录保存。',
                    };
                }
                const summary = summarizeStorageState(snapshot!);
                return {
                    status: 'ok',
                    label,
                    restored: summary.cookieCount,
                    restoredLocalStorage: summary.localStorageEntryCount,
                    text: `已恢复登录态（${label}）：${formatStorageStateSummary(summary)}。`
                        + '恢复会清空原有 cookies/localStorage，请重新导航页面校验登录是否生效。'
                        + (text ? `\nMCP 返回：${text.slice(0, 300)}` : ''),
                };
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.formRemember: {
                if (!state?.connected) {
                    return { status: 'error', code: 'mcp_not_connected', message: 'Playwright MCP 未连接，无法读取表单' };
                }
                const text = await this.callNativeText(
                    state,
                    'browser_evaluate',
                    { function: COLLECT_FORM_FIELDS_SCRIPT },
                    DEFAULT_TOOL_TIMEOUT,
                );
                const parsed = this.parseEvaluateJson<{
                    url?: string;
                    fields?: unknown;
                    /** 本次实际扫描的文档层数（1=只有主文档） */
                    frameDocs?: unknown;
                    /** 取不到 contentDocument 的子帧个数（跨域 / file://） */
                    unreachableFrames?: unknown;
                }>(text);
                if (!parsed || !Array.isArray(parsed.fields)) {
                    return {
                        status: 'error',
                        message: '未能从当前页面读取表单字段（页面可能未加载完成或不含可记忆控件）',
                    };
                }
                const sanitized = sanitizeFormFields(parsed.fields);
                // 子帧纳入情况必须说清楚（R58-1）：旧实现只扫主帧却回 status=ok，
                // 用户/模型都以为「这页只有 1 个字段」，实际 iframe 内 4 个字段整块没记。
                const frameDocs = Number(parsed.frameDocs);
                const unreachableFrames = Number(parsed.unreachableFrames);
                const frameNote = (Number.isFinite(frameDocs) && frameDocs > 1
                    ? `；含 ${frameDocs - 1} 层同源子帧`
                    : '')
                    + (Number.isFinite(unreachableFrames) && unreachableFrames > 0
                        ? `；另有 ${unreachableFrames} 个子帧打不开（跨域或 file:// 隔离），其中字段未记录`
                        : '');
                if (sanitized.fields.length === 0) {
                    return {
                        status: 'ok',
                        saved: false,
                        skippedSensitive: sanitized.skippedSensitive,
                        frameDocs: Number.isFinite(frameDocs) ? frameDocs : null,
                        unreachableFrames: Number.isFinite(unreachableFrames) ? unreachableFrames : null,
                        text: '当前页面没有可记忆的表单值（敏感字段与空值不记录）'
                            + (frameNote
                                ? `。本次扫描范围：${frameDocs || 1} 个文档${unreachableFrames ? `，${unreachableFrames} 个子帧不可达` : ''}。`
                                  + '若目标表单在未扫描到的子帧里（跨域/file://），改用 browser_run_code_unsafe 逐帧处理'
                                : ''),
                    };
                }
                const url = typeof parsed.url === 'string' ? parsed.url : '';
                const host = hostOfUrl(url);
                const target = formMemoryFile(workspaceRoot, userId, host, label);
                // 同 host 同 label 会被覆盖（R58-2）。实测第 58 轮 T3：tabA（查询条）与 tabB
                // （审批详情）同站同 label 各记一次后 formList 只剩 1 份、recall 只命中后者 ——
                // 信贷流程常见「列表页查询条件 + 详情页审批表单」，静默覆盖会让用户以为两套都记住了。
                // 必须在**写入之前**读旧记录：写完再读拿到的就是新数据，URL 恒等、提示永远为空。
                const previous = await readFormMemory(target).catch(() => null);
                const overwritten = previous && previous.url && url && previous.url !== url
                    ? `；注意：已覆盖同站点同 label 的旧记忆（原页面 ${previous.url}，${previous.fields.length} 字段）。`
                      + '同一站点不同页面的表单请用不同 label（如 "query"/"approve"），否则后写的会顶掉先写的'
                    : '';
                const written = await writeFormMemory(target, {
                    host,
                    url,
                    savedAt: Date.now(),
                    fields: sanitized.fields,
                });
                // 记忆总量有上限：否则 host × label 无界增长，listing 与回填时延线性变慢
                // （第 52 轮基准：100 份满尺寸记忆占 50MB）
                const pruned = await pruneFormMemories(workspaceRoot, userId).catch(() => 0);
                return {
                    status: 'ok',
                    saved: true,
                    host,
                    fieldCount: written.fieldCount,
                    skippedSensitive: sanitized.skippedSensitive,
                    overwritten: Boolean(overwritten),
                    frameDocs: Number.isFinite(frameDocs) ? frameDocs : null,
                    unreachableFrames: Number.isFinite(unreachableFrames) ? unreachableFrames : null,
                    text: `已记住 ${written.fieldCount} 个表单字段（${host}，${written.bytes}B）`
                        + (sanitized.skippedSensitive ? `；跳过 ${sanitized.skippedSensitive} 个敏感字段` : '')
                        + frameNote
                        + overwritten
                        // 记忆总量有上限（超旧淘汰），长期使用时回填 listing 才不会线性变慢
                        + (pruned ? `；已淘汰 ${pruned} 份更旧的表单记忆（上限 ${MAX_FORM_MEMORY_FILES} 份）` : '')
                        + `。下次用 browser_form_recall 回填（label=${label}）。`,
                };
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.formRecall: {
                if (!state?.connected) {
                    return { status: 'error', code: 'mcp_not_connected', message: 'Playwright MCP 未连接，无法回填表单' };
                }
                // 先问当前页面属于哪个站点：多系统并行测试时，
                // 只按 label 取「最近一条」会把 A 站点的查询条件填进 B 站点。
                let currentHost: string | null = null;
                try {
                    const urlText = await this.callNativeText(
                        state,
                        'browser_evaluate',
                        { function: CURRENT_PAGE_URL_SCRIPT },
                        DEFAULT_TOOL_TIMEOUT,
                    );
                    const href = this.parseEvaluateJson<{ href?: string }>(urlText)?.href;
                    currentHost = href ? hostOfUrl(href) : null;
                } catch {
                    // 取不到 URL 时退回按 label 选择，不阻断回填
                }
                const memories = await listFormMemories(workspaceRoot, userId);
                const choice = selectFormMemory(memories, { label, currentHost });
                const selected = choice.memory;
                if (!selected) {
                    return { status: 'error', message: `没有找到表单记忆（label=${label}），请先调用 browser_form_remember` };
                }
                const record = await readFormMemory(selected.file);
                if (!record) {
                    // 第 52 轮：旧实现把「文件读不出来」（超 512KiB / JSON 损坏）与「确实没字段」
                    // 都报成"表单记忆为空"，用户看不出是数据坏了，也拿不到恢复办法。
                    return {
                        status: 'error',
                        code: 'form_memory_unreadable',
                        message: `表单记忆不可用（${selected.host}/${selected.label}）：文件超过 512KiB 或 JSON 已损坏，`
                            + '请重新执行 browser_form_remember 覆盖保存',
                    };
                }
                if (record.fields.length === 0) {
                    return { status: 'error', message: `表单记忆为空（${selected.host}/${selected.label}）` };
                }
                const script = buildApplyFormFieldsScript(record.fields);
                const text = await this.callNativeText(
                    state,
                    'browser_evaluate',
                    { function: script },
                    DEFAULT_TOOL_TIMEOUT,
                );
                const applied = this.parseEvaluateJson<{
                    applied?: number;
                    missing?: string[];
                    /** 因所在子帧打不开而未回填的字段（真因是跨域/隔离，不是页面改版） */
                    missingFrame?: string[];
                    frameDocs?: unknown;
                    unreachableFrames?: unknown;
                }>(text);
                const missingFrame = Array.isArray(applied?.missingFrame) ? applied.missingFrame : [];
                // missing 归因分派（R58-1）：旧实现把「没进那层文档」也写成「可能页面结构已变」，
                // 实测 iframe 内 3 个字段全按此误报，模型会去改选择器而不是换取数路径。
                const missingNote = missingFrame.length
                    ? `；其中 ${missingFrame.length} 个字段在打不开的子帧里（跨域或 file:// 隔离）未回填：`
                      + `${missingFrame.slice(0, 5).join(', ')}——改用 browser_run_code_unsafe 逐帧处理，不是页面改版`
                    : (applied?.missing?.length
                        ? `；未匹配 ${applied.missing.length} 个（当前文档内找不到该控件，可能页面结构已变或在未进入的子帧）：`
                          + `${applied.missing.slice(0, 5).join(', ')}`
                        : '');
                return {
                    status: 'ok',
                    host: record.host,
                    label: selected.label,
                    hostMatched: choice.hostMatched,
                    currentHost,
                    // 第 62 轮：整份 missingFrame 未截断（missing 已截 20 条，两者口径不一致）；
                    // 表单记忆上限 200 字段，逐条 key 整份回灌没有判断价值，真值走计数。
                    missingFrame: missingFrame.slice(0, 20),
                    missingFrameCount: missingFrame.length,
                    applied: typeof applied?.applied === 'number' ? applied.applied : null,
                    missing: Array.isArray(applied?.missing) ? applied.missing.slice(0, 20) : [],
                    text: `已回填（${record.host}/${selected.label}）：${
                        typeof applied?.applied === 'number' ? `${applied.applied}/${record.fields.length}` : '已执行'
                    } 个字段`
                        // 跨站点命中必须说明：否则会把别的系统的条件当成本站点数据用
                        + (choice.hostMatched ? '' : `；注意：当前站点${currentHost ? `（${currentHost}）` : '未知'}没有该记忆，已退回其它站点的数据，请核对字段是否适用`)
                        + missingNote,
                };
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.formList: {
                const memories = await listFormMemories(workspaceRoot, userId);
                if (memories.length === 0) {
                    return { status: 'ok', count: 0, text: '当前工作区还没有表单记忆' };
                }
                // 第 52 轮：listing 改为只读文件头，因此能区分「0 字段」与「文件读不出来」；
                // 旧实现两者都显示 0 字段、回填时报"表单记忆为空"，用户看不出是数据坏了。
                const unusable = memories.filter((item) => !item.readable);
                const lines = memories.slice(0, 20).map((item) => (
                    `- ${item.host} / ${item.label}：`
                    + (item.readable
                        ? (item.fieldCount === null ? '字段数未知' : `${item.fieldCount} 字段`)
                        : '不可用（文件超限或已损坏）')
                    + (item.savedAt ? `，保存于 ${new Date(item.savedAt).toISOString()}` : '')
                ));
                return {
                    status: 'ok',
                    count: memories.length,
                    unusable: unusable.length,
                    items: memories.slice(0, 20).map((item) => ({
                        host: item.host,
                        label: item.label,
                        fieldCount: item.fieldCount,
                        savedAt: item.savedAt,
                        readable: item.readable,
                    })),
                    text: `共 ${memories.length} 份表单记忆：\n${lines.join('\n')}`
                        + (unusable.length
                            ? `\n其中 ${unusable.length} 份不可用（超过 512KiB 或 JSON 已损坏），回填不会生效；`
                              + '对相应表单重新执行 browser_form_remember 即可恢复。'
                            : ''),
                };
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.collectTable: {
                return await this.collectPagedTable(state, workspaceRoot, userId, params, abortSignal);
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.treeExpand: {
                return await this.expandOrgTree(state, workspaceRoot, params, abortSignal);
            }

            case PLAYWRIGHT_STATE_TOOL_NAMES.cascadeSelect: {
                return await this.selectCascadingFields(state, params, abortSignal);
            }

            default:
                return { status: 'error', message: `未实现的登录态工具: ${toolName}` };
        }
    }

    /**
     * 机构树一次性展开取节点（第 60 轮，宿主侧编排）。
     *
     * 【为什么值得做在宿主侧】真实 Chrome + @playwright/mcp 0.0.75 实测（第 60 轮 P1/P2）：
     * 折叠子节点**完全不进快照**（逐级「点箭头 → 重快照」两轮后快照仍不含叶子），
     * 模型只能反复展开再快照，每层一次动作 + 一次整页快照（整页快照实测 58270 字符，第 49 轮）；
     * 而单次 `browser_evaluate` 直接读 DOM 可在 1.0s 内展开全部并取回节点清单（P2: clicks=3、6 节点）。
     * 全程按 CSS/文本定位，不使用快照 ref，因此不受第 50 轮陈旧 ref 守卫拦截。
     */
    private async expandOrgTree(
        state: AdapterState | undefined,
        workspaceRoot: string,
        params: Record<string, unknown>,
        abortSignal?: AbortSignal,
    ): Promise<unknown> {
        if (!state?.connected) {
            return { status: 'error', code: 'mcp_not_connected', message: 'Playwright MCP 未连接，无法展开机构树' };
        }
        const plan = normalizeTreePlan(params);
        if (plan.frameChainError) {
            return {
                status: 'error',
                code: 'frame_chain_too_deep',
                message: `frameSelector 的下钻链段数超过上限 ${FRAME_CHAIN_DEPTH_LIMIT}：每段用 ">>" 分隔且相对上一层文档，`
                    + '请核对是否误把 CSS 后代选择器（"#a #b"）写成了链',
                nodes: [],
            };
        }
        if (abortSignal?.aborted) {
            return { status: 'error', code: 'tool_cancelled', message: 'Playwright 操作已取消，未执行' };
        }

        const startedAt = Date.now();
        // 第 61 轮 C1：传输层预算必须**大于**脚本内部预算。旧实现 `Math.min(180_000, deadline+20_000)`
        // 与 deadlineMs 上限 600_000 天然错配 —— 宿主先抛 tool_timeout，而 `PlaywrightWorkerClient`
        // 收到该码会置 connected=false 并 scheduleRecovery（**浏览器重启，丢标签页/未提交表单/会话登录态**）。
        // 实测（真实 MCP 链路）上游 `--timeout-action=10000` 并不打断 browser_evaluate 内的长轮询
        // （15s 睡眠 16.0s 正常返回），所以瓶颈一直是宿主自己的 180s 顶。
        const evaluateTimeout = resolveTreeEvaluateTimeout(plan.deadlineMs);
        let text: string;
        try {
            text = await this.callNativeText(state, 'browser_evaluate', { function: buildTreeExpandScript(plan) }, evaluateTimeout, abortSignal);
        } catch (err: any) {
            if (abortSignal?.aborted) {
                return { status: 'error', code: 'tool_cancelled', message: 'Playwright 操作已取消，机构树展开已中断' };
            }
            return { status: 'error', code: 'tree_evaluate_failed', message: `展开机构树失败：${err?.message || err}`, nodes: [] };
        }
        const payload = this.parseEvaluateJson<TreeProbeResult>(text);
        if (!payload) {
            return {
                status: 'error',
                code: 'tree_unparsable_result',
                message: '未能从 browser_evaluate 返回中解析出节点结果：页面可能在展开期间发生跳转或弹框遮挡，'
                    + '请先处理弹框后重试，或用 browser_evaluate 自行确认树结构',
                rawText: String(text || '').slice(0, 400),
                nodes: [],
            };
        }
        if (payload.ok !== true) {
            const level = Number(payload.frameLevel);
            const code = String(payload.reason || 'tree-not-found');
            const message = code === 'frame-not-found' || code === 'frame-unreachable'
                ? `下钻到${Number.isFinite(level) && level > 1 ? `第 ${level} 层` : '目标层'}${code === 'frame-unreachable' ? '时 document 不可达（跨域或 file:// 隔离）' : '的 iframe/frame 未找到'}：`
                  + '每段选择器相对上一层文档，或改用 browser_run_code_unsafe 逐帧处理'
                : code === 'tree-root-not-found'
                    ? `${payload.rootSel ? `在文档里找不到树根「${String(payload.rootSel)}」` : '当前文档里没找到可识别的树结构'}`
                      + '：请用 rootSelector 指定树根（如 "#orgTree"、"ul.ztree"），并确认树是否已由 ajax 渲染'
                    // 第 61 轮 C2：根找到了但一个节点都匹配不上（div 型树 / 自研组件类名不同），
                    // 报错必须带出实际节点标签样本，否则模型只会反复试同一个 rootSelector。
                    : code === 'tree-nodes-not-found'
                        ? `树根${payload.rootCount ? `（${payload.rootCount} 个）` : ''}已找到，但按节点规则一个节点都没匹配上`
                          + `${Array.isArray(payload.sampleNodes) && payload.sampleNodes.length ? `；根下实际元素：${payload.sampleNodes.join('、')}` : ''}`
                          + '：请传 nodeSelector 指定节点选择器（如 ".el-tree-node"、"li.node"、"[role=treeitem]"），不要只改 rootSelector'
                        : `机构树展开失败：${code}`;
            return { status: 'error', code, message, nodes: [] };
        }

        const result = normalizeTreeResult(payload, plan);
        // 树被展开属于页面结构变化，旧快照 ref 立即作废（与第 55 轮采集同口径）
        state.refsStale = true;
        const warnings: string[] = [];
        // 第 61 轮 C2/C4：折叠残留与预算耗尽是「清单不完整」的诚实指标。
        // 实测旧口径在大树上回 status:ok、clicks=0、warnings=[]（一次都没展开就因撞 maxNodes 早停），
        // 模型把半棵树当全棵树用于信贷审批机构选择 —— 必须显式说出来。
        if (result.collapsedRemaining > 0) {
            warnings.push(`仍有 ${result.collapsedRemaining} 个节点的子级处于折叠态未展开（未能识别其展开箭头）：`
                + '清单**不完整**，请传 toggleSelector（如 ".el-tree-node__expand-icon"、"span.tw"）重试');
        }
        if (result.deadlineReached) warnings.push(`展开未走完（deadlineMs=${plan.deadlineMs}ms 已耗尽），清单不完整`);
        if (result.clicksCapped) warnings.push(`点击次数达 maxClicks=${plan.maxClicks} 上限，未继续展开`);
        // 第 61 轮 C5：超出单次回灌硬顶的节点写盘，绝不把整棵树塞进上下文
        // （实测 maxNodes:20000 时单次回灌 707364 字符，宿主对象结果不受第 49 轮字符串预算约束）。
        let nodesFile = '';
        if (result.omittedFromInline > 0 || result.truncated) {
            nodesFile = await this.writeTreeNodeDump(workspaceRoot, plan, result).catch(() => '');
            if (nodesFile) warnings.push(`完整清单（${result.nodes.length} 条）已落盘 ${nodesFile}，用 read_file 分段读；本次只回 ${result.inlineNodes.length} 条`);
        }
        if (result.truncated && !result.nodes.length) warnings.push(`节点清单已达 maxNodes=${plan.maxNodes} 上限被截断`);
        if (result.targetMatches > 1) warnings.push(`目标文本命中 ${result.targetMatches} 个同名节点，已取第一个`);
        if (plan.targetText && !result.targetFound) warnings.push(`未找到目标节点「${plan.targetText}」`);
        if (plan.select !== 'none' && result.targetFound && !result.selected) {
            warnings.push('已找到目标节点但脚本点击未发出：可能该层需要真实用户手势，改用 browser_click 点该节点 ref');
        } else if (plan.select !== 'none' && result.selected && !result.actionVerified) {
            // 第 60 轮 E1 实测：点击落在展开箭头上时页面毫无变化却报 selected:true，
            // 必须显式否认「已选中」，否则模型会带着未选中的机构继续提交审批单。
            warnings.push('已发出点击但**页面没有可观测变化**，不能确认机构已选中：'
                + '请用 browser_evaluate 读回显框（如只读输入框的 value）核对，或改用 browser_click 点该节点');
        }
        return {
            status: 'ok',
            select: plan.select,
            targetText: plan.targetText ?? null,
            nodeCount: result.nodeCount,
            discovered: result.discovered,
            recorded: result.recorded,
            collapsedRemaining: result.collapsedRemaining,
            deadlineReached: result.deadlineReached,
            clicksCapped: result.clicksCapped,
            leafCount: result.leafCount,
            checkedCount: result.checkedCount,
            clicks: result.clicks,
            rounds: result.rounds,
            truncated: result.truncated,
            targetFound: result.targetFound,
            targetMatches: result.targetMatches,
            targetPath: result.targetPath,
            targetState: result.targetState,
            selected: result.selected,
            actionVerified: result.actionVerified,
            frameDepth: result.frameDepth,
            url: result.url,
            elapsedMs: Date.now() - startedAt,
            nodes: result.inlineNodes,
            nodesFile: nodesFile || undefined,
            warnings,
            text: formatTreeSummary(result, plan, { elapsedMs: Date.now() - startedAt, nodesFile: nodesFile || undefined }),
        };
    }

    /**
     * 机构树完整清单落盘（第 61 轮 C5）。
     *
     * 与第 55 轮采集同口径：数据写盘、只回摘要 + 路径；按 mtime 保留最新若干份，
     * 失败静默（落盘只是省上下文的副本，绝不能因此让取数结果整体失败）。
     */
    private async writeTreeNodeDump(
        workspaceRoot: string,
        plan: { maxNodes: number },
        result: ReturnType<typeof normalizeTreeResult>,
    ): Promise<string> {
        const dir = path.join(playwrightFilesRoot(workspaceRoot), 'trees');
        await fs.mkdir(dir, { recursive: true });
        const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        const file = path.join(dir, `nodes-${stamp}.json`);
        await fs.writeFile(file, JSON.stringify({
            discovered: result.discovered,
            recorded: result.recorded,
            nodeCount: result.nodeCount,
            collapsedRemaining: result.collapsedRemaining,
            maxNodes: plan.maxNodes,
            inlineLimit: result.inlineLimit,
            url: result.url,
            savedAt: new Date().toISOString(),
            nodes: result.nodes,
        }), 'utf-8');
        // 只清理本工具自己写的 nodes-*.json（留证类产物不动，其策略仍待用户确认）
        try {
            const entries = await fs.readdir(dir, { withFileTypes: true });
            const files = entries.filter((entry) => entry.isFile() && /^nodes-.*\.json$/i.test(entry.name));
            if (files.length > MAX_TREE_NODE_FILES) {
                const stats = await Promise.all(files.map(async (entry) => {
                    const stat = await fs.stat(path.join(dir, entry.name)).catch(() => null);
                    return { name: entry.name, mtime: stat?.mtimeMs ?? 0 };
                }));
                for (const stale of stats.sort((a, b) => b.mtime - a.mtime).slice(MAX_TREE_NODE_FILES)) {
                    await fs.rm(path.join(dir, stale.name), { force: true }).catch(() => undefined);
                }
            }
        } catch {
            // 目录回收失败不影响本次结果
        }
        return file;
    }

    /**
     * 多条件关联下拉按依赖顺序一次选完（第 60 轮，宿主侧编排）。
     *
     * 实测（第 60 轮 P3）：一级 change 后下一级选项 150ms 刷新、二级 175ms；
     * 旧路径每级都要「选 → 重快照 → 再选」，且 `browser_fill_form` 不等联动，
     * 跳级填值会得到空下拉（提示词第 3058 行已记录该坑，但缺少编排出路）。
     */
    private async selectCascadingFields(
        state: AdapterState | undefined,
        params: Record<string, unknown>,
        abortSignal?: AbortSignal,
    ): Promise<unknown> {
        if (!state?.connected) {
            return { status: 'error', code: 'mcp_not_connected', message: 'Playwright MCP 未连接，无法执行关联选择' };
        }
        const plan = normalizeCascadePlan(params);
        if (!plan.frames.length) {
            return {
                status: 'error',
                code: 'cascade_no_frames',
                message: 'frames 不能为空且每项需要 selectSelector + option，按依赖顺序排列'
                    + '（如 [{ selectSelector: "#prov", option: "JiangSu" }, { selectSelector: "#city", option: "Nanjing" }]）',
            };
        }
        if (plan.frameChainError) {
            return {
                status: 'error',
                code: 'frame_chain_too_deep',
                message: `frameSelector 下钻链段数超过上限 ${FRAME_CHAIN_DEPTH_LIMIT}（每段相对上一层文档）`,
            };
        }
        if (abortSignal?.aborted) {
            return { status: 'error', code: 'tool_cancelled', message: 'Playwright 操作已取消，未执行' };
        }

        const startedAt = Date.now();
        // 第 61 轮 C1 同因：传输层必须长于脚本内部预算，否则宿主先抛 tool_timeout 触发浏览器重启。
        const evaluateTimeout = resolveCascadeEvaluateTimeout(plan.deadlineMs);
        let text: string;
        try {
            text = await this.callNativeText(state, 'browser_evaluate', { function: buildCascadeScript(plan) }, evaluateTimeout, abortSignal);
        } catch (err: any) {
            if (abortSignal?.aborted) {
                return { status: 'error', code: 'tool_cancelled', message: 'Playwright 操作已取消，关联选择已中断' };
            }
            return { status: 'error', code: 'cascade_evaluate_failed', message: `关联选择失败：${err?.message || err}` };
        }
        const payload = this.parseEvaluateJson<CascadeProbeResult>(text);
        if (!payload) {
            return {
                status: 'error',
                code: 'cascade_unparsable_result',
                message: '未能解析 browser_evaluate 返回：页面可能跳转或被弹框遮挡，先处理后重试',
                rawText: String(text || '').slice(0, 400),
            };
        }
        if (payload.ok !== true) {
            const failure = describeCascadeFailure(payload);
            return {
                status: 'error',
                code: failure.code,
                message: failure.message,
                level: payload.level ?? null,
                field: payload.field ?? null,
                applied: Array.isArray(payload.applied) ? payload.applied : [],
                available: Array.isArray(payload.available) ? payload.available.slice(0, 20) : [],
                elapsedMs: Date.now() - startedAt,
            };
        }
        state.refsStale = true;
        return {
            status: 'ok',
            levels: Array.isArray(payload.finalState) ? payload.finalState.length : 0,
            applied: Array.isArray(payload.applied) ? payload.applied : [],
            finalState: Array.isArray(payload.finalState) ? payload.finalState : [],
            waitedMs: Number(payload.waited ?? 0) || 0,
            url: String(payload.url ?? ''),
            elapsedMs: Date.now() - startedAt,
            // 第 61 轮 C6：传入级数超过 maxLevels 时静默丢掉后面几级，模型会以为整条链都选完了
            truncatedLevels: plan.levelsTruncated,
            text: formatCascadeSummary(payload, {
                elapsedMs: Date.now() - startedAt,
                levelsTruncated: plan.levelsTruncated,
                maxLevels: plan.maxLevels,
                requestedLevels: plan.requestedLevels,
            }),
        };
    }

    /**
     * 分页表格采集（第 55 轮，宿主侧编排）。
     *
     * 【为什么值得做在宿主侧】真实 Chrome + @playwright/mcp 0.0.75 实测：
     * 一次 `browser_evaluate` 即可完成「点下一页 → 轮询等异步重绘 → 取该页数据」，
     * 1.03–1.39s/页、DOM 变更 352–364ms 内即可判定。让模型自己翻则每页至少 3 次工具调用，
     * 而整页快照实测 58270 字符（第 49 轮基准）——10 页表格仅快照就吃掉几十万 token，
     * 还要踩第 50/51 轮确认的 ref 作废（翻页属同页重绘，旧 ref 立即 `Ref eNN not found`）。
     * 本实现全程按 CSS 选择器 / 按钮可见文本定位，**不使用快照 ref**，因此不受该守卫拦截。
     *
     * 【返回口径】只给列名、页数、行数、去重结果与落盘路径，不把数据灌回上下文
     * （第 49 轮模型侧输出预算口径）；数据边采边追加写盘，中途失败也保住已采部分。
     */
    private async collectPagedTable(
        state: AdapterState | undefined,
        workspaceRoot: string,
        userId: string,
        params: Record<string, unknown>,
        abortSignal?: AbortSignal,
    ): Promise<unknown> {
        if (!state?.connected) {
            return { status: 'error', code: 'mcp_not_connected', message: 'Playwright MCP 未连接，无法采集分页表格' };
        }
        const plan = normalizeCollectPlan(params);
        const startedAt = Date.now();
        const deadline = startedAt + plan.deadlineMs;
        // 单页调用预算 = 等待重绘上限 + 余量；上游 --timeout-action 默认 10s，
        // 这里刻意让 evaluate 自己轮询（脚本内 Promise），不受 action 超时打断。
        const evaluateTimeout = Math.min(60_000, plan.pageWaitMs + 15_000);
        const collectionDir = path.join(playwrightFilesRoot(workspaceRoot), 'collections');

        const seen = new Set<string>();
        const warnings: string[] = [];
        const preview: string[][] = [];
        let headers: string[] = [];
        let rowsCollected = 0;
        let duplicates = 0;
        let keyConflicts = 0;
        let pages = 0;
        let stalePages = 0;
        let bytes = 0;
        let truncated = false;
        let stopReason = '';
        let errorMessage = '';
        let outFile = '';

        // 下钻链段数越界时直接拒绝：截断会让脚本停在浅层文档、把同名表当目标采走
        // （与第 56 轮「静默采错表」同一类危害），必须显式失败。
        if (plan.frameChainError) {
            return {
                status: 'error',
                code: 'frame_chain_too_deep',
                message: `frameSelector 的下钻链段数超过上限 ${MAX_FRAME_DEPTH}：每段用 ">>" 分隔且相对上一层文档，`
                    + '请核对是否误把 CSS 后代选择器（"#a #b"）写成了链，或页面层级异常',
                pages: 0,
                rows: 0,
                duplicates: 0,
                keyConflicts: 0,
                headers: [],
                truncated: false,
                stopReason: 'frame-chain-too-deep',
                warnings,
            };
        }

        try {
            await fs.mkdir(collectionDir, { recursive: true });
        } catch (err: any) {
            return { status: 'error', code: 'collect_dir_failed', message: `无法创建采集目录：${err?.message || err}` };
        }

        try {
            // 计划在循环内不变：脚本生成一次复用，避免每页重复拼接/转义大段字符串
            const firstPageScript = buildCollectPageScript(plan);
            const advancePageScript = buildAdvancePageScript(plan);
            for (let page = 1; page <= plan.maxPages; page += 1) {
                if (abortSignal?.aborted) {
                    stopReason = 'cancelled';
                    break;
                }
                if (Date.now() >= deadline) {
                    stopReason = 'deadline';
                    truncated = true;
                    break;
                }

                const script = page === 1 ? firstPageScript : advancePageScript;
                const text = await this.callNativeText(state, 'browser_evaluate', { function: script }, evaluateTimeout);
                const payload = this.parseEvaluateJson<{
                    ok?: boolean;
                    changed?: boolean;
                    reason?: string;
                    headers?: unknown;
                    rows?: unknown;
                    url?: string;
                    tableCount?: unknown;
                    frameCount?: unknown;
                    /** 下钻失败发生在第几层（1 起，相对 frameSelector 的 `>>` 链） */
                    frameLevel?: unknown;
                    /** 本次实际下钻到第几层取表（0=主文档） */
                    frameDepth?: unknown;
                    /** 停留的那层文档里仍含表格的子帧个数（提示可能停在浅层） */
                    childFrameTables?: unknown;
                }>(text);

                if (!payload || payload.ok !== true) {
                    const reason = String(payload?.reason || 'unparsable-result');
                    if (page === 1) {
                        stopReason = reason;
                        // 三种失败给出各自可执行的处置，不要把「子帧打不进」误报成「选择器写错」
                        // 第 57 轮：报错带**层号**——嵌套 iframe 页面里「哪一段没命中/哪一段跨域」
                        // 直接决定是补选择器还是换 run_code，笼统报错会让模型反复瞎试。
                        const frameLevel = Number(payload?.frameLevel);
                        const levelLabel = Number.isFinite(frameLevel) && frameLevel > 1
                            ? `第 ${frameLevel} 层「${String(plan.frameChain[frameLevel - 1] ?? '')}」`
                            : '主文档内的第一层';
                        errorMessage = reason === 'frame-not-found'
                            ? `${levelLabel}里找不到对应的 iframe/frame（frameSelector=${String(params.frameSelector ?? '')}）：`
                              + '每段选择器都相对**上一层文档**，先用 browser_evaluate 逐层核对该层里 iframe 的 id/name/class'
                            : reason === 'frame-unreachable'
                                ? `下钻到${levelLabel}时 document 不可达：跨域 iframe 与 \`file://\` 打开的本地页面（Chrome 逐文件隔离 origin）都无法从主帧穿透。`
                                  + '改用 `browser_run_code_unsafe` 里 `for (const frame of page.frames())` 逐帧取数（该方式不受同源限制），或把本地页面用 http 同源方式起服务后再采'
                                : reason === 'table-not-found'
                                    ? plan.frameSelector
                                        ? `下钻到「${String(plan.frameSelector)}」后的文档里找不到目标表格：核对 tableSelector（相对该层文档），或去掉 tableSelector 取该文档第一个 table`
                                        : '当前页面找不到目标表格：请确认已打开列表页，或用 tableSelector 指定表格选择器'
                                    : `第 1 页取数失败（${reason}）`;
                        if (!payload) warnings.push('返回值不是可解析 JSON（脚本可能被页面异常中断），已停止采集');
                        break;
                    }
                    // 按钮禁用 / 找不到按钮 / 重绘超时 —— 都按「采到尽头」处理，不算失败
                    stopReason = reason === 'no-repaint' ? 'no-repaint' : reason;
                    break;
                }

                const pageHeaders = Array.isArray(payload.headers)
                    ? payload.headers.map((header) => String(header ?? '').trim())
                    : [];
                const pageRows = Array.isArray(payload.rows)
                    ? payload.rows.map((row) => Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : [])
                    : [];
                if (page === 1) {
                    headers = pageHeaders;
                    if (headers.length === 0) {
                        warnings.push('目标表格没有 thead 表头，CSV 只含数据行（无列名）；需要列名请用 tableSelector 指到带表头的表格');
                    }
                    // 歧义告警（R56-1 同类面）：旧实现静默取第一个 table，主文档另有小表/布局表时
                    // 会采错对象却报 status=ok。这里把「实际取到了哪一层、还有几个候选」如实透出。
                    const tableCount = Number(payload.tableCount);
                    const frameCount = Number(payload.frameCount);
                    if (Number.isFinite(tableCount) && tableCount > 1 && !plan.tableSelector) {
                        warnings.push(`目标文档里有 ${tableCount} 个 table，本次按「第一个」采集（表头：${headers.join('|') || '无'}）；如非所需请用 tableSelector 精确指定`);
                    }
                    if (!plan.frameSelector && Number.isFinite(frameCount) && frameCount > 0) {
                        warnings.push(`页面存在 ${frameCount} 个 iframe/frame，本次从**主文档**取表；若目标表格（如贴现利率矩阵）在子帧内，请传 frameSelector 重采，否则会采到主文档的表`);
                    }
                    // 第 57 轮：传了 frameSelector 但停留那层文档里仍有含表格的子帧 —— 嵌套页面
                    // 很容易只下钻到中间层（实测 G2b：'#mid' 那层没有 #deep，直接 table-not-found；
                    // 若那层恰好也有表，则会静默采到浅层表）。把「还能继续往下钻」如实提示出来。
                    const childFrameTables = Number(payload.childFrameTables);
                    if (plan.frameSelector && Number.isFinite(childFrameTables) && childFrameTables > 0) {
                        const depth = Number(payload.frameDepth);
                        warnings.push(`已下钻到「${plan.frameSelector}」（第 ${Number.isFinite(depth) ? depth : plan.frameChain.length} 层），`
                            + `但该文档内还有 ${childFrameTables} 个子帧含表格；若目标表在更深层，请把 frameSelector 写成链（如 "#mid>>#inner"，每段相对上一层文档）后重采`);
                    }
                } else if (headersChanged(headers, pageHeaders)) {
                    warnings.push(`第 ${page} 页表头与首页不一致（${pageHeaders.length} 列 vs ${headers.length} 列），已按首页列名落盘，请复核选择器是否命中了多个表格`);
                }

                const { fresh, duplicates: pageDuplicates, keyConflicts: pageConflicts } = dedupeRows(
                    pageRows, headers, plan.keyColumn, seen, plan.dedupe,
                );
                duplicates += pageDuplicates;
                keyConflicts += pageConflicts;
                pages = page;

                if (fresh.length === 0) {
                    stalePages += 1;
                    if (stalePages >= STALL_PAGES_TO_STOP) {
                        stopReason = 'stale-pages';
                        warnings.push(`连续 ${stalePages} 页没有新行（多为下一页按钮文字不规范，或数据跨页全重复），已停止；`
                            + '若确认后面还有页，请用 nextSelector 精确指定翻页按钮后重采');
                        break;
                    }
                } else {
                    stalePages = 0;
                }

                const room = plan.maxRows - rowsCollected;
                if (room <= 0) {
                    stopReason = 'max-rows';
                    truncated = true;
                    break;
                }
                const allowed = fresh.slice(0, room);
                if (!outFile) {
                    const label = safeSegment(collectionLabel(payload.url), 'page');
                    outFile = path.join(collectionDir, `${label}-${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.csv`);
                }
                const chunk = buildCsvChunk(allowed, headers, rowsCollected === 0, { guardFormula: plan.guardCsvFormula });
                const chunkBytes = Buffer.byteLength(chunk, 'utf-8');
                if (bytes + chunkBytes > MAX_COLLECT_BYTES) {
                    stopReason = 'max-bytes';
                    truncated = true;
                    warnings.push(`落盘已达 ${MAX_COLLECT_BYTES} 字节预算，本批 ${allowed.length} 行未写入`);
                    break;
                }
                await fs.appendFile(outFile, chunk, 'utf-8');
                bytes += chunkBytes;
                rowsCollected += allowed.length;
                for (const row of allowed) if (preview.length < 5) preview.push(row);

                if (allowed.length < fresh.length) {
                    stopReason = 'max-rows';
                    truncated = true;
                    break;
                }
            }
            if (!stopReason) {
                // 一路翻满 maxPages 都没遇到结束条件：后面很可能还有页，如实标记截断，
                // 不能让模型以为「这就是全量」。
                stopReason = 'max-pages';
                truncated = pages >= plan.maxPages;
            }
        } catch (err: any) {
            // 中途失败（连接断、后端超时、脚本抛错）按部分成功返回：已落盘的数据是有效成果
            state.errorCount += 1;
            state.lastError = String(err?.message || err);
            stopReason = pages === 0 ? 'first-page-failed' : `page-${pages + 1}-failed`;
            errorMessage = `${stopReason}：${state.lastError}`;
        }

        // 主键冲突告警（R56-2）：第 55 轮按 keyColumn 判重，遇到「主键只是行标签」的表
        // （贴现利率矩阵两页同为 3M/6M/1Y、利率值不同）会把第 2 页整页当重复丢掉，
        // 且 status=ok 无任何提示。现改为整行判重 + 冲突计数，这里把冲突如实透出，
        // 让模型知道该列不是唯一键，不要按主键核对行是否齐全。
        if (keyConflicts > 0) {
            warnings.push(`有 ${keyConflicts} 行与前面页的主键（${String(plan.keyColumn)}）相同但内容不同，已按整行判重全部保留 —— 说明该列不是唯一标识；`
                + '若确认它唯一且需要按键去重，请传 dedupe:"key" 重采');
        }

        // 本工具会点击翻页并触发 DOM 重绘：旧快照 ref 一律作废（与第 50 轮陈旧 ref 守卫同口径），
        // 否则模型拿采集前的 ref 去点后续按钮会静默命中错误元素。
        if (pages > 0) state.refsStale = true;

        // 采集文件是「同一份线上数据的副本」，无界增长会写爆磁盘；按 mtime 保留最新若干份。
        // （与第 52 轮表单记忆同一口径；截图/PDF 等留证类产物不动，其裁剪策略仍待用户确认）
        let pruned = 0;
        try {
            const entries = await fs.readdir(collectionDir, { withFileTypes: true });
            const files = entries.filter((entry) => entry.isFile() && /\.csv$/i.test(entry.name));
            if (files.length > MAX_COLLECTION_FILES) {
                const stats = await Promise.all(files.map(async (entry) => {
                    const stat = await fs.stat(path.join(collectionDir, entry.name)).catch(() => null);
                    return { name: entry.name, mtime: stat?.mtimeMs ?? 0 };
                }));
                const stale = stats.sort((a, b) => b.mtime - a.mtime).slice(MAX_COLLECTION_FILES);
                for (const item of stale) {
                    await fs.rm(path.join(collectionDir, item.name), { force: true }).catch(() => undefined);
                    pruned += 1;
                }
            }
        } catch {
            // 目录清理失败不影响采集结果
        }

        const summary = formatCollectSummary({
            pages,
            rowsCollected,
            duplicates,
            keyConflicts,
            stopReason,
            truncated,
            file: outFile || undefined,
            headers,
            elapsedMs: Date.now() - startedAt,
            warnings,
            error: errorMessage || undefined,
        }, preview);
        return {
            status: pages === 0 && errorMessage ? 'error' : 'ok',
            pages,
            rows: rowsCollected,
            duplicates,
            keyConflicts,
            truncated,
            stopReason,
            // 第 62 轮：宽表（贴现利率矩阵上百列）整份列名回灌没有判断价值，
            // 且宿主对象结果不过模型输出预算 —— 列名按条数与单格长度双重封顶，真值走 headerCount。
            headers: headers.slice(0, 100).map((header) => clipPreviewCell(header, 60)),
            headerCount: headers.length,
            file: outFile || undefined,
            bytes,
            pruned,
            warnings,
            error: errorMessage || undefined,
            text: summary + (pruned ? `\n（已按上限清理 ${pruned} 份更早的采集文件，保留最新 ${MAX_COLLECTION_FILES} 份）` : ''),
        };
    }

    /**
     * 直接调用 Playwright MCP 原生工具（供服务端编排使用）。
     * 与 executeTool 的区别：
     * - 返回原始文本（不做 formatResult 包装），供服务端解析
     * - 失败时抛出异常
     * - 支持自定义超时（导航类操作需要更长时间）
     */
    public async callNativeTool(
        userId: string,
        workspaceRoot: string,
        nativeToolName: string,
        args: Record<string, unknown>,
        timeoutMs: number = DEFAULT_TOOL_TIMEOUT,
        options: BrowserSessionScope | string, sessionDir?: string, abortSignal?: AbortSignal,
    ): Promise<{ text: string; isError: boolean }> {
        const scope = BrowserMcpAdapter.resolveScope(options, sessionDir);
        const key = BrowserMcpAdapter.sessionKey(scope, userId, workspaceRoot);
        let state = this.connections.get(key);

        if (!state) {
            throw new Error('Playwright MCP 适配器未初始化，请先初始化工作区');
        }

        if (!state.connected) {
            const recovered = await state.worker.waitForConnected(RECOVERY_WAIT_MS);
            if (!recovered && state.errorCount < CIRCUIT_BREAKER_THRESHOLD) {
                await this.connect(userId, workspaceRoot, scope);
                state = this.connections.get(key);
            }
            if (!state || !state.connected) {
                throw new Error(`Playwright MCP 未连接（${state?.lastError || '未知原因'}）`);
            }
        }

        if (abortSignal?.aborted) throw abortSignal.reason || new Error('Playwright tool call cancelled');
        try {
            const { params: callArgs } = await this.prepareToolParams(nativeToolName, args || {}, workspaceRoot, scope);
            const result = await state.worker.callTool(nativeToolName, callArgs, timeoutMs, abortSignal);

            const res = result as Record<string, unknown>;
            const textParts: string[] = [];
            if (Array.isArray(res?.content)) {
                for (const item of res.content as Array<Record<string, unknown>>) {
                    if (item?.type === 'text' && typeof item.text === 'string') {
                        textParts.push(item.text);
                    }
                }
            }
            this.noteSessionHealth(state, result, nativeToolName);
            return { text: textParts.join('\n'), isError: Boolean(res?.isError) };
        } catch (err: any) {
            state.errorCount += 1;
            state.lastError = String(err?.message || err);
            state.connected = state.worker.getStatus().connected;
            throw err;
        }
    }

    /**
     * 格式化 MCP 工具返回结果
     *
     * 【Token 优化】成功路径返回纯文本 string，跳过 AgentTurnEngine 的 JSON.stringify，
     * 消除 MCP 协议包装（{type: "text", text: ...}）和 \n → \\n 双重转义（实测节省 ~15% token）。
     * 对标 read_file / list_files 的纯文本化优化。
     */
    private formatResult(raw: unknown, extracted?: { text: string; imageBlocks: number; hasText: boolean }): unknown {
        if (!raw || typeof raw !== 'object') {
            return String(raw);
        }

        const result = raw as Record<string, unknown>;
        const isError = Boolean(result.isError);

        // MCP 标准响应格式: { content: [{ type: "text", text: "..." }, ...] }
        if (result.content && Array.isArray(result.content)) {
            const parts = extracted ?? extractMcpContent(result);
            const imageBlocks = parts.imageBlocks;
            // 客户端配成 allow 时 image 块仍会到适配层，但 role:'tool' 只能装字符串，
            // 只能丢弃；不提示的话模型会以为截图没成功而反复重拍。
            const text = imageBlocks > 0
                ? (parts.hasText ? `${parts.text}\n${IMAGE_BLOCK_OMITTED_HINT}` : IMAGE_BLOCK_OMITTED_HINT)
                : parts.text;
            if (isError) {
                return {
                    status: 'error',
                    message: appendPlaywrightErrorHint(text) || 'Unknown Playwright MCP error',
                    isError: true,
                };
            }
// 部分工具只给 structuredContent 不给正文，只取 text 会把结构化结果丢掉
            const structured = result.structuredContent;
            if (!text && structured && typeof structured === 'object') {
                return structured;
            }
            // 成功路径：纯文本 string → AgentTurnEngine 跳过 JSON.stringify
            return text;
        }

        // 非标准响应：保留结构化对象（通常很小）
        return { status: 'success', ...result };
    }

    // ============================================================
    // 系统提示词生成
    // ============================================================

    /**
     * 生成 Playwright MCP 工具的系统提示词片段
     * 动态注入到 buildSystemPrompt 的 DYNAMIC SUFFIX 区域
     */
    buildSystemPrompt(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): string {
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);

        if (!state) {
            return [
                '### 浏览器自动化工具 (BROWSER AUTOMATION VIA PLAYWRIGHT MCP)',
                'Playwright MCP 适配器未初始化。浏览器自动化工具当前不可用。',
            ].join('\n');
        }

        if (!state.connected) {
            return [
                '### 浏览器自动化工具 (BROWSER AUTOMATION VIA PLAYWRIGHT MCP)',
                `❌ Playwright MCP 未连接 — ${state.lastError || '未知错误'}`,
                '浏览器自动化工具当前不可用，请检查 Playwright MCP 服务状态。',
            ].join('\n');
        }

        const lines: string[] = [
            '### 浏览器自动化 (PLAYWRIGHT MCP)',
            `✅ 已连接，${state.tools.length} 个工具可用。工具名统一前缀 \`playwright__\`；参数与用途见函数工具定义，此处不重复。调用方式与内置工具相同，Playwright 自动管理会话。`,
            '',
            '**使用策略**：',
            '- 优先 `playwright__browser_snapshot` 获取可访问性快照，但要按实测体积控制：60 行 x 13 列的表格页整页快照实测 **58270 字符（≈3 万 token）**。有效手段只有 `depth`（实测 depth=3 → 20230、depth=1 → 2899）；`target` 指定到表格**几乎不省**（实测 53801），不要指望它控体积。',
            '- 只想留档不想吃上下文：给 `browser_snapshot` 传 `filename`（实测该分支**只回 166 字符的链接、正文不落响应**，但落盘文件含全部 ref 标记，之后可用 `read_file` 取 ref 继续交互）。',
            '- 宿主有硬预算兜底（默认 16000 字符，`BROWSER_MCP_MAX_TEXT_CHARS` 可调、设 0 关闭）：超限会自动把**完整原文**落盘到 `.temp/playwright-mcp/files/truncated/` 并回头尾预览 + 路径。收到「输出过长已截断」时**不要重跑同一工具**，改用 `read_file` 带 offset/limit 分段读该文件。',
            '- 交互前先取最新快照，确认元素 ref 仍有效；点击/提交后不要假设成功，必须重新快照并校验业务结果。',
            '- 用 `playwright__browser_evaluate` 做定向数据抽取；DWR/AJAX 场景可等待页面业务标志、表格行数或 loading 消失，不要用固定 sleep 猜时间。',
            '- **DWR/JSP 页面优先直接调页面自己的服务代理取数（实测可用，比解析 DOM 可靠）**：`window[服务名][方法](参数, 回调)` 就是 DWR 生成的真实接口，表格数据往往直接来自它。回调式异步在 evaluate 里包一层 Promise：`async` 形态写 `() => new Promise((resolve) => window.ApprovalService.queryTasks(1, (data) => resolve({ ok: true, data })))`（实测拿到 `{total:7,page:1,rows:[…]}`、isError=false），同步形态 `() => window.StaticService.list()` 直接返回。先 `browser_evaluate` 探一下 `Object.keys(window).filter(k=>/[Ss]ervice$/.test(k))` 列出可用代理；这条路径**不受表格渲染结构、分页控件形态、单元格 innerText 折叠影响**，取全量/对账优先用它，取不到再回退解析 DOM。',
            '- **DWR 式长轮询不影响导航（实测）**：上游 `browser_navigate` 走 `waitUntil: \'domcontentloaded\'`，不等 network idle，所以每 500ms 持续发请求的老系统页面导航、快照、点击全部正常（实测导航 633ms）。**不要**因为页面有长驻请求就判定卡住或反复重试导航。',
            '- `browser_wait_for` 的 `time` **单位是秒**，且上游按 `Math.min(30000, time * 1000)` 钳顶：实测 `time: 1`→1s、`time: 5`→5s，而传 `time: 5000`（按毫秒写的常见错误）与 `time: 60` 都**硬等满 30s 再返回成功**（isError=false）——既白烧 30s 又让模型误以为等到了。需要等待条件请用 `text`/`textGone`，或用 `browser_evaluate` 轮询业务标志。',
            '- `playwright__browser_take_screenshot` 仅用于视觉留存，不用于数据采集。',
            '',
            '**📷 截图与看图（发票/凭证/悬浮提示等视觉校验）**：',
            '- 截图**只落盘、不回传图片内容**（工具消息只能装文本），正文里的 `- [Screenshot of ...](路径)` 即实际位置，基准是工作区根目录，可能带 `..\\` 片段；按该路径原样交给 `view_image` 或 `read_file` 即可。不要期待"截图后就能看见页面"。',
            '- 需要真正看图做视觉判定时，用 `view_image` 读取该截图路径（视觉理解模式可用）；默认模式改用小范围 `browser_snapshot` 或 `browser_evaluate` 取文本/DOM 断言。',
            '- `filename` 可自定义（如 `invoice-1.png` 或 `shots/invoice-1.png`）：本适配器会把截图/快照/PDF/导出这类**输出型**工具的相对文件名统一收敛到工作区 `.temp/playwright-mcp/files/` 下并预建父目录，因此可以安全地带子目录分组，不会再落脏工作区根、也不会 ENOENT。不传 `filename` 则自动命名存入会话 output 目录。',
            '- 返回值里的 `- [...](路径)` 是相对工作区根的路径（形如 `.temp\\playwright-mcp\\files\\...`），可直接交给 `view_image`/`read_file`；需要归档为正式交付物时再用 `run_cmd_command` 从 `.temp` 复制到目标目录。批量测试用有意义、可排序的文件名便于回看。',
            '- **发票 / 凭证 / 审批单整单留证优先 `browser_pdf_save`**：整页版式与打印态一致、可归档、比长截图小得多；传 `filename: "invoices/xxx.pdf"` 即可（同样自动建目录）。注意 `browser_run_code_unsafe` 与 `browser_set_storage_state` 的 `filename` 是**输入**路径，不会被改写。',
            '- 长页面也可用截图留证：优先 `fullPage: true` 一次拍全（`fullPage` 不能与 `target` 元素截图同用）；只校验某一栏时用 `target` 截元素，避免整页图过大。数据仍应从 DOM 取，截图/PDF 只作留证。',
            '- **悬浮提示分两类，取法完全不同（实测）**：① **自研浮层**（`.tooltip/.ant-tooltip/.el-tooltip/[role=tooltip]`，hover 时才插入 DOM 或 `display:none`→`block`）——先 `browser_hover` 目标元素、**再重新 `browser_snapshot`** 才读得到文本（实测 hover 后 77ms 快照即含浮层内容；未 hover 时该文本不在快照里）；② **原生 `title` 属性**——**永远不进快照**（实测初始快照、hover 之后的快照都不含 `title` 文本），只能 `browser_evaluate` 里 `el.getAttribute(\'title\')` 取（实测可取到）。别对着原生 title 反复 hover+快照，白耗两轮。',
            '- 同理：元素的可访问名来自 `aria-label`（实测设置后立刻出现在快照 `button "ARIA-BTN-NAME"`），`data-*` 属性不进快照；判定字段是否必填/禁用等元信息一律用 `browser_evaluate` 读属性。',
            '',
            '**旧式企业页面（JSP/DWR/frameset）**：',
            '- **iframe 元素可直接操作，不必写脚本（实测）**：一次 `browser_snapshot` 同时覆盖主文档与所有子 frame，子 frame 元素的 ref 带 frame 序号前缀（形如 `f5e3`），**可直接当 `target` 用**（上游会自动生成 `locator(\'iframe\').contentFrame().getByRole(...)`）。两个坑：① frame 序号**每次快照都可能变**（实测同页面出现过 `f1e*` 与 `f5e*/f6e*`），跨快照沿用必错，操作前重新快照取新 ref；② 主文档的 CSS 选择器**打不进子 frame**（实测报 `Error: "#fbtn" does not match any elements.`，2ms 拒绝、页面没动），不要用 `#id` 去点子 frame 里的元素。',
            '- `browser_evaluate` 只在**主 frame** 执行，主帧 `document.querySelector` 打不进子帧（实测子帧表格 3 行时主帧查 `#matrix tbody tr` 得 **0**）；`browser_wait_for` 的 `text`/`textGone` **也只搜主文档**（实测等子 frame 里的文本会白等满 30s 后报 `TimeoutError: Timeout 30000ms exceeded ... waiting for getByText(...)`，且**不受 `--timeout-action` 控制**）。'
            + '**但同源 iframe 可以在一次 evaluate 内直接穿透**（实测 http 同源下 `frameEl.contentDocument` 与 `window.frames[0].document` 都能取到子帧的 3 行）：'
            + '脚本里先 `const d = document.querySelector(\'#grid-frame\').contentDocument`，再 `d.querySelector(\'table\')` 取数即可，不必写 `browser_run_code_unsafe`；'
            + '`browser_collect_table` 已内置该能力（传 `frameSelector`）。跨域或 `file://` 时 `contentDocument` 为 null、`frames[i].document` 抛 `SecurityError`，此时才用 `browser_run_code_unsafe` 里 `frame.locator(...).waitFor(...)`，或先取该 frame 的 ref 再按 ref 判定。',
            '- 跨 iframe 抽取可直接用 `browser_run_code_unsafe`（本适配器唯一能拿到 `page` 对象的入口），示例：\n'
            + '  ```js\n'
            + '  async (page) => {\n'
            + '    const rows = [];\n'
            + '    for (const frame of page.frames()) {\n'
            + '      const found = await frame.$$eval(\'table/list tr\', els =>\n'
            + '        els.map(e => e.innerText.trim()).filter(Boolean)).catch(() => []);\n'
            + '      rows.push({ url: frame.url(), found });\n'
            + '    }\n'
            + '    return JSON.stringify(rows);\n'
            + '  }\n'
            + '  ```\n'
            + '  在主文档里直接读 `iframe.contentDocument` / `window.frames[i].document` **只在 http(s) 同源时可用**（实测 http 同源能取到子 frame 文本）；'
            + '**用 `file://` 打开本地页面时它不可用**（Chrome 对 file:// 逐文件隔离 origin，实测 `contentDocument` 返回 `null`、`window.frames[0].document` 抛 `SecurityError`）'
            + '——离线跑本地 HTML/JSP 快照包时必须走 `page.frames()`，跨域同理。',
            '- **多 Tab / 新窗口（实测）**：`browser_tabs` 的 `action:"new"` **会**把当前 tab 切到新页（实测列表随即出现 `- 1: (current) [tabB]`，后续 `browser_evaluate`/采集都作用在新页）；但页面内 `window.open`、`target=_blank` 点击后**不会自动切换**，响应里的 `### Open tabs` 只是列出所有 tab 并标注 `(current)`。要确认自己在哪一页看 `(current)`，需要切回时 `browser_tabs` 的 `list` → `select`（`index` 越界报 `Error: Tab N not found`）。',
            '- **切 tab / 换页后旧 ref 一定作废（高危实测）**：每个 tab 的快照都从 `e1` **重新编号**，两个 tab 的同名 ref 指向完全不同的元素。实测用另一 tab 的 ref 点击、以及 `browser_navigate` 后复用上一页的 ref，上游**都不报错、不提示失效，而是静默命中同编号的另一个元素**（只有当前快照里根本没这个编号时才报 `Ref eNNNN not found`）。因此 `browser_navigate`/`browser_navigate_back`/`browser_tabs` 的 `select`/`close`/`new` **之后必须先 `browser_snapshot` 再操作**；本适配器会在这类调用后拦下形似 `e12`/`f5e3` 的陈旧 ref（返回 `stale_snapshot_ref`，**不会下发浏览器**），收到该错误就重新快照取 ref，或改用稳定的 CSS/XPath 选择器。',
            '- **原生对话框 vs 页面内弹层（务必区分）**：只有浏览器原生 `alert/confirm/prompt/beforeunload` 会阻塞所有工具并需要 `browser_handle_dialog`（`accept` 传布尔）处理；HTML `<dialog>`、自研模态遮罩（`.modal/.ant-modal/.el-dialog`）与非模态气泡层**不是原生对话框**，`browser_handle_dialog` 对它们无效，必须按普通 DOM 处理（点关闭按钮、`browser_evaluate` 改样式或 `remove()` 遮罩节点，注意遮罩层可能拦截点击导致超时）。判断方法：报 "modal state" 才按原生对话框处理；操作超时但页面可读，多半是被自研遮罩挡住。',
            '- **模态占用是全局阻塞（实测）**：原生对话框或文件选择器打开期间，`browser_snapshot`、`browser_evaluate`、`browser_take_screenshot` 会**全部被拒**（`does not handle the modal state`），重复调用没有意义；必须先 `browser_handle_dialog` 或 `browser_file_upload` 解除，再重新快照。唯一例外：`browser_storage_state` 实测仍可成功导出登录态。',
            '',
            '**⚠️ 参数写法（实测，写错=浏览器完全不执行）**：上游对必填参数做严格校验，参数名写错会在 2ms 内直接拒绝（多余参数则被忽略，不会报错）。',
            '- 元素定位参数**统一叫 `target`**（取快照里的 ref 或唯一选择器）；不存在 `ref`/`selector` 顶层参数。',
            '- `browser_select_option` 用 `values`（**字符串数组**，单值也要包数组）；`browser_evaluate` 用 `function`（不是 `expression`/`script`）；`browser_press_key` 用 `key`；`browser_drag` 用 `startTarget`/`endTarget`；`browser_handle_dialog` 用 `accept`（布尔）。',
            '- `browser_fill_form` 字段必填 `target`/`name`/`type`/`value`，`type` **只能是** `textbox|checkbox|radio|combobox|slider`（**没有 `select`**，下拉一律 `combobox`）；参数枚举不合规会让**整批字段一个都不填**，checkbox/radio 的 `value` 传 `"true"`/`"false"`（实测生成 `setChecked(true/false)`，可一次勾多个复选框）。',
            '- **`combobox` 的 `value` 必须传下拉里的可见文本（实测，与 `select_option` 恰好相反）**：`<option value="x">选项X</option>` 传 `"x"` 会报 `did not find some options` 并**等满动作预算**（实测 3542ms 超时），传 `"选项X"` 仅 10ms 成功；子串 `"X"` 同样不匹配。只知道 option 的 value 时改用 `browser_select_option` 传 `values` 数组——它**按 `value` 属性匹配**（实测单值与多选各 12ms 成功）；`<select multiple>` 一律走它，别用 `browser_fill_form`（实测 5s 超时）。',
            '- **只读/禁用字段必须从 `browser_fill_form` 里剔除（实测）**：上游按 `fields` 顺序逐个执行，`readonly`/`disabled` 字段的 `fill` 会一直等它变为「可编辑」而耗满预算，**排在它后面的字段一个都不执行**（实测只读框在前时同批正常下拉仍为空值；把下拉挪到只读框之前就能落值）。机构名称、客户编号、审批状态这类回显框改用 `browser_evaluate` 赋值并派发 `input`/`change`（实测 `readonly` 不影响脚本赋值，但 `browser_type` 对只读框必超时）。',
            '- 收到 `invalid_type`/`invalid_value` 类报错即参数问题，**不要原样重试**，按上面的名字改；本适配器已对常见写错形态做自动纠正并记日志。',
            '- 下载：文件保存到会话 output 目录；若返回未给出路径，用 `browser_evaluate` 检查下载入口或改用桌面文件选择器。',
            '- 慢提交/长轮询：**单次动作超时不会重启浏览器**（实测多为 5s 动作预算不够，会话仍可用），先复核是否已生效再决定重做；只有连续动作超时或连接级故障才会重启，此时所有 tab、未提交表单和 JSESSIONID 等会话型登录态都可能丢失。收到“浏览器已重启”提示后必须重新导航、登录并校验页面，禁止沿用旧 ref。',
            '',
            '**📥 网页内容保存**：正文用 `browser_navigate` + `browser_evaluate` 提取后 `write_file` 写 .md（encoding: "utf-8"）；图片本地化到 `docs/images/` 并用相对路径引用。完整规范见 `read_skill("web-research")`。',
            '',
            '**🔎 分页查询 / 列表采集（信贷审批、贸易背景审查、贴现利率矩阵等）**：',
            '- **多页表格一次采完用 `playwright__browser_collect_table`（推荐首选）**：宿主自动「读当前页 → 点下一页 → 等异步重绘 → 取数」，实测约 1.4s/页（3 页 14 行含 1 条跨页重复，4.8s 采完）；按主键跨页去重、边采边追加写 `.temp/playwright-mcp/files/collections/*.csv`（UTF-8 BOM，Excel 直接打开），只返回列名/页数/行数/文件路径与前 5 行预览，**不把数据灌回上下文**。它全程按 CSS 选择器/按钮文字定位，不用快照 ref，因此不受翻页导致的 ref 作废影响。**目标表格在 iframe 内时传 `frameSelector`（如 "#grid-frame"）即可同源穿透采集（实测子帧 document 可达、矩阵 3 行×2 页可一次采完）；iframe 套 iframe 写成下钻链 "#mid>>#inner"（每段相对上一层文档，实测两层可取到深层 3 行并在 303ms 内判定翻页重绘）**；不传则只从主文档取表，而主文档常另有单据小表，会采到无关数据——本工具此时会在 warnings 里提示「页面存在 N 个 iframe，本次从主文档取表」，看到该提示必须带 frameSelector 重采，不要直接采用结果；只钻到中间层时 warnings 会提示「该文档内还有 N 个子帧含表格」，同样要补链重采。跨域 iframe 与 `file://` 本地页返回 `frame-unreachable`（错误里带失败层号），此时才改用 `browser_run_code_unsafe` 逐帧取数；分页是下拉跳页或滚动加载时也按下面几步手工采。',
            '- 手工逐页采集前先快照确认分页控件形态：真按钮（下一页/页码）、下拉跳页，还是滚动加载；每页翻页后**必须重新 snapshot**，旧 ref 会失效。',
            '- 表格数据不要靠整页快照累积（实测整页 102 KiB，几十页必然把上下文挤掉，表现为越翻越准差或直接超限）：每页用 `browser_evaluate` 只取需要的列（实测整页 `innerText` 18309 字符 → 只取 3 列 3383 字符），`write_file`/`edit_in_file` 追加落盘（CSV/JSONL），最后再汇总分析。',
            '- 终止条件用可校验信号：当前页码等于总页数、下一页按钮 disabled、返回行数小于页容量或行数不再变化；不要凭"翻了几次"猜结束。',
            '- 翻页后先校验首行主键（如申请编号）与上一页不同，防止分页参数未生效导致同一页重复采集而计数虚高。翻页属于**同页重绘**，上游对旧 ref 会立即报 `Ref eNN not found in the current page snapshot.`（实测 4ms 拒绝、不会误点，与换 tab/换页的静默误命中不同），所以按报错重新快照即可，不必担心点错。',
            '- **表格里点具体单元格必须用 `cell` 级 ref，不能用 `row` 级 ref（实测）**：快照会同时给出 `row "1M c1 c2 c3..." [ref=e16]` 和每格的 `cell "c4" [ref=e21]`。点 row 级 ref 落到**该行几何中心**（7 列的表实测命中第 3 格，且换列宽仍是中心），点 cell 级 ref 才精确命中目标格；也可以直接用 `text=目标文本` 作 `target`（实测精确命中）。贴现利率矩阵这类"取某格/点某格"的场景务必取 `cell` 级 ref。',
            '- 取表格数据用 `browser_evaluate` 而不是快照（实测 30 行 ×12 列页：整页快照 18432 字符、`target` 到表格 15980 几乎不省，而 `document.body.innerText` 只有 3031、只取 60 格 608 → **innerText 比快照省约 6 倍**）；`depth:3` 可把整页快照压到 4838、`depth:1` 到 412，用于先看结构再定向取数。',
            '- **时间区间（实测）**：原生 `input[type=date]` **不需要特殊写法**，`browser_type`（18ms）、`browser_fill_form` 当 `textbox` 填（13ms）、`browser_evaluate` 赋 `YYYY-MM-DD` 再派发 `input`/`change` 三种都能落值；起终值分别写就是一次区间查询。自研日期面板（ElementUI/AntD 那种日历弹层）才需要点面板单元格，实测点起始格 + 结束格即得 `区间: 05 - 07`，直接赋 `value` 不生效。',
            '- **机构树优先 `playwright__browser_tree_expand`（实测收益）**：折叠状态的子节点**完全不进快照**——第 60 轮 P1 实测按旧流程「点箭头 → 重快照」逐级展开两轮后，429 字符的快照里**仍然不含叶子节点**（`hasLeaf=false`），也就是说靠快照根本走不完一棵多层树，只能反复瞎试并白烧整页快照（整页快照实测 58270 字符，第 49 轮）。本工具在**一次 `browser_evaluate`** 内循环点展开箭头 + 轮询新节点 + 收集全部节点，实测 1.03s 展开全部 6 个节点（含 3 个叶子 checkbox），并可 `select: "click"`（点节点文本，实测让只读机构框回填 `总部/分行01` 之类路径）或 `select: "check"`（多选机构树勾 checkbox，实测勾选后页面计数联动）。树在 iframe 里传 `frameSelector`（同源，嵌套用 `>>` 下钻链）。',
            '- `browser_tree_expand` 用脚本点击，**不产生快照**，且执行后旧快照 ref 一律作废；选中后需要核对回显值就用 `browser_evaluate` 读那个只读框（`document.querySelector(\'#orgBox\').value`），别去快照里找。同名节点（多个"营业部"）会回传 `targetMatches` 与完整 `path`，需要精确命中就把 `targetText` 写成含父级的更完整文本。',
            '- **`browser_tree_expand` 回传的数不能混着读（第 61 轮实测）**：`discovered` 是 DOM 实际发现的节点数，`nodes` 是本次回灌的清单（硬顶 200 条，超出自动落盘并给 `nodesFile`），`collapsedRemaining` 是**仍折叠未展开的节点数**。`collapsedRemaining > 0` 说明清单不完整，**必须补 `toggleSelector`（如 ".el-tree-node__expand-icon"、"span.tw"）重试**，绝不能拿半棵树判断机构归属；报 `tree-nodes-not-found` 时按回传的根下实际元素改传 `nodeSelector`（自研组件类名各异），只改 `rootSelector` 没用。',
            '- **多条件关联选择优先 `playwright__browser_cascade_select`（实测）**：`browser_fill_form` 一视同仁顺序填值、**不等联动**，跳级填会得到空下拉。本工具按传入顺序逐级赋值并派发 `change`，然后轮询**下一级选项是否刷新**，刷新才继续：实测一级 150ms、二级 175ms 判定完成，一次调用选完整条链。失败会指明卡在哪一级（`cascade_option_missing` 选项还没刷出来 / `cascade_next_not_refreshed` 本级无联动或 ajax 慢于 `levelWaitMs` / `cascade_field_not_found` 该级不是原生 select）。',
            '- **`browser_cascade_select` 只支持原生 `<select>`**；自研下拉面板（AntD/ElementUI 那种）不是 select，需先 `browser_click` 点开展开、再点选项单元格，或用 `browser_evaluate` 调页面自己的联动函数。',
            '',
            '**🚫 截图禁令**：严禁用 `browser_take_screenshot` 截图「保存/下载/收藏」网页文章（不可检索、不可复制、体积巨大）。截图仅限：UI 视觉验收、调试布局样式、用户明确要求截图。内容采集必须用 `browser_evaluate` 提取文字后 `write_file`。',
            '',
            '**本地文件预览与上传**：默认启用了 `--allow-unrestricted-file-access`，因此支持 `file://` 打开本地 HTML，格式 `file:///盘符:/路径/文件.html`（Windows）或 `file:///路径/文件.html`（Unix），页面相对路径资源可正常加载；需由开发服务器加载时先启动服务再用 `http://localhost:端口` 导航。',
            '- 同一开关也放宽了 `browser_file_upload` 的路径限制（可读工作区外任意路径）。上传测试材料时只使用用户指定或本任务生成的文件路径，不要凭猜测读工作区外的文件；如需严格限制，设 `BROWSER_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS=false`（代价：`file://` 本地预览同时不可用，需改用本地 HTTP 服务）。',
            '',
            '**登录态复用（避免每次重新登录）**：',
            '- 登录成功后调用一次 `playwright__browser_cookie_save`，登录态（cookies + localStorage）会存到工作区 `.playwright/state/`，**下次启动浏览器自动加载**（仅 `default` 标签，见下条），无需重复登录。',
            '- **登录态文件存在 ≠ 可用（第 60 轮实测）**：带 `expires` 的 cookie 过期后读档会变空壳，此时启动**不会注入**（避免注入陈旧态让页面看似已登录实则未登录）。`browser_cookie_status` 在这种情况下回 `saved:false, expired:true` 并要求重新登录；会话型 cookie（`expires=-1`）不受此限，但浏览器进程结束即失效。若最早到期时间已进入 24 小时，status 会提示 `nearExpiry` 与剩余小时数，长跑批建议先确认。',
            '- **守卫按 cookie 取值判定变化**（第 59 轮实测修正）：企业系统 JSESSIONID/令牌每次登录都换新值而 `domain|path|name` 不变，旧口径把这种「重新登录」误判成「与已保存内容一致」而拒绝更新，导致下次启动注入的是已失效的旧 token。现在同 key 换值会正常保存；只有当前 cookie 比已保存的**少**（停在登出页/切号中途）才不覆盖，需要覆盖时显式 `force: true`。',
            '- **`label` 只影响存储文件名，非 `default` 不会被启动自动加载**（实测：保存 `label=admin` 后重启浏览器 `document.cookie` 为空）：多套账号时，会话开始要显式 `playwright__browser_cookie_restore`（label 同值，会清空当前 cookies，属破坏性切换），或直接用 default 保存主用账号。',
            '- `playwright__browser_cookie_status` 查看已保存摘要（不含 cookie 值，可传 `label`）；确认要退出共享登录时用 `playwright__browser_cookie_forget`（需 `confirm: true`）。',
            '- 纯 localStorage 存 token 的 SPA（无 cookie）同样可保存/恢复；恢复后必须**重新导航**一次再校验登录是否生效，因为注入不会触发页面自身的鉴权逻辑。',
            '',
            '**表单记忆（减少重复输入）**：',
            '- 表单填好后调用 `playwright__browser_form_remember` 记住字段值；下次用 `playwright__browser_form_recall` 回填（按 name/id/placeholder 匹配，触发 input/change，React 受控组件同样生效）。',
            '- 多选（checkbox 组，含机构树勾选）按 name 归并成一条记录，单选（radio）同理；回填时逐个设置 `checked`（给 value 赋值不会改变勾选）。',
            '- 记忆按站点分桶：回填时优先取**当前页面所在站点**的记忆，避免把 A 系统的查询条件填进 B 系统；跨站点退回时返回 `hostMatched: false`，此时必须核对字段是否适用。',
            '- 密码、文件、隐藏域、验证码/令牌类字段**永不记录**；`playwright__browser_form_list` 可查看已记住的表单。',
            '',
            '**浏览器清理**：长任务/批量测试结束或用户明确要求时用 `playwright__browser_close`；仅关闭当前标签页用 `browser_tabs` 的 `close`。跨轮继续同一业务会话时不要每轮强制关闭，否则会丢失登录态。关闭/重建前会自动抢救保存登录态。',
        ];

        return lines.join('\n');
    }

    /**
     * 获取 Playwright MCP 工具摘要列表
     */
    getToolSummaries(userId: string, workspaceRoot: string, options: BrowserSessionScope | string, sessionDir?: string): Array<{ name: string; description: string }> {
        const state = this.getConnectionState(userId, workspaceRoot, options, sessionDir);
        if (!state || !state.connected) return [];

        return state.tools.map((t) => ({
            name: buildPlaywrightToolName(t.name),
            description: t.description || '(无描述)',
        }));
    }

    // ============================================================
    // 辅助方法
    // ============================================================

    /**
     * 解析 Playwright MCP CLI 路径
     */
private static mcpCliPathCache: string | null = null;
    private static mcpSettleSupportCache: boolean | null = null;

    /** playwright-core >= 1.62 才支持 --timeout-settle（0.0.75 锁的 1.61 alpha 还会把 500ms 写成固定 1s） */
    private static mcpCliSupportsSettle(cliPath: string): boolean {
        if (BrowserMcpAdapter.mcpSettleSupportCache !== null) {
            return BrowserMcpAdapter.mcpSettleSupportCache;
        }
        try {
            const requireFromCli = createRequire(cliPath);
            const corePkgPath = requireFromCli.resolve('playwright-core/package.json');
            const version = String((JSON.parse(readFileSync(corePkgPath, 'utf8')) as { version?: string }).version || '');
            const match = /^(\d+)\.(\d+)\./.exec(version);
            const major = Number(match?.[1] || 0);
            const minor = Number(match?.[2] || 0);
            BrowserMcpAdapter.mcpSettleSupportCache = major > 1 || (major === 1 && minor >= 62);
        } catch {
            BrowserMcpAdapter.mcpSettleSupportCache = false;
        }
        return BrowserMcpAdapter.mcpSettleSupportCache;
    }

    private static resolveMcpCliPath(): string {
        // CLI 位置在进程生命周期内不变，缓存掉 require.resolve + 多次 existsSync
        if (BrowserMcpAdapter.mcpCliPathCache) return BrowserMcpAdapter.mcpCliPathCache;
        const require = createRequire(import.meta.url);
        const pkgJsonPath = require.resolve('@playwright/mcp/package.json');
        const pkgRoot = path.dirname(pkgJsonPath);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const pkg = require(pkgJsonPath) as { bin?: string | Record<string, string> };
        const binValue = typeof pkg.bin === 'string'
            ? pkg.bin
            : (pkg.bin?.['playwright-mcp'] || 'cli.js');

const cliPath = path.resolve(pkgRoot, binValue);
        if (existsSync(cliPath)) {
            BrowserMcpAdapter.mcpCliPathCache = cliPath;
            return cliPath;
        }

        const fallback = path.resolve(pkgRoot, 'cli.js');
        if (existsSync(fallback)) {
            BrowserMcpAdapter.mcpCliPathCache = fallback;
            return fallback;
        }

        throw new Error(`Unable to locate Playwright MCP CLI. packageRoot=${pkgRoot}`);
    }
}
