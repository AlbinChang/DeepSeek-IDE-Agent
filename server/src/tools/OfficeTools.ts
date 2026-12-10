/**
 * OfficeTools — Word / Excel / PowerPoint 文档工具族（OfficeCLI 内核）
 *
 * 工具面刻意保持 5 个，覆盖「读 → 改 → 验 → 渲染 → 查帮助」的完整闭环：
 *   office_read     结构/正文/查询/问题（替代 read_file 读二进制）
 *   office_edit     create + 原子 batch + 模板 merge（替代手写 OOXML / 解压改 XML）
 *   office_render   screenshot / html / svg / pdf（版面自查与交付预览）
 *   office_validate OpenXML schema + issues（交付门禁）
 *   office_help     属性名与内置技能（避免模型猜属性）
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { OfficeSessionScope } from '@/office/officeProtocol.js';
import { config } from '@/config/index.js';
import { OfficeCliService, formatOfficeCliFailure, type OfficeCliRunResult } from '@/services/OfficeCliService.js';
import { PathUtils } from '@/utils/PathUtils.js';

const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);
const OFFICE_EXT_LABEL = '.docx / .xlsx / .pptx';

const READ_MODES = ['outline', 'text', 'annotated', 'stats', 'issues', 'forms', 'element', 'query', 'dump', 'raw'] as const;
const RENDER_MODES = ['screenshot', 'html', 'svg', 'pdf'] as const;
const BATCH_COMMANDS = new Set(['add', 'set', 'remove', 'move', 'swap']);

export type OfficeReadMode = typeof READ_MODES[number];
export type OfficeRenderMode = typeof RENDER_MODES[number];

/** 校验扩展名；Office 容器格式不允许走文本工具。 */
export function assertOfficeFile(file: unknown): string {
    const value = typeof file === 'string' ? file.trim() : '';
    if (!value) throw new Error('缺少 file 参数（工作区相对的 ' + OFFICE_EXT_LABEL + ' 路径）');
    const ext = path.extname(value).toLowerCase();
    if (!OFFICE_EXTENSIONS.has(ext)) {
        throw new Error(`不支持的文件类型 "${ext || value}"。office_* 只处理 ${OFFICE_EXT_LABEL}；.doc/.xls/.ppt 旧格式需先另存为新格式。`);
    }
    return value;
}

/** 纯函数：把工具参数翻译成 officecli 命令行（便于单测）。 */
export function buildOfficeReadArgs(params: {
    file: string;
    mode?: string;
    path?: string;
    selector?: string;
    depth?: number;
    start?: number;
    end?: number;
    maxLines?: number;
    pageCount?: boolean;
    issueType?: string;
    limit?: number;
    columns?: string;
    range?: string;
    /** 分页别名：模型常把 limit/offset/count 混用进来 */
    offset?: number;
    count?: number;
}): { args: string[]; json: boolean; mode: string; aliases: string[] } {
    const mode = String(params.mode ?? 'outline').toLowerCase().trim();
    const file = params.file;
    const aliases: string[] = [];
    // 分页别名归一：同一份日志里 office_read 出现过 limit / start+end / maxLines / offset 四种写法，
    // 非当前 mode 的参数原先被静默忽略，模型以为截断了其实拿到了全量（或反过来）。
    // 只在对应 mode 真正消费该参数时才登记别名，避免不同 mode 的同名别名互相污染。
    const aliasOf = <T>(value: T | undefined, aliasName: string, canonicalName: string): T | undefined => {
        if (value !== undefined) aliases.push(`${aliasName}→${canonicalName}`);
        return value;
    };
    const pickCount = (canonical: number | undefined, first: number | undefined, firstKey: string,
        second: number | undefined, secondKey: string, canonicalName: string): number | undefined => {
        if (canonical !== undefined) return canonical;
        if (first !== undefined) return aliasOf(first, firstKey, canonicalName);
        if (second !== undefined) return aliasOf(second, secondKey, canonicalName);
        return undefined;
    };

    switch (mode) {
        case 'text': {
            const args = ['view', file, 'text'];
            const start = params.start ?? aliasOf(params.offset, 'offset', 'start');
            const maxLines = pickCount(
                params.maxLines, params.count, 'count', params.limit, 'limit', 'maxLines',
            );
            if (params.range) args.push('--range', params.range);
            if (start !== undefined) args.push('--start', String(start));
            if (params.end !== undefined) args.push('--end', String(params.end));
            if (maxLines !== undefined) args.push('--max-lines', String(maxLines));
            if (params.columns) args.push('--cols', params.columns);
            return { args, json: false, mode, aliases };
        }
        case 'annotated':
            return { args: ['view', file, 'annotated'], json: false, mode, aliases };
        case 'stats': {
            const args = ['view', file, 'stats', '--json'];
            if (params.pageCount) args.push('--page-count');
            return { args, json: true, mode, aliases };
        }
        case 'issues': {
            const args = ['view', file, 'issues', '--json'];
            const limit = pickCount(
                params.limit, params.maxLines, 'maxLines', params.count, 'count', 'limit',
            );
            if (params.issueType) args.push('--type', params.issueType);
            if (limit !== undefined) args.push('--limit', String(limit));
            return { args, json: true, mode, aliases };
        }
        case 'forms':
            return { args: ['view', file, 'forms', '--json'], json: true, mode, aliases };
        case 'element': {
            if (!params.path) throw new Error('mode=element 需要 path（如 /slide[1]/shape[2]、/body/p[1]、/Sheet1/A1）');
            const args = ['get', file, params.path, '--json'];
            if (params.depth !== undefined) args.push('--depth', String(params.depth));
            return { args, json: true, mode, aliases };
        }
        case 'query': {
            if (!params.selector) throw new Error('mode=query 需要 selector（如 "paragraph:has(text=\'预算\')"）');
            return { args: ['query', file, params.selector, '--json'], json: true, mode, aliases };
        }
        case 'dump':
            return { args: ['dump', file, params.path || '/', '--json'], json: true, mode, aliases };
        case 'raw':
            return { args: ['raw', file, params.path || '/document'], json: false, mode, aliases };
        case 'outline':
            return { args: ['view', file, 'outline', '--json'], json: true, mode, aliases };
        default:
            throw new Error(`未知 mode "${mode}"，可选：${READ_MODES.join(' / ')}`);
    }
}

/** 纯函数：归一化 batch 操作（兼容 LLM 常写的 op 字段），并做命令白名单校验。 */
export function normalizeOfficeOperations(input: unknown): Record<string, unknown>[] {
    if (!Array.isArray(input) || input.length === 0) {
        throw new Error('operations 必须是非空数组，元素形如 {command:"add", parent:"/slide[1]", type:"shape", props:{...}}');
    }
    return input.map((raw, index) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error(`operations[${index}] 必须是对象`);
        }
        const item: Record<string, any> = { ...(raw as Record<string, any>) };
        const command = String(item.command ?? item.op ?? '').toLowerCase().trim();
        delete item.op;
        if (!BATCH_COMMANDS.has(command)) {
            throw new Error(`operations[${index}].command 必须是 ${[...BATCH_COMMANDS].join('|')}，收到 "${command || '(空)'}"`);
        }
        item.command = command;

        // batch 走 JSON 文件传输，数字/字符串原样保留；布尔值统一转 "true"/"false"（CLI 属性是字符串语义）
        if (item.props && typeof item.props === 'object' && !Array.isArray(item.props)) {
            item.props = Object.fromEntries(
                Object.entries(item.props).map(([key, value]) => [
                    key,
                    typeof value === 'boolean' ? String(value) : value === null || value === undefined ? '' : value,
                ]),
            );
        }
        return item;
    });
}

/** 纯函数：错误/成功信封 → 模型可读的简短报告。 */
export function formatOfficeEditResult(result: OfficeCliRunResult, label: string): string {
    const data: any = result.data;
    const lines: string[] = [];

    if (data && Array.isArray(data.results) && data.summary) {
        const rollback = data.summary.atomicRolledBack ? '，已整体回滚' : '';
        lines.push(`[${result.ok ? 'ok' : 'fail'}] ${label}：${data.summary.succeeded}/${data.summary.total} 项成功${rollback}，${result.durationMs}ms`);
        data.results.forEach((item: any) => {
            const marker = item.success ? '✓' : '✗';
            const output = String(item.output ?? item.error ?? '').trim();
            lines.push(`  #${item.index} ${marker} ${output}`);
            for (const warning of item.warnings ?? []) {
                const text = typeof warning === 'string' ? warning : warning?.message;
                if (text) lines.push(`     ⚠ ${text}`);
            }
        });
    } else {
        const message = typeof data === 'string'
            ? data
            : data === undefined || data === null
                ? ''
                : JSON.stringify(data);
        lines.push(`[${result.ok ? 'ok' : 'fail'}] ${label}：${message || '无输出'}（${result.durationMs}ms）`);
    }

    for (const warning of result.warnings ?? []) {
        lines.push(`  ⚠ ${warning}`);
    }
    if (result.error) {
        lines.push(formatOfficeCliFailure(result));
    }
    return lines.join('\n');
}

/** 纯函数：提取 validate 的 schema 错误，避免通用 officecli_error 吞掉定位信息。 */
export function formatOfficeSchemaErrors(result: OfficeCliRunResult, limit = 20): string[] {
    const payload: any = result.data;
    const list: any[] = Array.isArray(payload?.errors) ? payload.errors : [];
    if (list.length === 0) return [];
    const max = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 20;
    const visible = list.slice(0, max);
    const count = Number.isFinite(payload?.errorCount) ? payload.errorCount : list.length;
    const lines = [`Schema 错误 ${count} 项${count > visible.length ? `（展示前 ${visible.length} 项）` : ''}`];
    for (const item of visible) {
        const detail = [
            item?.description ?? item?.message ?? '',
            item?.path ? `path=${item.path}` : '',
            item?.part ? `part=${item.part}` : '',
        ].filter(Boolean).join('｜');
        lines.push(`- [${item?.type ?? 'Schema'}] ${detail}`);
    }
    return lines;
}

/** 纯函数：从多模态指令中提取纯文本，用于任务命中判断。 */
export function extractInstructionText(instruction: unknown): string {
    if (typeof instruction === 'string') return instruction;
    if (!Array.isArray(instruction)) return '';
    return instruction
        .map((item: any) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object') return String(item.text ?? item.content ?? '');
            return '';
        })
        .join('\n');
}

/**
 * 是否值得为本次指令预热下载 OfficeCLI。
 * 只认强信号（Office 扩展名 / Excel / PowerPoint / 幻灯片 / 表格），
 * 不匹配泛化的「文档」「报告」，避免纯 Markdown 任务白下载 33MB。
 */
export function mentionsOfficeTask(instruction: unknown): boolean {
    const text = extractInstructionText(instruction);
    if (!text) return false;
    return /\.(docx|xlsx|pptx)\b|\b(excel|powerpoint|pptx|docx|xlsx)\b|幻灯片|演示文稿|电子表格|表格文件/i.test(text);
}

/** 纯函数：系统提示词中的 Office 能力块（含安装状态）。 */
export function buildOfficeSystemPrompt(): string {
    if (!config.officeCli.enabled) return '';
    const status = OfficeCliService.getInstance().peekStatus();
    const sourceLabel: Record<string, string> = {
        env: '环境变量',
        packaged: '随包内置',
        cache: '本地缓存',
        'npm-global': 'npm 全局',
        path: 'PATH',
    };
    const state = status.available
        ? `✅ 就绪（v${status.version}，来源 ${sourceLabel[status.source || ''] || status.source}）`
        : `⚙️ 未就绪：首次调用 office_* 自动下载约 33MB（镜像 d.officecli.ai → ghproxy → npm ${config.officeCli.npmRegistry}）；离线部署请内置二进制或用 OFFICECLI_PATH 指定`;

    return [
        '### Office 文档（docx / xlsx / pptx）',
        '- 工具：`office_read`（结构/正文/查询/问题）、`office_edit`（create + 原子 batch + 模板 merge）、`office_render`（screenshot/html/svg/pdf）、`office_validate`（交付门禁）、`office_help`（属性名与内置技能）。',
        '- **铁律**：Office 文件只用 office_* 工具；禁止 `read_file` 读、`write_file` 改，禁止 zip 解压改 XML（会破坏包结构与关系）。',
        '- 路径：pptx `/slide[1]/shape[2]`、docx `/body/p[1]`（1 基）；xlsx 用 A1 引用 `/Sheet1/A1`。',
        '- 流程：`office_read` 定位 → `office_edit` 一次 batch 改完（失败自动回滚）→ `office_validate` 零 error → 需要时 `office_render` 出图/HTML 复核。',
        '- 属性名/枚举拿不准先 `office_help`；要排版范式先 `office_help(skill:"pptx"|"word"|"excel")`；完整 SOP 见 `read_skill("office-docs")`。',
        `- 运行状态：${state}`,
    ].join('\n');
}

export class OfficeTools {
    private readonly service = OfficeCliService.getInstance();
    private readonly sessionScope: OfficeSessionScope;

    constructor(private readonly workspaceRoot: string, scope: OfficeSessionScope) {
        if (!scope.sessionId?.trim() || !scope.sessionDir?.trim()) {
            throw new Error('OfficeTools 需要非空 sessionId 和 sessionDir。');
        }
        this.sessionScope = {
            sessionId: scope.sessionId.trim(),
            sessionDir: path.resolve(scope.sessionDir),
        };
    }

    static getDefinitions() {
        return [
            {
                name: 'office_read',
                description: '读 docx/xlsx/pptx 的结构与内容：outline 结构树、text 正文、element 按路径、query 选择器、stats、issues、forms、dump、raw。Office 禁止用 read_file。分页别名自动归一（offset/count/limit）。',
                parameters: {
                    type: 'object',
                    properties: {
                        file: { type: 'string', description: '工作区相对路径（.docx/.xlsx/.pptx）' },
                        mode: { type: 'string', enum: [...READ_MODES], description: '读取模式，默认 outline' },
                        path: { type: 'string', description: 'mode=element/raw/dump 时的元素路径，如 /slide[1]/shape[2]、/body/p[1]、/Sheet1/A1' },
                        selector: { type: 'string', description: 'mode=query 的 CSS 选择器' },
                        depth: { type: 'number', description: 'mode=element 的子节点深度' },
                        start: { type: 'number', description: 'mode=text 起始行/段' },
                        end: { type: 'number', description: 'mode=text 结束行/段' },
                        maxLines: { type: 'number', description: 'mode=text 最大输出行数' },
                        columns: { type: 'string', description: 'xlsx text 列过滤，如 A,B,C' },
                        range: { type: 'string', description: 'xlsx text 单元格范围，如 Sheet1!A1:C3' },
                        issueType: { type: 'string', description: 'mode=issues 过滤：format/content/structure 或具体子类型' },
                        limit: { type: 'number', description: 'mode=issues 条数上限' },
                        pageCount: { type: 'boolean', description: 'mode=stats 时（docx）额外统计页数，需本机 Word' },
                    },
                    required: ['file'],
                },
            },
            {
                name: 'office_edit',
                description: '新建或批量修改 Office 文档：create 空白文档、operations 走原子 batch（add/set/remove/move/swap，任一失败整体回滚）、merge 套 {{key}} 模板。属性名不确定先 office_help。',
                parameters: {
                    type: 'object',
                    properties: {
                        file: { type: 'string', description: '目标文档（.docx/.xlsx/.pptx）；merge 时是模板路径' },
                        create: { type: 'boolean', description: '文件不存在时先按扩展名创建空白文档' },
                        force: { type: 'boolean', description: 'create 时覆盖已存在文件' },
                        operations: {
                            type: 'array',
                            description: 'batch 操作数组，按顺序执行',
                            items: {
                                type: 'object',
                                properties: {
                                    command: { type: 'string', enum: [...BATCH_COMMANDS], description: 'add/set/remove/move/swap' },
                                    parent: { type: 'string', description: 'add 的父路径，如 /slide[1]、/body、/Sheet1' },
                                    path: { type: 'string', description: 'set/remove/move 的目标路径' },
                                    selector: { type: 'string', description: 'set 可用选择器代替 path' },
                                    type: { type: 'string', description: 'add 的元素类型，如 slide/shape/paragraph/row' },
                                    props: { type: 'object', description: '属性键值；单位用 cm/pt，颜色用 #RRGGBB', additionalProperties: true },
                                    to: { type: 'string', description: 'move 目标父路径' },
                                    after: { type: 'string', description: 'move 到该路径之后' },
                                    before: { type: 'string', description: 'move 到该路径之前' },
                                    index: { type: 'number', description: 'move 目标索引' },
                                    path2: { type: 'string', description: 'swap 的第二个路径' },
                                },
                                required: ['command'],
                            },
                        },
                        bestEffort: { type: 'boolean', description: '部分失败也保留已成功项（默认 false：整体回滚）' },
                        merge: {
                            type: 'object',
                            description: '模板变量替换：{{key}} 占位符 → data',
                            properties: {
                                output: { type: 'string', description: '输出文件路径（可与 file 不同）' },
                                data: { type: 'object', description: '占位符键值，如 {"name":"华东区","total":"1,234"}' },
                                force: { type: 'boolean', description: '覆盖已存在的输出文件' },
                            },
                            required: ['output', 'data'],
                        },
                    },
                    required: ['file'],
                },
            },
            {
                name: 'office_render',
                description: '把 Office 文档渲染为 screenshot(png)/html/svg/pdf；默认输出到当前 session 的 tools/office/render，显式 out 仍写工作区；pdf 需 exporter 插件。',
                parameters: {
                    type: 'object',
                    properties: {
                        file: { type: 'string', description: '工作区相对路径（.docx/.xlsx/.pptx）' },
                        mode: { type: 'string', enum: [...RENDER_MODES], description: '渲染模式，默认 screenshot' },
                        out: { type: 'string', description: '输出路径；默认与源文件同目录的 <名称>-preview.<ext>' },
                        page: { type: 'string', description: '页码/工作表，如 1、2-5、1,3,5、Sheet1' },
                        grid: { type: 'number', description: 'screenshot 缩略图拼接列数（docx/pptx 总览）' },
                        range: { type: 'string', description: 'screenshot 裁剪区域：单元格范围或元素路径' },
                        width: { type: 'number', description: 'screenshot 视口宽度，默认 1600' },
                        height: { type: 'number', description: 'screenshot 视口高度，默认 1200' },
                    },
                    required: ['file'],
                },
            },
            {
                name: 'office_validate',
                description: 'Office 交付门禁：OpenXML schema 校验 + issues 清单（文字溢出/低对比/公式未算/缺 alt 等），返回可执行修复建议。交付前必调。',
                parameters: {
                    type: 'object',
                    properties: {
                        file: { type: 'string', description: '工作区相对路径（.docx/.xlsx/.pptx）' },
                        includeIssues: { type: 'boolean', description: '是否同时返回 issues 清单，默认 true' },
                        limit: { type: 'number', description: 'issues 条数上限，默认 20' },
                    },
                    required: ['file'],
                },
            },
            {
                name: 'office_help',
                description: '查 OfficeCLI 可写属性与取值（format/verb/element），或加载内置排版技能（skill=pptx/word/excel/pitch-deck 等）；拿不准属性名时先查。',
                parameters: {
                    type: 'object',
                    properties: {
                        format: { type: 'string', enum: ['docx', 'xlsx', 'pptx'], description: '目标格式' },
                        verb: { type: 'string', description: '命令或元素，如 set/add/query' },
                        element: { type: 'string', description: '元素类型，如 shape/paragraph/cell' },
                        skill: { type: 'string', description: '加载内置技能：pptx/word/excel/word-form/pitch-deck/data-dashboard/financial-model 等' },
                    },
                    required: [],
                },
            },
        ];
    }

    async execute(name: string, params: any, signal?: AbortSignal): Promise<string> {
        switch (name) {
            case 'office_read': return this.read(params, signal);
            case 'office_edit': return this.edit(params, signal);
            case 'office_render': return this.render(params, signal);
            case 'office_validate': return this.validate(params, signal);
            case 'office_help': return this.help(params, signal);
            default: throw new Error(`Unknown office tool: ${name}`);
        }
    }

    // ------------------------------------------------------------- handlers

    private async read(params: any, signal?: AbortSignal): Promise<string> {
        const file = assertOfficeFile(params?.file);
        const absPath = PathUtils.resolveReadPath(file, this.workspaceRoot);
        const { args, json, mode, aliases } = buildOfficeReadArgs({ ...params, file });

        const result = await this.service.run(args, {
            cwd: this.workspaceRoot,
            json,
            signal,
            lockKey: absPath,
        });
        if (!result.ok) {
            throw new Error(formatOfficeCliFailure(result));
        }

        const body = json
            ? JSON.stringify(result.data ?? null)
            : (result.text ?? '');
        const aliasNote = aliases.length > 0 ? ` (alias ${aliases.join(',')})` : '';
        return this.clamp([
            `[${mode}] ${file}${aliasNote}`,
            body.trim() || '(空)',
            this.warningsBlock(result),
        ].filter(Boolean).join('\n'));
    }

    private async edit(params: any, signal?: AbortSignal): Promise<string> {
        const file = assertOfficeFile(params?.file);
        const absPath = PathUtils.resolveWritePath(file, this.workspaceRoot);
        const operations = params?.operations !== undefined ? normalizeOfficeOperations(params.operations) : null;
        const merge = params?.merge;

        if (!params?.create && !operations && !merge) {
            throw new Error('office_edit 需要 create / operations / merge 至少一项');
        }

        const reports: string[] = [];
        let touched = false;

        if (params?.create) {
            const exists = await fs.stat(absPath).then(() => true).catch(() => false);
            if (exists && params.force !== true) {
                throw new Error(`目标文件已存在：${file}。覆盖请传 force:true；只想修改已有文件请直接用 operations。`);
            }
            await fs.mkdir(path.dirname(absPath), { recursive: true });
            const result = await this.service.run(
                ['create', file, ...(params.force === true ? ['--force'] : []), '--json'],
                { cwd: this.workspaceRoot, signal, lockKey: absPath },
            );
            if (!result.ok) throw new Error(formatOfficeEditResult(result, file));
            reports.push(`[ok] 已创建 ${file}（${result.durationMs}ms）`);
            touched = true;
        }

        if (merge) {
            if (!merge.output || typeof merge.output !== 'string') {
                throw new Error('merge.output 必须是工作区相对路径');
            }
            const outputAbs = PathUtils.resolveWritePath(merge.output, this.workspaceRoot);
            await fs.mkdir(path.dirname(outputAbs), { recursive: true });
            const dataFile = await this.writeSessionTempFile('merge', merge.data ?? {});
            try {
                const result = await this.service.run(
                    ['merge', file, merge.output, '--data', dataFile, ...(merge.force === true ? ['--force'] : []), '--json'],
                    { cwd: this.workspaceRoot, signal, lockKey: outputAbs },
                );
                if (!result.ok) throw new Error(formatOfficeEditResult(result, `${file} → ${merge.output}`));
                reports.push(formatOfficeEditResult(result, `${file} → ${merge.output}`));
                touched = true;
            } finally {
                await fs.rm(dataFile, { force: true }).catch(() => undefined);
            }
        }

        if (operations) {
            const batchFile = await this.writeSessionTempFile('batch', operations);
            try {
                const result = await this.service.run(
                    ['batch', file, '--input', batchFile, '--json', ...(params.bestEffort === true ? ['--best-effort'] : [])],
                    { cwd: this.workspaceRoot, signal, lockKey: absPath, timeoutMs: config.officeCli.renderTimeoutMs },
                );
                if (!result.ok) throw new Error(formatOfficeEditResult(result, file));
                reports.push(formatOfficeEditResult(result, file));
                touched = true;
            } finally {
                await fs.rm(batchFile, { force: true }).catch(() => undefined);
            }
        }

        if (touched) {
            const stat = await fs.stat(absPath).catch(() => null);
            if (stat) {
                reports.push(`文件大小 ${(stat.size / 1024).toFixed(1)}KB，修改时间 ${stat.mtime.toISOString()}`);
            }
            reports.push('下一步：`office_validate` 复核，再用 `office_read` 回读关键字确认。');
        }
        return this.clamp(reports.join('\n'));
    }

    private async render(params: any, signal?: AbortSignal): Promise<string> {
        const file = assertOfficeFile(params?.file);
        const absPath = PathUtils.resolveReadPath(file, this.workspaceRoot);
        const mode = String(params?.mode ?? 'screenshot').toLowerCase().trim() as OfficeRenderMode;
        if (!RENDER_MODES.includes(mode)) {
            throw new Error(`未知渲染模式 "${mode}"，可选：${RENDER_MODES.join(' / ')}`);
        }

        const ext = mode === 'screenshot' ? 'png' : mode === 'html' ? 'html' : mode === 'svg' ? 'svg' : 'pdf';
        const defaultName = `${path.basename(file, path.extname(file))}-preview.${ext}`;
        const explicitOut = typeof params?.out === 'string' && params.out.trim() ? params.out.trim() : '';
        const sourceRelative = path.relative(this.workspaceRoot, absPath);
        const out = explicitOut || path.join(
            this.sessionScope.sessionDir,
            'tools', 'office', 'render', path.dirname(sourceRelative), defaultName,
        );
        const outAbs = explicitOut ? PathUtils.resolveWritePath(explicitOut, this.workspaceRoot) : path.resolve(out);
        await fs.mkdir(path.dirname(outAbs), { recursive: true });

        const args = ['view', file, mode, '-o', outAbs, '--json'];
        if (mode === 'screenshot') {
            if (params?.page) args.push('--page', String(params.page));
            if (params?.grid) args.push('--grid', String(params.grid));
            if (params?.range) args.push('--range', String(params.range));
            if (params?.width) args.push('--screenshot-width', String(params.width));
            if (params?.height) args.push('--screenshot-height', String(params.height));
        } else if (params?.page) {
            args.push('--page', String(params.page));
        }

        const result = await this.service.run(args, {
            cwd: this.workspaceRoot,
            signal,
            lockKey: absPath,
            timeoutMs: config.officeCli.renderTimeoutMs,
        });

        if (!result.ok) {
            const failure = formatOfficeCliFailure(result);
            const hint = mode === 'pdf' && /exporter/i.test(failure)
                ? '\nWord/PPT 导出 PDF 需要 OfficeCLI exporter 插件；Markdown/HTML 转 PDF 请按 `read_skill("md-to-pdf")`。'
                : '';
            throw new Error(failure + hint);
        }

        const stat = await fs.stat(outAbs).catch(() => null);
        const size = stat ? `${(stat.size / 1024).toFixed(1)}KB` : '未知大小';
        return this.clamp([
            `[ok] 已渲染 ${file} → ${out}（${mode}，${size}，${result.durationMs}ms）`,
            mode === 'screenshot' ? '提示：PNG 供用户/视觉模型复核；模型自检优先用 office_validate 与 office_read(mode=issues|annotated)。' : '',
        ].filter(Boolean).join('\n'));
    }

    private async validate(params: any, signal?: AbortSignal): Promise<string> {
        const file = assertOfficeFile(params?.file);
        const absPath = PathUtils.resolveReadPath(file, this.workspaceRoot);
        const includeIssues = params?.includeIssues !== false;
        const limit = Number.isFinite(params?.limit) ? Math.max(1, Math.floor(params.limit)) : 20;

        const schema = await this.service.run(['validate', file, '--json'], {
            cwd: this.workspaceRoot,
            signal,
            lockKey: absPath,
        });

        const lines: string[] = [];
        if (schema.ok) {
            const message = typeof schema.data === 'string' ? schema.data : 'schema 校验通过';
            lines.push(`[ok] ${file}：${message}`);
        } else {
            const failure = formatOfficeCliFailure(schema);
            lines.push(`[fail] ${file}：${failure}`);
            lines.push(...formatOfficeSchemaErrors(schema, limit));
        }
        for (const warning of schema.warnings ?? []) {
            lines.push(`⚠ ${warning}`);
        }

        if (includeIssues) {
            const issues = await this.service.run(['view', file, 'issues', '--json', '--limit', String(limit)], {
                cwd: this.workspaceRoot,
                signal,
                lockKey: absPath,
            });
            if (!issues.ok) {
                lines.push(`问题清单获取失败：${formatOfficeCliFailure(issues)}`);
            } else {
                const payload: any = issues.data;
                const list: any[] = Array.isArray(payload?.issues) ? payload.issues : [];
                const count = Number.isFinite(payload?.count) ? payload.count : list.length;
                lines.push(`问题 ${count} 项${count > list.length ? `（展示前 ${list.length} 项）` : ''}`);
                for (const item of list) {
                    const where = item?.path ? ` ${item.path}` : '';
                    const suggestion = item?.suggestion ? `｜建议：${item.suggestion}` : '';
                    lines.push(`- [${item?.severity ?? '?'}]${where} ${item?.message ?? ''}${suggestion}`);
                }
                for (const warning of issues.warnings ?? []) {
                    lines.push(`⚠ ${warning}`);
                }
            }
        }

        lines.push('判定：schema 通过且 issues 中无 error 级问题即可交付；有 error 先修再验。');
        return this.clamp(lines.join('\n'));
    }

    private async help(params: any, signal?: AbortSignal): Promise<string> {
        const skill = typeof params?.skill === 'string' ? params.skill.trim() : '';
        if (skill) {
            const result = await this.service.run(['load_skill', skill], {
                cwd: this.workspaceRoot,
                json: false,
                signal,
                timeoutMs: config.officeCli.timeoutMs,
            });
            if (!result.ok) throw new Error(formatOfficeCliFailure(result));
            return this.clamp(`[skill] officecli:${skill}\n\n${result.text ?? ''}`);
        }

        const args = ['help'];
        const format = typeof params?.format === 'string' ? params.format.trim().toLowerCase() : '';
        if (format) args.push(format);
        const verb = typeof params?.verb === 'string' ? params.verb.trim() : '';
        if (verb) args.push(verb);
        const element = typeof params?.element === 'string' ? params.element.trim() : '';
        if (element) args.push(element);

        const result = await this.service.run(args, {
            cwd: this.workspaceRoot,
            json: false,
            signal,
            timeoutMs: config.officeCli.timeoutMs,
        });
        if (!result.ok && !result.text) throw new Error(formatOfficeCliFailure(result));
        const header = `[help] officecli ${args.slice(1).join(' ') || '(总览)'}`
            + `（v${config.officeCli.version}）`;
        return this.clamp(`${header}\n${result.text ?? ''}`);
    }

    // --------------------------------------------------------------- helpers

    private async writeSessionTempFile(kind: 'merge' | 'batch', data: unknown): Promise<string> {
        const directory = path.join(this.sessionScope.sessionDir, 'tools', 'office', 'tmp');
        await fs.mkdir(directory, { recursive: true });
        const file = path.join(directory, `officecli-${kind}-${randomUUID()}.json`);
        await fs.writeFile(file, JSON.stringify(data), 'utf8');
        return file;
    }

    private warningsBlock(result: OfficeCliRunResult): string {
        const warnings = result.warnings ?? [];
        return warnings.length > 0 ? `⚠ ${warnings.join('\n⚠ ')}` : '';
    }

    private clamp(text: string): string {
        const max = config.officeCli.maxOutputChars;
        if (text.length <= max) return text;
        return `${text.slice(0, max)}\n...[已截断：输出 ${text.length} 字符超过 ${max} 上限。请用 mode=text 的 start/end/maxLines、mode=element 的 path、或 mode=issues 的 limit 缩小范围]`;
    }
}
