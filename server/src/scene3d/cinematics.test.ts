import { describe, expect, it } from 'vitest';
import {
    buildConcatFilter,
    buildShotSegments,
    buildSrt,
    buildXfadePlan,
    normalizeShots,
    normalizeSubtitles,
    pickKeyframeTimes,
    totalShotDuration,
} from './cinematics.js';

describe('scene3d 多镜头时间线', () => {
    it('normalizeShots 缺省补全并校验非法输入', () => {
        const empty = normalizeShots(undefined);
        expect(empty.shots).toEqual([]);
        expect(empty.errors).toEqual([]);

        const ok = normalizeShots([
            { name: 'a', duration: 2 },
            { duration: 3, transition: 'fade', transitionDuration: 0.5, camera: { fov: 30 } },
        ]);
        expect(ok.errors).toEqual([]);
        expect(ok.shots).toHaveLength(2);
        expect(ok.shots[0]).toMatchObject({ name: 'a', duration: 2, transition: 'cut', transitionDuration: 0 });
        expect(ok.shots[1]).toMatchObject({ name: 'shot-2', transition: 'fade', transitionDuration: 0.5 });
        expect(ok.shots[1].camera).toEqual({ fov: 30 });

        expect(normalizeShots('x').errors[0]).toMatch(/数组/);
        expect(normalizeShots([]).errors[0]).toMatch(/至少/);
        expect(normalizeShots([{ duration: 0 }]).errors[0]).toMatch(/duration/);
        expect(normalizeShots([{ duration: 999 }]).errors[0]).toMatch(/duration/);
        expect(normalizeShots([{ duration: 1, transition: 'wipe' }]).errors[0]).toMatch(/transition/);
        expect(normalizeShots([{ duration: 1, transition: 'fade', transitionDuration: 3 }]).errors[0]).toMatch(/不能超过/);
        expect(normalizeShots([{ duration: 1, transition: 'fade', transitionDuration: 'x' }]).errors[0]).toMatch(/transitionDuration/);
        expect(normalizeShots([{ duration: 1, transition: 'cut', transitionDuration: 0.4 }]).shots[0].transitionDuration).toBe(0);
    });

    it('buildShotSegments 逐镜头展开帧区间且首尾相接', () => {
        const { shots } = normalizeShots([{ duration: 2 }, { duration: 1.5 }, { duration: 1 }]);
        const segments = buildShotSegments(shots, 30);
        expect(segments.map((segment) => segment.frameCount)).toEqual([60, 45, 30]);
        expect(segments.map((segment) => segment.startFrame)).toEqual([0, 60, 105]);
        expect(segments.map((segment) => segment.startTime)).toEqual([0, 2, 3.5]);
        expect(totalShotDuration(shots)).toBeCloseTo(4.5, 6);
        // 非法 fps 回退到 30fps，而不是退化成单帧
        expect(buildShotSegments(shots, 0)[0].frameCount).toBe(60);
    });

    it('buildXfadePlan：无转场返回 null，有转场时 offset 与总时长正确', () => {
        const cutOnly = buildShotSegments(normalizeShots([{ duration: 2 }, { duration: 2 }]).shots, 30);
        expect(buildXfadePlan(cutOnly)).toBeNull();
        expect(buildXfadePlan(cutOnly.slice(0, 1))).toBeNull();

        const { shots } = normalizeShots([
            { duration: 3, transition: 'fade', transitionDuration: 1 },
            { duration: 2, transition: 'dissolve', transitionDuration: 0.5 },
            { duration: 2 },
        ]);
        const segments = buildShotSegments(shots, 30);
        const plan = buildXfadePlan(segments);
        expect(plan).not.toBeNull();
        expect(plan!.outDuration).toBeCloseTo(3 + 2 + 2 - 1 - 0.5, 5);
        // 第一段 offset = 3 - 1；合成流长 4 后再减 0.5 → 3.5
        expect(plan!.filter).toContain('offset=2.000');
        expect(plan!.filter).toContain('offset=3.500');
        expect(plan!.filter).toContain('[0:v][1:v]');
        expect(plan!.filter).toContain('[v0][2:v]');
        // 转场归属当前镜头：fade 属于镜头 0，dissolve 属于镜头 1
        expect(plan!.filter).toContain('xfade=transition=fade:duration=1.000:offset=2.000');
        expect(plan!.filter).toContain('xfade=transition=dissolve:duration=0.500:offset=3.500');

        // 混合链里的 cut 以 1 帧交叉近似硬切，不会生成 duration=0 的非法滤镜
        const mixed = buildShotSegments(normalizeShots([
            { duration: 2, transition: 'fade', transitionDuration: 0.5 },
            { duration: 2 },
            { duration: 2 },
        ]).shots, 30);
        const mixedPlan = buildXfadePlan(mixed);
        expect(mixedPlan).not.toBeNull();
        expect(mixedPlan!.filter).not.toContain('duration=0.000');
        expect(mixedPlan!.filter).toContain('duration=0.033');
    });

    it('buildConcatFilter / buildSrt / pickKeyframeTimes', () => {
        expect(buildConcatFilter(3)).toBe('[0:v][1:v][2:v]concat=n=3:v=1:a=0[vout]');
        const srt = buildSrt([{ text: '第一句', start: 0, end: 1.5 }, { text: '第二句', start: 2, end: 3 }]);
        expect(srt).toContain('1\n00:00:00,000 --> 00:00:01,500\n第一句');
        expect(srt).toContain('2\n00:00:02,000 --> 00:00:03,000\n第二句');
        expect(pickKeyframeTimes(8, 4)).toEqual([0, 2, 4, 6]);
        expect(pickKeyframeTimes(0, 4)).toEqual([0]);
        expect(pickKeyframeTimes(5, 0)).toEqual([0]);
        expect(pickKeyframeTimes(5, 999)).toHaveLength(24);
    });

    it('normalizeSubtitles 校验文本与时间区间', () => {
        expect(normalizeSubtitles(undefined).subtitles).toEqual([]);
        expect(normalizeSubtitles('x').errors[0]).toMatch(/数组/);
        const ok = normalizeSubtitles([{ text: ' hi ', start: 0, end: 1 }]);
        expect(ok.errors).toEqual([]);
        expect(ok.subtitles[0]).toEqual({ text: 'hi', start: 0, end: 1 });
        expect(normalizeSubtitles([{ text: '', start: 0, end: 1 }]).errors[0]).toMatch(/text/);
        expect(normalizeSubtitles([{ text: 'a', start: 1, end: 1 }]).errors[0]).toMatch(/start\/end/);
        expect(normalizeSubtitles([{ text: 'a', start: -1, end: 1 }]).errors[0]).toMatch(/start\/end/);
    });
});
