/**
 * scene3d/v1 运行时：把声明式场景 JSON 渲染成可交互/可截图的 three.js 画面。
 *
 * 这是 3D 能力的唯一渲染实现，两个消费者共用：
 * - IDE 客户端：Model3DPreview 直接 import 本模块（Vite 打包）；
 * - 服务端预渲染：electron/scripts/build-scene-runtime.ts 用 esbuild 打成 IIFE，
 *   由 Playwright 载入后截图 PNG / 逐帧导出动画，供 Agent 自检。
 *
 * 除静态几何体外，运行时内置算法可视化所需的数据型基元（bars/graph/text/line）
 * 与确定性的时间轴（keyframe tracks + 对象级 animate 预设），
 * 任意时刻 t 都能复现同一帧，因此"预览所见 = 无头导出所得"。
 *
 * 约束：不依赖 React；所有外部资源都通过 options.resolveUrl 注入，
 * 让客户端走 IPC、无头端走临时 HTTP，渲染逻辑本身保持与宿主环境无关。
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { Sky } from 'three/addons/objects/Sky.js';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { SSRPass } from 'three/addons/postprocessing/SSRPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { FXAAPass } from 'three/addons/postprocessing/FXAAPass.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import { evaluateCameraMotion, grainSeed, particleField, type CameraMotionSpec, type CameraPose, } from './cinematics';
export const SCENE3D_SCHEMA = 'scene3d/v1';
export type Vec3 = [ number, number, number
];
export interface Scene3dShaderSpec {
    /** 顶点/片元 .glsl 文件（相对场景文件）；与 vertexSource/fragmentSource 二选一 */
    vertex?: string;
    fragment?: string;
    vertexSource?: string;
    fragmentSource?: string;
    /** 自定义 uniform 默认值：裸值或 { type, value, colorSpace } */
    uniforms?: Record<string, unknown>;
    blending?: 'normal' | 'additive' | 'subtractive' | 'multiply';
    depthWrite?: boolean;
    depthTest?: boolean;
    transparent?: boolean;
    wireframe?: boolean;
    opacity?: number;
}
export interface Scene3dMaterial {
    color?: string;
    metalness?: number;
    roughness?: number;
    emissive?: string;
    emissiveIntensity?: number;
    opacity?: number;
    transparent?: boolean;
    wireframe?: boolean;
    flatShading?: boolean;
    side?: 'front' | 'back' | 'double';
    map?: string;
    /** PBR 贴图通道：法线/粗糙度/金属度/环境光遮蔽/自发光/透明度/凹凸 */
    normalMap?: string;
    roughnessMap?: string;
    metalnessMap?: string;
    aoMap?: string;
    emissiveMap?: string;
    alphaMap?: string;
    bumpMap?: string;
    bumpScale?: number;
    /** 贴图 UV 变换（所有通道共用） */
    mapRepeat?: [number, number];
    mapOffset?: [number, number];
    mapRotation?: number;
    textureAnisotropy?: number;
    normalScale?: number;
    aoMapIntensity?: number;
    envMapIntensity?: number;
    /** MeshPhysicalMaterial 扩展（存在时启用物理材质：清漆/玻璃/织物/虹彩） */
    clearcoat?: number;
    clearcoatRoughness?: number;
    clearcoatNormalMap?: string;
    clearcoatNormalScale?: number;
    transmission?: number;
    transmissionMap?: string;
    thickness?: number;
    thicknessMap?: string;
    ior?: number;
    specularIntensity?: number;
    specularColor?: string;
    anisotropy?: number;
    anisotropyRotation?: number;
    dispersion?: number;
    iridescence?: number;
    iridescenceIOR?: number;
    iridescenceThicknessRange?: [number, number];
    sheen?: number;
    sheenRoughness?: number;
    sheenColor?: string;
    attenuationColor?: string;
    attenuationDistance?: number;
    /** 顶点色（`mesh` 原始网格自带 colors 时自动启用） */
    vertexColors?: boolean;
    /** 自定义 GLSL 着色器材质（存在时忽略 PBR 字段，使用 ShaderMaterial） */
    shader?: Scene3dShaderSpec;
}
/** 真实感水面：平面镜像反射 + 程序化波浪法线 + 菲涅尔 + 掠射日辉 */
export interface Scene3dWaterSpec {
    deepColor?: string;
    shallowColor?: string;
    /** 0-1：整体反射占比 */
    reflection?: number;
    /** 波浪空间频率（1/m） */
    waveScale?: number;
    /** 波浪法线斜率幅度（0-1） */
    waveHeight?: number;
    waveSpeed?: number;
    /** 反射采样扰动强度（屏幕 UV） */
    distortion?: number;
    glint?: number;
    glintColor?: string;
    opacity?: number;
    fresnelPower?: number;
    /** 镜像渲染分辨率系数（0.25-1，默认 0.5） */
    reflectionResolution?: number;
    roughness?: number;
}
export interface Scene3dInstanceEntry {
    position?: Vec3;
    rotation?: Vec3;
    scale?: Vec3 | number;
}
export interface Scene3dCloudSpec {
    coverage?: number;
    density?: number;
    color?: string;
    shadowColor?: string;
    sunColor?: string;
    scale?: number;
    speed?: number;
    opacity?: number;
    horizonFade?: number;
}
export interface Scene3dObject {
    type: 'box' | 'sphere' | 'cylinder' | 'cone' | 'torus' | 'torusKnot' | 'plane' | 'ring' | 'capsule' | 'text' | 'line' | 'bars' | 'graph' | 'model' | 'group' | 'particles' | 'beam' | 'water' | 'instances' | 'mesh';
    name?: string;
    position?: Vec3;
    /** 角度制，避免模型在弧度上反复算错 */
    rotation?: Vec3;
    scale?: Vec3 | number;
    material?: Scene3dMaterial;
    castShadow?: boolean;
    receiveShadow?: boolean;
    size?: Vec3 | number;
    radius?: number;
    radiusTop?: number;
    radiusBottom?: number;
    height?: number;
    width?: number;
    innerRadius?: number;
    outerRadius?: number;
    tube?: number;
    length?: number;
    arc?: number;
    p?: number;
    q?: number;
    widthSegments?: number;
    heightSegments?: number;
    radialSegments?: number;
    tubularSegments?: number;
    thetaSegments?: number;
    capSegments?: number;
    openEnded?: boolean;
    src?: string;
    children?: Scene3dObject[];
    /** 对象级程序化动效（在时间轴轨道之后叠加） */
    animate?: Scene3dMotion;
    /** text：显示内容，支持 \n 换行 */
    text?: string;
    align?: 'left' | 'center' | 'right';
    background?: string;
    billboard?: boolean;
    padding?: number;
    color?: string;
    opacity?: number;
    /** line：折线点列；width>0 时渲染成管道 */
    points?: Vec3[];
    closed?: boolean;
    /** bars：数据数组可视化 */
    values?: number[];
    barWidth?: number;
    gap?: number;
    maxHeight?: number;
    axis?: 'x' | 'z';
    highlight?: number[];
    highlightColor?: string;
    labels?: boolean;
    labelSize?: number;
    labelColor?: string;
    /** graph：节点-连线图 */
    nodes?: Scene3dGraphNode[];
    edges?: Array<[ number | string, number | string
    ]>;
    edgeColor?: string;
    edgeWidth?: number;
    nodeColor?: string;
    /** particles：粒子数 / 种子 / 漂移速度 / 闪烁强度 / 分布半径 */
    count?: number;
    seed?: number;
    drift?: number;
    twinkle?: number;
    spread?: number;
    /** beam：光束锥角（度） */
    angle?: number;
    /** water：水面材质参数（平面法线朝 +Y，宽高见 width/height） */
    water?: Scene3dWaterSpec;
    /** instances：实例化几何（复用同一 primitive 几何 + material 绘制大量实例） */
    geometry?: 'box' | 'sphere' | 'cylinder' | 'cone' | 'capsule' | 'plane' | 'ring' | 'torus';
    positions?: Vec3[];
    rotations?: Vec3[];
    scales?: Array<Vec3 | number>;
    /** mesh：原始三角网格（展平顶点坐标，3 的倍数；indices 可选；normals/uvs/colors 可选） */
    vertices?: number[];
    indices?: number[];
    normals?: number[];
    uvs?: number[];
    colors?: number[];
}
export interface Scene3dGraphNode {
    id?: string;
    label?: string;
    position: Vec3;
    radius?: number;
    color?: string;
}
/** 对象级程序化动效：不必写关键帧就能让场景"活着" */
export interface Scene3dMotion {
    /** 度/秒；数值 = 绕 Y 轴 */
    spin?: number | { axis?: 'x' | 'y' | 'z';
        speed: number;
    };
    bob?: { amplitude?: number;
        period?: number;
    };
    pulse?: { amplitude?: number;
        period?: number;
    };
}
export type Scene3dTrackEase = 'linear' | 'in' | 'out' | 'inOut' | 'step';
export type Scene3dTrackMode = 'absolute' | 'offset';
export type Scene3dTrackValue = number | Vec3 | string;
export interface Scene3dAnimationTrack {
    /** 目标对象 name（含 bars[i] / node-<id> 这类生成名） */
    target: string;
    /** position | rotation | scale | color | opacity | emissive | emissiveIntensity | text（前三个支持 .x/.y/.z） */
    property: string;
    keys: Array<[ number, Scene3dTrackValue
    ]>;
    ease?: Scene3dTrackEase;
    /** absolute=覆盖基准值；offset=在基准值上叠加 */
    mode?: Scene3dTrackMode;
}
export interface Scene3dAnimationSpec {
    duration: number;
    fps?: number;
    loop?: boolean;
    autoplay?: boolean;
    tracks?: Scene3dAnimationTrack[];
}
export interface Scene3dAnimationInfo {
    duration: number;
    fps: number;
    loop: boolean;
    tracks: number;
    presets: number;
}
export interface Scene3dLight {
    type: 'ambient' | 'directional' | 'point' | 'spot' | 'hemisphere';
    color?: string;
    intensity?: number;
    position?: Vec3;
    target?: Vec3;
    castShadow?: boolean;
    distance?: number;
    /** 角度制 */
    angle?: number;
    penumbra?: number;
    /** 点光/聚光衰减（2=物理平方反比） */
    decay?: number;
    /** hemisphere：天空/地面颜色；其它灯可用 color */
    skyColor?: string;
    groundColor?: string;
    /** 阴影质量与偏移（可选，覆盖全局默认） */
    shadowMapSize?: number;
    shadowBias?: number;
    shadowNormalBias?: number;
    shadowRadius?: number;
    shadowCameraSize?: number;
}
export interface Scene3dPostSpec {
    bloom?: { strength?: number;
        radius?: number;
        threshold?: number;
    };
    dof?: { focus?: number;
        aperture?: number;
        maxBlur?: number;
    };
    vignette?: number;
    grain?: number;
    colorGrade?: { exposure?: number;
        contrast?: number;
        saturation?: number;
        temperature?: number;
        tint?: number;
        lift?: Vec3;
        gain?: Vec3;
    };
    /** 屏幕空间环境光遮蔽（GTAO），补充接触阴影与空间层次 */
    ao?: { intensity?: number;
        radius?: number;
        distanceExponent?: number;
        thickness?: number;
        scale?: number;
        samples?: number;
        screenSpaceRadius?: boolean;
    };
    /** 屏幕空间反射（SSR），适合湿润地面/玻璃幕墙等非平面反射 */
    ssr?: { intensity?: number;
        maxDistance?: number;
        thickness?: number;
        blur?: boolean;
        resolutionScale?: number;
        bouncing?: boolean;
    };
    /** 自定义全屏后期 pass（GLSL 片元着色器；可读取 tDiffuse 并自由实现体积光/镜头效果/风格化调色） */
    passes?: Scene3dPostPassSpec[];
    aa?: 'none' | 'fxaa' | 'smaa';
}
export interface Scene3dPostPassSpec {
    name?: string;
    /** 片元 .glsl 文件（相对场景文件）或内联 fragmentSource */
    fragment?: string;
    fragmentSource?: string;
    uniforms?: Record<string, unknown>;
    /** true=在色调映射前的线性空间执行；默认 false=显示空间执行 */
    linear?: boolean;
    enabled?: boolean;
}
export interface Scene3dSpec {
    schema?: string;
    name?: string;
    description?: string;
    background?: string;
    camera?: { position?: Vec3;
        target?: Vec3;
        fov?: number;
        near?: number;
        far?: number;
        autoFrame?: boolean;
        /** 运镜预设：与时间轴一起确定性求值 */
        motion?: CameraMotionSpec;
        /** 运镜起始秒（多镜头时由工具按镜头注入），默认 0 */
        motionFrom?: number;
        /** 运镜结束秒，默认时间轴时长 */
        motionTo?: number;
    };
    render?: { shadows?: boolean;
        grid?: boolean;
        axes?: boolean;
        /** studio=室内灯箱；hdr=外部 HDR/EXR；sky=由物理天空实时生成 IBL；city/day/dawn/golden/night/overcast=程序化 IBL 环境预设 */
        environment?: 'studio' | 'none' | 'hdr' | 'sky' | 'city' | 'day' | 'dawn' | 'golden' | 'night' | 'overcast';
        environmentIntensity?: number;
        /** 是否把环境贴图作为背景（程序化预设与 hdr 均可用） */
        environmentBackground?: boolean;
        /** 色调映射：默认 aces；写实可配 agx */
        toneMapping?: 'aces' | 'agx' | 'reinhard' | 'cineon' | 'linear' | 'none';
        /** 阴影贴图过滤类型，默认 pcfsoft */
        shadowType?: 'basic' | 'pcf' | 'pcfsoft' | 'vsm';
        exposure?: number;
        antialias?: boolean;
        /** 物理天空（three.js Sky），按太阳方向生成大气散射与日照；需与灯光/环境配合 */
        sky?: { sunPosition?: Vec3;
            turbidity?: number;
            rayleigh?: number;
            mieCoefficient?: number;
            mieDirectionalG?: number;
        };
        /** 程序化体积云层（跟随相机的半球天穹，逐帧确定性演化） */
        clouds?: Scene3dCloudSpec;
        /** 后期处理链：配置后走 EffectComposer，预览与无头导出同源 */
        post?: Scene3dPostSpec;
        fog?: { color?: string;
            density?: number;
            near?: number;
            far?: number;
        };
        hdr?: { src: string;
            intensity?: number;
            background?: boolean;
        };
    };
    lights?: Scene3dLight[];
    objects: Scene3dObject[];
    animation?: Scene3dAnimationSpec;
}
export interface Scene3dBounds {
    min: Vec3;
    max: Vec3;
    size: Vec3;
    center: Vec3;
    radius: number;
}
export interface Scene3dStats {
    objects: number;
    meshes: number;
    triangles: number;
    drawCalls: number;
    textures: number;
    geometries: number;
    animations: number;
    /** 自定义 GLSL ShaderMaterial 数量 */
    shaders?: number;
    /** WebGL 编译/链接错误（存在时对应材质缺失或渲染为空） */
    shaderErrors?: string[];
    bounds: Scene3dBounds;
    durationMs: number;
    animation: Scene3dAnimationInfo | null;
}
export interface Scene3dPixelStats {
    coverage: number;
    meanLuma: number;
    minLuma: number;
    maxLuma: number;
    background: [ number, number, number, number
    ];
}
export interface Scene3dPreviewOptions {
    /** 相对资源（模型/贴图）→ 可加载 URL；缺省按原样使用 */
    resolveUrl?: (src: string) => string | Promise<string>;
    /** 默认 true；false 时只渲染一帧（无头截图） */
    interactive?: boolean;
    width?: number;
    height?: number;
    /** 设备像素比上限，默认交互 2 / 无头 1 */
    maxPixelRatio?: number;
    /** 供 Agent 自检的像素统计（需读回帧缓冲） */
    pixelStats?: boolean;
    /** 初始时间点（秒）；无头渲染用它定位到指定帧 */
    time?: number;
}
export interface Scene3dPreviewHandle {
    resize(width?: number, height?: number): void;
    renderOnce(): void;
    resetView(): void;
    setWireframe(enabled: boolean): void;
    setGrid(enabled: boolean): void;
    setAutoRotate(enabled: boolean): void;
    snapshot(type?: string): string;
    stats(): Scene3dStats;
    pixelStats(): Scene3dPixelStats | null;
    /** 实际渲染后端：software=true 表示 SwiftShader/软光栅（无 GPU 硬件加速） */
    gpuInfo(): { software: boolean;
        pixelRatio: number;
    };
    /** 跳到指定时间点并渲染（确定性；无动画时只重绘） */
    setTime(seconds: number): void;
    play(): void;
    pause(): void;
    isPlaying(): boolean;
    time(): number;
    duration(): number;
    setLoop(enabled: boolean): void;
    animation(): Scene3dAnimationInfo | null;
    dispose(): void;
}
const DEFAULT_BACKGROUND = '#0b0d12';
const DEFAULT_FOV = 40;
const MAX_OBJECTS = 4000;
const DEG2RAD = Math.PI / 180;
function color(value: string | undefined, fallback: string): THREE.Color { if (!value)
        return new THREE.Color(fallback);
    try { return new THREE.Color(value);
    } catch { return new THREE.Color(fallback);
    }
}
function num(value: unknown, fallback: number, min = -Infinity, max = Infinity): number {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(max, Math.max(min, value))
        : fallback;
}
function vec3(value: unknown, fallback: [ number, number, number
]): THREE.Vector3 { if (isVec3(value))
        return new THREE.Vector3(value[0], value[1], value[2]);
    return new THREE.Vector3(fallback[0], fallback[1], fallback[2]);
}
function isVec3(value: unknown): value is Vec3 {
    return Array.isArray(value) && value.length === 3 && value.every((v) => typeof v === 'number' && Number.isFinite(v));
}
export function fileFormatOf(src: string): 'glb' | 'gltf' | 'obj' | 'stl' | '' {
    const clean = String(src).split(/[?#]/)[0].toLowerCase();
    if (clean.endsWith('.glb'))
        return 'glb';
    if (clean.endsWith('.gltf'))
        return 'gltf';
    if (clean.endsWith('.obj'))
        return 'obj';
    if (clean.endsWith('.stl'))
        return 'stl';
    return '';
}
interface Scene3dShaderRuntime {
    sourceCache: Map<string, Promise<string>>;
    materials: Array<{ material: THREE.ShaderMaterial;
        label: string;
    }>;
}
interface ParsedShaderUniform {
    name: string;
    type: string;
    arrayLength?: number;
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseShaderUniformDeclarations(source: string): ParsedShaderUniform[] { const code = String(source ?? '')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\/\/.*$/gm, ' ');
    const declarations: ParsedShaderUniform[] = [];
    const statement = /\buniform\s+(?:(?:highp|mediump|lowp)\s+)?(?:layout\s*\([^)]*\)\s*)?([A-Za-z_]\w*)\s+([^;{}]+);/g;
    let match: RegExpExecArray | null;
    while ((match = statement.exec(code)) !== null) { const type = match[1];
        for (const rawDeclarator of match[2].split(',')) {
            const parsed = /^\s*([A-Za-z_]\w*)\s*(?:\[\s*(\d+)\s*\])?\s*$/.exec(rawDeclarator);
            if (!parsed)
                continue;
            declarations.push({ name: parsed[1], type, ...(parsed[2] ? { arrayLength: Number(parsed[2]) } : {}), });
        }
    }
    return declarations;
}
function unwrapShaderUniform(raw: unknown): { type?: string;
    value: unknown;
    colorSpace: 'srgb' | 'linear';
} { if (isPlainRecord(raw) && Object.prototype.hasOwnProperty.call(raw, 'value')) { return {
            type: typeof raw.type === 'string' && raw.type.trim() ? raw.type.trim() : undefined, value: raw.value,
            colorSpace: raw.colorSpace === 'linear' ? 'linear' : 'srgb', };
    }
    return { value: raw, colorSpace: 'srgb' };
}
function vectorUniform(size: 2 | 3 | 4, value: unknown, allowColor: boolean): THREE.Vector2 | THREE.Vector3 | THREE.Vector4 {
    if (allowColor && typeof value === 'string') { const parsed = color(value, '#ffffff');
        if (size === 2)
            return new THREE.Vector2(parsed.r, parsed.g);
        if (size === 3)
            return new THREE.Vector3(parsed.r, parsed.g, parsed.b);
        return new THREE.Vector4(parsed.r, parsed.g, parsed.b, 1);
    }
    if (typeof value === 'number' && Number.isFinite(value)) { if (size === 2)
            return new THREE.Vector2(value, value);
        if (size === 3)
            return new THREE.Vector3(value, value, value);
        return new THREE.Vector4(value, value, value, value);
    }
    const array = Array.isArray(value) ? value : [];
    const at = (index: number): number => (typeof array[index] === 'number' && Number.isFinite(array[index]) ? array[index] : 0);
    if (size === 2)
        return new THREE.Vector2(at(0), at(1));
    if (size === 3)
        return new THREE.Vector3(at(0), at(1), at(2));
    return new THREE.Vector4(at(0), at(1), at(2), at(3));
}
function convertShaderUniformValue(type: string, value: unknown, arrayLength?: number): unknown { let baseType = type;
    let length = arrayLength;
    const arrayMatch = /^([A-Za-z_]\w*)\s*\[\s*(\d+)\s*\]$/.exec(baseType);
    if (arrayMatch) { baseType = arrayMatch[1];
        length = length ?? Number(arrayMatch[2]);
    }
    if (length !== undefined) { const list = Array.isArray(value) ? value : [];
        return Array.from({ length }, (_, index) => convertShaderUniformValue(baseType, list[index]));
    }
    switch (baseType) { case 'float': return typeof value === 'number' && Number.isFinite(value) ? value : 0;
        case 'int': return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
        case 'uint': return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
        case 'bool': return value === true;
        case 'vec2': return vectorUniform(2, value, false);
        case 'vec3': return vectorUniform(3, value, true);
        case 'vec4': return vectorUniform(4, value, true);
        case 'ivec2': case 'ivec3': case 'ivec4': {
            const size = baseType === 'ivec2' ? 2 : baseType === 'ivec3' ? 3 : 4;
            const array = Array.isArray(value) ? value : [];
            return Array.from({ length: size }, (_, index) => (typeof array[index] === 'number' && Number.isFinite(array[index]) ? Math.trunc(array[index]) : 0));
        }
        case 'bvec2': case 'bvec3': case 'bvec4': {
            const size = baseType === 'bvec2' ? 2 : baseType === 'bvec3' ? 3 : 4;
            const array = Array.isArray(value) ? value : [];
            return Array.from({ length: size }, (_, index) => array[index] === true);
        }
        case 'mat2': { const array = Array.isArray(value) ? value : [];
            return Array.from({ length: 4 }, (_, index) => (typeof array[index] === 'number' && Number.isFinite(array[index]) ? array[index] : 0));
        }
        case 'mat3': { const array = Array.isArray(value) ? value : [];
            return new THREE.Matrix3().fromArray(Array.from({ length: 9 }, (_, index) => (typeof array[index] === 'number' && Number.isFinite(array[index]) ? array[index] : 0)));
        }
        case 'mat4': { const array = Array.isArray(value) ? value : [];
            return new THREE.Matrix4().fromArray(Array.from({ length: 16 }, (_, index) => (typeof array[index] === 'number' && Number.isFinite(array[index]) ? array[index] : 0)));
        }
        case 'sampler2D': return null;
        default: return value;
    }
}
async function loadShaderSource(filePath: string | undefined, inlineSource: string | undefined, resolveUrl: (src: string) => string | Promise<string>, cache: Map<string, Promise<string>>): Promise<string> {
    if (typeof inlineSource === 'string' && inlineSource.trim())
        return inlineSource;
    const src = String(filePath ?? '').trim();
    if (!src)
        throw new Error('着色器缺少源码或文件路径');
    let pending = cache.get(src);
    if (!pending) { pending = (async () => { const url = await resolveUrl(src);
            const response = await fetch(url);
            if (!response.ok)
                throw new Error(`读取着色器失败：${src}（HTTP ${response.status}）`);
            return await response.text();
        })();
        cache.set(src, pending);
    }
    return await pending;
}
async function loadShaderTexture(src: string, colorSpace: 'srgb' | 'linear', textureCache: Map<string, THREE.Texture>, resolveUrl: (src: string) => string | Promise<string>): Promise<THREE.Texture> {
    const key = `shader:${colorSpace}:${src}`;
    const existing = textureCache.get(key);
    if (existing)
        return existing;
    const url = await resolveUrl(src);
    const texture = await new THREE.TextureLoader().loadAsync(url);
    texture.colorSpace = colorSpace === 'linear' ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    textureCache.set(key, texture);
    return texture;
}
const MANAGED_SHADER_UNIFORMS = new Set(['uTime', 'uResolution', 'uAspect', 'uEnvMap', 'uEnvIntensity',
    'uSunDirection', 'uSunColor', 'uFogColor', 'uFogDensity',]);
async function buildShaderMaterial(shaderSpec: Scene3dShaderSpec, materialSpec: Scene3dMaterial, textureCache: Map<string, THREE.Texture>, resolveUrl: (src: string) => string | Promise<string>, runtime: Scene3dShaderRuntime, label: string): Promise<THREE.ShaderMaterial> {
    const vertexShader = await loadShaderSource(shaderSpec.vertex, shaderSpec.vertexSource, resolveUrl, runtime.sourceCache);
    const fragmentShader = await loadShaderSource(shaderSpec.fragment, shaderSpec.fragmentSource, resolveUrl, runtime.sourceCache);
    const declarations = new Map<string, ParsedShaderUniform>();
    for (const parsed of [...parseShaderUniformDeclarations(vertexShader),
        ...parseShaderUniformDeclarations(fragmentShader),]) { if (!declarations.has(parsed.name))
            declarations.set(parsed.name, parsed);
    }
    const opacity = num(shaderSpec.opacity ?? materialSpec.opacity, 1, 0, 1);
    const uniforms: Record<string, THREE.IUniform> = { uTime: { value: 0 },
        uResolution: { value: new THREE.Vector2(1, 1) }, uAspect: { value: 1 }, };
    const provided = isPlainRecord(shaderSpec.uniforms) ? shaderSpec.uniforms : {};
    const textureLoads: Array<Promise<void>> = [];
    const handled = new Set<string>();
    for (const [name, raw] of Object.entries(provided)) {
        if (MANAGED_SHADER_UNIFORMS.has(name))
            continue;
        handled.add(name);
        const descriptor = unwrapShaderUniform(raw);
        const declared = declarations.get(name);
        const effectiveType = descriptor.type ?? declared?.type;
        if (effectiveType === 'sampler2D') { if (typeof descriptor.value === 'string' && descriptor.value.trim()) {
                const src = descriptor.value.trim();
                uniforms[name] = { value: null };
                textureLoads.push((async () => { try {
                        uniforms[name].value = await loadShaderTexture(src, descriptor.colorSpace, textureCache, resolveUrl);
                    } catch (error) { const message = error instanceof Error ? error.message : String(error);
                        throw new Error(`着色器贴图加载失败（${name}）：${src}（${message}）`);
                    }
                })());
            } else { uniforms[name] = { value: null };
            }
            continue;
        }
        uniforms[name] = { value: effectiveType
                ? convertShaderUniformValue(effectiveType, descriptor.value, declared?.arrayLength)
                : descriptor.value, };
    }
    for (const declaration of declarations.values()) { if (handled.has(declaration.name))
            continue;
        if (declaration.name === 'uTime' || declaration.name === 'uResolution' || declaration.name === 'uAspect')
            continue;
        if (declaration.name === 'uOpacity') { uniforms.uOpacity = { value: opacity };
            continue;
        }
        if (declaration.type === 'sampler2D') { uniforms[declaration.name] = { value: null };
            continue;
        }
        uniforms[declaration.name] = {
            value: convertShaderUniformValue(declaration.type, undefined, declaration.arrayLength), };
    }
    if (textureLoads.length > 0)
        await Promise.all(textureLoads);
    const material = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader,
        transparent: shaderSpec.transparent ?? materialSpec.transparent ?? opacity < 1, opacity,
        depthWrite: shaderSpec.depthWrite !== false, depthTest: shaderSpec.depthTest !== false,
        side: materialSpec.side === 'back'
            ? THREE.BackSide
            : materialSpec.side === 'double'
                ? THREE.DoubleSide
                : THREE.FrontSide, blending: shaderSpec.blending === 'additive'
            ? THREE.AdditiveBlending
            : shaderSpec.blending === 'subtractive'
                ? THREE.SubtractiveBlending
                : shaderSpec.blending === 'multiply'
                    ? THREE.MultiplyBlending
                    : THREE.NormalBlending, wireframe: shaderSpec.wireframe ?? materialSpec.wireframe === true, });
    material.name = label;
    material.userData.scene3dShader = true;
    runtime.materials.push({ material, label });
    return material;
}
const MATERIAL_TEXTURE_CHANNELS: Array<{ specKey: keyof Scene3dMaterial;
    materialKey: 'map' | 'normalMap' | 'roughnessMap' | 'metalnessMap' | 'aoMap' | 'emissiveMap' | 'alphaMap' | 'bumpMap'
        | 'clearcoatNormalMap' | 'transmissionMap' | 'thicknessMap';
    colorSpace: 'srgb' | 'linear';
}> = [
    { specKey: 'map', materialKey: 'map', colorSpace: 'srgb' },
    { specKey: 'normalMap', materialKey: 'normalMap', colorSpace: 'linear' },
    { specKey: 'roughnessMap', materialKey: 'roughnessMap', colorSpace: 'linear' },
    { specKey: 'metalnessMap', materialKey: 'metalnessMap', colorSpace: 'linear' },
    { specKey: 'aoMap', materialKey: 'aoMap', colorSpace: 'linear' },
    { specKey: 'emissiveMap', materialKey: 'emissiveMap', colorSpace: 'srgb' },
    { specKey: 'alphaMap', materialKey: 'alphaMap', colorSpace: 'linear' },
    { specKey: 'bumpMap', materialKey: 'bumpMap', colorSpace: 'linear' },
    { specKey: 'clearcoatNormalMap', materialKey: 'clearcoatNormalMap', colorSpace: 'linear' },
    { specKey: 'transmissionMap', materialKey: 'transmissionMap', colorSpace: 'linear' },
    { specKey: 'thicknessMap', materialKey: 'thicknessMap', colorSpace: 'linear' },
];
const PHYSICAL_MATERIAL_KEYS = ['clearcoat', 'clearcoatRoughness', 'clearcoatNormalMap', 'clearcoatNormalScale',
    'transmission', 'transmissionMap', 'thickness', 'thicknessMap', 'ior', 'specularIntensity', 'specularColor',
    'anisotropy', 'anisotropyRotation', 'dispersion', 'iridescence', 'iridescenceIOR', 'iridescenceThicknessRange',
    'sheen', 'sheenRoughness', 'sheenColor', 'attenuationColor', 'attenuationDistance',] as const;
async function loadMaterialTexture(src: string, colorSpace: 'srgb' | 'linear', spec: Scene3dMaterial, textureCache: Map<string, THREE.Texture>, resolveUrl: (src: string) => string | Promise<string>): Promise<THREE.Texture> {
    const repeat = Array.isArray(spec.mapRepeat) && spec.mapRepeat.length === 2 ? spec.mapRepeat : [1, 1];
    const offset = Array.isArray(spec.mapOffset) && spec.mapOffset.length === 2 ? spec.mapOffset : [0, 0];
    const rotation = num(spec.mapRotation, 0, -720, 720);
    const anisotropy = Math.round(num(spec.textureAnisotropy, 4, 1, 16));
    const key = `material:${colorSpace}:${src}:${repeat[0]}x${repeat[1]}:${offset[0]}x${offset[1]}:${rotation}:${anisotropy}`;
    const existing = textureCache.get(key);
    if (existing)
        return existing;
    const url = await resolveUrl(src);
    const texture = await new THREE.TextureLoader().loadAsync(url);
    texture.colorSpace = colorSpace === 'srgb' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(repeat[0], repeat[1]);
    texture.offset.set(offset[0], offset[1]);
    texture.rotation = rotation * DEG2RAD;
    texture.anisotropy = anisotropy;
    texture.needsUpdate = true;
    textureCache.set(key, texture);
    return texture;
}
interface PreparedCustomPostPass {
    name: string;
    fragmentShader: string;
    uniforms: Record<string, THREE.IUniform>;
    linear: boolean;
}
async function prepareCustomPostPasses(postSpec: Scene3dPostSpec | undefined, textureCache: Map<string, THREE.Texture>, resolveUrl: (src: string) => string | Promise<string>, shaderRuntime: Scene3dShaderRuntime): Promise<PreparedCustomPostPass[]> {
    const result: PreparedCustomPostPass[] = [];
    const passes = Array.isArray(postSpec?.passes) ? postSpec.passes : [];
    for (let index = 0; index < passes.length; index += 1) { const pass = passes[index];
        if (!pass || pass.enabled === false)
            continue;
        const fragmentShader = await loadShaderSource(pass.fragment, pass.fragmentSource, resolveUrl, shaderRuntime.sourceCache);
        const declarations = parseShaderUniformDeclarations(fragmentShader);
        const declared = new Map(declarations.map((declaration) => [declaration.name, declaration]));
        const uniforms: Record<string, THREE.IUniform> = { tDiffuse: { value: null },
            uTime: { value: 0 }, uResolution: { value: new THREE.Vector2(1, 1) }, uAspect: { value: 1 } };
        const provided = isPlainRecord(pass.uniforms) ? pass.uniforms : {};
        for (const [name, raw] of Object.entries(provided)) { if (name === 'tDiffuse' || MANAGED_SHADER_UNIFORMS.has(name))
                continue;
            const descriptor = unwrapShaderUniform(raw);
            const declaration = declared.get(name);
            const type = descriptor.type ?? declaration?.type ?? 'float';
            if (type === 'sampler2D') { if (typeof descriptor.value === 'string' && descriptor.value.trim()) {
                    try { uniforms[name] = { value: await loadShaderTexture(descriptor.value.trim(), descriptor.colorSpace,
                            textureCache, resolveUrl), }; } catch { uniforms[name] = { value: null };
                    }
                } else { uniforms[name] = { value: null };
                }
                continue;
            }
            uniforms[name] = { value: convertShaderUniformValue(type, descriptor.value, declaration?.arrayLength) };
        }
        for (const declaration of declarations) { if (Object.prototype.hasOwnProperty.call(uniforms, declaration.name))
                continue;
            uniforms[declaration.name] = { value: declaration.type === 'sampler2D'
                    ? null
                    : convertShaderUniformValue(declaration.type, undefined, declaration.arrayLength), };
        }
        result.push({ name: pass.name ?? `post-pass-${index}`, fragmentShader, uniforms, linear: pass.linear === true });
    }
    return result;
}
async function materialFrom(spec: Scene3dMaterial | undefined, textureCache: Map<string, THREE.Texture>, resolveUrl: (src: string) => string | Promise<string>, shaderRuntime?: Scene3dShaderRuntime, label?: string): Promise<THREE.Material> {
    if (spec?.shader && shaderRuntime) {
        return buildShaderMaterial(spec.shader, spec, textureCache, resolveUrl, shaderRuntime, label || 'shader');
    }
    const opacity = num(spec?.opacity, 1, 0, 1);
    const hasMap = typeof spec?.map === 'string' && Boolean(spec.map.trim());
    const hasPhysical = PHYSICAL_MATERIAL_KEYS.some((key) => spec?.[key] !== undefined);
    const options: THREE.MeshStandardMaterialParameters & Record<string, unknown> = {
        color: color(spec?.color, hasMap ? '#ffffff' : '#c9d1d9'),
        metalness: num(spec?.metalness, 0.05, 0, 1), roughness: num(spec?.roughness, 0.55, 0, 1),
        emissive: color(spec?.emissive ?? (spec?.emissiveMap ? '#ffffff' : undefined), '#000000'),
        emissiveIntensity: num(spec?.emissiveIntensity, 1, 0, 10), opacity,
        transparent: spec?.transparent === true || opacity < 1 || typeof spec?.alphaMap === 'string',
        wireframe: spec?.wireframe === true, flatShading: spec?.flatShading === true,
        side: spec?.side === 'back' ? THREE.BackSide : spec?.side === 'double' ? THREE.DoubleSide : THREE.FrontSide,
        envMapIntensity: num(spec?.envMapIntensity, 1, 0, 20),
    };
    if (hasPhysical) Object.assign(options, {
        clearcoat: num(spec?.clearcoat, 0, 0, 1), clearcoatRoughness: num(spec?.clearcoatRoughness, 0.1, 0, 1),
        transmission: num(spec?.transmission, 0, 0, 1), thickness: num(spec?.thickness, 0, 0, 1000),
        ior: num(spec?.ior, 1.5, 1, 2.5), specularIntensity: num(spec?.specularIntensity, 1, 0, 2),
        specularColor: color(spec?.specularColor, '#ffffff'),
        anisotropy: num(spec?.anisotropy, 0, 0, 1), anisotropyRotation: num(spec?.anisotropyRotation, 0, -720, 720) * DEG2RAD,
        dispersion: num(spec?.dispersion, 0, 0, 10),
        iridescence: num(spec?.iridescence, 0, 0, 1), iridescenceIOR: num(spec?.iridescenceIOR, 1.3, 1, 2.5),
        iridescenceThicknessRange: Array.isArray(spec?.iridescenceThicknessRange)
            ? [num(spec!.iridescenceThicknessRange[0], 100, 0, 10000), num(spec!.iridescenceThicknessRange[1], 400, 0, 10000)]
            : [100, 400],
        sheen: num(spec?.sheen, 0, 0, 1), sheenRoughness: num(spec?.sheenRoughness, 0.5, 0, 1),
        sheenColor: color(spec?.sheenColor, '#ffffff'),
        attenuationColor: color(spec?.attenuationColor, '#ffffff'),
        attenuationDistance: num(spec?.attenuationDistance, Number.POSITIVE_INFINITY, 0, 1e6),
    });
    const material = hasPhysical
        ? new THREE.MeshPhysicalMaterial(options as THREE.MeshPhysicalMaterialParameters)
        : new THREE.MeshStandardMaterial(options);
    for (const channel of MATERIAL_TEXTURE_CHANNELS) {
        const src = spec?.[channel.specKey];
        if (typeof src !== 'string' || !src.trim())
            continue;
        try {
            // 贴图缺失时保留纯色材质；加载与 UV 变换在首帧前完成，保证预览与无头一致
            (material as unknown as Record<string, unknown>)[channel.materialKey] =
                await loadMaterialTexture(src.trim(), channel.colorSpace, spec!, textureCache, resolveUrl);
        } catch {
            // ignore missing texture
        }
    }
    if (spec?.normalScale !== undefined && material.normalScale)
        material.normalScale.set(num(spec.normalScale, 1, 0, 10), num(spec.normalScale, 1, 0, 10));
    if (spec?.clearcoatNormalScale !== undefined && 'clearcoatNormalScale' in material) { const coatScale = material.clearcoatNormalScale as THREE.Vector2;
        coatScale.set(num(spec.clearcoatNormalScale, 1, 0, 10), num(spec.clearcoatNormalScale, 1, 0, 10));
    }
    if (spec?.bumpScale !== undefined && material.bumpScale !== undefined)
        material.bumpScale = num(spec.bumpScale, 1, 0, 10);
    if (spec?.aoMapIntensity !== undefined)
        material.aoMapIntensity = num(spec.aoMapIntensity, 1, 0, 10);
    material.needsUpdate = true;
    return material;
}
function ensureUv1(geometry: THREE.BufferGeometry): void { if (geometry.attributes.uv && !geometry.attributes.uv1)
        geometry.setAttribute('uv1', geometry.attributes.uv);
}
function geometryFrom(object: Scene3dObject): THREE.BufferGeometry {
    const segments = (value: unknown, fallback: number) => Math.round(num(value, fallback, 1, 256));
    switch (object.type) { case 'box': { if (typeof object.size === 'number')
                return new THREE.BoxGeometry(object.size, object.size, object.size);
            const size = isVec3(object.size) ? object.size : [1, 1, 1];
            return new THREE.BoxGeometry(size[0], size[1], size[2]);
        }
        case 'sphere':
            return new THREE.SphereGeometry(num(object.radius, 0.5, 0.001), segments(object.widthSegments, 32), segments(object.heightSegments, 24));
        case 'cylinder':
            return new THREE.CylinderGeometry(num(object.radiusTop, 0.5, 0), num(object.radiusBottom, 0.5, 0), num(object.height, 1, 0.001), segments(object.radialSegments, 32), 1, object.openEnded === true);
        case 'cone':
            return new THREE.ConeGeometry(num(object.radius, 0.5, 0.001), num(object.height, 1, 0.001), segments(object.radialSegments, 32), 1, object.openEnded === true);
        case 'torus':
            return new THREE.TorusGeometry(num(object.radius, 0.5, 0.001), num(object.tube, 0.2, 0.0005), segments(object.radialSegments, 16), segments(object.tubularSegments, 64), num(object.arc, Math.PI * 2, 0.0001, Math.PI * 2));
        case 'torusKnot':
            return new THREE.TorusKnotGeometry(num(object.radius, 0.5, 0.001), num(object.tube, 0.15, 0.0005), segments(object.tubularSegments, 128), segments(object.radialSegments, 16), Math.round(num(object.p, 2, 1, 16)), Math.round(num(object.q, 3, 1, 16)));
        case 'plane':
            return new THREE.PlaneGeometry(num(object.width, 1, 0.001), num(object.height, 1, 0.001), segments(object.widthSegments, 1), segments(object.heightSegments, 1));
        case 'ring':
            return new THREE.RingGeometry(num(object.innerRadius, 0.25, 0), num(object.outerRadius, 0.5, 0.001), segments(object.thetaSegments, 48));
        case 'capsule':
            return new THREE.CapsuleGeometry(num(object.radius, 0.3, 0.001), num(object.length, 0.6, 0.001), segments(object.capSegments, 8), segments(object.radialSegments, 20));
        default: return new THREE.BoxGeometry(1, 1, 1);
    }
}
function applyTransform(target: THREE.Object3D, object: Scene3dObject): void { if (isVec3(object.position))
        target.position.set(object.position[0], object.position[1], object.position[2]);
    if (isVec3(object.rotation)) {
        target.rotation.set(object.rotation[0] * DEG2RAD, object.rotation[1] * DEG2RAD, object.rotation[2] * DEG2RAD);
    }
    if (typeof object.scale === 'number')
        target.scale.setScalar(object.scale); else if (isVec3(object.scale))
        target.scale.set(object.scale[0], object.scale[1], object.scale[2]);
    if (object.name)
        target.name = object.name;
}
function markShadows(object: THREE.Object3D, cast: boolean, receive: boolean): void { object.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) { child.castShadow = cast;
            child.receiveShadow = receive;
        }
    });
}
function boundsOf(root: THREE.Object3D): Scene3dBounds { const box = new THREE.Box3().setFromObject(root);
    if (box.isEmpty())
        box.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    return { min: [box.min.x, box.min.y, box.min.z], max: [box.max.x, box.max.y, box.max.z],
        size: [size.x, size.y, size.z], center: [center.x, center.y, center.z],
        radius: Math.max(size.length() / 2, 0.5), };
}
// ═══════════════════════════════════════════════════════════════
// 文字标签：canvas 纹理 + 世界尺寸平面（可选 billboard）
// ═══════════════════════════════════════════════════════════════
const LABEL_FONT_PX = 64;
const LABEL_MAX_CANVAS = 2048;
const LABEL_FONT_FAMILY = '"Segoe UI", "Microsoft YaHei", system-ui, -apple-system, sans-serif';
export interface Scene3dLabelHandle {
    mesh: THREE.Mesh;
    text: string;
    setText(next: string): void;
    dispose(): void;
}
export interface Scene3dLabelOptions {
    text: string;
    size: number;
    color: string;
    background?: string;
    align?: 'left' | 'center' | 'right';
    padding?: number;
    opacity?: number;
}
export function createLabel(options: Scene3dLabelOptions): Scene3dLabelHandle {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    const size = num(options.size, 0.35, 0.01);
    const padding = Math.round(num(options.padding, 14, 0, 64));
    const material = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide,
        toneMapped: false, opacity: num(options.opacity, 1, 0, 1), });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.renderOrder = 10;
    let texture: THREE.CanvasTexture | null = null;
    let current = '';
    /**
     * 上一次创建纹理时的画布尺寸。
     *
     * three.js 的 WebGLTextures 只在 texture.source 首次上传时用 texStorage2D
     * 分配**不可变**的 GL 纹理存储，之后 needsUpdate 只走 texSubImage2D，不会按
     * canvas 新尺寸重新分配。文字变短时，多出来的旧纹理像素留在右侧；文字变长时
     * 上传区域超过旧存储直接失败。而平面几何按新画布宽高比变窄/变宽，UV 0..1
     * 仍采样整张旧纹理，于是旧文字被压进新平面，形成字幕残影/叠字。
     * 画布尺寸一变就必须换一个新的 CanvasTexture（新的 Source → 重新 texStorage2D），
     * 不能复用旧纹理做局部上传。
     */
    let textureWidth = 0;
    let textureHeight = 0;
    /**
     * 上一次重建平面几何时的宽高。
     *
     * 平面尺寸只取决于 `size × 画布宽高比`，与文字内容无关；而动画里的数值标签几乎每帧
     * 都在换字。旧实现每次换字都 `dispose()` 旧的 PlaneGeometry 再 new 一个，等于逐帧
     * 释放/重传 GPU 顶点缓冲。只有宽高比真的变了才需要换几何。
     */
    let geometryWidth = 0;
    let geometryHeight = 0;
    const draw = (text: string) => { const lines = String(text ?? '').split('\n').slice(0, 8);
        if (context) {
            context.font = `600 ${LABEL_FONT_PX}px ${LABEL_FONT_FAMILY}`;
            let maxWidth = 16;
            for (const line of lines)
                maxWidth = Math.max(maxWidth, context.measureText(line).width);
            const lineHeight = LABEL_FONT_PX * 1.28;
            canvas.width = Math.min(LABEL_MAX_CANVAS, Math.max(16, Math.ceil(maxWidth + padding * 2)));
            canvas.height = Math.min(LABEL_MAX_CANVAS, Math.max(16, Math.ceil(lineHeight * lines.length + padding * 2)));
            // 重新设置尺寸会重置 2D 上下文状态，必须重设字体与对齐
            context.clearRect(0, 0, canvas.width, canvas.height);
            if (options.background) { const radius = Math.min(18, canvas.height * 0.25);
                context.fillStyle = options.background;
                context.beginPath();
                context.moveTo(radius, 0);
                context.lineTo(canvas.width - radius, 0);
                context.quadraticCurveTo(canvas.width, 0, canvas.width, radius);
                context.lineTo(canvas.width, canvas.height - radius);
                context.quadraticCurveTo(canvas.width, canvas.height, canvas.width - radius, canvas.height);
                context.lineTo(radius, canvas.height);
                context.quadraticCurveTo(0, canvas.height, 0, canvas.height - radius);
                context.lineTo(0, radius);
                context.quadraticCurveTo(0, 0, radius, 0);
                context.closePath();
                context.fill();
            }
            context.font = `600 ${LABEL_FONT_PX}px ${LABEL_FONT_FAMILY}`;
            context.textBaseline = 'middle';
            context.textAlign = options.align ?? 'center';
            context.fillStyle = options.color;
            const x = options.align === 'left' ? padding : options.align === 'right' ? canvas.width - padding : canvas.width / 2;
            lines.forEach((line, index) => context.fillText(line, x, padding + lineHeight * (index + 0.5)));
        }
        if (!texture || textureWidth !== canvas.width || textureHeight !== canvas.height) {
            // 尺寸变化必须换一个新的 Source/Texture，不能复用旧 GL 分配做局部上传。
            const previous = texture;
            texture = new THREE.CanvasTexture(canvas);
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.anisotropy = 4;
            texture.minFilter = THREE.LinearFilter;
            texture.magFilter = THREE.LinearFilter;
            texture.generateMipmaps = false;
            material.map = texture;
            material.needsUpdate = true;
            textureWidth = canvas.width;
            textureHeight = canvas.height;
            previous?.dispose();
        } else { texture.needsUpdate = true;
        }
        const planeWidth = size * (canvas.width / Math.max(1, canvas.height));
        const planeHeight = size;
        if (planeWidth !== geometryWidth || planeHeight !== geometryHeight) { mesh.geometry.dispose();
            mesh.geometry = new THREE.PlaneGeometry(planeWidth, planeHeight);
            geometryWidth = planeWidth;
            geometryHeight = planeHeight;
        }
        current = text;
    };
    draw(options.text);
    return { mesh, get text() { return current;
        }, setText(next: string) { if (next !== current)
                draw(next);
        }, dispose() { texture?.dispose();
            material.dispose();
            mesh.geometry.dispose();
        }, };
}
// ═══════════════════════════════════════════════════════════════
// 数据型基元：bars / graph / line / text
// ═══════════════════════════════════════════════════════════════
interface SceneBuildContext {
    textureCache: Map<string, THREE.Texture>;
    resolveUrl: (src: string) => string | Promise<string>;
    shaderRuntime: Scene3dShaderRuntime;
    /** 每帧对齐相机的文字标签 */
    billboards: THREE.Mesh[];
    /** 对象级程序化动效 */
    motions: Array<{ object: THREE.Object3D;
        motion: Scene3dMotion;
    }>;
    /** 支持 text 属性轨道的标签 */
    labels: Map<THREE.Object3D, Scene3dLabelHandle>;
}
function buildTextObject(object: Scene3dObject, context: SceneBuildContext): THREE.Object3D {
    const label = createLabel({ text: String(object.text ?? ''), size: num(object.size as number, 0.35, 0.01),
        color: object.color ?? object.material?.color ?? '#e6edf3', background: object.background, align: object.align,
        padding: object.padding, opacity: object.opacity ?? object.material?.opacity, });
    const mesh = label.mesh;
    applyTransform(mesh, object);
    if (object.billboard !== false)
        context.billboards.push(mesh);
    context.labels.set(mesh, label);
    return mesh;
}
function buildLineObject(object: Scene3dObject): THREE.Object3D {
    const points = (Array.isArray(object.points) ? object.points : [])
        .filter(isVec3)
        .map((point) => new THREE.Vector3(point[0], point[1], point[2]));
    if (points.length < 2)
        return new THREE.Group();
    const strokeColor = color(object.material?.color, '#8b949e');
    const opacity = num(object.material?.opacity, 1, 0, 1);
    const stroke = num(object.width, 0, 0, 10);
    const closed = object.closed === true;
    let line: THREE.Object3D;
    if (stroke > 0) { const curve = new THREE.CatmullRomCurve3(points, closed, 'catmullrom', 0);
        const geometry = new THREE.TubeGeometry(curve, Math.max(8, points.length * 8), stroke / 2, 8, closed);
        line = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: strokeColor, roughness: 0.55,
            metalness: 0.08, transparent: opacity < 1, opacity, }));
    } else { const list = closed ? [...points, points[0]] : points;
        const geometry = new THREE.BufferGeometry().setFromPoints(list);
        line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: strokeColor, transparent: opacity < 1, opacity }));
    }
    applyTransform(line, object);
    return line;
}
function formatBarValue(value: number): string { if (Number.isInteger(value))
        return String(value);
    return String(Math.round(value * 100) / 100);
}
async function buildBarsObject(object: Scene3dObject, context: SceneBuildContext): Promise<THREE.Object3D> {
    const group = new THREE.Group();
    const name = object.name?.trim() || 'bars';
    applyTransform(group, object);
    const values = (Array.isArray(object.values) ? object.values : [])
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        .slice(0, 256);
    const barWidth = num(object.barWidth, 0.6, 0.001);
    const gap = num(object.gap, 0.25, 0);
    const maxHeight = num(object.maxHeight, 3, 0.001);
    const axis = object.axis === 'z' ? 'z' : 'x';
    const step = barWidth + gap;
    const start = -((values.length - 1) * step) / 2;
    const maxAbs = Math.max(1e-6, ...values.map((value) => Math.abs(value)));
    const heightScale = maxHeight / maxAbs;
    const highlight = new Set(Array.isArray(object.highlight) ? object.highlight : []);
    const baseColor = object.material?.color ?? '#4f9cff';
    const highlightColor = object.highlightColor ?? '#ff6b6b';
    const baseSpec: Scene3dMaterial = { ...(object.material ?? {}), map: undefined };
    for (let index = 0; index < values.length; index += 1) { const value = values[index];
        const height = Math.max(Math.abs(value) * heightScale, 0.02);
        const material = await materialFrom({ ...baseSpec, color: highlight.has(index) ? highlightColor : baseColor }, context.textureCache, context.resolveUrl, context.shaderRuntime, `${name}[${index}]`);
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(barWidth, height, barWidth), material);
        mesh.name = `${name}[${index}]`;
        const offset = start + index * step;
        const centerY = value >= 0 ? height / 2 : -height / 2;
        if (axis === 'x')
            mesh.position.set(offset, centerY, 0); else
            mesh.position.set(0, centerY, offset);
        mesh.castShadow = object.castShadow !== false;
        mesh.receiveShadow = object.receiveShadow !== false;
        if (object.labels === true) {
            const labelSize = num(object.labelSize, Math.min(barWidth * 0.8, maxHeight * 0.2), 0.01);
            const label = createLabel({ text: formatBarValue(value), size: labelSize,
                color: object.labelColor ?? '#e6edf3', padding: 6, });
            label.mesh.position.y = value >= 0 ? height / 2 + labelSize * 0.85 : -height / 2 - labelSize * 0.85;
            mesh.add(label.mesh);
            context.billboards.push(label.mesh);
            context.labels.set(label.mesh, label);
        }
        group.add(mesh);
    }
    return group;
}
function resolveGraphNodeIndex(endpoint: number | string, nodes: Scene3dGraphNode[], ids: string[]): number {
    if (typeof endpoint === 'number' && Number.isInteger(endpoint)) {
        return endpoint >= 0 && endpoint < nodes.length ? endpoint : -1;
    }
    const asNumber = Number(endpoint);
    if (Number.isInteger(asNumber) && asNumber >= 0 && asNumber < nodes.length)
        return asNumber;
    return ids.indexOf(String(endpoint));
}
function buildGraphObject(object: Scene3dObject, context: SceneBuildContext): THREE.Object3D {
    const group = new THREE.Group();
    applyTransform(group, object);
    const nodes = (Array.isArray(object.nodes) ? object.nodes : []).slice(0, 128);
    const ids = nodes.map((node) => (typeof node.id === 'string' && node.id.trim() ? node.id.trim() : ''));
    const positions = nodes.map((node) => vec3(node.position, [0, 0, 0]));
    const defaultNodeColor = object.nodeColor ?? object.material?.color ?? '#4f9cff';
    nodes.forEach((node, index) => { const radius = num(node.radius, 0.22, 0.001);
        const material = new THREE.MeshStandardMaterial({ color: color(node.color ?? defaultNodeColor, '#4f9cff'),
            roughness: 0.42, metalness: 0.15, });
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 20, 14), material);
        mesh.name = `node-${ids[index] || index}`;
        mesh.position.copy(positions[index]);
        mesh.castShadow = object.castShadow !== false;
        mesh.receiveShadow = object.receiveShadow !== false;
        if (object.labels !== false) { const labelSize = num(object.labelSize, Math.max(radius * 0.9, 0.12), 0.01);
            const label = createLabel({ text: node.label ?? (ids[index] || String(index)), size: labelSize,
                color: object.labelColor ?? '#e6edf3', padding: 6, });
            label.mesh.position.y = radius + labelSize * 0.8;
            mesh.add(label.mesh);
            context.billboards.push(label.mesh);
            context.labels.set(label.mesh, label);
        }
        group.add(mesh);
    });
    const edgeWidth = num(object.edgeWidth, 0.03, 0, 10);
    const edgeColor = color(object.edgeColor ?? object.material?.color ?? '#6b7686', '#6b7686');
    const edgeMaterial = edgeWidth > 0
        ? new THREE.MeshStandardMaterial({ color: edgeColor, roughness: 0.6, metalness: 0.05 })
        : new THREE.LineBasicMaterial({ color: edgeColor });
    const edges = Array.isArray(object.edges) ? object.edges : [];
    edges.forEach((edge, index) => { if (!Array.isArray(edge) || edge.length !== 2)
            return;
        const from = resolveGraphNodeIndex(edge[0], nodes, ids);
        const to = resolveGraphNodeIndex(edge[1], nodes, ids);
        if (from < 0 || to < 0)
            return;
        const a = positions[from];
        const b = positions[to];
        if (edgeWidth > 0) {
            const mesh = new THREE.Mesh(new THREE.TubeGeometry(new THREE.LineCurve3(a, b), 1, edgeWidth / 2, 6, false), edgeMaterial);
            mesh.name = `edge-${index}`;
            group.add(mesh);
        } else { const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), edgeMaterial);
            line.name = `edge-${index}`;
            group.add(line);
        }
    });
    return group;
}
// ═══════════════════════════════════════════════════════════════
// 时间轴：关键帧轨道 + 程序化动效
// ═══════════════════════════════════════════════════════════════
const TRACK_PROPERTIES = ['position', 'rotation', 'scale', 'color', 'opacity', 'emissive', 'emissiveIntensity', 'text'];
const TRACK_AXES = ['x', 'y', 'z'];
type Scene3dParsedValue = number | THREE.Vector3 | THREE.Color | string;
interface Scene3dParsedKey {
    time: number;
    value: Scene3dParsedValue;
}
interface Scene3dParsedTrack {
    target: string;
    property: string;
    axis?: 0 | 1 | 2;
    ease: Scene3dTrackEase;
    mode: Scene3dTrackMode;
    keys: Scene3dParsedKey[];
}
function parseTrackValue(property: string, axis: 0 | 1 | 2 | undefined, raw: unknown): Scene3dParsedValue | undefined {
    if (property === 'color' || property === 'emissive') { if (typeof raw !== 'string')
            return undefined;
        try { return new THREE.Color(raw);
        } catch { return undefined;
        }
    }
    if (property === 'text')
        return typeof raw === 'string' ? raw : undefined;
    if (property === 'opacity' || property === 'emissiveIntensity' || axis !== undefined) {
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
    }
    if (property === 'scale') { if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0)
            return raw;
        if (isVec3(raw))
            return new THREE.Vector3(raw[0], raw[1], raw[2]);
        return undefined;
    }
    if (isVec3(raw))
        return new THREE.Vector3(raw[0], raw[1], raw[2]);
    return undefined;
}
function parseTrack(raw: Scene3dAnimationTrack): Scene3dParsedTrack | null { if (!raw || typeof raw !== 'object')
        return null;
    const target = typeof raw.target === 'string' ? raw.target.trim() : '';
    if (!target)
        return null;
    const [property, axisName, ...rest] = String(raw.property ?? '').trim().split('.');
    if (rest.length > 0 || !TRACK_PROPERTIES.includes(property))
        return null;
    let axis: 0 | 1 | 2 | undefined;
    if (axisName !== undefined) { if (!['position', 'rotation', 'scale'].includes(property))
            return null;
        const index = TRACK_AXES.indexOf(axisName);
        if (index < 0)
            return null;
        axis = index as 0 | 1 | 2;
    }
    const keys = (Array.isArray(raw.keys) ? raw.keys : [])
        .filter((key): key is [ number, Scene3dTrackValue
    ] => Array.isArray(key) && key.length === 2 && typeof key[0] === 'number' && Number.isFinite(key[0]))
        .map(([time, value]) => ({ time, value: parseTrackValue(property, axis, value) }))
        .filter((key): key is Scene3dParsedKey => key.value !== undefined)
        .sort((a, b) => a.time - b.time);
    if (keys.length === 0)
        return null;
    const ease: Scene3dTrackEase = ['linear', 'in', 'out', 'inOut', 'step'].includes(String(raw.ease))
        ? raw.ease as Scene3dTrackEase
        : 'linear';
    return { target, property, axis, ease, mode: raw.mode === 'offset' ? 'offset' : 'absolute', keys, };
}
function easeProgress(ease: Scene3dTrackEase, u: number): number { switch (ease) { case 'in': return u * u;
        case 'out': return 1 - (1 - u) * (1 - u);
        case 'inOut': return u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u);
        case 'step': return u >= 1 ? 1 : 0;
        default: return u;
    }
}
function interpolateValue(from: Scene3dParsedValue, to: Scene3dParsedValue, u: number): Scene3dParsedValue {
    if (typeof from === 'number' && typeof to === 'number')
        return from + (to - from) * u;
    if (from instanceof THREE.Color && to instanceof THREE.Color)
        return from.clone().lerp(to, u);
    if (from instanceof THREE.Vector3 && to instanceof THREE.Vector3)
        return from.clone().lerp(to, u);
    // 文字等离散值：切到下一个关键帧
    return u >= 1 ? to : from;
}
function sampleTrack(track: Scene3dParsedTrack, time: number): Scene3dParsedValue | undefined { const keys = track.keys;
    // 轨道生效前保持基准值：晚开始的位移/换色不会把对象"拽"到第一个关键帧
    if (time < keys[0].time - 1e-9)
        return undefined;
    const last = keys[keys.length - 1];
    if (time >= last.time)
        return last.value;
    let index = 0;
    while (index < keys.length - 2 && keys[index + 1].time <= time)
        index += 1;
    const from = keys[index];
    const to = keys[index + 1];
    const span = to.time - from.time;
    if (span <= 1e-9)
        return to.value;
    const u = Math.min(1, Math.max(0, (time - from.time) / span));
    return interpolateValue(from.value, to.value, easeProgress(track.ease, u));
}
interface Scene3dMaterialSnapshot {
    material: THREE.Material;
    color?: THREE.Color;
    emissive?: THREE.Color;
    emissiveIntensity?: number;
    opacity: number;
    transparent: boolean;
    shaderColorBase?: THREE.Color | THREE.Vector3 | THREE.Vector4;
    shaderEmissiveBase?: THREE.Color | THREE.Vector3 | THREE.Vector4;
    shaderOpacityBase?: number;
}
function cloneShaderColor(value: unknown): THREE.Color | THREE.Vector3 | THREE.Vector4 | null {
    if (value instanceof THREE.Color)
        return value.clone();
    if (value instanceof THREE.Vector3)
        return value.clone();
    if (value instanceof THREE.Vector4)
        return value.clone();
    return null;
}
function applyShaderColor(value: unknown, next: THREE.Color): void { if (value instanceof THREE.Color)
        value.copy(next); else if (value instanceof THREE.Vector3)
        value.set(next.r, next.g, next.b); else if (value instanceof THREE.Vector4)
        value.set(next.r, next.g, next.b, 1);
}
interface Scene3dTrackBinding {
    object: THREE.Object3D;
    position: THREE.Vector3;
    rotation: THREE.Euler;
    scale: THREE.Vector3;
    materials: Scene3dMaterialSnapshot[];
    label?: Scene3dLabelHandle;
    baseText: string;
    tracks: Scene3dParsedTrack[];
}
export interface Scene3dTextTrackLike {
    property: string;
    keys: ReadonlyArray<{ time: number;
        value: unknown;
    }>;
}
/** 轨道在任意时刻的最终文字：无生效文本轨道时必须回到场景基准文字，保证 setTime 可反复跳转。 */
export function resolveBindingText(baseText: string, tracks: ReadonlyArray<Scene3dTextTrackLike>, time: number): string {
    let text = baseText;
    for (const track of tracks) { if (track.property !== 'text')
            continue;
        for (const key of track.keys) { if (key.time > time + 1e-9)
                break;
            if (typeof key.value === 'string')
                text = key.value;
        }
    }
    return text;
}
function createTrackBinding(object: THREE.Object3D, labels: Map<THREE.Object3D, Scene3dLabelHandle>): Scene3dTrackBinding {
    const materials: Scene3dMaterialSnapshot[] = [];
    object.traverse((child) => { const mesh = child as THREE.Mesh;
        const list = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        for (const material of list) { if (!material)
                continue;
            const standard = material as THREE.MeshStandardMaterial;
            const shader = material as THREE.ShaderMaterial;
            const shaderColorBase = shader.isShaderMaterial && shader.uniforms?.uColor
                ? cloneShaderColor(shader.uniforms.uColor.value) ?? undefined
                : undefined;
            const shaderEmissiveBase = shader.isShaderMaterial && shader.uniforms?.uEmissive
                ? cloneShaderColor(shader.uniforms.uEmissive.value) ?? undefined
                : undefined;
            const shaderOpacityBase = shader.isShaderMaterial && typeof shader.uniforms?.uOpacity?.value === 'number'
                ? shader.uniforms.uOpacity.value as number
                : undefined;
            materials.push({ material, color: standard.color ? standard.color.clone() : undefined,
                emissive: standard.emissive ? standard.emissive.clone() : undefined,
                emissiveIntensity: typeof standard.emissiveIntensity === 'number' ? standard.emissiveIntensity : undefined,
                opacity: material.opacity, transparent: material.transparent,
                ...(shaderColorBase ? { shaderColorBase } : {}), ...(shaderEmissiveBase ? { shaderEmissiveBase } : {}),
                ...(shaderOpacityBase !== undefined ? { shaderOpacityBase } : {}), });
        }
    });
    const label = labels.get(object);
    return { object, position: object.position.clone(), rotation: object.rotation.clone(), scale: object.scale.clone(),
        materials, label, baseText: label?.text ?? '', tracks: [], };
}
function applyBinding(binding: Scene3dTrackBinding, time: number): void {
    binding.object.position.copy(binding.position);
    binding.object.rotation.copy(binding.rotation);
    binding.object.scale.copy(binding.scale);
    for (const entry of binding.materials) { const material = entry.material as THREE.MeshStandardMaterial;
        if (entry.color && material.color)
            material.color.copy(entry.color);
        if (entry.emissive && material.emissive)
            material.emissive.copy(entry.emissive);
        if (entry.emissiveIntensity !== undefined)
            material.emissiveIntensity = entry.emissiveIntensity;
        material.opacity = entry.opacity;
        if (material.transparent !== entry.transparent) { material.transparent = entry.transparent;
            material.needsUpdate = true;
        }
        const shader = entry.material as THREE.ShaderMaterial;
        if (shader.isShaderMaterial) { if (entry.shaderColorBase && shader.uniforms?.uColor) {
                const value = shader.uniforms.uColor.value;
                if (value instanceof THREE.Color && entry.shaderColorBase instanceof THREE.Color)
                    value.copy(entry.shaderColorBase);
                else if (value instanceof THREE.Vector3 && entry.shaderColorBase instanceof THREE.Vector3)
                    value.copy(entry.shaderColorBase);
                else if (value instanceof THREE.Vector4 && entry.shaderColorBase instanceof THREE.Vector4)
                    value.copy(entry.shaderColorBase);
            }
            if (entry.shaderEmissiveBase && shader.uniforms?.uEmissive) { const value = shader.uniforms.uEmissive.value;
                if (value instanceof THREE.Color && entry.shaderEmissiveBase instanceof THREE.Color)
                    value.copy(entry.shaderEmissiveBase);
                else if (value instanceof THREE.Vector3 && entry.shaderEmissiveBase instanceof THREE.Vector3)
                    value.copy(entry.shaderEmissiveBase);
                else if (value instanceof THREE.Vector4 && entry.shaderEmissiveBase instanceof THREE.Vector4)
                    value.copy(entry.shaderEmissiveBase);
            }
            if (entry.shaderOpacityBase !== undefined && shader.uniforms?.uOpacity) {
                shader.uniforms.uOpacity.value = entry.shaderOpacityBase;
            }
        }
    }
    if (binding.label) { const text = resolveBindingText(binding.baseText, binding.tracks, time);
        if (binding.label.text !== text)
            binding.label.setText(text);
    }
    for (const track of binding.tracks) { if (track.property === 'text')
            continue;
        applyTrack(binding, track, time);
    }
}
function applyTrack(binding: Scene3dTrackBinding, track: Scene3dParsedTrack, time: number): void {
    const value = sampleTrack(track, time);
    if (value === undefined)
        return;
    const offset = track.mode === 'offset';
    if (track.property === 'position' || track.property === 'rotation' || track.property === 'scale') {
        const unit = track.property === 'rotation' ? DEG2RAD : 1;
        if (track.axis !== undefined && typeof value === 'number') {
            const key = TRACK_AXES[track.axis] as 'x' | 'y' | 'z';
            if (track.property === 'position')
                binding.object.position[key] = (offset ? binding.position[key] : 0) + value;
            else if (track.property === 'rotation')
                binding.object.rotation[key] = (offset ? binding.rotation[key] : 0) + value * unit; else
                binding.object.scale[key] = (offset ? binding.scale[key] : 1) + value;
            return;
        }
        if (track.property === 'scale') { if (typeof value === 'number') {
                binding.object.scale.setScalar(offset ? binding.scale.x + value : value);
                return;
            }
            if (value instanceof THREE.Vector3) { if (offset)
                    binding.object.scale.copy(binding.scale).add(value); else
                    binding.object.scale.copy(value);
            }
            return;
        }
        if (!(value instanceof THREE.Vector3))
            return;
        if (track.property === 'position') { if (offset)
                binding.object.position.copy(binding.position).add(value); else
                binding.object.position.copy(value);
        } else if (offset) {
            binding.object.rotation.set(binding.rotation.x + value.x * unit, binding.rotation.y + value.y * unit, binding.rotation.z + value.z * unit);
        } else { binding.object.rotation.set(value.x * unit, value.y * unit, value.z * unit);
        }
        return;
    }
    if (track.property === 'color' || track.property === 'emissive') { if (!(value instanceof THREE.Color))
            return;
        for (const entry of binding.materials) { const material = entry.material as THREE.MeshStandardMaterial;
            if (track.property === 'color' && material.color)
                material.color.copy(value);
            if (track.property === 'emissive' && material.emissive)
                material.emissive.copy(value);
            const shader = entry.material as THREE.ShaderMaterial;
            if (shader.isShaderMaterial) {
                const uniform = track.property === 'color' ? shader.uniforms?.uColor : shader.uniforms?.uEmissive;
                if (uniform)
                    applyShaderColor(uniform.value, value);
            }
        }
        return;
    }
    if (track.property === 'opacity' && typeof value === 'number') { for (const entry of binding.materials) {
            entry.material.opacity = value;
            const shader = entry.material as THREE.ShaderMaterial;
            if (shader.isShaderMaterial && shader.uniforms?.uOpacity) { shader.uniforms.uOpacity.value = value;
            }
            const transparent = value < 1 || entry.transparent;
            if (entry.material.transparent !== transparent) { entry.material.transparent = transparent;
                entry.material.needsUpdate = true;
            }
        }
        return;
    }
    if (track.property === 'emissiveIntensity' && typeof value === 'number') { for (const entry of binding.materials) {
            const material = entry.material as THREE.MeshStandardMaterial;
            if (typeof material.emissiveIntensity === 'number')
                material.emissiveIntensity = value;
            const shader = entry.material as THREE.ShaderMaterial;
            if (shader.isShaderMaterial && shader.uniforms?.uEmissiveIntensity) {
                shader.uniforms.uEmissiveIntensity.value = value;
            }
        }
    }
}
interface Scene3dMotionBinding {
    object: THREE.Object3D;
    spin: { axis: 'x' | 'y' | 'z';
        speed: number;
    } | null;
    bob: { amplitude: number;
        period: number;
    } | null;
    pulse: { amplitude: number;
        period: number;
    } | null;
}
function createMotionBinding(object: THREE.Object3D, motion: Scene3dMotion): Scene3dMotionBinding | null {
    if (!motion || typeof motion !== 'object')
        return null;
    let spin: Scene3dMotionBinding['spin'] = null;
    if (typeof motion.spin === 'number' && Number.isFinite(motion.spin)) { spin = { axis: 'y', speed: motion.spin };
    } else if (motion.spin && typeof motion.spin === 'object') { const axis = motion.spin.axis;
        spin = { axis: axis === 'x' || axis === 'z' ? axis : 'y', speed: num(motion.spin.speed, 0, -3600, 3600), };
    }
    const bob = motion.bob
        ? { amplitude: num(motion.bob.amplitude, 0.15, 0, 100), period: num(motion.bob.period, 2, 0.05, 600) }
        : null;
    const pulse = motion.pulse
        ? { amplitude: num(motion.pulse.amplitude, 0.06, 0, 100), period: num(motion.pulse.period, 1.5, 0.05, 600) }
        : null;
    if (!spin && !bob && !pulse)
        return null;
    return { object, spin, bob, pulse };
}
function applyMotion(binding: Scene3dMotionBinding, time: number): void { if (binding.spin) {
        const radians = (binding.spin.speed * time * Math.PI) / 180;
        if (binding.spin.axis === 'x')
            binding.object.rotation.x += radians; else if (binding.spin.axis === 'z')
            binding.object.rotation.z += radians; else
            binding.object.rotation.y += radians;
    }
    if (binding.bob) {
        binding.object.position.y += binding.bob.amplitude * Math.sin((time / binding.bob.period) * Math.PI * 2);
    }
    if (binding.pulse) {
        const factor = 1 + binding.pulse.amplitude * Math.sin((time / binding.pulse.period) * Math.PI * 2);
        binding.object.scale.multiplyScalar(factor);
    }
}
// ── 科幻增强：粒子 / 光束 / 相机轨道 / 调色着色器 ──
const GRADE_VERTEX = `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
// 显示空间调色：曝光/对比/饱和/色温/色调/抬升增益 + 暗角 + 确定性颗粒
const GRADE_FRAGMENT = `
uniform sampler2D tDiffuse;
uniform float uExposure;
uniform float uContrast;
uniform float uSaturation;
uniform float uTemperature;
uniform float uTint;
uniform vec3 uLift;
uniform vec3 uGain;
uniform float uVignette;
uniform float uGrain;
uniform float uSeed;
uniform vec2 uResolution;
varying vec2 vUv;
float grainHash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973) + uSeed * 0.00137);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}
void main() {
    vec4 texel = texture2D(tDiffuse, vUv);
    vec3 c = texel.rgb;
    c *= pow(2.0, uExposure);
    c = (c - 0.5) * uContrast + 0.5;
    float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = mix(vec3(luma), c, uSaturation);
    c += vec3(uTemperature, uTint * 0.5, -uTemperature) * 0.1;
    c = c * uGain + uLift * (1.0 - c);
    vec2 d = vUv - 0.5;
    float falloff = smoothstep(0.95, 0.25, length(d) * 1.35);
    c *= mix(1.0, falloff, uVignette);
    float noise = grainHash(vUv * uResolution) - 0.5;
    c += noise * uGrain * 0.25;
    gl_FragColor = vec4(clamp(c, 0.0, 1.0), texel.a);
}`;
const WATER_VERTEX = `
uniform mat4 textureMatrix;
varying vec4 vReflectCoord;
varying vec3 vWorld;
void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    vReflectCoord = textureMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * world;
}`;
const WATER_FRAGMENT = `
uniform sampler2D tDiffuse;
uniform float uTime;
uniform vec3 uDeepColor;
uniform vec3 uShallowColor;
uniform float uReflectivity;
uniform float uWaveScale;
uniform float uWaveHeight;
uniform float uWaveSpeed;
uniform float uDistortion;
uniform float uGlint;
uniform vec3 uGlintColor;
uniform vec3 uSunDirection;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uOpacity;
uniform float uFresnelPower;
uniform float uRoughness;
varying vec4 vReflectCoord;
varying vec3 vWorld;

vec3 waterNormal(vec2 p, float t) {
    vec2 slope = vec2(0.0);
    float freq = 1.0;
    float amp = 0.055;
    float phase = 0.0;
    for (int i = 0; i < 4; i++) {
        vec2 dir = normalize(vec2(cos(phase * 1.7 + 0.4), sin(phase * 1.3 + 0.8)));
        float k = freq * 6.2831853;
        float w = sqrt(9.81 * k) * 0.22;
        float ph = dot(p, dir) * k + t * w + phase;
        slope += dir * (amp * k * cos(ph));
        freq *= 1.85;
        amp *= 0.52;
        phase += 2.13;
    }
    slope *= uWaveHeight * mix(1.0, 0.4, clamp(uRoughness, 0.0, 1.0));
    return normalize(vec3(-slope.x, 1.0, -slope.y));
}
void main() {
    vec3 V = normalize(cameraPosition - vWorld);
    float dist = length(cameraPosition - vWorld);
    vec3 N = waterNormal(vWorld.xz * uWaveScale, uTime * uWaveSpeed);
    float ndv = clamp(dot(N, V), 0.0, 1.0);
    float fresnel = clamp(0.03 + 0.97 * pow(1.0 - ndv, max(1.0, uFresnelPower)), 0.0, 1.0);
    float reflection = clamp(uReflectivity * fresnel, 0.0, 0.98);
    vec2 ruv = vReflectCoord.xy / max(vReflectCoord.w, 0.0001);
    ruv += N.xz * uDistortion * (0.2 + 0.8 * fresnel);
    ruv = clamp(ruv, vec2(0.002), vec2(0.998));
    vec3 reflected = texture2D(tDiffuse, ruv).rgb;
    vec3 body = mix(uDeepColor, uShallowColor, 0.25 + 0.75 * pow(1.0 - ndv, 2.5));
    vec3 col = mix(body, reflected, reflection);
    vec3 lightDir = normalize(uSunDirection);
    vec3 H = normalize(V + lightDir);
    float spec = pow(max(dot(N, H), 0.0), 260.0) * uGlint;
    col += uSunColor * uGlintColor * spec;
    float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
    col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
    gl_FragColor = vec4(col, uOpacity);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}`;
const WATER_SHADER = {
    name: 'Scene3dWaterShader',
    uniforms: {
        color: { value: new THREE.Color('#ffffff') },
        tDiffuse: { value: null as THREE.Texture | null },
        textureMatrix: { value: new THREE.Matrix4() },
        uTime: { value: 0 },
        uDeepColor: { value: new THREE.Color('#082238') },
        uShallowColor: { value: new THREE.Color('#184a5c') },
        uReflectivity: { value: 0.85 },
        uWaveScale: { value: 0.02 },
        uWaveHeight: { value: 0.08 },
        uWaveSpeed: { value: 0.5 },
        uDistortion: { value: 0.035 },
        uGlint: { value: 1.0 },
        uGlintColor: { value: new THREE.Color('#ffd8a8') },
        uSunDirection: { value: new THREE.Vector3(0.4, 0.6, 0.4).normalize() },
        uSunColor: { value: new THREE.Color('#ffffff') },
        uFogColor: { value: new THREE.Color('#0b0d12') },
        uFogDensity: { value: 0.0001 },
        uOpacity: { value: 1 },
        uFresnelPower: { value: 5.0 },
        uRoughness: { value: 0.25 },
    },
    vertexShader: WATER_VERTEX,
    fragmentShader: WATER_FRAGMENT,
};
const CLOUD_VERTEX = `
varying vec3 vDir;
void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const CLOUD_FRAGMENT = `
uniform float uTime;
uniform float uCoverage;
uniform float uDensity;
uniform float uScale;
uniform float uSpeed;
uniform float uOpacity;
uniform float uHorizonFade;
uniform vec3 uColor;
uniform vec3 uShadowColor;
uniform vec3 uSunColor;
uniform vec3 uSunDirection;
varying vec3 vDir;

float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}
float noise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
    float value = 0.0;
    float amp = 0.52;
    mat2 rot = mat2(1.6, 1.2, -1.2, 1.6);
    for (int i = 0; i < 5; i++) {
        value += amp * noise2(p);
        p = rot * p + vec2(3.1, 1.7);
        amp *= 0.5;
    }
    return value;
}
void main() {
    vec3 dir = normalize(vDir);
    if (dir.y <= -0.04) discard;
    float horizon = smoothstep(-0.02, uHorizonFade, dir.y);
    if (horizon <= 0.001) discard;
    vec2 p = dir.xz / max(dir.y + 0.06, 0.055) * uScale;
    vec2 wind = vec2(uTime * uSpeed, uTime * uSpeed * 0.37);
    float base = fbm(p + wind);
    float detail = fbm(p * 2.35 - wind * 1.6 + 7.1);
    float n = mix(base, detail, 0.35);
    float threshold = 1.0 - clamp(uCoverage, 0.0, 1.0);
    float cloud = smoothstep(threshold, threshold + 0.24 / max(0.25, uDensity), n);
    cloud *= horizon * uOpacity;
    if (cloud <= 0.003) discard;
    vec3 sunDir = normalize(uSunDirection);
    float sunAlign = max(dot(dir, sunDir), 0.0);
    vec3 lit = mix(uColor, uSunColor, 0.18 + 0.55 * pow(sunAlign, 3.0));
    vec3 col = mix(uShadowColor, lit, smoothstep(0.32, 0.78, n));
    gl_FragColor = vec4(col, cloud);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}`;
const PARTICLE_VERTEX = `
attribute float size;
uniform float uScale;
void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = max(1.0, size * uScale / max(0.0001, -mv.z));
}`;
const PARTICLE_FRAGMENT = `
uniform vec3 uColor;
uniform float uOpacity;
void main() {
    vec2 d = gl_PointCoord - 0.5;
    float alpha = smoothstep(0.5, 0.0, length(d)) * uOpacity;
    if (alpha <= 0.001) discard;
    gl_FragColor = vec4(uColor, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}`;
/** 确定性粒子场：位置与粒径都是 (spec, t) 的纯函数 */
function buildParticlesObject(object: Scene3dObject): { points: THREE.Points;
    update: (time: number) => void;
} { const count = Math.max(1, Math.min(20000, Math.round(num(object.count, 200, 1, 20000))));
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
    const material = new THREE.ShaderMaterial({ uniforms: { uColor: { value: color(object.color, '#9fd0ff') },
            uOpacity: { value: num(object.opacity, 0.85, 0, 1) }, uScale: { value: 100 }, },
        vertexShader: PARTICLE_VERTEX, fragmentShader: PARTICLE_FRAGMENT, transparent: true, depthWrite: false,
        blending: THREE.AdditiveBlending, });
    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    applyTransform(points, object);
    const update = (time: number) => { const field = particleField({ count, seed: num(object.seed, 1, 0, 1000000),
            radius: num(object.spread ?? object.radius, 5, 0.001, 10000), size: num(object.size, 0.05, 0.0001, 100),
            drift: num(object.drift, 0.2, -100, 100), twinkle: num(object.twinkle, 0, 0, 1), }, time);
        positions.set(field.positions);
        sizes.set(field.sizes);
        geometry.attributes.position.needsUpdate = true;
        geometry.attributes.size.needsUpdate = true;
    };
    update(0);
    return { points, update };
}
/** 体积光束：光源在原点，沿 -Y 射出（用 rotation 调整方向） */
function buildBeamObject(object: Scene3dObject): THREE.Mesh { const length = num(object.length, 4, 0.001, 10000);
    const width = num(object.width, 0.6, 0.001, 10000);
    const angle = num(object.angle, 14, 0.1, 89) * DEG2RAD;
    const geometry = new THREE.CylinderGeometry(width * 0.5, width * 0.5 + Math.tan(angle) * length, length, 24, 1, true);
    geometry.translate(0, -length / 2, 0);
    const material = new THREE.MeshBasicMaterial({ color: color(object.color, '#9fd0ff'), transparent: true,
        opacity: num(object.opacity, 0.25, 0, 1), blending: THREE.AdditiveBlending, depthWrite: false,
        side: THREE.DoubleSide, });
    const mesh = new THREE.Mesh(geometry, material);
    applyTransform(mesh, object);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
}
const CAMERA_TRACK_PROPERTIES = ['position', 'target', 'fov'];
/** 解析 target="camera" 的轨道：position / position.x / target / fov */
function parseCameraTrack(raw: Scene3dAnimationTrack): Scene3dParsedTrack | null { if (!raw || typeof raw !== 'object')
        return null;
    const [property, axisName, ...rest] = String(raw.property ?? '').trim().split('.');
    if (rest.length > 0 || !CAMERA_TRACK_PROPERTIES.includes(property))
        return null;
    let axis: 0 | 1 | 2 | undefined;
    if (axisName !== undefined) { if (property === 'fov')
            return null;
        const index = TRACK_AXES.indexOf(axisName);
        if (index < 0)
            return null;
        axis = index as 0 | 1 | 2;
    }
    const keys = (Array.isArray(raw.keys) ? raw.keys : [])
        .filter((key): key is [ number, Scene3dTrackValue
    ] => Array.isArray(key) && key.length === 2 && typeof key[0] === 'number' && Number.isFinite(key[0]))
        .map(([time, value]): { time: number;
        value: Scene3dParsedValue | undefined;
    } => { if (property === 'fov' || axis !== undefined) {
            return { time, value: typeof value === 'number' && Number.isFinite(value) ? value : undefined };
        }
        return { time, value: isVec3(value) ? new THREE.Vector3(value[0], value[1], value[2]) : undefined };
    })
        .filter((key): key is Scene3dParsedKey => key.value !== undefined)
        .sort((a, b) => a.time - b.time);
    if (keys.length === 0)
        return null;
    return { target: 'camera', property, axis,
        ease: ['linear', 'in', 'out', 'inOut', 'step'].includes(String(raw.ease)) ? raw.ease as Scene3dTrackEase : 'linear',
        mode: raw.mode === 'offset' ? 'offset' : 'absolute', keys, };
}
/**
 * 判定 WebGL 上下文是否软件渲染（SwiftShader / llvmpipe 等软光栅）。
 * 客户端只需要一个布尔，故不复刻服务端完整分类器；判定的特征串与 `server/src/scene3d/gpuProfile.ts` 对齐。
 */
function isSoftwareRenderer(renderer: THREE.WebGLRenderer): boolean { try { const gl = renderer.getContext();
        const debug = gl.getExtension('WEBGL_debug_renderer_info');
        const raw = debug
            ? `${gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)} ${gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)}`
            : `${gl.getParameter(gl.VENDOR)} ${gl.getParameter(gl.RENDERER)}`;
        return /swiftshader|llvmpipe|softpipe|lavapipe|software\s*(rasterizer|renderer)|microsoft\s*basic\s*render|basic\s*render\s*driver|mesa\s*offscreen/i.test(String(raw));
    } catch { return false;
    }
}
interface Scene3dEnvironmentPreset {
    zenith: string;
    upper: string;
    horizon: string;
    lower: string;
    ground: string;
    sun: { azimuth: number;
        elevation: number;
        color: string;
        radius: number;
        intensity: number;
    };
    skyline?: { color: string;
        haze: string;
        windows?: string;
    };
    intensity: number;
}
const SCENE3D_ENVIRONMENT_PRESETS: Record<string, Scene3dEnvironmentPreset> = {
    city: { zenith: '#20344f', upper: '#5c7896', horizon: '#d7b58d', lower: '#5a5f68', ground: '#222830',
        sun: { azimuth: 205, elevation: 24, color: '#ffe0b0', radius: 0.34, intensity: 0.95 },
        skyline: { color: '#202a38', haze: '#b9a58f', windows: '#ffd58a' }, intensity: 0.9 },
    day: { zenith: '#1c5ca8', upper: '#5ea0d8', horizon: '#d8ebfb', lower: '#9fb4c9', ground: '#5c6672',
        sun: { azimuth: 140, elevation: 58, color: '#fff8e8', radius: 0.3, intensity: 1.1 }, intensity: 1.0 },
    dawn: { zenith: '#1b1d45', upper: '#6b4e83', horizon: '#ff9d6b', lower: '#c27068', ground: '#2b2630',
        sun: { azimuth: 95, elevation: 6, color: '#ffb070', radius: 0.42, intensity: 1.2 }, intensity: 0.85 },
    golden: { zenith: '#263b61', upper: '#8f7f92', horizon: '#ffc27a', lower: '#d58a58', ground: '#3a3030',
        sun: { azimuth: 250, elevation: 12, color: '#ffd28a', radius: 0.4, intensity: 1.15 }, intensity: 0.92 },
    night: { zenith: '#050916', upper: '#101d3a', horizon: '#39486e', lower: '#192238', ground: '#080b12',
        sun: { azimuth: 310, elevation: 28, color: '#cfd9ff', radius: 0.22, intensity: 0.8 },
        skyline: { color: '#0d1422', haze: '#33415f', windows: '#ffd27a' }, intensity: 0.65 },
    overcast: { zenith: '#6f7a87', upper: '#9aa5b0', horizon: '#d3d9de', lower: '#9aa0a6', ground: '#555b61',
        sun: { azimuth: 180, elevation: 40, color: '#ffffff', radius: 0.6, intensity: 0.45 }, intensity: 0.8 },
};
function createEnvironmentPresetTexture(preset: string): THREE.CanvasTexture | null {
    const config = SCENE3D_ENVIRONMENT_PRESETS[preset];
    if (!config)
        return null;
    const width = 1024;
    const height = 512;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context)
        return null;
    const gradient = context.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, config.zenith);
    gradient.addColorStop(0.34, config.upper);
    gradient.addColorStop(0.49, config.horizon);
    gradient.addColorStop(0.53, config.lower);
    gradient.addColorStop(1, config.ground);
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
    if (config.skyline) {
        const band = config.skyline;
        const horizonY = height * 0.515;
        const haze = context.createLinearGradient(0, horizonY - 50, 0, horizonY + 18);
        haze.addColorStop(0, 'rgba(0,0,0,0)');
        haze.addColorStop(1, band.haze);
        context.fillStyle = haze;
        context.fillRect(0, horizonY - 50, width, 68);
        let seed = 0x9e3779b1;
        const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        const drawSkyline = (color: string, minH: number, maxH: number, step: number) => { context.fillStyle = color;
            for (let x = 0; x < width; x += step) { const buildingHeight = minH + random() * (maxH - minH);
                const buildingWidth = step * (0.55 + random() * 0.4);
                context.fillRect(x, horizonY - buildingHeight, buildingWidth, buildingHeight + 2);
                if (band.windows && random() > 0.35) { context.fillStyle = band.windows;
                    context.fillRect(x + buildingWidth * 0.3, horizonY - buildingHeight * 0.7, Math.max(1, buildingWidth * 0.28), Math.max(1, buildingHeight * 0.08));
                    context.fillStyle = color;
                }
            }
        };
        drawSkyline(band.haze, 8, 34, 22);
        drawSkyline(band.color, 5, 54, 14);
    }
    const sunX = ((config.sun.azimuth % 360) / 360) * width;
    const sunY = height * (0.5 - Math.min(1, Math.max(0, config.sun.elevation / 90)) * 0.46);
    const sunRadius = height * config.sun.radius;
    const sun = context.createRadialGradient(sunX, sunY, 0, sunX, sunY, sunRadius);
    sun.addColorStop(0, config.sun.color);
    sun.addColorStop(0.18, `${config.sun.color}cc`);
    sun.addColorStop(0.45, `${config.sun.color}55`);
    sun.addColorStop(1, `${config.sun.color}00`);
    context.globalCompositeOperation = 'lighter';
    context.globalAlpha = Math.min(1, config.sun.intensity);
    context.fillStyle = sun;
    context.fillRect(sunX - sunRadius, sunY - sunRadius, sunRadius * 2, sunRadius * 2);
    context.globalAlpha = 1;
    context.globalCompositeOperation = 'source-over';
    const texture = new THREE.CanvasTexture(canvas);
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
    return texture;
}
function resolveToneMapping(name: string | undefined): THREE.ToneMapping { switch (name) {
        case 'none': return THREE.NoToneMapping;
        case 'linear': return THREE.LinearToneMapping;
        case 'reinhard': return THREE.ReinhardToneMapping;
        case 'cineon': return THREE.CineonToneMapping;
        case 'agx': return (THREE as unknown as { AgXToneMapping?: THREE.ToneMapping;
            }).AgXToneMapping ?? THREE.ACESFilmicToneMapping;
        case 'aces':
        default: return THREE.ACESFilmicToneMapping;
    }
}
function resolveShadowType(name: string | undefined): THREE.ShadowMapType { switch (name) {
        case 'basic': return THREE.BasicShadowMap;
        case 'pcf': return THREE.PCFShadowMap;
        case 'vsm': return THREE.VSMShadowMap;
        case 'pcfsoft':
        default: return THREE.PCFSoftShadowMap;
    }
}
/**
 * 阴影相机包围盒：排除天空球、超大地面等尺寸离群网格，
 * 否则默认光源的阴影相机 frustum 会被拉伸到场景尺度之外，阴影分辨率骤降。
 */
function computeShadowBounds(root: THREE.Object3D, fallback: Scene3dBounds): Scene3dBounds {
    root.updateMatrixWorld(true);
    const entries: Array<{ box: THREE.Box3;
        diagonal: number;
    }> = [];
    const size = new THREE.Vector3();
    root.traverse((child) => { const mesh = child as THREE.Mesh;
        if (!mesh.isMesh || !mesh.geometry || mesh.castShadow === false)
            return;
        const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        if (materials.length > 0 && materials.every((material) => material.transparent))
            return;
        if (!mesh.geometry.boundingBox)
            mesh.geometry.computeBoundingBox();
        if (!mesh.geometry.boundingBox)
            return;
        const box = mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
        if (box.isEmpty())
            return;
        box.getSize(size);
        const diagonal = size.length();
        if (Number.isFinite(diagonal) && diagonal > 1e-6)
            entries.push({ box, diagonal });
    });
    if (entries.length === 0)
        return fallback;
    entries.sort((a, b) => a.diagonal - b.diagonal);
    const median = entries[Math.floor(entries.length / 2)].diagonal;
    const limit = Math.max(median * 12, 1e-3);
    const merged = new THREE.Box3();
    for (const entry of entries) { if (entry.diagonal <= limit)
            merged.union(entry.box);
    }
    if (merged.isEmpty())
        return fallback;
    const mergedSize = merged.getSize(new THREE.Vector3());
    const mergedCenter = merged.getCenter(new THREE.Vector3());
    return { min: [merged.min.x, merged.min.y, merged.min.z], max: [merged.max.x, merged.max.y, merged.max.z],
        size: [mergedSize.x, mergedSize.y, mergedSize.z],
        center: [mergedCenter.x, mergedCenter.y, mergedCenter.z],
        radius: Math.max(mergedSize.length() / 2, 0.5), };
}
export async function createPreview(canvas: HTMLCanvasElement, spec: Scene3dSpec, options: Scene3dPreviewOptions = {}): Promise<Scene3dPreviewHandle> {
    const interactive = options.interactive !== false;
    const resolveUrl = options.resolveUrl ?? ((src: string) => src);
    const startedAt = Date.now();
    const renderSpec = spec?.render ?? {};
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: renderSpec.antialias !== false, alpha: false,
        preserveDrawingBuffer: true, powerPreference: 'high-performance', });
    // 软件渲染（无可用 GPU）下每像素成本高一个数量级：交互预览优先保可拖拽流畅度，
    // 把像素比上限压到 1（高分屏上相当于省掉 4 倍填充），而不是维持 2x 超采样。
    // 无头渲染本来就是 1，不受影响；显式传 maxPixelRatio 时仍以调用方为准。
    const softwareRendering = isSoftwareRenderer(renderer);
    const maxPixelRatio = options.maxPixelRatio ?? (softwareRendering ? 1 : interactive ? 2 : 1);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = resolveToneMapping(renderSpec.toneMapping);
    renderer.toneMappingExposure = num(renderSpec.exposure, 1, 0.05, 8);
    renderer.shadowMap.enabled = renderSpec.shadows !== false;
    renderer.shadowMap.type = resolveShadowType(renderSpec.shadowType);
    renderer.setClearColor(color(spec?.background, DEFAULT_BACKGROUND), 1);
    const scene = new THREE.Scene();
    scene.background = color(spec?.background, DEFAULT_BACKGROUND);
    const camera = new THREE.PerspectiveCamera(num(spec?.camera?.fov, DEFAULT_FOV, 5, 120), 1, num(spec?.camera?.near, 0.01, 0.0001, 100), num(spec?.camera?.far, 5000, 1, 1e6));
    const root = new THREE.Group();
    root.name = 'scene-root';
    scene.add(root);
    const textureCache = new Map<string, THREE.Texture>();
    const modelUrlCache = new Map<string, string>();
    const shaderRuntime: Scene3dShaderRuntime = { sourceCache: new Map(), materials: [], };
    const shaderErrors: string[] = [];
    type OnShaderError = (gl: WebGLRenderingContext, program: WebGLProgram, glVertexShader: WebGLShader, glFragmentShader: WebGLShader) => void;
    const debugState = renderer.debug as unknown as { onShaderError?: OnShaderError | null;
    };
    const defaultOnShaderError = typeof debugState.onShaderError === 'function'
        ? debugState.onShaderError.bind(debugState)
        : null;
    debugState.onShaderError = (gl: WebGLRenderingContext, program: WebGLProgram, glVertexShader: WebGLShader, glFragmentShader: WebGLShader) => {
        try { const logs = [gl.getShaderInfoLog(glVertexShader), gl.getShaderInfoLog(glFragmentShader),
                gl.getProgramInfoLog(program),]
                .map((item) => String(item || '').trim())
                .filter(Boolean);
            const message = (logs.join(' | ') || 'WebGL shader compile/link failed').slice(0, 2000);
            if (!shaderErrors.includes(message))
                shaderErrors.push(message);
        } catch {
            // 读取日志失败时仍保留 defaultOnShaderError 的控制台输出
        }
        defaultOnShaderError?.(gl, program, glVertexShader, glFragmentShader);
    };
    const mixers: THREE.AnimationMixer[] = [];
    let animations = 0;
    let grid: THREE.GridHelper | null = null;
    let axes: THREE.AxesHelper | null = null;
    let controls: OrbitControls | null = null;
    let environment: THREE.Texture | null = null;
    let environmentSource: THREE.Texture | null = null;
    let environmentIntensityValue = 0;
    let skyObject: Sky | null = null;
    let cloudMesh: THREE.Mesh | null = null;
    let cloudMaterial: THREE.ShaderMaterial | null = null;
    let waterReflectionActive = false;
    const waterHandles: Array<{ mesh: Reflector;
        material: THREE.ShaderMaterial;
        resolution: number;
    }> = [];
    let disposed = false;
    const clock = new THREE.Clock();
    const buildContext: SceneBuildContext = { textureCache, resolveUrl, shaderRuntime, billboards: [], motions: [],
        labels: new Map(), };
    const buildWaterObject = (object: Scene3dObject): THREE.Object3D => {
        const waterSpec = object.water ?? {};
        const width = num(object.width, 100, 0.001, 1e6);
        const height = num(object.height, 100, 0.001, 1e6);
        const geometry = new THREE.PlaneGeometry(width, height, 1, 1);
        const resolution = num(waterSpec.reflectionResolution, 0.5, 0.1, 1);
        const textureWidth = Math.max(128, Math.min(2048, Math.round((canvas.width || 1280) * resolution)));
        const textureHeight = Math.max(128, Math.min(2048, Math.round((canvas.height || 720) * resolution)));
        const reflector = new Reflector(geometry, { color: color(waterSpec.deepColor, '#082238'),
            textureWidth, textureHeight, clipBias: 0.003, multisample: 0, shader: WATER_SHADER as object, });
        const material = reflector.material as THREE.ShaderMaterial;
        const uniforms = material.uniforms;
        uniforms.uDeepColor.value = color(waterSpec.deepColor, '#082238');
        uniforms.uShallowColor.value = color(waterSpec.shallowColor, '#184a5c');
        uniforms.uReflectivity.value = num(waterSpec.reflection, 0.85, 0, 1);
        uniforms.uWaveScale.value = num(waterSpec.waveScale, 0.02, 0.0001, 10);
        uniforms.uWaveHeight.value = num(waterSpec.waveHeight, 0.08, 0, 1);
        uniforms.uWaveSpeed.value = num(waterSpec.waveSpeed, 0.5, -10, 10);
        uniforms.uDistortion.value = num(waterSpec.distortion, 0.035, 0, 0.5);
        uniforms.uGlint.value = num(waterSpec.glint, 1, 0, 20);
        uniforms.uGlintColor.value = color(waterSpec.glintColor, '#ffd8a8');
        uniforms.uOpacity.value = num(waterSpec.opacity, 1, 0, 1);
        uniforms.uFresnelPower.value = num(waterSpec.fresnelPower, 5, 1, 12);
        uniforms.uRoughness.value = num(waterSpec.roughness, 0.25, 0, 1);
        material.transparent = num(waterSpec.opacity, 1, 0, 1) < 1;
        material.needsUpdate = true;
        reflector.castShadow = false;
        reflector.receiveShadow = false;
        const originalBeforeRender = reflector.onBeforeRender.bind(reflector);
        reflector.onBeforeRender = (renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera,
            geometry: THREE.BufferGeometry, materialArg: THREE.Material, group: THREE.Group) => { if (waterReflectionActive)
                return;
            waterReflectionActive = true;
            try { originalBeforeRender(renderer, scene, camera, geometry, materialArg, group);
            } finally { waterReflectionActive = false;
            }
        };
        waterHandles.push({ mesh: reflector, material, resolution });
        applyTransform(reflector, object);
        // Reflector 以网格本地 XY 平面为镜面（法线 +Z）；water 始终水平铺在 XZ（法线 +Y），
        // 忽略 rotation.x（兼容按 plane 习惯写 -90 的旧场景），保留 rotation.y/z 作为偏航/滚转。
        reflector.rotation.x = -Math.PI / 2;
        return reflector;
    };
    const buildRawMeshGeometry = (object: Scene3dObject): THREE.BufferGeometry => {
        const geometry = new THREE.BufferGeometry();
        const vertices = Array.isArray(object.vertices) ? object.vertices : [];
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
        if (Array.isArray(object.normals) && object.normals.length === vertices.length)
            geometry.setAttribute('normal', new THREE.Float32BufferAttribute(object.normals, 3));
        if (Array.isArray(object.uvs) && object.uvs.length % 2 === 0)
            geometry.setAttribute('uv', new THREE.Float32BufferAttribute(object.uvs, 2));
        if (Array.isArray(object.colors) && object.colors.length > 0)
            geometry.setAttribute('color', new THREE.Float32BufferAttribute(object.colors, object.colors.length / (vertices.length / 3) === 4 ? 4 : 3));
        if (Array.isArray(object.indices) && object.indices.length > 0)
            geometry.setIndex(object.indices);
        if (!geometry.getAttribute('normal') || object.normals === undefined)
            geometry.computeVertexNormals();
        ensureUv1(geometry);
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        return geometry;
    };
    const registerMotion = (target: THREE.Object3D, object: Scene3dObject) => { if (object.animate)
            buildContext.motions.push({ object: target, motion: object.animate });
    };
    /** 随时间轴更新的确定性状态（粒子等） */
    const timeUpdaters: Array<(time: number) => void> = [];
    /** 每帧渲染前更新（颗粒种子、景深对焦、粒子屏幕缩放） */
    const frameUpdaters: Array<(time: number) => void> = [];
    const particleMaterials: THREE.ShaderMaterial[] = [];
    let cameraAnimator: ((time: number) => void) | null = null;
    const buildObject = async (object: Scene3dObject, parent: THREE.Object3D): Promise<void> => {
        if (!object || typeof object !== 'object')
            return;
        if (object.type === 'group') { const group = new THREE.Group();
            applyTransform(group, object);
            parent.add(group);
            registerMotion(group, object);
            for (const child of object.children ?? [])
                await buildObject(child, group);
            return;
        }
        if (object.type === 'model') { const src = String(object.src ?? '').trim();
            if (!src)
                return;
            const format = fileFormatOf(src);
            let loadedUrl = modelUrlCache.get(src);
            if (!loadedUrl) { loadedUrl = await resolveUrl(src);
                modelUrlCache.set(src, loadedUrl);
            }
            let modelRoot: THREE.Object3D;
            const materialLabel = object.name || object.type;
            if (format === 'obj') { const text = await (await fetch(loadedUrl)).text();
                modelRoot = new OBJLoader().parse(text);
                if (object.material) {
                    const override = await materialFrom(object.material, textureCache, resolveUrl, shaderRuntime, materialLabel);
                    modelRoot.traverse((child) => { const mesh = child as THREE.Mesh;
                        if (mesh.isMesh) { mesh.material = override;
                            if (mesh.geometry)
                                ensureUv1(mesh.geometry);
                        }
                    });
                }
            } else if (format === 'stl') { const buffer = await (await fetch(loadedUrl)).arrayBuffer();
                const stlGeometry = new STLLoader().parse(buffer);
                stlGeometry.computeVertexNormals();
                modelRoot = new THREE.Mesh(stlGeometry, await materialFrom(object.material, textureCache, resolveUrl, shaderRuntime, materialLabel));
            } else { const gltf = await new GLTFLoader().loadAsync(loadedUrl);
                modelRoot = gltf.scene;
                if (gltf.animations?.length) { animations += gltf.animations.length;
                    const mixer = new THREE.AnimationMixer(modelRoot);
                    mixer.clipAction(gltf.animations[0]).play();
                    mixers.push(mixer);
                }
                if (object.material) {
                    const override = await materialFrom(object.material, textureCache, resolveUrl, shaderRuntime, materialLabel);
                    modelRoot.traverse((child) => { const mesh = child as THREE.Mesh;
                        if (mesh.isMesh) { mesh.material = override;
                            if (mesh.geometry)
                                ensureUv1(mesh.geometry);
                        }
                    });
                }
            }
            const wrapper = new THREE.Group();
            applyTransform(wrapper, object);
            wrapper.add(modelRoot);
            markShadows(wrapper, object.castShadow !== false, object.receiveShadow !== false);
            parent.add(wrapper);
            registerMotion(wrapper, object);
            return;
        }
        if (object.type === 'particles') { const { points, update } = buildParticlesObject(object);
            parent.add(points);
            timeUpdaters.push(update);
            particleMaterials.push(points.material as THREE.ShaderMaterial);
            return;
        }
        if (object.type === 'beam') { const beam = buildBeamObject(object);
            parent.add(beam);
            registerMotion(beam, object);
            return;
        }
        if (object.type === 'water') { const water = buildWaterObject(object);
            parent.add(water);
            registerMotion(water, object);
            return;
        }
        if (object.type === 'instances') {
            const positions = (Array.isArray(object.positions) ? object.positions : []).filter(isVec3);
            if (positions.length === 0)
                return;
            const baseGeometry = geometryFrom({ ...object, type: object.geometry ?? 'box' });
            ensureUv1(baseGeometry);
            const material = await materialFrom(object.material, textureCache, resolveUrl, shaderRuntime, object.name || 'instances');
            const mesh = new THREE.InstancedMesh(baseGeometry, material, positions.length);
            const dummy = new THREE.Object3D();
            for (let index = 0; index < positions.length; index += 1) { const point = positions[index];
                dummy.position.set(point[0], point[1], point[2]);
                const rotation = Array.isArray(object.rotations) ? object.rotations[index] : undefined;
                if (isVec3(rotation))
                    dummy.rotation.set(rotation[0] * DEG2RAD, rotation[1] * DEG2RAD, rotation[2] * DEG2RAD);
                else
                    dummy.rotation.set(0, 0, 0);
                const rawScale = Array.isArray(object.scales) ? object.scales[index] : undefined;
                if (typeof rawScale === 'number' && Number.isFinite(rawScale))
                    dummy.scale.setScalar(rawScale);
                else if (isVec3(rawScale))
                    dummy.scale.set(rawScale[0], rawScale[1], rawScale[2]);
                else
                    dummy.scale.set(1, 1, 1);
                dummy.updateMatrix();
                mesh.setMatrixAt(index, dummy.matrix);
            }
            mesh.instanceMatrix.needsUpdate = true;
            mesh.castShadow = object.castShadow !== false;
            mesh.receiveShadow = object.receiveShadow !== false;
            try { mesh.computeBoundingBox();
                mesh.computeBoundingSphere();
            } catch { /* older three builds */ }
            applyTransform(mesh, object);
            parent.add(mesh);
            registerMotion(mesh, object);
            return;
        }
        if (object.type === 'mesh') {
            const geometry = buildRawMeshGeometry(object);
            const material = await materialFrom(object.material, textureCache, resolveUrl, shaderRuntime, object.name || 'mesh');
            if (Array.isArray(object.colors) && object.colors.length > 0) { const standard = material as THREE.MeshStandardMaterial;
                if ('vertexColors' in standard) { standard.vertexColors = true;
                    standard.needsUpdate = true;
                }
            }
            const mesh = new THREE.Mesh(geometry, material);
            applyTransform(mesh, object);
            mesh.castShadow = object.castShadow !== false;
            mesh.receiveShadow = object.receiveShadow !== false;
            parent.add(mesh);
            registerMotion(mesh, object);
            return;
        }
        let built: THREE.Object3D;
        if (object.type === 'text') { built = buildTextObject(object, buildContext);
        } else if (object.type === 'line') { built = buildLineObject(object);
        } else if (object.type === 'bars') { built = await buildBarsObject(object, buildContext);
        } else if (object.type === 'graph') { built = buildGraphObject(object, buildContext);
        } else {
            built = new THREE.Mesh(geometryFrom(object), await materialFrom(object.material, textureCache, resolveUrl, shaderRuntime, object.name || object.type));
            ensureUv1((built as THREE.Mesh).geometry);
            applyTransform(built, object);
            built.castShadow = object.castShadow !== false;
            built.receiveShadow = object.receiveShadow !== false;
        }
        parent.add(built);
        registerMotion(built, object);
    };
    const objects = Array.isArray(spec?.objects) ? spec.objects.slice(0, MAX_OBJECTS) : [];
    for (const object of objects)
        await buildObject(object, root);
    // ── 时间轴：轨道 → 目标对象绑定（按 name 解析，含 bars[i] / node-<id>）──
    const animationSpec = spec?.animation;
    const duration = animationSpec && typeof animationSpec.duration === 'number' && Number.isFinite(animationSpec.duration)
        ? Math.max(0, animationSpec.duration)
        : 0;
    const animationFps = num(animationSpec?.fps, 30, 1, 120);
    let loopEnabled = animationSpec?.loop === true;
    const trackBindings = new Map<string, Scene3dTrackBinding>();
    for (const rawTrack of Array.isArray(animationSpec?.tracks) ? animationSpec.tracks : []) {
        const track = parseTrack(rawTrack);
        if (!track)
            continue;
        const target = root.getObjectByName(track.target);
        if (!target)
            continue;
        let binding = trackBindings.get(track.target);
        if (!binding) { binding = createTrackBinding(target, buildContext.labels);
            trackBindings.set(track.target, binding);
        }
        binding.tracks.push(track);
    }
    // 相机轨道：仅当场景里没有名为 camera 的对象时生效（兼容 v1 资产）
    const cameraTracks: Scene3dParsedTrack[] = [];
    if (root.getObjectByName('camera') === undefined) {
        for (const rawTrack of Array.isArray(animationSpec?.tracks) ? animationSpec.tracks : []) {
            if (!rawTrack || typeof rawTrack.target !== 'string' || rawTrack.target.trim() !== 'camera')
                continue;
            const parsed = parseCameraTrack(rawTrack);
            if (parsed)
                cameraTracks.push(parsed);
        }
    }
    const motionBindings = buildContext.motions
        .map((entry) => createMotionBinding(entry.object, entry.motion))
        .filter((binding): binding is Scene3dMotionBinding => binding !== null);
    const animationInfo: Scene3dAnimationInfo | null = animationSpec
        ? { duration, fps: animationFps, loop: loopEnabled,
            tracks: Array.from(trackBindings.values()).reduce((sum, binding) => sum + binding.tracks.length, 0),
            presets: motionBindings.length, }
        : null;
    let currentTime = 0;
    let playing = false;
    const evaluate = (time: number) => { for (const binding of trackBindings.values())
            applyBinding(binding, time);
        for (const binding of motionBindings)
            applyMotion(binding, time);
        for (const update of timeUpdaters)
            update(time);
        cameraAnimator?.(time);
    };
    const billboardQuaternion = new THREE.Quaternion();
    const updateBillboards = () => { if (buildContext.billboards.length === 0)
            return;
        scene.updateMatrixWorld(true);
        for (const mesh of buildContext.billboards) { const parent = mesh.parent;
            if (parent) { parent.getWorldQuaternion(billboardQuaternion).invert();
                mesh.quaternion.copy(billboardQuaternion.multiply(camera.quaternion));
            } else { mesh.quaternion.copy(camera.quaternion);
            }
        }
    };
    if (animationInfo || motionBindings.length > 0 || shaderRuntime.materials.length > 0) {
        const requested = Number.isFinite(options.time) ? Number(options.time) : 0;
        currentTime = animationInfo && duration > 0
            ? Math.max(0, Math.min(duration, requested))
            : Math.max(0, requested);
        evaluate(currentTime);
        // 只有 animate 预设 / 自定义着色器时视为"常驻动效"：交互预览自动播放，无头端等调用方 setTime
        playing = interactive && (animationInfo ? duration > 0 && animationSpec?.autoplay !== false : true);
    }
    const bounds = boundsOf(root);
    const center = new THREE.Vector3(bounds.center[0], bounds.center[1], bounds.center[2]);
    const maxDim = Math.max(bounds.size[0], bounds.size[1], bounds.size[2], 1);
    const shadowBounds = computeShadowBounds(root, bounds);
    const shadowCenter = new THREE.Vector3(shadowBounds.center[0], shadowBounds.center[1], shadowBounds.center[2]);
    const configureShadow = (light: THREE.Light, options: { directional?: boolean;
        mapSize?: number;
        bias?: number;
        normalBias?: number;
        radius?: number;
        cameraSize?: number;
    } = {}) => {
        const shadow = (light as THREE.DirectionalLight).shadow as THREE.LightShadow | undefined;
        if (!shadow)
            return;
        const mapSize = Math.round(num(options.mapSize, options.directional ? 2048 : 1024, 256, 4096));
        shadow.mapSize.set(mapSize, mapSize);
        shadow.bias = num(options.bias, -0.0005, -0.05, 0.05);
        shadow.normalBias = num(options.normalBias, 0.02, 0, 1);
        shadow.radius = num(options.radius, 1, 0, 20);
        if (options.directional && (light as THREE.DirectionalLight).isDirectionalLight) {
            const directional = light as THREE.DirectionalLight;
            const shadowCamera = directional.shadow.camera;
            const extent = Math.max(num(options.cameraSize, shadowBounds.radius * 1.35, 0.1, 1e6), 0.1);
            shadowCamera.left = -extent;
            shadowCamera.right = extent;
            shadowCamera.top = extent;
            shadowCamera.bottom = -extent;
            const sourceDistance = directional.position.distanceTo(directional.target.position);
            const depthRadius = Math.max(shadowBounds.radius, extent);
            shadowCamera.near = Math.max(0.05, sourceDistance - depthRadius * 2.2);
            shadowCamera.far = Math.max(shadowCamera.near + 1, sourceDistance + depthRadius * 3);
            shadowCamera.updateProjectionMatrix();
        }
    };
    const buildLight = (lightSpec: Scene3dLight): THREE.Light => {
        const intensity = num(lightSpec.intensity, 1, 0, 100);
        const lightColor = color(lightSpec.color, '#ffffff');
        const position = vec3(lightSpec.position, [0, 0, 0]);
        const shadowOptions = { mapSize: lightSpec.shadowMapSize, bias: lightSpec.shadowBias,
            normalBias: lightSpec.shadowNormalBias, radius: lightSpec.shadowRadius,
            cameraSize: lightSpec.shadowCameraSize, };
        let light: THREE.Light;
        if (lightSpec.type === 'ambient') { light = new THREE.AmbientLight(lightColor, intensity);
        } else if (lightSpec.type === 'hemisphere') { light = new THREE.HemisphereLight(color(lightSpec.skyColor ?? lightSpec.color, '#e8f0ff'),
                color(lightSpec.groundColor, '#1a1d23'), intensity);
        } else if (lightSpec.type === 'point') {
            const point = new THREE.PointLight(lightColor, intensity, num(lightSpec.distance, 0, 0), num(lightSpec.decay, 2, 0, 4));
            point.position.copy(position);
            point.castShadow = lightSpec.castShadow === true;
            if (point.castShadow)
                configureShadow(point, { ...shadowOptions, mapSize: lightSpec.shadowMapSize ?? 1024 });
            light = point;
        } else if (lightSpec.type === 'spot') {
            const spot = new THREE.SpotLight(lightColor, intensity, num(lightSpec.distance, 0, 0), num(lightSpec.angle, 45, 1, 89) * DEG2RAD,
                num(lightSpec.penumbra, 0.2, 0, 1), num(lightSpec.decay, 2, 0, 4));
            spot.position.copy(position);
            spot.target.position.copy(vec3(lightSpec.target, [0, 0, 0]));
            scene.add(spot.target);
            spot.castShadow = lightSpec.castShadow === true;
            if (spot.castShadow)
                configureShadow(spot, { ...shadowOptions, mapSize: lightSpec.shadowMapSize ?? 1024 });
            light = spot;
        } else { const directional = new THREE.DirectionalLight(lightColor, intensity);
            directional.position.copy(position);
            directional.target.position.copy(vec3(lightSpec.target, [0, 0, 0]));
            scene.add(directional.target);
            directional.castShadow = lightSpec.castShadow !== false;
            if (directional.castShadow)
                configureShadow(directional, { ...shadowOptions, directional: true });
            light = directional;
        }
        return light;
    };
    if (Array.isArray(spec?.lights) && spec.lights.length > 0) { for (const lightSpec of spec.lights.slice(0, 16)) {
            if (!lightSpec || typeof lightSpec !== 'object')
                continue;
            scene.add(buildLight(lightSpec));
        }
    } else { const key = new THREE.DirectionalLight(color('#ffffff', '#ffffff'), 2.4);
        const keyDistance = Math.max(shadowBounds.radius * 3.5, 5);
        key.position.copy(shadowCenter).add(new THREE.Vector3(1, 1.6, 1).normalize().multiplyScalar(keyDistance));
        key.target.position.copy(shadowCenter);
        key.castShadow = renderer.shadowMap.enabled;
        configureShadow(key, { directional: true });
        scene.add(key, key.target);
        const fill = new THREE.DirectionalLight(color('#9bb8ff', '#9bb8ff'), 0.7);
        fill.position.copy(shadowCenter).add(new THREE.Vector3(-1.2, 0.8, -1).normalize().multiplyScalar(keyDistance * 1.2));
        scene.add(fill);
        scene.add(new THREE.HemisphereLight(color('#e8f0ff', '#e8f0ff'), color('#1a1d23', '#1a1d23'), 0.6));
    }
    const primarySun = scene.children.find((child): child is THREE.DirectionalLight => (child as THREE.DirectionalLight).isDirectionalLight);
    const sceneSunDirection = primarySun
        ? primarySun.position.clone().sub(primarySun.target.position).normalize()
        : vec3(renderSpec.sky?.sunPosition, [0.4, 0.6, 0.4]).normalize();
    if (sceneSunDirection.lengthSq() < 1e-8)
        sceneSunDirection.set(0.4, 0.6, 0.4).normalize();
    const sceneSunColor = primarySun ? primarySun.color.clone() : color('#ffffff', '#ffffff');
    const fogUniformColor = color(renderSpec.fog?.color, spec?.background ?? DEFAULT_BACKGROUND);
    const fogUniformDensity = renderSpec.fog
        ? (renderSpec.fog.density !== undefined
            ? num(renderSpec.fog.density, 0.02, 0, 1)
            : num(renderSpec.fog.far, 50, 1, 1e6) > 0 ? 2.2 / num(renderSpec.fog.far, 50, 1, 1e6) : 0)
        : 0;
    const environmentName = renderSpec.environment ?? 'studio';
    if (environmentName === 'hdr' && renderSpec.hdr?.src) { try { const src = String(renderSpec.hdr.src).trim();
            const url = await resolveUrl(src);
            const loader = /\.exr$/i.test(src) ? new EXRLoader() : new HDRLoader();
            const hdrTexture = await loader.loadAsync(url);
            hdrTexture.mapping = THREE.EquirectangularReflectionMapping;
            environment = hdrTexture;
            environmentSource = hdrTexture;
            scene.environment = hdrTexture;
            environmentIntensityValue = num(renderSpec.environmentIntensity ?? renderSpec.hdr.intensity, 1, 0, 20);
            scene.environmentIntensity = environmentIntensityValue;
            if (renderSpec.hdr.background === true || renderSpec.environmentBackground === true) { scene.background = hdrTexture;
                scene.backgroundBlurriness = 0.03;
            }
        } catch { environment = null;
            environmentSource = null;
        }
    } else if (environmentName !== 'none' && environmentName !== 'sky') { try { const pmrem = new THREE.PMREMGenerator(renderer);
            const preset = SCENE3D_ENVIRONMENT_PRESETS[environmentName];
            if (preset) { const envTexture = createEnvironmentPresetTexture(environmentName);
                if (envTexture) { environmentSource = envTexture;
                    environment = pmrem.fromEquirectangular(envTexture).texture;
                    scene.environment = environment;
                    environmentIntensityValue = num(renderSpec.environmentIntensity, preset.intensity, 0, 20);
                    scene.environmentIntensity = environmentIntensityValue;
                    if (renderSpec.environmentBackground === true) { scene.background = envTexture;
                        scene.backgroundBlurriness = 0.02;
                    }
                }
            } else { environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
                scene.environment = environment;
                environmentIntensityValue = num(renderSpec.environmentIntensity, 0.55, 0, 20);
                scene.environmentIntensity = environmentIntensityValue;
            }
            pmrem.dispose();
        } catch { environment = null;
            environmentSource = null;
        }
    }
    const createSky = (): Sky => { const sky = new Sky();
        sky.scale.setScalar(450000);
        sky.renderOrder = -1;
        const skySpec = renderSpec.sky ?? {};
        const uniforms = sky.material.uniforms;
        if (uniforms.turbidity)
            uniforms.turbidity.value = num(skySpec.turbidity, 2, 0, 20);
        if (uniforms.rayleigh)
            uniforms.rayleigh.value = num(skySpec.rayleigh, 1, 0, 4);
        if (uniforms.mieCoefficient)
            uniforms.mieCoefficient.value = num(skySpec.mieCoefficient, 0.005, 0, 0.1);
        if (uniforms.mieDirectionalG)
            uniforms.mieDirectionalG.value = num(skySpec.mieDirectionalG, 0.8, 0, 1);
        if (uniforms.sunPosition) { const skySunDirection = vec3(skySpec.sunPosition, [0, 0.35, -1]).normalize();
            uniforms.sunPosition.value.copy(skySunDirection);
        }
        return sky;
    };
    if (renderSpec.sky) { try { skyObject = createSky();
            scene.add(skyObject);
        } catch { skyObject = null;
        }
    }
    if (environmentName === 'sky' && skyObject) { try { const pmrem = new THREE.PMREMGenerator(renderer);
            const envSky = createSky();
            envSky.scale.setScalar(1);
            const envScene = new THREE.Scene();
            envScene.add(envSky);
            environment = pmrem.fromScene(envScene, 0.04).texture;
            scene.environment = environment;
            // Sky 输出的是物理量级 HDR 辐射（太阳盘面远高于 1）；按 1/16 归一化，
            // 让 environmentIntensity=1 与程序化预设/HDRI 的观感处于同一曝光区间。
            environmentIntensityValue = num(renderSpec.environmentIntensity, 1, 0, 20) * 0.0625;
            scene.environmentIntensity = environmentIntensityValue;
            envSky.geometry.dispose();
            envSky.material.dispose();
            pmrem.dispose();
        } catch { environment = null;
            environmentSource = null;
        }
    }
    if (renderSpec.clouds) { try { const cloudSpec = renderSpec.clouds;
            cloudMaterial = new THREE.ShaderMaterial({ name: 'Scene3dCloudLayer', transparent: true, depthWrite: false,
                depthTest: true, side: THREE.BackSide, fog: false, vertexShader: CLOUD_VERTEX, fragmentShader: CLOUD_FRAGMENT,
                uniforms: { uTime: { value: 0 }, uCoverage: { value: num(cloudSpec.coverage, 0.55, 0, 1) },
                    uDensity: { value: num(cloudSpec.density, 1, 0.1, 5) }, uScale: { value: num(cloudSpec.scale, 1.2, 0.05, 20) },
                    uSpeed: { value: num(cloudSpec.speed, 0.015, -5, 5) }, uOpacity: { value: num(cloudSpec.opacity, 0.85, 0, 1) },
                    uHorizonFade: { value: num(cloudSpec.horizonFade, 0.1, 0.001, 1) },
                    uColor: { value: color(cloudSpec.color, '#f2f0ea') },
                    uShadowColor: { value: color(cloudSpec.shadowColor, '#8b93a3') },
                    uSunColor: { value: color(cloudSpec.sunColor, '#ffd9b0') } } });
            cloudMaterial.uniforms.uSunDirection = { value: sceneSunDirection.clone() };
            cloudMaterial.uniforms.uSunColor.value = cloudSpec.sunColor
                ? color(cloudSpec.sunColor, '#ffd9b0')
                : sceneSunColor.clone();
            cloudMesh = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), cloudMaterial);
            cloudMesh.frustumCulled = false;
            cloudMesh.renderOrder = -1;
            scene.add(cloudMesh);
        } catch { cloudMesh = null;
            cloudMaterial = null;
        }
    }
    for (const handle of waterHandles) { const uniforms = handle.material.uniforms;
        uniforms.uSunDirection.value.copy(sceneSunDirection);
        uniforms.uSunColor.value.copy(sceneSunColor);
        uniforms.uFogColor.value.copy(fogUniformColor);
        uniforms.uFogDensity.value = fogUniformDensity;
    }
    for (const entry of shaderRuntime.materials) { const uniforms = entry.material.uniforms;
        if (uniforms.uEnvMap)
            uniforms.uEnvMap.value = environmentSource;
        if (uniforms.uEnvIntensity)
            uniforms.uEnvIntensity.value = environmentIntensityValue;
        if (uniforms.uSunDirection)
            uniforms.uSunDirection.value.copy(sceneSunDirection);
        if (uniforms.uSunColor)
            uniforms.uSunColor.value.copy(sceneSunColor);
        if (uniforms.uFogColor)
            uniforms.uFogColor.value.copy(fogUniformColor);
        if (uniforms.uFogDensity)
            uniforms.uFogDensity.value = fogUniformDensity;
    }
    if (renderSpec.fog) { const fogColor = color(renderSpec.fog.color, spec?.background ?? DEFAULT_BACKGROUND);
        if (renderSpec.fog.near !== undefined || renderSpec.fog.far !== undefined) {
            scene.fog = new THREE.Fog(fogColor, num(renderSpec.fog.near, 1, 0, 1e6), num(renderSpec.fog.far, 50, 0.001, 1e6));
        } else { scene.fog = new THREE.FogExp2(fogColor, num(renderSpec.fog.density, 0.02, 0, 1));
        }
    }
    if (renderSpec.grid !== false) {
        grid = new THREE.GridHelper(maxDim * 6, 24, color('#3a4250', '#3a4250'), color('#232a35', '#232a35'));
        grid.position.set(center.x, bounds.min[1] - Math.max(maxDim * 0.001, 0.0005), center.z);
        scene.add(grid);
    }
    if (renderSpec.axes === true) { axes = new THREE.AxesHelper(Math.max(maxDim * 0.75, 1));
        axes.position.set(bounds.min[0], bounds.min[1], bounds.min[2]);
        scene.add(axes);
    }
    const requestedCamera = spec?.camera;
    const cameraTarget = isVec3(requestedCamera?.target)
        ? new THREE.Vector3(requestedCamera.target[0], requestedCamera.target[1], requestedCamera.target[2])
        : center;
    const baseFov = num(requestedCamera?.fov, DEFAULT_FOV, 5, 120);
    const basePosition: Vec3 = (() => { if (isVec3(requestedCamera?.position) && requestedCamera?.autoFrame !== true) {
            return [requestedCamera.position[0], requestedCamera.position[1], requestedCamera.position[2]];
        }
        const fovRad = (baseFov * Math.PI) / 180;
        const distance = Math.max((bounds.radius / Math.sin(fovRad / 2)) * 1.15, maxDim * 0.8);
        const direction = new THREE.Vector3(1, 0.62, 1).normalize();
        const auto = center.clone().addScaledVector(direction, distance);
        return [auto.x, auto.y, auto.z];
    })();
    const basePose: CameraPose = { position: basePosition, target: [cameraTarget.x, cameraTarget.y, cameraTarget.z],
        fov: baseFov, roll: 0, };
    const cameraMotion = requestedCamera?.motion;
    const motionFrom = num(requestedCamera?.motionFrom, 0, 0, 1e6);
    const motionTo = num(requestedCamera?.motionTo, duration > 0 ? duration : 1, 0.0001, 1e6);
    const motionDuration = Math.max(0.0001, motionTo - motionFrom);
    const cameraPoseTarget = new THREE.Vector3();
    /** 相机位姿 = 静态基准 → camera 轨道 → 运镜预设（全部是 t 的纯函数） */
    const applyCameraAt = (time: number) => {
        const position: Vec3 = [basePose.position[0], basePose.position[1], basePose.position[2]];
        const target: Vec3 = [basePose.target[0], basePose.target[1], basePose.target[2]];
        let fov = basePose.fov;
        for (const track of cameraTracks) { const value = sampleTrack(track, time);
            if (value === undefined)
                continue;
            const offset = track.mode === 'offset';
            if (track.property === 'fov') { if (typeof value === 'number')
                    fov = (offset ? fov : 0) + value;
                continue;
            }
            const vec = track.property === 'position' ? position : target;
            if (track.axis !== undefined && typeof value === 'number') {
                vec[track.axis] = (offset ? vec[track.axis] : 0) + value;
            } else if (value instanceof THREE.Vector3) { if (offset) { vec[0] += value.x;
                    vec[1] += value.y;
                    vec[2] += value.z;
                } else { vec[0] = value.x;
                    vec[1] = value.y;
                    vec[2] = value.z;
                }
            }
        }
        let pose: CameraPose = { position, target, fov, roll: 0 };
        if (cameraMotion) { const moved = evaluateCameraMotion(cameraMotion, time - motionFrom, pose, motionDuration);
            pose = { position: moved.position, target: moved.target, fov: moved.fov, roll: moved.roll };
        }
        camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
        camera.fov = Math.max(5, Math.min(120, pose.fov));
        camera.up.set(0, 1, 0);
        cameraPoseTarget.set(pose.target[0], pose.target[1], pose.target[2]);
        camera.lookAt(cameraPoseTarget);
        if (pose.roll)
            camera.rotateZ(pose.roll);
        // 超大场景把近裁剪面推远，避免深度精度不足导致 z-fighting
        camera.near = Math.max(camera.near, Math.min(bounds.radius / 1000, camera.far / 100));
        camera.far = Math.max(camera.far, bounds.radius * 100);
        camera.updateProjectionMatrix();
        if (controls)
            controls.target.copy(cameraPoseTarget);
    };
    cameraAnimator = applyCameraAt;
    applyCameraAt(currentTime);
    for (const update of timeUpdaters)
        update(currentTime);
    if (interactive) { controls = new OrbitControls(camera, canvas);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
        controls.minDistance = Math.max(bounds.radius * 0.05, 0.01);
        controls.maxDistance = Math.max(bounds.radius * 30, 10);
        controls.target.copy(cameraTarget);
        controls.update();
    }
    const postSpec = renderSpec.post;
    const preparedCustomPostPasses = await prepareCustomPostPasses(postSpec, textureCache, resolveUrl, shaderRuntime);
    let composer: EffectComposer | null = null;
    let gradePass: ShaderPass | null = null;
    let dofPass: BokehPass | null = null;
    let ssrPass: SSRPass | null = null;
    let aoPass: GTAOPass | null = null;
    const customPostPasses: ShaderPass[] = [];
    /** 后期处理链：Render/SSR → GTAO → 辉光 → 景深 → 线性自定义 pass → OutputPass → 调色 → 显示空间自定义 pass → 抗锯齿 */
    const ensureComposer = () => { if (composer || !postSpec)
            return;
        composer = new EffectComposer(renderer);
        if (postSpec.ssr) {
            const ssr = postSpec.ssr;
            ssrPass = new SSRPass({ renderer, scene, camera, width: 1, height: 1, selects: null, groundReflector: null });
            ssrPass.opacity = num(ssr.intensity, 0.5, 0, 1);
            ssrPass.maxDistance = num(ssr.maxDistance, Math.max(bounds.radius * 0.4, 20), 1, 1e6);
            ssrPass.thickness = num(ssr.thickness, Math.max(bounds.radius * 0.002, 0.01), 0.001, 1000);
            ssrPass.blur = ssr.blur !== false;
            ssrPass.bouncing = ssr.bouncing === true;
            ssrPass.resolutionScale = num(ssr.resolutionScale, 0.5, 0.1, 1);
            composer.addPass(ssrPass);
        } else { composer.addPass(new RenderPass(scene, camera));
        }
        if (postSpec.ao) {
            const ao = postSpec.ao;
            aoPass = new GTAOPass(scene, camera, 1, 1);
            aoPass.output = GTAOPass.OUTPUT.Default;
            aoPass.blendIntensity = num(ao.intensity, 0.85, 0, 2);
            aoPass.updateGtaoMaterial({ radius: num(ao.radius, Math.max(bounds.radius * 0.008, 0.1), 0.001, 1e4),
                distanceExponent: num(ao.distanceExponent, 1, 0.1, 10), thickness: num(ao.thickness, 1, 0.01, 1000),
                scale: num(ao.scale, 1, 0, 10), samples: Math.round(num(ao.samples, 16, 4, 64)),
                screenSpaceRadius: ao.screenSpaceRadius === true, });
            composer.addPass(aoPass);
        }
        if (postSpec.dof) { dofPass = new BokehPass(scene, camera, { focus: num(postSpec.dof.focus, 1, 0, 1e5),
                aperture: num(postSpec.dof.aperture, 0.025, 0, 1), maxblur: num(postSpec.dof.maxBlur, 0.01, 0, 0.05),
            });
            composer.addPass(dofPass);
        }
        const addCustomPass = (prepared: PreparedCustomPostPass) => { const pass = new ShaderPass({ name: prepared.name,
                uniforms: prepared.uniforms, vertexShader: GRADE_VERTEX, fragmentShader: prepared.fragmentShader });
            composer!.addPass(pass);
            customPostPasses.push(pass);
        };
        for (const prepared of preparedCustomPostPasses) { if (prepared.linear)
                addCustomPass(prepared);
        }
        composer.addPass(new OutputPass());
        if (postSpec.bloom) {
            // 辉光放在 OutputPass 之后（显示空间）：阈值 0–1 对不同曝光/物理天空/HDRI 一致，
            // 避免在线性 HDR 缓冲上按 0.85 取阈值时整片天空都过亮、辉光糊满画面。
            composer.addPass(new UnrealBloomPass(new THREE.Vector2(256, 256), num(postSpec.bloom.strength, 0.6, 0, 5), num(postSpec.bloom.radius, 0.4, 0, 1), num(postSpec.bloom.threshold, 0.85, 0, 1)));
        }
        const grade = postSpec.colorGrade;
        const hasGrade = Boolean(grade) || postSpec.vignette !== undefined || postSpec.grain !== undefined;
        if (hasGrade) { const lift = grade?.lift;
            const gain = grade?.gain;
            gradePass = new ShaderPass({ name: 'Scene3dGradeShader', uniforms: { tDiffuse: { value: null },
                    uExposure: { value: num(grade?.exposure, 0, -5, 5) },
                    uContrast: { value: num(grade?.contrast, 1, 0, 3) },
                    uSaturation: { value: num(grade?.saturation, 1, 0, 3) },
                    uTemperature: { value: num(grade?.temperature, 0, -1, 1) },
                    uTint: { value: num(grade?.tint, 0, -1, 1) },
                    uLift: { value: new THREE.Vector3(lift?.[0] ?? 0, lift?.[1] ?? 0, lift?.[2] ?? 0) },
                    uGain: { value: new THREE.Vector3(gain?.[0] ?? 1, gain?.[1] ?? 1, gain?.[2] ?? 1) },
                    uVignette: { value: num(postSpec.vignette, 0, 0, 1) },
                    uGrain: { value: num(postSpec.grain, 0, 0, 1) }, uSeed: { value: 0 },
                    uResolution: { value: new THREE.Vector2(1, 1) }, }, vertexShader: GRADE_VERTEX,
                fragmentShader: GRADE_FRAGMENT, });
            composer.addPass(gradePass);
        }
        for (const prepared of preparedCustomPostPasses) { if (!prepared.linear)
                addCustomPass(prepared);
        }
        const aa = postSpec.aa ?? 'smaa';
        if (aa === 'smaa')
            composer.addPass(new SMAAPass()); else if (aa === 'fxaa')
            composer.addPass(new FXAAPass());
    };
    const drawingSize = new THREE.Vector2();
    frameUpdaters.push((time) => { for (const handle of waterHandles)
            handle.material.uniforms.uTime.value = time;
        if (cloudMaterial)
            cloudMaterial.uniforms.uTime.value = time;
        if (gradePass || customPostPasses.length > 0) { renderer.getDrawingBufferSize(drawingSize);
            if (gradePass) { gradePass.uniforms.uSeed.value = grainSeed(time, animationFps);
                gradePass.uniforms.uResolution.value.copy(drawingSize);
            }
            for (const pass of customPostPasses) { const uniforms = pass.uniforms;
                if (uniforms.uTime)
                    uniforms.uTime.value = time;
                if (uniforms.uResolution)
                    uniforms.uResolution.value.copy(drawingSize);
                if (uniforms.uAspect)
                    uniforms.uAspect.value = Math.max(1, drawingSize.x) / Math.max(1, drawingSize.y);
            }
        }
        if (dofPass && postSpec?.dof?.focus === undefined) {
            // BokehPass.uniforms 在 three 的类型里是宽 object，按实际结构取 focus
            const dofUniforms = dofPass.uniforms as { focus: { value: number;
                };
            };
            dofUniforms.focus.value = Math.max(0.001, camera.position.distanceTo(cameraPoseTarget));
        }
        if (particleMaterials.length > 0) { renderer.getDrawingBufferSize(drawingSize);
            const scale = drawingSize.y / (2 * Math.tan((camera.fov * Math.PI) / 360));
            for (const material of particleMaterials)
                material.uniforms.uScale.value = scale;
        }
        if (shaderRuntime.materials.length > 0) { renderer.getDrawingBufferSize(drawingSize);
            const widthPx = Math.max(1, drawingSize.x);
            const heightPx = Math.max(1, drawingSize.y);
            for (const entry of shaderRuntime.materials) { const uniforms = entry.material.uniforms;
                if (uniforms.uTime)
                    uniforms.uTime.value = time;
                if (uniforms.uResolution)
                    uniforms.uResolution.value.set(widthPx, heightPx);
                if (uniforms.uAspect)
                    uniforms.uAspect.value = widthPx / heightPx;
            }
        }
    });
    const applySize = (width?: number, height?: number) => {
        const w = Math.max(1, Math.round(width ?? canvas.clientWidth ?? canvas.width ?? 1));
        const h = Math.max(1, Math.round(height ?? canvas.clientHeight ?? canvas.height ?? 1));
        const pixelRatio = Math.min(window.devicePixelRatio || 1, maxPixelRatio);
        renderer.setPixelRatio(pixelRatio);
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        for (const handle of waterHandles) { const target = handle.mesh.getRenderTarget();
            target.setSize(Math.max(64, Math.min(4096, Math.round(w * pixelRatio * handle.resolution))),
                Math.max(64, Math.min(4096, Math.round(h * pixelRatio * handle.resolution))));
        }
        if (postSpec) { ensureComposer();
            composer?.setPixelRatio(renderer.getPixelRatio());
            composer?.setSize(w, h);
        }
    };
    applySize(options.width, options.height);
    const renderFrame = () => { if (disposed)
            return;
        if (skyObject)
            skyObject.position.copy(camera.position);
        if (cloudMesh) { cloudMesh.position.copy(camera.position);
            cloudMesh.scale.setScalar(Math.max(camera.far * 0.82, 10));
        }
        updateBillboards();
        for (const update of frameUpdaters)
            update(currentTime);
        if (composer)
            composer.render(); else
            renderer.render(scene, camera);
    };
    if (interactive) { renderer.setAnimationLoop(() => { const delta = clock.getDelta();
            for (const mixer of mixers)
                mixer.update(delta);
            if (playing) { if (duration > 0) { let next = currentTime + delta;
                    if (next >= duration) { if (loopEnabled)
                            next = next % duration; else { next = duration;
                            playing = false;
                        }
                    }
                    currentTime = next;
                    evaluate(currentTime);
                } else {
                    // 只有 animate 预设：时间轴无限延伸
                    currentTime += delta;
                    evaluate(currentTime);
                }
            }
            controls?.update();
            renderFrame();
        });
    } else { renderFrame();
    }
    const collectStats = (): Scene3dStats => { let objectCount = 0;
        let meshes = 0;
        let triangles = 0;
        root.traverse((child) => { objectCount += 1;
            const mesh = child as THREE.Mesh;
            if (!mesh.isMesh || !mesh.geometry)
                return;
            meshes += 1;
            const geometry = mesh.geometry;
            if (geometry.index)
                triangles += Math.floor(geometry.index.count / 3); else if (geometry.attributes?.position)
                triangles += Math.floor(geometry.attributes.position.count / 3);
        });
        return { objects: objectCount, meshes, triangles, drawCalls: renderer.info.render.calls,
            textures: renderer.info.memory.textures, geometries: renderer.info.memory.geometries, animations,
            ...(shaderRuntime.materials.length > 0 ? { shaders: shaderRuntime.materials.length } : {}),
            ...(shaderErrors.length > 0 ? { shaderErrors: [...shaderErrors] } : {}), bounds: boundsOf(root),
            durationMs: Date.now() - startedAt, animation: animationInfo, };
    };
    const collectPixelStats = (): Scene3dPixelStats | null => { if (!options.pixelStats)
            return null;
        const gl = renderer.getContext();
        const width = renderer.domElement.width;
        const height = renderer.domElement.height;
        if (!width || !height)
            return null;
        const buffer = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, buffer);
        // 左上角通常是纯背景，拿它当参照，避免依赖色彩空间换算
        const background: [ number, number, number, number
        ] = [buffer[0], buffer[1], buffer[2], buffer[3]];
        let foreground = 0;
        let samples = 0;
        let lumaSum = 0;
        let minLuma = 1;
        let maxLuma = 0;
        const stride = 2;
        for (let y = 0; y < height; y += stride) { for (let x = 0; x < width; x += stride) {
                const index = (y * width + x) * 4;
                const r = buffer[index];
                const g = buffer[index + 1];
                const b = buffer[index + 2];
                samples += 1;
                const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
                lumaSum += luma;
                if (luma < minLuma)
                    minLuma = luma;
                if (luma > maxLuma)
                    maxLuma = luma;
                if (Math.abs(r - background[0]) > 8 || Math.abs(g - background[1]) > 8 || Math.abs(b - background[2]) > 8) {
                    foreground += 1;
                }
            }
        }
        return { coverage: samples > 0 ? foreground / samples : 0, meanLuma: samples > 0 ? lumaSum / samples : 0,
            minLuma, maxLuma, background, };
    };
    return { resize(width?: number, height?: number) { applySize(width, height);
            renderFrame();
        }, renderOnce: renderFrame, resetView() { applyCameraAt(currentTime);
            controls?.update();
            renderFrame();
        }, setWireframe(enabled: boolean) { root.traverse((child) => { const mesh = child as THREE.Mesh;
                if (!mesh.isMesh)
                    return;
                const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
                for (const material of materials) { if (material && 'wireframe' in material) {
                        (material as THREE.MeshStandardMaterial).wireframe = enabled;
                        material.needsUpdate = true;
                    }
                }
            });
            renderFrame();
        }, setGrid(enabled: boolean) { if (grid)
                grid.visible = enabled;
            renderFrame();
        }, setAutoRotate(enabled: boolean) { if (controls)
                controls.autoRotate = enabled;
        }, snapshot(type = 'image/png') { renderFrame();
            return canvas.toDataURL(type);
        }, setTime(seconds: number) { const limit = animationInfo && duration > 0 ? duration : Number.MAX_SAFE_INTEGER;
            currentTime = Math.max(0, Math.min(limit, Number.isFinite(seconds) ? seconds : 0));
            evaluate(currentTime);
            renderFrame();
        }, play() { if (duration > 0 && currentTime >= duration - 1e-6)
                currentTime = 0;
            if (duration <= 0 && trackBindings.size === 0 && motionBindings.length === 0)
                return;
            playing = true;
            clock.getDelta();
        }, pause() { playing = false;
        }, isPlaying() { return playing;
        }, time() { return currentTime;
        }, duration() { return duration;
        }, setLoop(enabled: boolean) { loopEnabled = enabled === true;
            if (animationInfo)
                animationInfo.loop = loopEnabled;
        }, animation() { return animationInfo;
        }, stats: collectStats, pixelStats: collectPixelStats, gpuInfo() {
            return { software: softwareRendering, pixelRatio: renderer.getPixelRatio() };
        }, dispose() { if (disposed)
                return;
            disposed = true;
            renderer.setAnimationLoop(null);
            controls?.dispose();
            controls = null;
            scene.traverse((child) => { const mesh = child as THREE.Mesh;
                if (mesh.geometry)
                    mesh.geometry.dispose();
                const materials = (mesh as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
                if (!materials)
                    return;
                for (const material of Array.isArray(materials) ? materials : [materials]) { if (!material)
                        continue;
                    for (const value of Object.values(material as unknown as Record<string, unknown>)) {
                        const maybeTexture = value as THREE.Texture | null;
                        if (maybeTexture && (maybeTexture as THREE.Texture).isTexture)
                            maybeTexture.dispose();
                    }
                    material.dispose?.();
                }
            });
            for (const texture of textureCache.values())
                texture.dispose();
            textureCache.clear();
            for (const handle of waterHandles)
                handle.mesh.getRenderTarget().dispose();
            waterHandles.length = 0;
            cloudMesh = null;
            cloudMaterial = null;
            environment?.dispose();
            if (environmentSource && environmentSource !== environment)
                environmentSource.dispose();
            if (skyObject) { skyObject.geometry.dispose();
                (skyObject.material as THREE.Material).dispose();
                skyObject = null;
            }
            if (composer) { for (const pass of composer.passes) { const disposable = pass as unknown as {
                        dispose?: () => void;
                    };
                    disposable.dispose?.();
                }
                composer.dispose();
                composer = null;
                gradePass = null;
                dofPass = null;
            }
            grid?.geometry.dispose();
            axes?.geometry.dispose();
            scene.clear();
            renderer.dispose();
            try { renderer.forceContextLoss();
            }
            catch { /* context may already be lost */ }
        }, };
}
/** 无头渲染入口：加载完成后立即统计一帧，供 Agent 自检 */
export async function renderPreview(canvas: HTMLCanvasElement, spec: Scene3dSpec, options: Scene3dPreviewOptions = {}): Promise<{
    stats: Scene3dStats;
    pixelStats: Scene3dPixelStats | null;
}> { const handle = await createPreview(canvas, spec, { interactive: false, pixelStats: true, ...options, });
    handle.renderOnce();
    const stats = handle.stats();
    const pixelStats = handle.pixelStats();
    handle.dispose();
    return { stats, pixelStats };
}
