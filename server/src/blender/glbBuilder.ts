/**
 * 纯 JS 的 glb 构建器（阶段 0）：不启动 Python 也能把“图元场景描述”导出成 glb。
 *
 * 适用边界：只覆盖 Blender scene 描述里的基础图元（cube/sphere/cylinder/cone/plane/torus），
 * 也就是 run_blender_python 建模之外、Agent 用 scene 参数搭出来的场景。
 * 复杂网格、修改器、UV 展开仍需 bpy（走原有 export_blender_glb 通路）。
 *
 * 为什么手写 GLB 而不是引三方库：GLB 是 header + JSON chunk + BIN chunk 的固定结构，
 * 这里只需要 position/normal/indices + PBR 材质，手写约 300 行即可，零新依赖、不增加打包体积。
 *
 * 几何参数与 bpy_worker.py 的 primitive_*_add 保持一致（cube size=1、sphere r=0.5/32x16、
 * cylinder r=0.5 depth=1 v=32、cone r=0.5 depth=1 v=32、plane size=1、torus 0.5/0.2），
 * 否则同一个 scene 在两条通路上导出的三角形数与包围盒会不一致。
 */

export interface GlbObjectSpec {
    type: string;
    name?: string;
    location?: number[];
    /** 欧拉角（弧度），与 Blender XYZ 顺序一致 */
    rotation?: number[];
    scale?: number[];
    color?: number[];
    metallic?: number;
    roughness?: number;
    emission?: number[];
    emissionStrength?: number;
}

export interface GlbBuildResult {
    glb: Buffer;
    bytes: number;
    triangles: number;
    meshes: number;
    objects: number;
    bbox: { min: [number, number, number]; max: [number, number, number] };
    skipped: string[];
}

interface Geometry {
    positions: number[];
    normals: number[];
    indices: number[];
}

const TAU = Math.PI * 2;

function boxGeometry(): Geometry {
    const h = 0.5;
    const faces: Array<{ n: number[]; v: number[][] }> = [
        { n: [0, 0, 1], v: [[-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h]] },
        { n: [0, 0, -1], v: [[h, -h, -h], [-h, -h, -h], [-h, h, -h], [h, h, -h]] },
        { n: [1, 0, 0], v: [[h, -h, h], [h, -h, -h], [h, h, -h], [h, h, h]] },
        { n: [-1, 0, 0], v: [[-h, -h, -h], [-h, -h, h], [-h, h, h], [-h, h, -h]] },
        { n: [0, 1, 0], v: [[-h, h, h], [h, h, h], [h, h, -h], [-h, h, -h]] },
        { n: [0, -1, 0], v: [[-h, -h, -h], [h, -h, -h], [h, -h, h], [-h, -h, h]] },
    ];
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    for (const face of faces) {
        const base = positions.length / 3;
        for (const vertex of face.v) {
            positions.push(vertex[0], vertex[1], vertex[2]);
            normals.push(face.n[0], face.n[1], face.n[2]);
        }
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    return { positions, normals, indices };
}

function planeGeometry(): Geometry {
    const h = 0.5;
    return {
        positions: [-h, -h, 0, h, -h, 0, h, h, 0, -h, h, 0],
        normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        indices: [0, 1, 2, 0, 2, 3],
    };
}

function sphereGeometry(radius = 0.5, widthSegments = 32, heightSegments = 16): Geometry {
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    for (let y = 0; y <= heightSegments; y += 1) {
        const v = y / heightSegments;
        const phi = v * Math.PI;
        for (let x = 0; x <= widthSegments; x += 1) {
            const u = x / widthSegments;
            const theta = u * TAU;
            const nx = Math.sin(phi) * Math.cos(theta);
            const ny = Math.cos(phi);
            const nz = Math.sin(phi) * Math.sin(theta);
            positions.push(nx * radius, ny * radius, nz * radius);
            normals.push(nx, ny, nz);
        }
    }
    const row = widthSegments + 1;
    for (let y = 0; y < heightSegments; y += 1) {
        for (let x = 0; x < widthSegments; x += 1) {
            const a = y * row + x;
            const b = a + 1;
            const c = a + row;
            const d = c + 1;
            indices.push(a, c, b, b, c, d);
        }
    }
    return { positions, normals, indices };
}

function cylinderGeometry(radius = 0.5, depth = 1, radialSegments = 32): Geometry {
    const half = depth / 2;
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    // 侧面
    for (let i = 0; i <= radialSegments; i += 1) {
        const theta = (i / radialSegments) * TAU;
        const cx = Math.cos(theta);
        const sy = Math.sin(theta);
        positions.push(cx * radius, -half, sy * radius, cx * radius, half, sy * radius);
        normals.push(cx, 0, sy, cx, 0, sy);
    }
    for (let i = 0; i < radialSegments; i += 1) {
        const a = i * 2;
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    // 上下盖
    for (const [y, dir] of [[half, 1], [-half, -1]] as const) {
        const center = positions.length / 3;
        positions.push(0, y, 0);
        normals.push(0, dir, 0);
        for (let i = 0; i <= radialSegments; i += 1) {
            const theta = (i / radialSegments) * TAU;
            positions.push(Math.cos(theta) * radius, y, Math.sin(theta) * radius);
            normals.push(0, dir, 0);
        }
        for (let i = 0; i < radialSegments; i += 1) {
            const a = center + 1 + i;
            const b = center + 2 + i;
            if (dir > 0) indices.push(center, a, b);
            else indices.push(center, b, a);
        }
    }
    return { positions, normals, indices };
}

function coneGeometry(radius = 0.5, depth = 1, radialSegments = 32): Geometry {
    const half = depth / 2;
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    // 侧面：顶点 + 底圈（法线按斜率取近似）
    const slope = radius / depth;
    for (let i = 0; i <= radialSegments; i += 1) {
        const theta = (i / radialSegments) * TAU;
        const cx = Math.cos(theta);
        const sz = Math.sin(theta);
        const nx = cx / Math.sqrt(1 + slope * slope);
        const nz = sz / Math.sqrt(1 + slope * slope);
        const ny = slope / Math.sqrt(1 + slope * slope);
        positions.push(0, half, 0);
        normals.push(nx, ny, nz);
        positions.push(cx * radius, -half, sz * radius);
        normals.push(nx, ny, nz);
    }
    for (let i = 0; i < radialSegments; i += 1) {
        const a = i * 2;
        indices.push(a, a + 2, a + 1);
    }
    // 底盖
    const center = positions.length / 3;
    positions.push(0, -half, 0);
    normals.push(0, -1, 0);
    for (let i = 0; i <= radialSegments; i += 1) {
        const theta = (i / radialSegments) * TAU;
        positions.push(Math.cos(theta) * radius, -half, Math.sin(theta) * radius);
        normals.push(0, -1, 0);
    }
    for (let i = 0; i < radialSegments; i += 1) {
        indices.push(center, center + 2 + i, center + 1 + i);
    }
    return { positions, normals, indices };
}

function torusGeometry(majorRadius = 0.5, minorRadius = 0.2, radialSegments = 16, tubularSegments = 64): Geometry {
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    for (let j = 0; j <= radialSegments; j += 1) {
        const v = (j / radialSegments) * TAU;
        const cv = Math.cos(v);
        const sv = Math.sin(v);
        for (let i = 0; i <= tubularSegments; i += 1) {
            const u = (i / tubularSegments) * TAU;
            const cu = Math.cos(u);
            const su = Math.sin(u);
            positions.push((majorRadius + minorRadius * cv) * cu, minorRadius * sv, (majorRadius + minorRadius * cv) * su);
            normals.push(cv * cu, sv, cv * su);
        }
    }
    const row = tubularSegments + 1;
    for (let j = 0; j < radialSegments; j += 1) {
        for (let i = 0; i < tubularSegments; i += 1) {
            const a = j * row + i;
            const b = a + 1;
            const c = a + row;
            const d = c + 1;
            indices.push(a, c, b, b, c, d);
        }
    }
    return { positions, normals, indices };
}

const GEOMETRY_BY_TYPE: Record<string, () => Geometry> = {
    cube: boxGeometry,
    sphere: sphereGeometry,
    cylinder: cylinderGeometry,
    cone: coneGeometry,
    plane: planeGeometry,
    torus: torusGeometry,
};

/** 与 Blender 'XYZ' 欧拉一致：R = Rz * Ry * Rx。 */
function eulerToMatrix(rotation: number[]): number[] {
    const [rx, ry, rz] = rotation;
    const cx = Math.cos(rx); const sx = Math.sin(rx);
    const cy = Math.cos(ry); const sy = Math.sin(ry);
    const cz = Math.cos(rz); const sz = Math.sin(rz);
    const m = [
        cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx,
        sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx,
        -sy, cy * sx, cy * cx,
    ];
    return m;
}

function mat3MulVec(m: number[], v: number[]): [number, number, number] {
    return [
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    ];
}

function preserveScale(value: unknown): [number, number, number] {
    if (Array.isArray(value) && value.length === 3) {
        return [Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0];
    }
    const single = Number(value);
    if (Number.isFinite(single) && single !== 0) return [single, single, single];
    return [1, 1, 1];
}

export function matrixToQuaternion(m: number[]): [number, number, number, number] {
    const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = m;
    const trace = m00 + m11 + m22;
    if (trace > 0) {
        const s = Math.sqrt(trace + 1) * 2;
        return [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s];
    }
    if (m00 > m11 && m00 > m22) {
        const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
        return [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
    }
    if (m11 > m22) {
        const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
        return [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
    }
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    return [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
}

function colorFactor(color: number[] | undefined, fallback: number[]): number[] {
    if (!Array.isArray(color) || color.length < 3) return fallback;
    const clamp = (value: number) => Math.max(0, Math.min(1, Number(value)));
    return [clamp(color[0]), clamp(color[1]), clamp(color[2]), color.length > 3 ? clamp(color[3]) : 1];
}

function align4(size: number): number {
    return (size + 3) & ~3;
}

export function buildGlbFromObjects(objects: GlbObjectSpec[]): GlbBuildResult {
    const binParts: Buffer[] = [];
    let binLength = 0;
    const accessors: any[] = [];
    const bufferViews: any[] = [];
    const meshes: any[] = [];
    const materials: any[] = [];
    const nodes: any[] = [];
    const skipped: string[] = [];
    let triangles = 0;
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

    const pushAccessor = (bufferViewIndex: number, componentType: number, count: number, type: string, withBounds?: number[][]) => {
        const accessor: any = { bufferView: bufferViewIndex, componentType, count, type };
        if (withBounds) {
            accessor.min = withBounds[0];
            accessor.max = withBounds[1];
        }
        accessors.push(accessor);
        return accessors.length - 1;
    };

    for (const object of objects || []) {
        const factory = GEOMETRY_BY_TYPE[object?.type];
        if (!factory) {
            skipped.push(`${object?.name || object?.type || '(未命名)'}(${object?.type})`);
            continue;
        }
        const geometry = factory();
        const rotation = Array.isArray(object.rotation) && object.rotation.length === 3
            ? object.rotation.map((value) => Number(value) || 0)
            : [0, 0, 0];
        const location = Array.isArray(object.location) && object.location.length === 3
            ? object.location.map((value) => Number(value) || 0)
            : [0, 0, 0];
        const scale = preserveScale(object.scale);
        const matrix = eulerToMatrix(rotation);

        const vertexCount = geometry.positions.length / 3;
        const transformed = new Float32Array(vertexCount * 3);
        const normals = new Float32Array(vertexCount * 3);
        // 0 缩放轴会让 1/scale 变成 Infinity，法线随即变 NaN 写进 BIN 块（导入器直接拒收）。
        const invScale: [number, number, number] = [
            Math.abs(scale[0]) < 1e-6 ? 1 : 1 / scale[0],
            Math.abs(scale[1]) < 1e-6 ? 1 : 1 / scale[1],
            Math.abs(scale[2]) < 1e-6 ? 1 : 1 / scale[2],
        ];
        for (let i = 0; i < vertexCount; i += 1) {
            const px = matrix[0] * geometry.positions[i * 3] + matrix[1] * geometry.positions[i * 3 + 1] + matrix[2] * geometry.positions[i * 3 + 2];
            const py = matrix[3] * geometry.positions[i * 3] + matrix[4] * geometry.positions[i * 3 + 1] + matrix[5] * geometry.positions[i * 3 + 2];
            const pz = matrix[6] * geometry.positions[i * 3] + matrix[7] * geometry.positions[i * 3 + 1] + matrix[8] * geometry.positions[i * 3 + 2];
            const wx = (px * scale[0]) + location[0];
            const wy = (py * scale[1]) + location[1];
            const wz = (pz * scale[2]) + location[2];
            transformed[i * 3] = wx;
            transformed[i * 3 + 1] = wy;
            transformed[i * 3 + 2] = wz;
            min[0] = Math.min(min[0], wx); min[1] = Math.min(min[1], wy); min[2] = Math.min(min[2], wz);
            max[0] = Math.max(max[0], wx); max[1] = Math.max(max[1], wy); max[2] = Math.max(max[2], wz);
            const n = mat3MulVec(matrix, [geometry.normals[i * 3], geometry.normals[i * 3 + 1], geometry.normals[i * 3 + 2]]);
            // 法线按缩放做逆缩放，避免非均匀缩放时法线方向失真
            const nx = n[0] * invScale[0];
            const ny = n[1] * invScale[1];
            const nz = n[2] * invScale[2];
            const len = Math.hypot(nx, ny, nz) || 1;
            normals[i * 3] = nx / len;
            normals[i * 3 + 1] = ny / len;
            normals[i * 3 + 2] = nz / len;
        }
        const indices = new Uint32Array(geometry.indices.length);
        indices.set(geometry.indices);
        triangles += geometry.indices.length / 3;

        const pushBuffer = (buffer: Buffer) => {
            const offset = align4(binLength);
            if (offset > binLength) binParts.push(Buffer.alloc(offset - binLength));
            binParts.push(buffer);
            binLength = offset + buffer.length;
            const bufferViewIndex = bufferViews.length;
            bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: buffer.length });
            return bufferViewIndex;
        };

        const posView = pushBuffer(Buffer.from(transformed.buffer, transformed.byteOffset, transformed.byteLength));
        const normView = pushBuffer(Buffer.from(normals.buffer, normals.byteOffset, normals.byteLength));
        const idxView = pushBuffer(Buffer.from(indices.buffer, indices.byteOffset, indices.byteLength));

        const bounds = [
            [Math.min(...Array.from({ length: vertexCount }, (_, i) => transformed[i * 3])), Math.min(...Array.from({ length: vertexCount }, (_, i) => transformed[i * 3 + 1])), Math.min(...Array.from({ length: vertexCount }, (_, i) => transformed[i * 3 + 2]))],
            [Math.max(...Array.from({ length: vertexCount }, (_, i) => transformed[i * 3])), Math.max(...Array.from({ length: vertexCount }, (_, i) => transformed[i * 3 + 1])), Math.max(...Array.from({ length: vertexCount }, (_, i) => transformed[i * 3 + 2]))],
        ];
        const posAccessor = pushAccessor(posView, 5126, vertexCount, 'VEC3', bounds);
        const normAccessor = pushAccessor(normView, 5126, vertexCount, 'VEC3');
        const idxAccessor = pushAccessor(idxView, 5125, indices.length, 'SCALAR');

        const baseColor = colorFactor(object.color, [0.8, 0.8, 0.8, 1]);
        const emissive = object.emission
            ? colorFactor(object.emission, [1, 1, 1])
                .slice(0, 3)
                // glTF 规范要求 emissiveFactor 落在 [0,1]，乘强度后必须截断，否则导入器会整文件拒收。
                .map((value) => Math.max(0, Math.min(1,
                    value * Math.max(0, Math.min(1000, Number(object.emissionStrength ?? 1))))))
            : [0, 0, 0];
        const material = {
            name: `${object.name || object.type}-mat`,
            pbrMetallicRoughness: {
                baseColorFactor: baseColor,
                metallicFactor: Math.max(0, Math.min(1, Number(object.metallic ?? 0))),
                roughnessFactor: Math.max(0, Math.min(1, Number(object.roughness ?? 0.5))),
            },
            emissiveFactor: emissive,
        };
        materials.push(material);
        const materialIndex = materials.length - 1;

        meshes.push({
            name: object.name || object.type,
            primitives: [{
                attributes: { POSITION: posAccessor, NORMAL: normAccessor },
                indices: idxAccessor,
                material: materialIndex,
            }],
        });
        // 顶点已按 location/rotation/scale 烘焙进世界坐标（见上方 transformed 计算），
        // 节点上不能再挂一次同样的变换，否则导出后位置翻倍、旋转叠加、缩放平方。
        nodes.push({
            name: object.name || object.type,
            mesh: meshes.length - 1,
        });
    }

    if (min[0] === Infinity) {
        min[0] = 0; min[1] = 0; min[2] = 0;
        max[0] = 0; max[1] = 0; max[2] = 0;
    }

    const binary = Buffer.concat(binParts);
    const json = JSON.stringify({
        asset: { version: '2.0', generator: 'web-ide-agent/glbBuilder (stage 0, no python)' },
        scene: 0,
        scenes: [{ nodes: nodes.map((_, index) => index) }],
        nodes,
        meshes,
        materials,
        accessors,
        bufferViews,
        buffers: [{ byteLength: binary.length }],
    });
    const jsonBuffer = Buffer.from(json, 'utf8');
    const jsonPadded = Buffer.concat([jsonBuffer, Buffer.alloc(align4(jsonBuffer.length) - jsonBuffer.length, 0x20)]);
    const binPadded = Buffer.concat([binary, Buffer.alloc(align4(binary.length) - binary.length)]);
    const total = 12 + 8 + jsonPadded.length + 8 + binPadded.length;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546C67, 0); // 'glTF'
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(total, 8);
    const jsonHeader = Buffer.alloc(8);
    jsonHeader.writeUInt32LE(jsonPadded.length, 0);
    jsonHeader.writeUInt32LE(0x4E4F534A, 4); // 'JSON'
    const binHeader = Buffer.alloc(8);
    binHeader.writeUInt32LE(binPadded.length, 0);
    binHeader.writeUInt32LE(0x004E4942, 4); // 'BIN\0'
    const glb = Buffer.concat([header, jsonHeader, jsonPadded, binHeader, binPadded]);

    return {
        glb,
        bytes: glb.length,
        triangles,
        meshes: meshes.length,
        objects: nodes.length,
        bbox: { min, max },
        skipped,
    };
}

/** 支持的类型；不支持的（如 monkey）由调用方决定降级或报错。 */
export const GLB_SUPPORTED_PRIMITIVES = Object.keys(GEOMETRY_BY_TYPE);