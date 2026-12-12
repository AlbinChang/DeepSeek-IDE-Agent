import { describe, expect, it } from 'vitest';
import { sanitizeRenderedLinks } from '@/utils/docxSanitize';

describe('sanitizeRenderedLinks', () => {
    it('移除可执行链接与内联事件属性，保留普通外链', () => {
        const root = document.createElement('div');
        root.innerHTML = [
            '<a id="script" href="java&#9;script:alert(1)">x</a>',
            '<a id="vb" href="vbscript:msgbox(1)">x</a>',
            '<a id="data" href="data:text/html,<script>alert(1)</script>">x</a>',
            '<a id="ok" href="https://example.com/doc">ok</a>',
            '<img id="img" src="a.png" onerror="alert(1)">',
        ].join('');

        sanitizeRenderedLinks(root);

        for (const id of ['script', 'vb', 'data']) {
            expect(root.querySelector(`#${id}`)?.hasAttribute('href')).toBe(false);
        }
        expect(root.querySelector('#ok')?.getAttribute('href')).toBe('https://example.com/doc');
        expect(root.querySelector('#ok')?.getAttribute('rel')).toBe('noopener noreferrer');
        expect(root.querySelector('#img')?.hasAttribute('onerror')).toBe(false);
        expect(root.querySelector('#img')?.getAttribute('src')).toBe('a.png');
    });
});