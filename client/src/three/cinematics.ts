/**
 * 纯函数：相机运镜预设、确定性粒子场与胶片颗粒种子。
 *
 * 不依赖 three，可在 Node 下直接单测。所有随时间变化的量都是 `t` 的纯函数，
 * 禁止 Math.random / Date.now / 累积状态，保证「同一 t 同一帧」。
 */

export type Vec3Tuple = [number, number, number];
export type MotionEase = 'linear' | 'in' | 'out' | 'inOut';
export type CameraMotionType = 'orbit' | 'dolly' | 'crane' | 'handheld';

export interface CameraMotionSpec {
    type: CameraMotionType;
    /** orbit/crane 的参考中心，缺省用相机 target */
    center?: Vec3Tuple;
    /** orbit 半径（缺省取当前水平距离） */
    radius?: number;
    /** orbit 高度偏移 / crane 抬升高度 */
    height?: number;
    /** orbit 环绕总角度（度，缺省 90） */
    angle?: number;
    /** dolly 推进距离（缺省当前距离的 30%，正值推近） */
    distance?: number;
    /** handheld 抖动幅度（世界单位） */
    amplitude?: number;
    /** handheld 抖动频率（Hz） */
    frequency?: number;
    /** handheld 噪声种子 */
    seed?: number;
    ease?: MotionEase;
}

export interface CameraPose {
    position: Vec3Tuple;
    target: Vec3Tuple;
    fov: number;
    roll: number;
}

export function clamp01(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(1, value));
}

export function easeProgress(ease: MotionEase | undefined, u: number): number {
    const x = clamp01(u);
    switch (ease) {
        case 'in':
            return x * x;
        case 'out':
            return 1 - (1 - x) * (1 - x);
        case 'inOut':
            return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
        default:
            return x;
    }
}

/** 确定性哈希：同一 (index, seed) 永远返回同一个 [0,1) 值。 */
export function hash01(index: number, seed = 0): number {
    let h = (Math.imul(Math.trunc(index), 374761393) + Math.imul(Math.trunc(seed), 668265263)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}

/** 确定性一维值噪声（平滑插值），返回 [0,1)。 */
export function valueNoise(x: number, seed = 0): number {
    if (!Number.isFinite(x)) return 0;
    const base = Math.floor(x);
    const fraction = x - base;
    const left = hash01(base, seed);
    const right = hash01(base + 1, seed);
    const smooth = fraction * fraction * (3 - 2 * fraction);
    return left + (right - left) * smooth;
}

/**
 * 运镜预设求值。`base` 是规范里的静态相机位姿，`duration` 是时间轴总长。
 * orbit/dolly/crane 按 duration 归一化推进；handheld 直接用绝对时间做确定性抖动。
 */
export function evaluateCameraMotion(
    motion: CameraMotionSpec,
    time: number,
    base: CameraPose,
    duration: number,
): CameraPose {
    const safeTime = Number.isFinite(time) ? Math.max(0, time) : 0;
    const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 1;
    const u = easeProgress(motion.ease ?? 'inOut', safeTime / safeDuration);
    const center = motion.center ?? base.target;

    switch (motion.type) {
        case 'orbit': {
            const dx = base.position[0] - center[0];
            const dz = base.position[2] - center[2];
            const radius = Number.isFinite(motion.radius as number) ? (motion.radius as number) : Math.hypot(dx, dz);
            const startAngle = Math.atan2(dz, dx);
            const sweep = ((Number.isFinite(motion.angle as number) ? (motion.angle as number) : 90) * Math.PI) / 180;
            const height = Number.isFinite(motion.height as number) ? (motion.height as number) : base.position[1] - center[1];
            const theta = startAngle + sweep * u;
            return {
                position: [center[0] + radius * Math.cos(theta), center[1] + height, center[2] + radius * Math.sin(theta)],
                target: center,
                fov: base.fov,
                roll: base.roll,
            };
        }
        case 'dolly': {
            const dx = base.target[0] - base.position[0];
            const dy = base.target[1] - base.position[1];
            const dz = base.target[2] - base.position[2];
            const dist = Math.hypot(dx, dy, dz) || 1;
            const travel = Number.isFinite(motion.distance as number) ? (motion.distance as number) : dist * 0.3;
            const ratio = (travel * u) / dist;
            return {
                position: [base.position[0] + dx * ratio, base.position[1] + dy * ratio, base.position[2] + dz * ratio],
                target: base.target,
                fov: base.fov,
                roll: base.roll,
            };
        }
        case 'crane': {
            const lift = Number.isFinite(motion.height as number)
                ? (motion.height as number)
                : base.target[1] - base.position[1] + 1;
            return {
                position: [base.position[0], base.position[1] + lift * u, base.position[2]],
                target: base.target,
                fov: base.fov,
                roll: base.roll,
            };
        }
        case 'handheld':
        default: {
            const amplitude = Number.isFinite(motion.amplitude as number) ? (motion.amplitude as number) : 0.05;
            const frequency = Number.isFinite(motion.frequency as number) ? (motion.frequency as number) : 1.2;
            const seed = Number.isFinite(motion.seed as number) ? Math.trunc(motion.seed as number) : 1;
            const x = safeTime * frequency;
            const offset = (index: number) => (valueNoise(x + index * 17.31, seed + index) - 0.5) * 2 * amplitude;
            const roll = (valueNoise(x + 73.1, seed + 3) - 0.5) * 2 * amplitude * 4;
            return {
                position: [base.position[0] + offset(0), base.position[1] + offset(1), base.position[2] + offset(2)],
                target: base.target,
                fov: base.fov,
                roll: base.roll + roll,
            };
        }
    }
}

export interface ParticleFieldSpec {
    count: number;
    seed?: number;
    /** 分布半径（世界单位） */
    radius?: number;
    /** 基础粒径 */
    size?: number;
    /** 漂移速度（单位/秒） */
    drift?: number;
    /** 闪烁强度 0-1 */
    twinkle?: number;
}

/** 确定性粒子场：位置与粒径都是 (spec, t) 的纯函数。 */
export function particleField(spec: ParticleFieldSpec, time: number): { positions: Float32Array; sizes: Float32Array } {
    const count = Math.max(0, Math.min(20_000, Math.floor(Number.isFinite(spec.count) ? spec.count : 0)));
    const radius = Number.isFinite(spec.radius as number) && (spec.radius as number) > 0 ? (spec.radius as number) : 5;
    const drift = Number.isFinite(spec.drift as number) ? (spec.drift as number) : 0.2;
    const baseSize = Number.isFinite(spec.size as number) && (spec.size as number) > 0 ? (spec.size as number) : 1;
    const twinkle = Number.isFinite(spec.twinkle as number) ? Math.max(0, Math.min(1, spec.twinkle as number)) : 0;
    const seed = Number.isFinite(spec.seed as number) ? Math.trunc(spec.seed as number) : 1;
    const safeTime = Number.isFinite(time) ? time : 0;

    const positions = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const span = radius * 2;

    for (let index = 0; index < count; index += 1) {
        const angle = hash01(index, seed + 11) * Math.PI * 2;
        const radial = Math.cbrt(hash01(index, seed + 23)) * radius;
        const yBase = (hash01(index, seed + 37) * 2 - 1) * radius;
        const speed = drift * (0.5 + hash01(index, seed + 41));
        const y = ((((yBase + speed * safeTime + radius) % span) + span) % span) - radius;
        const swirl = angle + safeTime * speed * 0.15;

        positions[index * 3] = Math.cos(swirl) * radial;
        positions[index * 3 + 1] = y;
        positions[index * 3 + 2] = Math.sin(swirl) * radial;

        let size = baseSize * (0.6 + hash01(index, seed + 53) * 0.8);
        if (twinkle > 0) {
            size *= 1 + twinkle * Math.sin(safeTime * (1 + hash01(index, seed + 61) * 3) + hash01(index, seed + 67) * Math.PI * 2);
        }
        sizes[index] = size;
    }

    return { positions, sizes };
}

/** 胶片颗粒种子：按帧号派生，保证逐帧可复现。 */
export function grainSeed(time: number, fps: number): number {
    const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
    const safeTime = Number.isFinite(time) ? time : 0;
    return Math.round(safeTime * safeFps);
}
