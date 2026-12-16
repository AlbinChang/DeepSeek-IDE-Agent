/**
 * scene3d/v1 场景规范的校验与归一化。
 *
 * 客户端（client/src/three/scene-runtime.ts）负责渲染，本模块负责在写入磁盘前
 * 拦住大模型最容易犯的参数错误：类型写错、枚举拼错、数值越界、引用缺失。
 * 校验输出带路径（objects[2].rotation[0]）与修复建议，便于模型一次改对。
 */
import { SCENE3D_AUDIO_BEDS, SCENE3D_AUDIO_FILTERS, SCENE3D_AUDIO_SOUNDS, SCENE3D_AUDIO_WAVES, SCENE3D_MAX_AUDIO_CUES, } from './audio.js';
export const SCENE3D_SCHEMA = 'scene3d/v1';
import { normalizeShots, normalizeSubtitles, totalShotDuration } from './cinematics.js';
import { analyzeScene3dPalette } from './paletteCheck.js';
import { analyzeGlsl, checkGlslPair, collectSceneShaderRefs, collectSceneShaderTargets, glslStageFromPath, GLSL_MAX_BYTES, isGlslPath, unwrapGlslUniformValue, validateGlslUniformValue, } from './glsl.js';
export const SCENE3D_MAX_OBJECTS = 4000;
export const SCENE3D_MAX_LIGHTS = 64;
export const SCENE3D_MAX_DEPTH = 32;
export const SCENE3D_MAX_SPEC_BYTES = 2 * 1024 * 1024;
export const SCENE3D_MAX_BARS = 256;
export const SCENE3D_MAX_GRAPH_NODES = 128;
export const SCENE3D_MAX_TRACKS = 4096;
export const SCENE3D_MAX_DURATION = 600;
export const SCENE3D_OBJECT_TYPES = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'torusKnot',
    'plane', 'ring', 'capsule', 'text', 'line', 'bars', 'graph', 'model', 'group', 'particles', 'beam',
    'water', 'instances', 'mesh',] as const;
export const SCENE3D_MAX_PARTICLES = 200000;
export const SCENE3D_LIGHT_TYPES = ['ambient', 'directional', 'point', 'spot', 'hemisphere'] as const;
export const SCENE3D_ENVIRONMENTS = ['studio', 'none', 'hdr', 'sky', 'city', 'day', 'dawn', 'golden', 'night', 'overcast'] as const;
export const SCENE3D_TONE_MAPPINGS = ['aces', 'agx', 'reinhard', 'cineon', 'linear', 'none'] as const;
export const SCENE3D_SHADOW_TYPES = ['basic', 'pcf', 'pcfsoft', 'vsm'] as const;
/** 时间轴可动画的属性；`position.x` 这类分量写法由 parseTrackProperty 解析 */
export const SCENE3D_TRACK_PROPERTIES = [
    'position', 'rotation', 'scale', 'color', 'opacity', 'emissive', 'emissiveIntensity', 'text', ] as const;
export const SCENE3D_TRACK_AXES = ['x', 'y', 'z'] as const;
export const SCENE3D_EASES = ['linear', 'in', 'out', 'inOut', 'step'] as const;
export type Scene3dVec3 = [ number, number, number
];
export interface Scene3dIssue {
    severity: 'error' | 'warning';
    path: string;
    message: string;
    fix?: string;
}
export interface Scene3dValidation {
    ok: boolean;
    spec: Record<string, any> | null;
    errors: Scene3dIssue[];
    warnings: Scene3dIssue[];
    summary: string;
    estimatedTriangles: number;
    animation?: { duration: number;
        fps: number;
        loop: boolean;
        tracks: number;
        presets: number;
    } | null;
    audio?: { cues: number;
        auto: boolean;
        bed: string | null;
    } | null;
}
const OBJECT_KEYS = new Set([
    'type', 'name', 'position', 'rotation', 'scale', 'material', 'castShadow', 'receiveShadow',
    'size', 'radius', 'radiusTop', 'radiusBottom', 'height', 'width', 'innerRadius', 'outerRadius',
    'tube', 'length', 'arc', 'p', 'q', 'widthSegments', 'heightSegments', 'radialSegments',
    'tubularSegments', 'thetaSegments', 'capSegments', 'openEnded', 'src', 'children', 'animate',
    'text', 'align', 'background', 'billboard', 'padding', 'points', 'closed',
    'values', 'barWidth', 'gap', 'maxHeight', 'axis', 'highlight', 'highlightColor', 'labels',
    'labelSize', 'labelColor', 'nodes', 'edges', 'edgeColor', 'edgeWidth', 'nodeColor',
    'water', 'geometry', 'positions', 'rotations', 'scales', 'vertices', 'indices', 'normals', 'uvs', 'colors', ]);
const MATERIAL_KEYS = new Set(['color', 'metalness', 'roughness', 'emissive', 'emissiveIntensity', 'opacity',
    'transparent', 'wireframe', 'flatShading', 'side', 'map', 'shader',
    'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'bumpMap', 'bumpScale',
    'mapRepeat', 'mapOffset', 'mapRotation', 'textureAnisotropy', 'normalScale', 'aoMapIntensity', 'envMapIntensity',
    'clearcoat', 'clearcoatRoughness', 'clearcoatNormalMap', 'clearcoatNormalScale', 'transmission', 'transmissionMap',
    'thickness', 'thicknessMap', 'ior', 'specularIntensity', 'specularColor', 'anisotropy', 'anisotropyRotation',
    'dispersion', 'iridescence', 'iridescenceIOR', 'iridescenceThicknessRange', 'sheen', 'sheenRoughness',
    'sheenColor', 'attenuationColor', 'attenuationDistance', 'vertexColors', ]);
const MATERIAL_TEXTURE_KEYS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap',
    'bumpMap', 'clearcoatNormalMap', 'transmissionMap', 'thicknessMap',] as const;
const SCENE3D_MAX_INSTANCES = 50000;
const SCENE3D_MAX_MESH_VERTICES = 200000;
const SCENE3D_MAX_POST_PASSES = 16;
const SCENE3D_MAX_POST_UNIFORMS = 64;
const SHADER_KEYS = new Set(['vertex', 'fragment', 'vertexSource', 'fragmentSource', 'uniforms',
    'blending', 'depthWrite', 'depthTest', 'transparent', 'wireframe', 'opacity',]);
const SHADER_BLENDING = ['normal', 'additive', 'subtractive', 'multiply'] as const;
const SCENE3D_MAX_SHADER_UNIFORMS = 256;
/** text 允许直接写 color/opacity（标签自身的文字颜色与透明度），其它类型必须走 material */
const TEXT_OBJECT_KEYS = new Set(['color', 'opacity']);
/** particles / beam 允许直接写的字段：颜色与透明度不走 material */
const FX_OBJECT_KEYS = new Set(['color', 'opacity', 'count', 'seed', 'drift', 'twinkle', 'spread', 'angle']);
/** camera 轨道可动画的属性（target: "camera" 时生效） */
export const SCENE3D_CAMERA_TRACK_PROPERTIES = ['position', 'target', 'fov'] as const;
export const SCENE3D_CAMERA_MOTION_TYPES = ['orbit', 'dolly', 'crane', 'handheld'] as const;
export const SCENE3D_POST_AA = ['none', 'fxaa', 'smaa'] as const;
const LIGHT_KEYS = new Set([
    'type', 'color', 'intensity', 'position', 'target', 'castShadow', 'distance', 'angle', 'penumbra',
    'decay', 'skyColor', 'groundColor', 'shadowMapSize', 'shadowBias', 'shadowNormalBias', 'shadowRadius',
    'shadowCameraSize', ]);
const TOP_LEVEL_KEYS = new Set([
    'schema', 'name', 'description', 'background', 'camera', 'render', 'lights', 'objects', 'animation', 'audio',
    'shots', 'subtitles', ]);
const AUDIO_KEYS = new Set(['enabled', 'master', 'sampleRate', 'normalize', 'auto', 'bed', 'cues']);
const AUDIO_CUE_KEYS = new Set(['at', 'sound', 'gain', 'pan', 'pitch', 'duration',
    'wave', 'freq', 'toFreq', 'attack', 'decay', 'release', 'noise', 'filter',]);
const AUDIO_FILTER_KEYS = new Set(['type', 'freq', 'toFreq', 'q']);
/** 仅 sound="tone" 生效的字段；写在预设音效上只告警 */
const AUDIO_TONE_KEYS = ['wave', 'freq', 'toFreq', 'attack', 'decay', 'release', 'noise', 'filter'];
const POSITIVE_FIELDS = ['radius', 'radiusTop', 'radiusBottom', 'height', 'width', 'innerRadius', 'outerRadius', 'tube', 'length'];
const INTEGER_FIELDS = ['widthSegments', 'heightSegments', 'radialSegments', 'tubularSegments', 'thetaSegments', 'capSegments'];
const COLOR_PATTERN = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)$/;
export interface Scene3dTrackProperty {
    /** 目标属性名 */
    property: string;
    /** 分量下标（position.x → 0），无分量时为 undefined */
    axis?: 0 | 1 | 2;
}
function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isFiniteNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value);
}
function isVec3(value: unknown): value is Scene3dVec3 {
    return Array.isArray(value) && value.length === 3 && value.every(isFiniteNumber);
}
function pushIssue(list: Scene3dIssue[], severity: 'error' | 'warning', path: string, message: string, fix?: string) {
    list.push({ severity, path, message, fix });
}
function checkNumber(errors: Scene3dIssue[], path: string, value: unknown, options: { min?: number;
    max?: number;
    integer?: boolean;
    optional?: boolean;
} = {}) { if (value === undefined) { if (!options.optional)
            pushIssue(errors, 'error', path, '缺少必填数值');
        return;
    }
    if (!isFiniteNumber(value)) {
        pushIssue(errors, 'error', path, `应为有限数值，实际为 ${JSON.stringify(value)}`);
        return;
    }
    if (options.integer && !Number.isInteger(value))
        pushIssue(errors, 'error', path, '应为整数');
    if (options.min !== undefined && value < options.min)
        pushIssue(errors, 'error', path, `不能小于 ${options.min}`);
    if (options.max !== undefined && value > options.max)
        pushIssue(errors, 'error', path, `不能大于 ${options.max}`);
}
function checkVec3(errors: Scene3dIssue[], path: string, value: unknown, max = 10000) { if (!isVec3(value)) {
        pushIssue(errors, 'error', path, '应为 [x, y, z] 三元数值数组');
        return;
    }
    value.forEach((entry, index) => { if (Math.abs(entry) > max)
            pushIssue(errors, 'error', `${path}[${index}]`, `绝对值不能超过 ${max}`);
    });
}
function checkVec2(errors: Scene3dIssue[], path: string, value: unknown) { if (value === undefined)
        return;
    if (!Array.isArray(value) || value.length !== 2 || !value.every(isFiniteNumber)) {
        pushIssue(errors, 'error', path, '应为 [x, y] 二元数值数组');
    }
}
function checkColor(errors: Scene3dIssue[], path: string, value: unknown) { if (value === undefined)
        return;
    if (typeof value !== 'string' || !COLOR_PATTERN.test(value.trim())) {
        pushIssue(errors, 'error', path, '颜色应为 #rrggbb / #rgb 或标准色名', '如 "#4f9cff"');
    }
}
function isColorValue(value: unknown): value is string {
    return typeof value === 'string' && COLOR_PATTERN.test(value.trim());
}
function checkString(errors: Scene3dIssue[], path: string, value: unknown, max = 1024) {
    if (typeof value !== 'string' || !value.trim()) { pushIssue(errors, 'error', path, '应为非空字符串');
        return;
    }
    if (value.length > max)
        pushIssue(errors, 'error', path, `长度不能超过 ${max} 字符`);
}
export function estimateObjectTriangles(object: Record<string, any>): number {
    const n = (value: unknown, fallback: number) => (isFiniteNumber(value) ? value : fallback);
    switch (object.type) { case 'box': return 12;
        case 'sphere': return Math.round(n(object.widthSegments, 32) * n(object.heightSegments, 24) * 2);
        case 'cylinder': return Math.round(n(object.radialSegments, 32) * 4);
        case 'cone': return Math.round(n(object.radialSegments, 32) * 2);
        case 'torus': return Math.round(n(object.radialSegments, 16) * n(object.tubularSegments, 64) * 2);
        case 'torusKnot': return Math.round(n(object.tubularSegments, 128) * n(object.radialSegments, 16) * 2);
        case 'plane': return Math.max(2, Math.round(n(object.widthSegments, 1) * n(object.heightSegments, 1) * 2));
        case 'ring': return Math.round(n(object.thetaSegments, 48) * 2);
        case 'capsule': return Math.round(n(object.radialSegments, 20) * (n(object.capSegments, 8) * 2 + 1) * 2);
        case 'text': return 2;
        case 'line': { const points = Array.isArray(object.points) ? object.points.length : 0;
            const tube = n(object.width, 0);
            return tube > 0 ? Math.max(16, points * 8) * 16 : 0;
        }
        case 'bars': { const count = Array.isArray(object.values) ? object.values.length : 0;
            const withLabels = object.labels === true ? count * 2 : 0;
            return count * 12 + withLabels;
        }
        case 'graph': { const nodes = Array.isArray(object.nodes) ? object.nodes.length : 0;
            const edges = Array.isArray(object.edges) ? object.edges.length : 0;
            const nodeTris = Math.round(n(object.widthSegments, 20) * n(object.heightSegments, 14) * 2);
            const labelTris = object.labels === false ? 0 : nodes * 2;
            return nodes * nodeTris + edges * 96 + labelTris;
        }
        case 'group': return (Array.isArray(object.children) ? object.children : [])
            .reduce((sum: number, child: any) => sum + (isRecord(child) ? estimateObjectTriangles(child) : 0), 0);
        case 'particles': return 0; // 点精灵不计入三角面预算，由 count 上限约束
        case 'beam': return 12;
        case 'water': return 2;
        case 'mesh': { const indices = Array.isArray(object.indices) ? object.indices.length : 0;
            const vertices = Array.isArray(object.vertices) ? object.vertices.length / 3 : 0;
            return Math.max(0, Math.floor((indices > 0 ? indices : vertices) / 3));
        }
        case 'instances': { const count = Array.isArray(object.positions) ? object.positions.length : 0;
            const base = { ...object, type: object.geometry ?? 'box' };
            return count * estimateObjectTriangles(base);
        }
        default: return 0;
    }
}
function validateShaderUniforms(errors: Scene3dIssue[], warnings: Scene3dIssue[], path: string, uniforms: unknown) {
    if (!isRecord(uniforms)) { pushIssue(errors, 'error', path, 'uniforms 应为对象（键为 uniform 名）');
        return;
    }
    const entries = Object.entries(uniforms);
    if (entries.length > SCENE3D_MAX_SHADER_UNIFORMS) {
        pushIssue(errors, 'error', path, `uniform 数量不能超过 ${SCENE3D_MAX_SHADER_UNIFORMS}`);
    }
    for (const [name, raw] of entries) {
        const uniformPath = `${path}.${name}`;
        if (!/^[A-Za-z_]\w*$/.test(name)) { pushIssue(errors, 'error', uniformPath, 'uniform 名应为合法 GLSL 标识符');
            continue;
        }
        const descriptor = unwrapGlslUniformValue(raw);
        if (descriptor.explicit) { const record = raw as Record<string, unknown>;
            for (const key of Object.keys(record)) { if (!['type', 'value', 'colorSpace'].includes(key)) {
                    pushIssue(warnings, 'warning', `${uniformPath}.${key}`, '未知字段（渲染时会被忽略）');
                }
            }
            if (record.type !== undefined && (typeof record.type !== 'string' || !record.type.trim())) {
                pushIssue(errors, 'error', `${uniformPath}.type`, '应为非空 GLSL 类型名，如 float / vec3 / sampler2D');
            }
            if (record.colorSpace !== undefined && !['srgb', 'linear'].includes(String(record.colorSpace))) {
                pushIssue(errors, 'error', `${uniformPath}.colorSpace`, '应为 srgb | linear');
            }
            if (descriptor.type) { const valueError = validateGlslUniformValue(descriptor.type, descriptor.value);
                if (valueError) {
                    pushIssue(errors, 'error', `${uniformPath}.value`, `默认值不合法：${valueError}`);
                }
            }
            continue;
        }
        const value = descriptor.value;
        if (typeof value === 'number') { if (!Number.isFinite(value))
                pushIssue(errors, 'error', uniformPath, '数值必须有限');
        } else if (typeof value === 'boolean' || typeof value === 'string') {
            if (typeof value === 'string' && !value.trim())
                pushIssue(errors, 'error', uniformPath, '字符串不能为空');
        } else if (Array.isArray(value)) {
            const valid = value.every((item) => typeof item === 'number' && Number.isFinite(item)) || value.every(Array.isArray);
            if (!valid)
                pushIssue(errors, 'error', uniformPath, '数组元素应为有限数值（或数值数组）');
        } else { pushIssue(errors, 'error', uniformPath, '应为 number | boolean | string | array，或 { type, value } 描述符');
        }
    }
}
function validateShaderFileRef(errors: Scene3dIssue[], path: string, value: unknown, stage: 'vertex' | 'fragment') {
    if (typeof value !== 'string' || !value.trim()) { pushIssue(errors, 'error', path, '应为非空 .glsl 文件路径（相对场景文件）');
        return;
    }
    const trimmed = value.trim();
    if (/^(?:[a-zA-Z]:[\\/]|\/|https?:|data:)/.test(trimmed)) {
        pushIssue(errors, 'error', path, '着色器路径应为相对场景文件的 .glsl 路径', '如 "../shaders/plasma.frag.glsl"');
        return;
    }
    if (!isGlslPath(trimmed)) { pushIssue(errors, 'error', path, '应为 .glsl 文件路径（推荐 .vert.glsl / .frag.glsl）');
        return;
    }
    const detected = glslStageFromPath(trimmed);
    if (detected && detected !== stage) {
        pushIssue(errors, 'error', path, `${stage} 着色器不应引用 ${detected} 扩展名的文件`);
    }
}
function validateShaderConfig(errors: Scene3dIssue[], warnings: Scene3dIssue[], path: string, shader: unknown) {
    if (!isRecord(shader)) { pushIssue(errors, 'error', path, 'material.shader 应为对象');
        return;
    }
    for (const key of Object.keys(shader)) { if (!SHADER_KEYS.has(key))
            pushIssue(warnings, 'warning', `${path}.${key}`, '未知字段（渲染时会被忽略）');
    }
    const hasVertexFile = typeof shader.vertex === 'string' && shader.vertex.trim();
    const hasVertexSource = typeof shader.vertexSource === 'string' && shader.vertexSource.trim();
    const hasFragmentFile = typeof shader.fragment === 'string' && shader.fragment.trim();
    const hasFragmentSource = typeof shader.fragmentSource === 'string' && shader.fragmentSource.trim();
    if (hasVertexFile && hasVertexSource) {
        pushIssue(errors, 'error', `${path}.vertexSource`, 'vertex 与 vertexSource 只能二选一');
    } else if (!hasVertexFile && !hasVertexSource) {
        pushIssue(errors, 'error', `${path}.vertex`, '缺少顶点着色器：提供 .vert.glsl 文件路径 vertex 或内联 vertexSource');
    }
    if (hasFragmentFile && hasFragmentSource) {
        pushIssue(errors, 'error', `${path}.fragmentSource`, 'fragment 与 fragmentSource 只能二选一');
    } else if (!hasFragmentFile && !hasFragmentSource) {
        pushIssue(errors, 'error', `${path}.fragment`, '缺少片元着色器：提供 .frag.glsl 文件路径 fragment 或内联 fragmentSource');
    }
    if (hasVertexFile)
        validateShaderFileRef(errors, `${path}.vertex`, shader.vertex, 'vertex');
    else if (!hasVertexSource && shader.vertex !== undefined) {
        pushIssue(errors, 'error', `${path}.vertex`, '应为非空字符串');
    }
    if (hasFragmentFile)
        validateShaderFileRef(errors, `${path}.fragment`, shader.fragment, 'fragment');
    else if (!hasFragmentSource && shader.fragment !== undefined) {
        pushIssue(errors, 'error', `${path}.fragment`, '应为非空字符串');
    }
    if (shader.vertexSource !== undefined && typeof shader.vertexSource !== 'string') {
        pushIssue(errors, 'error', `${path}.vertexSource`, '应为 GLSL 源码字符串');
    }
    if (shader.fragmentSource !== undefined && typeof shader.fragmentSource !== 'string') {
        pushIssue(errors, 'error', `${path}.fragmentSource`, '应为 GLSL 源码字符串');
    }
    let vertexAnalysis: ReturnType<typeof analyzeGlsl> | null = null;
    let fragmentAnalysis: ReturnType<typeof analyzeGlsl> | null = null;
    if (hasVertexSource) { if (Buffer.byteLength(String(shader.vertexSource), 'utf8') > GLSL_MAX_BYTES) {
            pushIssue(errors, 'error', `${path}.vertexSource`, `顶点着色器超过 ${GLSL_MAX_BYTES} 字节上限`);
        }
        vertexAnalysis = analyzeGlsl(String(shader.vertexSource), 'vertex');
        for (const issue of [...vertexAnalysis.errors, ...vertexAnalysis.warnings]) {
            pushIssue(issue.severity === 'error' ? errors : warnings, issue.severity, `${path}.vertexSource`, `${issue.line ? `第 ${issue.line} 行：` : ''}${issue.message}`, issue.fix);
        }
    }
    if (hasFragmentSource) { if (Buffer.byteLength(String(shader.fragmentSource), 'utf8') > GLSL_MAX_BYTES) {
            pushIssue(errors, 'error', `${path}.fragmentSource`, `片元着色器超过 ${GLSL_MAX_BYTES} 字节上限`);
        }
        fragmentAnalysis = analyzeGlsl(String(shader.fragmentSource), 'fragment');
        for (const issue of [...fragmentAnalysis.errors, ...fragmentAnalysis.warnings]) {
            pushIssue(issue.severity === 'error' ? errors : warnings, issue.severity, `${path}.fragmentSource`, `${issue.line ? `第 ${issue.line} 行：` : ''}${issue.message}`, issue.fix);
        }
    }
    if (vertexAnalysis && fragmentAnalysis) { for (const issue of checkGlslPair(vertexAnalysis, fragmentAnalysis)) {
            pushIssue(issue.severity === 'error' ? errors : warnings, issue.severity, `${path}.fragmentSource`, `${issue.line ? `第 ${issue.line} 行：` : ''}${issue.message}`, issue.fix);
        }
    }
    if (shader.uniforms !== undefined)
        validateShaderUniforms(errors, warnings, `${path}.uniforms`, shader.uniforms);
    if (shader.blending !== undefined && !(SHADER_BLENDING as readonly string[]).includes(String(shader.blending))) {
        pushIssue(errors, 'error', `${path}.blending`, `应为 ${SHADER_BLENDING.join(' | ')}`);
    }
    for (const flag of ['depthWrite', 'depthTest', 'transparent', 'wireframe']) {
        if (shader[flag] !== undefined && typeof shader[flag] !== 'boolean') {
            pushIssue(errors, 'error', `${path}.${flag}`, '应为布尔值');
        }
    }
    if (shader.opacity !== undefined)
        checkNumber(errors, `${path}.opacity`, shader.opacity, { min: 0, max: 1, optional: true });
}
function validateMaterial(errors: Scene3dIssue[], warnings: Scene3dIssue[], path: string, material: unknown) {
    if (material === undefined)
        return;
    if (!isRecord(material)) { pushIssue(errors, 'error', path, 'material 应为对象');
        return;
    }
    for (const key of Object.keys(material)) { if (!MATERIAL_KEYS.has(key))
            pushIssue(warnings, 'warning', `${path}.${key}`, '未知字段（渲染时会被忽略）');
    }
    checkColor(errors, `${path}.color`, material.color);
    checkColor(errors, `${path}.emissive`, material.emissive);
    checkNumber(errors, `${path}.metalness`, material.metalness, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.roughness`, material.roughness, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.emissiveIntensity`, material.emissiveIntensity, { min: 0, max: 10, optional: true });
    checkNumber(errors, `${path}.opacity`, material.opacity, { min: 0, max: 1, optional: true });
    if (material.side !== undefined && !['front', 'back', 'double'].includes(material.side)) {
        pushIssue(errors, 'error', `${path}.side`, '应为 front | back | double');
    }
    for (const key of MATERIAL_TEXTURE_KEYS) { if (material[key] !== undefined)
            checkString(errors, `${path}.${key}`, material[key]);
    }
    checkVec2(errors, `${path}.mapRepeat`, material.mapRepeat);
    checkVec2(errors, `${path}.mapOffset`, material.mapOffset);
    checkNumber(errors, `${path}.mapRotation`, material.mapRotation, { min: -720, max: 720, optional: true });
    checkNumber(errors, `${path}.textureAnisotropy`, material.textureAnisotropy, { min: 1, max: 16, integer: true, optional: true });
    checkNumber(errors, `${path}.normalScale`, material.normalScale, { min: 0, max: 10, optional: true });
    checkNumber(errors, `${path}.aoMapIntensity`, material.aoMapIntensity, { min: 0, max: 10, optional: true });
    checkNumber(errors, `${path}.envMapIntensity`, material.envMapIntensity, { min: 0, max: 20, optional: true });
    checkNumber(errors, `${path}.bumpScale`, material.bumpScale, { min: 0, max: 10, optional: true });
    checkNumber(errors, `${path}.clearcoat`, material.clearcoat, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.clearcoatRoughness`, material.clearcoatRoughness, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.clearcoatNormalScale`, material.clearcoatNormalScale, { min: 0, max: 10, optional: true });
    checkNumber(errors, `${path}.transmission`, material.transmission, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.thickness`, material.thickness, { min: 0, max: 1000, optional: true });
    checkNumber(errors, `${path}.ior`, material.ior, { min: 1, max: 2.5, optional: true });
    checkNumber(errors, `${path}.specularIntensity`, material.specularIntensity, { min: 0, max: 2, optional: true });
    checkColor(errors, `${path}.specularColor`, material.specularColor);
    checkNumber(errors, `${path}.anisotropy`, material.anisotropy, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.anisotropyRotation`, material.anisotropyRotation, { min: -720, max: 720, optional: true });
    checkNumber(errors, `${path}.dispersion`, material.dispersion, { min: 0, max: 10, optional: true });
    checkNumber(errors, `${path}.iridescence`, material.iridescence, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.iridescenceIOR`, material.iridescenceIOR, { min: 1, max: 2.5, optional: true });
    if (material.iridescenceThicknessRange !== undefined) {
        if (!Array.isArray(material.iridescenceThicknessRange) || material.iridescenceThicknessRange.length !== 2
            || !material.iridescenceThicknessRange.every((value: unknown) => isFiniteNumber(value)
                && value >= 0 && value <= 10000)) {
            pushIssue(errors, 'error', `${path}.iridescenceThicknessRange`, '应为 [min, max] 两元数组，范围 0-10000');
        }
    }
    checkNumber(errors, `${path}.sheen`, material.sheen, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.sheenRoughness`, material.sheenRoughness, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.attenuationDistance`, material.attenuationDistance, { min: 0, max: 1e6, optional: true });
    checkColor(errors, `${path}.sheenColor`, material.sheenColor);
    checkColor(errors, `${path}.attenuationColor`, material.attenuationColor);
    if (material.vertexColors !== undefined && typeof material.vertexColors !== 'boolean')
        pushIssue(errors, 'error', `${path}.vertexColors`, '应为布尔值');
    if (material.shader !== undefined)
        validateShaderConfig(errors, warnings, `${path}.shader`, material.shader);
}
function validateTextObject(errors: Scene3dIssue[], path: string, object: Record<string, any>) {
    checkString(errors, `${path}.text`, object.text, 500);
    checkNumber(errors, `${path}.size`, object.size, { min: 0.01, max: 100, optional: true });
    checkNumber(errors, `${path}.opacity`, object.opacity, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.padding`, object.padding, { min: 0, max: 64, optional: true });
    checkColor(errors, `${path}.color`, object.color);
    checkColor(errors, `${path}.background`, object.background);
    if (object.align !== undefined && !['left', 'center', 'right'].includes(object.align)) {
        pushIssue(errors, 'error', `${path}.align`, '应为 left | center | right');
    }
    if (object.billboard !== undefined && typeof object.billboard !== 'boolean') {
        pushIssue(errors, 'error', `${path}.billboard`, '应为布尔值');
    }
}
function validateLineObject(errors: Scene3dIssue[], path: string, object: Record<string, any>) {
    if (!Array.isArray(object.points) || object.points.length < 2) {
        pushIssue(errors, 'error', `${path}.points`, 'line 需要至少 2 个 [x,y,z] 点', '如 "points": [[0,0,0],[1,1,0]]');
        return;
    }
    if (object.points.length > 512) {
        pushIssue(errors, 'error', `${path}.points`, '点数量不能超过 512');
    }
    object.points.forEach((point: unknown, index: number) => checkVec3(errors, `${path}.points[${index}]`, point));
    checkNumber(errors, `${path}.width`, object.width, { min: 0, max: 10, optional: true });
    if (object.closed !== undefined && typeof object.closed !== 'boolean') {
        pushIssue(errors, 'error', `${path}.closed`, '应为布尔值');
    }
}
function validateBarsObject(errors: Scene3dIssue[], path: string, object: Record<string, any>) {
    const values = object.values;
    if (!Array.isArray(values) || values.length === 0) {
        pushIssue(errors, 'error', `${path}.values`, 'bars 需要非空数值数组', '如 "values": [5, 2, 9, 1]');
        return;
    }
    if (values.length > SCENE3D_MAX_BARS) {
        pushIssue(errors, 'error', `${path}.values`, `最多 ${SCENE3D_MAX_BARS} 根柱子`);
        return;
    }
    values.forEach((value: unknown, index: number) => { if (!isFiniteNumber(value))
            pushIssue(errors, 'error', `${path}.values[${index}]`, `应为有限数值，实际为 ${JSON.stringify(value)}`);
    });
    checkNumber(errors, `${path}.barWidth`, object.barWidth, { min: 0.001, max: 100, optional: true });
    checkNumber(errors, `${path}.gap`, object.gap, { min: 0, max: 100, optional: true });
    checkNumber(errors, `${path}.maxHeight`, object.maxHeight, { min: 0.001, max: 1000, optional: true });
    checkNumber(errors, `${path}.labelSize`, object.labelSize, { min: 0.01, max: 10, optional: true });
    checkColor(errors, `${path}.highlightColor`, object.highlightColor);
    checkColor(errors, `${path}.labelColor`, object.labelColor);
    if (object.axis !== undefined && !['x', 'z'].includes(object.axis)) {
        pushIssue(errors, 'error', `${path}.axis`, '应为 x | z');
    }
    if (object.highlight !== undefined) { if (!Array.isArray(object.highlight)) {
            pushIssue(errors, 'error', `${path}.highlight`, '应为下标数组，如 [0, 2]');
        } else { for (const index of object.highlight) {
                if (!isFiniteNumber(index) || !Number.isInteger(index) || index < 0 || index >= values.length) {
                    pushIssue(errors, 'error', `${path}.highlight`, `下标 ${JSON.stringify(index)} 超出 values 范围 0..${values.length - 1}`);
                }
            }
        }
    }
}
function validateGraphObject(errors: Scene3dIssue[], path: string, object: Record<string, any>) {
    const nodes = object.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0) {
        pushIssue(errors, 'error', `${path}.nodes`, 'graph 需要非空 nodes 数组');
        return;
    }
    if (nodes.length > SCENE3D_MAX_GRAPH_NODES) {
        pushIssue(errors, 'error', `${path}.nodes`, `最多 ${SCENE3D_MAX_GRAPH_NODES} 个节点`);
        return;
    }
    const ids = new Set<string>();
    nodes.forEach((node: unknown, index: number) => {
        const nodePath = `${path}.nodes[${index}]`;
        if (!isRecord(node)) { pushIssue(errors, 'error', nodePath, '应为对象');
            return;
        }
        checkVec3(errors, `${nodePath}.position`, node.position);
        checkNumber(errors, `${nodePath}.radius`, node.radius, { min: 0.001, max: 100, optional: true });
        checkColor(errors, `${nodePath}.color`, node.color);
        if (node.label !== undefined && typeof node.label !== 'string')
            pushIssue(errors, 'error', `${nodePath}.label`, '应为字符串');
        if (node.id !== undefined) { if (typeof node.id !== 'string' || !node.id.trim()) {
                pushIssue(errors, 'error', `${nodePath}.id`, '应为非空字符串');
            } else if (ids.has(node.id)) {
                pushIssue(errors, 'error', `${nodePath}.id`, `节点 id 重复：${node.id}`);
            } else { ids.add(node.id);
            }
        }
    });
    checkNumber(errors, `${path}.edgeWidth`, object.edgeWidth, { min: 0, max: 10, optional: true });
    checkColor(errors, `${path}.edgeColor`, object.edgeColor);
    checkColor(errors, `${path}.nodeColor`, object.nodeColor);
    checkNumber(errors, `${path}.labelSize`, object.labelSize, { min: 0.01, max: 10, optional: true });
    checkColor(errors, `${path}.labelColor`, object.labelColor);
    if (object.edges === undefined)
        return;
    if (!Array.isArray(object.edges)) {
        pushIssue(errors, 'error', `${path}.edges`, '应为 [from, to] 数组的数组');
        return;
    }
    object.edges.forEach((edge: unknown, index: number) => {
        const edgePath = `${path}.edges[${index}]`;
        if (!Array.isArray(edge) || edge.length !== 2) {
            pushIssue(errors, 'error', edgePath, '应为 [from, to]（下标或节点 id）');
            return;
        }
        const resolve = (endpoint: unknown): boolean => { if (isFiniteNumber(endpoint) && Number.isInteger(endpoint))
                return endpoint >= 0 && endpoint < nodes.length;
            if (typeof endpoint === 'string')
                return ids.has(endpoint) || (Number.isInteger(Number(endpoint)) && Number(endpoint) >= 0 && Number(endpoint) < nodes.length);
            return false;
        };
        if (!resolve(edge[0]) || !resolve(edge[1])) { pushIssue(errors, 'error', edgePath, '边端点不存在（用节点下标或 nodes[].id）');
        }
    });
}
function validateMotion(errors: Scene3dIssue[], warnings: Scene3dIssue[], path: string, motion: unknown) {
    if (motion === undefined)
        return;
    if (!isRecord(motion)) { pushIssue(errors, 'error', path, 'animate 应为对象');
        return;
    }
    const known = new Set(['spin', 'bob', 'pulse']);
    for (const key of Object.keys(motion)) { if (!known.has(key))
            pushIssue(warnings, 'warning', `${path}.${key}`, '未知动画预设（渲染时会被忽略）');
    }
    if (motion.spin !== undefined) { if (isFiniteNumber(motion.spin)) { if (Math.abs(motion.spin) > 3600)
                pushIssue(errors, 'error', `${path}.spin`, '转速绝对值不能超过 3600 度/秒');
        } else if (isRecord(motion.spin)) { if (!['x', 'y', 'z'].includes(motion.spin.axis ?? 'y')) {
                pushIssue(errors, 'error', `${path}.spin.axis`, '应为 x | y | z');
            }
            checkNumber(errors, `${path}.spin.speed`, motion.spin.speed, { min: -3600, max: 3600 });
        } else {
            pushIssue(errors, 'error', `${path}.spin`, '应为数值（度/秒）或 { axis, speed }');
        }
    }
    for (const key of ['bob', 'pulse'] as const) { const preset = motion[key];
        if (preset === undefined)
            continue;
        if (!isRecord(preset)) {
            pushIssue(errors, 'error', `${path}.${key}`, '应为 { amplitude, period }');
            continue;
        }
        checkNumber(errors, `${path}.${key}.amplitude`, preset.amplitude, { min: 0, max: 100, optional: true });
        checkNumber(errors, `${path}.${key}.period`, preset.period, { min: 0.05, max: 600, optional: true });
    }
}
function validateObject(errors: Scene3dIssue[], warnings: Scene3dIssue[], path: string, object: unknown, depth: number, stats: {
    objects: number;
    models: number;
    groups: number;
}): number { if (!isRecord(object)) { pushIssue(errors, 'error', path, '应为对象');
        return 0;
    }
    if (depth > SCENE3D_MAX_DEPTH) {
        pushIssue(errors, 'error', path, `嵌套层级超过 ${SCENE3D_MAX_DEPTH}`);
        return 0;
    }
    stats.objects += 1;
    const type = object.type;
    if (typeof type !== 'string' || !(SCENE3D_OBJECT_TYPES as readonly string[]).includes(type)) {
        pushIssue(errors, 'error', `${path}.type`, `应为 ${SCENE3D_OBJECT_TYPES.join(' | ')} 之一`, `当前值 ${JSON.stringify(type)}`);
        return 0;
    }
    const extraKeys = type === 'text'
        ? TEXT_OBJECT_KEYS
        : type === 'particles' || type === 'beam'
            ? FX_OBJECT_KEYS
            : null;
    for (const key of Object.keys(object)) { if (OBJECT_KEYS.has(key) || extraKeys?.has(key))
            continue;
        pushIssue(warnings, 'warning', `${path}.${key}`, '未知字段（渲染时会被忽略）');
    }
    if (object.position !== undefined)
        checkVec3(errors, `${path}.position`, object.position);
    if (object.rotation !== undefined)
        checkVec3(errors, `${path}.rotation`, object.rotation, 36000);
    if (object.scale !== undefined) { if (isFiniteNumber(object.scale)) { if (object.scale <= 0)
                pushIssue(errors, 'error', `${path}.scale`, '必须大于 0');
        } else if (isVec3(object.scale)) { if (object.scale.some((value) => value <= 0))
                pushIssue(errors, 'error', `${path}.scale`, '分量必须大于 0');
        } else {
            pushIssue(errors, 'error', `${path}.scale`, '应为数值或 [x, y, z] 三元数组');
        }
    }
    validateMaterial(errors, warnings, `${path}.material`, object.material);
    if (type === 'model') { stats.models += 1;
        checkString(errors, `${path}.src`, object.src);
    }
    if (type === 'group') { stats.groups += 1;
        if (!Array.isArray(object.children) || object.children.length === 0) {
            pushIssue(errors, 'error', `${path}.children`, 'group 需要非空 children 数组');
            return 0;
        }
        for (let index = 0; index < object.children.length; index += 1) {
            validateObject(errors, warnings, `${path}.children[${index}]`, object.children[index], depth + 1, stats);
        }
    }
    if (type === 'box' && object.size !== undefined && !isFiniteNumber(object.size) && !isVec3(object.size)) {
        pushIssue(errors, 'error', `${path}.size`, '应为数值或 [x, y, z] 三元数组');
    }
    if (type === 'text')
        validateTextObject(errors, path, object);
    if (type === 'particles')
        validateParticlesObject(errors, path, object);
    if (type === 'beam')
        validateBeamObject(errors, path, object);
    if (type === 'water')
        validateWaterObject(errors, warnings, path, object);
    if (type === 'instances')
        validateInstancesObject(errors, path, object);
    if (type === 'mesh')
        validateMeshObject(errors, path, object);
    if (type === 'line')
        validateLineObject(errors, path, object);
    if (type === 'bars')
        validateBarsObject(errors, path, object);
    if (type === 'graph')
        validateGraphObject(errors, path, object);
    validateMotion(errors, warnings, `${path}.animate`, object.animate);
    for (const field of POSITIVE_FIELDS) { if (object[field] !== undefined)
            checkNumber(errors, `${path}.${field}`, object[field], { min: 0 });
    }
    for (const field of INTEGER_FIELDS) { if (object[field] !== undefined)
            checkNumber(errors, `${path}.${field}`, object[field], { min: 1, max: 256, integer: true });
    }
    return estimateObjectTriangles(object);
}
function validateParticlesObject(errors: Scene3dIssue[], path: string, object: Record<string, any>) {
    checkNumber(errors, `${path}.count`, object.count, { min: 1, max: SCENE3D_MAX_PARTICLES, integer: true });
    if (object.seed !== undefined)
        checkNumber(errors, `${path}.seed`, object.seed, { min: 0, max: 1000000, integer: true, optional: true });
    if (object.drift !== undefined)
        checkNumber(errors, `${path}.drift`, object.drift, { min: -100, max: 100, optional: true });
    if (object.twinkle !== undefined)
        checkNumber(errors, `${path}.twinkle`, object.twinkle, { min: 0, max: 1, optional: true });
    if (object.size !== undefined && !isFiniteNumber(object.size)) {
        pushIssue(errors, 'error', `${path}.size`, '应为数值（粒径）');
    }
    if (object.color !== undefined)
        checkColor(errors, `${path}.color`, object.color);
    if (object.opacity !== undefined)
        checkNumber(errors, `${path}.opacity`, object.opacity, { min: 0, max: 1, optional: true });
}
function validateBeamObject(errors: Scene3dIssue[], path: string, object: Record<string, any>) {
    if (object.length !== undefined)
        checkNumber(errors, `${path}.length`, object.length, { min: 0.001, max: 10000, optional: true });
    if (object.width !== undefined)
        checkNumber(errors, `${path}.width`, object.width, { min: 0.001, max: 10000, optional: true });
    if (object.angle !== undefined)
        checkNumber(errors, `${path}.angle`, object.angle, { min: 0.1, max: 89, optional: true });
    if (object.color !== undefined)
        checkColor(errors, `${path}.color`, object.color);
    if (object.opacity !== undefined)
        checkNumber(errors, `${path}.opacity`, object.opacity, { min: 0, max: 1, optional: true });
}
const WATER_KEYS = new Set(['deepColor', 'shallowColor', 'reflection', 'waveScale', 'waveHeight', 'waveSpeed',
    'distortion', 'glint', 'glintColor', 'opacity', 'fresnelPower', 'reflectionResolution', 'roughness',]);
function validateWaterObject(errors: Scene3dIssue[], warnings: Scene3dIssue[], path: string, object: Record<string, any>) {
    if (object.water === undefined)
        return;
    const waterPath = `${path}.water`;
    if (!isRecord(object.water)) { pushIssue(errors, 'error', waterPath, '应为对象');
        return;
    }
    for (const key of Object.keys(object.water)) { if (!WATER_KEYS.has(key))
            pushIssue(warnings, 'warning', `${waterPath}.${key}`, '未知水面字段（渲染时会被忽略）');
    }
    checkColor(errors, `${waterPath}.deepColor`, object.water.deepColor);
    checkColor(errors, `${waterPath}.shallowColor`, object.water.shallowColor);
    checkColor(errors, `${waterPath}.glintColor`, object.water.glintColor);
    checkNumber(errors, `${waterPath}.reflection`, object.water.reflection, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${waterPath}.waveScale`, object.water.waveScale, { min: 0.0001, max: 10, optional: true });
    checkNumber(errors, `${waterPath}.waveHeight`, object.water.waveHeight, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${waterPath}.waveSpeed`, object.water.waveSpeed, { min: -10, max: 10, optional: true });
    checkNumber(errors, `${waterPath}.distortion`, object.water.distortion, { min: 0, max: 0.5, optional: true });
    checkNumber(errors, `${waterPath}.glint`, object.water.glint, { min: 0, max: 20, optional: true });
    checkNumber(errors, `${waterPath}.opacity`, object.water.opacity, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${waterPath}.fresnelPower`, object.water.fresnelPower, { min: 1, max: 12, optional: true });
    checkNumber(errors, `${waterPath}.reflectionResolution`, object.water.reflectionResolution, { min: 0.1, max: 1, optional: true });
    checkNumber(errors, `${waterPath}.roughness`, object.water.roughness, { min: 0, max: 1, optional: true });
}
function validateInstancesObject(errors: Scene3dIssue[], path: string, object: Record<string, any>) {
    if (object.geometry !== undefined && !['box', 'sphere', 'cylinder', 'cone', 'capsule', 'plane', 'ring', 'torus'].includes(String(object.geometry))) {
        pushIssue(errors, 'error', `${path}.geometry`, '应为 box | sphere | cylinder | cone | capsule | plane | ring | torus');
    }
    if (!Array.isArray(object.positions) || object.positions.length === 0) {
        pushIssue(errors, 'error', `${path}.positions`, 'instances 需要非空 positions 数组', '如 "positions": [[0,0,0],[2,0,0]]');
        return;
    }
    if (object.positions.length > SCENE3D_MAX_INSTANCES)
        pushIssue(errors, 'error', `${path}.positions`, `实例数不能超过 ${SCENE3D_MAX_INSTANCES}`);
    object.positions.slice(0, SCENE3D_MAX_INSTANCES).forEach((position: unknown, index: number) => checkVec3(errors, `${path}.positions[${index}]`, position));
    for (const field of ['rotations', 'scales'] as const) { const list = object[field];
        if (list === undefined)
            continue;
        if (!Array.isArray(list)) {
            pushIssue(errors, 'error', `${path}.${field}`, '应为数组');
            continue;
        }
        if (list.length !== object.positions.length) {
            pushIssue(errors, 'error', `${path}.${field}`, `长度 ${list.length} 与 positions(${object.positions.length}) 不一致`);
        }
        if (field === 'rotations') {
            list.slice(0, SCENE3D_MAX_INSTANCES).forEach((rotation: unknown, index: number) => checkVec3(errors, `${path}.rotations[${index}]`, rotation, 36000));
        } else {
            list.slice(0, SCENE3D_MAX_INSTANCES).forEach((scale: unknown, index: number) => { if (isFiniteNumber(scale)) { if (scale <= 0)
                        pushIssue(errors, 'error', `${path}.scales[${index}]`, '缩放必须大于 0');
                } else if (isVec3(scale)) { if (scale.some((value) => value <= 0))
                        pushIssue(errors, 'error', `${path}.scales[${index}]`, '缩放分量必须大于 0');
                } else { pushIssue(errors, 'error', `${path}.scales[${index}]`, '应为数值或 [x, y, z] 三元数组');
                }
            });
        }
    }
}
function validateMeshObject(errors: Scene3dIssue[], path: string, object: Record<string, any>) {
    const vertices = object.vertices;
    if (!Array.isArray(vertices) || vertices.length === 0) {
        pushIssue(errors, 'error', `${path}.vertices`, 'mesh 需要展平顶点数组（3 的倍数）');
        return;
    }
    if (vertices.length % 3 !== 0)
        pushIssue(errors, 'error', `${path}.vertices`, '顶点数组长度必须是 3 的倍数');
    const vertexCount = Math.floor(vertices.length / 3);
    if (vertexCount > SCENE3D_MAX_MESH_VERTICES)
        pushIssue(errors, 'error', `${path}.vertices`, `顶点数不能超过 ${SCENE3D_MAX_MESH_VERTICES}`);
    if (!vertices.every(isFiniteNumber))
        pushIssue(errors, 'error', `${path}.vertices`, '顶点坐标必须全部是有限数值');
    if (object.indices !== undefined) {
        if (!Array.isArray(object.indices) || object.indices.length % 3 !== 0) {
            pushIssue(errors, 'error', `${path}.indices`, '索引数组长度必须是 3 的倍数');
        } else { if (!object.indices.every((value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < vertexCount))
                pushIssue(errors, 'error', `${path}.indices`, `索引必须是 0-${Math.max(0, vertexCount - 1)} 的整数`);
        }
    }
    if (object.normals !== undefined) { if (!Array.isArray(object.normals) || object.normals.length !== vertices.length || !object.normals.every(isFiniteNumber))
            pushIssue(errors, 'error', `${path}.normals`, '法线数组长度应与 vertices 一致且均为有限数值');
    }
    if (object.uvs !== undefined) { if (!Array.isArray(object.uvs) || object.uvs.length !== vertexCount * 2 || !object.uvs.every(isFiniteNumber))
            pushIssue(errors, 'error', `${path}.uvs`, 'UV 数组长度应为 vertexCount × 2');
    }
    if (object.colors !== undefined) { if (!Array.isArray(object.colors)
            || (object.colors.length !== vertexCount * 3 && object.colors.length !== vertexCount * 4)
            || !object.colors.every(isFiniteNumber)) {
            pushIssue(errors, 'error', `${path}.colors`, '颜色数组长度应为 vertexCount × 3 或 × 4');
        }
    }
}
function validateCameraMotion(errors: Scene3dIssue[], path: string, motion: unknown) { if (!isRecord(motion)) {
        pushIssue(errors, 'error', path, '应为对象', '如 { "type": "orbit", "angle": 90 }');
        return;
    }
    if (!(SCENE3D_CAMERA_MOTION_TYPES as readonly string[]).includes(String(motion.type))) {
        pushIssue(errors, 'error', `${path}.type`, `应为 ${SCENE3D_CAMERA_MOTION_TYPES.join(' | ')}`);
        return;
    }
    if (motion.center !== undefined)
        checkVec3(errors, `${path}.center`, motion.center);
    if (motion.radius !== undefined)
        checkNumber(errors, `${path}.radius`, motion.radius, { min: 0, max: 100000, optional: true });
    for (const key of ['height', 'angle', 'distance', 'amplitude', 'frequency']) { if (motion[key] !== undefined)
            checkNumber(errors, `${path}.${key}`, motion[key], { min: -100000, max: 100000, optional: true });
    }
    if (motion.seed !== undefined)
        checkNumber(errors, `${path}.seed`, motion.seed, { min: 0, max: 1000000, integer: true, optional: true });
    if (motion.ease !== undefined && !['linear', 'in', 'out', 'inOut'].includes(String(motion.ease))) {
        pushIssue(errors, 'error', `${path}.ease`, '应为 linear | in | out | inOut');
    }
}
function validateRenderPost(errors: Scene3dIssue[], warnings: Scene3dIssue[], path: string, post: unknown) {
    if (post === undefined)
        return;
    if (!isRecord(post)) { pushIssue(errors, 'error', path, '应为对象');
        return;
    }
    const known = new Set(['bloom', 'dof', 'vignette', 'grain', 'colorGrade', 'aa', 'ao', 'ssr', 'passes']);
    for (const key of Object.keys(post)) { if (!known.has(key))
            pushIssue(warnings, 'warning', `${path}.${key}`, '未知后期项（渲染时会被忽略）');
    }
    if (post.bloom !== undefined) { if (!isRecord(post.bloom)) {
            pushIssue(errors, 'error', `${path}.bloom`, '应为对象');
        } else {
            checkNumber(errors, `${path}.bloom.strength`, post.bloom.strength, { min: 0, max: 5, optional: true });
            checkNumber(errors, `${path}.bloom.radius`, post.bloom.radius, { min: 0, max: 1, optional: true });
            checkNumber(errors, `${path}.bloom.threshold`, post.bloom.threshold, { min: 0, max: 1, optional: true });
        }
    }
    if (post.dof !== undefined) { if (!isRecord(post.dof)) {
            pushIssue(errors, 'error', `${path}.dof`, '应为对象');
        } else {
            checkNumber(errors, `${path}.dof.focus`, post.dof.focus, { min: 0, max: 100000, optional: true });
            checkNumber(errors, `${path}.dof.aperture`, post.dof.aperture, { min: 0, max: 1, optional: true });
            checkNumber(errors, `${path}.dof.maxBlur`, post.dof.maxBlur, { min: 0, max: 0.05, optional: true });
        }
    }
    if (post.vignette !== undefined)
        checkNumber(errors, `${path}.vignette`, post.vignette, { min: 0, max: 1, optional: true });
    if (post.grain !== undefined)
        checkNumber(errors, `${path}.grain`, post.grain, { min: 0, max: 1, optional: true });
    if (post.aa !== undefined && !(SCENE3D_POST_AA as readonly string[]).includes(String(post.aa))) {
        pushIssue(errors, 'error', `${path}.aa`, `应为 ${SCENE3D_POST_AA.join(' | ')}`);
    }
    if (post.colorGrade !== undefined) { if (!isRecord(post.colorGrade)) {
            pushIssue(errors, 'error', `${path}.colorGrade`, '应为对象');
        } else {
            checkNumber(errors, `${path}.colorGrade.exposure`, post.colorGrade.exposure, { min: -5, max: 5, optional: true });
            checkNumber(errors, `${path}.colorGrade.contrast`, post.colorGrade.contrast, { min: 0, max: 3, optional: true });
            checkNumber(errors, `${path}.colorGrade.saturation`, post.colorGrade.saturation, { min: 0, max: 3, optional: true });
            checkNumber(errors, `${path}.colorGrade.temperature`, post.colorGrade.temperature, { min: -1, max: 1, optional: true });
            checkNumber(errors, `${path}.colorGrade.tint`, post.colorGrade.tint, { min: -1, max: 1, optional: true });
            if (post.colorGrade.lift !== undefined)
                checkVec3(errors, `${path}.colorGrade.lift`, post.colorGrade.lift);
            if (post.colorGrade.gain !== undefined)
                checkVec3(errors, `${path}.colorGrade.gain`, post.colorGrade.gain);
        }
    }
    if (post.ao !== undefined) { if (!isRecord(post.ao)) {
            pushIssue(errors, 'error', `${path}.ao`, '应为对象');
        } else {
            checkNumber(errors, `${path}.ao.intensity`, post.ao.intensity, { min: 0, max: 2, optional: true });
            checkNumber(errors, `${path}.ao.radius`, post.ao.radius, { min: 0.001, max: 1e5, optional: true });
            checkNumber(errors, `${path}.ao.distanceExponent`, post.ao.distanceExponent, { min: 0.1, max: 10, optional: true });
            checkNumber(errors, `${path}.ao.thickness`, post.ao.thickness, { min: 0.001, max: 1e5, optional: true });
            checkNumber(errors, `${path}.ao.scale`, post.ao.scale, { min: 0, max: 10, optional: true });
            checkNumber(errors, `${path}.ao.samples`, post.ao.samples, { min: 4, max: 64, integer: true, optional: true });
            if (post.ao.screenSpaceRadius !== undefined && typeof post.ao.screenSpaceRadius !== 'boolean')
                pushIssue(errors, 'error', `${path}.ao.screenSpaceRadius`, '应为布尔值');
        }
    }
    if (post.ssr !== undefined) { if (!isRecord(post.ssr)) {
            pushIssue(errors, 'error', `${path}.ssr`, '应为对象');
        } else {
            checkNumber(errors, `${path}.ssr.intensity`, post.ssr.intensity, { min: 0, max: 1, optional: true });
            checkNumber(errors, `${path}.ssr.maxDistance`, post.ssr.maxDistance, { min: 1, max: 1e6, optional: true });
            checkNumber(errors, `${path}.ssr.thickness`, post.ssr.thickness, { min: 0.001, max: 1000, optional: true });
            checkNumber(errors, `${path}.ssr.resolutionScale`, post.ssr.resolutionScale, { min: 0.1, max: 1, optional: true });
            if (post.ssr.blur !== undefined && typeof post.ssr.blur !== 'boolean')
                pushIssue(errors, 'error', `${path}.ssr.blur`, '应为布尔值');
            if (post.ssr.bouncing !== undefined && typeof post.ssr.bouncing !== 'boolean')
                pushIssue(errors, 'error', `${path}.ssr.bouncing`, '应为布尔值');
        }
    }
    if (post.passes !== undefined) {
        if (!Array.isArray(post.passes)) {
            pushIssue(errors, 'error', `${path}.passes`, '应为数组');
        } else { if (post.passes.length > SCENE3D_MAX_POST_PASSES)
                pushIssue(errors, 'error', `${path}.passes`, `最多 ${SCENE3D_MAX_POST_PASSES} 个自定义后期 pass`);
            post.passes.slice(0, SCENE3D_MAX_POST_PASSES).forEach((pass: unknown, index: number) => { const passPath = `${path}.passes[${index}]`;
                if (!isRecord(pass)) { pushIssue(errors, 'error', passPath, '应为对象');
                    return;
                }
                const hasFile = typeof pass.fragment === 'string' && pass.fragment.trim().length > 0;
                const hasInline = typeof pass.fragmentSource === 'string' && pass.fragmentSource.trim().length > 0;
                if (!hasFile && !hasInline)
                    pushIssue(errors, 'error', passPath, '需要 fragment（.glsl 文件）或 fragmentSource（内联片元源码）');
                for (const key of Object.keys(pass)) { if (!['name', 'fragment', 'fragmentSource', 'uniforms', 'linear', 'enabled'].includes(key))
                        pushIssue(warnings, 'warning', `${passPath}.${key}`, '未知自定义 pass 字段（渲染时会被忽略）');
                }
                if (pass.fragment !== undefined && !hasFile)
                    pushIssue(errors, 'error', `${passPath}.fragment`, '应为非空 .glsl 路径');
                if (pass.enabled !== undefined && typeof pass.enabled !== 'boolean')
                    pushIssue(errors, 'error', `${passPath}.enabled`, '应为布尔值');
                if (pass.linear !== undefined && typeof pass.linear !== 'boolean')
                    pushIssue(errors, 'error', `${passPath}.linear`, '应为布尔值');
                if (pass.uniforms !== undefined) { if (!isRecord(pass.uniforms)) {
                        pushIssue(errors, 'error', `${passPath}.uniforms`, 'uniforms 应为对象'); } else if (Object.keys(pass.uniforms).length > SCENE3D_MAX_POST_UNIFORMS) {
                        pushIssue(errors, 'error', `${passPath}.uniforms`, `uniform 数量不能超过 ${SCENE3D_MAX_POST_UNIFORMS}`);
                    }
                }
            });
        }
    }
}
function validateRenderFog(errors: Scene3dIssue[], path: string, fog: unknown) { if (fog === undefined)
        return;
    if (!isRecord(fog)) { pushIssue(errors, 'error', path, '应为对象');
        return;
    }
    if (fog.color !== undefined)
        checkColor(errors, `${path}.color`, fog.color);
    if (fog.density !== undefined)
        checkNumber(errors, `${path}.density`, fog.density, { min: 0, max: 1, optional: true });
    if (fog.near !== undefined)
        checkNumber(errors, `${path}.near`, fog.near, { min: 0, max: 100000, optional: true });
    if (fog.far !== undefined)
        checkNumber(errors, `${path}.far`, fog.far, { min: 0, max: 100000, optional: true });
}
function validateRenderHdr(errors: Scene3dIssue[], path: string, hdr: unknown) { if (hdr === undefined)
        return;
    if (!isRecord(hdr)) { pushIssue(errors, 'error', path, '应为对象');
        return;
    }
    const src = typeof hdr.src === 'string' ? hdr.src.trim() : '';
    if (!src) {
        pushIssue(errors, 'error', `${path}.src`, '需要 .hdr / .exr 文件路径（相对场景文件）');
    } else if (!/\.(hdr|exr)$/i.test(src)) {
        pushIssue(errors, 'error', `${path}.src`, '仅支持 .hdr / .exr');
    }
    if (hdr.intensity !== undefined)
        checkNumber(errors, `${path}.intensity`, hdr.intensity, { min: 0, max: 20, optional: true });
    if (hdr.background !== undefined && typeof hdr.background !== 'boolean') {
        pushIssue(errors, 'error', `${path}.background`, '应为布尔值');
    }
}
function validateRenderSky(errors: Scene3dIssue[], path: string, sky: unknown) { if (sky === undefined)
        return;
    if (!isRecord(sky)) { pushIssue(errors, 'error', path, '应为对象');
        return;
    }
    if (sky.sunPosition !== undefined)
        checkVec3(errors, `${path}.sunPosition`, sky.sunPosition);
    if (sky.turbidity !== undefined)
        checkNumber(errors, `${path}.turbidity`, sky.turbidity, { min: 0, max: 20, optional: true });
    if (sky.rayleigh !== undefined)
        checkNumber(errors, `${path}.rayleigh`, sky.rayleigh, { min: 0, max: 4, optional: true });
    if (sky.mieCoefficient !== undefined)
        checkNumber(errors, `${path}.mieCoefficient`, sky.mieCoefficient, { min: 0, max: 0.1, optional: true });
    if (sky.mieDirectionalG !== undefined)
        checkNumber(errors, `${path}.mieDirectionalG`, sky.mieDirectionalG, { min: 0, max: 1, optional: true });
}
function validateRenderClouds(errors: Scene3dIssue[], path: string, clouds: unknown) { if (clouds === undefined)
        return;
    if (!isRecord(clouds)) { pushIssue(errors, 'error', path, '应为对象');
        return;
    }
    checkNumber(errors, `${path}.coverage`, clouds.coverage, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.density`, clouds.density, { min: 0.1, max: 5, optional: true });
    checkNumber(errors, `${path}.scale`, clouds.scale, { min: 0.05, max: 20, optional: true });
    checkNumber(errors, `${path}.speed`, clouds.speed, { min: -5, max: 5, optional: true });
    checkNumber(errors, `${path}.opacity`, clouds.opacity, { min: 0, max: 1, optional: true });
    checkNumber(errors, `${path}.horizonFade`, clouds.horizonFade, { min: 0.001, max: 1, optional: true });
    checkColor(errors, `${path}.color`, clouds.color);
    checkColor(errors, `${path}.shadowColor`, clouds.shadowColor);
    checkColor(errors, `${path}.sunColor`, clouds.sunColor);
}
function validateLight(errors: Scene3dIssue[], warnings: Scene3dIssue[], path: string, light: unknown) {
    if (!isRecord(light)) { pushIssue(errors, 'error', path, '应为对象');
        return;
    }
    if (!(SCENE3D_LIGHT_TYPES as readonly string[]).includes(String(light.type))) {
        pushIssue(errors, 'error', `${path}.type`, `应为 ${SCENE3D_LIGHT_TYPES.join(' | ')} 之一`);
    }
    for (const key of Object.keys(light)) { if (!LIGHT_KEYS.has(key))
            pushIssue(warnings, 'warning', `${path}.${key}`, '未知字段（渲染时会被忽略）');
    }
    checkColor(errors, `${path}.color`, light.color);
    checkColor(errors, `${path}.skyColor`, light.skyColor);
    checkColor(errors, `${path}.groundColor`, light.groundColor);
    checkNumber(errors, `${path}.intensity`, light.intensity, { min: 0, max: 100, optional: true });
    if (light.position !== undefined)
        checkVec3(errors, `${path}.position`, light.position);
    if (light.target !== undefined)
        checkVec3(errors, `${path}.target`, light.target);
    if (light.angle !== undefined)
        checkNumber(errors, `${path}.angle`, light.angle, { min: 1, max: 89, optional: true });
    if (light.penumbra !== undefined)
        checkNumber(errors, `${path}.penumbra`, light.penumbra, { min: 0, max: 1, optional: true });
    if (light.distance !== undefined)
        checkNumber(errors, `${path}.distance`, light.distance, { min: 0, max: 1e6, optional: true });
    if (light.decay !== undefined)
        checkNumber(errors, `${path}.decay`, light.decay, { min: 0, max: 4, optional: true });
    if (light.castShadow !== undefined && typeof light.castShadow !== 'boolean')
        pushIssue(errors, 'error', `${path}.castShadow`, '应为布尔值');
    if (light.shadowMapSize !== undefined)
        checkNumber(errors, `${path}.shadowMapSize`, light.shadowMapSize, { min: 256, max: 4096, integer: true, optional: true });
    if (light.shadowBias !== undefined)
        checkNumber(errors, `${path}.shadowBias`, light.shadowBias, { min: -0.05, max: 0.05, optional: true });
    if (light.shadowNormalBias !== undefined)
        checkNumber(errors, `${path}.shadowNormalBias`, light.shadowNormalBias, { min: 0, max: 1, optional: true });
    if (light.shadowRadius !== undefined)
        checkNumber(errors, `${path}.shadowRadius`, light.shadowRadius, { min: 0, max: 20, optional: true });
    if (light.shadowCameraSize !== undefined)
        checkNumber(errors, `${path}.shadowCameraSize`, light.shadowCameraSize, { min: 0.1, max: 1e6, optional: true });
}
/** 深度遍历收集场景引用的相对资源（模型 / 贴图），用于存在性检查与无头端 URL 映射 */
export function collectScene3dRefs(spec: Record<string, any>): string[] { const refs = new Set<string>();
    const walk = (object: any) => { if (!isRecord(object))
            return;
        if (object.type === 'model' && typeof object.src === 'string' && object.src.trim())
            refs.add(object.src.trim());
        if (isRecord(object.material)) { for (const key of MATERIAL_TEXTURE_KEYS) {
                const src = object.material[key];
                if (typeof src === 'string' && src.trim())
                    refs.add(src.trim());
            }
        }
        if (Array.isArray(object.children))
            object.children.forEach(walk);
    };
    for (const object of Array.isArray(spec?.objects) ? spec.objects : [])
        walk(object);
    for (const ref of collectSceneShaderRefs(spec))
        refs.add(ref);
    const hdrSrc = spec?.render?.hdr?.src;
    if (typeof hdrSrc === 'string' && hdrSrc.trim())
        refs.add(hdrSrc.trim());
    return Array.from(refs);
}
/** 把 `position.x` 这类写法解析成属性 + 分量；非法写法返回 null */
export function parseTrackProperty(property: unknown): Scene3dTrackProperty | null {
    const raw = String(property ?? '').trim();
    const dot = raw.indexOf('.');
    if (dot < 0) { if (!(SCENE3D_TRACK_PROPERTIES as readonly string[]).includes(raw))
            return null;
        return { property: raw };
    }
    if (raw.indexOf('.', dot + 1) >= 0)
        return null;
    const base = raw.slice(0, dot);
    if (!['position', 'rotation', 'scale'].includes(base))
        return null;
    const axis = raw.slice(dot + 1);
    if (!(SCENE3D_TRACK_AXES as readonly string[]).includes(axis))
        return null;
    return { property: base, axis: SCENE3D_TRACK_AXES.indexOf(axis as 'x' | 'y' | 'z') as 0 | 1 | 2 };
}
/**
 * 收集动画可以寻址的对象名：显式 name、bars/graph 生成的子对象名，以及 group 递归。
 * 与运行时命名保持一致；校验器据此提示"target 未命中任何对象"。
 */
export function collectScene3dObjectNames(objects: unknown): Set<string> { const names = new Set<string>();
    const walk = (object: any) => { if (!isRecord(object))
            return;
        const name = typeof object.name === 'string' && object.name.trim() ? object.name.trim() : '';
        if (name)
            names.add(name);
        if (object.type === 'bars' && Array.isArray(object.values)) { const base = name || 'bars';
            object.values.forEach((_: unknown, index: number) => names.add(`${base}[${index}]`));
        }
        if (object.type === 'graph' && Array.isArray(object.nodes)) {
            object.nodes.forEach((node: any, index: number) => {
                names.add(`node-${isRecord(node) && typeof node.id === 'string' && node.id.trim() ? node.id.trim() : index}`);
            });
            if (Array.isArray(object.edges)) {
                object.edges.forEach((_: unknown, index: number) => names.add(`edge-${index}`));
            }
        }
        if (Array.isArray(object.children))
            object.children.forEach(walk);
    };
    for (const object of Array.isArray(objects) ? objects : [])
        walk(object);
    return names;
}
/** camera 轨道属性解析：`position` / `position.x` / `target` / `fov` */
export function parseCameraTrackProperty(property: unknown): Scene3dTrackProperty | null {
    const raw = String(property ?? '').trim();
    const dot = raw.indexOf('.');
    if (dot < 0) { if (!(SCENE3D_CAMERA_TRACK_PROPERTIES as readonly string[]).includes(raw))
            return null;
        return { property: raw };
    }
    if (raw.indexOf('.', dot + 1) >= 0)
        return null;
    const base = raw.slice(0, dot);
    if (!(SCENE3D_CAMERA_TRACK_PROPERTIES as readonly string[]).includes(base))
        return null;
    if (base === 'fov')
        return null;
    const axis = raw.slice(dot + 1);
    if (!(SCENE3D_TRACK_AXES as readonly string[]).includes(axis))
        return null;
    return { property: base, axis: SCENE3D_TRACK_AXES.indexOf(axis as 'x' | 'y' | 'z') as 0 | 1 | 2 };
}
function validateTrackValue(errors: Scene3dIssue[], path: string, property: Scene3dTrackProperty, value: unknown) {
    if (property.property === 'fov') { checkNumber(errors, path, value, { min: 5, max: 120 });
        return;
    }
    if (property.property === 'color' || property.property === 'emissive') { if (!isColorValue(value))
            pushIssue(errors, 'error', path, '颜色关键帧应为 #rrggbb 或标准色名');
        return;
    }
    if (property.property === 'text') { if (typeof value !== 'string')
            pushIssue(errors, 'error', path, '文字关键帧应为字符串'); else if (value.length > 500)
            pushIssue(errors, 'error', path, '文字长度不能超过 500 字符');
        return;
    }
    if (property.property === 'opacity') { checkNumber(errors, path, value, { min: 0, max: 1 });
        return;
    }
    if (property.property === 'emissiveIntensity') { checkNumber(errors, path, value, { min: 0, max: 10 });
        return;
    }
    if (property.axis !== undefined) { checkNumber(errors, path, value, { min: -100000, max: 100000 });
        return;
    }
    if (property.property === 'scale') { if (isFiniteNumber(value)) { if (value <= 0)
                pushIssue(errors, 'error', path, '缩放必须大于 0');
        } else if (isVec3(value)) { if (value.some((entry) => entry <= 0))
                pushIssue(errors, 'error', path, '缩放分量必须大于 0');
        } else { pushIssue(errors, 'error', path, '应为数值或 [x, y, z] 三元数组');
        }
        return;
    }
    checkVec3(errors, path, value, 100000);
}
function validateAnimation(errors: Scene3dIssue[], warnings: Scene3dIssue[], animation: unknown, objectNames: Set<string>, objects: unknown): Scene3dValidation['animation'] {
    if (animation === undefined)
        return null;
    if (!isRecord(animation)) { pushIssue(errors, 'error', 'animation', '应为对象', '如 { "duration": 6, "tracks": [...] }');
        return null;
    }
    const known = new Set(['duration', 'fps', 'loop', 'autoplay', 'tracks']);
    for (const key of Object.keys(animation)) { if (!known.has(key))
            pushIssue(warnings, 'warning', `animation.${key}`, '未知字段（渲染时会被忽略）');
    }
    checkNumber(errors, 'animation.duration', animation.duration, { min: 0.05, max: SCENE3D_MAX_DURATION });
    checkNumber(errors, 'animation.fps', animation.fps, { min: 1, max: 120, integer: true, optional: true });
    for (const flag of ['loop', 'autoplay']) {
        if (animation[flag] !== undefined && typeof animation[flag] !== 'boolean') {
            pushIssue(errors, 'error', `animation.${flag}`, '应为布尔值');
        }
    }
    const duration = isFiniteNumber(animation.duration) ? animation.duration : 0;
    const tracks = animation.tracks;
    let trackCount = 0;
    if (tracks === undefined) { pushIssue(warnings, 'warning', 'animation.tracks', '未声明 tracks；动画只会播放对象级 animate 预设');
    } else if (!Array.isArray(tracks)) { pushIssue(errors, 'error', 'animation.tracks', '应为数组');
    } else { if (tracks.length > SCENE3D_MAX_TRACKS) {
            pushIssue(errors, 'error', 'animation.tracks', `最多 ${SCENE3D_MAX_TRACKS} 条轨道`);
        }
        const trackLimit = Math.min(tracks.length, SCENE3D_MAX_TRACKS);
        for (let index = 0; index < trackLimit; index += 1) { const track: any = tracks[index];
            const trackPath = `animation.tracks[${index}]`;
            if (!isRecord(track)) { pushIssue(errors, 'error', trackPath, '应为对象');
                continue;
            }
            const target = typeof track.target === 'string' ? track.target.trim() : '';
            // 场景里存在名为 camera 的对象时保持 v1 语义（轨道作用于该对象），避免破坏既有资产
            const isCameraTarget = target === 'camera' && !objectNames.has('camera');
            if (!target) {
                pushIssue(errors, 'error', `${trackPath}.target`, '需要对象 name（objects[].name 或 bars[i]/node-id），相机写 camera');
            } else if (!isCameraTarget && objectNames.size > 0 && !objectNames.has(target)) {
                pushIssue(warnings, 'warning', `${trackPath}.target`, `未匹配到任何对象：${target}`, '给目标对象加 name，或核对生成名 bars[i] / node-<id>');
            }
            const property = isCameraTarget
                ? parseCameraTrackProperty(track.property)
                : parseTrackProperty(track.property);
            if (!property) {
                pushIssue(errors, 'error', `${trackPath}.property`, isCameraTarget
                    ? `camera 轨道应为 ${SCENE3D_CAMERA_TRACK_PROPERTIES.join(' | ')}（position/target 可加 .x/.y/.z）`
                    : `应为 ${SCENE3D_TRACK_PROPERTIES.join(' | ')}（position/rotation/scale 可加 .x/.y/.z）`);
            }
            if (track.ease !== undefined && !(SCENE3D_EASES as readonly string[]).includes(String(track.ease))) {
                pushIssue(errors, 'error', `${trackPath}.ease`, `应为 ${SCENE3D_EASES.join(' | ')}`);
            }
            if (track.mode !== undefined && !['absolute', 'offset'].includes(String(track.mode))) {
                pushIssue(errors, 'error', `${trackPath}.mode`, '应为 absolute | offset');
            }
            const keys = track.keys;
            if (!Array.isArray(keys) || keys.length === 0) {
                pushIssue(errors, 'error', `${trackPath}.keys`, '需要非空 [time, value] 数组');
                continue;
            }
            if (keys.length > 2000) {
                pushIssue(errors, 'error', `${trackPath}.keys`, '单条轨道最多 2000 个关键帧');
                continue;
            }
            let previous = -Infinity;
            let last = 0;
            for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) { const key: any = keys[keyIndex];
                if (!Array.isArray(key) || key.length !== 2) {
                    pushIssue(errors, 'error', `${trackPath}.keys[${keyIndex}]`, '应为 [time, value]');
                    continue;
                }
                const time = key[0];
                const value = key[1];
                if (!isFiniteNumber(time) || time < 0) {
                    pushIssue(errors, 'error', `${trackPath}.keys[${keyIndex}][0]`, '时间应为 >= 0 的秒数');
                } else { if (time < previous - 1e-9) {
                        pushIssue(errors, 'error', `${trackPath}.keys[${keyIndex}][0]`, '时间必须递增');
                    }
                    previous = time;
                    last = time;
                }
                if (!property)
                    continue;
                // 常见轴分量数值关键帧：合法时零字符串/零闭包分配；仅在错误时构造完整路径
                if (property.axis !== undefined) { if (!isFiniteNumber(value)) {
                        pushIssue(errors, 'error', `${trackPath}.keys[${keyIndex}][1]`, `应为有限数值，实际为 ${JSON.stringify(value)}`);
                    } else if (value < -100000) {
                        pushIssue(errors, 'error', `${trackPath}.keys[${keyIndex}][1]`, '不能小于 -100000');
                    } else if (value > 100000) {
                        pushIssue(errors, 'error', `${trackPath}.keys[${keyIndex}][1]`, '不能大于 100000');
                    }
                } else {
                    validateTrackValue(errors, `${trackPath}.keys[${keyIndex}][1]`, property, value);
                }
            }
            if (duration > 0 && last > duration + 1e-6) {
                pushIssue(warnings, 'warning', trackPath, `最后关键帧 ${last}s 超出 duration ${duration}s，超出部分不会播放`, '增大 duration 或压缩时间轴');
            }
            trackCount += 1;
        }
    }
    const presets = countMotionPresets(objects);
    return { duration: isFiniteNumber(animation.duration) ? animation.duration : 0,
        fps: isFiniteNumber(animation.fps) ? animation.fps : 30, loop: animation.loop === true, tracks: trackCount,
        presets, };
}
function validateAudio(errors: Scene3dIssue[], warnings: Scene3dIssue[], audio: unknown, timelineDuration: number): Scene3dValidation['audio'] {
    if (audio === undefined)
        return null;
    if (!isRecord(audio)) {
        pushIssue(errors, 'error', 'audio', '应为对象', '如 { "cues": [{ "at": 0.5, "sound": "pop" }] }');
        return null;
    }
    for (const key of Object.keys(audio)) { if (!AUDIO_KEYS.has(key))
            pushIssue(warnings, 'warning', `audio.${key}`, '未知字段（合成时会被忽略）');
    }
    if (audio.enabled !== undefined && typeof audio.enabled !== 'boolean') {
        pushIssue(errors, 'error', 'audio.enabled', '应为布尔值');
    }
    checkNumber(errors, 'audio.master', audio.master, { min: 0, max: 2, optional: true });
    checkNumber(errors, 'audio.sampleRate', audio.sampleRate, { min: 8000, max: 96000, integer: true, optional: true });
    for (const flag of ['normalize', 'auto']) { if (audio[flag] !== undefined && typeof audio[flag] !== 'boolean') {
            pushIssue(errors, 'error', `audio.${flag}`, '应为布尔值');
        }
    }
    let bed: string | null = null;
    if (audio.bed !== undefined && audio.bed !== null) { if (typeof audio.bed === 'string') {
            if ((SCENE3D_AUDIO_BEDS as readonly string[]).includes(audio.bed)) { bed = audio.bed;
            } else {
                pushIssue(errors, 'error', 'audio.bed', `应为 ${SCENE3D_AUDIO_BEDS.join(' | ')}`, '可写 "bed": "music" 或 { "sound": "music", "gain": 0.06 }');
            }
        } else if (isRecord(audio.bed)) { const sound = audio.bed.sound;
            if (sound !== undefined && !(SCENE3D_AUDIO_BEDS as readonly string[]).includes(String(sound))) {
                pushIssue(errors, 'error', 'audio.bed.sound', `应为 ${SCENE3D_AUDIO_BEDS.join(' | ')}`);
            } else { bed = String(sound ?? 'music');
            }
            checkNumber(errors, 'audio.bed.gain', audio.bed.gain, { min: 0, max: 1, optional: true });
        } else { pushIssue(errors, 'error', 'audio.bed', '应为字符串或对象');
        }
    }
    let cueCount = 0;
    if (audio.cues !== undefined && !Array.isArray(audio.cues)) { pushIssue(errors, 'error', 'audio.cues', '应为数组');
    } else if (Array.isArray(audio.cues)) { if (audio.cues.length > SCENE3D_MAX_AUDIO_CUES) {
            pushIssue(errors, 'error', 'audio.cues', `最多 ${SCENE3D_MAX_AUDIO_CUES} 个 cue（超出请合并或拆分场景）`);
        }
        audio.cues.slice(0, SCENE3D_MAX_AUDIO_CUES).forEach((cue: unknown, index: number) => {
            const cuePath = `audio.cues[${index}]`;
            if (!isRecord(cue)) { pushIssue(errors, 'error', cuePath, '应为对象', '如 { "at": 1.2, "sound": "pop" }');
                return;
            }
            for (const key of Object.keys(cue)) { if (!AUDIO_CUE_KEYS.has(key))
                    pushIssue(warnings, 'warning', `${cuePath}.${key}`, '未知字段（合成时会被忽略）');
            }
            checkNumber(errors, `${cuePath}.at`, cue.at, { min: 0, max: SCENE3D_MAX_DURATION });
            const sound = typeof cue.sound === 'string' ? cue.sound.trim() : '';
            if (!sound) {
                pushIssue(errors, 'error', `${cuePath}.sound`, `需要音效名（${SCENE3D_AUDIO_SOUNDS.join(' | ')}）`);
            } else if (!(SCENE3D_AUDIO_SOUNDS as readonly string[]).includes(sound)) {
                pushIssue(errors, 'error', `${cuePath}.sound`, `应为 ${SCENE3D_AUDIO_SOUNDS.join(' | ')}`, '自定义音色用 sound="tone" + freq/wave');
            }
            checkNumber(errors, `${cuePath}.gain`, cue.gain, { min: 0, max: 2, optional: true });
            checkNumber(errors, `${cuePath}.pan`, cue.pan, { min: -1, max: 1, optional: true });
            checkNumber(errors, `${cuePath}.pitch`, cue.pitch, { min: 0.1, max: 8, optional: true });
            checkNumber(errors, `${cuePath}.duration`, cue.duration, { min: 0.01, max: 10, optional: true });
            if (cue.wave !== undefined && !(SCENE3D_AUDIO_WAVES as readonly string[]).includes(String(cue.wave))) {
                pushIssue(errors, 'error', `${cuePath}.wave`, `应为 ${SCENE3D_AUDIO_WAVES.join(' | ')}`);
            }
            checkNumber(errors, `${cuePath}.freq`, cue.freq, { min: 20, max: 20000, optional: true });
            checkNumber(errors, `${cuePath}.toFreq`, cue.toFreq, { min: 20, max: 20000, optional: true });
            for (const field of ['attack', 'decay', 'release']) {
                checkNumber(errors, `${cuePath}.${field}`, cue[field], { min: 0, max: 10, optional: true });
            }
            checkNumber(errors, `${cuePath}.noise`, cue.noise, { min: 0, max: 1, optional: true });
            if (cue.filter !== undefined) { if (!isRecord(cue.filter)) {
                    pushIssue(errors, 'error', `${cuePath}.filter`, '应为对象');
                } else { for (const key of Object.keys(cue.filter)) { if (!AUDIO_FILTER_KEYS.has(key)) {
                            pushIssue(warnings, 'warning', `${cuePath}.filter.${key}`, '未知字段（合成时会被忽略）');
                        }
                    }
                    if (cue.filter.type !== undefined && !(SCENE3D_AUDIO_FILTERS as readonly string[]).includes(String(cue.filter.type))) {
                        pushIssue(errors, 'error', `${cuePath}.filter.type`, `应为 ${SCENE3D_AUDIO_FILTERS.join(' | ')}`);
                    }
                    checkNumber(errors, `${cuePath}.filter.freq`, cue.filter.freq, { min: 20, max: 20000, optional: true });
                    checkNumber(errors, `${cuePath}.filter.toFreq`, cue.filter.toFreq, { min: 20, max: 20000, optional: true });
                    checkNumber(errors, `${cuePath}.filter.q`, cue.filter.q, { min: 0.2, max: 12, optional: true });
                }
            }
            if (sound === 'tone' && cue.freq === undefined && cue.toFreq === undefined) {
                pushIssue(errors, 'error', `${cuePath}.freq`, 'sound="tone" 需要 freq（或 toFreq）');
            }
            if (sound && sound !== 'tone') { const ignored = AUDIO_TONE_KEYS.filter((key) => cue[key] !== undefined);
                if (ignored.length > 0) {
                    pushIssue(warnings, 'warning', cuePath, `${ignored.join('/')} 只在 sound="tone" 时生效，预设音效会忽略`);
                }
            }
            if (timelineDuration > 0 && isFiniteNumber(cue.at) && cue.at > timelineDuration + 1e-6) {
                pushIssue(warnings, 'warning', `${cuePath}.at`, `${cue.at}s 超出 animation.duration ${timelineDuration}s，整段导出时听不到`, '缩短时间或增大 duration');
            }
            cueCount += 1;
        });
    }
    if (cueCount === 0 && audio.auto !== true && audio.enabled !== false && !bed) {
        pushIssue(warnings, 'warning', 'audio.cues', '没有 cue、没有 bed 且未开启 auto：导出音轨是静音', '加 cues / "bed": "music"，或设 "auto": true 按时间轴自动生成音效');
    }
    return { cues: cueCount, auto: audio.auto === true, bed };
}
function countMotionPresets(objects: unknown): number { let count = 0;
    const walk = (object: any) => { if (!isRecord(object))
            return;
        if (isRecord(object.animate))
            count += Object.keys(object.animate).length;
        if (Array.isArray(object.children))
            object.children.forEach(walk);
    };
    for (const object of Array.isArray(objects) ? objects : [])
        walk(object);
    return count;
}
function validateShots(errors: Scene3dIssue[], input: unknown) { if (input === undefined)
        return null;
    const { shots, errors: shotErrors } = normalizeShots(input);
    for (const message of shotErrors)
        pushIssue(errors, 'error', 'shots', message);
    if (shotErrors.length > 0)
        return null;
    const total = totalShotDuration(shots);
    if (total > SCENE3D_MAX_DURATION) {
        pushIssue(errors, 'error', 'shots', `镜头总时长 ${total}s 超过 ${SCENE3D_MAX_DURATION}s`);
        return null;
    }
    return shots;
}
function validateSubtitles(errors: Scene3dIssue[], input: unknown) { if (input === undefined)
        return null;
    const { subtitles, errors: subtitleErrors } = normalizeSubtitles(input);
    for (const message of subtitleErrors)
        pushIssue(errors, 'error', 'subtitles', message);
    return subtitleErrors.length > 0 ? null : subtitles;
}
function jsonStringByteLength(value: string): number {
    let bytes = 2; // 两侧引号
    const length = value.length;
    for (let index = 0; index < length; index += 1) { const code = value.charCodeAt(index);
        if (code === 34 || code === 92) { bytes += 2;
        } else if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) { bytes += 2;
        } else if (code < 0x20) { bytes += 6;
        } else if (code < 0x80) { bytes += 1;
        } else if (code < 0x800) { bytes += 2;
        } else if (code >= 0xD800 && code <= 0xDBFF) {
            const next = index + 1 < length ? value.charCodeAt(index + 1) : 0;
            if (next >= 0xDC00 && next <= 0xDFFF) { bytes += 4;
                index += 1;
            } else { bytes += 6;
            }
        } else if (code >= 0xDC00 && code <= 0xDFFF) { bytes += 6;
        } else { bytes += 3;
        }
    }
    return bytes;
}
/**
 * 等价于 JSON.parse(JSON.stringify(value)) 的深拷贝，同时精确累计序列化后的 UTF-8 字节数。
 * 比 JSON 往返快约 2 倍，也省掉为 JSON 体积上限再跑一遍 JSON.stringify。
 */
function cloneJsonValue(value: any, counter: { bytes: number;
}): any { if (value === null) { counter.bytes += 4;
        return null;
    }
    const type = typeof value;
    if (type === 'string') { counter.bytes += jsonStringByteLength(value);
        return value;
    }
    if (type === 'number') { if (!Number.isFinite(value)) { counter.bytes += 4;
            return null;
        }
        counter.bytes += String(value).length;
        return Object.is(value, -0) ? 0 : value;
    }
    if (type === 'boolean') { counter.bytes += value ? 4 : 5;
        return value;
    }
    if (type === 'bigint') { throw new TypeError('Do not know how to serialize a BigInt');
    }
    if (type !== 'object') {
        // undefined / function / symbol：对象属性由调用方跳过，数组槽位由调用方填 null
        return undefined;
    }
    if (Array.isArray(value)) { counter.bytes += 2;
        const length = value.length;
        const cloned = new Array(length);
        for (let index = 0; index < length; index += 1) { if (index > 0)
                counter.bytes += 1;
            const item = value[index];
            const itemType = typeof item;
            if (item === null) { counter.bytes += 4;
                cloned[index] = null;
            } else if (itemType === 'undefined' || itemType === 'function' || itemType === 'symbol') {
                counter.bytes += 4;
                cloned[index] = null;
            } else { cloned[index] = cloneJsonValue(item, counter);
            }
        }
        return cloned;
    }
    counter.bytes += 2;
    const cloned: Record<string, any> = {};
    let first = true;
    for (const key of Object.keys(value)) { const item = value[key];
        const itemType = typeof item;
        if (itemType === 'undefined' || itemType === 'function' || itemType === 'symbol')
            continue;
        if (!first)
            counter.bytes += 1;
        first = false;
        counter.bytes += jsonStringByteLength(key) + 1;
        cloned[key] = cloneJsonValue(item, counter);
    }
    return cloned;
}
export function validateScene3dSpec(input: unknown, options: { clone?: boolean;
    serializedBytes?: number;
} = {}): Scene3dValidation { const errors: Scene3dIssue[] = [];
    const warnings: Scene3dIssue[] = [];
    if (!isRecord(input)) { return { ok: false, spec: null,
            errors: [{ severity: 'error', path: '(root)', message: '场景规范应为 JSON 对象' }], warnings, summary: 'invalid',
            estimatedTriangles: 0, };
    }
    let spec: Record<string, any>;
    let originalBytes: number;
    if (options.clone === false) { spec = input as Record<string, any>;
        originalBytes = options.serializedBytes ?? Buffer.byteLength(JSON.stringify(input), 'utf8');
    } else { const cloneCounter = { bytes: 0 };
        spec = cloneJsonValue(input, cloneCounter) as Record<string, any>;
        originalBytes = cloneCounter.bytes;
    }
    let schemaAdded = false;
    for (const key of Object.keys(spec)) { if (!TOP_LEVEL_KEYS.has(key))
            pushIssue(warnings, 'warning', key, '未知顶层字段（渲染时会被忽略）');
    }
    if (spec.schema === undefined) { spec.schema = SCENE3D_SCHEMA;
        schemaAdded = true;
        pushIssue(warnings, 'warning', 'schema', `缺少 schema，已补为 "${SCENE3D_SCHEMA}"`);
    } else if (spec.schema !== SCENE3D_SCHEMA) {
        pushIssue(errors, 'error', 'schema', `应为 "${SCENE3D_SCHEMA}"`, `当前值 ${JSON.stringify(spec.schema)}`);
    }
    if (spec.name !== undefined && typeof spec.name !== 'string')
        pushIssue(errors, 'error', 'name', '应为字符串');
    if (spec.description !== undefined && typeof spec.description !== 'string')
        pushIssue(errors, 'error', 'description', '应为字符串');
    checkColor(errors, 'background', spec.background);
    if (spec.camera !== undefined) { if (!isRecord(spec.camera)) { pushIssue(errors, 'error', 'camera', '应为对象');
        } else { if (spec.camera.position !== undefined)
                checkVec3(errors, 'camera.position', spec.camera.position);
            if (spec.camera.target !== undefined)
                checkVec3(errors, 'camera.target', spec.camera.target);
            if (spec.camera.fov !== undefined)
                checkNumber(errors, 'camera.fov', spec.camera.fov, { min: 5, max: 120, optional: true });
            if (spec.camera.motion !== undefined)
                validateCameraMotion(errors, 'camera.motion', spec.camera.motion);
            if (spec.camera.motionFrom !== undefined)
                checkNumber(errors, 'camera.motionFrom', spec.camera.motionFrom, { min: 0, max: SCENE3D_MAX_DURATION, optional: true });
            if (spec.camera.motionTo !== undefined)
                checkNumber(errors, 'camera.motionTo', spec.camera.motionTo, { min: 0, max: SCENE3D_MAX_DURATION, optional: true });
        }
    }
    if (spec.render !== undefined) { if (!isRecord(spec.render)) { pushIssue(errors, 'error', 'render', '应为对象');
        } else {
            if (spec.render.environment !== undefined
                && !(SCENE3D_ENVIRONMENTS as readonly string[]).includes(String(spec.render.environment))) {
                pushIssue(errors, 'error', 'render.environment', `应为 ${SCENE3D_ENVIRONMENTS.join(' | ')}`);
            }
            if (spec.render.toneMapping !== undefined
                && !(SCENE3D_TONE_MAPPINGS as readonly string[]).includes(String(spec.render.toneMapping))) {
                pushIssue(errors, 'error', 'render.toneMapping', `应为 ${SCENE3D_TONE_MAPPINGS.join(' | ')}`);
            }
            if (spec.render.shadowType !== undefined
                && !(SCENE3D_SHADOW_TYPES as readonly string[]).includes(String(spec.render.shadowType))) {
                pushIssue(errors, 'error', 'render.shadowType', `应为 ${SCENE3D_SHADOW_TYPES.join(' | ')}`);
            }
            checkNumber(errors, 'render.exposure', spec.render.exposure, { min: 0.05, max: 8, optional: true });
            checkNumber(errors, 'render.environmentIntensity', spec.render.environmentIntensity, { min: 0, max: 20, optional: true });
            if (spec.render.environmentBackground !== undefined && typeof spec.render.environmentBackground !== 'boolean')
                pushIssue(errors, 'error', 'render.environmentBackground', '应为布尔值');
            if (spec.render.shadows !== undefined && typeof spec.render.shadows !== 'boolean')
                pushIssue(errors, 'error', 'render.shadows', '应为布尔值');
            if (spec.render.antialias !== undefined && typeof spec.render.antialias !== 'boolean')
                pushIssue(errors, 'error', 'render.antialias', '应为布尔值');
            validateRenderPost(errors, warnings, 'render.post', spec.render.post);
            validateRenderFog(errors, 'render.fog', spec.render.fog);
            validateRenderHdr(errors, 'render.hdr', spec.render.hdr);
            validateRenderSky(errors, 'render.sky', spec.render.sky);
            validateRenderClouds(errors, 'render.clouds', spec.render.clouds);
            if (spec.render.environment === 'hdr'
                && !(isRecord(spec.render.hdr) && typeof spec.render.hdr.src === 'string' && spec.render.hdr.src.trim())) {
                pushIssue(errors, 'error', 'render.hdr.src', 'environment="hdr" 需要 render.hdr.src 指向 .hdr / .exr 文件');
            }
            if (spec.render.environment === 'sky' && !isRecord(spec.render.sky)) {
                pushIssue(errors, 'error', 'render.sky', 'environment="sky" 需要 render.sky 配置物理天空，并据此生成 IBL 环境反射');
            }
        }
    }
    if (spec.lights !== undefined) { if (!Array.isArray(spec.lights)) { pushIssue(errors, 'error', 'lights', '应为数组');
        } else { if (spec.lights.length > SCENE3D_MAX_LIGHTS) {
                pushIssue(errors, 'error', 'lights', `最多 ${SCENE3D_MAX_LIGHTS} 盏灯`);
            }
            spec.lights.forEach((light: unknown, index: number) => validateLight(errors, warnings, `lights[${index}]`, light));
        }
    }
    if (!Array.isArray(spec.objects) || spec.objects.length === 0) {
        pushIssue(errors, 'error', 'objects', '需要非空 objects 数组', '至少放一个基础几何体或 model');
        return { ok: false, spec: null, errors, warnings, summary: 'invalid', estimatedTriangles: 0, };
    }
    if (spec.objects.length > SCENE3D_MAX_OBJECTS) {
        pushIssue(errors, 'error', 'objects', `顶层对象数不能超过 ${SCENE3D_MAX_OBJECTS}`);
    }
    const stats = { objects: 0, models: 0, groups: 0 };
    let estimatedTriangles = 0;
    spec.objects.forEach((object: unknown, index: number) => {
        estimatedTriangles += validateObject(errors, warnings, `objects[${index}]`, object, 1, stats);
    });
    const objectNames = collectScene3dObjectNames(spec.objects);
    const animation = validateAnimation(errors, warnings, spec.animation, objectNames, spec.objects);
    const audio = validateAudio(errors, warnings, spec.audio, animation?.duration ?? 0);
    const shots = validateShots(errors, spec.shots);
    const subtitles = validateSubtitles(errors, spec.subtitles);
    if (estimatedTriangles > 500000) {
        pushIssue(warnings, 'warning', 'objects', `预估三角面 ${estimatedTriangles} 偏高，Web 端可能掉帧`, '降低分段数或改用模型');
    }
    // 配色审美：只判有客观依据的冲突（主体糊背景、高饱和撞色、色相过多、灯光同色吃层次）。
    // 这些不阻断渲染（ok 只由 error 决定），但会把"哪几组颜色互斥、为什么、怎么改"讲清楚。
    for (const issue of analyzeScene3dPalette(spec)) {
        pushIssue(issue.severity === 'error' ? errors : warnings, issue.severity, issue.path, issue.message, issue.fix);
    }
    const schemaEntryBytes = Buffer.byteLength(`"schema":${JSON.stringify(SCENE3D_SCHEMA)}`, 'utf8');
    const serializedBytes = originalBytes
        + (schemaAdded ? schemaEntryBytes + (originalBytes > 2 ? 1 : 0) : 0);
    if (serializedBytes > SCENE3D_MAX_SPEC_BYTES) {
        pushIssue(errors, 'error', '(root)', `场景 JSON 超过 ${Math.round(SCENE3D_MAX_SPEC_BYTES / 1024)}KB 上限`);
    }
    const summaryParts = [
        `objects=${stats.objects}`,
        `models=${stats.models}`,
        `groups=${stats.groups}`,
        `lights=${Array.isArray(spec.lights) ? spec.lights.length : 0}`,
        `estTris≈${estimatedTriangles}`,
    ];
    const shaderCount = collectSceneShaderTargets(spec).length;
    if (shaderCount > 0)
        summaryParts.push(`shaders=${shaderCount}`);
    if (animation) {
        summaryParts.push(`anim=${animation.duration}s@${animation.fps}fps tracks=${animation.tracks} modes=${animation.presets}`);
    }
    if (audio) {
        summaryParts.push(`audio=${audio.cues}cues${audio.auto ? '+auto' : ''}${audio.bed ? ` bed=${audio.bed}` : ''}`);
    }
    if (shots)
        summaryParts.push(`shots=${shots.length} total=${totalShotDuration(shots)}s`);
    if (subtitles)
        summaryParts.push(`subtitles=${subtitles.length}`);
    const summary = summaryParts.join(' ');
    return { ok: errors.length === 0, spec: errors.length === 0 ? spec : null, errors, warnings, summary,
        estimatedTriangles, animation, audio, };
}
export function formatScene3dIssues(validation: Scene3dValidation, limit = 12): string { const lines: string[] = [];
    const issues = [...validation.errors, ...validation.warnings].slice(0, limit);
    for (const issue of issues) { const prefix = issue.severity === 'error' ? '✗' : '⚠';
        lines.push(`${prefix} ${issue.path}: ${issue.message}${issue.fix ? `（${issue.fix}）` : ''}`);
    }
    const hidden = validation.errors.length + validation.warnings.length - issues.length;
    if (hidden > 0)
        lines.push(`…另有 ${hidden} 条未显示`);
    return lines.join('\n');
}
