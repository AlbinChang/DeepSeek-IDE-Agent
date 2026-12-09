import type { LikeC4ExportFormat } from '@/likec4/LikeC4Export.js';
import type { ToolDefinition, ToolExecutionContext } from '@/services/ToolManager.js';
import {
    formatLikeC4Summary,
    likeC4ModelRelativePath,
    loadLikeC4Snapshot,
    writeLikeC4Model,
} from '@/likec4/LikeC4Assets.js';

function workspaceRoot(context?: ToolExecutionContext): string {
    const root = String(context?.workspaceRoot || '').trim();
    if (!root) throw new Error('LikeC4 工具需要工作区根目录');
    return root;
}

async function exportLikeC4Artifact(root: string, format: LikeC4ExportFormat, viewId?: string): Promise<string> {
    // 导出依赖 LikeC4 的完整 Node 工具链（bundle-require/esbuild）。主进程是 ESM bundle，
    // 静态导入会在应用启动阶段触发 LikeC4 初始化并抛 Dynamic require of "fs"。
    // 因此只在真正执行导出时加载；正常 Agent 调用落在 CJS agentWorker 中。
    const module = await import('@/likec4/LikeC4Export.js');
    return module.formatLikeC4Export(await module.exportLikeC4Views(root, format, viewId));
}

function notifyPreview(context: ToolExecutionContext | undefined, root: string, modelPath: string): void {
    try {
        context?.emit?.({
            type: 'annotation',
            method: 'likec4/preview',
            params: {
                root,
                path: modelPath,
                sessionId: context?.sessionId,
                source: 'agent-tool',
            },
        });
    } catch (error) {
        console.warn('[LikeC4Tools] Failed to notify preview window:', error);
    }
}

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

export class LikeC4Tools {
    static getDefinitions(): ToolDefinition[] {
        return [
            {
                name: 'create_likec4_model',
                description: '在工作区 .c4/ 下创建 LikeC4 模型并自动打开实时预览窗口。文件已存在时拒绝覆盖；需要修改时调用 update_likec4_model。适合系统上下文、容器、组件、部署与动态架构图。',
                parameters: {
                    type: 'object',
                    properties: {
                        name: { type: 'string', description: '模型名，只能是一个文件名；自动落到 .c4/<name>.c4' },
                        content: { type: 'string', description: modelContentDescription },
                    },
                    required: ['name', 'content'],
                },
                execute: async (args: { name: string; content: string }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const modelPath = await writeLikeC4Model(root, args.name, args.content, { overwrite: false });
                    const snapshot = await loadLikeC4Snapshot(root);
                    notifyPreview(context, root, modelPath);
                    return `${modelPath}\n${formatLikeC4Summary(snapshot)}`;
                },
            },
            {
                name: 'update_likec4_model',
                description: '更新工作区 .c4/ 下已有 LikeC4 模型（若不存在则创建），保存后刷新实时预览。修改局部时先 read_file，再写回完整 DSL。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '模型名或 .c4 相对路径，如 order-system 或 .c4/order-system.c4' },
                        content: { type: 'string', description: '更新后的完整 LikeC4 DSL 源码' },
                    },
                    required: ['path', 'content'],
                },
                execute: async (args: { path: string; content: string }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const modelPath = await writeLikeC4Model(root, args.path, args.content, { overwrite: true });
                    const snapshot = await loadLikeC4Snapshot(root);
                    notifyPreview(context, root, modelPath);
                    return `${modelPath}\n${formatLikeC4Summary(snapshot)}`;
                },
            },
            {
                name: 'validate_likec4_model',
                description: '解析整个 .c4 工作区并检查语法、模型和视图布局，返回错误与视图列表；创建/修改后应调用。',
                parameters: { type: 'object', properties: {}, required: [] },
                execute: async (_args: Record<string, never>, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const snapshot = await loadLikeC4Snapshot(root);
                    return formatLikeC4Summary(snapshot);
                },
            },
            {
                name: 'list_likec4_views',
                description: '列出工作区 .c4 资产中可渲染的 LikeC4 视图 id、标题和当前解析错误。',
                parameters: { type: 'object', properties: {}, required: [] },
                execute: async (_args: Record<string, never>, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    const snapshot = await loadLikeC4Snapshot(root);
                    return formatLikeC4Summary(snapshot);
                },
            },
            {
                name: 'export_likec4_svg',
                description: '将当前工作区 .c4 中的 LikeC4 视图导出为 SVG。默认导出全部视图；可用 viewId 只导出一个视图。产物固定保存到 .c4/exports/svg/，重复导出会更新同名文件。',
                parameters: {
                    type: 'object',
                    properties: {
                        viewId: { type: 'string', description: '可选视图 id；省略时导出全部视图' },
                    },
                    required: [],
                },
                execute: async (args: { viewId?: string }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    return exportLikeC4Artifact(root, 'svg', args.viewId);
                },
            },
            {
                name: 'export_likec4_png',
                description: '将当前工作区 .c4 中的 LikeC4 视图导出为 2 倍清晰度 PNG。默认导出全部视图；可用 viewId 只导出一个视图。产物固定保存到 .c4/exports/png/，无需 Chromium。',
                parameters: {
                    type: 'object',
                    properties: {
                        viewId: { type: 'string', description: '可选视图 id；省略时导出全部视图' },
                    },
                    required: [],
                },
                execute: async (args: { viewId?: string }, context?: ToolExecutionContext) => {
                    const root = workspaceRoot(context);
                    return exportLikeC4Artifact(root, 'png', args.viewId);
                },
            },
            {
                name: 'open_likec4_preview',
                description: '打开或聚焦当前工作区的 LikeC4 实时预览窗口。窗口由用户手动关闭，后续修改会自动刷新。',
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
                    notifyPreview(context, root, modelPath);
                    return `[likec4] 已请求打开实时预览窗口（${root}/.c4）`;
                },
            },
        ];
    }
}
