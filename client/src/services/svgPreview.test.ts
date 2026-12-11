import { describe, expect, it } from 'vitest';
import { buildSvgPreview, svgToDataUri } from './svgPreview';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#f00"/></svg>';

function decodeDataUri(dataUri: string): string {
    const base64 = dataUri.split(',')[1] ?? '';
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
}

describe('svgToDataUri', () => {
    it('生成可解码回原文的 data URI', () => {
        const uri = svgToDataUri(SVG);
        expect(uri).toBeTruthy();
        expect(uri!.startsWith('data:image/svg+xml;base64,')).toBe(true);
        expect(decodeDataUri(uri!)).toBe(SVG);
    });

    it('UTF-8 内容（中文 / emoji）不被破坏', () => {
        const withUnicode = '<svg xmlns="http://www.w3.org/2000/svg"><text>中文标签 🚀</text></svg>';
        const uri = svgToDataUri(withUnicode);
        expect(uri).toBeTruthy();
        expect(decodeDataUri(uri!)).toBe(withUnicode);
    });

    it('超过单块阈值的文本也能正确分块编码', () => {
        const big = `<svg xmlns="http://www.w3.org/2000/svg">${'<g>填充</g>'.repeat(20000)}</svg>`;
        const uri = svgToDataUri(big);
        expect(uri).toBeTruthy();
        expect(decodeDataUri(uri!)).toBe(big);
    });
});

describe('buildSvgPreview', () => {
    it('合法 SVG 返回 dataUri 且无错误', () => {
        const result = buildSvgPreview(SVG);
        expect(result.error).toBeNull();
        expect(result.dataUri).toBeTruthy();
        expect(decodeDataUri(result.dataUri!)).toBe(SVG);
    });

    it('空内容既不是错误也不产出预览', () => {
        expect(buildSvgPreview('')).toEqual({ dataUri: null, error: null });
        expect(buildSvgPreview('   \n  ')).toEqual({ dataUri: null, error: null });
    });

    it('根元素不是 svg 时给出可读错误', () => {
        const result = buildSvgPreview('<html><body>不是图</body></html>');
        expect(result.dataUri).toBeNull();
        expect(result.error).toContain('SVG 解析失败');
        expect(result.error).toContain('文本编辑');
    });

    it('未闭合的 XML 被判为错误（而不是渲染成空白）', () => {
        const result = buildSvgPreview('<svg xmlns="http://www.w3.org/2000/svg"><rect width="4"');
        expect(result.dataUri).toBeNull();
        expect(result.error).toContain('SVG 解析失败');
    });

    it('缺少 <svg> 根元素的纯文本被拒绝', () => {
        const result = buildSvgPreview('just some words');
        expect(result.dataUri).toBeNull();
        expect(result.error).toContain('SVG 解析失败');
    });

    it('不修改源码内容（脚本不会被清洗，靠 img 上下文不执行来兜底）', () => {
        const withScript = '<svg xmlns="http://www.w3.org/2000/svg"><script>window.__pwn=1</script></svg>';
        const result = buildSvgPreview(withScript);
        expect(result.error).toBeNull();
        expect(decodeDataUri(result.dataUri!)).toBe(withScript);
    });

    it('判断对大小写扩展名/前导空白不敏感', () => {
        const withBom = '\n\n<SVG xmlns="http://www.w3.org/2000/svg"><circle r="1"/></SVG>';
        const result = buildSvgPreview(withBom);
        expect(result.error).toBeNull();
        expect(result.dataUri).toBeTruthy();
    });
});