import type { LikeC4ExportFormat } from '@/likec4/LikeC4Export.js';
import type { ToolDefinition, ToolExecutionContext } from '@/services/ToolManager.js';
import {
    formatLikeC4Summary,
    likeC4ModelRelativePath,
    likeC4StatusOf,
    listLikeC4Templates,
    loadLikeC4Snapshot,
    writeLikeC4Model,
} from '@/likec4/LikeC4Assets.js';
import {
    LIKE4C4_RULES_SAMPLE,
    checkLikeC4Rules,
    formatLikeC4RuleReport,
    loadLikeC4Rules,
    normalizeLikeC4Rules,
    writeLikeC4Rules,
} from '@/likec4/LikeC4Rules.js';

function workspaceRoot(context?: ToolExecutionContext): string {
    const root = String(context?.workspaceRoot || '').trim();
    if (!root) throw new Error('LikeC4 工具需要工作区根目录');
    return root;
}

async function exportLikeC4Artifact(root: string, format: LikeC4ExportFormat, viewId?: string): Promise<Record<string, unknown>> {
    // 导出依赖 LikeC4 的完整 Node 工具链（bundle-require/esbuild）。主进程是 ESM bundle，
    // 静态导入会在应用启动阶段触发 LikeC4 初始化并抛 Dynamic require of "fs"。
    // 因此只在真正执行导出时加载；正常 Agent 调用落在 CJS agentWorker 中。
    const module = await import('@/likec4/LikeC4Export.js');
    const result = await module.exportLikeC4Views(root, format, viewId);
    return {
        ok: true,
        status: 'ok',
        format: result.format,
        exportDir: result.exportDir,
        durationMs: result.durationMs,
        files: result.files,
        text: module.formatLikeC4Export(result),
    };
}

/**
 * 请求打开实时预览窗口。
 *
 * 关键：工具执行上下文里**不一定有 emit**（workflow 的 tool 节点两条执行路径都不注入），
 * 此时预览根本不会弹。必须如实返回 false，不能谎报"已请求打开"，否则 Agent 以为图已可见、
 * 用户却看不到任何窗口，也没法自愈。
 */
function notifyPreview(context: ToolExecutionContext | undefined, root: string, modelPath: string): boolean {
    if (!context?.emit) return false;
    try {
        context.emit({
            type: 'annotation',
            method: 'likec4/preview',
            params: {
                root,
                path: modelPath,
                sessionId: context?.sessionId,
                source: 'agent-tool',
            },
        });
        return true;
    } catch (error) {
        console.warn('[LikeC4Tools] Failed to notify preview window:', error);
        return false;
    }
}

const PREVIEW_UNAVAILABLE_NOTE = '预览窗口：当前上下文（工作流 / 无 UI）不支持弹窗，请用 export_likec4_svg 或 export_likec4_png 产出图片，或回到对话界面打开预览。';

const modelContentDescription = `完整 LikeC4 DSL 源码。示例：
specification { element system }
model {
  system api "API"
  system db "Database"
  api -> db "SQL"
}
views {
  view index {
    title "System Context"
    include *
  }
}`;

interface SnapshotToolResultOptions {
    modelPath?: string;
    previewOpened?: boolean;
    root: string;
}

/** 把一次解析结果压成"结构化 + 可读文本"双形态：workflow 读 status，模型读 text。 */
function snapshotToolResult(snapshot: Awaited<ReturnType<typeof loadLikeC4Snapshot>>, options: SnapshotToolResultOptions): Record<string, unknown> {
    const status = likeC4StatusOf(snapshot);
    const previewNote = options.modelPath
        ? (options.previewOpened ? '预览窗口：已请求刷新。' : PREVIEW_UNAVAILABLE_NOTE)
        : '';
    const text = [
        options.modelPath || '',
        formatLikeC4Summary(snapshot),
        previewNote,
    ].filter(Boolean).join('\n');
    return {
        ok: status !== 'error',
        status,
        modelPath: options.modelPath,
        previewOpened: Boolean(options.previewOpened),
        views: snapshot.views.map((view: any) => ({ id: view.id, title: view.title || view.id })),
        errors: snapshot.errors.slice(0, 20),
        errorCount: snapshot.errors.length,
        cached: Boolean(snapshot.cached),
        elapsedMs: snapshot.elapsedMs,
        text,
    };
}

export class LikeC4Tools {
    static getDefinitions(): ToolDefinition[] {
        return [
            {
                name: 'create_likec4_model',
                description: '在工作区 .c4/ 下创建 LikeC4 模型并（在有 UI 的对话中）自动打开实时预览。文件已存在时拒绝覆盖；需要修改时调用 update_likec4_model。返回结构化 status/ok/errors，便于工作流按结果分支。适合系统上下文、容器、组件、部署与动态架构图。',
                parameters: {
                    type: 'object',
                    properties: {
                        name: { type: 'string', description: '模型名，只能是一个文件名（支持中文）；自动落到 .c4/<name>.c4' },
                        content: { type: 'string', description: modelContentDescription },
                    },
                    required: ['name', 'content'],
                },
                execute: async (args: { name: string; content: string }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const modelPath = await writeLikeC4Model(root, args.name, args.content, { overwrite: false });
                    const snapshot = await loadLikeC4Snapshot(root, { layout: false });
                    const previewOpened = notifyPreview(context, root, modelPath);
                    return snapshotToolResult(snapshot, { root, modelPath, previewOpened });
                },
            },
            {
                name: 'update_likec4_model',
                description: '更新工作区 .c4/ 下已有 LikeC4 模型（若不存在则创建），保存后刷新预览。修改局部时先 read_file，再写回完整 DSL。可选 expectedMtimeMs 做乐观锁，防止并行会话互相覆盖。返回结构化 status/ok/errors。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '模型名或 .c4 相对路径，如 order-system 或 .c4/order-system.c4' },
                        content: { type: 'string', description: '更新后的完整 LikeC4 DSL 源码' },
                        expectedMtimeMs: { type: 'number', description: '可选：读取时的文件 mtime（毫秒）。若期间被其它会话改过则报冲突而不是静默覆盖' },
                    },
                    required: ['path', 'content'],
                },
                execute: async (args: { path: string; content: string; expectedMtimeMs?: number }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const modelPath = await writeLikeC4Model(root, args.path, args.content, {
                        overwrite: true,
                        expectedMtimeMs: Number.isFinite(Number(args.expectedMtimeMs)) ? Number(args.expectedMtimeMs) : undefined,
                    });
                    const snapshot = await loadLikeC4Snapshot(root, { layout: false });
                    const previewOpened = notifyPreview(context, root, modelPath);
                    return snapshotToolResult(snapshot, { root, modelPath, previewOpened });
                },
            },
            {
                name: 'validate_likec4_model',
                description: '解析整个 .c4 工作区并检查语法、模型和视图布局（不做企业规范检查，规范用 check_likec4_rules）。返回结构化 status/ok/errors（含文件:行:列），创建/修改后应调用；工作流可据此在 status=error 时停止。',
                parameters: { type: 'object', properties: {}, required: [] },
                execute: async (_args: Record<string, never>, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    return snapshotToolResult(await loadLikeC4Snapshot(root, { layout: false }), { root });
                },
            },
            {
                name: 'check_likec4_rules',
                description: '按企业规范检查架构图（.c4/likec4.rules.json）：命名规范、必填描述/metadata、禁止的关系、子元素上限、必备视图等。可传 rules 直接校验不落盘；传 write=true 则把规则写入工作区供团队复用。返回结构化 status/ok/issues（含元素/视图定位与修法）。',
                parameters: {
                    type: 'object',
                    properties: {
                        rules: {
                            type: 'object',
                            description: '可选规则对象；省略时读取 .c4/likec4.rules.json。可用字段：allowedKinds/idPattern/requireDescription/requireMetadata/forbiddenRelations/maxChildren/requiredViews/requireViewTitle/requireTitle',
                        },
                        write: { type: 'boolean', description: '配合 rules 使用：把规则原子写入 .c4/likec4.rules.json（企业规范随工作区走版本控制）' },
                        maxIssues: { type: 'number', description: '最多返回多少条问题，默认 50' },
                    },
                    required: [],
                },
                execute: async (args: { rules?: Record<string, unknown>; write?: boolean; maxIssues?: number }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    let rulesFileWritten: string | undefined;
                    if (args.rules && typeof args.rules === 'object') {
                        const normalized = normalizeLikeC4Rules(args.rules);
                        if (args.write) {
                            rulesFileWritten = await writeLikeC4Rules(root, normalized);
                        }
                        const snapshot = await loadLikeC4Snapshot(root, { layout: false });
                        if (snapshot.missing) {
                            return {
                                ok: false,
                                status: 'missing',
                                rulesFile: rulesFileWritten,
                                text: '[likec4-rules] 尚无模型（.c4 目录为空），无法做规范检查；先 create_likec4_model。',
                            };
                        }
                        const report = checkLikeC4Rules(snapshot.modelData, normalized);
                        return {
                            ok: report.status !== 'error',
                            status: report.status,
                            rulesFile: rulesFileWritten,
                            rulesName: report.rulesName,
                            checked: report.checked,
                            errorCount: report.errorCount,
                            warningCount: report.warningCount,
                            issues: report.issues.slice(0, Math.max(1, Math.min(200, Number(args.maxIssues) || 50))),
                            text: (rulesFileWritten ? `规则已写入 ${rulesFileWritten}\n` : '') + formatLikeC4RuleReport(report),
                        };
                    }

                    const loaded = await loadLikeC4Rules(root);
                    const snapshot = await loadLikeC4Snapshot(root, { layout: false });
                    if (!loaded.rules) {
                        const report = {
                            status: 'no-rules' as const,
                            rulesFile: loaded.relativePath,
                            parseError: loaded.parseError,
                            checked: { elements: 0, relations: 0, views: 0 },
                            issues: [],
                            errorCount: 0,
                            warningCount: 0,
                        };
                        return {
                            ok: true,
                            status: 'no-rules',
                            rulesFile: loaded.relativePath,
                            parseError: loaded.parseError,
                            sample: LIKE4C4_RULES_SAMPLE,
                            text: formatLikeC4RuleReport({ ...report, rulesName: undefined }),
                        };
                    }
                    if (snapshot.missing) {
                        return {
                            ok: false,
                            status: 'missing',
                            rulesFile: loaded.relativePath,
                            text: '[likec4-rules] 尚无模型（.c4 目录为空），无法做规范检查；先 create_likec4_model。',
                        };
                    }
                    const report = checkLikeC4Rules(snapshot.modelData, loaded.rules);
                    return {
                        ok: report.status !== 'error',
                        status: report.status,
                        rulesFile: loaded.relativePath,
                        rulesName: report.rulesName,
                        checked: report.checked,
                        errorCount: report.errorCount,
                        warningCount: report.warningCount,
                        issues: report.issues.slice(0, Math.max(1, Math.min(200, Number(args.maxIssues) || 50))),
                        text: formatLikeC4RuleReport(report),
                    };
                },
            },
            {
                name: 'list_likec4_views',
                description: '列出工作区 .c4 模型中可渲染的视图（id、标题、源文件）。与 validate 不同：这里只列清单，不做校验。',
                parameters: { type: 'object', properties: {}, required: [] },
                execute: async (_args: Record<string, never>, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const snapshot = await loadLikeC4Snapshot(root, { layout: false });
                    const status = likeC4StatusOf(snapshot);
                    if (snapshot.missing) {
                        return { ok: false, status, views: [], text: '[likec4] 尚无模型：.c4 目录为空或不存在。' };
                    }
                    const views = snapshot.views.map((view: any) => ({
                        id: view.id,
                        title: view.title || view.id,
                        sourcePath: view.sourcePath,
                    }));
                    const text = [
                        `[likec4] ${views.length} 个视图`,
                        ...views.map((view) => `- ${view.id}: ${view.title}${view.sourcePath ? ` (${view.sourcePath})` : ''}`),
                    ].join('\n');
                    return { ok: true, status, views, text };
                },
            },
            {
                name: 'list_likec4_templates',
                description: '列出工作区 .c4/templates 下的企业样例图（模板）：名称、路径、体积与首行“用途”注释。写模型前先看模板，按企业既有结构生成；模板原文用 read_file 读取。',
                parameters: { type: 'object', properties: {}, required: [] },
                execute: async (_args: Record<string, never>, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const templates = await listLikeC4Templates(root);
                    if (templates.length === 0) {
                        return {
                            ok: true,
                            status: 'ok',
                            templates: [],
                            text: '工作区没有企业样例图（.c4/templates/*.c4）。可让规范负责人把样例图放进去，Agent 会按它对齐结构。',
                        };
                    }
                    const text = [
                        `[likec4] ${templates.length} 个样例图`,
                        ...templates.map((item) => `- ${item.name} (${item.relativePath}, ${item.bytes} bytes)${item.hint ? ` 用途: ${item.hint}` : ''}`),
                        '提示：用 read_file 读取模板原文，再按同样的 kind 分层与 metadata 约定生成新模型。',
                    ].join('\n');
                    return { ok: true, status: 'ok', templates, text };
                },
            },
            {
                name: 'export_likec4_svg',
                description: '将当前工作区 .c4 中的 LikeC4 视图导出为 SVG。默认导出全部视图；可用 viewId 只导出一个视图。产物保存到工作区 likec4-exports/svg/（不在被监听的 .c4 内），内容未变会跳过重写。',
                parameters: {
                    type: 'object',
                    properties: {
                        viewId: { type: 'string', description: '可选视图 id；省略时导出全部视图' },
                    },
                    required: [],
                },
                execute: async (args: { viewId?: string }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    return await exportLikeC4Artifact(root, 'svg', args.viewId);
                },
            },
            {
                name: 'export_likec4_png',
                description: '将当前工作区 .c4 中的 LikeC4 视图导出为 2 倍清晰度 PNG（无需 Chromium）。产物保存到 likec4-exports/png/。超大视图（单边 >8000px 或 >40MP）会明确报错，建议改用 SVG。',
                parameters: {
                    type: 'object',
                    properties: {
                        viewId: { type: 'string', description: '可选视图 id；省略时导出全部视图' },
                    },
                    required: [],
                },
                execute: async (args: { viewId?: string }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    return await exportLikeC4Artifact(root, 'png', args.viewId);
                },
            },
            {
                name: 'open_likec4_preview',
                description: '打开或聚焦当前工作区的 LikeC4 实时预览窗口（需要 UI 上下文；工作流内不可用，会如实告知并返回 status=unavailable）。窗口由用户手动关闭，后续修改会自动刷新。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '可选模型名；仅用于标题/定位，默认展示全部视图' },
                    },
                    required: [],
                },
                execute: async (args: { path?: string }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const modelPath = likeC4ModelRelativePath(args.path || 'index');
                    const previewOpened = notifyPreview(context, root, modelPath);
                    if (!previewOpened) {
                        return {
                            ok: false,
                            status: 'unavailable',
                            previewOpened: false,
                            text: `[likec4] 当前上下文无法打开预览窗口（工作流 / 无 UI）。模型位于 ${root}/.c4，可用 export_likec4_svg 或 export_likec4_png 产出图片，或在对话界面重新发起。`,
                        };
                    }
                    return {
                        ok: true,
                        status: 'ok',
                        previewOpened: true,
                        text: `[likec4] 已请求打开实时预览窗口（${root}/.c4）`,
                    };
                },
            },
        ];
    }
}