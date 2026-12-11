import { describe, expect, it } from 'vitest';
import {
    clamp01,
    easeProgress,
    evaluateCameraMotion,
    grainSeed,
    hash01,
    particleField,
    valueNoise,
    type CameraPose,
} from './cinematics';

const BASE: CameraPose = { position: [0, 2, 10], target: [0, 0, 0], fov: 40, roll: 0 };

describe('cinematics 纯函数', () => {
    it('hash01 / valueNoise 确定性且落在 [0,1)', () => {
        for (let index = 0; index < 200; index += 1) {
            const first = hash01(index, 7);
            const second = hash01(index, 7);
            expect(first).toBe(second);
            expect(first).toBeGreaterThanOrEqual(0);
            expect(first).toBeLessThan(1);
        }
        expect(hash01(1, 1)).not.toBe(hash01(1, 2));
        for (let step = 0; step < 50; step += 1) {
            const x = step * 0.37;
            const value = valueNoise(x, 3);
            expect(value).toBe(valueNoise(x, 3));
            expect(value).toBeGreaterThanOrEqual(0);
            expect(value).toBeLessThan(1);
        }
    });

    it('easeProgress 端点与单调性', () => {
        for (const ease of ['linear', 'in', 'out', 'inOut'] as const) {
            expect(easeProgress(ease, 0)).toBeCloseTo(0, 6);
            expect(easeProgress(ease, 1)).toBeCloseTo(1, 6);
            let previous = -1;
            for (let step = 0; step <= 20; step += 1) {
                const value = easeProgress(ease, step / 20);
                expect(value).toBeGreaterThanOrEqual(previous - 1e-9);
                previous = value;
            }
        }
        expect(clamp01(Number.NaN)).toBe(0);
        expect(clamp01(5)).toBe(1);
    });

    it('orbit 运镜：起止角度、同一 t 同一结果、越界钳制', () => {
        const motion = { type: 'orbit' as const, radius: 10, height: 2, angle: 90, ease: 'linear' as const };
        // 基准位姿在 +Z 方向（atan2(dz, dx) = 90°），环绕 90° 后落到 -X 方向
        const start = evaluateCameraMotion(motion, 0, BASE, 8);
        expect(start.position[0]).toBeCloseTo(0, 5);
        expect(start.position[1]).toBeCloseTo(2, 5);
        expect(start.position[2]).toBeCloseTo(10, 5);
        const end = evaluateCameraMotion(motion, 8, BASE, 8);
        expect(end.position[0]).toBeCloseTo(-10, 5);
        expect(end.position[2]).toBeCloseTo(0, 5);
        const mid = evaluateCameraMotion(motion, 4, BASE, 8);
        expect(mid).toEqual(evaluateCameraMotion(motion, 4, BASE, 8));
        const radiusAtMid = Math.hypot(mid.position[0], mid.position[2]);
        expect(radiusAtMid).toBeCloseTo(10, 5);
        const beyond = evaluateCameraMotion(motion, 100, BASE, 8);
        expect(beyond.position).toEqual(end.position);
    });

    it('dolly 推近：沿视线方向、终点距离缩短', () => {
        const motion = { type: 'dolly' as const, distance: 4, ease: 'linear' as const };
        const start = evaluateCameraMotion(motion, 0, BASE, 6);
        const end = evaluateCameraMotion(motion, 6, BASE, 6);
        expect(start.position).toEqual(BASE.position);
        const startDistance = Math.hypot(...start.position);
        const endDistance = Math.hypot(...end.position);
        expect(endDistance).toBeCloseTo(startDistance - 4, 5);
        expect(end.target).toEqual(BASE.target);
    });

    it('crane 摇臂：只抬升高度，target 不变', () => {
        const motion = { type: 'crane' as const, height: 5, ease: 'linear' as const };
        const end = evaluateCameraMotion(motion, 6, BASE, 6);
        expect(end.position[0]).toBeCloseTo(BASE.position[0], 6);
        expect(end.position[1]).toBeCloseTo(BASE.position[1] + 5, 6);
        expect(end.position[2]).toBeCloseTo(BASE.position[2], 6);
        expect(end.target).toEqual(BASE.target);
    });

    it('handheld 手持：确定性抖动且幅度有界', () => {
        const motion = { type: 'handheld' as const, amplitude: 0.1, frequency: 2, seed: 5 };
        const first = evaluateCameraMotion(motion, 1.234, BASE, 6);
        const second = evaluateCameraMotion(motion, 1.234, BASE, 6);
        expect(first).toEqual(second);
        for (let step = 0; step < 100; step += 1) {
            const pose = evaluateCameraMotion(motion, step * 0.05, BASE, 6);
            for (let axis = 0; axis < 3; axis += 1) {
                expect(Math.abs(pose.position[axis] - BASE.position[axis])).toBeLessThanOrEqual(0.1 + 1e-9);
            }
            expect(Math.abs(pose.roll)).toBeLessThanOrEqual(0.4 + 1e-9);
        }
        // 不同种子给出不同抖动
        const other = evaluateCameraMotion({ ...motion, seed: 6 }, 1.234, BASE, 6);
        expect(other.position).not.toEqual(first.position);
    });

    it('particleField：数量钳制、确定性、位置与粒径合法', () => {
        const spec = { count: 500, seed: 3, radius: 4, size: 0.1, drift: 0.5, twinkle: 0.5 };
        const a = particleField(spec, 2.5);
        const b = particleField(spec, 2.5);
        expect(a.positions.length).toBe(1500);
        expect(a.sizes.length).toBe(500);
        expect(Array.from(a.positions)).toEqual(Array.from(b.positions));
        expect(Array.from(a.sizes)).toEqual(Array.from(b.sizes));
        for (let index = 0; index < a.positions.length; index += 1) {
            expect(Number.isFinite(a.positions[index])).toBe(true);
            expect(Math.abs(a.positions[index])).toBeLessThanOrEqual(4 + 1e-6);
        }
        for (const size of a.sizes) expect(size).toBeGreaterThan(0);
        const moved = particleField(spec, 3.5);
        expect(Array.from(moved.positions)).not.toEqual(Array.from(a.positions));
        expect(particleField({ count: 999_999 }, 0).positions.length).toBe(60_000);
        expect(particleField({ count: -5 }, 0).positions.length).toBe(0);
    });

    it('grainSeed 按帧号派生，逐帧可复现', () => {
        expect(grainSeed(1, 30)).toBe(30);
        expect(grainSeed(1.5, 30)).toBe(45);
        expect(grainSeed(1.5, 30)).toBe(grainSeed(1.5, 30));
        expect(grainSeed(0, 30)).toBe(0);
        expect(grainSeed(Number.NaN, 30)).toBe(0);
    });
});
