import { describe, expect, it } from 'vitest';
import {
    collectScene3dRefs,
    formatScene3dIssues,
    SCENE3D_SCHEMA,
    validateScene3dSpec,
} from './spec.js';

const minimalSpec = () => ({
    objects: [
        { type: 'box', size: [1, 1, 1], position: [0, 0.5, 0], material: { color: '#4f9cff', metalness: 0.2 } },
    ],
});

describe('scene3d 规范校验', () => {
    it('最小场景通过校验并补齐 schema', () => {
        const result = validateScene3dSpec(minimalSpec());

        expect(result.ok).toBe(true);
        expect(result.spec?.schema).toBe(SCENE3D_SCHEMA);
        expect(result.summary).toContain('objects=1');
        expect(result.warnings.some((issue) => issue.path === 'schema')).toBe(true);
    });

    it('拒绝未知对象类型并给出路径', () => {
        const result = validateScene3dSpec({ objects: [{ type: 'cube' }] });

        expect(result.ok).toBe(false);
        expect(result.errors[0].path).toBe('objects[0].type');
        expect(formatScene3dIssues(result)).toContain('objects[0].type');
    });

    it('校验数值范围、枚举与三元数组', () => {
        const result = validateScene3dSpec({
            objects: [
                { type: 'sphere', radius: -1 },
                { type: 'box', size: [1, 2] },
                { type: 'cylinder', radialSegments: 1024 },
                { type: 'plane', material: { side: 'both' } },
            ],
        });

        expect(result.ok).toBe(false);
        const paths = result.errors.map((issue) => issue.path);
        expect(paths).toContain('objects[0].radius');
        expect(paths).toContain('objects[1].size');
        expect(paths).toContain('objects[2].radialSegments');
        expect(paths).toContain('objects[3].material.side');
    });

    it('group 递归校验并拒绝空 children', () => {
        const ok = validateScene3dSpec({
            objects: [{ type: 'group', position: [0, 0, 0], children: [{ type: 'sphere' }] }],
        });
        const bad = validateScene3dSpec({ objects: [{ type: 'group', children: [] }] });

        expect(ok.ok).toBe(true);
        expect(bad.ok).toBe(false);
        expect(bad.errors.some((issue) => issue.path === 'objects[0].children')).toBe(true);
    });

    it('未知字段只告警不阻断', () => {
        const result = validateScene3dSpec({
            objects: [{ type: 'box', positin: [1, 2, 3] }],
        });

        expect(result.ok).toBe(true);
        expect(result.warnings.some((issue) => issue.path === 'objects[0].positin')).toBe(true);
    });

    it('收集模型与贴图引用', () => {
        const refs = collectScene3dRefs({
            objects: [
                { type: 'model', src: '../models/robot.glb' },
                {
                    type: 'group',
                    children: [{ type: 'plane', material: { map: '../textures/floor.png' } }],
                },
            ],
        });

        expect(refs).toEqual(['../models/robot.glb', '../textures/floor.png']);
    });

    it('拒绝超出对象上限的场景', () => {
        const objects = Array.from({ length: 401 }, () => ({ type: 'box' }));
        const result = validateScene3dSpec({ objects });

        expect(result.ok).toBe(false);
        expect(result.errors.some((issue) => issue.path === 'objects')).toBe(true);
    });

    it('缺少 objects 时直接判失败', () => {
        const result = validateScene3dSpec({ schema: SCENE3D_SCHEMA });

        expect(result.ok).toBe(false);
        expect(result.spec).toBeNull();
        expect(result.errors.some((issue) => issue.path === 'objects')).toBe(true);
    });

    it('数据型基元：bars / graph / text / line 通过校验', () => {
        const result = validateScene3dSpec({
            objects: [
                { type: 'bars', name: 'arr', values: [3, 1, 2], labels: true, highlight: [1] },
                {
                    type: 'graph',
                    name: 'g',
                    nodes: [
                        { id: 'a', position: [0, 0, 0] },
                        { id: 'b', position: [1, 1, 0], label: 'B' },
                    ],
                    edges: [['a', 'b']],
                },
                { type: 'text', name: 'cap', text: 'Step 1', size: 0.4 },
                { type: 'line', name: 'path', points: [[0, 0, 0], [1, 0, 0]], width: 0.02 },
                { type: 'box', name: 'cube', animate: { spin: 45, bob: { amplitude: 0.1 } } },
            ],
        });

        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.estimatedTriangles).toBeGreaterThan(0);
    });

    it('数据型基元的参数错误给出精确路径', () => {
        const result = validateScene3dSpec({
            objects: [
                { type: 'bars', values: [] },
                { type: 'bars', values: [1, 2], highlight: [5] },
                { type: 'graph', nodes: [{ id: 'a', position: [0, 0, 0] }, { id: 'a', position: [1, 0, 0] }] },
                { type: 'graph', nodes: [{ position: [0, 0, 0] }], edges: [[0, 3]] },
                { type: 'text' },
                { type: 'line', points: [[0, 0, 0]] },
                { type: 'box', animate: { spin: { axis: 'w', speed: 10 } } },
            ],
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

    it('接受合法的动画时间轴并写入 summary', () => {
        const result = validateScene3dSpec({
            objects: [
                { type: 'bars', name: 'arr', values: [3, 1, 2] },
                { type: 'text', name: 'captions', text: 'Step 1' },
            ],
            animation: {
                duration: 4,
                fps: 30,
                loop: true,
                tracks: [
                    { target: 'arr[1]', property: 'position.x', keys: [[0, 0], [2, 2.5]], ease: 'inOut' },
                    { target: 'arr[0]', property: 'color', keys: [[0, '#3b82f6'], [1, '#ff6b6b']], ease: 'step' },
                    { target: 'captions', property: 'text', keys: [[0, 'Step 1'], [2, 'Step 2']], ease: 'step' },
                ],
            },
        });

        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.animation).toMatchObject({ duration: 4, fps: 30, loop: true, tracks: 3 });
        expect(result.summary).toContain('anim=4s@30fps');
    });

    it('动画轨道校验属性、取值类型、时间顺序与目标名', () => {
        const result = validateScene3dSpec({
            objects: [{ type: 'box', name: 'cube' }],
            animation: {
                duration: 2,
                tracks: [
                    { target: 'cube', property: 'position.y', keys: [[0, 'high']] },
                    { target: 'ghost', property: 'position', keys: [[0, [0, 0, 0]]] },
                    { target: 'cube', property: 'color', keys: [[0, '#fff'], [3, '#000']] },
                    { target: 'cube', property: 'spin', keys: [[0, 1]] },
                    { target: 'cube', property: 'position.x', keys: [[2, 1], [1, 2]] },
                ],
            },
        });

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

    it('接受合法的 audio 配置并写入 summary', () => {
        const result = validateScene3dSpec({
            objects: [{ type: 'bars', name: 'arr', values: [3, 1, 2] }],
            animation: {
                duration: 4,
                tracks: [{ target: 'arr[1]', property: 'position.x', keys: [[0, 0], [2, 2.5]] }],
            },
            audio: {
                master: 0.8,
                sampleRate: 48000,
                bed: 'hum',
                cues: [
                    { at: 0.5, sound: 'pop', gain: 0.8, pan: -0.3 },
                    { at: 2, sound: 'tone', wave: 'saw', freq: 220, toFreq: 660, duration: 0.4 },
                ],
            },
        });

        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.audio).toMatchObject({ cues: 2, auto: false, bed: 'hum' });
        expect(result.summary).toContain('audio=2cues bed=hum');
    });

    it('audio 校验音效名、取值范围与 tone 必填项', () => {
        const result = validateScene3dSpec({
            objects: [{ type: 'box' }],
            audio: {
                master: 5,
                sampleRate: 4000,
                bed: { sound: 'wind' },
                cues: [
                    { at: 0.2, sound: 'explosion' },
                    { at: -1, sound: 'pop', pan: 3, pitch: 0 },
                    { at: 0.5, sound: 'tone' },
                    { at: 0.9, sound: 'pop', freq: 440 },
                ],
            },
        });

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

    it('audio cue 超出时间轴与空 cues 给出告警', () => {
        const late = validateScene3dSpec({
            objects: [{ type: 'box' }],
            animation: { duration: 2, tracks: [] },
            audio: { cues: [{ at: 3, sound: 'chime' }] },
        });
        const empty = validateScene3dSpec({
            objects: [{ type: 'box' }],
            audio: { cues: [] },
        });

        expect(late.ok).toBe(true);
        expect(late.warnings.some((issue) => issue.path === 'audio.cues[0].at')).toBe(true);
        expect(empty.warnings.some((issue) => issue.path === 'audio.cues')).toBe(true);
    });

    it('拒绝超出 cue 上限的 audio 配置', () => {
        const result = validateScene3dSpec({
            objects: [{ type: 'box' }],
            audio: { cues: Array.from({ length: 257 }, (_, index) => ({ at: index * 0.01, sound: 'tick' })) },
        });

        expect(result.ok).toBe(false);
        expect(result.errors.some((issue) => issue.path === 'audio.cues')).toBe(true);
    });
});
