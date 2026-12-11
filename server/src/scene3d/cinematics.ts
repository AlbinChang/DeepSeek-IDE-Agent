/**
 * 纯函数：多镜头时间线、ffmpeg 转场/字幕参数与关键帧抽样。
 *
 * 与运行时无关，可在 Node 下单测；导出层（Scene3dTools）只负责调用与落盘。
 */

export type ShotTransition = 'cut' | 'fade' | 'dissolve';

export interface Scene3dShot {
    name: string;
    /** 镜头时长（秒） */
    duration: number;
    transition: ShotTransition;
    /** 与下一镜头之间的转场时长（秒）；cut 恒为 0 */
    transitionDuration: number;
    /** 镜头级相机覆盖（position/target/fov/motion 等），缺省沿用场景相机 */
    camera?: Record<string, unknown>;
}

export interface ShotSegment {
    index: number;
    name: string;
    duration: number;
    startTime: number;
    startFrame: number;
    frameCount: number;
    transition: ShotTransition;
    transitionDuration: number;
    camera?: Record<string, unknown>;
}

export interface Scene3dSubtitle {
    text: string;
    start: number;
    end: number;
}

export const SCENE3D_MAX_SHOTS = 24;
export const SCENE3D_MAX_SHOT_DURATION = 120;
export const SCENE3D_MAX_SUBTITLES = 64;

const TRANSITIONS: readonly ShotTransition[] = ['cut', 'fade', 'dissolve'];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

/** 归一化并校验 shots[]；错误以可读文案返回，不抛异常。 */
export function normalizeShots(input: unknown): { shots: Scene3dShot[]; errors: string[] } {
    const errors: string[] = [];
    if (input === undefined || input === null) return { shots: [], errors };
    if (!Array.isArray(input)) {
        return { shots: [], errors: ['shots 应为数组'] };
    }
    if (input.length === 0) {
        return { shots: [], errors: ['shots 至少需要 1 个镜头'] };
    }
    if (input.length > SCENE3D_MAX_SHOTS) {
        return { shots: [], errors: [`shots 最多 ${SCENE3D_MAX_SHOTS} 个镜头`] };
    }

    const shots: Scene3dShot[] = [];
    input.forEach((raw, index) => {
        const path = `shots[${index}]`;
        if (!isRecord(raw)) {
            errors.push(`${path} 应为对象`);
            return;
        }
        const duration = raw.duration;
        if (!isFiniteNumber(duration) || duration <= 0 || duration > SCENE3D_MAX_SHOT_DURATION) {
            errors.push(`${path}.duration 应为 0-${SCENE3D_MAX_SHOT_DURATION} 秒`);
            return;
        }
        const transitionRaw = raw.transition === undefined ? 'cut' : String(raw.transition);
        if (!(TRANSITIONS as readonly string[]).includes(transitionRaw)) {
            errors.push(`${path}.transition 应为 ${TRANSITIONS.join(' | ')}`);
            return;
        }
        const transition = transitionRaw as ShotTransition;
        const defaultDuration = transition === 'cut' ? 0 : Math.min(1, duration / 2);
        let transitionDuration: number = defaultDuration;
        if (raw.transitionDuration !== undefined) {
            if (!isFiniteNumber(raw.transitionDuration)) {
                errors.push(`${path}.transitionDuration 应为 >= 0 的秒数`);
                return;
            }
            transitionDuration = raw.transitionDuration;
        }
        if (transitionDuration < 0) {
            errors.push(`${path}.transitionDuration 应为 >= 0 的秒数`);
            return;
        }
        if (transition === 'cut') transitionDuration = 0;
        if (transitionDuration > duration) {
            errors.push(`${path}.transitionDuration 不能超过镜头时长 ${duration}s`);
            return;
        }
        const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `shot-${index + 1}`;
        shots.push({
            name,
            duration,
            transition,
            transitionDuration,
            camera: isRecord(raw.camera) ? raw.camera : undefined,
        });
    });

    return { shots, errors };
}

/** 归一化并校验 subtitles[]。 */
export function normalizeSubtitles(input: unknown): { subtitles: Scene3dSubtitle[]; errors: string[] } {
    const errors: string[] = [];
    if (input === undefined || input === null) return { subtitles: [], errors };
    if (!Array.isArray(input)) return { subtitles: [], errors: ['subtitles 应为数组'] };
    if (input.length > SCENE3D_MAX_SUBTITLES) {
        return { subtitles: [], errors: [`subtitles 最多 ${SCENE3D_MAX_SUBTITLES} 条`] };
    }
    const subtitles: Scene3dSubtitle[] = [];
    input.forEach((raw, index) => {
        const path = `subtitles[${index}]`;
        if (!isRecord(raw)) {
            errors.push(`${path} 应为对象`);
            return;
        }
        const text = typeof raw.text === 'string' ? raw.text.trim() : '';
        if (!text) {
            errors.push(`${path}.text 不能为空`);
            return;
        }
        const start = raw.start;
        const end = raw.end;
        if (!isFiniteNumber(start) || start < 0 || !isFiniteNumber(end) || end <= start) {
            errors.push(`${path}.start/end 应满足 0 <= start < end`);
            return;
        }
        subtitles.push({ text, start, end });
    });
    return { subtitles, errors };
}

/** 把镜头展开成逐帧片段（每镜头独立出帧，互不影响）。 */
export function buildShotSegments(shots: Scene3dShot[], fps: number): ShotSegment[] {
    const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
    const segments: ShotSegment[] = [];
    let startFrame = 0;
    let startTime = 0;
    shots.forEach((shot, index) => {
        const frameCount = Math.max(1, Math.round(shot.duration * safeFps));
        segments.push({
            index,
            name: shot.name,
            duration: shot.duration,
            startTime,
            startFrame,
            frameCount,
            transition: shot.transition,
            transitionDuration: shot.transitionDuration,
            camera: shot.camera,
        });
        startFrame += frameCount;
        startTime += shot.duration;
    });
    return segments;
}

export function totalShotDuration(shots: Scene3dShot[]): number {
    return shots.reduce((sum, shot) => sum + shot.duration, 0);
}

export interface XfadePlan {
    filter: string;
    outDuration: number;
    hasTransition: boolean;
}

/**
 * 构造 xfade 链。`inputs` 顺序即镜头顺序；无转场时返回 null（调用方走 concat）。
 * 转场归属：`shots[i].transition` 描述镜头 i 与镜头 i+1 之间的转场（最后一个镜头的转场被忽略）。
 * 混合链里的 cut 用 1 帧交叉近似硬切（xfade 不接受 duration=0）。
 */
export function buildXfadePlan(segments: ShotSegment[]): XfadePlan | null {
    if (segments.length < 2) return null;
    const overlaps = segments.slice(0, -1).map((segment) => (
        segment.transition === 'cut' || segment.transitionDuration <= 0 ? 0 : segment.transitionDuration
    ));
    if (!overlaps.some((overlap) => overlap > 0)) return null;

    let composed = segments[0].duration;
    let previous = '0:v';
    const parts: string[] = [];
    for (let index = 0; index < segments.length - 1; index += 1) {
        const current = segments[index];
        const next = segments[index + 1];
        const fps = current.duration > 0 ? current.frameCount / current.duration : 30;
        const overlap = overlaps[index] > 0 ? overlaps[index] : Math.min(1 / Math.max(1, fps), current.duration);
        const transitionName = current.transition === 'dissolve' ? 'dissolve' : 'fade';
        const offset = Math.max(0, composed - overlap);
        const label = `v${index}`;
        parts.push(`[${previous}][${index + 1}:v]xfade=transition=${transitionName}:duration=${overlap.toFixed(3)}:offset=${offset.toFixed(3)}[${label}]`);
        previous = label;
        composed = composed + next.duration - overlap;
    }
    return { filter: parts.join(';'), outDuration: composed, hasTransition: true };
}

/** 拼接（无转场）用的 concat filter。 */
export function buildConcatFilter(count: number): string {
    const inputs = Array.from({ length: count }, (_, index) => `[${index}:v]`).join('');
    return `${inputs}concat=n=${count}:v=1:a=0[vout]`;
}

function srtTime(seconds: number): string {
    const total = Math.max(0, seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = Math.floor(total % 60);
    const millis = Math.round((total - Math.floor(total)) * 1000);
    const pad = (value: number, size = 2) => String(value).padStart(size, '0');
    return `${pad(hours)}:${pad(minutes)}:${pad(secs)},${pad(millis, 3)}`;
}

/** 生成 SRT 字幕文件内容（始终产出，作为烧录失败时的兜底交付）。 */
export function buildSrt(subtitles: Scene3dSubtitle[]): string {
    return subtitles
        .map((subtitle, index) => `${index + 1}\n${srtTime(subtitle.start)} --> ${srtTime(subtitle.end)}\n${subtitle.text}\n`)
        .join('\n');
}

/** 均匀抽取关键帧时刻（含首帧、不含终点），用于缩略图与画面质检。 */
export function pickKeyframeTimes(duration: number, count: number): number[] {
    const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
    const safeCount = Math.max(1, Math.min(24, Math.floor(Number.isFinite(count) ? count : 1)));
    if (safeDuration <= 0) return [0];
    const times: number[] = [];
    for (let index = 0; index < safeCount; index += 1) {
        times.push((safeDuration * index) / safeCount);
    }
    return times;
}
