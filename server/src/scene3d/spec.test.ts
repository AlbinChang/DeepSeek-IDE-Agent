import { describe, expect, it } from 'vitest';
import { collectScene3dRefs, formatScene3dIssues, SCENE3D_MAX_OBJECTS, SCENE3D_MAX_SPEC_BYTES, SCENE3D_SCHEMA, validateScene3dSpec, } from './spec.js';
const minimalSpec = () => ({ objects: [
        { type: 'box', size: [1, 1, 1], position: [0, 0.5, 0], material: { color: '#4f9cff', metalness: 0.2 } }, ], });
describe('scene3d 规范校验', () => { it('最小场景通过校验并补齐 schema', () => { const result = validateScene3dSpec(minimalSpec());
        expect(result.ok).toBe(true);
        expect(result.spec?.schema).toBe(SCENE3D_SCHEMA);
        expect(result.summary).toContain('objects=1');
        expect(result.warnings.some((issue) => issue.path === 'schema')).toBe(true);
    });
    it('拒绝未知对象类型并给出路径', () => { const result = validateScene3dSpec({ objects: [{ type: 'cube' }] });
        expect(result.ok).toBe(false);
        expect(result.errors[0].path).toBe('objects[0].type');
        expect(formatScene3dIssues(result)).toContain('objects[0].type');
    });
    it('校验数值范围、枚举与三元数组', () => { const result = validateScene3dSpec({ objects: [{ type: 'sphere', radius: -1 },
                { type: 'box', size: [1, 2] }, { type: 'cylinder', radialSegments: 1024 },
                { type: 'plane', material: { side: 'both' } },], });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        expect(paths).toContain('objects[0].radius');
        expect(paths).toContain('objects[1].size');
        expect(paths).toContain('objects[2].radialSegments');
        expect(paths).toContain('objects[3].material.side');
    });
    it('group 递归校验并拒绝空 children', () => { const ok = validateScene3dSpec({
            objects: [{ type: 'group', position: [0, 0, 0], children: [{ type: 'sphere' }] }], });
        const bad = validateScene3dSpec({ objects: [{ type: 'group', children: [] }] });
        expect(ok.ok).toBe(true);
        expect(bad.ok).toBe(false);
        expect(bad.errors.some((issue) => issue.path === 'objects[0].children')).toBe(true);
    });
    it('未知字段只告警不阻断', () => { const result = validateScene3dSpec({ objects: [{ type: 'box', positin: [1, 2, 3] }], });
        expect(result.ok).toBe(true);
        expect(result.warnings.some((issue) => issue.path === 'objects[0].positin')).toBe(true);
    });
    it('收集模型与贴图引用', () => { const refs = collectScene3dRefs({ objects: [{ type: 'model', src: '../models/robot.glb' },
                { type: 'group', children: [{ type: 'plane', material: { map: '../textures/floor.png' } }], },], });
        expect(refs).toEqual(['../models/robot.glb', '../textures/floor.png']);
    });
    it('拒绝超出对象上限的场景', () => { const objects = Array.from({ length: SCENE3D_MAX_OBJECTS + 1 }, () => ({ type: 'box' }));
        const result = validateScene3dSpec({ objects });
        expect(result.ok).toBe(false);
        expect(result.errors.some((issue) => issue.path === 'objects')).toBe(true);
    });
    it('缺少 objects 时直接判失败', () => { const result = validateScene3dSpec({ schema: SCENE3D_SCHEMA });
        expect(result.ok).toBe(false);
        expect(result.spec).toBeNull();
        expect(result.errors.some((issue) => issue.path === 'objects')).toBe(true);
    });
    it('数据型基元：bars / graph / text / line 通过校验', () => { const result = validateScene3dSpec({ objects: [
                { type: 'bars', name: 'arr', values: [3, 1, 2], labels: true, highlight: [1] }, { type: 'graph',
                    name: 'g', nodes: [{ id: 'a', position: [0, 0, 0] }, { id: 'b', position: [1, 1, 0], label: 'B' },
                    ], edges: [['a', 'b']], }, { type: 'text', name: 'cap', text: 'Step 1', size: 0.4 },
                { type: 'line', name: 'path', points: [[0, 0, 0], [1, 0, 0]], width: 0.02 },
                { type: 'box', name: 'cube', animate: { spin: 45, bob: { amplitude: 0.1 } } }, ], });
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.estimatedTriangles).toBeGreaterThan(0);
    });
    it('数据型基元的参数错误给出精确路径', () => { const result = validateScene3dSpec({ objects: [{ type: 'bars', values: [] },
                { type: 'bars', values: [1, 2], highlight: [5] },
                { type: 'graph', nodes: [{ id: 'a', position: [0, 0, 0] }, { id: 'a', position: [1, 0, 0] }] },
                { type: 'graph', nodes: [{ position: [0, 0, 0] }], edges: [[0, 3]] }, { type: 'text' },
                { type: 'line', points: [[0, 0, 0]] }, { type: 'box', animate: { spin: { axis: 'w', speed: 10 } } },],
        });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        expect(paths).toContain('objects[0].values');
        expect(paths).toContain('objects[1].highlight');
        expect(paths).toContain('objects[2].nodes[1].id');
        expect(paths).toContain('objects[3].edges[0]');
        expect(paths).toContain('objects[4].text');
        expect(paths).toContain('objects[5].points');
        expect(paths).toContain('objects[6].animate.spin.axis');
    });
    it('接受合法的动画时间轴并写入 summary', () => { const result = validateScene3dSpec({ objects: [
                { type: 'bars', name: 'arr', values: [3, 1, 2] }, { type: 'text', name: 'captions', text: 'Step 1' }, ],
            animation: { duration: 4, fps: 30, loop: true, tracks: [
                    { target: 'arr[1]', property: 'position.x', keys: [[0, 0], [2, 2.5]], ease: 'inOut' },
                    { target: 'arr[0]', property: 'color', keys: [[0, '#3b82f6'], [1, '#ff6b6b']], ease: 'step' },
                    { target: 'captions', property: 'text', keys: [[0, 'Step 1'], [2, 'Step 2']], ease: 'step' }, ], },
        });
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.animation).toMatchObject({ duration: 4, fps: 30, loop: true, tracks: 3 });
        expect(result.summary).toContain('anim=4s@30fps');
    });
    it('动画轨道校验属性、取值类型、时间顺序与目标名', () => { const result = validateScene3dSpec({ objects: [{ type: 'box', name: 'cube' }],
            animation: { duration: 2, tracks: [{ target: 'cube', property: 'position.y', keys: [[0, 'high']] },
                    { target: 'ghost', property: 'position', keys: [[0, [0, 0, 0]]] },
                    { target: 'cube', property: 'color', keys: [[0, '#fff'], [3, '#000']] },
                    { target: 'cube', property: 'spin', keys: [[0, 1]] },
                    { target: 'cube', property: 'position.x', keys: [[2, 1], [1, 2]] },], }, });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        expect(paths).toContain('animation.tracks[0].keys[0][1]');
        expect(paths).toContain('animation.tracks[3].property');
        expect(paths).toContain('animation.tracks[4].keys[1][0]');
        expect(result.warnings.some((issue) => issue.path === 'animation.tracks[1].target')).toBe(true);
        expect(result.warnings.some((issue) => issue.path === 'animation.tracks[2]')).toBe(true);
    });
    it('拒绝缺少 duration 或非法的 frame 参数', () => {
        const missingDuration = validateScene3dSpec({ objects: [{ type: 'box' }], animation: { tracks: [] } });
        const badFps = validateScene3dSpec({ objects: [{ type: 'box' }], animation: { duration: 2, fps: 999 } });
        expect(missingDuration.ok).toBe(false);
        expect(missingDuration.errors.some((issue) => issue.path === 'animation.duration')).toBe(true);
        expect(badFps.ok).toBe(false);
        expect(badFps.errors.some((issue) => issue.path === 'animation.fps')).toBe(true);
    });
    it('接受合法的 audio 配置并写入 summary', () => { const result = validateScene3dSpec({
            objects: [{ type: 'bars', name: 'arr', values: [3, 1, 2] }], animation: { duration: 4,
                tracks: [{ target: 'arr[1]', property: 'position.x', keys: [[0, 0], [2, 2.5]] }], }, audio: {
                master: 0.8, sampleRate: 48000, bed: 'hum', cues: [{ at: 0.5, sound: 'pop', gain: 0.8, pan: -0.3 },
                    { at: 2, sound: 'tone', wave: 'saw', freq: 220, toFreq: 660, duration: 0.4 },], }, });
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.audio).toMatchObject({ cues: 2, auto: false, bed: 'hum' });
        expect(result.summary).toContain('audio=2cues bed=hum');
    });
    it('audio 校验音效名、取值范围与 tone 必填项', () => { const result = validateScene3dSpec({ objects: [{ type: 'box' }], audio: {
                master: 5, sampleRate: 4000, bed: { sound: 'wind' }, cues: [{ at: 0.2, sound: 'explosion' },
                    { at: -1, sound: 'pop', pan: 3, pitch: 0 }, { at: 0.5, sound: 'tone' },
                    { at: 0.9, sound: 'pop', freq: 440 },], }, });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        expect(paths).toContain('audio.master');
        expect(paths).toContain('audio.sampleRate');
        expect(paths).toContain('audio.bed.sound');
        expect(paths).toContain('audio.cues[0].sound');
        expect(paths).toContain('audio.cues[1].at');
        expect(paths).toContain('audio.cues[1].pan');
        expect(paths).toContain('audio.cues[1].pitch');
        expect(paths).toContain('audio.cues[2].freq');
        expect(result.warnings.some((issue) => issue.message.includes('只在 sound="tone"'))).toBe(true);
    });
    it('audio cue 超出时间轴与空 cues 给出告警', () => { const late = validateScene3dSpec({ objects: [{ type: 'box' }],
            animation: { duration: 2, tracks: [] }, audio: { cues: [{ at: 3, sound: 'chime' }] }, });
        const empty = validateScene3dSpec({ objects: [{ type: 'box' }], audio: { cues: [] }, });
        expect(late.ok).toBe(true);
        expect(late.warnings.some((issue) => issue.path === 'audio.cues[0].at')).toBe(true);
        expect(empty.warnings.some((issue) => issue.path === 'audio.cues')).toBe(true);
    });
    it('拒绝超出 cue 上限的 audio 配置', () => { const result = validateScene3dSpec({ objects: [{ type: 'box' }],
            audio: { cues: Array.from({ length: 257 }, (_, index) => ({ at: index * 0.01, sound: 'tick' })) }, });
        expect(result.ok).toBe(false);
        expect(result.errors.some((issue) => issue.path === 'audio.cues')).toBe(true);
    });
});
describe('scene3d 科幻增强校验（后期/雾/HDRI/运镜/粒子/光束/镜头/字幕）', () => {
    const withObjects = (extra: Record<string, unknown>) => ({ ...minimalSpec(), ...extra });
    it('接受后期处理链、雾、HDRI 与运镜预设', () => { const result = validateScene3dSpec(withObjects({
            camera: { position: [0, 2, 8], target: [0, 0, 0], motion: { type: 'orbit', angle: 120, radius: 8, ease: 'inOut' } },
            render: { environment: 'hdr', hdr: { src: '../textures/studio.hdr', intensity: 1.2, background: true },
                fog: { color: '#0b0d12', density: 0.03 }, post: { bloom: { strength: 0.8, radius: 0.5, threshold: 0.7 },
                    dof: { aperture: 0.02, maxBlur: 0.01 }, vignette: 0.4, grain: 0.15, aa: 'smaa', colorGrade: {
                        exposure: 0.2, contrast: 1.1, saturation: 1.2, temperature: 0.3, tint: -0.1,
                        lift: [0, 0, 0.02], gain: [1, 1, 1], }, }, }, }));
        expect(result.ok).toBe(true);
        expect(result.errors).toEqual([]);
    });
    it('拒绝越界的后期参数、未知 aa、缺 src 的 HDR、非法运镜', () => { const result = validateScene3dSpec(withObjects({
            camera: { motion: { type: 'flyby' } }, render: { environment: 'hdr',
                post: { bloom: { strength: 99 }, grain: 5, aa: 'msaa', colorGrade: { contrast: 9 } }, }, }));
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        expect(paths).toContain('camera.motion.type');
        expect(paths).toContain('render.post.bloom.strength');
        expect(paths).toContain('render.post.grain');
        expect(paths).toContain('render.post.aa');
        expect(paths).toContain('render.post.colorGrade.contrast');
        expect(paths).toContain('render.hdr.src');
    });
    it('HDR 引用计入缺失引用检查，且只接受 .hdr/.exr', () => {
        const ok = validateScene3dSpec(withObjects({ render: { hdr: { src: 'env/studio.hdr' } } }));
        expect(ok.ok).toBe(true);
        expect(collectScene3dRefs(ok.spec!)).toContain('env/studio.hdr');
        const bad = validateScene3dSpec(withObjects({ render: { hdr: { src: 'env/studio.png' } } }));
        expect(bad.ok).toBe(false);
        expect(bad.errors.some((issue) => issue.path === 'render.hdr.src')).toBe(true);
    });
    it('particles / beam 校验必填与范围', () => { const ok = validateScene3dSpec({ objects: [
                { type: 'particles', count: 500, seed: 2, drift: 0.3, twinkle: 0.5, spread: 4, size: 0.05, color: '#9fd0ff', opacity: 0.8 },
                { type: 'beam', length: 6, width: 0.5, angle: 12, color: '#ffffff', opacity: 0.2 }, ], });
        expect(ok.ok).toBe(true);
        const bad = validateScene3dSpec({ objects: [{ type: 'particles' }, { type: 'particles', count: 999999 },
                { type: 'beam', angle: 120 }, { type: 'particles', count: 10, size: [1, 2, 3] },], });
        expect(bad.ok).toBe(false);
        const paths = bad.errors.map((issue) => issue.path);
        expect(paths).toContain('objects[0].count');
        expect(paths).toContain('objects[1].count');
        expect(paths).toContain('objects[2].angle');
        expect(paths).toContain('objects[3].size');
    });
    it('camera 轨道：支持 position/target/fov；场景内同名对象保持 v1 语义', () => {
        const cameraTracks = validateScene3dSpec(withObjects({ animation: { duration: 4, tracks: [
                    { target: 'camera', property: 'position', keys: [[0, [0, 2, 8]], [4, [4, 3, 8]]], ease: 'inOut' },
                    { target: 'camera', property: 'target.y', keys: [[0, 0], [4, 1]] },
                    { target: 'camera', property: 'fov', keys: [[0, 40], [4, 60]] }, ], }, }));
        expect(cameraTracks.ok).toBe(true);
        expect(cameraTracks.warnings.some((issue) => issue.message.includes('未匹配'))).toBe(false);
        expect(cameraTracks.animation?.tracks).toBe(3);
        const badCamera = validateScene3dSpec(withObjects({ animation: { duration: 4, tracks: [
                    { target: 'camera', property: 'rotation', keys: [[0, [0, 0, 0]]] },
                    { target: 'camera', property: 'fov', keys: [[0, 400]] },
                    { target: 'camera', property: 'fov.x', keys: [[0, 40]] }, ], }, }));
        expect(badCamera.ok).toBe(false);
        const paths = badCamera.errors.map((issue) => issue.path);
        expect(paths).toContain('animation.tracks[0].property');
        expect(paths).toContain('animation.tracks[1].keys[0][1]');
        expect(paths).toContain('animation.tracks[2].property');
        // 兼容：对象名为 camera 时，轨道仍作用于对象，不按相机轨道校验
        const legacy = validateScene3dSpec({ objects: [{ type: 'box', name: 'camera', size: 1 }],
            animation: { duration: 2, tracks: [{ target: 'camera', property: 'rotation', keys: [[0, [0, 0, 0]], [2, [0, 90, 0]]] }] },
        });
        expect(legacy.ok).toBe(true);
        expect(legacy.warnings.some((issue) => issue.message.includes('未匹配'))).toBe(false);
    });
    it('shots / subtitles 校验并写入摘要', () => { const ok = validateScene3dSpec(withObjects({ shots: [
                { name: 'wide', duration: 2, transition: 'fade', transitionDuration: 0.5, camera: { fov: 30 } },
                { duration: 3 }, ], subtitles: [{ text: '开场', start: 0, end: 1.5 }], }));
        expect(ok.ok).toBe(true);
        expect(ok.summary).toContain('shots=2');
        expect(ok.summary).toContain('subtitles=1');
        const bad = validateScene3dSpec(withObjects({ shots: [{ duration: 0 }, { duration: 1, transition: 'wipe' }],
            subtitles: [{ text: '', start: 1, end: 0 }], }));
        expect(bad.ok).toBe(false);
        expect(bad.errors.some((issue) => issue.path === 'shots')).toBe(true);
        expect(bad.errors.some((issue) => issue.path === 'subtitles')).toBe(true);
    });
    it('旧资产保持兼容：不带新字段的场景无新增告警', () => { const result = validateScene3dSpec({ background: '#101418',
            camera: { position: [0, 2, 6], target: [0, 0, 0], fov: 45 }, render: { environment: 'studio', grid: true },
            objects: [{ type: 'box', size: [1, 1, 1] }],
            animation: { duration: 2, tracks: [{ target: 'box', property: 'position.x', keys: [[0, 0], [2, 1]] }] }, });
        expect(result.ok).toBe(true);
        expect(result.warnings.some((issue) => ['shots', 'subtitles', 'render.post', 'render.fog', 'render.hdr', 'camera.motion'].includes(issue.path))).toBe(false);
    });
    it('深拷贝校验结果不影响调用方输入', () => { const input: any = { objects: [{ type: 'box', size: [1, 1, 1], position: [0, 0, 0] }],
        };
        const result = validateScene3dSpec(input);
        expect(input.schema).toBeUndefined();
        expect(result.spec?.schema).toBe(SCENE3D_SCHEMA);
        result.spec!.objects[0].position[0] = 99;
        expect(input.objects[0].position[0]).toBe(0);
    });
    it('序列化字节数精确计入转义/Unicode/emoji，并保持 JSON 体积边界语义', () => { const special = '中文"\\\n\u0001😀';
        const makeSpec = (description: string) => ({ schema: SCENE3D_SCHEMA, description,
            objects: [{ type: 'box' as const }], });
        const base = makeSpec(special);
        const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
        const exact = makeSpec(special + 'x'.repeat(SCENE3D_MAX_SPEC_BYTES - baseBytes));
        expect(Buffer.byteLength(JSON.stringify(exact), 'utf8')).toBe(SCENE3D_MAX_SPEC_BYTES);
        const exactResult = validateScene3dSpec(exact);
        expect(exactResult.ok).toBe(true);
        expect(exactResult.errors.some((issue) => issue.path === '(root)')).toBe(false);
        const over = makeSpec(special + 'x'.repeat(SCENE3D_MAX_SPEC_BYTES - baseBytes + 1));
        expect(Buffer.byteLength(JSON.stringify(over), 'utf8')).toBe(SCENE3D_MAX_SPEC_BYTES + 1);
        const overResult = validateScene3dSpec(over);
        expect(overResult.ok).toBe(false);
        expect(overResult.errors.some((issue) => issue.path === '(root)' && issue.message.includes('上限'))).toBe(true);
        // 缺少 schema 时按补全后的序列化字节数计算
        const noSchemaBase = { description: special, objects: [{ type: 'box' as const }], schema: undefined as any, };
        delete noSchemaBase.schema;
        const expectedBase = Buffer.byteLength(JSON.stringify({ ...noSchemaBase, schema: SCENE3D_SCHEMA }), 'utf8');
        const missingSchemaExact = { description: special + 'y'.repeat(SCENE3D_MAX_SPEC_BYTES - expectedBase),
            objects: [{ type: 'box' as const }], };
        expect(Buffer.byteLength(JSON.stringify({ ...missingSchemaExact, schema: SCENE3D_SCHEMA }), 'utf8')).toBe(SCENE3D_MAX_SPEC_BYTES);
        const missingOk = validateScene3dSpec(missingSchemaExact);
        expect(missingOk.ok).toBe(true);
        expect(missingOk.warnings.some((issue) => issue.path === 'schema')).toBe(true);
    });
});
describe('scene3d GLSL 着色器材质校验', () => {
    const VERTEX = `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
    const FRAGMENT = `
uniform float uTime;
uniform vec3 uColor;
uniform sampler2D uMap;
varying vec2 vUv;
void main() {
    gl_FragColor = vec4(uColor + vec3(0.1 * sin(uTime)), 1.0);
}
`;
    it('接受内联 GLSL、uniform 描述符并写入 summary', () => { const result = validateScene3dSpec({ schema: 'scene3d/v1',
            objects: [{ type: 'box', material: { shader: { vertexSource: VERTEX, fragmentSource: FRAGMENT, uniforms: {
                                uColor: '#4f9cff',
                                uMap: { type: 'sampler2D', value: '../textures/noise.png', colorSpace: 'linear' }, },
                            blending: 'additive', depthWrite: false, }, }, }], });
        expect(result.ok).toBe(true);
        expect(result.summary).toContain('shaders=1');
        expect(result.warnings).toEqual([]);
    });
    it('内联源码错误带精确路径（缺 gl_FragColor、#version、varying 不一致）', () => { const result = validateScene3dSpec({ objects: [{
                    type: 'box', material: {
                        shader: { vertexSource: '#version 300 es\n' + VERTEX,
                            fragmentSource: `
uniform float uTime;
varying vec3 vUv;
void main() { vec4 col = vec4(vUv, 1.0); }
`,
                        }, }, }], });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        expect(paths).toContain('objects[0].material.shader.vertexSource');
        expect(paths).toContain('objects[0].material.shader.fragmentSource');
        expect(result.errors.some((issue) => issue.message.includes('GLSL') || issue.message.includes('gl_FragColor'))).toBe(true);
    });
    it('校验文件引用：二选一、阶段扩展名、相对路径与 uniform 类型', () => { const result = validateScene3dSpec({ objects: [{ type: 'box',
                    material: { shader: { vertex: 'C:/abs/plasma.vert.glsl', vertexSource: VERTEX,
                            fragment: '../shaders/wrong.vert.glsl', uniforms: { uBad: { type: 'float', value: [1, 2] },
                            }, blending: 'screen', }, }, },], });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        expect(paths).toContain('objects[0].material.shader.vertex');
        expect(paths).toContain('objects[0].material.shader.vertexSource');
        expect(paths).toContain('objects[0].material.shader.fragment');
        expect(paths).toContain('objects[0].material.shader.uniforms.uBad.value');
        expect(paths).toContain('objects[0].material.shader.blending');
    });
    it('收集 shader 文件与 sampler 贴图引用', () => { const result = validateScene3dSpec({ objects: [{ type: 'box', material: {
                        shader: { vertex: '../shaders/plasma.vert.glsl', fragment: '../shaders/plasma.frag.glsl',
                            uniforms: { uColor: '#ffffff', uMap: '../textures/noise.png', }, }, }, }], });
        expect(result.ok).toBe(true);
        const refs = collectScene3dRefs(result.spec!);
        expect(refs).toContain('../shaders/plasma.vert.glsl');
        expect(refs).toContain('../shaders/plasma.frag.glsl');
        expect(refs).toContain('../textures/noise.png');
        expect(refs).not.toContain('#ffffff');
    });
    it('接受写实 PBR 材质、物理材质扩展与多通道贴图', () => { const result = validateScene3dSpec({
            objects: [{ type: 'box', material: { color: '#ffffff', metalness: 1, roughness: 0.25,
                    map: '../textures/albedo.png', normalMap: '../textures/normal.png', roughnessMap: '../textures/rough.png',
                    metalnessMap: '../textures/metal.png', aoMap: '../textures/ao.png', emissiveMap: '../textures/emissive.png',
                    alphaMap: '../textures/alpha.png', bumpMap: '../textures/bump.png', bumpScale: 0.4,
                    mapRepeat: [4, 2], mapOffset: [0.1, -0.2], mapRotation: 45, textureAnisotropy: 8,
                    normalScale: 1.4, aoMapIntensity: 0.8, envMapIntensity: 1.5,
                    clearcoat: 0.8, clearcoatRoughness: 0.1, transmission: 0.2, thickness: 0.5, ior: 1.5,
                    specularIntensity: 1.1, iridescence: 0.3, iridescenceIOR: 1.3, sheen: 0.2,
                    sheenRoughness: 0.5, sheenColor: '#ffddaa', attenuationColor: '#88bbff',
                    attenuationDistance: 2.5, }, }], });
        expect(result.ok).toBe(true);
        expect(result.warnings.some((issue) => issue.path.includes('material'))).toBe(false);
        const refs = collectScene3dRefs(result.spec!);
        for (const name of ['albedo', 'normal', 'rough', 'metal', 'ao', 'emissive', 'alpha', 'bump'])
            expect(refs).toContain(`../textures/${name}.png`);
    });
    it('拒绝越界的写实材质参数与非法的贴图通道类型', () => { const result = validateScene3dSpec({
            objects: [{ type: 'box', material: { normalMap: 42, mapRepeat: [2], transmission: 2,
                    clearcoat: -0.5, ior: 4, textureAnisotropy: 32, normalScale: -1, sheenColor: 'not a color!',
                    attenuationDistance: -3, }, }], });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        for (const field of ['normalMap', 'mapRepeat', 'transmission', 'clearcoat', 'ior', 'textureAnisotropy',
            'normalScale', 'sheenColor', 'attenuationDistance'])
            expect(paths).toContain(`objects[0].material.${field}`);
    });
    it('校验程序化 IBL 环境预设、物理天空、色调映射与半球光', () => { const result = validateScene3dSpec({
            render: { environment: 'night', environmentIntensity: 0.8, environmentBackground: true,
                toneMapping: 'agx', shadowType: 'vsm',
                sky: { sunPosition: [-0.4, 0.25, -1], turbidity: 4, rayleigh: 1.5, mieCoefficient: 0.01, mieDirectionalG: 0.75 }, },
            lights: [{ type: 'hemisphere', skyColor: '#88aaff', groundColor: '#332211', intensity: 0.9 },
                { type: 'directional', position: [5, 8, 4], intensity: 2, shadowMapSize: 4096,
                    shadowBias: -0.0002, shadowNormalBias: 0.03, shadowRadius: 2, shadowCameraSize: 30 }],
            objects: [{ type: 'box' }], });
        expect(result.ok).toBe(true);
        expect(result.errors).toHaveLength(0);
        expect(result.warnings.some((issue) => issue.path.startsWith('render.') || issue.path.startsWith('lights'))).toBe(false);
    });
    it('拒绝非法环境预设、色调映射、天空参数与灯光类型', () => { const result = validateScene3dSpec({
            render: { environment: 'mars', toneMapping: 'filmic', shadowType: 'box', environmentIntensity: 30,
                sky: { sunPosition: [0, 'high', 1], turbidity: 100, rayleigh: 9, mieCoefficient: 2, mieDirectionalG: 2 } },
            lights: [{ type: 'laser', intensity: 1, decay: 9, shadowMapSize: 100 }, { type: 'hemisphere', skyColor: 'bad color' }],
            objects: [{ type: 'box' }], });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        for (const field of ['render.environment', 'render.toneMapping', 'render.shadowType', 'render.environmentIntensity',
            'render.sky.sunPosition', 'render.sky.turbidity', 'render.sky.rayleigh', 'render.sky.mieCoefficient',
            'render.sky.mieDirectionalG', 'lights[0].type', 'lights[0].decay', 'lights[0].shadowMapSize', 'lights[1].skyColor'])
            expect(paths).toContain(field);
    });
    it('environment="sky" 由物理天空生成 IBL，缺少 render.sky 时报错', () => {
        const ok = validateScene3dSpec({ render: { environment: 'sky', sky: { sunPosition: [0.4, 0.3, 0.6] } },
            objects: [{ type: 'box' }] });
        expect(ok.ok).toBe(true);
        expect(ok.errors).toHaveLength(0);
        const bad = validateScene3dSpec({ render: { environment: 'sky' }, objects: [{ type: 'box' }] });
        expect(bad.ok).toBe(false);
        expect(bad.errors.map((issue) => issue.path)).toContain('render.sky');
    });
    it('接受真实感水面、实例化、原始网格、体积云与高级后期链', () => { const result = validateScene3dSpec({
            render: { environment: 'city', clouds: { coverage: 0.6, density: 1.2, scale: 1.1, speed: 0.02, color: '#ffffff',
                    shadowColor: '#8899aa', sunColor: '#ffddaa', opacity: 0.85, horizonFade: 0.1 },
                post: { ao: { intensity: 0.8, radius: 2, distanceExponent: 1.2, thickness: 1, scale: 1, samples: 16, screenSpaceRadius: false },
                    ssr: { intensity: 0.5, maxDistance: 200, thickness: 0.2, blur: true, resolutionScale: 0.5, bouncing: false },
                    passes: [{ name: 'grade', fragment: '../shaders/post.frag.glsl', uniforms: { uStrength: 0.4 }, linear: false },
                        { fragmentSource: 'uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ gl_FragColor = texture2D(tDiffuse, vUv); }', linear: true }], }, },
            objects: [
                { type: 'water', name: 'river', width: 200, height: 100, water: { deepColor: '#082238', shallowColor: '#1a4a5c',
                        reflection: 0.9, waveScale: 0.08, waveHeight: 0.06, waveSpeed: 0.5, distortion: 0.03, glint: 1,
                        glintColor: '#ffd8a8', opacity: 0.98, fresnelPower: 5, reflectionResolution: 0.5, roughness: 0.2, }, },
                { type: 'instances', name: 'trees', geometry: 'cylinder', radius: 0.2, height: 3, positions: [[1, 0, 2], [3, 0, 4]],
                    rotations: [[0, 30, 0], [0, 60, 0]], scales: [1, [1.2, 1.5, 1.2]], material: { color: '#668855', roughness: 0.8 }, },
                { type: 'mesh', name: 'custom', vertices: [-1, 0, 0, 1, 0, 0, 0, 2, 0], indices: [0, 1, 2],
                    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 0.5, 1], colors: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                    material: { roughness: 0.4 }, }, ], });
        expect(result.ok).toBe(true);
        expect(result.errors).toHaveLength(0);
        expect(result.warnings.some((issue) => issue.path.startsWith('objects') || issue.path.startsWith('render.post'))).toBe(false);
        expect(result.estimatedTriangles).toBeGreaterThanOrEqual(2 + 2 * 12 + 1);
        const refs = collectScene3dRefs(result.spec!);
        expect(refs).toContain('../shaders/post.frag.glsl');
    });
    it('拒绝非法水面/实例/原始网格参数与后期配置', () => { const result = validateScene3dSpec({
            render: { clouds: { coverage: 2, density: 0.01, scale: 100, speed: 20, opacity: -1, horizonFade: 0, color: 'bad color!' },
                post: { ao: { intensity: 9, radius: 0, samples: 3 }, ssr: { intensity: 2, resolutionScale: 5 },
                    passes: [{}, { fragmentSource: 'void main(){}', linear: 'yes', uniforms: 'nope' }], }, },
            objects: [
                { type: 'water', water: { reflection: 2, waveScale: 0, waveSpeed: 99, distortion: 2, opacity: 2,
                    fresnelPower: 0, reflectionResolution: 2 } },
                { type: 'instances', positions: [[0, 0, 0]], rotations: [[0, 0, 0], [0, 0, 0]], scales: [0] },
                { type: 'mesh', vertices: [0, 0, 0, 1, 1], indices: [0, 1, 5], normals: [0, 0], uvs: [0], colors: [1] }, ], });
        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        for (const field of ['render.clouds.coverage', 'render.clouds.density', 'render.clouds.scale', 'render.clouds.speed',
            'render.clouds.opacity', 'render.clouds.horizonFade', 'render.clouds.color', 'render.post.ao.intensity',
            'render.post.ao.radius', 'render.post.ao.samples', 'render.post.ssr.intensity', 'render.post.ssr.resolutionScale',
            'render.post.passes[0]', 'render.post.passes[1].linear', 'render.post.passes[1].uniforms',
            'objects[0].water.reflection', 'objects[0].water.waveScale', 'objects[0].water.waveSpeed',
            'objects[0].water.distortion', 'objects[0].water.opacity', 'objects[0].water.fresnelPower',
            'objects[0].water.reflectionResolution', 'objects[1].rotations', 'objects[1].scales[0]',
            'objects[2].vertices', 'objects[2].indices', 'objects[2].normals', 'objects[2].uvs', 'objects[2].colors'])
            expect(paths).toContain(field);
    });
});
