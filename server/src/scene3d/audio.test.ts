import { describe, expect, it } from 'vitest';
import { deriveScene3dAudioCues, encodeScene3dWav, formatScene3dAudioStats, renderScene3dAudio, type Scene3dAudioSpec, } from './audio.js';
function channelPeak(wav: Buffer, channel: 0 | 1): number { let peak = 0;
    for (let offset = 44 + channel * 2; offset + 1 < wav.length; offset += 4) {
        peak = Math.max(peak, Math.abs(wav.readInt16LE(offset)) / 32767);
    }
    return peak;
}
function channelSamples(wav: Buffer, channel: 0 | 1): Float64Array { const frames = (wav.length - 44) / 4;
    const samples = new Float64Array(frames);
    for (let index = 0; index < frames; index += 1)
        samples[index] = wav.readInt16LE(44 + index * 4 + channel * 2) / 32767;
    return samples;
}
/** 单频能量（加汉宁窗），用于验证配乐确实按和弦进行切换 */
function toneEnergy(samples: Float64Array, sampleRate: number, fromSec: number, toSec: number, frequency: number): number {
    const start = Math.max(0, Math.floor(fromSec * sampleRate));
    const end = Math.min(samples.length, Math.floor(toSec * sampleRate));
    let real = 0;
    let imaginary = 0;
    for (let index = start; index < end; index += 1) { const progress = (index - start) / Math.max(1, end - start - 1);
        const window = 0.5 - 0.5 * Math.cos(2 * Math.PI * progress);
        const value = samples[index] * window;
        const angle = (2 * Math.PI * frequency * index) / sampleRate;
        real += value * Math.cos(angle);
        imaginary -= value * Math.sin(angle);
    }
    return real * real + imaginary * imaginary;
}
function readWavHeader(wav: Buffer) { return { riff: wav.toString('ascii', 0, 4), wave: wav.toString('ascii', 8, 12),
        format: wav.readUInt16LE(20), channels: wav.readUInt16LE(22), sampleRate: wav.readUInt32LE(24),
        byteRate: wav.readUInt32LE(28), blockAlign: wav.readUInt16LE(32), bits: wav.readUInt16LE(34),
        dataBytes: wav.readUInt32LE(40), };
}
const POP = (at: number, extra: Record<string, unknown> = {}) => ({ at, sound: 'pop', ...extra });
describe('scene3d 音效合成', () => { it('WAV 头与 16-bit 交错采样正确', () => { const left = Float32Array.from([0.5, -0.25]);
        const right = Float32Array.from([-0.5, 0.25]);
        const wav = encodeScene3dWav(left, right, 44100);
        const header = readWavHeader(wav);
        expect(header).toMatchObject({ riff: 'RIFF', wave: 'WAVE', format: 1, channels: 2, sampleRate: 44100,
            byteRate: 44100 * 4, blockAlign: 4, bits: 16, dataBytes: 8, });
        expect(wav.length).toBe(44 + 8);
        expect(wav.readInt16LE(44)).toBe(Math.round(0.5 * 32767));
        expect(wav.readInt16LE(46)).toBe(Math.round(-0.5 * 32767));
        expect(wav.readUInt32LE(4)).toBe(36 + 8);
    });
    it('cue 在设定时间出声，其余时间静音', () => { const audio: Scene3dAudioSpec = { cues: [POP(0.5)] };
        const result = renderScene3dAudio({ audio, duration: 1 });
        expect(result.stats.cues).toBe(1);
        expect(result.stats.silence).toBe(false);
        expect(result.stats.peak).toBeGreaterThan(0.1);
        expect(result.stats.duration).toBe(1);
        expect(result.stats.sampleRate).toBe(44100);
        expect(channelPeak(result.wav, 0)).toBeGreaterThan(0.1);
        // 0.5s 之前应当是数字静音
        expect(result.wav.readInt16LE(44 + Math.round(0.05 * 44100) * 4)).toBe(0);
    });
    it('同一配置两次渲染字节完全一致（确定性噪声）', () => { const audio: Scene3dAudioSpec = {
            cues: [{ at: 0.2, sound: 'whoosh' }, { at: 0.6, sound: 'chime', pan: 0.4 }],
            bed: { sound: 'noise', gain: 0.05 }, };
        const first = renderScene3dAudio({ audio, duration: 1.2 });
        const second = renderScene3dAudio({ audio, duration: 1.2 });
        expect(first.wav.equals(second.wav)).toBe(true);
        expect(first.stats.peak).toBe(second.stats.peak);
    });
    it('pan 控制左右声道能量', () => {
        const left = renderScene3dAudio({ audio: { cues: [POP(0.2, { pan: -1 })] }, duration: 0.6 });
        const right = renderScene3dAudio({ audio: { cues: [POP(0.2, { pan: 1 })] }, duration: 0.6 });
        expect(channelPeak(left.wav, 0)).toBeGreaterThan(0.2);
        expect(channelPeak(left.wav, 1)).toBeLessThan(0.001);
        expect(channelPeak(right.wav, 1)).toBeGreaterThan(0.2);
        expect(channelPeak(right.wav, 0)).toBeLessThan(0.001);
    });
    it('窗口外的 cue 被跳过并给出提示', () => { const audio: Scene3dAudioSpec = { cues: [POP(0.2), POP(4.5)] };
        const result = renderScene3dAudio({ audio, duration: 1, offset: 4 });
        expect(result.stats.cues).toBe(1);
        expect(result.warnings.some((warning) => warning.includes('导出窗口'))).toBe(true);
    });
    it('自动推导：文字切换打点、颜色变化 pop、位移落点 whoosh', () => { const cues = deriveScene3dAudioCues({ animation: { duration: 4,
                tracks: [{ target: 'caption', property: 'text', keys: [[0, 'Step 1'], [1, 'Step 2'], [2, 'Step 3']] },
                    { target: 'arr[0]', property: 'color', keys: [[0, '#3b82f6'], [0.5, '#f59e0b']] },
                    { target: 'arr[1]', property: 'position.x', keys: [[0, 0], [3, 1.5]] },], }, });
        expect(cues.map((cue) => [cue.at, cue.sound])).toEqual([[0.5, 'pop'], [1, 'tick'], [2, 'tick'], [3, 'whoosh'],
        ]);
        const rendered = renderScene3dAudio({ audio: { auto: true },
            spec: { animation: { duration: 4, tracks: [{ target: 'caption', property: 'text', keys: [[0, 'A'], [1, 'B']] }] } },
            duration: 2, });
        expect(rendered.stats.derived).toBe(true);
        expect(rendered.stats.cues).toBe(1);
        expect(rendered.stats.silence).toBe(false);
    });
    it('背景 bed 单独也能出声', () => { const result = renderScene3dAudio({ audio: { bed: 'hum' }, duration: 1 });
        expect(result.stats.silence).toBe(false);
        expect(result.stats.cues).toBe(0);
        expect(channelPeak(result.wav, 0)).toBeGreaterThan(0.001);
    });
    it('默认 bed 使用 music：立体声、无削波，并按和弦进行换根音', () => {
        const implicit = renderScene3dAudio({ audio: { bed: {} }, duration: 1.5 });
        const explicit = renderScene3dAudio({ audio: { bed: 'music' }, duration: 1.5 });
        expect(implicit.wav.equals(explicit.wav)).toBe(true);
        const rendered = renderScene3dAudio({ audio: { bed: { sound: 'music', gain: 1 } }, duration: 8 });
        expect(rendered.stats.silence).toBe(false);
        expect(rendered.stats.clipped).toBe(0);
        expect(rendered.stats.peak).toBeLessThan(0.95);
        expect(rendered.stats.rms).toBeGreaterThan(0.05);
        const left = channelSamples(rendered.wav, 0);
        const right = channelSamples(rendered.wav, 1);
        let midEnergy = 0;
        let sideEnergy = 0;
        for (let index = 0; index < left.length; index += 1) { const mid = (left[index] + right[index]) / 2;
            const side = (left[index] - right[index]) / 2;
            midEnergy += mid * mid;
            sideEnergy += side * side;
        }
        // 旧版是左右完全相同、三正弦 A 大三和弦长音（side=0、无和声进行）
        expect(Math.sqrt(sideEnergy / Math.max(midEnergy, 1e-9))).toBeGreaterThan(0.08);
        const d2 = 73.42; // D2：第 1 个和弦 Dmaj9 的根音
        const b2 = 123.47; // B2：第 2 个和弦 Bm7 的根音
        const firstChord = [0.2, 3.5] as const;
        const secondChord = [4.8, 7.6] as const;
        const firstD = toneEnergy(left, 44100, firstChord[0], firstChord[1], d2);
        const firstB = toneEnergy(left, 44100, firstChord[0], firstChord[1], b2);
        const secondD = toneEnergy(left, 44100, secondChord[0], secondChord[1], d2);
        const secondB = toneEnergy(left, 44100, secondChord[0], secondChord[1], b2);
        expect(firstD).toBeGreaterThan(firstB * 20);
        expect(secondB).toBeGreaterThan(secondD * 20);
    });
    it('bed: pad 为无钟琴的纯和弦铺底，立体声且不削波', () => {
        const result = renderScene3dAudio({ audio: { bed: { sound: 'pad', gain: 1 } }, duration: 2 });
        expect(result.stats.silence).toBe(false);
        expect(result.stats.clipped).toBe(0);
        expect(result.stats.peak).toBeLessThan(0.95);
        const left = channelSamples(result.wav, 0);
        const right = channelSamples(result.wav, 1);
        let difference = 0;
        for (let index = 0; index < left.length; index += 1)
            difference += Math.abs(left[index] - right[index]);
        expect(difference).toBeGreaterThan(0);
    });
    it('bed 按场景绝对时间切片：offset 不同不会重播同一段开场', () => {
        const first = renderScene3dAudio({ audio: { bed: 'music' }, duration: 2, offset: 0 });
        const later = renderScene3dAudio({ audio: { bed: 'music' }, duration: 2, offset: 8 });
        expect(first.stats.silence).toBe(false);
        expect(later.stats.silence).toBe(false);
        expect(first.wav.equals(later.wav)).toBe(false);
    });
    it('noise 与 hum 均为立体声环境音，默认音量不削波', () => {
        for (const sound of ['noise', 'hum'] as const) { const result = renderScene3dAudio({ audio: { bed: { sound, gain: 0.2 } }, duration: 1 });
            expect(result.stats.silence).toBe(false);
            expect(result.stats.clipped).toBe(0);
            const left = channelSamples(result.wav, 0);
            const right = channelSamples(result.wav, 1);
            let difference = 0;
            for (let index = 0; index < left.length; index += 1)
                difference += Math.abs(left[index] - right[index]);
            expect(difference).toBeGreaterThan(0);
        }
    });
    it('削波时告警，normalize 后峰值受控', () => {
        const cues = Array.from({ length: 8 }, () => ({ at: 0.1, sound: 'impact', gain: 2 }));
        const loud = renderScene3dAudio({ audio: { cues, master: 2 }, duration: 1 });
        const normalized = renderScene3dAudio({ audio: { cues, master: 2, normalize: true }, duration: 1 });
        expect(loud.stats.clipped).toBeGreaterThan(0);
        expect(loud.warnings.some((warning) => warning.includes('削波'))).toBe(true);
        expect(normalized.stats.peak).toBeLessThanOrEqual(0.9);
    });
    it('sound="tone" 支持自定义扫频与波形', () => { const result = renderScene3dAudio({ audio: {
                cues: [{ at: 0, sound: 'tone', wave: 'saw', freq: 220, toFreq: 880, duration: 0.4, gain: 0.6 }], },
            duration: 0.5, });
        expect(result.stats.cues).toBe(1);
        expect(result.stats.peak).toBeGreaterThan(0.1);
    });
    it('统计行包含时长、cue 数与峰值', () => { const result = renderScene3dAudio({ audio: { cues: [POP(0.1)] }, duration: 0.5 });
        const line = formatScene3dAudioStats(result.stats);
        expect(line).toContain('0.50s 44100Hz 2ch');
        expect(line).toContain('cues=1');
        expect(line).toMatch(/peak=-?\d+\.\ddBFS/);
    });
    it('空配置返回静音与可操作提示', () => { const result = renderScene3dAudio({ audio: {}, duration: 1 });
        expect(result.stats.silence).toBe(true);
        expect(result.warnings.some((warning) => warning.includes('静音'))).toBe(true);
    });
});
