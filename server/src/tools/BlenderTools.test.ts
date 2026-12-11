import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BlenderTools } from './BlenderTools.js';
import { BlenderProcessClient, resolveBlenderPython, resolveBlenderWorkerEntry } from '@/blender/BlenderProcessClient.js';

const HAS_BPY = resolveBlenderPython() !== null;
const HAS_WORKER = resolveBlenderWorkerEntry() !== null;

const tool = (name: string) => {
    const def = BlenderTools.getDefinitions().find((entry) => entry.name === name);
    if (!def) throw new Error(`缺少工具定义：${name}`);
    return def;
};

describe('Blender 工具层', () => {
    let workspaceRoot = '';

    afterEach(async () => {
        // Python 进程的工作目录就是临时工作区：必须先等 worker 退出，否则 Windows 下 rm 会 EBUSY
        await BlenderProcessClient.getInstance().shutdown().catch(() => undefined);
        BlenderProcessClient.resetInstance();
        if (workspaceRoot) {
            await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
            workspaceRoot = '';
        }
    });

    it('注册 4 个工具，且都带 execute 与 normalizeArgs', () => {
        const definitions = BlenderTools.getDefinitions();
        expect(definitions.map((def) => def.name)).toEqual([
            'get_blender_info',
            'run_blender_python',
            'render_blender_scene',
            'export_blender_glb',
        ]);
        for (const def of definitions) {
            expect(typeof def.execute).toBe('function');
            expect(typeof def.normalizeArgs).toBe('function');
            expect(Array.isArray(def.parameters.required)).toBe(true);
        }
    });

    it('normalizeArgs 丢弃模型误传的运行时身份参数', () => {
        const normalized = tool('get_blender_info').normalizeArgs!({
            workspaceRoot: 'x',
            sessionId: 'y',
            sessionDir: 'z',
            probeGpu: true,
        });
        expect(normalized).toEqual({ probeGpu: true });
    });

    it('缺少工作区根时返回结构化错误而不抛异常', async () => {
        const result = await tool('get_blender_info').execute({}, undefined);
        expect(result.ok).toBe(false);
        expect(result.error.code).toBe('BLENDER_INVALID_REQUEST');
    });

    it('render_blender_scene 拒绝工作区外的输出路径', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const result = await tool('render_blender_scene').execute({ output: '../outside.png' }, { workspaceRoot });
        expect(result.ok).toBe(false);
        expect(['BLENDER_PATH_OUTSIDE_WORKDIR', 'BLENDER_INVALID_REQUEST']).toContain(result.error.code);
    });

    it('run_blender_python 缺少 code 时返回结构化错误', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));
        const result = await tool('run_blender_python').execute({}, { workspaceRoot });
        expect(result.ok).toBe(false);
        expect(result.error.code).toBe('BLENDER_INVALID_REQUEST');
    });

    it.skipIf(!HAS_BPY || !HAS_WORKER)('真实 bpy：info → run_python → render → export_glb 全链路', async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'blender-tools-'));

        const info = await tool('get_blender_info').execute({}, { workspaceRoot });
        expect(info.ok).toBe(true);
        expect(JSON.stringify(info)).toMatch(/5\.\d+\.\d+/);

        const run = await tool('run_blender_python').execute(
            { code: 'import bpy\nresult = bpy.app.version_string' },
            { workspaceRoot },
        );
        expect(run.ok).toBe(true);
        // returnValue 是 Python 侧 JSON 序列化后的值（字符串会带引号），按版本号本身断言
        expect(String(run.returnValue)).toMatch(/5\.\d+\.\d+/);

        const render = await tool('render_blender_scene').execute(
            { output: 'renders/tool.png', width: 64, height: 64, samples: 4, scene: { objects: [{ type: 'cube' }] } },
            { workspaceRoot },
        );
        expect(render.ok).toBe(true);
        expect(Number(render.bytes)).toBeGreaterThan(0);

        const glb = await tool('export_blender_glb').execute({ output: 'exports/tool.glb' }, { workspaceRoot });
        expect(glb.ok).toBe(true);
        expect(Number(glb.bytes)).toBeGreaterThan(0);
    }, 300_000);
});
