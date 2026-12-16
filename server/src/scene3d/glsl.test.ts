import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { analyzeGlsl, checkGlslPair, checkScene3dShaders, collectSceneShaderRefs, glslStageFromPath, inferGlslStageFromSource, isGlslPath, stripGlslComments, validateGlslUniformValue, } from './glsl.js';
const VALID_VERTEX = `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const VALID_FRAGMENT = `
uniform float uTime;
uniform vec3 uColor;
uniform sampler2D uMap;
varying vec2 vUv;
void main() {
    vec3 col = uColor + vec3(0.1 * sin(uTime));
    gl_FragColor = vec4(col, 1.0);
}
`;
describe('GLSL 静态分析', () => { it('识别阶段/路径并剥离注释', () => {
        expect(glslStageFromPath('.3d/shaders/plasma.vert.glsl')).toBe('vertex');
        expect(glslStageFromPath('.3d/shaders/plasma.frag.glsl')).toBe('fragment');
        expect(glslStageFromPath('.3d/shaders/shared.glsl')).toBeNull();
        expect(isGlslPath('a.glsl')).toBe(true);
        expect(isGlslPath('a.frag')).toBe(true);
        expect(isGlslPath('a.png')).toBe(false);
        expect(inferGlslStageFromSource(VALID_VERTEX)).toBe('vertex');
        expect(inferGlslStageFromSource(VALID_FRAGMENT)).toBe('fragment');
        const stripped = stripGlslComments('a // x\nb /* y\nz */ c');
        expect(stripped).not.toContain('//');
        expect(stripped).not.toContain('/*');
        expect(stripped.split('\n')).toHaveLength(3);
        expect(stripped.trim().startsWith('a')).toBe(true);
        expect(stripped.trim().endsWith('c')).toBe(true);
    });
    it('解析 uniform / varying / sampler 统计', () => { const vertex = analyzeGlsl(VALID_VERTEX, 'vertex');
        const fragment = analyzeGlsl(VALID_FRAGMENT, 'fragment');
        expect(vertex.ok).toBe(true);
        expect(fragment.ok).toBe(true);
        expect(vertex.stats.varyings.map((item) => item.name)).toEqual(['vUv']);
        expect(fragment.stats.uniforms.map((item) => `${item.type} ${item.name}`)).toEqual([
            'float uTime', 'vec3 uColor', 'sampler2D uMap', ]);
        expect(fragment.stats.samplers).toEqual(['uMap']);
        expect(fragment.stats.usesTime).toBe(true);
        expect(checkGlslPair(vertex, fragment)).toEqual([]);
        const combined = analyzeGlsl('uniform float uA, uB;\nvoid main() { gl_FragColor = vec4(uA + uB); }\n', 'fragment');
        expect(combined.stats.uniforms.map((item) => item.name)).toEqual(['uA', 'uB']);
    });
    it('发现 #version、缺少入口/输出、括号不闭合、内置变量重复声明', () => {
        const withVersion = analyzeGlsl(`#version 300 es\n${VALID_VERTEX}`, 'vertex');
        expect(withVersion.errors.some((issue) => issue.code === 'GLSL_VERSION_DIRECTIVE')).toBe(true);
        const noMain = analyzeGlsl('uniform float uTime;', 'fragment');
        expect(noMain.errors.map((issue) => issue.code)).toContain('GLSL_MAIN_MISSING');
        expect(noMain.errors.map((issue) => issue.code)).toContain('GLSL_FRAGMENT_OUTPUT_MISSING');
        const noPosition = analyzeGlsl('void main() { }', 'vertex');
        expect(noPosition.errors.map((issue) => issue.code)).toContain('GLSL_VERTEX_POSITION_MISSING');
        const unbalanced = analyzeGlsl('void main() { gl_FragColor = vec4(1.0); ', 'fragment');
        expect(unbalanced.errors.some((issue) => issue.code === 'GLSL_SYNTAX_DELIMITER')).toBe(true);
        const redeclare = analyzeGlsl(`
            uniform mat4 projectionMatrix;
            uniform float uTime;
            varying vec2 vUv;
            void main() { gl_FragColor = vec4(vUv, 0.0, 1.0); }
        `, 'fragment');
        expect(redeclare.errors.some((issue) => issue.code === 'GLSL_BUILTIN_REDECLARED')).toBe(true);
        const attributeInFragment = analyzeGlsl(`
            attribute vec3 position;
            void main() { gl_FragColor = vec4(1.0); }
        `, 'fragment');
        expect(attributeInFragment.errors.some((issue) => issue.code === 'GLSL_ATTRIBUTE_IN_FRAGMENT')).toBe(true);
        const managedWrongType = analyzeGlsl(`
            uniform vec3 uTime;
            void main() { gl_FragColor = vec4(1.0); }
        `, 'fragment');
        expect(managedWrongType.errors.some((issue) => issue.code === 'GLSL_MANAGED_UNIFORM_TYPE')).toBe(true);
    });
    it('检查 vertex/fragment 之间 varying 一致性', () => {
        const vertex = analyzeGlsl(`
            varying vec2 vUv;
            varying float vUnused;
            void main() {
                vUv = uv;
                vUnused = 1.0;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `, 'vertex');
        const fragment = analyzeGlsl(`
            varying vec3 vUv;
            varying vec2 vExtra;
            void main() { gl_FragColor = vec4(vUv, 1.0); }
        `, 'fragment');
        const issues = checkGlslPair(vertex, fragment);
        expect(issues.some((issue) => issue.code === 'GLSL_VARYING_TYPE')).toBe(true);
        expect(issues.some((issue) => issue.code === 'GLSL_VARYING_MISSING' && issue.message.includes('vExtra'))).toBe(true);
        expect(issues.some((issue) => issue.severity === 'warning' && issue.code === 'GLSL_VARYING_UNUSED')).toBe(true);
    });
    it('校验 uniform 默认值类型', () => { expect(validateGlslUniformValue('float', 1.5)).toBeNull();
        expect(validateGlslUniformValue('float', '1.5')).toMatch(/float/);
        expect(validateGlslUniformValue('int', 2)).toBeNull();
        expect(validateGlslUniformValue('int', 2.5)).toMatch(/整数/);
        expect(validateGlslUniformValue('bool', true)).toBeNull();
        expect(validateGlslUniformValue('vec3', [1, 2, 3])).toBeNull();
        expect(validateGlslUniformValue('vec3', '#4f9cff')).toBeNull();
        expect(validateGlslUniformValue('vec4', [1, 2, 3, 4])).toBeNull();
        expect(validateGlslUniformValue('mat3', new Array(9).fill(0))).toBeNull();
        expect(validateGlslUniformValue('sampler2D', '../textures/noise.png')).toBeNull();
        expect(validateGlslUniformValue('float[3]', [1, 2, 3])).toBeNull();
        expect(validateGlslUniformValue('float[3]', [1, 2])).toMatch(/长度/);
        expect(validateGlslUniformValue('vec2', [1])).toMatch(/vec2/);
    });
});
describe('scene3d 着色器引用检查', () => { let workspaceRoot = '';
    beforeEach(async () => { workspaceRoot = await mkdtemp(path.join(tmpdir(), 'scene3d-glsl-'));
        await mkdir(path.join(workspaceRoot, '.3d', 'shaders'), { recursive: true });
        await mkdir(path.join(workspaceRoot, '.3d', 'scenes'), { recursive: true });
    });
    afterEach(async () => { if (workspaceRoot)
            await rm(workspaceRoot, { recursive: true, force: true });
    });
    it('校验文件引用的 shader 源码、uniform 类型与缺失 sampler', async () => {
        await writeFile(path.join(workspaceRoot, '.3d', 'shaders', 'plasma.vert.glsl'), VALID_VERTEX);
        await writeFile(path.join(workspaceRoot, '.3d', 'shaders', 'plasma.frag.glsl'), VALID_FRAGMENT);
        const spec = { objects: [{ type: 'box', material: { shader: { vertex: '../shaders/plasma.vert.glsl',
                            fragment: '../shaders/plasma.frag.glsl', uniforms: { uTime: 1, uColor: [1, 0, 0],
                                uUnknown: 2, }, }, }, }], };
        const result = await checkScene3dShaders(workspaceRoot, '.3d/scenes/demo.scene3d.json', spec);
        expect(result.issues.some((issue) => issue.code === 'SCENE3D_SHADER_BUILTIN_UNIFORM')).toBe(true);
        expect(result.issues.some((issue) => issue.code === 'SCENE3D_SHADER_UNIFORM_UNKNOWN' && issue.location.endsWith('uUnknown'))).toBe(true);
        expect(result.issues.some((issue) => issue.code === 'SCENE3D_SHADER_SAMPLER_UNSET' && issue.location.endsWith('uMap'))).toBe(true);
        expect(result.stats).toMatchObject({ shaders: 1, uniforms: 3, samplers: 1 });
    });
    it('发现缺失文件、uniform 类型冲突与内联源码错误', async () => {
        const missing = await checkScene3dShaders(workspaceRoot, '.3d/scenes/demo.scene3d.json', { objects: [{
                    type: 'box',
                    material: { shader: { vertex: '../shaders/none.vert.glsl', fragmentSource: VALID_FRAGMENT } }, }],
        });
        expect(missing.issues.some((issue) => issue.code === 'SCENE3D_SHADER_FILE_MISSING')).toBe(true);
        await writeFile(path.join(workspaceRoot, '.3d', 'shaders', 'bad.frag.glsl'), VALID_FRAGMENT);
        const wrongType = await checkScene3dShaders(workspaceRoot, '.3d/scenes/demo.scene3d.json', { objects: [{
                    type: 'box', material: {
                        shader: { vertexSource: VALID_VERTEX, fragment: '../shaders/bad.frag.glsl',
                            uniforms: { uColor: 123 }, }, }, }], });
        expect(wrongType.issues.some((issue) => issue.code === 'SCENE3D_SHADER_UNIFORM_TYPE')).toBe(true);
        const inlineBroken = await checkScene3dShaders(workspaceRoot, '.3d/scenes/demo.scene3d.json', { objects: [{
                    type: 'box', material: {
                        shader: { vertexSource: VALID_VERTEX, fragmentSource: 'void main() { vec4 x = vec4(1.0); }', },
                    }, }], });
        expect(inlineBroken.issues.some((issue) => issue.code === 'GLSL_FRAGMENT_OUTPUT_MISSING')).toBe(true);
    });
    it('校验自定义后期 pass：源码、uniform 类型、文件引用与统计', async () => {
        const postFragment = `
            uniform sampler2D tDiffuse;
            uniform float uStrength;
            uniform float uTime;
            varying vec2 vUv;
            void main() {
                vec4 c = texture2D(tDiffuse, vUv);
                gl_FragColor = vec4(c.rgb * uStrength + uTime * 0.0, c.a);
            }
        `;
        await writeFile(path.join(workspaceRoot, '.3d', 'shaders', 'post.frag.glsl'), postFragment);
        const spec = { render: { post: { passes: [{ fragment: '../shaders/post.frag.glsl', uniforms: { uStrength: 0.5 } }] } },
            objects: [{ type: 'box' }], };
        const result = await checkScene3dShaders(workspaceRoot, '.3d/scenes/demo.scene3d.json', spec);
        expect(result.issues.some((issue) => issue.severity === 'error')).toBe(false);
        expect(result.stats.shaders).toBe(1);
        expect(result.stats.uniforms).toBe(3);
        const refs = collectSceneShaderRefs(spec);
        expect(refs).toContain('../shaders/post.frag.glsl');
        const wrongType = await checkScene3dShaders(workspaceRoot, '.3d/scenes/demo.scene3d.json', {
            render: { post: { passes: [{ fragmentSource: postFragment, uniforms: { uStrength: 'high' } }] } }, objects: [{ type: 'box' }], });
        expect(wrongType.issues.some((issue) => issue.code === 'SCENE3D_SHADER_UNIFORM_TYPE')).toBe(true);
    });
});
