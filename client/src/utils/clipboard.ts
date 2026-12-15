/** 复制文本到系统剪贴板，保留非安全上下文下的降级路径。 */
export async function copyTextToClipboard(value: string): Promise<void> { if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return;
    }
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    if (!copied)
        throw new Error('Copy command failed');
}
