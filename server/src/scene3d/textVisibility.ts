/**
 * scene3d 文字可见性静态分析（编译期，不渲染、无 DOM / three 依赖）。
 *
 * 背景：字幕残影 / 遮盖往往源于布局与遮挡，而非纹理本身。本模块在写入磁盘前，
 * 用与 client/src/three/scene-runtime.ts 一致的相机投影与文字尺寸模拟，静态采样
 * 整个动画时间轴，把以下问题提前拦下：
 * - SCENE3D_TEXT_OFFSCREEN     文字可见字形盒任一边超出画面（含动画中途才发生的）
 * - SCENE3D_TEXT_CANVAS_CLAMP  原始需求宽度超过 2048，运行时会裁字
 * - SCENE3D_TEXT_OVERLAP       两条同时可见文字的字形屏幕盒明显相交（含刻意叠字）
 * - SCENE3D_TEXT_OCCLUDED      前景不透明几何体投影盒覆盖文字且更靠近相机
 * - SCENE3D_TEXT_OVERLAPS_GEOMETRY 文字整块压在实体几何（球/柱/锥/盒/胶囊）上：
 *                              几何在文字后方或同深度，屏幕盒明显相交，属于“文字糊在
 *                              物体表面”的视觉缺陷（ERROR，编译期直接拦截）
 * - SCENE3D_TEXT_TOO_SMALL     字形投影高度过小，看不清
 *
 * 为控制误报：只用「可见字形盒」（去掉 padding 的内容区）而非整张平面；空文本与
 * opacity=0 不参与遮挡；几何半透明或文字非 billboard 时跳过遮挡判定。
 */

export interface Scene3dTextVisibilityIssue {
    severity: 'error' | 'warning';
    code: string;
    location: string;
    message: string;
    fix?: string;
}

export interface Scene3dTextVisibilityStats {
    textObjects: number;
    sampledTimes: number;
    textTrackChanges: number;
}

export interface Scene3dTextVisibilityOptions {
    width?: number;
    height?: number;
    maxSamples?: number;
}

export interface Scene3dTextVisibilityResult {
    issues: Scene3dTextVisibilityIssue[];
    stats: Scene3dTextVisibilityStats;
}

// ── 与运行时对齐的常量 ───────────────────────────────────────────
const FONT_PX = 64;
const LINE_HEIGHT = FONT_PX * 1.28;
const MAX_CANVAS = 2048;
const DEFAULT_FOV = 40;
const DEFAULT_PADDING = 14;
const MAX_TEXT_OBJECTS = 256;
const MAX_GEOMETRY = 256;
const OFFSCREEN_TOLERANCE_PX = 2;
const OVERLAP_MIN_RATIO = 0.15;
const OVERLAP_MIN_AREA_PX = 4;
const OCCLUDE_MIN_RATIO = 0.2;
const OCCLUDE_MIN_DEPTH_M = 0.05;
/** 文字屏幕盒与实体几何屏幕盒的交叠比例（占文字面积）达到即视为“压在几何上” */
const GEOM_TEXT_OVERLAP_MIN_RATIO = 0.15;
/** 文字与几何近表面深度差在此范围内视为“贴在/压进物体”，更远的背景不参与 */
const GEOM_TEXT_HUG_DEPTH_M = 0.4;
const TOO_SMALL_HEIGHT_PX = 6;

type Vec3 = [number, number, number];

interface ParsedKey {
    time: number;
    value: number | Vec3 | string;
}

interface ParsedTrack {
    property: 'position' | 'rotation' | 'scale' | 'text' | 'opacity';
    axis?: 0 | 1 | 2;
    ease: 'linear' | 'in' | 'out' | 'inOut' | 'step';
    mode: 'offset' | 'absolute';
    keys: ParsedKey[];
}

interface TextObject {
    name: string;
    basePosition: Vec3;
    baseScale: Vec3;
    /** 基准旋转（弧度，Euler XYZ）；billboard 模式下面板始终对齐相机，旋转不参与投影 */
    baseRotation: Vec3;
    baseOpacity: number;
    baseText: string;
    size: number;
    padding: number;
    billboard: boolean;
    tracks: ParsedTrack[];
}

interface GeomObject {
    name: string;
    /** 几何类型（plane 作为背景板不参与“文字压几何”判定） */
    type: string;
    basePosition: Vec3;
    baseScale: Vec3;
    /** 基准旋转（弧度，Euler XYZ） */
    baseRotation: Vec3;
    half: Vec3;
    opacity: number;
    tracks: ParsedTrack[];
}

interface Camera {
    position: Vec3;
    target: Vec3;
    fov: number;
}

interface ScreenBox {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    depth: number;
    /** 盒内最近点的相机深度（几何体的近表面；文字盒与 depth 相同） */
    nearDepth: number;
}

// ── 向量 / 相机 ──────────────────────────────────────────────────
function sub(a: Vec3, b: Vec3): Vec3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross(a: Vec3, b: Vec3): Vec3 {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
}

function dot(a: Vec3, b: Vec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize(v: Vec3): Vec3 {
    const len = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / len, v[1] / len, v[2] / len];
}

/** 与 THREE.PerspectiveCamera + lookAt 一致：相机朝 -z，depth=-viewZ */
class Projector {
    private readonly x: Vec3;
    private readonly y: Vec3;
    private readonly z: Vec3;
    private readonly tanHalf: number;

    constructor(private readonly cam: Camera, private readonly aspect: number) {
        this.z = normalize(sub(cam.position, cam.target));
        const up: Vec3 = Math.abs(this.z[1]) > 0.999 ? [0, 0, 1] : [0, 1, 0];
        this.x = normalize(cross(up, this.z));
        this.y = cross(this.z, this.x);
        this.tanHalf = Math.tan((cam.fov * Math.PI) / 360);
    }

    /** 世界点 → 相机空间（view），z 朝后，前方 depth>0 */
    view(p: Vec3): Vec3 {
        const d = sub(p, this.cam.position);
        return [dot(this.x, d), dot(this.y, d), dot(this.z, d)];
    }

    /** 相机空间点 → 屏幕像素（y 向下）。depth<=0 返回 null */
    project(view: Vec3, width: number, height: number): { x: number; y: number; depth: number } | null {
        const depth = -view[2];
        if (depth <= 1e-4) return null;
        const ndcX = view[0] / (depth * this.tanHalf * this.aspect);
        const ndcY = view[1] / (depth * this.tanHalf);
        return {
            x: (ndcX * 0.5 + 0.5) * width,
            y: (0.5 - ndcY * 0.5) * height,
            depth,
        };
    }
}

// ── 文字尺寸模拟（与 createLabel 一致）────────────────────────────
function isWideChar(code: number): boolean {
    return (code >= 0x1100 && code <= 0x115f)
        || (code >= 0x2e80 && code <= 0xa4cf)
        || (code >= 0xac00 && code <= 0xd7a3)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0xfe30 && code <= 0xfe4f)
        || (code >= 0xff00 && code <= 0xff60)
        || (code >= 0xffe0 && code <= 0xffe6);
}

function lineWidth(line: string): number {
    let width = 0;
    for (const ch of line) {
        const code = ch.codePointAt(0) ?? 0;
        width += isWideChar(code) ? FONT_PX : FONT_PX * 0.55;
    }
    return width;
}

interface TextMetrics {
    canvasW: number;
    canvasH: number;
    /** 可见字形盒世界尺寸 */
    glyphW: number;
    glyphH: number;
    rawWidth: number;
}

function measureText(text: string, size: number, padding: number): TextMetrics {
    const lines = String(text ?? '').split('\n').slice(0, 8);
    let maxLineWidth = 0;
    for (const line of lines) maxLineWidth = Math.max(maxLineWidth, lineWidth(line));
    const rawWidth = maxLineWidth + padding * 2;
    const rawHeight = LINE_HEIGHT * lines.length + padding * 2;
    const canvasW = Math.min(MAX_CANVAS, Math.max(16, Math.ceil(rawWidth)));
    const canvasH = Math.min(MAX_CANVAS, Math.max(16, Math.ceil(rawHeight)));
    const glyphW = (Math.min(maxLineWidth, canvasW) / canvasH) * size;
    const glyphH = size * ((FONT_PX * lines.length) / canvasH);
    return { canvasW, canvasH, glyphW, glyphH, rawWidth };
}

// ── 轨道求值（与 sampleTrack / applyTrack 一致）────────────────────
function easeProgress(ease: ParsedTrack['ease'], u: number): number {
    switch (ease) {
        case 'in': return u * u;
        case 'out': return 1 - (1 - u) * (1 - u);
        case 'inOut': return u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u);
        case 'step': return u >= 1 ? 1 : 0;
        default: return u;
    }
}

function lerp(a: number, b: number, u: number): number {
    return a + (b - a) * u;
}

/** 数值轨道：返回 undefined 表示尚未生效（保持基准） */
function sampleNumber(track: ParsedTrack, time: number): number | Vec3 | undefined {
    const keys = track.keys;
    if (time < keys[0].time - 1e-9) return undefined;
    const last = keys[keys.length - 1];
    if (time >= last.time) return last.value as number | Vec3;
    let index = 0;
    while (index < keys.length - 2 && keys[index + 1].time <= time) index += 1;
    const from = keys[index];
    const to = keys[index + 1];
    const span = to.time - from.time;
    if (span <= 1e-9) return to.value as number | Vec3;
    const u = Math.min(1, Math.max(0, easeProgress(track.ease, (time - from.time) / span)));
    if (typeof from.value === 'number' && typeof to.value === 'number') return lerp(from.value, to.value, u);
    if (Array.isArray(from.value) && Array.isArray(to.value)) {
        return [
            lerp(from.value[0], to.value[0], u),
            lerp(from.value[1], to.value[1], u),
            lerp(from.value[2], to.value[2], u),
        ];
    }
    return u >= 1 ? to.value as number | Vec3 : from.value as number | Vec3;
}

/** 文本轨道：取最后 at<=t 的 key；生效前返回 undefined */
function sampleText(track: ParsedTrack, time: number): string | undefined {
    const keys = track.keys;
    let result: string | undefined;
    for (const key of keys) {
        if (key.time <= time + 1e-9) result = key.value as string;
        else break;
    }
    return result;
}

function parseTrack(raw: any): ParsedTrack | null {
    if (!raw || typeof raw !== 'object') return null;
    const [property, axisName, ...rest] = String(raw.property ?? '').trim().split('.');
    if (rest.length > 0) return null;
    if (!['position', 'rotation', 'scale', 'text', 'opacity'].includes(property)) return null;
    let axis: 0 | 1 | 2 | undefined;
    if (axisName !== undefined) {
        if (property !== 'position' && property !== 'rotation' && property !== 'scale') return null;
        const index = ['x', 'y', 'z'].indexOf(axisName);
        if (index < 0) return null;
        axis = index as 0 | 1 | 2;
    }
    const keys: ParsedKey[] = [];
    const rawKeys = Array.isArray(raw.keys) ? raw.keys : [];
    for (const key of rawKeys) {
        if (!Array.isArray(key) || key.length !== 2) continue;
        const [time, value] = key;
        if (typeof time !== 'number' || !Number.isFinite(time)) continue;
        if (property === 'text') {
            if (typeof value === 'string') keys.push({ time, value });
        } else if (property === 'opacity' || axis !== undefined) {
            if (typeof value === 'number' && Number.isFinite(value)) keys.push({ time, value });
        } else if (property === 'scale' && typeof value === 'number' && value > 0 && Number.isFinite(value)) {
            // 与运行时 parseTrackValue 对齐：标量 scale 只接受正数关键帧（0/负数被丢弃）
            keys.push({ time, value });
        } else if (Array.isArray(value) && value.length === 3 && value.every((n) => Number.isFinite(n))) {
            keys.push({ time, value: [value[0], value[1], value[2]] });
        }
    }
    if (keys.length === 0) return null;
    keys.sort((a, b) => a.time - b.time);
    const ease = ['linear', 'in', 'out', 'inOut', 'step'].includes(String(raw.ease)) ? raw.ease : 'linear';
    return { property: property as ParsedTrack['property'], axis, ease, mode: raw.mode === 'offset' ? 'offset' : 'absolute', keys };
}

interface EvaluatedTransform {
    position: Vec3;
    opacity: number;
    text: string;
    scale: Vec3;
    /** 弧度（Euler XYZ） */
    rotation: Vec3;
}

function evaluate(
    base: { position: Vec3; opacity: number; text: string; scale: Vec3; rotation: Vec3 },
    tracks: ParsedTrack[],
    time: number,
): EvaluatedTransform {
    const position: Vec3 = [...base.position];
    const scale: Vec3 = [...base.scale];
    const rotation: Vec3 = [...base.rotation];
    let opacity = base.opacity;
    let text = base.text;
    for (const track of tracks) {
        if (track.property === 'text') {
            const value = sampleText(track, time);
            if (value !== undefined) text = value;
            continue;
        }
        const value = sampleNumber(track, time);
        if (value === undefined) continue;
        const offset = track.mode === 'offset';
        if (track.property === 'opacity') {
            if (typeof value === 'number') opacity = (offset ? base.opacity : 0) + value;
            continue;
        }
        if (track.property === 'scale') {
            if (track.axis !== undefined && typeof value === 'number') {
                scale[track.axis] = (offset ? base.scale[track.axis] : 1) + value;
            } else if (typeof value === 'number') {
                const scalar = offset ? base.scale[0] + value : value;
                scale[0] = scalar;
                scale[1] = scalar;
                scale[2] = scalar;
            } else if (Array.isArray(value)) {
                scale[0] = (offset ? base.scale[0] : 0) + value[0];
                scale[1] = (offset ? base.scale[1] : 0) + value[1];
                scale[2] = (offset ? base.scale[2] : 0) + value[2];
            }
            continue;
        }
        const target = track.property === 'position' ? position : rotation;
        const targetBase = track.property === 'position' ? base.position : base.rotation;
        const unit = track.property === 'rotation' ? Math.PI / 180 : 1;
        if (track.axis !== undefined && typeof value === 'number') {
            target[track.axis] = (offset ? targetBase[track.axis] : 0) + value * unit;
        } else if (Array.isArray(value)) {
            target[0] = (offset ? targetBase[0] : 0) + value[0] * unit;
            target[1] = (offset ? targetBase[1] : 0) + value[1] * unit;
            target[2] = (offset ? targetBase[2] : 0) + value[2] * unit;
        }
    }
    return { position, opacity, text, scale, rotation };
}

// ── 屏幕盒 ───────────────────────────────────────────────────────
/** billboard 文字：相机空间轴对齐矩形；非 billboard：世界 XY 平面（按对象旋转） */
function textScreenBox(
    projector: Projector,
    center: Vec3,
    glyphW: number,
    glyphH: number,
    billboard: boolean,
    rotation: Vec3,
    width: number,
    height: number,
): ScreenBox | null {
    const halfW = glyphW / 2;
    const halfH = glyphH / 2;
    let corners: Vec3[];
    if (billboard) {
        const c = projector.view(center);
        corners = [
            [c[0] - halfW, c[1] - halfH, c[2]],
            [c[0] + halfW, c[1] - halfH, c[2]],
            [c[0] - halfW, c[1] + halfH, c[2]],
            [c[0] + halfW, c[1] + halfH, c[2]],
        ];
    } else {
        // 与 createLabel 的 PlaneGeometry(size*aspect, size) + applyTransform 一致：
        // 面板位于对象本地 XY 平面，先按对象欧拉角旋转，再平移到 position。
        corners = [
            [-halfW, -halfH, 0],
            [halfW, -halfH, 0],
            [-halfW, halfH, 0],
            [halfW, halfH, 0],
        ].map((local) => {
            const rotated = rotateEulerXyz(local as Vec3, rotation);
            return [
                center[0] + rotated[0],
                center[1] + rotated[1],
                center[2] + rotated[2],
            ] as Vec3;
        }).map((p) => projector.view(p));
    }
    const centerView = projector.view(center);
    const centerProj = projector.project(centerView, width, height);
    if (!centerProj) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const corner of corners) {
        const proj = projector.project(corner, width, height);
        if (!proj) return null;
        minX = Math.min(minX, proj.x);
        maxX = Math.max(maxX, proj.x);
        minY = Math.min(minY, proj.y);
        maxY = Math.max(maxY, proj.y);
    }
    return { minX, minY, maxX, maxY, depth: centerProj.depth, nearDepth: centerProj.depth };
}

/** 与 THREE.Euler(order='XYZ') 一致的向量旋转 */
function rotateEulerXyz(p: Vec3, r: Vec3): Vec3 {
    if (r[0] === 0 && r[1] === 0 && r[2] === 0) return p;
    const a = Math.cos(r[0]);
    const b = Math.sin(r[0]);
    const c = Math.cos(r[1]);
    const d = Math.sin(r[1]);
    const e = Math.cos(r[2]);
    const f = Math.sin(r[2]);
    const ae = a * e;
    const af = a * f;
    const be = b * e;
    const bf = b * f;
    return [
        (c * e) * p[0] + (-c * f) * p[1] + d * p[2],
        (af + be * d) * p[0] + (ae - bf * d) * p[1] + (-b * c) * p[2],
        (bf - ae * d) * p[0] + (be + af * d) * p[1] + (a * c) * p[2],
    ];
}

function geomScreenBox(
    projector: Projector,
    geom: GeomObject,
    state: EvaluatedTransform,
    width: number,
    height: number,
): ScreenBox | null {
    const hx = geom.half[0] * state.scale[0];
    const hy = geom.half[1] * state.scale[1];
    const hz = geom.half[2] * state.scale[2];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let nearDepth = Infinity;
    for (let i = 0; i < 8; i += 1) {
        const local = rotateEulerXyz([
            i & 1 ? hx : -hx,
            i & 2 ? hy : -hy,
            i & 4 ? hz : -hz,
        ], state.rotation);
        const corner: Vec3 = [
            state.position[0] + local[0],
            state.position[1] + local[1],
            state.position[2] + local[2],
        ];
        const proj = projector.project(projector.view(corner), width, height);
        if (!proj) return null;
        minX = Math.min(minX, proj.x);
        maxX = Math.max(maxX, proj.x);
        minY = Math.min(minY, proj.y);
        maxY = Math.max(maxY, proj.y);
        nearDepth = Math.min(nearDepth, proj.depth);
    }
    const centerProj = projector.project(projector.view(state.position), width, height);
    if (!centerProj) return null;
    return { minX, minY, maxX, maxY, depth: centerProj.depth, nearDepth };
}

function intersectArea(a: ScreenBox, b: ScreenBox): number {
    const w = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
    const h = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
    return w > 0 && h > 0 ? w * h : 0;
}

function area(b: ScreenBox): number {
    return Math.max(0, b.maxX - b.minX) * Math.max(0, b.maxY - b.minY);
}

// ── 几何尺寸（与 geometryFrom 对齐）────────────────────────────────
/** 对象基准旋转：spec 用角度，运行时转弧度（Euler XYZ） */
function baseRotationOf(object: any): Vec3 {
    if (!Array.isArray(object.rotation) || object.rotation.length !== 3) return [0, 0, 0];
    return [
        (Number(object.rotation[0]) || 0) * Math.PI / 180,
        (Number(object.rotation[1]) || 0) * Math.PI / 180,
        (Number(object.rotation[2]) || 0) * Math.PI / 180,
    ];
}

function geometryHalf(object: any): Vec3 | null {
    const num = (v: any, fallback: number) => (Number.isFinite(v) ? v : fallback);
    switch (object.type) {
        case 'box': {
            if (Number.isFinite(object.size)) {
                const s = object.size / 2;
                return [s, s, s];
            }
            const size = Array.isArray(object.size) && object.size.length === 3 ? object.size : [1, 1, 1];
            return [size[0] / 2, size[1] / 2, size[2] / 2];
        }
        case 'sphere': {
            const r = num(object.radius, 0.5);
            return [r, r, r];
        }
        case 'cylinder': {
            const r = Math.max(num(object.radiusTop, 0.5), num(object.radiusBottom, 0.5));
            return [r, num(object.height, 1) / 2, r];
        }
        case 'cone': {
            const r = num(object.radius, 0.5);
            return [r, num(object.height, 1) / 2, r];
        }
        case 'capsule': {
            const r = num(object.radius, 0.3);
            const length = num(object.length, 0.6);
            return [r, length / 2 + r, r];
        }
        case 'plane': {
            return [num(object.width, 1) / 2, num(object.height, 1) / 2, 0];
        }
        default:
            return null;
    }
}

// ── 采样时刻 ─────────────────────────────────────────────────────
function collectSampleTimes(
    duration: number,
    fps: number,
    tracks: ParsedTrack[],
    maxSamples: number,
): number[] {
    const textKeyTimes = new Set<number>();
    const all = new Set<number>();
    const round = (t: number) => Math.round(t * 1e6) / 1e6;
    const add = (t: number) => {
        if (Number.isFinite(t) && t >= -1e-9) all.add(round(Math.max(0, Math.min(duration, t))));
    };
    add(0);
    add(duration);
    if (duration > 0 && fps > 0) {
        const frames = Math.min(Math.ceil(duration * fps), 100000);
        for (let i = 0; i <= frames; i += 1) add(i / fps);
    }
    for (const track of tracks) {
        for (let i = 0; i < track.keys.length; i += 1) {
            const key = track.keys[i];
            add(key.time);
            add(key.time - 1e-3);
            add(key.time + 1e-3);
            if (track.property === 'text') textKeyTimes.add(round(key.time));
            if (i > 0) add((track.keys[i - 1].time + key.time) / 2);
        }
    }
    const sorted = [...all].filter((t) => t <= duration + 1e-6).sort((a, b) => a - b);
    if (sorted.length <= maxSamples) return sorted;

    // 超限：保留首尾 + 所有 text 变化时刻，其余均匀抽样
    const mandatory = new Set<number>([sorted[0], sorted[sorted.length - 1]]);
    for (const t of textKeyTimes) if (all.has(t)) mandatory.add(t);
    if (mandatory.size >= maxSamples) {
        return [...mandatory].sort((a, b) => a - b).slice(0, maxSamples);
    }
    const remaining = sorted.filter((t) => !mandatory.has(t));
    const budget = maxSamples - mandatory.size;
    const step = remaining.length / budget;
    for (let i = 0; i < budget; i += 1) mandatory.add(remaining[Math.min(remaining.length - 1, Math.floor(i * step))]);
    return [...mandatory].sort((a, b) => a - b);
}

// ── 主入口 ───────────────────────────────────────────────────────
export function analyzeScene3dTextVisibility(
    spec: Record<string, any>,
    options: Scene3dTextVisibilityOptions = {},
): Scene3dTextVisibilityResult {
    const width = Number.isFinite(options.width) ? Number(options.width) : 960;
    const height = Number.isFinite(options.height) ? Number(options.height) : 540;
    const maxSamples = Math.max(1, Math.floor(Number.isFinite(options.maxSamples) ? Number(options.maxSamples) : 192));
    const issues: Scene3dTextVisibilityIssue[] = [];
    const stats: Scene3dTextVisibilityStats = { textObjects: 0, sampledTimes: 0, textTrackChanges: 0 };

    const objects = Array.isArray(spec?.objects) ? spec.objects : [];
    // 没有 text 对象的场景（纯几何 / bars / graph）不参与本项分析，也不该因为没写
    // camera 就凭空多出一条 WARN —— check_3d_asset 对这些场景原本就是 OK。
    stats.textObjects = objects.filter((object: any) => object?.type === 'text').length;
    if (stats.textObjects === 0) return { issues, stats };

    const camSpec = spec?.camera;
    if (!camSpec || !Array.isArray(camSpec.position) || !Array.isArray(camSpec.target)) {
        issues.push({
            severity: 'warning',
            code: 'SCENE3D_TEXT_VISIBILITY_SKIPPED',
            location: 'camera',
            message: `场景有 ${stats.textObjects} 个文字对象但缺少 camera.position/target，无法投影判定遮挡`,
            fix: '补充 camera，如 { "position": [0, 1.2, 6], "target": [0, 0.5, 0], "fov": 40 }',
        });
        return { issues, stats };
    }

    const camera: Camera = {
        position: [camSpec.position[0] ?? 0, camSpec.position[1] ?? 0, camSpec.position[2] ?? 6],
        target: [camSpec.target[0] ?? 0, camSpec.target[1] ?? 0, camSpec.target[2] ?? 0],
        fov: Number.isFinite(camSpec.fov) ? camSpec.fov : DEFAULT_FOV,
    };
    const projector = new Projector(camera, width / height);

    // 收集轨道，按 target 分发
    const rawTracks = Array.isArray(spec?.animation?.tracks) ? spec.animation.tracks : [];
    const tracksByTarget = new Map<string, ParsedTrack[]>();
    const allTracks: ParsedTrack[] = [];
    for (const raw of rawTracks) {
        const parsed = parseTrack(raw);
        if (!parsed) continue;
        const target = typeof raw.target === 'string' ? raw.target.trim() : '';
        if (!target) continue;
        if (!tracksByTarget.has(target)) tracksByTarget.set(target, []);
        tracksByTarget.get(target)!.push(parsed);
        allTracks.push(parsed);
    }

    const texts: TextObject[] = [];
    const geoms: GeomObject[] = [];
    let truncatedTexts = 0;
    let truncatedGeoms = 0;
    for (const object of objects) {
        if (!object || typeof object !== 'object') continue;
        const name = typeof object.name === 'string' ? object.name : '';
        const basePosition: Vec3 = Array.isArray(object.position) && object.position.length === 3
            ? [object.position[0] ?? 0, object.position[1] ?? 0, object.position[2] ?? 0]
            : [0, 0, 0];
        const tracks = tracksByTarget.get(name) ?? [];
        if (object.type === 'text') {
            if (texts.length >= MAX_TEXT_OBJECTS) {
                truncatedTexts += 1;
                continue;
            }
            const baseScale: Vec3 = Number.isFinite(object.scale)
                ? [object.scale, object.scale, object.scale]
                : Array.isArray(object.scale) && object.scale.length === 3
                    ? [object.scale[0] ?? 1, object.scale[1] ?? 1, object.scale[2] ?? 1]
                    : [1, 1, 1];
            const baseOpacity = Number.isFinite(object.opacity)
                ? object.opacity
                : (Number.isFinite(object?.material?.opacity) ? object.material.opacity : 1);
            texts.push({
                name,
                basePosition,
                baseScale,
                baseRotation: baseRotationOf(object),
                baseOpacity,
                // 运行时是 String(object.text ?? '')，数字型 text 也会被渲染，这里必须一致
                baseText: object.text === undefined || object.text === null ? '' : String(object.text),
                size: Number.isFinite(object.size) ? object.size : 0.35,
                padding: Math.round(Math.min(64, Math.max(0, Number.isFinite(object.padding) ? object.padding : DEFAULT_PADDING))),
                billboard: object.billboard !== false,
                tracks,
            });
        } else {
            const half = geometryHalf(object);
            if (half) {
                if (geoms.length >= MAX_GEOMETRY) {
                    truncatedGeoms += 1;
                    continue;
                }
                const baseScale: Vec3 = Number.isFinite(object.scale)
                    ? [object.scale, object.scale, object.scale]
                    : Array.isArray(object.scale) && object.scale.length === 3
                        ? [object.scale[0] ?? 1, object.scale[1] ?? 1, object.scale[2] ?? 1]
                        : [1, 1, 1];
                const baseRotation = baseRotationOf(object);
                const opacity = Number.isFinite(object?.material?.opacity) ? object.material.opacity : 1;
                geoms.push({ name, type: String(object.type ?? ''), basePosition, baseScale, baseRotation, half, opacity, tracks });
            }
        }
    }
    stats.textObjects = texts.length;

    const duration = Number.isFinite(spec?.animation?.duration) ? spec.animation.duration : 0;
    const fps = Number.isFinite(spec?.animation?.fps) ? spec.animation.fps : 30;
    const times = collectSampleTimes(duration, fps, allTracks, maxSamples);
    stats.sampledTimes = times.length;

    const location = (name: string) => `objects[name="${name}"]`;
    const timeLabel = (t: number) => `${t.toFixed(2)}s`;

    // 上限截断必须如实告知：只分析了前 N 个对象时不能给出"整体 OK"的结论
    if (truncatedTexts > 0 || truncatedGeoms > 0) {
        issues.push({
            severity: 'warning',
            code: 'SCENE3D_TEXT_VISIBILITY_TRUNCATED',
            location: 'objects',
            message: `超过静态分析上限：${truncatedTexts} 个文字、${truncatedGeoms} 个几何未参与可见性推演（上限 ${MAX_TEXT_OBJECTS} 文字 / ${MAX_GEOMETRY} 几何）`,
            fix: '减少同屏文字/几何数量，或把场景拆成多个镜头分别检查',
        });
    }

    // 每个对象 / 对象对只报首次。用定长位图 + 数值下标代替字符串 key：
    // 256 文字 × 256 几何 × 192 采样下，旧写法每帧要生成数万个 `name|name` 字符串。
    const offscreenSeen = new Set<string>();
    const clampSeen = new Set<string>();
    const tooSmallSeen = new Set<string>();
    const overlapSeen = new Uint8Array(texts.length * texts.length);
    const occludeSeen = new Uint8Array(texts.length * Math.max(1, geoms.length));
    const geomTextSeen = new Uint8Array(texts.length * Math.max(1, geoms.length));
    const prevText = new Map<string, string>();

    interface LiveText { index: number; obj: TextObject; box: ScreenBox }
    interface LiveGeom { index: number; obj: GeomObject; box: ScreenBox; maxHalf: number }

    for (const time of times) {
        const live: LiveText[] = [];
        for (let index = 0; index < texts.length; index += 1) {
            const obj = texts[index];
            const state = evaluate(
                {
                    position: obj.basePosition,
                    opacity: obj.baseOpacity,
                    text: obj.baseText,
                    scale: obj.baseScale,
                    rotation: obj.baseRotation,
                },
                obj.tracks,
                time,
            );
            if (prevText.has(obj.name) && prevText.get(obj.name) !== state.text) stats.textTrackChanges += 1;
            prevText.set(obj.name, state.text);
            if (!state.text || !state.text.trim() || state.opacity <= 1e-4) continue;

            const metrics = measureText(state.text, obj.size, obj.padding);
            if (metrics.rawWidth > MAX_CANVAS && !clampSeen.has(obj.name)) {
                clampSeen.add(obj.name);
                issues.push({
                    severity: 'error',
                    code: 'SCENE3D_TEXT_CANVAS_CLAMP',
                    location: location(obj.name),
                    message: `「${obj.name}」@${timeLabel(time)} 原始需求宽度 ${Math.ceil(metrics.rawWidth)}px 超过 ${MAX_CANVAS}px，运行时会裁字`,
                    fix: '缩短文本、拆成多行（\\n），或减小字数使单行宽度 + 2*padding ≤ 2048',
                });
            }

            const box = textScreenBox(
                projector,
                state.position,
                metrics.glyphW * state.scale[0],
                metrics.glyphH * state.scale[1],
                obj.billboard,
                state.rotation,
                width,
                height,
            );
            if (!box) continue;

            if (!offscreenSeen.has(obj.name)
                && (box.minX < -OFFSCREEN_TOLERANCE_PX || box.minY < -OFFSCREEN_TOLERANCE_PX
                    || box.maxX > width + OFFSCREEN_TOLERANCE_PX || box.maxY > height + OFFSCREEN_TOLERANCE_PX)) {
                offscreenSeen.add(obj.name);
                issues.push({
                    severity: 'error',
                    code: 'SCENE3D_TEXT_OFFSCREEN',
                    location: location(obj.name),
                    message: `「${obj.name}」@${timeLabel(time)} 字形盒超出画面（x ${box.minX.toFixed(1)}..${box.maxX.toFixed(1)}px，y ${box.minY.toFixed(1)}..${box.maxY.toFixed(1)}px，画面 ${width}x${height}）`,
                    fix: '调整该文字 position 或 size，或调整 camera，使动画全程字形盒留在画面内',
                });
            }

            const glyphHeightPx = box.maxY - box.minY;
            if (glyphHeightPx < TOO_SMALL_HEIGHT_PX && !tooSmallSeen.has(obj.name)) {
                tooSmallSeen.add(obj.name);
                issues.push({
                    severity: 'warning',
                    code: 'SCENE3D_TEXT_TOO_SMALL',
                    location: location(obj.name),
                    message: `「${obj.name}」@${timeLabel(time)} 字形投影高度仅 ${glyphHeightPx.toFixed(1)}px（< ${TOO_SMALL_HEIGHT_PX}px），难以辨认`,
                    fix: '增大 size、把相机拉近，或提高 fov 之外的构图让文字占据更多画面',
                });
            }

            live.push({ index, obj, box });
        }

        // 文本对重叠：按 minX 排序后扫描，命中即 break。
        // 旧写法是 O(n²) 全量比较（n=256 时每帧 3.2 万对），排序后通常只剩相邻几对。
        if (live.length > 1) {
            const order = live.slice().sort((a, b) => a.box.minX - b.box.minX);
            for (let i = 0; i < order.length; i += 1) {
                const a = order[i];
                for (let j = i + 1; j < order.length; j += 1) {
                    const b = order[j];
                    if (b.box.minX > a.box.maxX) break;
                    const slot = Math.min(a.index, b.index) * texts.length + Math.max(a.index, b.index);
                    if (overlapSeen[slot]) continue;
                    const inter = intersectArea(a.box, b.box);
                    if (inter < OVERLAP_MIN_AREA_PX) continue;
                    const minArea = Math.min(area(a.box), area(b.box));
                    if (minArea <= 0 || inter < OVERLAP_MIN_RATIO * minArea) continue;
                    overlapSeen[slot] = 1;
                    issues.push({
                        severity: 'error',
                        code: 'SCENE3D_TEXT_OVERLAP',
                        location: `${location(a.obj.name)} + ${location(b.obj.name)}`,
                        message: `「${a.obj.name}」与「${b.obj.name}」@${timeLabel(time)} 字形盒相交 ${inter.toFixed(1)}px²（占较小盒 ${(inter / minArea * 100).toFixed(0)}%）`,
                        fix: '错开两条文字的 position.y / position.x，或调整各自 size，避免同时可见时重叠',
                    });
                }
            }
        }

        if (live.length === 0) continue;
        // 几何投影每个时刻只算一次，「前景遮挡」与「文字压在几何上」两个检查共用。
        const liveGeoms: LiveGeom[] = [];
        for (let index = 0; index < geoms.length; index += 1) {
            const geom = geoms[index];
            const state = evaluate(
                {
                    position: geom.basePosition,
                    opacity: geom.opacity,
                    text: '',
                    scale: geom.baseScale,
                    rotation: geom.baseRotation,
                },
                geom.tracks,
                time,
            );
            if (state.opacity < 0.5) continue;
            const box = geomScreenBox(projector, geom, state, width, height);
            if (!box) continue;
            const maxHalf = Math.max(
                Math.abs(geom.half[0] * state.scale[0]),
                Math.abs(geom.half[1] * state.scale[1]),
                Math.abs(geom.half[2] * state.scale[2]),
            );
            liveGeoms.push({ index, obj: geom, box, maxHalf });
        }
        liveGeoms.sort((a, b) => a.box.depth - b.box.depth);

        // 几何遮挡（warning）：前景几何比文字更近，覆盖文字。
        // 按深度升序，逐个文字从最近处向后扫，遇到"不够近"立即 break。
        for (const text of live) {
            if (!text.obj.billboard) continue;
            const textArea = area(text.box);
            if (textArea <= 0) continue;
            for (const geom of liveGeoms) {
                // 升序遍历：一旦几何不够近，后面的只会更远
                if (text.box.depth - geom.box.depth < OCCLUDE_MIN_DEPTH_M) break;
                const slot = text.index * Math.max(1, geoms.length) + geom.index;
                if (occludeSeen[slot]) continue;
                const inter = intersectArea(text.box, geom.box);
                if (inter < OCCLUDE_MIN_RATIO * textArea) continue;
                occludeSeen[slot] = 1;
                issues.push({
                    severity: 'warning',
                    code: 'SCENE3D_TEXT_OCCLUDED',
                    location: `${location(text.obj.name)} ↔ ${location(geom.obj.name)}`,
                    message: `「${text.obj.name}」@${timeLabel(time)} 被前景几何「${geom.obj.name}」覆盖 ${(inter / textArea * 100).toFixed(0)}%（几何更近 ${(text.box.depth - geom.box.depth).toFixed(2)}m）`,
                    fix: '把几何移到文字后方、降低其 material.opacity，或调整文字 position 避开遮挡',
                });
            }
        }

        // 文字压在实体几何上（error）：几何在文字后方或与文字同深度，文字屏幕盒却整块
        // 盖在球/柱/锥/盒/胶囊的投影上。这是"文字糊在物体表面"的版式缺陷（标签压球），
        // 与 OCCLUDED（几何在前遮住文字）互补，两者由几何中心深度是否更近来区分。
        let maxHalfAll = 0;
        for (const geom of liveGeoms) maxHalfAll = Math.max(maxHalfAll, geom.maxHalf);
        for (const text of live) {
            const textArea = area(text.box);
            if (textArea <= 0) continue;
            for (const geom of liveGeoms) {
                // 几何中心明显更近 → 归 OCCLUDED 处理，避免同一点重复报两种问题
                if (geom.box.depth < text.box.depth - OCCLUDE_MIN_DEPTH_M) continue;
                // 升序遍历 + 中心深度上界（近表面 ≥ 中心-最大半径）：再往后不可能贴住文字
                if (geom.box.depth > text.box.depth + maxHalfAll + GEOM_TEXT_HUG_DEPTH_M) break;
                // plane 作为背景板/地面，文字浮在其前属于正常用法
                if (geom.obj.type === 'plane') continue;
                // 近表面比文字还远超过阈值 → 文字在物体前方悬空，不干预
                if (text.box.depth < geom.box.nearDepth - GEOM_TEXT_HUG_DEPTH_M) continue;
                const slot = text.index * Math.max(1, geoms.length) + geom.index;
                if (geomTextSeen[slot]) continue;
                const inter = intersectArea(text.box, geom.box);
                if (inter < GEOM_TEXT_OVERLAP_MIN_RATIO * textArea) continue;
                geomTextSeen[slot] = 1;
                const pct = inter / textArea * 100;
                issues.push({
                    severity: 'error',
                    code: 'SCENE3D_TEXT_OVERLAPS_GEOMETRY',
                    location: `${location(text.obj.name)} ↔ ${location(geom.obj.name)}`,
                    message: `「${text.obj.name}」@${timeLabel(time)} 的标签压在实体几何「${geom.obj.name}」上（交叠 ${pct.toFixed(0)}% 文字面积，深度差 ${(text.box.depth - geom.box.depth).toFixed(2)}m），文字与物体轮廓糊在一起——不应该这样绘制 3D 图`,
                    fix: '不要把标签直接叠在球体/柱体/锥体表面：把文字 position.y 抬到物体上方并留出 ≥0.2 的间隙，或移到侧面/画面边缘用引线指向物体；确需贴附时改用材质贴图而不是悬浮文字',
                });
            }
        }
    }

    return { issues, stats };
}
