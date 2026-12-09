import { describe, expect, it } from 'vitest';
import { repairPdfColumnReadingOrder } from '@/document/pdfReadingOrder.js';

interface Item { label: string; text: string; l: number; t: number; r: number; b: number; page?: number }

function makeDocument(items: Item[], order: number[]) {
    return {
        pages: { '1': { size: { width: 595, height: 842 } }, '2': { size: { width: 595, height: 842 } } },
        texts: items.map(item => ({
            label: item.label,
            text: item.text,
            prov: [{ page_no: item.page || 1, bbox: { l: item.l, t: item.t, r: item.r, b: item.b, coord_origin: 'TOPLEFT' } }],
        })),
        body: { children: order.map(index => ({ $ref: `#/texts/${index}` })) },
    };
}

const sampleItems: Item[] = [
    { label: 'section_header', text: '4. Columns', l: 53, t: 52, r: 278, b: 69 },
    { label: 'section_header', text: 'Left', l: 53, t: 99, r: 122, b: 109 },
    { label: 'text', text: 'left text', l: 53, t: 123, r: 271, b: 179 },
    { label: 'section_header', text: '5. Conclusion', l: 54, t: 339, r: 138, b: 350 },
    { label: 'text', text: 'full-width conclusion', l: 53, t: 367, r: 510, b: 395 },
    { label: 'section_header', text: 'Right', l: 324, t: 99, r: 402, b: 112 },
    { label: 'text', text: 'right text', l: 325, t: 123, r: 542, b: 179 },
];

describe('repairPdfColumnReadingOrder', () => {
    it('把全宽新章节之后滞留的右栏移回章节之前', () => {
        const document = makeDocument(sampleItems, [0, 1, 2, 3, 4, 5, 6]);
        expect(repairPdfColumnReadingOrder(document)).toBe(2);
        expect(document.body.children.map(child => child.$ref)).toEqual([
            '#/texts/0', '#/texts/1', '#/texts/2', '#/texts/5', '#/texts/6', '#/texts/3', '#/texts/4',
        ]);
        expect(document.texts.map(item => item.text)).toEqual(sampleItems.map(item => item.text));
    });

    it('已经是正确顺序时不重复修复', () => {
        const document = makeDocument(sampleItems, [0, 1, 2, 5, 6, 3, 4]);
        expect(repairPdfColumnReadingOrder(document)).toBe(0);
    });

    it('单栏文档保持原顺序', () => {
        const document = makeDocument([
            { label: 'section_header', text: 'A', l: 50, t: 50, r: 200, b: 70 },
            { label: 'text', text: 'a', l: 50, t: 90, r: 500, b: 120 },
            { label: 'section_header', text: 'B', l: 50, t: 200, r: 200, b: 220 },
            { label: 'text', text: 'b', l: 50, t: 240, r: 500, b: 270 },
        ], [0, 1, 2, 3]);
        const before = JSON.stringify(document.body.children);
        expect(repairPdfColumnReadingOrder(document)).toBe(0);
        expect(JSON.stringify(document.body.children)).toBe(before);
    });

    it('没有全宽新章节证据时不按横向位置重排', () => {
        const document = makeDocument(sampleItems, [0, 1, 2, 3, 6, 5]);
        document.texts[4].prov = []; // 删除全宽正文证据
        document.body.children = [0, 1, 2, 3, 5, 6].map(index => ({ $ref: `#/texts/${index}` }));
        const before = JSON.stringify(document.body.children);
        expect(repairPdfColumnReadingOrder(document)).toBe(0);
        expect(JSON.stringify(document.body.children)).toBe(before);
    });

    it('不跨页移动内容，缺 provenance 时安全跳过', () => {
        const document = makeDocument(sampleItems.map((item, index) => index >= 5 ? { ...item, page: 2 } : item), [0, 1, 2, 3, 4, 5, 6]);
        const before = JSON.stringify(document.body.children);
        expect(repairPdfColumnReadingOrder(document)).toBe(0);
        expect(JSON.stringify(document.body.children)).toBe(before);
        expect(repairPdfColumnReadingOrder({})).toBe(0);
    });
});
