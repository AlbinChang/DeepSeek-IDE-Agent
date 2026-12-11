import { describe, expect, it } from 'vitest';
import { blenderSceneToScene3d, convertEuler, lensToFov, Scene3dConversionError, toYUp } from '@/blender/sceneToScene3d.js';
import { validateScene3dSpec } from '@/scene3d/spec.js';

/**
 * 阶段 1：Blender 场景描述 → scene3d 规格。
 * 重点不是字段搬运，而是轴系（Z-up → Y-up）与欧拉约定（Rz·Ry·Rx → Rx·Ry·Rz）的正确性，
 * 错一项预览就会“躺倒”或姿态错误，但校验器不会报错。
 */
describe('sceneToScene3d（光栅预览转换）', () => {
    const applyMatrix = (m: number[], v: number[]) => [
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    ];
    const eulerXYZ = (euler: number[]) => {
        const [x, y, z] = euler;
        const cx = Math.cos(x); const sx = Math.sin(x);
        const cy = Math.cos(y); const sy = Math.sin(y);
        const cz = Math.cos(z); const sz = Math.sin(z);
        // three 'XYZ'：R = Rx·Ry·Rz
        return [
            cy * cz, -cy * sz, sy,
            cx * sz + sx * sy * cz, cx * cz - sx * sy * sz, -sx * cy,
            sx * sz - cx * sy * cz, sx * cz + cx * sy * sz, cx * cy,
        ];
    };

    it('轴向转换：(x,y,z) → (x, z, -y)', () => {
        expect(toYUp([1, 2, 3])).toEqual([1, 3, -2]);
    });

    it('焦距换算：50mm → 约 39.6°', () => {
        expect(lensToFov(50)).toBeCloseTo(39.598, 2);
        expect(lensToFov(18)).toBeCloseTo(90, 1);
    });

    it('欧拉转换满足基变换恒等式 C·R·v == R\'·(C·v)', () => {
        const cases = [
            [Math.PI / 2, 0, 0],
            [0, Math.PI / 3, 0],
            [0, 0, Math.PI / 4],
            [0.3, -0.7, 1.1],
        ];
        const vectors = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.2, -0.5, 0.8]];
        for (const rotation of cases) {
            const converted = convertEuler(rotation);
            const convertedMatrix = eulerXYZ(converted);
            for (const v of vectors) {
                const viaBlender = applyMatrix(
                    (() => {
                        const [x, y, z] = rotation;
                        const cx = Math.cos(x); const sx = Math.sin(x);
                        const cy = Math.cos(y); const sy = Math.sin(y);
                        const cz = Math.cos(z); const sz = Math.sin(z);
                        // Blender 'XYZ'：R = Rz·Ry·Rx
                        return [
                            cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx,
                            sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx,
                            -sy, cy * sx, cy * cx,
                        ];
                    })(),
                    v,
                );
                const expected = toYUp(viaBlender);
                const actual = applyMatrix(convertedMatrix, toYUp(v));
                for (let i = 0; i < 3; i += 1) {
                    expect(actual[i]).toBeCloseTo(expected[i], 4);
                }
            }
        }
    });

    it('图元映射与 Blender 默认尺寸对齐', () => {
        const { spec } = blenderSceneToScene3d(
            { objects: [{ type: 'cube' }, { type: 'sphere' }, { type: 'torus' }] },
            undefined,
            { width: 256, height: 256 },
        );
        expect(spec.objects[0]).toMatchObject({ type: 'box', size: 1 });
        expect(spec.objects[1]).toMatchObject({ type: 'sphere', radius: 0.5 });
        expect(spec.objects[2]).toMatchObject({ type: 'torus', radius: 0.5, tube: 0.2 });
    });

    it('转换结果能通过 scene3d 校验器', () => {
        const { spec } = blenderSceneToScene3d({
            objects: [
                { type: 'cube', location: [1, 1, 0], rotation: [0, 0, 0.5], color: [1, 0.2, 0.2], metallic: 0.2, roughness: 0.6 },
                { type: 'plane', scale: [4, 4, 1] },
            ],
            lights: [
                { type: 'sun', energy: 3, color: [1, 1, 1] },
                { type: 'point', location: [2, 2, 2], energy: 50 },
            ],
            world: { color: [0.1, 0.1, 0.2], strength: 0.4 },
        }, { location: [5, 5, 5], target: [0, 0, 0], lens: 35 }, { width: 320, height: 240 });
        const validation = validateScene3dSpec(spec);
        expect(validation.ok).toBe(true);
        expect(validation.errors).toEqual([]);
    });

    it('材质落在 object.material 下（顶层 color 会被 scene-runtime 忽略）', () => {
        const { spec } = blenderSceneToScene3d({
            objects: [{
                type: 'cube',
                color: [1, 0.2, 0.2],
                metallic: 0.2,
                roughness: 0.6,
                emission: [1, 0, 0],
                emissionStrength: 5,
            }],
        }, undefined, { width: 64, height: 64 });
        const cube = (spec.objects as any[])[0];
        expect(cube.color).toBeUndefined();
        expect(cube.metalness).toBeUndefined();
        expect(String(cube.material?.color).toLowerCase()).toBe('#ff3333');
        expect(String(cube.material?.emissive).toLowerCase()).toBe('#ff0000');
        expect(cube.material?.metalness).toBe(0.2);
        expect(cube.material?.roughness).toBe(0.6);
        expect(cube.material?.emissiveIntensity).toBe(5);
    });

    it('rotation 以「度」落规格（scene-runtime 会再乘 DEG2RAD）', () => {
        const { spec } = blenderSceneToScene3d({
            objects: [{ type: 'cube', rotation: [0, 0, Math.PI / 2] }],
        }, undefined, { width: 64, height: 64 });
        const rotation = (spec.objects as any[])[0]?.rotation as number[] | undefined;
        expect(rotation).toBeDefined();
        const maxAbs = Math.max(...rotation!.map((v) => Math.abs(v)));
        expect(maxAbs).toBeCloseTo(90, 1);
    });

    it('每种图元单独转换后都能通过校验', () => {
        for (const type of ['cube', 'sphere', 'cylinder', 'cone', 'plane', 'torus']) {
            const { spec } = blenderSceneToScene3d({ objects: [{ type }] }, undefined, { width: 128, height: 128 });
            const validation = validateScene3dSpec(spec);
            expect(validation.ok, `${type} 转换后未通过校验`).toBe(true);
        }
    });

    it('monkey 等不支持的图元明确报错并提示改用 cycles', () => {
        expect(() => blenderSceneToScene3d(
            { objects: [{ type: 'monkey', name: 'Suzanne' }] },
            undefined,
            { width: 64, height: 64 },
        )).toThrowError(Scene3dConversionError);
        try {
            blenderSceneToScene3d({ objects: [{ type: 'monkey' }] }, undefined, { width: 64, height: 64 });
        } catch (error) {
            expect((error as Scene3dConversionError).code).toBe('RASTER_UNSUPPORTED_OBJECT');
            expect((error as Error).message).toContain('engine=cycles');
        }
    });

    it('sun 映射为 directional 并带 target；面积光退化为点光并给 warning', () => {
        const { spec, warnings } = blenderSceneToScene3d({
            lights: [{ type: 'sun', energy: 3 }, { type: 'area', location: [0, 0, 5], energy: 200 }],
        }, undefined, { width: 64, height: 64 });
        expect(spec.lights[0]).toMatchObject({ type: 'directional', target: [0, 0, 0] });
        expect(spec.lights[1]).toMatchObject({ type: 'point', intensity: 100 });
        expect(warnings.some((line) => line.includes('面积光'))).toBe(true);
        expect(warnings.some((line) => line.includes('已截断'))).toBe(true);
    });

    it('world 映射为 ambient 光；无相机时不写 camera 字段', () => {
        const { spec } = blenderSceneToScene3d({ world: { color: [1, 1, 1], strength: 0.5 } }, undefined, { width: 64, height: 64 });
        const ambient = spec.lights.find((light: any) => light.type === 'ambient');
        expect(ambient).toMatchObject({ color: '#ffffff', intensity: 0.5 });
        expect(spec.camera).toBeUndefined();
    });

    it('相机 location/target 走轴系转换，lens 转 fov', () => {
        const { spec } = blenderSceneToScene3d({ objects: [{ type: 'cube' }] }, { location: [0, -5, 2], target: [0, 0, 0], lens: 50 }, { width: 64, height: 64 });
        expect(spec.camera.position).toEqual([0, 2, 5]);
        expect(spec.camera.target).toEqual([0, 0, 0]);
        expect(spec.camera.fov).toBeCloseTo(39.598, 2);
    });
});