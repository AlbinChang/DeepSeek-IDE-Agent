/**
 * 3D 场景配色检查测试。
 *
 * 命中：主体糊背景、高饱和撞色、色相过多、灯光同色。
 * 不误报：未写颜色（默认白）、同色系、小装饰、点缀类元素。
 */
import { describe, expect, it } from 'vitest';

import { analyzeScene3dPalette } from '@/scene3d/paletteCheck.js';
import { SCENE3D_SCHEMA, validateScene3dSpec } from '@/scene3d/spec.js';

function scene(partial: Record<string, any>): Record<string, any> {
    // 用真实 schema 常量：写错会引入一条 error，把「warning 不阻断渲染」的断言干扰掉
    return { schema: SCENE3D_SCHEMA, objects: [], ...partial };
}

describe('主体与背景', () => {
    it('背景与主体几乎同色 → 主体会糊进背景', () => {
        const issues = analyzeScene3dPalette(scene({
            background: '#000000',
            objects: [{ type: 'box', name: 'main', material: { color: '#0a0a0a' } }],
        }));
        const found = issues.find((issue) => issue.path === 'background');
        expect(found).toBeTruthy();
        expect(found!.message).toContain('#000000');
        expect(found!.message).toContain('#0a0a0a');
    });

    it('背景与主体对比足够时不报', () => {
        const issues = analyzeScene3dPalette(scene({
            background: '#0b1020',
            objects: [{ type: 'box', name: 'main', material: { color: '#f5c542' } }],
        }));
        expect(issues.some((issue) => issue.path === 'background')).toBe(false);
    });

    it('没有显式 background 时不判', () => {
        const issues = analyzeScene3dPalette(scene({
            objects: [{ type: 'box', material: { color: '#0a0a0a' } }],
        }));
        expect(issues.some((issue) => issue.path === 'background')).toBe(false);
    });
});

describe('高饱和撞色', () => {
    it('品红与亮绿两个主体 → 点名两个色值与路径', () => {
        const issues = analyzeScene3dPalette(scene({
            objects: [
                { type: 'box', name: 'left', material: { color: '#ff00ff' } },
                { type: 'sphere', name: 'right', material: { color: '#00ff00' } },
            ],
        }));
        const clash = issues.find((issue) => issue.code === undefined && issue.message.includes('配色互斥'));
        expect(clash).toBeTruthy();
        expect(clash!.message).toContain('#ff00ff');
        expect(clash!.message).toContain('#00ff00');
        expect(clash!.fix).toContain('降饱和');
    });

    it('同色系深浅不判撞色', () => {
        const issues = analyzeScene3dPalette(scene({
            objects: [
                { type: 'box', material: { color: '#1e40af' } },
                { type: 'sphere', material: { color: '#3b82f6' } },
            ],
        }));
        expect(issues.some((issue) => issue.message.includes('配色互斥'))).toBe(false);
    });

    it('小装饰（scale 三轴都 <0.15）不参与撞色', () => {
        const issues = analyzeScene3dPalette(scene({
            objects: [
                { type: 'box', material: { color: '#ff00ff' }, scale: [0.05, 0.05, 0.05] },
                { type: 'sphere', material: { color: '#00ff00' }, scale: [0.05, 0.05, 0.05] },
            ],
        }));
        expect(issues.some((issue) => issue.message.includes('配色互斥'))).toBe(false);
    });

    it('六个高饱和色相 → 没有主色', () => {
        const colors = ['#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff'];
        const issues = analyzeScene3dPalette(scene({
            objects: colors.map((color, index) => ({ type: 'box', name: `b${index}`, material: { color } })),
        }));
        expect(issues.some((issue) => issue.message.includes('高饱和色相多达'))).toBe(true);
    });
});

describe('光源与材质', () => {
    it('彩色光与物体同色 → 吃掉明暗层次', () => {
        const issues = analyzeScene3dPalette(scene({
            lights: [{ type: 'point', color: '#ff0000', intensity: 1 }],
            objects: [{ type: 'box', name: 'red', material: { color: '#fe0101' } }],
        }));
        const found = issues.find((issue) => issue.path === 'lights[0].color');
        expect(found).toBeTruthy();
        expect(found!.message).toContain('明暗层次');
    });

    it('白色主光不判', () => {
        const issues = analyzeScene3dPalette(scene({
            lights: [{ type: 'directional', color: '#ffffff', intensity: 1 }],
            objects: [{ type: 'box', material: { color: '#ff0000' } }],
        }));
        expect(issues.some((issue) => issue.path.startsWith('lights'))).toBe(false);
    });
});

describe('不误报', () => {
    it('未显式写颜色（默认白）不产生任何配色告警', () => {
        const issues = analyzeScene3dPalette(scene({
            objects: [
                { type: 'box', name: 'a' },
                { type: 'sphere', name: 'b', material: { metalness: 0.5 } },
            ],
        }));
        expect(issues).toEqual([]);
    });

    it('点缀类元素（particles/graph/text/line/group）不参与', () => {
        const issues = analyzeScene3dPalette(scene({
            objects: [
                { type: 'particles', color: '#ff00ff', count: 100 },
                { type: 'graph', nodeColor: '#00ff00', nodes: [] },
                { type: 'text', color: '#ff00ff', text: 'hi' },
                { type: 'line', color: '#00ff00', points: [[0, 0, 0], [1, 1, 1]] },
                { type: 'group', children: [] },
            ],
        }));
        expect(issues).toEqual([]);
    });

    it('单物体单色不判', () => {
        expect(analyzeScene3dPalette(scene({
            objects: [{ type: 'box', material: { color: '#ff00ff' } }],
        }))).toEqual([]);
    });
});

describe('接入 validateScene3dSpec', () => {
    it('配色问题进 warnings，且不阻断渲染（ok 仍为 true）', () => {
        const validation = validateScene3dSpec(scene({
            background: '#000000',
            objects: [
                { type: 'box', name: 'a', size: [1, 1, 1], material: { color: '#ff00ff' } },
                { type: 'sphere', name: 'b', radius: 1, material: { color: '#00ff00' } },
            ],
        }));
        expect(validation.ok).toBe(true);
        expect(validation.warnings.some((issue) => issue.message.includes('配色互斥'))).toBe(true);
        expect(validation.errors.some((issue) => issue.message.includes('配色互斥'))).toBe(false);
    });
});