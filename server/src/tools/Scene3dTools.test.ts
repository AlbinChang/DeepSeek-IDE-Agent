import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Scene3dTools } from './Scene3dTools.js';
import { readScene3dManifest } from '@/scene3d/manifest.js';
import { renderScene3dAnimation } from '@/scene3d/previewRenderer.js';

const RUN_RENDER = process.env.RUN_3D_RENDER_TEST === '1';

const OBJ_FIXTURE = ['o tri', 'v -1 -1 0', 'v 1 -1 0', 'v 0 1 0', 'f 1 2 3'].join('\n');

describe('3D 工具集', () => {
    let workspaceRoot = '';
    let tools: Scene3dTools;

    beforeEach(async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'scene3d-tools-'));
        tools = new Scene3dTools(workspaceRoot);
    });

    afterEach(async () => {
        if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
    });

    it('create_3d_scene 写入规范文件并建档（render:false）', async () => {
        const result = await tools.createScene({
            name: 'Product Console',
            description: '产品控制台',
            tags: ['product'],
            render: false,
            spec: {
                background: '#101418',
                objects: [{ type: 'box', size: [1, 0.4, 0.6], material: { color: '#4f9cff' } }],
            },
        });

        expect(result.path).toBe('.3d/scenes/product-console.scene3d.json');
        expect(result.summary).toContain('scene created');
        const written = JSON.parse(await readFile(path.join(workspaceRoot, '.3d', 'scenes', 'product-console.scene3d.json'), 'utf8'));
        expect(written.schema).toBe('scene3d/v1');
        expect(written.name).toBe('Product Console');

        const manifest = await readScene3dManifest(workspaceRoot);
        expect(manifest.assets).toHaveLength(1);
        expect(manifest.assets[0].kind).toBe('scene');
        expect(manifest.assets[0].tags).toEqual(['product']);
        expect(manifest.assets[0].meta.missingRefs).toEqual([]);
    });

    it('create_3d_scene 对非法规范抛错并指出字段路径', async () => {
        await expect(tools.createScene({
            name: 'bad',
            render: false,
            spec: { objects: [{ type: 'sphere', radius: -1 }] },
        })).rejects.toThrow(/objects\[0\]\.radius/);
    });

    it('create_3d_scene 记录缺失的模型引用', async () => {
        const result = await tools.createScene({
            name: 'with-model',
            render: false,
            spec: { objects: [{ type: 'model', src: '../models/robot.glb' }] },
        });

        expect(result.summary).toContain('引用缺失');
        const manifest = await readScene3dManifest(workspaceRoot);
        expect(manifest.assets[0].meta.missingRefs).toEqual(['../models/robot.glb']);
    });

    it('register_3d_asset 复制到 .3d/models 并登记元数据', async () => {
        await mkdir(path.join(workspaceRoot, 'assets'), { recursive: true });
        await writeFile(path.join(workspaceRoot, 'assets', 'robot.obj'), OBJ_FIXTURE);

        const result = await tools.registerAsset({ path: 'assets/robot.obj', name: 'Robot Arm', tags: ['hero'] });

        expect(result).toContain('.3d/models/robot-arm.obj');
        await expect(stat(path.join(workspaceRoot, '.3d', 'models', 'robot-arm.obj'))).resolves.toBeTruthy();
        const manifest = await readScene3dManifest(workspaceRoot);
        expect(manifest.assets[0].kind).toBe('model');
        expect(manifest.assets[0].meta.triangles).toBe(1);
        expect(manifest.assets[0].tags).toEqual(['hero']);
    });

    it('register_3d_asset 同名不同内容自动追加版本号', async () => {
        await mkdir(path.join(workspaceRoot, 'a'), { recursive: true });
        await mkdir(path.join(workspaceRoot, 'b'), { recursive: true });
        await writeFile(path.join(workspaceRoot, 'a', 'thing.obj'), OBJ_FIXTURE);
        await writeFile(path.join(workspaceRoot, 'b', 'thing.obj'), `${OBJ_FIXTURE}\n# changed`);

        await tools.registerAsset({ path: 'a/thing.obj', name: 'thing' });
        const second = await tools.registerAsset({ path: 'b/thing.obj', name: 'thing' });

        expect(second).toContain('.3d/models/thing-v02.obj');
    });

    it('inspect_3d_asset / list_3d_assets 输出可直接阅读的报告', async () => {
        await mkdir(path.join(workspaceRoot, 'assets'), { recursive: true });
        await writeFile(path.join(workspaceRoot, 'assets', 'robot.obj'), OBJ_FIXTURE);
        await tools.registerAsset({ path: 'assets/robot.obj', name: 'robot' });

        const inspected = await tools.inspectAsset({ path: '.3d/models/robot.obj' });
        const listed = await tools.listAssets({ kind: 'model' });
        const empty = await tools.listAssets({ query: 'nothing' });

        expect(inspected).toContain('[3d] OBJ');
        expect(inspected).toContain('tris=1');
        expect(listed).toContain('assets=1');
        expect(listed).toContain('model/robot');
        expect(empty).toContain('没有匹配资产');
    });

    it('check_3d_asset 支持内容预检、单文件与目录体检', async () => {
        const pre = await tools.checkAsset({
            content: JSON.stringify({ objects: [{ type: 'nope' }] }),
            format: 'scene3d',
        });
        expect(pre).toContain('SCENE3D_SPEC');
        expect(pre).toContain('errors=');

        await tools.createScene({
            name: 'check-me',
            render: false,
            spec: {
                lights: [{ type: 'ambient', intensity: 0.8 }],
                objects: [{ type: 'box', size: [1, 1, 1] }],
            },
        });
        const file = await tools.checkAsset({ path: '.3d/scenes/check-me.scene3d.json' });
        expect(file).toContain('[check_3d] OK');
        await expect(tools.checkAsset({
            content: JSON.stringify({ objects: [{ type: 'nope' }] }),
            format: 'scene3d',
            strict: true,
        })).rejects.toThrow(/编译检查未通过.*SCENE3D_SPEC/s);
        await expect(tools.checkAsset({ path: '.3d/scenes/check-me.scene3d.json', strict: true }))
            .resolves.toContain('[check_3d] OK');

        await mkdir(path.join(workspaceRoot, 'assets'), { recursive: true });
        await writeFile(path.join(workspaceRoot, 'assets', 'bad.obj'), 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 9\n');
        const single = await tools.checkAsset({ path: 'assets/bad.obj' });
        expect(single).toContain('OBJ_FACE_OOB');

        const batch = await tools.checkAsset({ path: '.3d' });
        expect(batch).toContain('files=');
        expect(batch).toContain('.3d/scenes/check-me.scene3d.json');

        await expect(tools.checkAsset({})).rejects.toThrow(/path|content/);
    });

    it('render_3d_audio 输出可播放 WAV 并回填 manifest', async () => {
        await tools.createScene({
            name: 'audio-demo',
            render: false,
            spec: {
                objects: [{ type: 'box', name: 'cube' }],
                animation: {
                    duration: 2,
                    tracks: [{ target: 'cube', property: 'position.x', keys: [[0, -1], [2, 1]] }],
                },
                audio: {
                    cues: [
                        { at: 0.4, sound: 'pop' },
                        { at: 1.2, sound: 'chime', pan: 0.4 },
                    ],
                },
            },
        });

        const result = await tools.renderAudio({ path: '.3d/scenes/audio-demo.scene3d.json' });

        expect(result).toContain('.3d/renders/audio-demo/audio.wav');
        expect(result).toContain('cues=2');
        expect(result).toContain('peak=');
        const wav = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'audio-demo', 'audio.wav'));
        expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
        expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
        expect(wav.readUInt16LE(22)).toBe(2);
        expect(wav.length).toBeGreaterThan(44 + 44100);

        const manifest = await readScene3dManifest(workspaceRoot);
        const entry = manifest.assets.find((asset) => asset.path === '.3d/scenes/audio-demo.scene3d.json');
        expect(String(entry?.meta?.lastAudio?.path ?? '')).toContain('audio.wav');
        expect(entry?.meta?.lastAudio?.cues).toBe(2);
    });

    it('render_3d_audio 无 audio 配置时要求 cues 或 auto', async () => {
        await tools.createScene({
            name: 'no-audio',
            render: false,
            spec: { objects: [{ type: 'box' }] },
        });

        await expect(tools.renderAudio({ path: '.3d/scenes/no-audio.scene3d.json' }))
            .rejects.toThrow(/audio|auto/);
        await expect(tools.renderAudio({ path: '.3d/scenes/no-audio.scene3d.json', auto: true }))
            .rejects.toThrow(/静音/);
        await expect(tools.renderAudio({ path: '.3d/models/x.glb' }))
            .rejects.toThrow(/scene3d\.json/);
        await expect(tools.renderAudio({}))
            .rejects.toThrow(/path/);
    });

    it('render_3d_audio auto 模式按时间轴推导音效', async () => {
        await tools.createScene({
            name: 'auto-audio',
            render: false,
            spec: {
                objects: [
                    { type: 'bars', name: 'arr', values: [3, 1, 2] },
                    { type: 'text', name: 'caption', text: 'Step 1' },
                ],
                animation: {
                    duration: 2,
                    tracks: [
                        { target: 'caption', property: 'text', keys: [[0, 'Step 1'], [1, 'Step 2']] },
                        { target: 'arr[0]', property: 'color', keys: [[0, '#3b82f6'], [0.5, '#f59e0b']] },
                    ],
                },
            },
        });

        const result = await tools.renderAudio({ path: '.3d/scenes/auto-audio.scene3d.json', auto: true });

        expect(result).toContain('cues=2(auto)');
        expect(result).toContain('自动推导');
    });

    it.skipIf(!RUN_RENDER)('render_3d_animation 混入音轨并输出 WAV', async () => {
        await tools.createScene({
            name: 'sound-demo',
            render: false,
            spec: {
                background: '#0b0d12',
                render: { grid: false, environment: 'none' },
                lights: [{ type: 'ambient', intensity: 3 }],
                objects: [{ type: 'box', name: 'mover', size: [1, 1, 1], position: [0, 1, 0] }],
                animation: {
                    duration: 1.2,
                    fps: 10,
                    tracks: [{ target: 'mover', property: 'position.x', keys: [[0, -1.5], [1.2, 1.5]] }],
                },
                audio: {
                    cues: [
                        { at: 0.2, sound: 'pop', gain: 0.8 },
                        { at: 0.9, sound: 'success', gain: 0.7 },
                    ],
                },
            },
        });

        const result = await tools.renderAnimation({
            path: '.3d/scenes/sound-demo.scene3d.json',
            width: 200,
            height: 140,
            fps: 5,
            apng: false,
            format: 'webm',
        });

        expect(result).toContain('audio:');
        expect(result).toContain('cues=2');
        const wav = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'sound-demo', 'animation.wav'));
        expect(wav.toString('ascii', 0, 4)).toBe('RIFF');

        if (result.includes('animation.webm')) {
            expect(result).toContain('含音轨');
            const webm = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'sound-demo', 'animation.webm'));
            // Opus 轨道在 WebM 中以 OpusHead 标识；没有音轨时不会出现
            expect(webm.includes(Buffer.from('OpusHead'))).toBe(true);
        } else {
            expect(result).toMatch(/ffmpeg/);
        }

        const manifest = await readScene3dManifest(workspaceRoot);
        const entry = manifest.assets.find((asset) => asset.path === '.3d/scenes/sound-demo.scene3d.json');
        expect(String(entry?.meta?.lastAnimation?.audio ?? '')).toContain('animation.wav');
    }, 180_000);

    it('create_3d_scene 对非法 audio 配置抛错并指出字段路径', async () => {
        await expect(tools.createScene({
            name: 'bad-audio',
            render: false,
            spec: {
                objects: [{ type: 'box' }],
                audio: { cues: [{ at: 0.5, sound: 'explosion' }] },
            },
        })).rejects.toThrow(/audio\.cues\[0\]\.sound/);
    });

    it('render_3d_audio format=mp3 无 ffmpeg 时回退 WAV', async () => {
        await tools.createScene({
            name: 'mp3-demo',
            render: false,
            spec: {
                objects: [{ type: 'box' }],
                animation: { duration: 1, tracks: [{ target: 'box', property: 'position.x', keys: [[0, 0], [1, 1]] }] },
                audio: { cues: [{ at: 0.2, sound: 'beep' }] },
            },
        });

        const result = await tools.renderAudio({ path: '.3d/scenes/mp3-demo.scene3d.json', format: 'mp3' });

        expect(result).toMatch(/audio\.(mp3|wav)/);
        if (result.includes('audio.mp3')) {
            const mp3 = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'mp3-demo', 'audio.mp3'));
            const isId3 = mp3.toString('ascii', 0, 3) === 'ID3';
            const isFrameSync = mp3[0] === 0xff && (mp3[1] & 0xe0) === 0xe0;
            expect(isId3 || isFrameSync).toBe(true);
        } else {
            expect(result).toContain('已保留 WAV');
        }
    });

    it('缺失参数时抛出可操作的错误', async () => {
        await expect(tools.createScene({ name: 'x' })).rejects.toThrow(/spec/);
        await expect(tools.renderPreview({})).rejects.toThrow(/path/);
        await expect(tools.inspectAsset({})).rejects.toThrow(/path/);
        await expect(tools.registerAsset({ path: 'nope.glb' })).rejects.toThrow(/文件不存在/);
    });

    it('create_3d_shader 写入 .glsl、登记 manifest 并返回可引用片段', async () => {
        const vertexSource = 'varying vec2 vUv;\nvoid main() {\n  vUv = uv;\n  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);\n}\n';
        const fragmentSource = 'uniform float uTime;\nuniform vec3 uColor;\nvarying vec2 vUv;\nvoid main() {\n  gl_FragColor = vec4(uColor * (0.6 + 0.4 * sin(uTime + vUv.x * 6.0)), 1.0);\n}\n';

        const result = await tools.createShader({
            name: 'Plasma Surface',
            description: '脉动着色器',
            tags: ['shader'],
            vertexSource,
            fragmentSource,
            uniforms: { uColor: '#4f9cff' },
        });

        expect(result.vertexPath).toBe('.3d/shaders/plasma-surface.vert.glsl');
        expect(result.fragmentPath).toBe('.3d/shaders/plasma-surface.frag.glsl');
        expect(result.summary).toContain('shader created');
        expect(result.summary).toContain('uniforms: uTime(float, runtime) uColor(vec3)');
        expect(result.summary).toContain('"vertex":"../shaders/plasma-surface.vert.glsl"');
        expect(result.materialSnippet).toMatchObject({ shader: { vertex: '../shaders/plasma-surface.vert.glsl', uniforms: { uColor: '#4f9cff' } } });
        const written = await readFile(path.join(workspaceRoot, '.3d', 'shaders', 'plasma-surface.frag.glsl'), 'utf8');
        expect(written).toBe(fragmentSource);

        const manifest = await readScene3dManifest(workspaceRoot);
        const shaderAssets = manifest.assets.filter((asset) => asset.kind === 'shader');
        expect(shaderAssets).toHaveLength(2);
        expect(shaderAssets.map((asset) => asset.id).sort()).toEqual(['plasma-surface-frag', 'plasma-surface-vert']);
        expect(shaderAssets.find((asset) => asset.id === 'plasma-surface-frag')?.meta).toMatchObject({ stage: 'fragment', usesTime: true });
    });

    it('create_3d_shader 静态校验失败时不落盘，也拒绝错误的 uniform 默认值', async () => {
        await expect(tools.createShader({
            name: 'bad-shader',
            vertexSource: 'void main() {}',
            fragmentSource: 'void main() {}',
        })).rejects.toThrow(/GLSL_VERTEX_POSITION_MISSING/);
        await expect(stat(path.join(workspaceRoot, '.3d', 'shaders', 'bad-shader.vert.glsl'))).rejects.toThrow();

        const vertexSource = 'varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }\n';
        const fragmentSource = 'uniform vec3 uColor;\nvarying vec2 vUv;\nvoid main() { gl_FragColor = vec4(uColor, 1.0); }\n';
        await expect(tools.createShader({
            name: 'bad-uniform',
            vertexSource,
            fragmentSource,
            uniforms: { uColor: 123 },
        })).rejects.toThrow(/SCENE3D_SHADER_UNIFORM_TYPE/);
        await expect(tools.createShader({ name: 'missing-vertex', fragmentSource })).rejects.toThrow(/vertexSource|vertex/);
    });

    it('场景可挂载 GLSL 材质并通过 check/inspect，缺失 shader 场景被拦截', async () => {
        const vertexSource = 'varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }\n';
        const fragmentSource = 'uniform vec3 uColor;\nvarying vec2 vUv;\nvoid main() { gl_FragColor = vec4(uColor, 1.0); }\n';
        await tools.createShader({ name: 'flat', vertexSource, fragmentSource, uniforms: { uColor: '#22c55e' } });

        const created = await tools.createScene({
            name: 'shader-demo',
            render: false,
            spec: {
                lights: [{ type: 'ambient', intensity: 1 }],
                objects: [{
                    type: 'sphere',
                    material: {
                        shader: {
                            vertex: '../shaders/flat.vert.glsl',
                            fragment: '../shaders/flat.frag.glsl',
                            uniforms: { uColor: '#22c55e' },
                        },
                    },
                }],
            },
        });
        expect(created.summary).toContain('shaders=1');

        const checked = await tools.checkAsset({ path: '.3d/scenes/shader-demo.scene3d.json' });
        expect(checked).toContain('[check_3d] OK');
        expect(checked).toContain('shaders=1');

        const batch = await tools.checkAsset({ path: '.3d/shaders' });
        expect(batch).toContain('flat.vert.glsl');
        expect(batch).toContain('flat.frag.glsl');

        const inspected = await tools.inspectAsset({ path: '.3d/shaders/flat.frag.glsl' });
        expect(inspected).toContain('[3d] GLSL fragment');
        expect(inspected).toContain('uColor');

        const contentCheck = await tools.checkAsset({
            content: 'void main() { gl_FragColor = vec4(1.0); }',
            format: 'glsl',
            stage: 'vertex',
        });
        expect(contentCheck).toContain('GLSL_VERTEX_POSITION_MISSING');

        await expect(tools.checkAsset({ path: '.3d/shaders/flat.frag.glsl', strict: true })).resolves.toContain('[check_3d] OK');
        await expect(tools.renderPreview({ path: '.3d/shaders/flat.frag.glsl' })).rejects.toThrow(/\.glsl/);

        await expect(tools.createScene({
            name: 'missing-shader',
            render: false,
            spec: {
                objects: [{
                    type: 'box',
                    material: { shader: { vertex: '../shaders/nope.vert.glsl', fragment: '../shaders/nope.frag.glsl' } },
                }],
            },
        })).rejects.toThrow(/着色器检查失败/);
    });

    it('register_3d_asset 支持导入 .glsl 到 .3d/shaders 并登记 shader 资产', async () => {
        await mkdir(path.join(workspaceRoot, 'assets'), { recursive: true });
        await writeFile(
            path.join(workspaceRoot, 'assets', 'custom.frag.glsl'),
            'uniform float uTime;\nvoid main() { gl_FragColor = vec4(vec3(0.5 + 0.5 * sin(uTime)), 1.0); }\n',
        );

        const result = await tools.registerAsset({ path: 'assets/custom.frag.glsl', name: 'Custom Shader', tags: ['glsl'] });

        expect(result).toContain('.3d/shaders/custom-shader.frag.glsl');
        expect(result).toContain('kind=shader');
        const manifest = await readScene3dManifest(workspaceRoot);
        expect(manifest.assets[0]).toMatchObject({ kind: 'shader', path: '.3d/shaders/custom-shader.frag.glsl' });
        expect(manifest.assets[0].meta).toMatchObject({ stage: 'fragment', usesTime: true });
        const listed = await tools.listAssets({ kind: 'shader' });
        expect(listed).toContain('shader/custom-shader-frag');
    });

    it.skipIf(!RUN_RENDER)('render_3d_preview 产出真实 PNG 与构图统计', async () => {
        await tools.createScene({
            name: 'render-smoke',
            render: false,
            spec: {
                background: '#0b0d12',
                objects: [{ type: 'box', size: [1, 1, 1], position: [0, 0.5, 0], material: { color: '#4f9cff' } }],
            },
        });

        const result = await tools.renderPreview({ path: '.3d/scenes/render-smoke.scene3d.json', width: 320, height: 200 });

        expect(result).toContain('.3d/renders/render-smoke.png');
        expect(result).toContain('tris=12');
        const png = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'render-smoke.png'));
        expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(png.length).toBeGreaterThan(1000);
        const coverage = Number(/coverage=([\d.]+)%/.exec(result)?.[1] ?? 0);
        expect(coverage).toBeGreaterThan(1);
        const manifest = await readScene3dManifest(workspaceRoot);
        expect(manifest.assets[0].preview).toBe('.3d/renders/render-smoke.png');
    }, 120_000);

    it.skipIf(!RUN_RENDER)('render_3d_preview 支持直接渲染模型文件', async () => {
        await mkdir(path.join(workspaceRoot, 'assets'), { recursive: true });
        await writeFile(path.join(workspaceRoot, 'assets', 'tri.obj'), OBJ_FIXTURE);

        const result = await tools.renderPreview({ path: 'assets/tri.obj', width: 240, height: 160 });

        expect(result).toContain('tris=1');
        const png = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'tri.png'));
        expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    }, 120_000);

    it.skipIf(!RUN_RENDER)('render_3d_preview 不把 .3d/.temp 下的试渲染场景写进 manifest', async () => {
        // 真实日志：16 次临时场景试渲染全被登记，随后 check_3d_asset 报 missing=1/3
        await tools.createScene({
            name: 'scratch-base',
            render: false,
            spec: {
                background: '#0b0d12',
                objects: [{ type: 'box', size: [1, 1, 1], position: [0, 0.5, 0], material: { color: '#4f9cff' } }],
            },
        });
        const source = path.join(workspaceRoot, '.3d', 'scenes', 'scratch-base.scene3d.json');
        await mkdir(path.join(workspaceRoot, '.3d', '.temp'), { recursive: true });
        const tempScene = path.join(workspaceRoot, '.3d', '.temp', 'scratch.scene3d.json');
        await writeFile(tempScene, await readFile(source));

        const result = await tools.renderPreview({
            path: '.3d/.temp/scratch.scene3d.json',
            width: 240,
            height: 160,
            output: '.3d/.temp/scratch.png',
        });

        expect(result).toContain('未写入 manifest');
        const manifest = await readScene3dManifest(workspaceRoot);
        expect(manifest.assets.filter((asset) => asset.path.includes('.3d/.temp'))).toHaveLength(0);
        expect(manifest.assets).toHaveLength(1);
    }, 120_000);

    it('render_3d_animation 拒绝无时间轴的场景与模型文件', async () => {
        await tools.createScene({
            name: 'static-scene',
            render: false,
            spec: { objects: [{ type: 'box', size: [1, 1, 1] }] },
        });

        await expect(tools.renderAnimation({ path: '.3d/scenes/static-scene.scene3d.json' }))
            .rejects.toThrow(/animation/);
        await expect(tools.renderAnimation({ path: '.3d/models/x.glb' }))
            .rejects.toThrow(/scene3d\.json/);
        await expect(tools.renderAnimation({}))
            .rejects.toThrow(/path/);
    });

    it.skipIf(!RUN_RENDER)('render_3d_animation 导出 PNG 序列 + APNG，并回填 manifest', async () => {
        await tools.createScene({
            name: 'sort-demo',
            render: false,
            spec: {
                background: '#0b0d12',
                render: { grid: false, environment: 'none' },
                lights: [{ type: 'ambient', intensity: 3 }],
                objects: [
                    { type: 'bars', name: 'arr', values: [3, 1, 2], labels: true },
                    { type: 'text', name: 'caption', text: 'Step 1', position: [0, 4, 0], size: 0.5 },
                ],
                animation: {
                    duration: 1.2,
                    fps: 10,
                    loop: true,
                    tracks: [
                        { target: 'arr[0]', property: 'position.x', keys: [[0, -1.5], [1.2, 1.5]], ease: 'inOut' },
                        { target: 'caption', property: 'text', keys: [[0, 'Step 1'], [0.6, 'Step 2']], ease: 'step' },
                    ],
                },
            },
        });

        const result = await tools.renderAnimation({
            path: '.3d/scenes/sort-demo.scene3d.json',
            width: 200,
            height: 140,
            fps: 5,
        });

        expect(result).toContain('frames');
        expect(result).toContain('animation.apng');
        expect(result).toContain('tracks=2');
        const frame = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'sort-demo', 'frame-0000.png'));
        expect(frame.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        const apng = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'sort-demo', 'animation.apng'));
        expect(apng.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(apng.includes(Buffer.from('acTL'))).toBe(true);

        // 装了 ffmpeg 才有 MP4/WebM；缺失时应给出可操作提示，而不是失败
        if (result.includes('animation.mp4')) {
            const video = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'sort-demo', 'animation.mp4'));
            expect(video.length).toBeGreaterThan(1000);
            expect(video.subarray(4, 8).toString('ascii')).toBe('ftyp');
        } else {
            expect(result).toMatch(/ffmpeg/);
        }

        const manifest = await readScene3dManifest(workspaceRoot);
        const entry = manifest.assets.find((asset) => asset.path === '.3d/scenes/sort-demo.scene3d.json');
        expect(Number(entry?.meta?.lastAnimation?.frames ?? 0)).toBeGreaterThan(0);
        expect(String(entry?.meta?.lastAnimation?.apng ?? '')).toContain('animation.apng');
    }, 180_000);

    it.skipIf(!RUN_RENDER)('render_3d_animation 支持仅有 animate 预设的场景（合成时间轴）', async () => {
        await tools.createScene({
            name: 'ambient-demo',
            render: false,
            spec: {
                background: '#0b0d12',
                render: { grid: false, environment: 'none' },
                lights: [{ type: 'ambient', intensity: 3 }],
                objects: [{ type: 'torus', name: 'ring', radius: 1, tube: 0.2, animate: { spin: 120 } }],
            },
        });

        const result = await tools.renderAnimation({
            path: '.3d/scenes/ambient-demo.scene3d.json',
            width: 160,
            height: 120,
            fps: 5,
            to: 0.8,
            video: false,
        });

        expect(result).toContain('animation');
        expect(result).toContain('apng');
    }, 180_000);

    it('render_3d_keyframes 拒绝非场景文件与缺 path', async () => {
        await expect(tools.renderKeyframes({})).rejects.toThrow(/path/);
        await expect(tools.renderKeyframes({ path: '.3d/models/x.glb' })).rejects.toThrow(/scene3d\.json/);
    });

    it.skipIf(!RUN_RENDER)('多镜头 + 后期 + 粒子/光束：分段出帧、字幕旁挂与关键帧质检', async () => {
        await tools.createScene({
            name: 'scifi-shots',
            render: false,
            spec: {
                background: '#05070c',
                render: {
                    grid: false,
                    environment: 'none',
                    fog: { color: '#05070c', density: 0.03 },
                    post: {
                        bloom: { strength: 0.9, radius: 0.5, threshold: 0.6 },
                        grain: 0.1,
                        vignette: 0.3,
                        aa: 'smaa',
                        colorGrade: { contrast: 1.1, saturation: 1.1 },
                    },
                },
                camera: { position: [0, 2, 8], target: [0, 1, 0], fov: 45 },
                lights: [
                    { type: 'ambient', intensity: 1.2 },
                    { type: 'directional', intensity: 2, position: [4, 6, 3] },
                ],
                objects: [
                    { type: 'box', name: 'core', size: [1.2, 1.2, 1.2], position: [0, 1, 0], material: { color: '#4f9cff', emissive: '#1b4fff', emissiveIntensity: 2 } },
                    { type: 'particles', count: 300, spread: 5, size: 0.06, drift: 0.4, twinkle: 0.5, color: '#9fd0ff' },
                    { type: 'beam', position: [0, 6, 0], length: 6, width: 0.4, angle: 10, color: '#bfe3ff', opacity: 0.2 },
                ],
                animation: { duration: 2, tracks: [{ target: 'core', property: 'rotation.y', keys: [[0, 0], [2, 180]] }] },
                shots: [
                    { name: 'wide', duration: 1, transition: 'fade', transitionDuration: 0.3, camera: { motion: { type: 'orbit', angle: 60, radius: 8, height: 2 } } },
                    { name: 'push', duration: 1, camera: { motion: { type: 'dolly', distance: 3 } } },
                ],
                subtitles: [{ text: '第一镜', start: 0, end: 1.5 }],
            },
        });

        const result = await tools.renderAnimation({
            path: '.3d/scenes/scifi-shots.scene3d.json',
            width: 240,
            height: 160,
            fps: 5,
        });

        expect(result).toContain('shots=2');
        expect(result).toContain('= 10 frames');
        expect(result).toContain('subtitles:');
        const frame = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'scifi-shots', 'frame-0009.png'));
        expect(frame.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        const srt = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'scifi-shots', 'subtitles.srt'), 'utf8');
        expect(srt).toContain('第一镜');

        const keyframes = await tools.renderKeyframes({
            path: '.3d/scenes/scifi-shots.scene3d.json',
            width: 200,
            height: 140,
        });
        expect(keyframes).toContain('keyframes=2');
        expect(keyframes).toContain('keyframe-0001.png');
        expect(keyframes).toContain('view_image');
    }, 240_000);

    it.skipIf(!RUN_RENDER)('后期链 + 粒子 + 手持运镜：同一 t 两次渲染字节一致', async () => {
        await tools.createScene({
            name: 'determinism',
            render: false,
            spec: {
                background: '#05070c',
                render: {
                    grid: false,
                    environment: 'none',
                    post: { bloom: { strength: 0.7 }, grain: 0.2, vignette: 0.2, aa: 'smaa' },
                },
                camera: { position: [0, 2, 8], target: [0, 1, 0], motion: { type: 'handheld', amplitude: 0.2, frequency: 2, seed: 9 } },
                lights: [{ type: 'ambient', intensity: 1.5 }],
                objects: [
                    { type: 'sphere', radius: 1, position: [0, 1, 0], material: { color: '#ff8844', emissive: '#ff4400', emissiveIntensity: 1.5 } },
                    { type: 'particles', count: 200, spread: 4, drift: 0.5, twinkle: 0.6 },
                ],
                animation: { duration: 2 },
            },
        });

        await tools.renderPreview({ path: '.3d/scenes/determinism.scene3d.json', width: 200, height: 150, time: 0.5, output: '.3d/renders/det-a.png' });
        await tools.renderPreview({ path: '.3d/scenes/determinism.scene3d.json', width: 200, height: 150, time: 0.5, output: '.3d/renders/det-b.png' });
        await tools.renderPreview({ path: '.3d/scenes/determinism.scene3d.json', width: 200, height: 150, time: 1.5, output: '.3d/renders/det-c.png' });

        const a = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'det-a.png'));
        const b = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'det-b.png'));
        const c = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'det-c.png'));
        expect(a.equals(b)).toBe(true);
        expect(a.equals(c)).toBe(false);
    }, 240_000);

    it.skipIf(!RUN_RENDER)('后期链性能：720p 下相对直出的额外耗时在上限内', async () => {
        const objects = Array.from({ length: 40 }, (_, index) => ({
            type: 'box',
            size: [0.5, 0.5, 0.5],
            position: [(index % 8) - 3.5, Math.floor(index / 8) * 0.6, 0],
            material: { color: '#4f9cff', emissive: '#1b4fff', emissiveIntensity: 1.2 },
        }));
        const base = (post?: Record<string, unknown>) => ({
            background: '#05070c',
            render: { grid: false, environment: 'none', ...(post ? { post } : {}) },
            camera: { position: [0, 2, 9], target: [0, 1, 0], fov: 45 },
            lights: [{ type: 'ambient', intensity: 1.2 }, { type: 'directional', intensity: 2, position: [4, 6, 3] }],
            objects,
            animation: { duration: 1, fps: 10 },
        });
        const post = { bloom: { strength: 0.8, radius: 0.5, threshold: 0.6 }, grain: 0.12, vignette: 0.3, aa: 'smaa' };
        const measure = async (spec: ReturnType<typeof base>) => (await renderScene3dAnimation({
            workspaceRoot,
            spec,
            baseDir: '.3d/scenes',
            width: 1280,
            height: 720,
            fps: 10,
            from: 0,
            to: 1,
            frames: false,
        })).durationMs;

        // 先跑一次直出预热浏览器，避免把启动开销算进后期链
        await measure(base());
        const plain = await measure(base());
        const withPost = await measure(base(post));
        const withDof = await measure(base({ ...post, dof: { aperture: 0.02, maxBlur: 0.01 } }));
        // eslint-disable-next-line no-console
        console.log(`[3d perf] 720p plain=${plain}ms post=${withPost}ms post+dof=${withDof}ms`);

        expect(withPost - plain).toBeLessThan(30_000);
        expect(withDof - plain).toBeLessThan(45_000);
    }, 300_000);

    it.skipIf(!RUN_RENDER)('render_3d_preview 编译并渲染 GLSL ShaderMaterial（uTime 驱动动画）', async () => {
        const vertexSource = 'varying vec2 vUv;\nvoid main() {\n  vUv = uv;\n  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);\n}\n';
        const fragmentSource = [
            'uniform float uTime;',
            'uniform vec3 uColor;',
            'varying vec2 vUv;',
            'void main() {',
            '  float pulse = 0.55 + 0.45 * sin(uTime);',
            '  vec3 col = mix(uColor * pulse, vec3(1.0), vUv.y * 0.35);',
            '  gl_FragColor = vec4(col, 1.0);',
            '  #include <tonemapping_fragment>',
            '  #include <colorspace_fragment>',
            '}',
        ].join('\n');
        await tools.createShader({
            name: 'pulse',
            vertexSource,
            fragmentSource,
            uniforms: { uColor: '#ff6b35' },
        });
        await tools.createScene({
            name: 'pulse-demo',
            render: false,
            spec: {
                background: '#000000',
                render: { grid: false, environment: 'none', shadows: false },
                lights: [{ type: 'ambient', intensity: 1 }],
                camera: { position: [0, 1.5, 4], target: [0, 0.8, 0], fov: 45 },
                objects: [{
                    type: 'sphere',
                    name: 'orb',
                    radius: 0.8,
                    position: [0, 0.8, 0],
                    material: {
                        shader: {
                            vertex: '../shaders/pulse.vert.glsl',
                            fragment: '../shaders/pulse.frag.glsl',
                            uniforms: { uColor: '#ff6b35' },
                        },
                    },
                }],
                animation: { duration: 2, fps: 10 },
            },
        });

        const atZero = await tools.renderPreview({ path: '.3d/scenes/pulse-demo.scene3d.json', width: 240, height: 160, time: 0, output: '.3d/renders/pulse-0.png' });
        const atOne = await tools.renderPreview({ path: '.3d/scenes/pulse-demo.scene3d.json', width: 240, height: 160, time: 1, output: '.3d/renders/pulse-1.png' });

        expect(atZero).toContain('shaders=1');
        expect(atZero).not.toContain('着色器编译/链接失败');
        expect(atOne).not.toContain('着色器编译/链接失败');
        expect(Number(/coverage=([\d.]+)%/.exec(atZero)?.[1] ?? 0)).toBeGreaterThan(1);
        const first = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'pulse-0.png'));
        const second = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'pulse-1.png'));
        expect(first.equals(second)).toBe(false);
    }, 180_000);

    it.skipIf(!RUN_RENDER)('runtime 编译错误通过 shaderErrors 回报给工具', async () => {
        const vertexSource = 'varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }\n';
        const fragmentSource = 'varying vec2 vUv;\nvoid main() { gl_FragColor = vec4(undeclaredThing, 0.0, 0.0, 1.0); }\n';
        await tools.createShader({ name: 'broken-runtime', vertexSource, fragmentSource });
        await tools.createScene({
            name: 'broken-runtime',
            render: false,
            spec: {
                lights: [{ type: 'ambient', intensity: 1 }],
                objects: [{
                    type: 'box',
                    material: {
                        shader: {
                            vertex: '../shaders/broken-runtime.vert.glsl',
                            fragment: '../shaders/broken-runtime.frag.glsl',
                        },
                    },
                }],
            },
        });

        const result = await tools.renderPreview({ path: '.3d/scenes/broken-runtime.scene3d.json', width: 200, height: 150 });
        expect(result).toContain('着色器编译/链接失败');
    }, 180_000);

    it.skipIf(!RUN_RENDER)('render_3d_preview 的 time 参数定格动画帧', async () => {
        await tools.createScene({
            name: 'time-demo',
            render: false,
            spec: {
                background: '#000000',
                render: { grid: false, environment: 'none', shadows: false },
                lights: [{ type: 'ambient', intensity: 3 }],
                camera: { position: [0, 2, 7], target: [0, 1, 0], fov: 45 },
                objects: [{ type: 'box', name: 'mover', size: [1, 1, 1], position: [0, 1, 0] }],
                animation: {
                    duration: 2,
                    tracks: [{ target: 'mover', property: 'position.x', keys: [[0, -2], [2, 2]] }],
                },
            },
        });

        const atStart = await tools.renderPreview({ path: '.3d/scenes/time-demo.scene3d.json', width: 200, height: 150, time: 0, output: '.3d/renders/time-0.png' });
        const atEnd = await tools.renderPreview({ path: '.3d/scenes/time-demo.scene3d.json', width: 200, height: 150, time: 2, output: '.3d/renders/time-2.png' });

        expect(atStart).toContain('anim=2s');
        expect(atStart).toContain('t=0.00s');
        expect(atEnd).toContain('t=2.00s');
        const first = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'time-0.png'));
        const second = await readFile(path.join(workspaceRoot, '.3d', 'renders', 'time-2.png'));
        expect(first.equals(second)).toBe(false);
    }, 180_000);
});
