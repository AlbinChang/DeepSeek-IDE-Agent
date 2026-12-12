/**
 * 企业架构图约束（`.c4/likec4.rules.json`）。
 *
 * 背景：LikeC4 自带校验只保证 DSL 语法与引用完整，企业规范（命名、必填描述、owner 归属、
 * 允许的层级与关系、必备视图）不在其能力范围内。这里用一份**可版本控制**的 JSON 规则，
 * 对解析后的模型结构做静态检查，输出可定位到元素/视图的问题与修法。
 *
 * 设计取舍：
 * - 规则缺失/非法一律降级为告警或"无规则"，绝不阻断画图（企业规则是加成，不是门槛）；
 * - 每条规则独立可选，未声明就不检查，避免默认规则误伤；
 * - 检查基于 `layoutedModel().$data`（elements/relations/views），不解析 DSL 文本。
 */
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

import { LIKEC4_RULES_FILE } from '@/likec4/LikeC4Assets.js';
import { PathUtils } from '@/utils/PathUtils.js';

const MAX_RULES_BYTES = 256 * 1024;

export type RuleSeverity = 'error' | 'warning';

export interface ForbiddenRelationRule {
    from?: string;
    to?: string;
    reason?: string;
}

export interface RequiredViewRule {
    /** 视图 id 的正则 */
    idPattern: string;
    minCount?: number;
    description?: string;
}

export interface LikeC4RulesFile {
    version?: number;
    /** 规则集名称（企业规范名，展示用） */
    name?: string;
    /** 只允许这些元素 kind */
    allowedKinds?: string[];
    /** 元素 id 正则（可限定只对某些 kind 生效） */
    idPattern?: string;
    idPatternKinds?: string[];
    /** 这些 kind 必须有 description */
    requireDescription?: string[];
    /** kind → 必须存在的 metadata 键 */
    requireMetadata?: Record<string, string[]>;
    /** 禁止的关系（按元素 kind 判定） */
    forbiddenRelations?: ForbiddenRelationRule[];
    /** 某种 kind 的子元素数量上限（子元素按 id 的 `.` 层级推断） */
    maxChildren?: Record<string, number>;
    /** 必须具备的视图（质量门：没有上下文图不算合格交付） */
    requiredViews?: RequiredViewRule[];
    /** 视图必须有 title */
    requireViewTitle?: boolean;
    /** 元素必须有 title（不允许只写 id） */
    requireTitle?: boolean;
}

export interface LikeC4RuleIssue {
    rule: string;
    severity: RuleSeverity;
    message: string;
    /** 元素 id（元素类问题） */
    element?: string;
    /** 视图 id（视图类问题） */
    view?: string;
    /** 视图的源文件（视图对象自带 sourcePath） */
    file?: string;
    /** 建议的修法 */
    fix?: string;
}

export interface LikeC4RuleReport {
    status: 'ok' | 'error' | 'no-rules';
    rulesFile: string;
    rulesName?: string;
    parseError?: string;
    checked: { elements: number; relations: number; views: number };
    issues: LikeC4RuleIssue[];
    errorCount: number;
    warningCount: number;
    /** 规则文件缺失时，给 Agent 一份可直接照抄的骨架 */
    sample?: string;
}

/** 规则骨架：文件不存在时返回，帮助 Agent/用户快速起草企业规范。 */
export const LIKE4C4_RULES_SAMPLE: LikeC4RulesFile = {
    version: 1,
    name: '企业架构图规范',
    allowedKinds: ['actor', 'system', 'container', 'component', 'database'],
    idPattern: '^[a-z][a-z0-9-]*(\\.[a-z0-9-]+)*$',
    requireDescription: ['system', 'container', 'component'],
    requireMetadata: { system: ['owner'] },
    forbiddenRelations: [{ from: 'component', to: 'actor', reason: '组件不应直接依赖外部角色' }],
    maxChildren: { system: 12 },
    requiredViews: [{ idPattern: '^.+(ctx|context|index)$', minCount: 1, description: '至少一张系统上下文图' }],
    requireViewTitle: true,
    requireTitle: true,
};

function asStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const list = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
    return list.length ? list : undefined;
}

/** 归一化：只保留认识的键并纠正类型，避免企业手写 JSON 的小毛病让整份规则失效。 */
export function normalizeLikeC4Rules(input: unknown): LikeC4RulesFile {
    const raw = (input && typeof input === 'object') ? input as Record<string, unknown> : {};
    const rules: LikeC4RulesFile = {};
    if (typeof raw.name === 'string' && raw.name.trim()) rules.name = raw.name.trim();
    if (typeof raw.version === 'number') rules.version = raw.version;
    const allowedKinds = asStringArray(raw.allowedKinds);
    if (allowedKinds) rules.allowedKinds = allowedKinds;
    if (typeof raw.idPattern === 'string' && raw.idPattern.trim()) rules.idPattern = raw.idPattern.trim();
    const idPatternKinds = asStringArray(raw.idPatternKinds);
    if (idPatternKinds) rules.idPatternKinds = idPatternKinds;
    const requireDescription = asStringArray(raw.requireDescription);
    if (requireDescription) rules.requireDescription = requireDescription;

    if (raw.requireMetadata && typeof raw.requireMetadata === 'object') {
        const table: Record<string, string[]> = {};
        for (const [kind, keys] of Object.entries(raw.requireMetadata as Record<string, unknown>)) {
            const list = asStringArray(keys);
            if (list) table[kind] = list;
        }
        if (Object.keys(table).length) rules.requireMetadata = table;
    }

    if (Array.isArray(raw.forbiddenRelations)) {
        const list = raw.forbiddenRelations
            .filter((item) => item && typeof item === 'object')
            .map((item) => {
                const entry = item as Record<string, unknown>;
                return {
                    ...(typeof entry.from === 'string' ? { from: entry.from } : {}),
                    ...(typeof entry.to === 'string' ? { to: entry.to } : {}),
                    ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
                };
            })
            .filter((item) => item.from || item.to);
        if (list.length) rules.forbiddenRelations = list;
    }

    if (raw.maxChildren && typeof raw.maxChildren === 'object') {
        const table: Record<string, number> = {};
        for (const [kind, limit] of Object.entries(raw.maxChildren as Record<string, unknown>)) {
            const value = Number(limit);
            if (Number.isFinite(value) && value > 0) table[kind] = Math.floor(value);
        }
        if (Object.keys(table).length) rules.maxChildren = table;
    }

    if (Array.isArray(raw.requiredViews)) {
        const list = raw.requiredViews
            .filter((item) => item && typeof item === 'object' && typeof (item as any).idPattern === 'string')
            .map((item) => {
                const entry = item as Record<string, unknown>;
                return {
                    idPattern: String(entry.idPattern),
                    ...(Number.isFinite(Number(entry.minCount)) ? { minCount: Math.max(1, Math.floor(Number(entry.minCount))) } : {}),
                    ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
                };
            });
        if (list.length) rules.requiredViews = list;
    }

    if (raw.requireViewTitle === true) rules.requireViewTitle = true;
    if (raw.requireTitle === true) rules.requireTitle = true;
    return rules;
}

export async function loadLikeC4Rules(root: string): Promise<{ rules: LikeC4RulesFile | null; relativePath: string; parseError?: string }> {
    let raw: string | null = null;
    try {
        raw = await fs.readFile(PathUtils.resolveReadPath(LIKEC4_RULES_FILE, root), 'utf8');
    } catch {
        raw = null;
    }
    if (raw == null) return { rules: null, relativePath: LIKEC4_RULES_FILE };
    try {
        return { rules: normalizeLikeC4Rules(JSON.parse(raw)), relativePath: LIKEC4_RULES_FILE };
    } catch (error) {
        return { rules: null, relativePath: LIKEC4_RULES_FILE, parseError: (error as Error).message };
    }
}

/** 原子写规则文件（企业规则随工作区走版本控制，便于团队共享与 review）。 */
export async function writeLikeC4Rules(root: string, rules: LikeC4RulesFile): Promise<string> {
    const serialized = `${JSON.stringify(rules, null, 2)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > MAX_RULES_BYTES) throw new Error('规则文件超过 256KB 限制');
    const absolute = PathUtils.resolveWritePath(LIKEC4_RULES_FILE, root);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    const temp = path.join(path.dirname(absolute), `.likec4.rules.${process.pid}-${randomUUID()}.tmp`);
    try {
        await fs.writeFile(temp, serialized, 'utf8');
        await fs.rename(temp, absolute);
    } finally {
        await fs.rm(temp, { force: true }).catch(() => undefined);
    }
    return LIKEC4_RULES_FILE;
}

// ─── 检查实现 ─────────────────────────────────────────────

function descriptionText(element: any): string {
    const value = element?.description;
    if (typeof value === 'string') return value.trim();
    if (value && typeof value === 'object') {
        if (typeof value.txt === 'string') return value.txt.trim();
        if (typeof value.markdown === 'string') return value.markdown.trim();
    }
    return '';
}

function safeRegex(pattern: string): RegExp | null {
    try {
        return new RegExp(pattern);
    } catch {
        return null;
    }
}

function endpointModel(endpoint: any): string {
    if (!endpoint) return '';
    if (typeof endpoint === 'string') return endpoint;
    if (typeof endpoint.model === 'string') return endpoint.model;
    if (typeof endpoint.id === 'string') return endpoint.id;
    return '';
}

/**
 * 对解析后的模型结构执行规则检查。
 * 所有规则独立生效，任何一条不满足只产生 issue，不抛异常。
 */
export function checkLikeC4Rules(modelData: any, rules: LikeC4RulesFile): LikeC4RuleReport {
    const pick = (value: any): any[] => (Array.isArray(value) ? value : Object.values(value || {}));
    const elements = pick(modelData?.elements);
    const relations = pick(modelData?.relations);
    const views = pick(modelData?.views);
    const issues: LikeC4RuleIssue[] = [];

    const elementById = new Map<string, any>();
    for (const element of elements) {
        if (element && typeof element.id === 'string') elementById.set(element.id, element);
    }
    const kindOf = (id: string): string | undefined => elementById.get(id)?.kind;

    // 1) 允许的 kind
    if (rules.allowedKinds) {
        const allowed = new Set(rules.allowedKinds);
        for (const element of elements) {
            const kind = String(element?.kind || '');
            if (!kind || allowed.has(kind)) continue;
            issues.push({
                rule: 'allowed-kinds',
                severity: 'error',
                element: element.id,
                message: `元素 ${element.id} 的 kind "${kind}" 不在企业允许列表内（${[...allowed].join(', ')}）`,
                fix: `把 kind 改为允许值之一，或在 specification 中把 ${kind} 声明为受控类型并让规范负责人确认`,
            });
        }
    }

    // 2) id 命名规范
    if (rules.idPattern) {
        const regex = safeRegex(rules.idPattern);
        if (!regex) {
            issues.push({
                rule: 'id-pattern',
                severity: 'warning',
                message: `规则 idPattern 不是合法正则，已跳过：${rules.idPattern}`,
                fix: '检查 .c4/likec4.rules.json 的 idPattern（常见错误：漏转义反斜杠）',
            });
        } else {
            const scoped = rules.idPatternKinds ? new Set(rules.idPatternKinds) : null;
            for (const element of elements) {
                const id = String(element?.id || '');
                const kind = String(element?.kind || '');
                if (!id || (scoped && !scoped.has(kind))) continue;
                if (regex.test(id)) continue;
                issues.push({
                    rule: 'id-pattern',
                    severity: 'error',
                    element: id,
                    message: `元素 id "${id}" 不符合命名规范 ${rules.idPattern}`,
                    fix: '按规范改成小写、点号分层（如 order-system.payment-gateway），并同步修改引用它的关系与视图',
                });
            }
        }
    }

    // 3) 必填描述
    if (rules.requireDescription) {
        const required = new Set(rules.requireDescription);
        for (const element of elements) {
            if (!required.has(String(element?.kind || ''))) continue;
            if (descriptionText(element)) continue;
            issues.push({
                rule: 'require-description',
                severity: 'error',
                element: element.id,
                message: `${element.kind} ${element.id} 缺少 description`,
                fix: `在元素块内补上 description "…"（写清职责与边界，一句即可）`,
            });
        }
    }

    // 4) 必填 metadata
    if (rules.requireMetadata) {
        for (const [kind, keys] of Object.entries(rules.requireMetadata)) {
            for (const element of elements) {
                if (String(element?.kind || '') !== kind) continue;
                const metadata = (element?.metadata && typeof element.metadata === 'object') ? element.metadata : {};
                for (const key of keys) {
                    const value = (metadata as Record<string, unknown>)[key];
                    if (typeof value === 'string' && value.trim()) continue;
                    if (value != null && typeof value !== 'string') continue;
                    issues.push({
                        rule: 'require-metadata',
                        severity: 'error',
                        element: element.id,
                        message: `${kind} ${element.id} 缺少 metadata.${key}`,
                        fix: `在元素块内补 metadata { ${key} "…" }（企业规范要求可追责到团队/负责人）`,
                    });
                }
            }
        }
    }

    // 5) 禁止的关系
    if (rules.forbiddenRelations) {
        for (const relation of relations) {
            const fromId = endpointModel(relation?.source);
            const toId = endpointModel(relation?.target);
            const fromKind = kindOf(fromId) || String(relation?.source?.kind || '');
            const toKind = kindOf(toId) || String(relation?.target?.kind || '');
            for (const rule of rules.forbiddenRelations) {
                if (rule.from && rule.from !== fromKind) continue;
                if (rule.to && rule.to !== toKind) continue;
                issues.push({
                    rule: 'forbidden-relations',
                    severity: 'error',
                    element: fromId,
                    message: `不允许的关系：${fromKind || '?'} ${fromId} → ${toKind || '?'} ${toId}`
                        + (relation?.title ? `（"${relation.title}"）` : '')
                        + (rule.reason ? `；原因：${rule.reason}` : ''),
                    fix: '删除该关系，或改为通过允许的中间层（如 gateway/service）连接；若确属例外需在规则里显式放行',
                });
            }
        }
    }

    // 6) 子元素数量上限（子元素按 id 的点号层级推断）
    if (rules.maxChildren) {
        const children = new Map<string, string[]>();
        for (const element of elements) {
            const id = String(element?.id || '');
            if (!id.includes('.')) continue;
            const parentId = id.slice(0, id.lastIndexOf('.'));
            const list = children.get(parentId) || [];
            list.push(id);
            children.set(parentId, list);
        }
        for (const [parentId, list] of children) {
            const parent = elementById.get(parentId);
            const kind = String(parent?.kind || '');
            const limit = rules.maxChildren[kind];
            if (!limit || list.length <= limit) continue;
            issues.push({
                rule: 'max-children',
                severity: 'warning',
                element: parentId,
                message: `${kind} ${parentId} 下挂了 ${list.length} 个子元素，超过上限 ${limit}`,
                fix: '把子元素按职责拆成两个上层容器，或用 detail 视图分组展示（画图可读性优先）',
            });
        }
    }

    // 7) 必备视图
    if (rules.requiredViews) {
        for (const rule of rules.requiredViews) {
            const regex = safeRegex(rule.idPattern);
            if (!regex) {
                issues.push({
                    rule: 'required-views',
                    severity: 'warning',
                    message: `requiredViews.idPattern 不是合法正则，已跳过：${rule.idPattern}`,
                    fix: '修正 .c4/likec4.rules.json 中的正则',
                });
                continue;
            }
            const matched = views.filter((view) => regex.test(String(view?.id || '')));
            const minCount = rule.minCount ?? 1;
            if (matched.length >= minCount) continue;
            issues.push({
                rule: 'required-views',
                severity: 'error',
                message: `缺少必备视图：id 匹配 ${rule.idPattern} 的视图只有 ${matched.length} 个（要求 ≥${minCount}）`
                    + (rule.description ? `；规范说明：${rule.description}` : ''),
                fix: `在 views 块新增视图，例如 view system-context { title "系统上下文" include * }`,
            });
        }
    }

    // 8) 视图标题
    if (rules.requireViewTitle) {
        for (const view of views) {
            const title = String(view?.title || '').trim();
            if (title && title !== String(view?.id || '')) continue;
            issues.push({
                rule: 'require-view-title',
                severity: 'warning',
                view: view?.id,
                file: view?.sourcePath,
                message: `视图 ${view?.id} 缺少可读标题`,
                fix: `给视图补 title "系统上下文" 之类的业务标题，便于评审与非技术同事阅读`,
            });
        }
    }

    // 9) 元素标题
    if (rules.requireTitle) {
        for (const element of elements) {
            const title = String(element?.title || '').trim();
            if (title) continue;
            issues.push({
                rule: 'require-title',
                severity: 'warning',
                element: element?.id,
                message: `元素 ${element?.id} 没有 title，图中只能看到 id`,
                fix: '补 "中文业务名" 形式的 title（如 system shop "交易商城"）',
            });
        }
    }

    const errorCount = issues.filter((issue) => issue.severity === 'error').length;
    const warningCount = issues.length - errorCount;
    return {
        status: errorCount > 0 ? 'error' : 'ok',
        rulesFile: LIKEC4_RULES_FILE,
        rulesName: rules.name,
        checked: { elements: elements.length, relations: relations.length, views: views.length },
        issues,
        errorCount,
        warningCount,
    };
}

export function formatLikeC4RuleReport(report: LikeC4RuleReport, maxIssues = 20): string {
    if (report.parseError) {
        return `[likec4-rules] 规则文件解析失败（${report.rulesFile}）：${report.parseError}\n修正 JSON 后重试；也可先用 check_likec4_rules({write:true, rules:{…}}) 重新生成。`;
    }
    if (report.status === 'no-rules') {
        return [
            `[likec4-rules] 尚未配置企业规则（${report.rulesFile} 不存在），本次跳过规范检查。`,
            '可用 check_likec4_rules({ write: true, rules: {...} }) 落盘一份规范，骨架示例：',
            JSON.stringify(LIKE4C4_RULES_SAMPLE, null, 2),
        ].join('\n');
    }
    const header = `[likec4-rules] ${report.status.toUpperCase()} | ${report.rulesName || '未命名规则集'} | elements=${report.checked.elements} relations=${report.checked.relations} views=${report.checked.views} | errors=${report.errorCount} warnings=${report.warningCount}`;
    if (report.issues.length === 0) return `${header}\n符合企业规范。`;
    const shown = report.issues.slice(0, maxIssues);
    const lines = [header];
    shown.forEach((issue, index) => {
        const where = [issue.element ? `element=${issue.element}` : '', issue.view ? `view=${issue.view}` : '', issue.file ? `file=${issue.file}` : '']
            .filter(Boolean).join(' ');
        lines.push(`${index + 1}. [${issue.severity}] ${issue.rule}${where ? ` ${where}` : ''}`);
        lines.push(`   ${issue.message}`);
        if (issue.fix) lines.push(`   fix: ${issue.fix}`);
    });
    if (report.issues.length > shown.length) {
        lines.push(`… 还有 ${report.issues.length - shown.length} 条未显示（先修 error，再处理 warning）`);
    }
    return lines.join('\n');
}