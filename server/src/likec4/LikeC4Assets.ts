import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

import { PathUtils } from '@/utils/PathUtils.js';

export const LIKEC4_DIRECTORY = '.c4';
const MAX_MODEL_BYTES = 1024 * 1024;

export interface LikeC4ErrorInfo {
    message: string;
    line?: number;
    sourceFsPath?: string;
}

export interface LikeC4Snapshot {
    root: string;
    updatedAt: number;
    views: any[];
    /** 可序列化的 LayoutedLikeC4ModelData，renderer 用它重建 LikeC4ModelProvider。 */
    modelData?: any;
    errors: LikeC4ErrorInfo[];
}

/** LikeC4 资产统一限定为 .c4 顶层的一个模型文件，避免路径逃逸和资产散落。 */
export function likeC4ModelRelativePath(input: string): string {
    const raw = String(input || '').trim().replace(/\\/g, '/')
        .replace(/^\.c4\//, '')
        .replace(/\.c4$/i, '');
    if (!raw || raw.includes('/') || raw.includes('..')) {
        throw new Error('LikeC4 模型名只能包含文件名，不能包含目录或 ..');
    }
    const base = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
    if (!base) throw new Error('LikeC4 模型名不能为空');
    return `${LIKEC4_DIRECTORY}/${base}.c4`;
}

export function likeC4Directory(root: string): string {
    return path.resolve(root, LIKEC4_DIRECTORY);
}

export function resolveLikeC4ReadPath(root: string, name: string): string {
    const relative = likeC4ModelRelativePath(name);
    return PathUtils.resolveReadPath(relative, root);
}

export function resolveLikeC4WritePath(root: string, name: string): string {
    const relative = likeC4ModelRelativePath(name);
    return PathUtils.resolveWritePath(relative, root);
}

export async function ensureLikeC4Directory(root: string): Promise<void> {
    await fs.mkdir(likeC4Directory(root), { recursive: true });
}

export async function readLikeC4Model(root: string, name: string): Promise<string> {
    return fs.readFile(resolveLikeC4ReadPath(root, name), 'utf8');
}

export async function writeLikeC4Model(
    root: string,
    name: string,
    content: string,
    options: { overwrite: boolean },
): Promise<string> {
    if (typeof content !== 'string' || !content.trim()) throw new Error('LikeC4 模型内容不能为空');
    if (Buffer.byteLength(content, 'utf8') > MAX_MODEL_BYTES) throw new Error('LikeC4 模型超过 1MiB 限制');
    const absolute = resolveLikeC4WritePath(root, name);
    const exists = await fs.access(absolute).then(() => true).catch(() => false);
    if (exists && !options.overwrite) throw new Error(`LikeC4 模型已存在，请使用 update_likec4_model: ${absolute}`);
    // update 允许第一次创建，便于 Agent 以幂等方式保存资产。
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    const temp = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${process.pid}-${randomUUID()}.tmp`);
    try {
        await fs.writeFile(temp, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
        await fs.rename(temp, absolute);
    } finally {
        await fs.rm(temp, { force: true }).catch(() => undefined);
    }
    return likeC4ModelRelativePath(name);
}

/** 在调用方/独立 worker 中解析 LikeC4 工作区并生成布局视图。 */
export async function loadLikeC4Snapshot(root: string): Promise<LikeC4Snapshot> {
    const directory = likeC4Directory(root);
    await fs.mkdir(directory, { recursive: true });
    const { LikeC4 } = await import('likec4');
    const instance = await LikeC4.fromWorkspace(directory, { logger: false });
    try {
        const errors: LikeC4ErrorInfo[] = [];
        let views: any[] = [];
        let modelData: any;
        try {
            const model = await instance.layoutedModel();
            modelData = model.$data;
            views = Object.values(modelData.views || {});
        } catch (error: any) {
            errors.push({ message: error?.message || String(error) });
        }
        for (const error of instance.getErrors()) {
            errors.push({
                message: error.message,
                line: error.line,
                sourceFsPath: error.sourceFsPath,
            });
        }
        return { root, updatedAt: Date.now(), views, modelData, errors };
    } finally {
        await instance.dispose();
    }
}

export function formatLikeC4Summary(snapshot: LikeC4Snapshot): string {
    const lines = [
        `[likec4] ${snapshot.views.length} view(s), ${snapshot.errors.length} error(s)`,
        ...snapshot.views.map((view: any) => `- ${view.id}: ${view.title || view.id}`),
    ];
    if (snapshot.errors.length > 0) {
        lines.push(...snapshot.errors.map((error) =>
            `ERROR ${error.sourceFsPath || ''}${error.line ? `:${error.line}` : ''} ${error.message}`));
    }
    return lines.join('\n');
}
