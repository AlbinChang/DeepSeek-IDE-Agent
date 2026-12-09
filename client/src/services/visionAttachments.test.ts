import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildAttachmentPlaceholder,
    collectClipboardImageFiles,
    formatAttachmentSize,
    mergeAttachments,
    readVisionEnabled,
    removeAttachment,
    stageClipboardImages,
    toAttachmentRefs,
    writeVisionEnabled,
} from '@/services/visionAttachments';

const makeFile = (name: string, bytes = [1, 2, 3], type = 'image/png') =>
    new File([new Uint8Array(bytes)], name, { type, lastModified: 1 });

describe('visionAttachments', () => {
    beforeEach(() => {
        localStorage.clear();
        let previewId = 0;
        (URL as any).createObjectURL = vi.fn(() => `blob:preview-${++previewId}`);
        (URL as any).revokeObjectURL = vi.fn();
        (window as any).electronAPI = {
            stageAgentImages: vi.fn(async ({ images }: any) => ({
                success: true,
                attachments: images.map((image: any, index: number) => ({
                    attachmentId: `id-${index + 1}`,
                    name: image.name,
                    size: image.data.byteLength,
                })),
            })),
        };
    });

    it('vision_enabled 只认 "1"，其余视为关闭', () => {
        expect(readVisionEnabled()).toBe(false);
        writeVisionEnabled(true);
        expect(localStorage.getItem('vision_enabled')).toBe('1');
        expect(readVisionEnabled()).toBe(true);
        writeVisionEnabled(false);
        expect(localStorage.getItem('vision_enabled')).toBe('0');
        expect(readVisionEnabled()).toBe(false);
        localStorage.setItem('vision_enabled', 'true');
        expect(readVisionEnabled()).toBe(false);
    });

    it('formatAttachmentSize 覆盖 B/KB/MB', () => {
        expect(formatAttachmentSize(0)).toBe('0 B');
        expect(formatAttachmentSize(512)).toBe('512 B');
        expect(formatAttachmentSize(2048)).toBe('2.0 KB');
        expect(formatAttachmentSize(3 * 1024 * 1024)).toBe('3.0 MB');
    });

    it('collectClipboardImageFiles 只收图片并按文件指纹去重', () => {
        const image = makeFile('a.png');
        const sameImageViaItems = makeFile('a.png');
        const pdf = makeFile('a.pdf', [1], 'application/pdf');
        const files = collectClipboardImageFiles({
            files: [image, pdf],
            items: [
                { kind: 'file', type: 'image/png', getAsFile: () => sameImageViaItems },
                { kind: 'string', type: 'text/plain', getAsFile: () => null },
            ],
        } as unknown as DataTransfer);

        expect(files).toHaveLength(1);
        expect(files[0].name).toBe('a.png');
        expect(collectClipboardImageFiles(null)).toEqual([]);
    });

    it('mergeAttachments 按 attachmentId 去重，removeAttachment 只删指定项', () => {
        const a = { attachmentId: '1', name: 'a.png', size: 1 };
        const b = { attachmentId: '2', name: 'b.png', size: 2 };
        const merged = mergeAttachments([a], [a, b]);
        expect(merged.map(item => item.attachmentId)).toEqual(['1', '2']);
        expect(removeAttachment(merged, '1')).toEqual([b]);
    });

    it('占位文本与发送引用都不含字节/base64', () => {
        const attachment = { attachmentId: 'att-1', name: 'shot.png', size: 4, contentHash: 'abc', previewUrl: 'blob:private' };
        expect(buildAttachmentPlaceholder([attachment])).toBe('[图片] shot.png');
        expect(toAttachmentRefs([attachment])).toEqual([{ attachmentId: 'att-1', name: 'shot.png', size: 4 }]);
    });

    it('stageClipboardImages 传 Uint8Array 字节，失败时抛出后端错误', async () => {
        const attachment = await stageClipboardImages('s1', [makeFile('paste.png', [9, 8, 7])]);
        expect(attachment).toHaveLength(1);
        expect(attachment[0]).toMatchObject({ attachmentId: 'id-1', name: 'paste.png', size: 3, previewUrl: 'blob:preview-1' });
        expect(attachment[0].contentHash).toMatch(/^[a-f0-9]{64}$/);
        const call = (window as any).electronAPI.stageAgentImages.mock.calls[0][0];
        expect(call.sessionId).toBe('s1');
        expect(call.images[0].data).toBeInstanceOf(Uint8Array);

        (window as any).electronAPI.stageAgentImages = vi.fn(async () => ({ success: false, error: '超过 48MB 上限' }));
        await expect(stageClipboardImages('s1', [makeFile('big.png')])).rejects.toThrow('超过 48MB 上限');
    });

    it('clipboard 图片没有名字时补可读默认名', async () => {
        const anonymous = new File([new Uint8Array([1])], '', { type: 'image/png' });
        await stageClipboardImages('s1', [anonymous]);
        const call = (window as any).electronAPI.stageAgentImages.mock.calls[0][0];
        expect(call.images[0].name).toBe('clipboard-image-1.png');
    });

    it('按图片字节去重：批内、跨事件和已有附件都不会重复暂存', async () => {
        const first = makeFile('image.png', [9, 8, 7]);
        const duplicate = new File([new Uint8Array([9, 8, 7])], 'renamed.png', { type: 'image/png', lastModified: 999 });
        const staged = await stageClipboardImages('s1', [first, duplicate]);
        expect(staged).toHaveLength(1);
        expect((window as any).electronAPI.stageAgentImages).toHaveBeenCalledTimes(1);
        expect((window as any).electronAPI.stageAgentImages.mock.calls[0][0].images).toHaveLength(1);

        const repeated = await stageClipboardImages('s1', [duplicate], new Set([staged[0].contentHash!]));
        expect(repeated).toEqual([]);
        expect((window as any).electronAPI.stageAgentImages).toHaveBeenCalledTimes(1);
    });

    it('同名同大小但内容不同的文件仍分别暂存', async () => {
        const staged = await stageClipboardImages('s1', [
            makeFile('image.png', [1, 2, 3]),
            makeFile('image.png', [4, 5, 6]),
        ]);
        expect(staged).toHaveLength(2);
        expect(staged[0].contentHash).not.toBe(staged[1].contentHash);
        expect((window as any).electronAPI.stageAgentImages.mock.calls[0][0].images).toHaveLength(2);
    });
});
