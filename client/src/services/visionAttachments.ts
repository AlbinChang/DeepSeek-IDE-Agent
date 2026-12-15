/**
 * 视觉理解模式（Vision Mode）前端附件辅助。
 *
 * 职责边界：
 * - 只负责「剪贴板图片 → 字节 → 主进程暂存（staging）」这一段的纯前端逻辑；
 * - 不持有 base64、不做图片转换（转换在独立 worker，见 server/src/image/）；
 * - 默认模式下所有函数都不会被调用，不改变既有输入/发送行为。
 */
import { electronBridge } from './electron-bridge';
import type { VisionAttachment } from './electron-bridge';
export type { VisionAttachment } from './electron-bridge';
/** localStorage key：仅 '1' 代表开启，其余（含缺失）一律视为关闭。 */
export const VISION_STORAGE_KEY = 'vision_enabled';
export const readVisionEnabled = (): boolean => { try {
        return typeof window !== 'undefined' && window.localStorage.getItem(VISION_STORAGE_KEY) === '1';
    } catch { return false;
    }
};
export const writeVisionEnabled = (enabled: boolean): void => { try {
        window.localStorage.setItem(VISION_STORAGE_KEY, enabled ? '1' : '0');
    }
    catch { /* localStorage 不可用时仅影响本次会话内的开关状态 */ }
};
/** 发送链路只传引用，不回传字节/base64。 */
export interface VisionAttachmentRef {
    attachmentId: string;
    name: string;
    size?: number;
}
export const toAttachmentRefs = (attachments: VisionAttachment[]): VisionAttachmentRef[] => attachments.map(attachment => ({ attachmentId: attachment.attachmentId, name: attachment.name, size: attachment.size }));
/** 指令历史只保存可复用附件的元数据，绝不保存 base64、字节或 Blob URL。 */
export interface InstructHistoryEntry {
    content: string;
    imageAttachments?: VisionAttachmentRef[];
}
export const normalizeInstructHistory = (value: unknown): InstructHistoryEntry[] => { if (!Array.isArray(value))
        return [];
    const entries: InstructHistoryEntry[] = [];
    for (const item of value) { if (typeof item === 'string') { entries.push({ content: item });
            continue;
        }
        if (!item || typeof item !== 'object' || typeof item.content !== 'string')
            continue;
        const rawAttachments = Array.isArray(item.imageAttachments) ? item.imageAttachments : [];
        const imageAttachments = rawAttachments.flatMap((attachment: unknown): VisionAttachmentRef[] => {
            if (!attachment || typeof attachment !== 'object')
                return [];
            const attachmentId = typeof (attachment as any).attachmentId === 'string'
                ? (attachment as any).attachmentId.trim()
                : '';
            if (!attachmentId)
                return [];
            const name = typeof (attachment as any).name === 'string' && (attachment as any).name.trim()
                ? (attachment as any).name.trim()
                : attachmentId;
            const rawSize = Number((attachment as any).size);
            return [{ attachmentId, name, size: Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : 0 }];
        });
        entries.push({ content: item.content, ...(imageAttachments.length > 0 ? { imageAttachments } : {}), });
    }
    return entries;
};
export const instructHistoryEntryKey = (entry: InstructHistoryEntry): string => JSON.stringify({
    content: entry.content.trim(),
    attachments: (entry.imageAttachments || []).map(attachment => attachment.attachmentId), });
/** 从历史引用恢复待发送 chips；预览 URL 不在历史中持久化。 */
export const restoreHistoryAttachments = (entry: InstructHistoryEntry): VisionAttachment[] => (entry.imageAttachments || []).map(attachment => ({
    attachmentId: attachment.attachmentId, name: attachment.name, size: attachment.size || 0, }));
/** 移除指定附件；返回新数组，便于直接 setState。 */
export const removeAttachment = (attachments: VisionAttachment[], attachmentId: string): VisionAttachment[] => attachments.filter(attachment => attachment.attachmentId !== attachmentId);
/** 合并附件：attachmentId 与图片字节指纹任一重复都只保留一个。 */
export const mergeAttachments = (current: VisionAttachment[], incoming: VisionAttachment[]): VisionAttachment[] => {
    const seenIds = new Set(current.map(attachment => attachment.attachmentId));
    const seenHashes = new Set(current.map(attachment => attachment.contentHash).filter(Boolean));
    const merged = [...current];
    for (const attachment of incoming) { if (seenIds.has(attachment.attachmentId))
            continue;
        if (attachment.contentHash && seenHashes.has(attachment.contentHash))
            continue;
        seenIds.add(attachment.attachmentId);
        if (attachment.contentHash)
            seenHashes.add(attachment.contentHash);
        merged.push(attachment);
    }
    return merged;
};
/** 释放附件对应的本地预览 URL；不会删除后端暂存文件。 */
export const releaseAttachmentPreview = (attachment: VisionAttachment): void => {
    if (!attachment.previewUrl || typeof URL.revokeObjectURL !== 'function')
        return;
    try { URL.revokeObjectURL(attachment.previewUrl);
    }
    catch { /* 已释放或环境不支持 */ }
};
/**
 * 用户消息里的图片占位文本（纯文本，绝不包含 base64）。
 * 历史持久化、复制会话、token 统计都只看到这行占位。
 */
export const buildAttachmentPlaceholder = (attachments: { attachmentId: string;
    name?: string;
}[]): string => attachments.map(attachment => `[图片] ${attachment.name || attachment.attachmentId}`).join('\n');
/** 附件 chips 上的大小展示，1KB 以下显示字节，其余保留 1 位小数。 */
export const formatAttachmentSize = (bytes: number): string => { const size = Math.max(0, Number(bytes) || 0);
    if (size < 1024)
        return `${Math.round(size)} B`;
    if (size < 1024 * 1024)
        return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};
const isImageType = (type: string | undefined | null): boolean => !!type && type.toLowerCase().startsWith('image/');
/**
 * 从剪贴板提取图片文件。
 * 同时兼容 clipboardData.files 与 clipboardData.items（Chrome/Electron 两条路径），
 * 按 名称+大小+修改时间+类型 去重，避免同一张图被暂存两次。
 */
export const collectClipboardImageFiles = (clipboard: DataTransfer | null | undefined): File[] => { if (!clipboard)
        return [];
    const files: File[] = [];
    const seen = new Set<string>();
    const push = (file: File | null | undefined) => { if (!file || !isImageType(file.type))
            return;
        const key = `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
        if (seen.has(key))
            return;
        seen.add(key);
        files.push(file);
    };
    try { for (const file of Array.from(clipboard.files || []))
            push(file);
    }
    catch { /* 某些测试环境 files 不是可迭代对象，忽略并继续走 items */ }
    try { for (const item of Array.from(clipboard.items || [])) { if (!item)
                continue;
            if (item.kind && item.kind !== 'file')
                continue;
            if (item.type && !isImageType(item.type))
                continue;
            const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
            push(file);
        }
    }
    catch { /* 单个 item 读取失败不应阻断其它图片 */ }
    return files;
};
const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};
/**
 * 读取图片字节、按 SHA256 去重并调用主进程 IPC 落盘（agent:images:stage）。
 * 同一批 files 内和当前会话已有附件中的重复图片都不会再次暂存。
 * 预览 URL 只在 IPC 成功后创建，字节不进入消息历史或后续聊天参数。
 */
export const stageClipboardImages = async (sessionId: string, files: File[], existingContentHashes: ReadonlySet<string> = new Set<string>()): Promise<VisionAttachment[]> => {
    if (files.length === 0)
        return [];
    const prepared: { file: File;
        bytes: Uint8Array;
        name: string;
        contentHash: string;
    }[] = [];
    const seen = new Set(existingContentHashes);
    for (let index = 0; index < files.length; index += 1) { const file = files[index];
        const bytes = new Uint8Array(await file.arrayBuffer());
        const contentHash = await sha256Hex(bytes);
        if (seen.has(contentHash))
            continue;
        seen.add(contentHash);
        prepared.push({ file, bytes, contentHash,
            name: (file.name && file.name.trim()) || `clipboard-image-${index + 1}.png`,
        });
    }
    if (prepared.length === 0)
        return [];
    const result = await electronBridge.stageAgentImages({ sessionId,
        images: prepared.map(item => ({ name: item.name, data: item.bytes })), });
    if (!result?.success)
        throw new Error(result?.error || '图片暂存失败');
    return (result.attachments || []).map((attachment, index) => { const source = prepared[index];
        if (!source)
            return attachment;
        let previewUrl: string | undefined;
        if (typeof URL.createObjectURL === 'function') {
            previewUrl = URL.createObjectURL(new Blob([source.bytes.buffer as ArrayBuffer], { type: source.file.type || 'image/png' }));
        }
        return { ...attachment, contentHash: source.contentHash, previewUrl };
    });
};
