/**
 * SVG 预览的纯函数工具（无 React / 无 monaco 依赖，便于单测）。
 *
 * 设计取舍：走 `<img src="data:image/svg+xml;base64,...">` 而不是把 SVG 注入 DOM。
 * img 上下文不执行 svg 内的 script 与事件属性，因此不需要维护一份通用 SVG 白名单
 * （Mermaid 那份白名单是为 mermaid 输出定制的，含 foreignObject/table 等，不能直接复用）。
 */

/** 把 SVG 源码编成 data URI；编码失败返回 null。分块处理避免 btoa 的栈溢出与 UTF-8 破坏。 */
export function svgToDataUri(source: string): string | null {
    try {
        const bytes = new TextEncoder().encode(source);
        let binary = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)) as unknown as number[]);
        }
        return `data:image/svg+xml;base64,${btoa(binary)}`;
    } catch {
        return null;
    }
}

/**
 * 校验并生成 SVG 预览。
 * - `dataUri` 非空：可渲染。
 * - `error` 非空：内容不可渲染，UI 应提示并引导切到文本编辑。
 * - 两者皆空：文件内容为空（不是错误）。
 */
export function buildSvgPreview(source: string): { dataUri: string | null; error: string | null } {
    const text = (source || '').trim();
    if (!text) return { dataUri: null, error: null };
    if (typeof DOMParser !== 'undefined') {
        try {
            const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
            const root = doc.documentElement;
            if (!root || root.tagName.toLowerCase() !== 'svg' || doc.getElementsByTagName('parsererror').length > 0) {
                return { dataUri: null, error: 'SVG 解析失败：内容不是合法的 SVG/XML，可在文本编辑模式下修正。' };
            }
        } catch {
            /* 解析器异常时退回根元素检查 */
        }
    }
    if (!/<svg[\s>]/i.test(text)) {
        return { dataUri: null, error: 'SVG 解析失败：缺少 <svg> 根元素，可在文本编辑模式下修正。' };
    }
    const dataUri = svgToDataUri(text);
    return dataUri ? { dataUri, error: null } : { dataUri: null, error: 'SVG 编码失败，无法生成预览。' };
}