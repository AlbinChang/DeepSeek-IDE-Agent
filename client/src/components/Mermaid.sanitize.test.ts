import { describe, it, expect } from 'vitest';
import { sanitizeMermaidSvg } from './Mermaid';

const HAS_EVENT_ATTR = /\son[a-z]+\s*=/i;

describe('sanitizeMermaidSvg', () => {
    it('保留正常图形与 loose 输出的 <br/>', () => {
        const clean = sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/><foreignObject><div>a<br/>b</div></foreignObject></svg>');
        expect(clean).toContain('<rect');
        expect(clean.toLowerCase()).toContain('<br');
        expect(HAS_EVENT_ATTR.test(clean)).toBe(false);
    });

    it('剥掉内联事件属性（含大小写变体）', () => {
        const clean = sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect ONLOAD="alert(1)" width="1" height="1"/></svg>');
        expect(HAS_EVENT_ATTR.test(clean)).toBe(false);
        expect(clean.toLowerCase()).not.toContain('alert(1)"');
    });

    it('斜杠分隔的 onload 不得绕过', () => {
        const clean = sanitizeMermaidSvg('<svg/onload="alert(1)"></svg>');
        expect(HAS_EVENT_ATTR.test(clean)).toBe(false);
    });

    it('javascript: 链接（含制表符与实体编码变体）被移除', () => {
        const tabbed = sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><a href="java\tscript:alert(1)"><text>x</text></a></svg>');
        expect(tabbed.toLowerCase()).not.toContain('javascript');
        const encoded = sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><text>x</text></a></svg>');
        expect(encoded.toLowerCase()).not.toContain('javascript');
    });

    it('script / iframe 等非白名单标签被删除', () => {
        const clean = sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><iframe src="https://x"></iframe><circle r="2"/></svg>');
        expect(clean.toLowerCase()).not.toContain('<script');
        expect(clean.toLowerCase()).not.toContain('<iframe');
        expect(clean).toContain('<circle');
    });

    it('保留 mermaid 主题 <style>（否则图会退化成黑底黑图），但裁掉 @import 与远程 url', () => {
        const clean = sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><style>#m .node rect{fill:#fff}@import url(https://x/a.css);</style><rect width="1" height="1"/></svg>');
        expect(clean.toLowerCase()).toContain('<style');
        expect(clean).toContain('fill:#fff');
        expect(clean.toLowerCase()).not.toContain('@import');
        expect(clean.toLowerCase()).not.toContain('https://x/a.css');
    });

    it('style 内的 expression() 与 javascript: url 被裁掉', () => {
        const clean = sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><style>a{width:expression(alert(1))}b{background:url(javascript:alert(1))}</style></svg>');
        expect(clean.toLowerCase()).not.toContain('expression(');
        expect(clean.toLowerCase()).not.toContain('javascript:');
    });

    it('解析失败时走正则回退，仍不留下可执行载荷', () => {
        // 非法 SVG（未闭合的 < 与裸文本）：DOMParser 会报 parsererror
        const clean = sanitizeMermaidSvg('<svg><text>oops<script>alert(1)</script>');
        expect(clean.toLowerCase()).not.toContain('<script');
        expect(HAS_EVENT_ATTR.test(clean)).toBe(false);
    });
});
