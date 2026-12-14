/**
 * scene3d 文字可见性静态分析测试。
 *
 * 命中：离屏、画布裁字、文字重叠、几何遮挡、动画中途问题。
 * 不误报：合法分离文字、后方几何、半透明几何、counting 字幕带（按高度间距不应重叠）。
 *
 * 几何约定：相机 [0,0,6] 看向原点，文字放在 z≈0（depth≈6）。遮挡物 z>0 更靠近相机，
 * 文字后方物体 z<0 离相机更远。
 */
import { describe, expect, it } from 'vitest';

import { analyzeScene3dTextVisibility } from '@/scene3d/textVisibility.js';
import { SCENE3D_SCHEMA } from '@/scene3d/spec.js';

function scene(partial: Record<string, any>): Record<string, any> {
    return { schema: SCENE3D_SCHEMA, objects: [], ...partial };
}

const CAM6 = { position: [0, 0, 6], target: [0, 0, 0], fov: 40 };

describe('基础与零误报', () => {
    it('合法分离文字 → 无任何 issue', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'a', text: 'Alpha', position: [-1.5, 0, 0], size: 0.35 },
                { type: 'text', name: 'b', text: 'Beta', position: [1.5, 0, 0], size: 0.35 },
            ],
        }));
        expect(result.issues).toEqual([]);
        expect(result.stats.textObjects).toBe(2);
    });

    it('缺少 camera → 安全返回 warning，不抛异常', () => {
        const result = analyzeScene3dTextVisibility(scene({
            objects: [{ type: 'text', name: 't', text: 'x', position: [0, 0, 0] }],
        }));
        const skipped = result.issues.find((i) => i.code === 'SCENE3D_TEXT_VISIBILITY_SKIPPED');
        expect(skipped).toBeTruthy();
        expect(skipped!.severity).toBe('warning');
        expect(result.stats.textObjects).toBe(1);
    });

    it('空文本不参与离屏', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'empty', text: '   ', position: [40, 40, 0], size: 0.35 },
            ],
        }));
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OFFSCREEN')).toBeFalsy();
    });
});

describe('重叠（overlap）', () => {
    it('静态文字重叠 → error SCENE3D_TEXT_OVERLAP', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'a', text: 'Hello', position: [0, 0, 0], size: 0.35 },
                { type: 'text', name: 'b', text: 'World', position: [0.02, 0, 0], size: 0.35 },
            ],
        }));
        const overlap = result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAP');
        expect(overlap).toBeTruthy();
        expect(overlap!.severity).toBe('error');
        expect(overlap!.message).toContain('a');
        expect(overlap!.message).toContain('b');
    });

    it('只在动画中途重叠（首尾分开）→ 检出一次', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'a', text: 'AAA', position: [0, 0, 0], size: 0.35 },
                { type: 'text', name: 'b', text: 'BBB', position: [1.2, 0, 0], size: 0.35 },
            ],
            animation: {
                duration: 2,
                fps: 30,
                tracks: [
                    { target: 'b', property: 'position.x', mode: 'absolute', ease: 'linear', keys: [[0, 1.2], [1, 0], [2, 1.2]] },
                ],
            },
        }));
        const overlaps = result.issues.filter((i) => i.code === 'SCENE3D_TEXT_OVERLAP');
        expect(overlaps.length).toBe(1);
        expect(overlaps[0].message).toContain('b');
    });
});

describe('遮挡（occlusion）', () => {
    it('前景不透明 box 遮挡文字 → warning SCENE3D_TEXT_OCCLUDED', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'sub', text: 'Subtitle', position: [0, 0, 0], size: 0.35 },
                { type: 'box', name: 'wall', size: 1, position: [0, 0, 3], material: { color: '#ff0000' } },
            ],
        }));
        const occluded = result.issues.find((i) => i.code === 'SCENE3D_TEXT_OCCLUDED');
        expect(occluded).toBeTruthy();
        expect(occluded!.severity).toBe('warning');
        expect(occluded!.message).toContain('sub');
        expect(occluded!.message).toContain('wall');
    });

    it('box 在文字后方 → 不误报遮挡', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'sub', text: 'Subtitle', position: [0, 0, 0], size: 0.35 },
                { type: 'box', name: 'back', size: 1, position: [0, 0, -1] },
            ],
        }));
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OCCLUDED')).toBeFalsy();
    });

    it('半透明几何（opacity<0.5）→ 不误报遮挡', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'sub', text: 'Subtitle', position: [0, 0, 0], size: 0.35 },
                { type: 'box', name: 'glass', size: 1, position: [0, 0, 3], material: { opacity: 0.3 } },
            ],
        }));
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OCCLUDED')).toBeFalsy();
    });

    it('尺度轨道使前景几何放大后遮住文字 → 仍能检出', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'sub', text: 'Subtitle', position: [0, 0, 0], size: 0.35 },
                { type: 'box', name: 'bin', size: 1, scale: [0.05, 0.05, 0.05], position: [0, 0, 3] },
            ],
            animation: {
                duration: 2,
                fps: 10,
                tracks: [
                    { target: 'bin', property: 'scale', ease: 'step', keys: [[0, [0.05, 0.05, 0.05]], [2, [1.5, 1.5, 1.5]]] },
                ],
            },
        }));
        const occluded = result.issues.find((i) => i.code === 'SCENE3D_TEXT_OCCLUDED');
        expect(occluded).toBeTruthy();
        expect(occluded!.message).toContain('bin');
        expect(occluded!.message).toContain('2.00');
    });
});

describe('离屏与画布裁字', () => {
    it('离屏只在晚期关键帧出现 → 仍能检出', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'fly', text: 'Bye', position: [0, 0, 0], size: 0.35 },
            ],
            animation: {
                duration: 2,
                fps: 30,
                tracks: [
                    { target: 'fly', property: 'position.x', mode: 'absolute', ease: 'linear', keys: [[0, 0], [1.9, 9]] },
                ],
            },
        }));
        const off = result.issues.find((i) => i.code === 'SCENE3D_TEXT_OFFSCREEN');
        expect(off).toBeTruthy();
        expect(off!.severity).toBe('error');
        expect(off!.message).toContain('fly');
    });

    it('超出 2048 画布宽度 → error SCENE3D_TEXT_CANVAS_CLAMP', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'long', text: 'A'.repeat(70), position: [0, 0, 0], size: 0.35 },
            ],
        }));
        const clamp = result.issues.find((i) => i.code === 'SCENE3D_TEXT_CANVAS_CLAMP');
        expect(clamp).toBeTruthy();
        expect(clamp!.severity).toBe('error');
    });
});

describe('轨道语义', () => {
    it('轨道生效前保持基准值（不被拽到首帧）', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 't', text: 'Hi', position: [0, 0, 0], size: 0.35 },
            ],
            animation: {
                duration: 2,
                fps: 30,
                tracks: [
                    { target: 't', property: 'position.x', mode: 'absolute', keys: [[1.9, 9]] },
                ],
            },
        }));
        // 1.9s 才把对象拉到 x=9 → 离屏应在 1.9s 附近首次出现，而非 t=0
        const off = result.issues.find((i) => i.code === 'SCENE3D_TEXT_OFFSCREEN');
        expect(off).toBeTruthy();
        expect(off!.message).toContain('1.9');
    });

    it('text 轨道换字 → stats.textTrackChanges > 0', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'cap', text: 'step 1', position: [0, 0, 0], size: 0.35 },
            ],
            animation: {
                duration: 2,
                fps: 30,
                tracks: [
                    { target: 'cap', property: 'text', keys: [[0.5, 'step 2'], [1.5, 'step 3']] },
                ],
            },
        }));
        expect(result.stats.textTrackChanges).toBeGreaterThan(0);
    });
});

describe('counting 字幕带（回归用户真实场景，不应误报）', () => {
    it('title/counter/caption/phase 纵向间隔 0.54~0.56、size 0.48~0.6 → 零 overlap / offscreen / too_small', () => {
        const cam = { position: [0, 0, 8], target: [0, 0, 0], fov: 40 };
        const result = analyzeScene3dTextVisibility(scene({
            camera: cam,
            objects: [
                { type: 'text', name: 'title', text: '计数排序 Counting Sort', position: [0, 1.5, 0], size: 0.6 },
                { type: 'text', name: 'counter', text: 'i = 00', position: [0, 0.95, 0], size: 0.5 },
                { type: 'text', name: 'caption', text: '统计每个元素出现次数', position: [0, 0.4, 0], size: 0.54 },
                { type: 'text', name: 'phase', text: 'Phase 1 / 4', position: [0, -0.15, 0], size: 0.48 },
            ],
            animation: {
                duration: 3,
                fps: 30,
                tracks: [
                    { target: 'counter', property: 'text', keys: [[0, 'i = 00'], [1, 'i = 05'], [2, 'i = 09']] },
                    { target: 'phase', property: 'text', keys: [[1.5, 'Phase 2 / 4']] },
                ],
            },
        }));
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAP')).toBeFalsy();
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OFFSCREEN')).toBeFalsy();
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_TOO_SMALL')).toBeFalsy();
    });
});

describe('性能与上限', () => {
    it('100 文本 + 30 几何：采样受 maxSamples 约束，返回 stats 完整', () => {
        const objects: any[] = [];
        for (let i = 0; i < 100; i += 1) {
            objects.push({
                type: 'text',
                name: `t${i}`,
                text: `label-${i}`,
                position: [((i % 10) - 5) * 0.25, (((i / 10) | 0) - 5) * 0.25, 0],
                size: 0.2,
            });
        }
        for (let i = 0; i < 30; i += 1) {
            objects.push({ type: 'box', name: `g${i}`, size: 0.1, position: [((i % 6) - 3) * 0.3, (((i / 6) | 0) - 2) * 0.3, 3] });
        }
        const tracks = objects.filter((o) => o.type === 'text').slice(0, 50).map((o, idx) => ({
            target: o.name,
            property: 'position.x',
            mode: 'offset' as const,
            keys: [[0, 0], [idx * 0.1 + 0.1, 0.02], [8, -0.02]],
        }));
        const start = Date.now();
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects,
            animation: { duration: 8, fps: 60, tracks },
        }), { maxSamples: 192 });
        const elapsed = Date.now() - start;
        expect(result.stats.sampledTimes).toBeLessThanOrEqual(192);
        expect(result.stats.textObjects).toBe(100);
        expect(elapsed).toBeLessThan(5000);
    });
});

describe('与运行时的语义对齐（第 63 轮）', () => {
    it('非 billboard 文字按自身旋转投影：绕 X 转 90° 后高度塌陷 → TOO_SMALL', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                // 立着的面板：高度正常
                { type: 'text', name: 'upright', text: 'Hello', position: [-1.2, 0, 0], size: 0.35, billboard: false },
                // 平躺的面板（绕 X 90°）：从正前方只能看到一条线
                { type: 'text', name: 'flat', text: 'Hello', position: [1.2, 0, 0], size: 0.35, billboard: false, rotation: [90, 0, 0] },
            ],
        }));
        const tiny = result.issues.filter((i) => i.code === 'SCENE3D_TEXT_TOO_SMALL');
        expect(tiny.map((i) => i.message).join('\n')).toContain('flat');
        expect(tiny.map((i) => i.message).join('\n')).not.toContain('upright');
    });

    it('数字型 text 与运行时 String() 一致：参与重叠判定', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'num', text: 123, position: [0, 0, 0], size: 0.35 },
                { type: 'text', name: 'str', text: '456', position: [0.02, 0, 0], size: 0.35 },
            ],
        }));
        expect(result.stats.textObjects).toBe(2);
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAP')).toBeTruthy();
    });

    it('标量 scale 关键帧 0 被运行时丢弃 → 静态分析同样不缩短文字', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [{ type: 'text', name: 'a', text: 'Hello', position: [0, 0, 0], size: 0.35 }],
            animation: {
                duration: 2,
                fps: 30,
                tracks: [{ target: 'a', property: 'scale', keys: [[0, 1], [1, 0], [2, 1]] }],
            },
        }));
        // 运行时 parseTrackValue 对标量 scale 只接受 >0，0 键被丢弃后轨道退化为 [[0,1]]
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_TOO_SMALL')).toBeFalsy();
    });

    it('超出分析上限必须告警，不能静默只查前 256 个', () => {
        const objects: any[] = [];
        for (let i = 0; i < 260; i += 1) {
            objects.push({ type: 'text', name: `t${i}`, text: `x${i}`, position: [0, 0, 0], size: 0.02 });
        }
        const result = analyzeScene3dTextVisibility(scene({ camera: CAM6, objects }));
        expect(result.stats.textObjects).toBe(256);
        const truncated = result.issues.find((i) => i.code === 'SCENE3D_TEXT_VISIBILITY_TRUNCATED');
        expect(truncated).toBeTruthy();
        expect(truncated!.severity).toBe('warning');
        expect(truncated!.message).toContain('4');
    });

    it('128 文字 + 128 几何 × 10s：排序 + 位图去重后远低于旧 O(n²) 实现（实测 725ms → 68ms）', () => {
        const objects: any[] = [];
        for (let i = 0; i < 128; i += 1) {
            objects.push({
                type: 'text',
                name: `t${i}`,
                text: `标签${i}`,
                position: [((i % 16) - 8), ((i / 16) | 0) * 0.4, 0],
                size: 0.3,
                padding: 8,
            });
        }
        for (let i = 0; i < 128; i += 1) {
            objects.push({
                type: 'box',
                name: `g${i}`,
                size: [0.5, 0.5, 0.5],
                position: [((i % 16) - 8), ((i / 16) | 0) * 0.4, -2],
            });
        }
        const tracks = objects.filter((o) => o.type === 'text').map((o) => ({
            target: o.name,
            property: 'position.y',
            keys: [[0, 0], [10, -3]],
            ease: 'inOut' as const,
        }));
        const start = Date.now();
        const result = analyzeScene3dTextVisibility(scene({
            camera: { position: [0, 0.5, 12], target: [0, 0.5, 0], fov: 40 },
            objects,
            animation: { duration: 10, fps: 30, tracks },
        }));
        const elapsed = Date.now() - start;
        expect(result.stats.sampledTimes).toBeGreaterThan(0);
        expect(elapsed).toBeLessThan(2000);
    });
});

describe('文字压在实体几何上（版式拦截）', () => {
    it('标签直接压在球体上 → error SCENE3D_TEXT_OVERLAPS_GEOMETRY', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'label', text: 'No.1 炼化及贸易', position: [0, 0, 0], size: 0.35 },
                { type: 'sphere', name: 'ball', radius: 0.5, position: [0, 0, -0.3] },
            ],
        }));
        const issue = result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAPS_GEOMETRY');
        expect(issue).toBeTruthy();
        expect(issue!.severity).toBe('error');
        expect(issue!.message).toContain('label');
        expect(issue!.message).toContain('ball');
        expect(issue!.message).toContain('不应该这样绘制 3D 图');
        expect(issue!.fix).toContain('上方');
        expect(issue!.fix).toContain('间隙');
    });

    it('标签抬到球体上方并留出间隙 → 不误报', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'label', text: 'No.1 炼化及贸易', position: [0, 0.75, 0], size: 0.35 },
                { type: 'sphere', name: 'ball', radius: 0.3, position: [0, 0, -0.3] },
            ],
        }));
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAPS_GEOMETRY')).toBeFalsy();
    });

    it('球体在文字后方远处（近表面比文字远超过 0.4m）→ 不误报', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'label', text: 'Hello', position: [0, 0, 0], size: 0.35 },
                { type: 'sphere', name: 'far-ball', radius: 0.5, position: [0, 0, -1.5] },
            ],
        }));
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAPS_GEOMETRY')).toBeFalsy();
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OCCLUDED')).toBeFalsy();
    });

    it('半透明球体 → 不误报（贴图/玻璃类装饰不按不透明压盖处理）', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'label', text: 'Hello', position: [0, 0, 0], size: 0.35 },
                { type: 'sphere', name: 'glass-ball', radius: 0.5, position: [0, 0, -0.3], material: { opacity: 0.3 } },
            ],
        }));
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAPS_GEOMETRY')).toBeFalsy();
    });

    it('背景 plane 上的文字 → 不误报（背景板/地面是正常用法）', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'title', text: 'Hello', position: [0, 0, 0], size: 0.35 },
                { type: 'plane', name: 'backdrop', width: 4, height: 4, position: [0, 0, 0] },
            ],
        }));
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAPS_GEOMETRY')).toBeFalsy();
    });

    it('几何在文字前方仍是 OCCLUDED（warning），不会同时报压盖（error）', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'sub', text: 'Subtitle', position: [0, 0, 0], size: 0.35 },
                { type: 'box', name: 'wall', size: 1, position: [0, 0, 3] },
            ],
        }));
        expect(result.issues.filter((i) => i.code === 'SCENE3D_TEXT_OCCLUDED').length).toBe(1);
        expect(result.issues.find((i) => i.code === 'SCENE3D_TEXT_OVERLAPS_GEOMETRY')).toBeFalsy();
    });

    it('动画中途标签滑到球体上 → 整条时间轴采样后仍能检出', () => {
        const result = analyzeScene3dTextVisibility(scene({
            camera: CAM6,
            objects: [
                { type: 'text', name: 'label', text: 'Hello', position: [0, 1.2, 0], size: 0.35 },
                { type: 'sphere', name: 'ball', radius: 0.4, position: [0, 0, -0.3] },
            ],
            animation: {
                duration: 2,
                fps: 30,
                tracks: [{ target: 'label', property: 'position.y', keys: [[0, 1.2], [1, 0], [2, 1.2]], ease: 'linear' }],
            },
        }));
        const issues = result.issues.filter((i) => i.code === 'SCENE3D_TEXT_OVERLAPS_GEOMETRY');
        expect(issues.length).toBe(1);
        expect(issues[0].severity).toBe('error');
    });
});
