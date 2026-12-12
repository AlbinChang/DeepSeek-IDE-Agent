/**
 * DOCX 预览安全净化。
 *
 * docx-preview 会把 `word/_rels/*.rels` 中的超链接目标原样写入 `<a href>`，而目标完全由
 * 文档作者控制。恶意文档可以用 `javascript:` 链接在渲染进程执行脚本（渲染进程同时暴露了
 * 文件与终端 IPC），因此渲染完成后必须剔除可执行链接和内联事件属性。
 */
const EXECUTABLE_SCHEMES = ['javascript:', 'vbscript:', 'data:text/html'];

export function sanitizeRenderedLinks(root: HTMLElement): void {
    root.querySelectorAll('a[href]').forEach((anchor) => {
        // 浏览器解析 URL 时会忽略控制字符与空白，比较前先剔除。
        const href = (anchor.getAttribute('href') || '').replace(/[\u0000-\u0020]/g, '').toLowerCase();
        if (EXECUTABLE_SCHEMES.some((scheme) => href.startsWith(scheme))) {
            anchor.removeAttribute('href');
        }
        anchor.setAttribute('rel', 'noopener noreferrer');
    });
    root.querySelectorAll('*').forEach((element) => {
        for (const attribute of Array.from(element.attributes)) {
            if (attribute.name.toLowerCase().startsWith('on')) {
                element.removeAttribute(attribute.name);
            }
        }
    });
}