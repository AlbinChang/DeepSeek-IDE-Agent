/**
 * Blender 场景描述 → scene3d 规格（阶段 1：光栅预览通路）。
 *
 * 两个关键差异必须处理，否则预览是错的：
 * 1. **轴系**：Blender 是 Z-up，scene3d（three.js）是 Y-up。位置 (x,y,z) → (x, z, -y)；
 *    旋转要按基变换 R' = C·R·Cᵀ 再转回欧拉，不能只交换分量。
 * 2. **欧拉约定**：Blender 'XYZ' 的矩阵是 R = Rz·Ry·Rx；three 的 'XYZ' 是 R = Rx·Ry·Rz。
 *    所以必须走“矩阵中转”，直接复用分量会得到错误姿态。
 *
 * 图元尺寸按 bpy_worker.py 的默认参数对齐，保证同一 scene 在两条通路上大小一致。
 */
import { SCENE3D_SCHEMA } from '@/scene3d/spec.js';
import type { BlenderCameraSpec, BlenderLightSpec, BlenderSceneObjectSpec, BlenderSceneSpec } from './blenderProtocol.js';

export class Scene3dConversionError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = 'Scene3dConversionError';
        this.code = code;
    }
}

const OBJECT_TYPE_MAP: Record<string, string> = {
    cube: 'box',
    sphere: 'sphere',
    cylinder: 'cylinder',
    cone: 'cone',
    plane: 'plane',
    torus: 'torus',
};

/** 与 bpy_worker.py 的 primitive_*_add 默认参数对齐 */
const PRIMITIVE_SIZE_FIELDS: Record<string, Record<string, number>> = {
    box: { size: 1 },
    sphere: { radius: 0.5 },
    cylinder: { radiusTop: 0.5, radiusBottom: 0.5, height: 1 },
    cone: { radius: 0.5, height: 1 },
    plane: { size: 1 },
    torus: { radius: 0.5, tube: 0.2 },
};

type Mat3 = [number, number, number, number, number, number, number, number, number];

/** Blender(Z-up) → scene3d(Y-up) 的点变换 */
export function toYUp(vector: number[]): [number, number, number] {
    const x = Number(vector[0]) || 0;
    const y = Number(vector[1]) || 0;
    const z = Number(vector[2]) || 0;
    // 归掉 -0：JSON 里虽等价于 0，但会让断言与调试输出变得困惑
    return [x, z, y === 0 ? 0 : -y];
}

/** 归掉 -0，保持 spec 里的数值干净 */
function noNegativeZero(value: number): number {
    return Object.is(value, -0) ? 0 : value;
}

/** 基变换矩阵 C：(x,y,z) → (x,z,-y) */
const BASIS: Mat3 = [1, 0, 0, 0, 0, 1, 0, -1, 0];
const BASIS_T: Mat3 = [1, 0, 0, 0, 0, -1, 0, 1, 0];

function matMul(a: Mat3, b: Mat3): Mat3 {
    const out = new Array(9).fill(0) as Mat3;
    for (let row = 0; row < 3; row += 1) {
        for (let col = 0; col < 3; col += 1) {
            out[row * 3 + col] = a[row * 3] * b[col]
                + a[row * 3 + 1] * b[3 + col]
                + a[row * 3 + 2] * b[6 + col];
        }
    }
    return out;
}

/** Blender 'XYZ' 欧拉：R = Rz·Ry·Rx */
function blenderEulerToMatrix(rotation: number[]): Mat3 {
    const rx = Number(rotation?.[0]) || 0;
    const ry = Number(rotation?.[1]) || 0;
    const rz = Number(rotation?.[2]) || 0;
    const cx = Math.cos(rx); const sx = Math.sin(rx);
    const cy = Math.cos(ry); const sy = Math.sin(ry);
    const cz = Math.cos(rz); const sz = Math.sin(rz);
    return [
        cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx,
        sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx,
        -sy, cy * sx, cy * cx,
    ];
}

/** three 'XYZ' 欧拉：R = Rx·Ry·Rz */
function matrixToThreeEuler(m: Mat3): [number, number, number] {
    const sy = Math.max(-1, Math.min(1, m[2]));
    const y = Math.asin(sy);
    if (Math.abs(sy) < 0.999999) {
        return [Math.atan2(-m[5], m[8]), y, Math.atan2(-m[1], m[0])];
    }
    // 万向锁：z 归零，姿态交给 x
    return [Math.atan2(m[7], m[4]), y, 0];
}

/** Blender 欧拉 → scene3d 欧拉（含 Z-up→Y-up 轴系变换） */
export function convertEuler(rotation: number[] | undefined): [number, number, number] {
    if (!Array.isArray(rotation) || rotation.length < 3) return [0, 0, 0];
    const blender = blenderEulerToMatrix(rotation);
    const converted = matMul(matMul(BASIS, blender), BASIS_T);
    const euler = matrixToThreeEuler(converted);
    return [
        noNegativeZero(Number(euler[0].toFixed(6))),
        noNegativeZero(Number(euler[1].toFixed(6))),
        noNegativeZero(Number(euler[2].toFixed(6))),
    ];
}

/** 焦距(mm) → 水平视场角(度)，按 36mm 全画幅 */
export function lensToFov(lens: number | undefined): number {
    const focal = Number.isFinite(lens) && Number(lens) > 0 ? Number(lens) : 50;
    const fov = 2 * Math.atan(18 / focal) * (180 / Math.PI);
    return Math.max(5, Math.min(120, Number(fov.toFixed(3))));
}

function rgbToHex(color: number[] | undefined): string | null {
    if (!Array.isArray(color) || color.length < 3) return null;
    const channel = (value: number) => {
        const clamped = Math.max(0, Math.min(1, Number(value) || 0));
        return Math.round(clamped * 255).toString(16).padStart(2, '0');
    };
    return `#${channel(color[0])}${channel(color[1])}${channel(color[2])}`;
}

const LIGHT_TYPE_MAP: Record<string, string> = {
    sun: 'directional',
    point: 'point',
    spot: 'spot',
    // scene3d 没有面积光，退化为点光（会在 warnings 里说明）
    area: 'point',
};

const DEFAULT_SUN_POSITION: [number, number, number] = [4, 6, 4];

export interface Scene3dConversionOptions {
    width: number;
    height: number;
    aa?: 'none' | 'fxaa' | 'smaa';
}

export interface Scene3dConversionResult {
    spec: Record<string, any>;
    warnings: string[];
}

export function blenderSceneToScene3d(
    scene: BlenderSceneSpec | undefined,
    camera: BlenderCameraSpec | undefined,
    options: Scene3dConversionOptions,
): Scene3dConversionResult {
    const warnings: string[] = [];
    const objects: Record<string, any>[] = [];
    const lights: Record<string, any>[] = [];

    for (const [index, raw] of (scene?.objects || []).entries()) {
        const type = String(raw?.type || '');
        const mapped = OBJECT_TYPE_MAP[type];
        if (!mapped) {
            throw new Scene3dConversionError(
                'RASTER_UNSUPPORTED_OBJECT',
                `光栅预览不支持图元 "${type}"${raw?.name ? `（${raw.name}）` : ''}（第 ${index + 1} 个对象）。`
                + '可用图元：cube / sphere / cylinder / cone / plane / torus；'
                + '含 monkey、自定义网格或修改器的场景请改用 engine=cycles（Cycles CPU）。',
            );
        }
        const object: Record<string, any> = { type: mapped, ...PRIMITIVE_SIZE_FIELDS[mapped] };
        if (raw?.name) object.name = String(raw.name);
        object.position = toYUp(raw?.location || [0, 0, 0]);
        // convertEuler 返回弧度，而 scene3d 规格与 scene-runtime 都按「度」解释
        // （scene-runtime: object.rotation[i] * DEG2RAD）。不换算的话姿态被缩小 57.3 倍，
        // 且校验器只按「度」限幅，不会报任何问题。
        const euler = convertEuler(raw?.rotation).map(
            (value) => noNegativeZero(Number((value * 180 / Math.PI).toFixed(4))),
        ) as [number, number, number];
        if (euler.some((value) => value !== 0)) object.rotation = euler;
        if (Array.isArray(raw?.scale) && raw.scale.length >= 3) {
            const rawScale = raw.scale.map((value) => Number(value) || 0);
            // Y-up：scale 也要跟着换轴
            const yUpScale = [rawScale[0], rawScale[2], rawScale[1]];
            // 负缩放（Blender 常用的镜像手法）会让 scene3d 校验直接报错（要求分量 > 0），
            // 整场景失败比「按绝对值预览 + 说清差异」糟糕得多。
            if (yUpScale.some((value) => value < 0)) {
                warnings.push(`第 ${index + 1} 个对象的缩放含负值，已按绝对值预览；法线与环绕方向可能与 Blender 不一致。`);
            }
            object.scale = yUpScale.map((value) => (Math.abs(value) < 1e-6 ? 1 : Math.abs(value)));
        }
        // scene-runtime 只读 object.material.*，材质写在对象顶层会被静默忽略（预览退化成默认灰蓝）。
        const material: Record<string, any> = {};
        const color = rgbToHex(raw?.color);
        if (color) material.color = color;
        if (raw?.metallic !== undefined) material.metalness = Math.max(0, Math.min(1, Number(raw.metallic)));
        if (raw?.roughness !== undefined) material.roughness = Math.max(0, Math.min(1, Number(raw.roughness)));
        const emissive = rgbToHex(raw?.emission);
        if (emissive) {
            material.emissive = emissive;
            const strength = Number(raw?.emissionStrength);
            // 与 scene-runtime 的 emissiveIntensity 上限保持一致（0–10）
            material.emissiveIntensity = Number.isFinite(strength) && strength > 0 ? Math.min(10, strength) : 1;
        }
        if (Object.keys(material).length > 0) object.material = material;
        objects.push(object);
    }

    for (const [index, raw] of (scene?.lights || []).entries() as Iterable<[number, BlenderLightSpec]>) {
        const type = String(raw?.type || '');
        const mapped = LIGHT_TYPE_MAP[type];
        if (!mapped) {
            warnings.push(`第 ${index + 1} 个灯光类型 "${type}" 不受支持，已忽略`);
            continue;
        }
        const light: Record<string, any> = { type: mapped };
        if (raw?.name) light.name = String(raw.name);
        const position = type === 'sun' && !raw?.location ? DEFAULT_SUN_POSITION : toYUp(raw?.location || [0, 0, 0]);
        light.position = position;
        if (mapped === 'directional' || mapped === 'spot') light.target = [0, 0, 0];
        const color = rgbToHex(raw?.color);
        if (color) light.color = color;
        if (raw?.energy !== undefined) {
            const energy = Number(raw.energy);
            if (Number.isFinite(energy)) {
                // Blender 能量单位是瓦特/辐照度，scene3d intensity 上限 100，这里做截断而不是换算
                if (energy > 100) warnings.push(`灯光 ${index + 1} 能量 ${energy} 超出光栅通路上限 100，已截断`);
                light.intensity = Math.max(0, Math.min(100, energy));
            }
        }
        if (type === 'area') warnings.push(`面积光（第 ${index + 1} 个）在光栅通路退化为点光`);
        lights.push(light);
    }

    // world → 环境光
    const worldStrength = Number(scene?.world?.strength);
    const worldColor = rgbToHex(scene?.world?.color);
    if (worldColor || Number.isFinite(worldStrength)) {
        const ambient: Record<string, any> = { type: 'ambient' };
        if (worldColor) ambient.color = worldColor;
        ambient.intensity = Number.isFinite(worldStrength) ? Math.max(0, Math.min(100, worldStrength)) : 1;
        lights.push(ambient);
    }

    const spec: Record<string, any> = {
        schema: SCENE3D_SCHEMA,
        objects,
        lights,
        render: { post: { aa: options.aa || 'smaa' } },
    };

    if (camera) {
        const cam: Record<string, any> = {};
        if (Array.isArray(camera.location)) cam.position = toYUp(camera.location);
        if (Array.isArray(camera.target)) cam.target = toYUp(camera.target);
        if (camera.lens !== undefined) cam.fov = lensToFov(camera.lens);
        if (Object.keys(cam).length > 0) spec.camera = cam;
    }
    if (objects.length === 0) warnings.push('场景没有对象，光栅预览将只有背景与灯光');

    return { spec, warnings };
}