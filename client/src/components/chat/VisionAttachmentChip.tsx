import React, { useState } from 'react';
import { Image as ImageIcon, X } from 'lucide-react';
import type { VisionAttachment } from '@/services/electron-bridge';
import { formatAttachmentSize } from '@/services/visionAttachments';

interface Props {
    attachment: VisionAttachment;
    onRemove: (attachmentId: string) => void;
}

/** 待发送图片卡片：悬浮/键盘聚焦时显示本地预览，删除按钮不触发预览状态。 */
export const VisionAttachmentChip = React.memo(({ attachment, onRemove }: Props) => {
    const [previewOpen, setPreviewOpen] = useState(false);
    const hasPreview = Boolean(attachment.previewUrl);
    const showPreview = previewOpen && hasPreview;

    return (
        <span
            data-testid='vision-attachment'
            data-content-hash={attachment.contentHash}
            className='relative inline-flex items-center gap-1.5 rounded-md border border-sky-500/25 bg-sky-500/10 px-2 py-1 text-white/80 outline-none focus-within:border-sky-400/60'
            tabIndex={hasPreview ? 0 : undefined}
            onMouseEnter={() => setPreviewOpen(true)}
            onMouseLeave={() => setPreviewOpen(false)}
            onFocus={() => setPreviewOpen(true)}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPreviewOpen(false);
            }}
        >
            <ImageIcon className='w-3 h-3 text-sky-300/80' />
            <span className='max-w-[200px] truncate' title={attachment.name}>{attachment.name}</span>
            <span className='text-white/35'>{formatAttachmentSize(attachment.size)}</span>
            <button
                type='button'
                aria-label={`移除图片 ${attachment.name}`}
                title={`移除 ${attachment.name}`}
                onClick={() => onRemove(attachment.attachmentId)}
                className='text-white/40 hover:text-white transition-colors'
            >
                <X className='w-3 h-3' />
            </button>
            {showPreview && (
                <span
                    role='tooltip'
                    data-testid='vision-attachment-preview'
                    className='absolute bottom-full left-0 z-50 mb-2 block w-72 max-w-[80vw] overflow-hidden rounded-lg border border-sky-400/30 bg-[#090d12] p-2 shadow-2xl'
                >
                    <img
                        data-testid='vision-attachment-preview-image'
                        src={attachment.previewUrl}
                        alt={`预览 ${attachment.name}`}
                        className='block max-h-56 w-full rounded object-contain'
                    />
                    <span className='mt-1 block truncate text-[10px] text-white/50'>{attachment.name}</span>
                </span>
            )}
        </span>
    );
});

VisionAttachmentChip.displayName = 'VisionAttachmentChip';
