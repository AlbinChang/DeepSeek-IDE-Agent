import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderScene3dAnimation, renderScene3dPreview, renderScene3dVideo, resolveH264CodecCandidates, resolveScene3dVideoBitrate } from './previewRenderer.js';
const RUN_RENDER = process.env.RUN_3D_RENDER_TEST === '1';
/** 解码 8-bit 非隔行 RGB/RGBA PNG，用于比较截图像素而不是 PNG 编码字节（预览走 page.screenshot 是 RGB，动画走 toDataURL 是 RGBA）。 */
function decodePng(png: Buffer): { width: number;
    height: number;
    channels: number;
    data: Buffer;
} { let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idat: Buffer[] = [];
    while (pos + 12 <= png.length) { const length = png.readUInt32BE(pos);
        const type = png.toString('ascii', pos + 4, pos + 8);
        const chunk = png.subarray(pos + 8, pos + 8 + length);
        if (type === 'IHDR') { width = chunk.readUInt32BE(0);
            height = chunk.readUInt32BE(4);
            bitDepth = chunk[8];
            colorType = chunk[9];
        } else if (type === 'IDAT') { idat.push(chunk);
        }
        pos += 12 + length;
    }
    if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
        throw new Error(`测试仅支持 8-bit RGB/RGBA PNG，收到 depth=${bitDepth} color=${colorType}`);
    }
    const channels = colorType === 6 ? 4 : 3;
    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * channels;
    const out = Buffer.alloc(stride * height);
    const prev = Buffer.alloc(stride);
    for (let y = 0; y < height; y += 1) { const filter = raw[y * (stride + 1)];
        const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const cur = out.subarray(y * stride, (y + 1) * stride);
        for (let x = 0; x < stride; x += 1) { const a = x >= channels ? cur[x - channels] : 0;
            const b = prev[x];
            const c = x >= channels ? prev[x - channels] : 0;
            let value = row[x];
            if (filter === 1)
                value = (value + a) & 255; else if (filter === 2)
                value = (value + b) & 255; else if (filter === 3)
                value = (value + ((a + b) >> 1)) & 255; else if (filter === 4) { const p = a + b - c;
                const pa = Math.abs(p - a);
                const pb = Math.abs(p - b);
                const pc = Math.abs(p - c);
                value = (value + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
            }
            cur[x] = value;
        }
        cur.copy(prev);
    }
    return { width, height, channels, data: out };
}
function samePngPixels(left: Buffer, right: Buffer): boolean { const a = decodePng(left);
    const b = decodePng(right);
    if (a.width !== b.width || a.height !== b.height)
        return false;
    if (a.channels === b.channels)
        return a.data.equals(b.data);
    for (let i = 0, j = 0; i < a.data.length; i += a.channels, j += b.channels) {
        if (a.data[i] !== b.data[j] || a.data[i + 1] !== b.data[j + 1] || a.data[i + 2] !== b.data[j + 2])
            return false;
    }
    return true;
}
function buildTriangleGlb(): Buffer { const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]);
    const indices = new Uint16Array([0, 1, 2]);
    const bin = Buffer.alloc(44);
    Buffer.from(positions.buffer).copy(bin, 0);
    Buffer.from(indices.buffer).copy(bin, 36);
    const json = { asset: { version: '2.0', generator: 'vitest' }, scene: 0, scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], accessors: [
            { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] },
            { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }, ], bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
            { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 }, ], buffers: [{ byteLength: 42 }], };
    const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
    const jsonPadded = Buffer.concat([jsonBuffer, Buffer.alloc((4 - (jsonBuffer.length % 4)) % 4, 0x20)]);
    const total = 12 + 8 + jsonPadded.length + 8 + bin.length;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(total, 8);
    const jsonHeader = Buffer.alloc(8);
    jsonHeader.writeUInt32LE(jsonPadded.length, 0);
    jsonHeader.writeUInt32LE(0x4e4f534a, 4);
    const binHeader = Buffer.alloc(8);
    binHeader.writeUInt32LE(bin.length, 0);
    binHeader.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([header, jsonHeader, jsonPadded, binHeader, bin]);
}
describe('3D 无头渲染', () => { let workspaceRoot = '';
    beforeAll(async () => { workspaceRoot = await mkdtemp(path.join(tmpdir(), 'scene3d-render-'));
        await writeFile(path.join(workspaceRoot, 'triangle.glb'), buildTriangleGlb());
        await writeFile(path.join(workspaceRoot, 'red.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
    });
    afterAll(async () => { if (workspaceRoot)
            await rm(workspaceRoot, { recursive: true, force: true });
    });
    it.skipIf(!RUN_RENDER)('渲染内联场景并回报像素统计', async () => { const result = await renderScene3dPreview({ workspaceRoot,
            spec: { schema: 'scene3d/v1', background: '#0b0d12',
                objects: [{ type: 'box', size: [1, 1, 1], material: { color: '#4f9cff' } }], }, width: 320, height: 200,
        });
        expect(result.png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(result.stats.triangles).toBe(12);
        expect(result.pixelStats?.coverage ?? 0).toBeGreaterThan(0.01);
        expect(result.pixelStats?.meanLuma ?? 0).toBeGreaterThan(0);
        expect(result.width).toBe(320);
        expect(result.height).toBe(200);
    }, 120000);
    it.skipIf(!RUN_RENDER)('通过 GLTFLoader 渲染 .glb 模型', async () => { const result = await renderScene3dPreview({
            workspaceRoot, spec: { schema: 'scene3d/v1',
                objects: [{ type: 'model', src: 'triangle.glb', material: { color: '#ffb454', side: 'double' } }], },
            width: 240, height: 160, });
        expect(result.stats.triangles).toBe(1);
        expect(result.stats.meshes).toBe(1);
        expect(result.png.length).toBeGreaterThan(1000);
    }, 120000);
    it.skipIf(!RUN_RENDER)('加载 material.map 贴图（HTTP 资源路径）', async () => {
        await writeFile(path.join(workspaceRoot, 'red.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
        const result = await renderScene3dPreview({ workspaceRoot, spec: { schema: 'scene3d/v1', background: '#000000',
                render: { grid: false, environment: 'none', shadows: false },
                lights: [{ type: 'ambient', intensity: 3 }], objects: [{ type: 'box', size: [2, 2, 2],
                        material: { color: '#ffffff', map: 'red.png', metalness: 0, roughness: 1 }, }], }, width: 160,
            height: 160, });
        // 白色基底 * 红色贴图 → 红色；若贴图未加载会保持高亮白色
        expect(result.pixelStats).not.toBeNull();
        expect(result.pixelStats!.coverage).toBeGreaterThan(0.05);
        expect(result.pixelStats!.meanLuma).toBeLessThan(0.5);
    }, 120000);
    it.skipIf(!RUN_RENDER)('画面全黑时 coverage 接近 0（供 Agent 识别空场景）', async () => {
        const result = await renderScene3dPreview({ workspaceRoot, spec: { schema: 'scene3d/v1', background: '#000000',
                render: { grid: false, environment: 'none', shadows: false },
                lights: [{ type: 'ambient', intensity: 0.1 }],
                objects: [{ type: 'box', size: [1, 1, 1], material: { color: '#000000', metalness: 0, roughness: 1 } }],
            }, width: 200, height: 120, });
        expect(result.pixelStats).not.toBeNull();
        expect(result.pixelStats!.coverage).toBeLessThan(0.005);
    }, 120000);
    it.skipIf(!RUN_RENDER)('只有 animate 预设时也能按时间定格（无需 animation 块）', async () => { const spec = { schema: 'scene3d/v1',
            background: '#000000', render: { grid: false, environment: 'none', shadows: false },
            lights: [{ type: 'ambient', intensity: 3 }],
            camera: { position: [0, 1.5, 6], target: [0, 0.5, 0], fov: 45 }, objects: [{ type: 'box', name: 'spinner',
                    size: [1.4, 0.4, 0.4], position: [0, 0.5, 0],
                    material: { color: '#4f9cff', metalness: 0, roughness: 1 }, animate: { spin: 180 }, }], };
        const atZero = await renderScene3dPreview({ workspaceRoot, spec, width: 200, height: 150, time: 0 });
        const atHalf = await renderScene3dPreview({ workspaceRoot, spec, width: 200, height: 150, time: 0.25 });
        expect(atZero.stats.animation).toBeNull();
        expect(atZero.png.equals(atHalf.png)).toBe(false);
    }, 180000);
    it.skipIf(!RUN_RENDER)('动画导出的覆盖率预采样不会污染 t=0 文字（时间可逆）', async () => {
        // 复现 counting-sort 的结构：phase 的文本轨道首帧晚于 0，caption 在动画中途由长变短。
        // render_3d_animation 出帧前会先用 pixelStatsAt 在整段时间上采样（最后停在末尾），
        // 若 setTime 不能回到基准文字或文字贴图尺寸变化复用旧纹理，首帧会显示后续文字/残影。
        const spec = { schema: 'scene3d/v1', background: '#000000',
            render: { grid: false, environment: 'none', shadows: false },
            camera: { position: [0, 0, 6], target: [0, 0, 0], fov: 40 }, lights: [{ type: 'ambient', intensity: 3 }],
            objects: [
                { type: 'text', name: 'phase', text: '① 找最大值', size: 0.5, position: [0, 1.1, 0], color: '#ffffff' },
                { type: 'text', name: 'caption', text: '数组 [5, 2, 5, 1, 2, 3] · 先数，再写回', size: 0.5, position: [0, 0.2, 0], color: '#ffffff' },
            ], animation: { duration: 2, fps: 10, tracks: [
                    { target: 'phase', property: 'text', ease: 'step', keys: [[1.3, '① 找最大值'], [1.8, '✓ 排好了']] },
                    { target: 'caption', property: 'text', ease: 'step', keys: [[0, '数组 [5, 2, 5, 1, 2, 3] · 先数，再写回'], [1, '✓ 排好了']] },
                ], }, };
        const reference = await renderScene3dPreview({ workspaceRoot, spec, width: 240, height: 160, time: 0 });
        const frames: Buffer[] = [];
        await renderScene3dAnimation({ workspaceRoot, spec, width: 240, height: 160, fps: 10, from: 0, to: 2,
            frames: true, onFrame: ({ png }) => frames.push(png), });
        expect(frames.length).toBeGreaterThan(0);
        expect(samePngPixels(frames[0], reference.png)).toBe(true);
    }, 240000);
    it.skipIf(!RUN_RENDER)('时间轴：不同时刻画面不同，并可导出帧序列与 WebM', async () => { const spec = { schema: 'scene3d/v1',
            background: '#000000', render: { grid: false, environment: 'none', shadows: false },
            camera: { position: [0, 1.6, 7], target: [0, 1, 0], fov: 45 }, lights: [{ type: 'ambient', intensity: 3 }],
            objects: [{ type: 'bars', name: 'arr', values: [1, 2, 3], maxHeight: 2, labels: true,
                    material: { color: '#4f9cff', metalness: 0, roughness: 1 }, },
                { type: 'text', name: 'caption', text: 'Step 1', size: 0.5, position: [0, 3, 0], color: '#ffffff' },],
            animation: { duration: 2, fps: 10, tracks: [
                    { target: 'arr[0]', property: 'position.x', keys: [[0, -2], [2, 2]], ease: 'linear' },
                    { target: 'caption', property: 'text', keys: [[0, 'Step 1'], [1, 'Step 2']], ease: 'step' }, ], },
        };
        const first = await renderScene3dPreview({ workspaceRoot, spec, width: 240, height: 160, time: 0 });
        const second = await renderScene3dPreview({ workspaceRoot, spec, width: 240, height: 160, time: 1.8 });
        expect(first.stats.animation?.duration).toBe(2);
        expect(first.stats.animation?.tracks).toBe(2);
        // 柱子在 x 轴上移动，两个时间点的像素必须不同
        expect(first.png.equals(second.png)).toBe(false);
        const frames: Buffer[] = [];
        const result = await renderScene3dAnimation({ workspaceRoot, spec, width: 160, height: 120, fps: 5, from: 0,
            to: 1.6, frames: true, onFrame: ({ png }) => { frames.push(png);
            }, });
        expect(result.frameCount).toBe(8);
        expect(frames).toHaveLength(8);
        expect(frames[0].subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(frames[0].equals(frames[7])).toBe(false);
        expect(result.coverage?.mean ?? 0).toBeGreaterThan(0.01);
        expect(result.animation?.tracks).toBe(2);
    }, 240000);
    it.skipIf(!RUN_RENDER)('写实渲染：程序化 IBL + 物理天空 + PBR/物理材质 + 半球光阴影', async () => {
        const spec = { schema: 'scene3d/v1', background: '#0a1018',
            camera: { position: [0, 1.7, 6.5], target: [0, 0.6, 0], fov: 45 },
            render: { grid: false, shadows: true, shadowType: 'pcfsoft', environment: 'city',
                environmentIntensity: 1.1, environmentBackground: true, toneMapping: 'agx',
                sky: { sunPosition: [-0.4, 0.28, -1], turbidity: 4, rayleigh: 1.4, mieCoefficient: 0.01, mieDirectionalG: 0.8 },
                post: { aa: 'fxaa' }, },
            lights: [{ type: 'hemisphere', skyColor: '#bcd4ff', groundColor: '#2a2118', intensity: 0.6 },
                { type: 'directional', position: [6, 10, 5], intensity: 2.2, castShadow: true, shadowMapSize: 1024,
                    shadowNormalBias: 0.02 },
                { type: 'point', position: [-3, 2, 2], color: '#ffb070', intensity: 12, distance: 12, decay: 2 }],
            objects: [
                { type: 'box', name: 'floor', size: [5, 0.2, 5], position: [0, -0.1, 0],
                    material: { color: '#8899aa', metalness: 0.1, roughness: 0.35, map: 'red.png', normalMap: 'red.png',
                        aoMap: 'red.png', mapRepeat: [3, 3], mapRotation: 30, textureAnisotropy: 8, aoMapIntensity: 0.8,
                        envMapIntensity: 1.2, }, },
                { type: 'sphere', name: 'chrome', radius: 0.8, position: [-1.2, 0.8, 0],
                    material: { color: '#ffffff', metalness: 1, roughness: 0.06, clearcoat: 1, clearcoatRoughness: 0.03,
                        sheen: 0.2, sheenColor: '#ffddaa', }, },
                { type: 'box', name: 'glass', size: [1.2, 1.6, 0.6], position: [1.3, 0.8, 0],
                    material: { color: '#dfefff', metalness: 0, roughness: 0.05, transmission: 0.75, thickness: 0.4,
                        ior: 1.5, attenuationColor: '#88bbff', attenuationDistance: 2, }, },
            ], };
        const result = await renderScene3dPreview({ workspaceRoot, spec, width: 320, height: 200 });
        expect(result.png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(result.stats.shaderErrors ?? []).toHaveLength(0);
        expect(result.pixelStats?.coverage ?? 0).toBeGreaterThan(0.03);
        expect(result.pixelStats?.meanLuma ?? 0).toBeGreaterThan(0.03);
    }, 180000);
    it.skipIf(!RUN_RENDER)('写实渲染 v2：水面镜像反射 + 体积云 + GTAO + 自定义后期 + 原始网格/实例化', async () => {
        const spec = { schema: 'scene3d/v1', background: '#0a1018',
            camera: { position: [0, 4, 12], target: [0, 1.6, 0], fov: 45 },
            render: { grid: false, shadows: true, shadowType: 'pcfsoft', environment: 'sky', environmentIntensity: 1.0,
                toneMapping: 'aces',
                sky: { sunPosition: [0.45, 0.35, -0.6], turbidity: 3, rayleigh: 1.2 },
                clouds: { coverage: 0.58, density: 1.1, scale: 1.2, speed: 0.02, color: '#f2efe8', shadowColor: '#7c8798',
                    sunColor: '#ffd9b0', opacity: 0.8 },
                post: { bloom: { strength: 0.25, radius: 0.5, threshold: 0.85 },
                    ao: { intensity: 0.6, radius: 1.5, samples: 8 },
                    ssr: { intensity: 0.35, maxDistance: 40, thickness: 0.2, resolutionScale: 0.5 },
                    passes: [{ name: 'linear-gain', linear: true, uniforms: { uGain: 1.05 },
                        fragmentSource: `uniform sampler2D tDiffuse;
uniform float uGain;
varying vec2 vUv;
void main() {
    vec4 c = texture2D(tDiffuse, vUv);
    gl_FragColor = vec4(c.rgb * uGain, c.a);
}` }, { name: 'custom-grade', uniforms: { uStrength: 0.25 },
                        fragmentSource: `uniform sampler2D tDiffuse;
uniform float uStrength;
varying vec2 vUv;
void main() {
    vec4 c = texture2D(tDiffuse, vUv);
    float v = smoothstep(0.95, 0.25, distance(vUv, vec2(0.5)));
    c.rgb *= mix(1.0 - uStrength, 1.0, v);
    gl_FragColor = c;
}` }], aa: 'fxaa' }, },
            lights: [{ type: 'directional', position: [6, 10, 6], intensity: 2.4, castShadow: true },
                { type: 'hemisphere', skyColor: '#bcd4ff', groundColor: '#2a2118', intensity: 0.6 }],
            objects: [
                { type: 'water', name: 'river', width: 30, height: 30, position: [0, -0.15, 0], rotation: [-90, 0, 0],
                    water: { deepColor: '#082238', shallowColor: '#1a4a5c', reflection: 0.9, waveScale: 0.25,
                        waveHeight: 0.06, waveSpeed: 0.4, distortion: 0.03, glint: 1.4, roughness: 0.2 }, },
                { type: 'box', name: 'tower', size: [2, 6, 2], position: [0, 3, 0],
                    material: { color: '#dfe8f5', metalness: 0.65, roughness: 0.18, clearcoat: 0.8,
                        clearcoatRoughness: 0.05, envMapIntensity: 1.2 }, },
                { type: 'mesh', name: 'pyramid', position: [-3, 0, 0],
                    vertices: [0, 2, 0, -1, 0, 1, 1, 0, 1, 0, 0, -1],
                    indices: [0, 1, 2, 0, 2, 3, 0, 3, 1, 1, 3, 2],
                    colors: [1, 0.8, 0.4, 0.2, 0.8, 0.4, 0.2, 0.4, 0.8, 0.8, 0.4, 0.2],
                    material: { roughness: 0.5, metalness: 0.1 }, castShadow: true, receiveShadow: true, },
                { type: 'instances', name: 'blocks', geometry: 'box', size: [0.8, 1, 0.8],
                    positions: [[3, 0.5, 0], [4.2, 0.5, 0.6], [5.4, 0.5, -0.4], [6.6, 0.5, 0.3]],
                    material: { color: '#8899aa', roughness: 0.6, metalness: 0.2 }, },
            ], };
        const result = await renderScene3dPreview({ workspaceRoot, spec, width: 320, height: 200 });
        expect(result.png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(result.stats.shaderErrors ?? []).toHaveLength(0);
        expect(result.pixelStats?.coverage ?? 0).toBeGreaterThan(0.02);
        expect(result.pixelStats?.meanLuma ?? 0).toBeGreaterThan(0.02);
    }, 240000);
    it.skipIf(!RUN_RENDER)('WebCodecs 快速视频通道：浏览器直出 H.264 Annex B', async () => {
        const spec = { schema: 'scene3d/v1', background: '#0b0d12',
            render: { grid: false, environment: 'none', shadows: false }, lights: [{ type: 'ambient', intensity: 3 }],
            camera: { position: [0, 1.6, 7], target: [0, 1, 0], fov: 45 },
            objects: [{ type: 'box', name: 'mover', size: [1, 1, 1], position: [0, 1, 0],
                    material: { color: '#4f9cff', metalness: 0, roughness: 1 } }],
            animation: { duration: 1, fps: 10,
                tracks: [{ target: 'mover', property: 'position.x', keys: [[0, -1.5], [1, 1.5]] }] }, };
        const result = await renderScene3dVideo({ workspaceRoot, spec, width: 160, height: 120, fps: 10, from: 0, to: 1,
            bitrate: 1_000_000, encoders: 2 });
        expect(result.frameCount).toBe(10);
        expect(result.encoderCount).toBe(2);
        expect(result.codec).toMatch(/^avc1\./);
        expect(result.h264.length).toBeGreaterThan(200);
        let starts = 0;
        for (let i = 0; i + 4 <= result.h264.length; i += 1) { if (result.h264[i] === 0 && result.h264[i + 1] === 0 && result.h264[i + 2] === 0 && result.h264[i + 3] === 1)
                starts += 1;
        }
        expect(starts).toBeGreaterThan(2);
        expect(result.coverage?.mean ?? 0).toBeGreaterThan(0.005);
    }, 180000);
});
describe('3D 视频导出参数', () => { it('按分辨率与帧率自动估算码率，并支持显式覆盖', () => {
        const auto4k = resolveScene3dVideoBitrate(undefined, 3840, 2160, 24);
        expect(auto4k).toBeGreaterThan(10_000_000);
        expect(auto4k).toBeLessThan(16_000_000);
        expect(resolveScene3dVideoBitrate(20_000_000, 3840, 2160, 24)).toBe(20_000_000);
        expect(resolveScene3dVideoBitrate(1, 1280, 720, 30)).toBe(500_000);
    });
    it('H.264 Level 随 4K/1080p 选择，且每个 level 给出 high/main/baseline 候选', () => {
        expect(resolveH264CodecCandidates(3840, 2160, 24)[0]).toBe('avc1.640033');
        expect(resolveH264CodecCandidates(1920, 1080, 24)).toContain('avc1.640028');
        expect(resolveH264CodecCandidates(1920, 1080, 24)).toHaveLength(3);
    });
});
