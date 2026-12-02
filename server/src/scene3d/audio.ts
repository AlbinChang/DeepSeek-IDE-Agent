/**
 * scene3d 音效合成：声明式 audio 配置 → 确定性 PCM → 16-bit WAV。
 *
 * 为什么不引第三方音频库（2026-12 调研）：
 * - `tone` 需要 AudioContext，Node 侧还要 `node-web-audio-api`（原生 Rust、解包 40MB+、要求 Node ≥22），
 *   与「离线可用、最小依赖」的定位冲突；
 * - `webm-muxer` 已废弃（迁移 mediabunny），且 Node 侧缺 WebCodecs 编码器，无法直接产出 Opus；
 * - APNG 无法承载音轨，MP4/WebM 本来就要 ffmpeg，音轨只需提供 PCM。
 *
 * 因此：音效与时间轴一样是场景的一部分（cue 可 diff、可校验、可复现），
 * 本模块只用纯 TS 合成 PCM 并封 WAV；MP4(AAC)/WebM(Opus) 复用已有的 ffmpeg 通道。
 *
 * 确定性：白噪声使用固定种子的 mulberry32，同一配置必然得到同一份音频字节。
 */

export const SCENE3D_AUDIO_WAVES = ['sine', 'square', 'triangle', 'saw'] as const;
export const SCENE3D_AUDIO_FILTERS = ['lowpass', 'highpass', 'bandpass'] as const;
export const SCENE3D_AUDIO_SOUNDS = [
    'click', 'tick', 'pop', 'beep', 'boop', 'whoosh', 'swoosh',
    'chime', 'success', 'error', 'impact', 'riser', 'tone',
] as const;
export const SCENE3D_AUDIO_BEDS = ['hum', 'pad', 'noise'] as const;
export const SCENE3D_MAX_AUDIO_CUES = 256;
export const SCENE3D_DEFAULT_SAMPLE_RATE = 44100;
/** 自动配乐最多生成多少个 cue，避免长动画被提示音淹没 */
const MAX_DERIVED_CUES = 64;
/** 自动配乐的最小 cue 间隔（秒） */
const DERIVED_CUE_GAP = 0.08;

export type Scene3dAudioWave = typeof SCENE3D_AUDIO_WAVES[number];
export type Scene3dAudioFilterType = typeof SCENE3D_AUDIO_FILTERS[number];
export type Scene3dAudioSound = typeof SCENE3D_AUDIO_SOUNDS[number];
export type Scene3dAudioBedSound = typeof SCENE3D_AUDIO_BEDS[number];

export interface Scene3dAudioFilterSpec {
    type?: Scene3dAudioFilterType;
    /** 起始截止频率（Hz） */
    freq?: number;
    /** 结束截止频率（Hz），省略表示不变 */
    toFreq?: number;
    /** 带通宽度因子，默认 1.4 */
    q?: number;
}

export interface Scene3dAudioCue {
    /** 场景时间轴上的起始秒 */
    at: number;
    sound: Scene3dAudioSound | string;
    /** 音量倍数，默认 1（0–2） */
    gain?: number;
    /** -1 左 … 0 中 … 1 右 */
    pan?: number;
    /** 频率倍数，默认 1（0.1–8） */
    pitch?: number;
    /** 覆盖预设时长（秒，0.01–10） */
    duration?: number;
    /** sound="tone" 时生效 */
    wave?: Scene3dAudioWave;
    freq?: number;
    toFreq?: number;
    attack?: number;
    decay?: number;
    release?: number;
    noise?: number;
    filter?: Scene3dAudioFilterSpec;
}

export interface Scene3dAudioBedSpec {
    sound?: Scene3dAudioBedSound;
    /** 背景音量，默认 0.06（0–1） */
    gain?: number;
}

export interface Scene3dAudioSpec {
    enabled?: boolean;
    /** 总音量，默认 1（0–2） */
    master?: number;
    sampleRate?: number;
    /** 峰值归一化到 -1dBFS，默认 false */
    normalize?: boolean;
    /** cues 为空时按时间轴自动生成音效，默认 false */
    auto?: boolean;
    /** 背景持续音；也可写成字符串 `"bed": "hum"` */
    bed?: Scene3dAudioBedSpec | Scene3dAudioBedSound | null;
    cues?: Scene3dAudioCue[];
}

export interface Scene3dAudioStats {
    duration: number;
    sampleRate: number;
    channels: number;
    /** 实际落在导出窗口内的 cue 数 */
    cues: number;
    /** cue 是否来自时间轴自动推导 */
    derived: boolean;
    peak: number;
    rms: number;
    peakDb: number;
    rmsDb: number;
    /** 削波采样数（|x| > 1） */
    clipped: number;
    bytes: number;
    silence: boolean;
}

export interface Scene3dAudioRenderResult {
    wav: Buffer;
    stats: Scene3dAudioStats;
    warnings: string[];
}

export interface Scene3dAudioRenderOptions {
    audio?: Scene3dAudioSpec | null;
    /** 完整场景，`audio.auto` 时用于推导 cue */
    spec?: Record<string, any>;
    /** 导出片段长度（秒） */
    duration: number;
    /** 片段起始时间（秒）；cue.at 是场景时间轴上的绝对秒 */
    offset?: number;
    sampleRate?: number;
    /** 无 cue 时强制按时间轴推导 */
    auto?: boolean;
}

interface Voice {
    wave: Scene3dAudioWave;
    freq: number;
    toFreq: number;
    duration: number;
    attack: number;
    decay: number;
    release: number;
    noise: number;
    filterType?: Scene3dAudioFilterType;
    filterFreq: number;
    filterToFreq: number;
    filterQ: number;
    gain: number;
}

function clamp(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

function finiteOr(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 固定种子 PRNG：噪声必须可复现，否则同一个场景两次导出音频不同 */
function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function createVoice(partial: Partial<Voice> & { freq: number }): Voice {
    return {
        wave: partial.wave ?? 'sine',
        freq: Math.max(20, partial.freq),
        toFreq: Math.max(20, partial.toFreq ?? partial.freq),
        duration: Math.max(0.005, partial.duration ?? 0.2),
        attack: Math.max(0, partial.attack ?? 0.004),
        decay: Math.max(0.001, partial.decay ?? 0.08),
        release: Math.max(0, partial.release ?? 0.01),
        noise: clamp(partial.noise ?? 0, 0, 1),
        ...(partial.filterType ? { filterType: partial.filterType } : {}),
        filterFreq: Math.max(20, partial.filterFreq ?? 1200),
        filterToFreq: Math.max(20, partial.filterToFreq ?? partial.filterFreq ?? 1200),
        filterQ: Math.max(0.2, partial.filterQ ?? 1.4),
        gain: clamp(partial.gain ?? 1, 0, 4),
    };
}

interface ScheduledVoice {
    voice: Voice;
    /** 相对 cue 起点的延迟（秒） */
    delay: number;
}

/** 预设音效 → 一个或多个声部 */
function presetVoices(sound: string): { voices: ScheduledVoice[]; total: number } {
    switch (sound) {
        case 'click':
            return { total: 0.06, voices: [{ delay: 0, voice: createVoice({ wave: 'triangle', freq: 1900, toFreq: 700, duration: 0.06, attack: 0.002, decay: 0.014, release: 0.01, noise: 0.35, filterType: 'highpass', filterFreq: 1200, gain: 0.9 }) }] };
        case 'tick':
            return { total: 0.035, voices: [{ delay: 0, voice: createVoice({ wave: 'sine', freq: 2600, duration: 0.035, attack: 0.001, decay: 0.009, release: 0.004, noise: 0.1, gain: 0.8 }) }] };
        case 'pop':
            return { total: 0.15, voices: [{ delay: 0, voice: createVoice({ wave: 'sine', freq: 780, toFreq: 170, duration: 0.15, attack: 0.002, decay: 0.045, release: 0.02, noise: 0.05, gain: 1 }) }] };
        case 'beep':
            return { total: 0.16, voices: [{ delay: 0, voice: createVoice({ wave: 'square', freq: 880, duration: 0.16, attack: 0.004, decay: 0.12, release: 0.03, gain: 0.42 }) }] };
        case 'boop':
            return { total: 0.19, voices: [{ delay: 0, voice: createVoice({ wave: 'sine', freq: 200, toFreq: 330, duration: 0.19, attack: 0.006, decay: 0.08, release: 0.03, gain: 0.9 }) }] };
        case 'whoosh':
            return { total: 0.6, voices: [{ delay: 0, voice: createVoice({ wave: 'sine', freq: 110, toFreq: 80, duration: 0.6, attack: 0.08, decay: 0.28, release: 0.08, noise: 0.92, filterType: 'bandpass', filterFreq: 520, filterToFreq: 3200, filterQ: 1.6, gain: 0.75 }) }] };
        case 'swoosh':
            return { total: 0.42, voices: [{ delay: 0, voice: createVoice({ wave: 'sine', freq: 140, toFreq: 90, duration: 0.42, attack: 0.02, decay: 0.16, release: 0.06, noise: 1, filterType: 'lowpass', filterFreq: 5200, filterToFreq: 420, gain: 0.8 }) }] };
        case 'chime':
            return {
                total: 1.1,
                voices: [
                    { delay: 0, voice: createVoice({ wave: 'sine', freq: 880, duration: 1.1, attack: 0.004, decay: 0.34, release: 0.08, gain: 0.5 }) },
                    { delay: 0, voice: createVoice({ wave: 'sine', freq: 1769, duration: 0.8, attack: 0.003, decay: 0.22, release: 0.06, gain: 0.2 }) },
                    { delay: 0, voice: createVoice({ wave: 'sine', freq: 2620, duration: 0.55, attack: 0.002, decay: 0.15, release: 0.05, gain: 0.12 }) },
                    { delay: 0, voice: createVoice({ wave: 'sine', freq: 3696, duration: 0.4, attack: 0.002, decay: 0.1, release: 0.04, gain: 0.07 }) },
                ],
            };
        case 'success':
            return {
                total: 0.52,
                voices: [523.25, 659.25, 783.99].map((freq, index) => ({
                    delay: index * 0.085,
                    voice: createVoice({ wave: 'sine', freq, duration: 0.3, attack: 0.004, decay: 0.14, release: 0.06, gain: 0.55 }),
                })),
            };
        case 'error':
            return {
                total: 0.4,
                voices: [
                    { delay: 0, voice: createVoice({ wave: 'square', freq: 311, duration: 0.15, attack: 0.004, decay: 0.1, release: 0.03, gain: 0.4 }) },
                    { delay: 0.17, voice: createVoice({ wave: 'square', freq: 233, duration: 0.22, attack: 0.004, decay: 0.14, release: 0.04, gain: 0.4 }) },
                ],
            };
        case 'impact':
            return { total: 0.45, voices: [{ delay: 0, voice: createVoice({ wave: 'sine', freq: 110, toFreq: 38, duration: 0.45, attack: 0.002, decay: 0.13, release: 0.08, noise: 0.35, filterType: 'lowpass', filterFreq: 700, filterToFreq: 300, gain: 1.1 }) }] };
        case 'riser':
            return { total: 1.1, voices: [{ delay: 0, voice: createVoice({ wave: 'sine', freq: 170, toFreq: 1500, duration: 1.1, attack: 0.22, decay: 0.8, release: 0.12, noise: 0.2, filterType: 'bandpass', filterFreq: 600, filterToFreq: 2600, gain: 0.6 }) }] };
        default:
            return { total: 0.2, voices: [{ delay: 0, voice: createVoice({ freq: 660, duration: 0.2, gain: 0.6 }) }] };
    }
}

/** sound="tone" 的自定义音色 */
function toneVoices(cue: Scene3dAudioCue): { voices: ScheduledVoice[]; total: number } {
    const duration = clamp(finiteOr(cue.duration, 0.4), 0.01, 10);
    const filter = cue.filter && typeof cue.filter === 'object' ? cue.filter : undefined;
    const wave = (SCENE3D_AUDIO_WAVES as readonly string[]).includes(String(cue.wave))
        ? String(cue.wave) as Scene3dAudioWave
        : 'sine';
    const voice = createVoice({
        wave,
        freq: clamp(finiteOr(cue.freq, 440), 20, 20000),
        toFreq: clamp(finiteOr(cue.toFreq, finiteOr(cue.freq, 440)), 20, 20000),
        duration,
        attack: clamp(finiteOr(cue.attack, 0.01), 0, 10),
        decay: clamp(finiteOr(cue.decay, Math.max(0.05, duration / 3)), 0.001, 10),
        release: clamp(finiteOr(cue.release, Math.min(0.08, duration / 4)), 0, 10),
        noise: clamp(finiteOr(cue.noise, 0), 0, 1),
        filterType: filter && (SCENE3D_AUDIO_FILTERS as readonly string[]).includes(String(filter.type))
            ? String(filter.type) as Scene3dAudioFilterType
            : undefined,
        filterFreq: clamp(finiteOr(filter?.freq, 1200), 20, 20000),
        filterToFreq: clamp(finiteOr(filter?.toFreq, finiteOr(filter?.freq, 1200)), 20, 20000),
        filterQ: clamp(finiteOr(filter?.q, 1.4), 0.2, 12),
        gain: 1,
    });
    return { total: duration, voices: [{ delay: 0, voice }] };
}

function envelope(t: number, duration: number, attack: number, decay: number, release: number): number {
    if (t < 0 || t > duration) return 0;
    let value: number;
    if (attack > 0 && t < attack) value = t / attack;
    else value = Math.exp(-(t - attack) / Math.max(decay, 1e-4));
    if (release > 0 && t > duration - release) {
        value *= clamp((duration - t) / release, 0, 1);
    }
    // 起音过短时补一个 1ms 淡入，避免爆音
    if (t < 0.001) value *= t / 0.001;
    return value;
}

function filterSample(
    x: number,
    type: Scene3dAudioFilterType,
    cutoff: number,
    q: number,
    sampleRate: number,
    state: { low: number; high: number },
): number {
    const nyquist = sampleRate / 2 - 100;
    const safeCutoff = clamp(cutoff, 20, nyquist);
    if (type === 'lowpass') {
        const alpha = 1 - Math.exp((-2 * Math.PI * safeCutoff) / sampleRate);
        state.low += alpha * (x - state.low);
        return state.low;
    }
    if (type === 'highpass') {
        const alpha = 1 - Math.exp((-2 * Math.PI * safeCutoff) / sampleRate);
        state.low += alpha * (x - state.low);
        return x - state.low;
    }
    const width = Math.max(0.2, q);
    const highCutoff = clamp(safeCutoff / width, 20, nyquist);
    const lowCutoff = clamp(safeCutoff * width, 20, nyquist);
    const alphaHigh = 1 - Math.exp((-2 * Math.PI * highCutoff) / sampleRate);
    state.high += alphaHigh * (x - state.high);
    const highPassed = x - state.high;
    const alphaLow = 1 - Math.exp((-2 * Math.PI * lowCutoff) / sampleRate);
    state.low += alphaLow * (highPassed - state.low);
    return state.low;
}

function renderVoice(
    left: Float32Array,
    right: Float32Array,
    sampleRate: number,
    startSample: number,
    voice: Voice,
    gain: number,
    pan: number,
    seed: number,
): void {
    const total = Math.max(1, Math.round(voice.duration * sampleRate));
    const start = Math.max(0, startSample);
    const end = Math.min(left.length, startSample + total);
    if (end <= start) return;

    const angle = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
    const gainLeft = Math.cos(angle) * gain;
    const gainRight = Math.sin(angle) * gain;
    const random = mulberry32(seed);
    const filterState = { low: 0, high: 0 };
    let phase = 0;

    for (let sample = start; sample < end; sample += 1) {
        const local = sample - startSample;
        const t = local / sampleRate;
        const progress = total > 1 ? local / (total - 1) : 0;
        const freq = voice.freq * Math.pow(voice.toFreq / voice.freq, progress);
        phase += freq / sampleRate;
        if (phase >= 1) phase -= Math.floor(phase);

        let osc: number;
        switch (voice.wave) {
            case 'square':
                osc = phase < 0.5 ? 1 : -1;
                break;
            case 'triangle':
                osc = 4 * Math.abs(phase - 0.5) - 1;
                break;
            case 'saw':
                osc = 2 * phase - 1;
                break;
            default:
                osc = Math.sin(2 * Math.PI * phase);
        }

        let value = osc;
        if (voice.noise > 0) {
            value = value * (1 - voice.noise) + (random() * 2 - 1) * voice.noise;
        }
        if (voice.filterType) {
            const cutoff = voice.filterFreq * Math.pow(voice.filterToFreq / voice.filterFreq, progress);
            value = filterSample(value, voice.filterType, cutoff, voice.filterQ, sampleRate, filterState);
        }

        const sampleValue = value * envelope(t, voice.duration, voice.attack, voice.decay, voice.release) * voice.gain;
        left[sample] += sampleValue * gainLeft;
        right[sample] += sampleValue * gainRight;
    }
}

function renderBed(
    left: Float32Array,
    right: Float32Array,
    sampleRate: number,
    sound: Scene3dAudioBedSound,
    gain: number,
    seed: number,
): void {
    const frames = left.length;
    if (frames === 0) return;
    const random = mulberry32(seed);
    let brown = 0;
    for (let sample = 0; sample < frames; sample += 1) {
        const t = sample / sampleRate;
        let value: number;
        if (sound === 'pad') {
            const tremolo = 0.82 + 0.18 * Math.sin(2 * Math.PI * 0.21 * t);
            value = (
                Math.sin(2 * Math.PI * 220 * t)
                + 0.8 * Math.sin(2 * Math.PI * 277.18 * t + 0.6)
                + 0.7 * Math.sin(2 * Math.PI * 329.63 * t + 1.2)
            ) * 0.22 * tremolo;
        } else if (sound === 'noise') {
            brown = brown * 0.985 + (random() * 2 - 1) * 0.15;
            value = brown * 0.5;
        } else {
            const lfo = 0.85 + 0.15 * Math.sin(2 * Math.PI * 0.17 * t);
            value = (
                Math.sin(2 * Math.PI * 55 * t)
                + 0.35 * Math.sin(2 * Math.PI * 110 * t)
                + 0.12 * Math.sin(2 * Math.PI * 165 * t)
            ) * 0.24 * lfo;
        }
        left[sample] += value * gain;
        right[sample] += value * gain;
    }
}

/**
 * 按时间轴推导音效：文字/颜色切换打点，位移落点给一声 whoosh。
 * 只生成节奏提示，不替代人工 cue；超过 64 个或间隔过近的会被丢弃。
 */
export function deriveScene3dAudioCues(spec: Record<string, any>): Scene3dAudioCue[] {
    const tracks = Array.isArray(spec?.animation?.tracks) ? spec.animation.tracks : [];
    const events: Array<{ at: number; sound: Scene3dAudioSound; gain: number }> = [];

    const push = (at: unknown, sound: Scene3dAudioSound, gain: number) => {
        const time = Number(at);
        if (Number.isFinite(time) && time >= 0) events.push({ at: time, sound, gain });
    };

    for (const track of tracks) {
        if (!track || typeof track !== 'object') continue;
        const keys = Array.isArray(track.keys) ? track.keys : [];
        if (keys.length < 2) continue;
        const base = String(track.property ?? '').split('.')[0];
        if (base === 'text') {
            for (const key of keys.slice(1)) push(Array.isArray(key) ? key[0] : undefined, 'tick', 0.4);
        } else if (base === 'color' || base === 'emissive') {
            for (const key of keys.slice(1)) push(Array.isArray(key) ? key[0] : undefined, 'pop', 0.5);
        } else if (base === 'opacity' || base === 'emissiveIntensity') {
            for (const key of keys.slice(1)) push(Array.isArray(key) ? key[0] : undefined, 'tick', 0.25);
        } else if (base === 'position' || base === 'rotation' || base === 'scale') {
            // 位移只取落点：每根柱子都补一声会盖过正文
            const last = keys[keys.length - 1];
            push(Array.isArray(last) ? last[0] : undefined, 'whoosh', 0.5);
        }
    }

    events.sort((a, b) => a.at - b.at);
    const cues: Scene3dAudioCue[] = [];
    let previous = -Infinity;
    for (const event of events) {
        if (event.at - previous < DERIVED_CUE_GAP) continue;
        cues.push({ at: Math.round(event.at * 1000) / 1000, sound: event.sound, gain: event.gain });
        previous = event.at;
        if (cues.length >= MAX_DERIVED_CUES) break;
    }
    return cues;
}

function measure(channels: Float32Array[]): { peak: number; rms: number; clipped: number } {
    let peak = 0;
    let clipped = 0;
    let sumSquares = 0;
    let count = 0;
    for (const channel of channels) {
        for (let index = 0; index < channel.length; index += 1) {
            const value = channel[index];
            const magnitude = Math.abs(value);
            if (magnitude > peak) peak = magnitude;
            if (magnitude > 1) clipped += 1;
            sumSquares += value * value;
            count += 1;
        }
    }
    return { peak, rms: count > 0 ? Math.sqrt(sumSquares / count) : 0, clipped };
}

function toDb(value: number): number {
    return 20 * Math.log10(Math.max(value, 1e-6));
}

/** 16-bit PCM 立体声 WAV（44 字节头 + 交错采样） */
export function encodeScene3dWav(left: Float32Array, right: Float32Array, sampleRate: number): Buffer {
    const frames = Math.min(left.length, right.length);
    const dataBytes = frames * 4;
    const buffer = Buffer.alloc(44 + dataBytes);
    buffer.write('RIFF', 0, 'ascii');
    buffer.writeUInt32LE(36 + dataBytes, 4);
    buffer.write('WAVE', 8, 'ascii');
    buffer.write('fmt ', 12, 'ascii');
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20); // PCM
    buffer.writeUInt16LE(2, 22); // stereo
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * 4, 28);
    buffer.writeUInt16LE(4, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36, 'ascii');
    buffer.writeUInt32LE(dataBytes, 40);
    let offset = 44;
    for (let index = 0; index < frames; index += 1) {
        buffer.writeInt16LE(Math.round(clamp(left[index], -1, 1) * 32767), offset);
        buffer.writeInt16LE(Math.round(clamp(right[index], -1, 1) * 32767), offset + 2);
        offset += 4;
    }
    return buffer;
}

function resolveBed(audio: Scene3dAudioSpec | null): { sound: Scene3dAudioBedSound; gain: number } | null {
    const raw = audio?.bed;
    if (!raw) return null;
    if (typeof raw === 'string') {
        return (SCENE3D_AUDIO_BEDS as readonly string[]).includes(raw) ? { sound: raw as Scene3dAudioBedSound, gain: 0.06 } : null;
    }
    if (typeof raw !== 'object') return null;
    const sound = String(raw.sound ?? 'hum');
    if (!(SCENE3D_AUDIO_BEDS as readonly string[]).includes(sound)) return null;
    return { sound: sound as Scene3dAudioBedSound, gain: clamp(finiteOr(raw.gain, 0.06), 0, 1) };
}

/**
 * 渲染音轨：cue 按场景时间轴绝对秒定位，再裁到 [offset, offset+duration] 窗口。
 * 返回 WAV 与统计（峰值/RMS/削波），供 Agent 判断「是不是真的出声了」。
 */
export function renderScene3dAudio(options: Scene3dAudioRenderOptions): Scene3dAudioRenderResult {
    const audio = options.audio ?? null;
    const warnings: string[] = [];
    const sampleRate = Math.round(clamp(finiteOr(options.sampleRate, finiteOr(audio?.sampleRate, SCENE3D_DEFAULT_SAMPLE_RATE)), 8000, 96000));
    const offset = clamp(finiteOr(options.offset, 0), 0, 600);
    const duration = clamp(finiteOr(options.duration, 1), 0.05, 600);
    const frames = Math.max(1, Math.round(duration * sampleRate));
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    const master = clamp(finiteOr(audio?.master, 1), 0, 2);

    let cues = Array.isArray(audio?.cues) ? audio!.cues! : [];
    let derived = false;
    if (cues.length === 0 && (options.auto === true || audio?.auto === true)) {
        cues = deriveScene3dAudioCues(options.spec ?? {});
        derived = cues.length > 0;
    }

    let renderedCues = 0;
    const skipped: number[] = [];
    cues.slice(0, SCENE3D_MAX_AUDIO_CUES).forEach((cue, index) => {
        if (!cue || typeof cue !== 'object') return;
        const at = Number(cue.at);
        if (!Number.isFinite(at)) return;
        const localAt = at - offset;
        if (localAt < 0 || localAt >= duration) {
            skipped.push(at);
            return;
        }
        const sound = String(cue.sound ?? 'pop');
        const preset = sound === 'tone' ? toneVoices(cue) : presetVoices(sound);
        const scale = typeof cue.duration === 'number' && Number.isFinite(cue.duration)
            ? clamp(cue.duration / Math.max(preset.total, 1e-3), 0.05, 20)
            : 1;
        const pitch = clamp(finiteOr(cue.pitch, 1), 0.1, 8);
        const gain = clamp(finiteOr(cue.gain, 1), 0, 4) * master;
        const pan = clamp(finiteOr(cue.pan, 0), -1, 1);
        const seedBase = 0x9e3779b9 ^ Math.round(at * 1000) ^ (index * 0x85ebca6b);
        for (const scheduled of preset.voices) {
            const voice = { ...scheduled.voice, freq: scheduled.voice.freq * pitch, toFreq: scheduled.voice.toFreq * pitch };
            if (scale !== 1) {
                voice.duration *= scale;
                voice.attack *= scale;
                voice.decay *= scale;
                voice.release *= scale;
            }
            const startSample = Math.round((localAt + scheduled.delay * scale) * sampleRate);
            renderVoice(left, right, sampleRate, startSample, voice, gain, pan, seedBase ^ Math.round(scheduled.delay * 1000));
        }
        renderedCues += 1;
    });

    if (skipped.length > 0) {
        warnings.push(`${skipped.length} 个 cue 不在 ${offset.toFixed(2)}–${(offset + duration).toFixed(2)}s 导出窗口内，已跳过`);
    }
    if (derived) {
        warnings.push(`音效由时间轴自动推导（${renderedCues} 个 cue）；需要更精确的节奏请显式写 audio.cues`);
    }

    const bed = resolveBed(audio);
    if (bed) renderBed(left, right, sampleRate, bed.sound, bed.gain * master, 0x51ed270b);

    // 整段 8ms 淡入淡出：裁切窗口边缘或长尾音被截断时不爆音
    const fadeFrames = Math.min(Math.round(0.008 * sampleRate), Math.floor(frames / 2));
    for (let index = 0; index < fadeFrames; index += 1) {
        const factor = index / fadeFrames;
        left[index] *= factor;
        right[index] *= factor;
        left[frames - 1 - index] *= factor;
        right[frames - 1 - index] *= factor;
    }

    let { peak, rms, clipped } = measure([left, right]);
    if (audio?.normalize === true && peak > 0) {
        const factor = 0.891 / peak;
        for (let index = 0; index < frames; index += 1) {
            left[index] *= factor;
            right[index] *= factor;
        }
        ({ peak, rms, clipped } = measure([left, right]));
    }
    if (clipped > 0) {
        warnings.push(`音轨削波 ${clipped} 个采样：调低 audio.master 或 cue.gain，或设 audio.normalize=true`);
    }
    if (renderedCues === 0 && !bed) {
        warnings.push('音轨为静音：没有 cue 落在导出窗口内，也没有 bed');
    }

    const wav = encodeScene3dWav(left, right, sampleRate);
    return {
        wav,
        warnings,
        stats: {
            duration,
            sampleRate,
            channels: 2,
            cues: renderedCues,
            derived,
            peak,
            rms,
            peakDb: toDb(peak),
            rmsDb: toDb(rms),
            clipped,
            bytes: wav.length,
            silence: peak < 1e-4,
        },
    };
}

/** 紧凑一行统计，直接进工具返回值 */
export function formatScene3dAudioStats(stats: Scene3dAudioStats): string {
    const derived = stats.derived ? '(auto)' : '';
    return `${stats.duration.toFixed(2)}s ${stats.sampleRate}Hz ${stats.channels}ch cues=${stats.cues}${derived} `
        + `peak=${stats.peakDb.toFixed(1)}dBFS rms=${stats.rmsDb.toFixed(1)}dBFS clip=${stats.clipped}`;
}
