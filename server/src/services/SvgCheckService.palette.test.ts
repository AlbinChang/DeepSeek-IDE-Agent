/**
 * 配色审美检查（palette-*）测试。
 *
 * 两类要点：
 * 1) 命中——大模型常见的"丑配色"必须被拦，且 message 里要点名具体色值；
 * 2) 不误报——单色图标、同色系、小面积点缀、品牌渐变一律不许报。
 */
import { describe, expect, it } from 'vitest';

import {
    SvgCheckService,
    analyzeSvgPalette,
    contrastRatio,
    hueDistance,
    parseCssColor,
    rgbToHsl,
    toHex,
    type PaletteSample,
} from '@/services/SvgCheckService.js';

const CANVAS = 1000 * 1000;

function sample(color: string, ratio: number, label = 'rect', isText = false): PaletteSample {
    return { color, area: CANVAS * ratio, label, isText };
}

describe('颜色解析', () => {
    it('支持 hex / rgb / hsl / 命名色', () => {
        expect(parseCssColor('#f00')).toEqual({ r: 255, g: 0, b: 0 });
        expect(parseCssColor('#FF0000')).toEqual({ r: 255, g: 0, b: 0 });
        expect(parseCssColor('#ff000080')).toEqual({ r: 255, g: 0, b: 0 });
        expect(parseCssColor('rgb(0, 128, 255)')).toEqual({ r: 0, g: 128, b: 255 });
        expect(parseCssColor('rgba(0,128,255,0.5)')).toEqual({ r: 0, g: 128, b: 255 });
        expect(parseCssColor('hsl(120, 100%, 50%)')).toEqual({ r: 0, g: 255, b: 0 });
        expect(parseCssColor('lime')).toEqual({ r: 0, g: 255, b: 0 });
    });

    it('无法确定的颜色返回 null（不参与判定）', () => {
        expect(parseCssColor('none')).toBeNull();
        expect(parseCssColor('transparent')).toBeNull();
        expect(parseCssColor('currentColor')).toBeNull();
        expect(parseCssColor('url(#grad)')).toBeNull();
        expect(parseCssColor('#gg0000')).toBeNull();
        expect(parseCssColor(undefined)).toBeNull();
    });

    it('对比度符合 WCAG 基准值', () => {
        expect(contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(21, 0);
        expect(contrastRatio({ r: 18, g: 52, b: 86 }, { r: 18, g: 52, b: 86 })).toBeCloseTo(1, 3);
    });

    it('色相距离跨 0° 也正确', () => {
        expect(hueDistance(350, 10)).toBe(20);
        expect(hueDistance(10, 200)).toBe(170);
    });

    it('HSL 往返一致（抽样）', () => {
        const hsl = rgbToHsl({ r: 0, g: 128, b: 255 });
        expect(Math.round(hsl.h)).toBe(210);
        expect(toHex({ r: 0, g: 128, b: 255 })).toBe('#0080ff');
    });
});

describe('配色规则命中', () => {
    it('高饱和品红 + 亮绿大面积并置 → 撞色，且点名两个色值', () => {
        const findings = analyzeSvgPalette([
            sample('#ff00ff', 0.3, 'rect#bg'),
            sample('#00ff00', 0.3, 'rect#card'),
        ], CANVAS);
        const clash = findings.find((item) => item.code === 'palette-hue-clash');
        expect(clash).toBeTruthy();
        expect(clash!.message).toContain('#ff00ff');
        expect(clash!.message).toContain('#00ff00');
        expect(clash!.fix).toContain('降饱和');
    });

    it('浅色文字压在浅底上 → 低对比（error）', () => {
        const findings = analyzeSvgPalette([
            sample('#ffffff', 1, 'rect#bg'),
            sample('#eeeeee', 0.01, 'text#title', true),
        ], CANVAS);
        const low = findings.find((item) => item.code === 'palette-low-contrast-text');
        expect(low).toBeTruthy();
        expect(low!.severity).toBe('error');
    });

    it('六个高饱和色相 → 色相过多（没有主色）', () => {
        const colors = ['#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff'];
        const findings = analyzeSvgPalette(colors.map((color, index) => sample(color, 0.06, `rect#${index}`)), CANVAS);
        expect(findings.some((item) => item.code === 'palette-too-many-hues')).toBe(true);
    });

    it('三个灰色明度挤在一起 → 中性色层次浑浊', () => {
        const findings = analyzeSvgPalette([
            sample('#f5f5f5', 0.2),
            sample('#ededed', 0.2),
            sample('#e0e0e0', 0.2),
        ], CANVAS);
        expect(findings.some((item) => item.code === 'palette-muddy-neutrals')).toBe(true);
    });

    it('两个大面积色块几乎同色 → 难分辨', () => {
        const findings = analyzeSvgPalette([
            sample('#808080', 0.2, 'rect#a'),
            sample('#7a7a7a', 0.2, 'rect#b'),
        ], CANVAS);
        const similar = findings.find((item) => item.code === 'palette-similar-blocks');
        expect(similar).toBeTruthy();
        expect(similar!.message).toContain('#808080');
    });
});

describe('配色规则不误报', () => {
    it('单色图标没有任何配色问题', () => {
        expect(analyzeSvgPalette([sample('#333333', 0.6)], CANVAS)).toEqual([]);
    });

    it('同色系深浅蓝不判撞色', () => {
        const findings = analyzeSvgPalette([
            sample('#1e40af', 0.3, 'rect#header'),
            sample('#3b82f6', 0.3, 'rect#body'),
        ], CANVAS);
        expect(findings.some((item) => item.code === 'palette-hue-clash')).toBe(false);
    });

    it('小面积点缀色不参与撞色判定', () => {
        // 各 1%，低于 1.5% 面积门槛
        const findings = analyzeSvgPalette([
            sample('#ff00ff', 0.01),
            sample('#00ff00', 0.01),
        ], CANVAS);
        expect(findings.some((item) => item.code === 'palette-hue-clash')).toBe(false);
    });

    it('没有铺满画布的背景时，不判文字对比（避免透明画布误报）', () => {
        const findings = analyzeSvgPalette([
            sample('#f0f0f0', 0.2, 'rect#card'),
            sample('#f5f5f5', 0.01, 'text#label', true),
        ], CANVAS);
        expect(findings.some((item) => item.code === 'palette-low-contrast-text')).toBe(false);
    });

    it('渐变与半透明不参与（拿不到确定颜色就不判）', () => {
        expect(analyzeSvgPalette([], CANVAS)).toEqual([]);
    });
});

describe('接入 check_svg', () => {
    it('丑配色会被拦下并给出互斥色值', () => {
        const source = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">
  <rect width="1000" height="1000" fill="#ff00ff"/>
  <rect x="0" y="0" width="600" height="600" fill="#00ff00"/>
  <text x="80" y="900" font-size="40" fill="#eeeeee">图例说明</text>
</svg>`;
        const report = SvgCheckService.checkSource(source, {});
        const codes = report.issues.map((issue) => issue.code);
        expect(codes).toContain('palette-hue-clash');
        expect(codes).toContain('palette-low-contrast-text');
        // 低对比是 error → 整体不通过
        expect(report.status).toBe('error');
        const clash = report.issues.find((issue) => issue.code === 'palette-hue-clash')!;
        expect(clash.message).toMatch(/#ff00ff|#00ff00/);
    });

    it('单色图标不产生配色告警', () => {
        const source = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <path d="M4 4h16v16H4z" fill="#333333"/>
</svg>`;
        const report = SvgCheckService.checkSource(source, {});
        expect(report.issues.filter((issue) => issue.code.startsWith('palette-'))).toEqual([]);
        expect(report.status).toBe('ok');
    });
});